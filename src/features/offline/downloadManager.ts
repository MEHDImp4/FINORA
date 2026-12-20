import { DownloadItem, DownloadStatus, OfflineMediaRecord } from "./types";
import { offlineStorageService } from "./offlineStorage";
import * as FileSystem from "expo-file-system/legacy";
import { httpOrigin, sameHttpOrigin, carriesCredentialHeaders, hasCredentialQuery, isCredentialQueryParameter } from "../../core/network/credentialOrigin";
import { logger } from "../../core/network/logger";
import { notificationService } from "../../core/notifications/notificationService";
import { isWifiConnected } from "../../core/network/networkStatusService";
import { usePlaybackPreferencesStore } from "../../stores/playbackPreferencesStore";
import {
  DownloadQuality,
  buildDownloadUrl,
  getDownloadHeaders,
  estimateTranscodedBytes
} from "./downloadQuality";
import { getEffectiveExpectedBytes, isFileComplete } from "./downloadSizing";
import {
  INSUFFICIENT_STORAGE_ERROR,
  STORAGE_FULL_ERROR,
  evaluateDiskSpace,
  getAvailableDiskBytes,
  isDiskFullError,
  requiredBytesForDownload
} from "./diskSpace";
import * as Network from "expo-network";
import { formatBytes, formatSpeed, formatTimeRemaining } from "./offlineFormatting";
import {
  DownloadAuthContext,
  DownloadIdentity,
  getDownloadAuthContext,
  matchesDownloadIdentity
} from "./downloadAuthContext";
import {
  DownloadScope,
  buildDownloadRelativePath,
  getDownloadScopeKey
} from "./downloadPaths";
import { AppState, AppStateStatus, Platform } from "react-native";
import {
  startDownloadForeground,
  stopDownloadForeground
} from "../../core/notifications/foregroundDownloadService";
import AsyncStorage from "@react-native-async-storage/async-storage";

/** Structural subset of expo-file-system's download result we care about. */
type DownloadResultLike = { uri?: string; status?: number };

export type DownloadListener = (downloads: DownloadItem[]) => void;

export interface DownloadOptions {
  headers?: Record<string, string>;
  /** Jellyfin quality profile used to build the URL. Persisted so it can be rebuilt. */
  quality?: DownloadQuality;
  /** Non-sensitive Jellyfin identity, so the download stays bound to its server/user. */
  identity?: DownloadIdentity;
}

interface StoredDownloadTask {
  item: Omit<
    DownloadItem,
    "status" | "progress" | "bytesDownloaded" | "totalBytes" | "startedAt"
  >;
  metadata?: Partial<OfflineMediaRecord>;
  options?: DownloadOptions;
  /** Jellyfin quality profile, needed to rebuild the download URL after a restart. */
  quality?: DownloadQuality;
  /** Non-sensitive Jellyfin identity this download belongs to. */
  identity?: DownloadIdentity;
  /** True when this task was rebuilt from persisted state, so a fresh session is required. */
  restored?: boolean;
}

/**
 * Persisted snapshot of a download, stored in AsyncStorage.
 *
 * SECURITY: no credential may ever be added to this shape. Access tokens,
 * API keys, passwords, Authorization / X-Emby-Token headers and iOS
 * NSURLSession resume blobs (which embed request headers) must NOT be persisted
 * — they are re-obtained from the secure session at resume time.
 */
export interface PersistedDownloadEntry {
  itemId: string;
  title: string;
  type: "Movie" | "Episode";
  year?: number;
  /** Download URL WITHOUT authentication tokens. Tokens are injected from secure session on resume. */
  downloadUrl: string;
  localPath: string;
  status: DownloadStatus;
  progress: number;
  bytesDownloaded: number;
  totalBytes: number;
  error?: string;
  startedAt: number;
  completedAt?: number;
  seriesId?: string;
  seriesName?: string;
  seriesPosterPath?: string;
  seasonIndex?: number;
  episodeIndex?: number;
  posterPath?: string;
  posterLocalPath?: string;
  /** Non-sensitive: the Jellyfin quality profile used to build the request. */
  quality?: DownloadQuality;
  /** Non-sensitive: the Jellyfin server this download belongs to. */
  serverId?: string;
  /** Non-sensitive: the Jellyfin user this download belongs to. */
  userId?: string;
  /** Non-sensitive: the Jellyfin server URL this download belongs to. */
  serverUrl?: string;
  /** Non-sensitive: byte offset already present in the partial file (Android resume offset). */
  resumeOffset?: number;
  /** Non-sensitive: duration-based size estimate for transcoded downloads. */
  expectedBytes?: number;
  metadata?: Partial<OfflineMediaRecord>;
}

export const MAX_CONCURRENT_DOWNLOADS = 3;

/**
 * Legacy global keys. They are read once for migration only; every write for an
 * identified download now goes to a per-(server,user) scoped key so one account
 * can never observe another account's queue.
 */
export const DOWNLOAD_QUEUE_STORAGE_KEY = "@finora_download_queue";
export const DOWNLOAD_QUEUE_ORDER_STORAGE_KEY = "@finora_download_order";

/** Per-scope queue key, so queues are never shared between accounts. */
export function getScopedDownloadQueueKey(scope: DownloadScope): string {
  return `${DOWNLOAD_QUEUE_STORAGE_KEY}:${getDownloadScopeKey(scope)}`;
}

/** Per-scope FIFO order key. */
export function getScopedDownloadOrderKey(scope: DownloadScope): string {
  return `${DOWNLOAD_QUEUE_ORDER_STORAGE_KEY}:${getDownloadScopeKey(scope)}`;
}

/** Controlled, recoverable failure used when no usable Jellyfin session exists. */
export const AUTH_REQUIRED_ERROR = "AUTH_REQUIRED";
export const WIFI_REQUIRED_ERROR = "Connexion Wi-Fi requise (mode Wi-Fi uniquement activé)";

/**
 * Progress ticks are frequent, so persistence is throttled independently of
 * state transitions (which are always persisted immediately).
 */
const PROGRESS_PERSIST_INTERVAL_MS = 3000;
const PROGRESS_PERSIST_MIN_DELTA = 0.01;

/**
 * Transcoded downloads are live Jellyfin streams, not stable byte-addressable
 * artifacts. Only the original-file endpoint is safe to reconstruct with a
 * persisted HTTP Range offset after task loss/process death.
 */
function isTranscodedQuality(quality?: DownloadQuality): boolean {
  return (quality ?? "original") !== "original";
}

/**
 * Strips authentication tokens from a URL query string.
 * Tokens must come from the live secure session, never from persisted storage.
 */
function stripTokensFromUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    parsed.username = "";
    parsed.password = "";
    parsed.hash = "";
    const credentialKeys: string[] = [];
    parsed.searchParams.forEach((_value, key) => {
      if (isCredentialQueryParameter(key)) credentialKeys.push(key);
    });
    credentialKeys.forEach((key) => parsed.searchParams.delete(key));
    return parsed.toString();
  } catch {
    // Malformed URLs must not persist potentially sensitive raw credentials.
    return "";
  }
}

/**
 * DownloadManager coordinates media downloads, progress tracking,
 * queue scheduling with concurrency limitation (max 3), pausing,
 * resuming, retry, and cancellation with safe file system operations.
 *
 * PERSISTENCE: The queue and download states are persisted to AsyncStorage
 * so that downloads survive app kills, crashes, and OS-initiated process
 * termination. Tokens are NEVER persisted — they are re-obtained from the
 * authenticated session at resume time.
 */
export class DownloadManager {
  private downloads: Map<string, DownloadItem> = new Map();
  private queue: string[] = [];
  private listeners: Set<DownloadListener> = new Set();
  private activeTasks: Map<string, any> = new Map();
  private downloadConfigs: Map<string, StoredDownloadTask> = new Map();
  private speedTrackers: Map<
    string,
    { timestamp: number; bytes: number; speed: number }
  > = new Map();
  private persistDebounceTimer: ReturnType<typeof setTimeout> | null = null;

  /** Byte offset the active native task is resuming from, per item. */
  private resumeOffsets: Map<string, number> = new Map();
  /** Items that already consumed their single authorization refresh + retry. */
  private authRetried: Set<string> = new Set();
  /** Items that already restarted once after a corrupt (Range-ignored) response. */
  private corruptionRestarted: Set<string> = new Set();
  /** Throttling bookkeeping for the high-frequency progress persistence path. */
  private progressPersistMarkers: Map<string, { at: number; progress: number }> = new Map();
  /** Freshly resolved secure session, refreshed on auth failure. */
  private authContext: DownloadAuthContext | null = null;
  /** Server+user the in-memory working set currently belongs to. */
  private activeScope: DownloadScope | null = null;
  private initialized = false;
  /** In-flight initialize() call, so concurrent callers share one run. */
  private initPromise: Promise<void> | null = null;
  private appStateSubscription: { remove: () => void } | null = null;
  private networkSubscription: { remove: () => void } | null = null;
  /**
   * Monotonic "job generation" per item. `completeDownload` only commits when
   * the generation it started with is still current, so a delete/cancel that
   * happens while a file is finalizing can never resurrect a catalog entry
   * (DWN-05 delete race).
   */
  private jobGenerations: Map<string, number> = new Map();
  /**
   * Items whose finalization transaction is currently running. The guard makes
   * `completeDownload` idempotent, so a completion can be committed at most once
   * even if it is requested from several code paths.
   */
  private finalizationInFlight: Set<string> = new Set();
  /**
   * Items whose success notification was already emitted. Cleared on a fresh
   * attempt, giving exactly-once notification per committed completion.
   */
  private completionNotified: Set<string> = new Set();
  private static activeInstances: Set<DownloadManager> = new Set();

  public constructor() {
    DownloadManager.activeInstances.add(this);
    this.attachNetworkListener();
  }

  public static destroyAll(): void {
    for (const inst of DownloadManager.activeInstances) {
      inst.destroy();
    }
    DownloadManager.activeInstances.clear();
  }

  // ─── Persistence ───────────────────────────────────────────────────────────

  /**
   * Schedules a debounced persistence write (200ms) to avoid excessive I/O
   * during rapid progress callbacks.
   */
  private schedulePersist(): void {
    if (this.persistDebounceTimer) {
      clearTimeout(this.persistDebounceTimer);
    }
    this.persistDebounceTimer = setTimeout(() => {
      this.persistQueue().catch(() => {});
    }, 200);
    if (typeof (this.persistDebounceTimer as any)?.unref === "function") {
      (this.persistDebounceTimer as any).unref();
    }
  }

  /**
   * Serializes and writes the current download state to AsyncStorage.
   *
   * INVARIANT: an item may only be absent from this snapshot if it is
   * authoritatively `completed` (committed by `completeDownload`) or
   * `canceled`. Every other state — including `downloading` and `finalizing` —
   * MUST be persisted, so a process death can never silently drop pending work.
   * Tokens are stripped from URLs before persistence.
   */
  private async persistQueue(): Promise<void> {
    try {
      const entries: PersistedDownloadEntry[] = [];

      const scope =
        this.activeScope ??
        (this.authContext
          ? { serverId: this.authContext.serverId, userId: this.authContext.userId }
          : null);
      const queueKey = scope ? getScopedDownloadQueueKey(scope) : DOWNLOAD_QUEUE_STORAGE_KEY;
      const orderKey = scope
        ? getScopedDownloadOrderKey(scope)
        : DOWNLOAD_QUEUE_ORDER_STORAGE_KEY;

      for (const [itemId, item] of this.downloads.entries()) {
        // Skip completed and canceled — they don't need restoration
        if (item.status === "completed" || item.status === "canceled") continue;

        const config = this.downloadConfigs.get(itemId);

        entries.push({
          itemId: item.itemId,
          title: item.title,
          type: item.type,
          year: item.year,
          // Strip tokens — they are re-injected from live session on resume
          downloadUrl: stripTokensFromUrl(item.downloadUrl),
          localPath: item.localPath,
          status: item.status,
          progress: item.progress,
          bytesDownloaded: item.bytesDownloaded,
          totalBytes: item.totalBytes,
          error: item.error,
          startedAt: item.startedAt,
          completedAt: item.completedAt,
          seriesId: item.seriesId,
          seriesName: item.seriesName,
          seriesPosterPath: item.seriesPosterPath,
          seasonIndex: item.seasonIndex,
          episodeIndex: item.episodeIndex,
          posterPath: item.posterPath,
          posterLocalPath: item.posterLocalPath,
          quality: config?.quality,
          serverId: config?.identity?.serverId ?? scope?.serverId,
          userId: config?.identity?.userId ?? scope?.userId,
          serverUrl: config?.identity?.serverUrl,
          resumeOffset: this.resumeOffsets.get(itemId),
          expectedBytes: item.expectedBytes,
          metadata: config?.metadata
        });
      }

      await AsyncStorage.setItem(queueKey, JSON.stringify(entries));
      await AsyncStorage.setItem(orderKey, JSON.stringify(this.queue.slice()));
    } catch (err: any) {
      logger.warn("[DownloadManager] Failed to persist queue:", err?.message ?? err);
    }
  }

  /**
   * Persists the current state immediately, cancelling any pending debounce.
   * Used on app background so a hard kill loses as little state as possible.
   */
  public async flushPersist(): Promise<void> {
    if (this.persistDebounceTimer) {
      clearTimeout(this.persistDebounceTimer);
      this.persistDebounceTimer = null;
    }
    await this.persistQueue();
  }

  /**
   * Cleans up all pending timers and listeners.
   */
  public destroy(): void {
    DownloadManager.activeInstances.delete(this);
    if (this.persistDebounceTimer) {
      clearTimeout(this.persistDebounceTimer);
      this.persistDebounceTimer = null;
    }
    if (this.appStateSubscription) {
      this.appStateSubscription.remove();
      this.appStateSubscription = null;
    }
    if (this.networkSubscription) {
      this.networkSubscription.remove();
      this.networkSubscription = null;
    }
  }

  /** Starts a new job generation for an item and returns it. */
  private beginJobGeneration(itemId: string): number {
    const next = (this.jobGenerations.get(itemId) ?? 0) + 1;
    this.jobGenerations.set(itemId, next);
    return next;
  }

  /** Invalidates any in-flight completion for an item (pause/cancel/delete). */
  private invalidateJobGeneration(itemId: string): void {
    this.jobGenerations.set(itemId, (this.jobGenerations.get(itemId) ?? 0) + 1);
  }

  /**
   * Non-sensitive lifecycle trace used to diagnose download reliability.
   *
   * SECURITY: callers must only pass scalars (status names, byte counts, HTTP
   * status codes). Never a URL, token, header or credential.
   */
  private logLifecycle(itemId: string, event: string, details?: Record<string, unknown>): void {
    const generation = this.jobGenerations.get(itemId);
    const suffix = details
      ? " " +
        Object.entries(details)
          .map(([key, value]) => `${key}=${String(value)}`)
          .join(" ")
      : "";
    logger.info(
      `[DownloadLifecycle] item=${itemId}` +
        (generation !== undefined ? ` generation=${generation}` : "") +
        ` ${event}${suffix}`
    );
  }


  /**
   * Reads the persisted queue order (FIFO position of queued item ids).
   * Tolerant of missing/corrupt data — order then falls back to file order.
   */
  private async readPersistedQueueOrder(scope?: DownloadScope | null): Promise<string[]> {
    const keys = scope
      ? [getScopedDownloadOrderKey(scope), DOWNLOAD_QUEUE_ORDER_STORAGE_KEY]
      : [DOWNLOAD_QUEUE_ORDER_STORAGE_KEY];

    for (const key of keys) {
      try {
        const raw = await AsyncStorage.getItem(key);
        if (typeof raw !== "string") continue;
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          return parsed.filter((id) => typeof id === "string");
        }
      } catch {
        // Try the next key
      }
    }
    return [];
  }

  /** Parses a persisted queue payload, returning null when it is absent/corrupt. */
  private parsePersistedEntries(raw: string | null): PersistedDownloadEntry[] | null {
    if (typeof raw !== "string") return null;
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as PersistedDownloadEntry[]) : null;
    } catch {
      return null;
    }
  }

  /**
   * Removes entries owned by `scope` from the legacy global queue after they
   * have been migrated to the scoped key. Entries belonging to other accounts
   * are left untouched so they can be migrated when that account signs in.
   */
  private async removeMigratedLegacyEntries(scope: DownloadScope): Promise<void> {
    try {
      const legacy = this.parsePersistedEntries(
        await AsyncStorage.getItem(DOWNLOAD_QUEUE_STORAGE_KEY)
      );
      if (!legacy) return;

      const remaining = legacy.filter(
        (entry) => !(entry.serverId === scope.serverId && entry.userId === scope.userId)
      );

      if (remaining.length === 0) {
        await AsyncStorage.removeItem(DOWNLOAD_QUEUE_STORAGE_KEY);
      } else if (remaining.length !== legacy.length) {
        await AsyncStorage.setItem(DOWNLOAD_QUEUE_STORAGE_KEY, JSON.stringify(remaining));
      }
    } catch {
      // Migration cleanup is best effort; the scoped copy is already written.
    }
  }

  /** Real size of a local file, or 0 when it is missing/unreadable. */
  private async getExistingFileSize(path: string): Promise<number> {
    if (!path || !path.startsWith("file://")) {
      logger.info(`[getExistingFileSize] SKIP path="${path}" startsWithFile=${String(path).startsWith("file://")}`);
      return 0;
    }
    try {
      const info = await FileSystem.getInfoAsync(path);
      logger.info(`[getExistingFileSize] path=${path} exists=${info.exists} hasSize=${"size" in info}`);
      if (info.exists && "size" in info) {
        const size = (info as any).size;
        return typeof size === "number" && size > 0 ? size : 0;
      }
    } catch (e: any) {
      logger.warn(`[getExistingFileSize] error for ${path.substring(path.lastIndexOf("/"))}: ${e?.message}`);
    }
    return 0;
  }

  /** Best-effort server URL derived from a token-free download URL. */
  private serverUrlFromDownloadUrl(url: string): string | undefined {
    try {
      return new URL(url).origin;
    } catch {
      return undefined;
    }
  }

  /**
   * A download belongs to a Jellyfin server AND user. Resuming it with another
   * account's token is never allowed, so the stored identity is validated
   * against the freshly restored session before anything is continued.
   */
  private isIdentityCompatible(
    config: StoredDownloadTask,
    context: DownloadAuthContext
  ): boolean {
    const identity = config.identity;
    if (!identity?.serverId || !identity?.userId || !identity?.serverUrl) {
      // FAIL CLOSED: Entry lacks serverId or userId proof — never adopt for current user.
      return false;
    }
    return matchesDownloadIdentity(identity, context);
  }

  /**
   * Case D: the file on disk is already the full media, so rather than resuming
   * anything we persist the offline catalogue record and drop the download job.
   */
  private async reconcileCompletedOnDisk(
    entry: PersistedDownloadEntry,
    size: number
  ): Promise<boolean> {
    try {
      const scope =
        entry.serverId && entry.userId
          ? { serverId: entry.serverId, userId: entry.userId }
          : undefined;

      await offlineStorageService.saveOfflineMedia(
        {
          itemId: entry.itemId,
          title: entry.title,
          type: entry.type,
          year: entry.year,
          localPath: entry.localPath,
          fileSizeBytes: size,
          totalTicks: entry.metadata?.totalTicks || 0,
          playbackPositionTicks: entry.metadata?.playbackPositionTicks || 0,
          overview: entry.metadata?.overview,
          posterPath: entry.metadata?.posterPath || entry.posterPath,
          seriesPosterPath: entry.metadata?.seriesPosterPath || entry.seriesPosterPath,
          posterLocalPath: entry.metadata?.posterLocalPath || entry.posterLocalPath,
          seriesId: entry.seriesId,
          seriesName: entry.seriesName,
          seasonIndex: entry.seasonIndex,
          episodeIndex: entry.episodeIndex,
          savedAt: Date.now()
        },
        scope
      );
      logger.info(
        `[DownloadManager] Reconciled already-complete file for ${entry.itemId} (${size} bytes).`
      );
      return true;
    } catch (err: any) {
      logger.warn(
        `[DownloadManager] Failed to reconcile complete file for ${entry.itemId}:`,
        err?.message ?? err
      );
      return false;
    }
  }

  /**
   * Attaches an AppState listener that flushes persistence when the app leaves
   * the foreground. Best effort only — Android may kill the process without any
   * callback, which is why state is also persisted continuously while running.
   */
  private attachAppStateListener(): void {
    if (this.appStateSubscription) return;
    try {
      this.appStateSubscription = AppState.addEventListener(
        "change",
        (state: AppStateStatus) => {
          // AppState transitions are OBSERVATION ONLY. Backgrounding must never
          // pause, cancel, fail or complete a transfer: the Android foreground
          // service keeps the process — and therefore the native task — alive.
          const activeTransfers = Array.from(this.downloads.values()).filter(
            (d) => d.status === "downloading" || d.status === "finalizing"
          ).length;
          logger.info(
            `[DownloadLifecycle] appState=${state} activeTransfers=${activeTransfers}`
          );

          if (state === "background" || state === "inactive") {
            // Persist immediately so a hard kill loses as little as possible.
            // No download state is mutated here.
            this.flushPersist().catch(() => {});
            if (activeTransfers > 0) {
              // Re-assert process protection before the OS can reclaim the
              // process. The foreground service keeps the native transfer alive.
              this.syncForegroundService();
            }
          } else if (state === "active") {
            // Wi-Fi only downloads may have been waiting for the network while
            // the app was backgrounded. Re-evaluate on return to foreground.
            this.processQueue();
            // Defensive: re-assert the foreground service if a real transfer is
            // still active (e.g. it was reclaimed by the OS while backgrounded).
            this.syncForegroundService();
          }
        }
      );
    } catch {
      // AppState unavailable — the debounced persistence path still applies
    }
  }

  /**
   * DWN-03 — promotes Wi-Fi-only downloads waiting for the network.
   *
   * Best effort: `expo-network`'s listener may be unavailable (or absent in
   * tests). The AppState foreground hook and manual resume remain as fallbacks.
   */
  private attachNetworkListener(): void {
    if (this.networkSubscription) return;
    try {
      const api = Network as unknown as {
        addNetworkStateListener?: (listener: () => void) => { remove: () => void } | undefined;
      };
      if (typeof api.addNetworkStateListener !== "function") return;
      const subscription = api.addNetworkStateListener(() => {
        if (usePlaybackPreferencesStore.getState().preferences.downloadWifiOnly) {
          this.processQueue();
        }
      });
      if (subscription && typeof subscription.remove === "function") {
        this.networkSubscription = subscription;
      }
    } catch {
      // Network listener unavailable — AppState/manual resume still work.
    }
  }

  /**
   * Restores downloads from AsyncStorage after an app restart and reconciles
   * the persisted metadata against the files that actually exist on disk.
   *
   * Status routing preserves user intent:
   *  - `downloading` / `queued` were active before the kill → requeued, in their
   *    original order, so `initialize()` can continue them.
   *  - `paused` stays paused — a deliberate pause is never auto-restarted.
   *  - `failed` stays failed so the user retries explicitly.
   *  - `completed` / `canceled` are not restored (no pending work).
   *
   * This method never starts network work — `initialize()` does, once it has a
   * fresh secure session. Tokens are never read from storage.
   */
  public async restorePersistedDownloads(scope?: DownloadScope): Promise<void> {
    try {
      const effectiveScope = scope ?? this.activeScope ?? undefined;
      const scopedKey = effectiveScope ? getScopedDownloadQueueKey(effectiveScope) : null;

      let entries: PersistedDownloadEntry[] | null = null;
      let usedLegacyKey = false;

      if (scopedKey) {
        entries = this.parsePersistedEntries(await AsyncStorage.getItem(scopedKey));
      }

      if (!entries || entries.length === 0) {
        entries =
          this.parsePersistedEntries(await AsyncStorage.getItem(DOWNLOAD_QUEUE_STORAGE_KEY)) ?? [];
        usedLegacyKey = true;

        // A legacy/global entry may only be adopted when it proves it belongs to
        // the active server AND user. Anything else fails closed and is ignored,
        // so another account's queue is never loaded into this session.
        if (effectiveScope) {
          entries = entries.filter(
            (entry) =>
              entry.serverId === effectiveScope.serverId &&
              entry.userId === effectiveScope.userId
          );
        }
      }

      if (entries.length === 0) return;

      if (effectiveScope) this.activeScope = effectiveScope;

      const persistedOrder = await this.readPersistedQueueOrder(effectiveScope ?? null);
      let restoredCount = 0;

      for (const entry of entries) {
        if (!entry.itemId || !entry.title) continue;

        // Skip already-tracked downloads (avoid duplicates if restore runs twice)
        if (this.downloads.has(entry.itemId)) continue;

        // Completed / canceled carry no pending work
        if (entry.status === "completed" || entry.status === "canceled") continue;

        let fileSizeBytes = await this.getExistingFileSize(entry.localPath);
        const isTranscode = isTranscodedQuality(entry.quality);

        logger.info(
          `[DownloadManager] Restore ${entry.itemId}: ` +
          `fileSize=${fileSizeBytes}, persistedBytes=${entry.bytesDownloaded}, ` +
          `persistedStatus=${entry.status}, quality=${entry.quality ?? "original"}, ` +
          `hasFile=${fileSizeBytes > 0}`
        );

        // A persisted transcode in FINALIZING is special: finalizing is entered
        // only after downloadAsync resolved successfully, so the file is already
        // a complete artifact and only the catalog transaction was interrupted.
        // Any other persisted transcode file is an unsafe partial stream and must
        // never be resumed by byte offset after task/process loss.
        if (isTranscode && entry.status === "finalizing" && fileSizeBytes > 0) {
          const reconciled = await this.reconcileCompletedOnDisk(entry, fileSizeBytes);
          if (reconciled) {
            continue;
          }
          entry.status = "failed";
          entry.error = "Échec de l'enregistrement dans le catalogue hors-ligne";
        } else if (
          !isTranscode &&
          entry.totalBytes > 0 &&
          isFileComplete(fileSizeBytes, entry.totalBytes)
        ) {
          // Original files have an authoritative byte total and can be safely
          // reconciled after a crash.
          const reconciled = await this.reconcileCompletedOnDisk(entry, fileSizeBytes);
          if (reconciled) {
            continue;
          }
          entry.status = "failed";
          entry.error = "Échec de l'enregistrement dans le catalogue hors-ligne";
        }

        if (isTranscode && fileSizeBytes > 0) {
          logger.info(
            `[DownloadLifecycle] item=${entry.itemId} transcode partial discarded after task loss bytes=${fileSizeBytes}`
          );
          await FileSystem.deleteAsync(entry.localPath, { idempotent: true }).catch(() => {});
          fileSizeBytes = 0;
          entry.bytesDownloaded = 0;
          entry.totalBytes = 0;
          entry.progress = 0;
        }

        // Case B — metadata claims progress but nothing is on disk. Never show a
        // fake percentage: reset the counters so the restart is honest.
        // Case A — only an original-file partial is resumable after task loss.
        const hasPartialFile = fileSizeBytes > 0;
        const bytesDownloaded = hasPartialFile
          ? Math.max(entry.bytesDownloaded, fileSizeBytes)
          : 0;

        let restoredStatus: DownloadStatus;
        if (entry.status === "downloading" || entry.status === "queued" || entry.status === "finalizing") {
          // Genuinely active before the kill → requeue for continuation.
          restoredStatus = "queued";
        } else {
          // paused / failed — restore as-is
          restoredStatus = entry.status;
        }

        const restoredDenominator = getEffectiveExpectedBytes(
          entry.totalBytes,
          entry.expectedBytes
        );
        const restoredProgress =
          restoredDenominator > 0
            ? Math.min(isTranscode ? 0.95 : 0.99, bytesDownloaded / restoredDenominator)
            : hasPartialFile
              ? Math.min(0.99, entry.progress)
              : 0;

        const restoredItem: DownloadItem = {
          itemId: entry.itemId,
          title: entry.title,
          type: entry.type,
          year: entry.year,
          downloadUrl: entry.downloadUrl, // Token-free URL — re-authenticated on resume
          localPath: entry.localPath,
          status: restoredStatus,
          progress: restoredProgress,
          bytesDownloaded,
          totalBytes: entry.totalBytes,
          expectedBytes: entry.expectedBytes,
          isEstimatedTotal: entry.totalBytes === 0 && (entry.expectedBytes ?? 0) > 0,
          error: entry.error,
          startedAt: entry.startedAt,
          completedAt: entry.completedAt,
          seriesId: entry.seriesId,
          seriesName: entry.seriesName,
          seriesPosterPath: entry.seriesPosterPath,
          seasonIndex: entry.seasonIndex,
          episodeIndex: entry.episodeIndex,
          posterPath: entry.posterPath,
          posterLocalPath: entry.posterLocalPath
        };

        this.downloads.set(entry.itemId, restoredItem);

        // Rebuild the config so an authenticated request can be reconstructed.
        // No headers are restored — they come from the secure session instead.
        const restoredServerUrl =
          entry.serverUrl || this.serverUrlFromDownloadUrl(entry.downloadUrl);

        this.downloadConfigs.set(entry.itemId, {
          item: {
            itemId: entry.itemId,
            title: entry.title,
            type: entry.type,
            year: entry.year,
            downloadUrl: entry.downloadUrl,
            localPath: entry.localPath,
            seriesId: entry.seriesId,
            seriesName: entry.seriesName,
            seriesPosterPath: entry.seriesPosterPath,
            seasonIndex: entry.seasonIndex,
            episodeIndex: entry.episodeIndex,
            posterPath: entry.posterPath,
            posterLocalPath: entry.posterLocalPath
          },
          metadata: entry.metadata,
          quality: entry.quality,
          identity:
            entry.serverId && entry.userId && restoredServerUrl
              ? {
                  serverId: entry.serverId,
                  userId: entry.userId,
                  serverUrl: restoredServerUrl
                }
              : undefined,
          restored: true
        });

        if (hasPartialFile && !isTranscode) {
          this.resumeOffsets.set(entry.itemId, bytesDownloaded);
        } else {
          this.resumeOffsets.set(entry.itemId, 0);
        }

        restoredCount++;
      }

      // Restore the FIFO order so queue position survives a process death.
      if (restoredCount > 0) {
        const queuedIds = Array.from(this.downloads.values())
          .filter((d) => d.status === "queued")
          .map((d) => d.itemId);

        const ordered: string[] = [];
        for (const id of persistedOrder) {
          if (queuedIds.includes(id) && !ordered.includes(id)) ordered.push(id);
        }
        for (const id of queuedIds) {
          if (!ordered.includes(id)) ordered.push(id);
        }
        this.queue = ordered;

        logger.info(
          `[DownloadManager] Restored ${restoredCount} download(s) from persistent storage.`
        );

        if (usedLegacyKey && effectiveScope) {
          // Persist the migrated entries to the scoped key and remove only this
          // account's entries from the legacy global queue.
          await this.persistQueue();
          await this.removeMigratedLegacyEntries(effectiveScope);
        }

        this.notify();
      }
    } catch (err: any) {
      logger.warn("[DownloadManager] Failed to restore persisted downloads:", err?.message ?? err);
    }
  }

  /**
   * Boot-time entry point. Restores persisted downloads, reconciles them against
   * the real files on disk, re-obtains a FRESH Jellyfin session from SecureStore
   * (the Zustand store may still be empty right after a process death), then
   * continues only the downloads that were genuinely active before the kill.
   *
   * Restored items are requeued and promoted through `processQueue()` so the
   * MAX_CONCURRENT_DOWNLOADS cap is enforced by the existing scheduler.
   */
  public initialize(): Promise<void> {
    if (this.initialized) return Promise.resolve();
    if (this.initPromise) return this.initPromise;
    this.initPromise = this.doInitialize().finally(() => {
      this.initPromise = null;
    });
    return this.initPromise;
  }

  private async doInitialize(): Promise<void> {
    if (this.initialized) return;

    const context = await getDownloadAuthContext();
    this.authContext = context;
    this.activeScope = context
      ? { serverId: context.serverId, userId: context.userId }
      : null;

    await this.restorePersistedDownloads(this.activeScope ?? undefined);

    const wifiOnly = usePlaybackPreferencesStore.getState().preferences.downloadWifiOnly;
    logger.info(
      `[DownloadManager] initialize(): auth=${context ? "ok" : "null"}, ` +
      `scope=${this.activeScope ? getDownloadScopeKey(this.activeScope) : "none"}, ` +
      `wifiOnly=${wifiOnly}, tracked=${this.downloads.size}`
    );

    const onWifi = wifiOnly ? await isWifiConnected() : true;

    for (const item of this.downloads.values()) {
      if (item.status !== "queued") continue;

      // Wi-Fi-only preference with no Wi-Fi: stay queued rather than failing.
      if (!onWifi) continue;

      const config = this.downloadConfigs.get(item.itemId);
      if (!context || !config || !this.isIdentityCompatible(config, context)) {
        // Keep the partial file and metadata; the user can resume after signing
        // back into the same server.
        item.status = "paused";
        item.error = AUTH_REQUIRED_ERROR;
        this.queue = this.queue.filter((id) => id !== item.itemId);
      }
    }

    // Mark as initialized ONLY after all async work completes successfully.
    // If getDownloadAuthContext() or restorePersistedDownloads() throws,
    // the next call to initialize() will retry instead of being a silent no-op.
    this.initialized = true;

    this.schedulePersist();
    this.notify();
    this.processQueue();
    this.attachAppStateListener();
    this.attachNetworkListener();
    this.syncForegroundService();

    logger.info(`[DownloadManager] Initialized (${this.downloads.size} tracked download(s)).`);
  }

  /**
   * Called when the authenticated identity is about to change or end (logout,
   * account switch, account/server removal).
   *
   * Stops every in-flight transfer, persists the previous scope's work as
   * `paused` to ITS OWN scoped queue, then drops all in-memory state and the
   * cached session. After this call no request can be issued with the previous
   * account's token, and the next account can never observe the previous one's
   * downloads.
   */
  public async handleIdentityChange(): Promise<void> {
    // Let any in-flight initialization settle first, otherwise it could repopulate
    // the old scope after we have cleared it.
    if (this.initPromise) {
      await this.initPromise.catch(() => {});
    }

    // Persist the outgoing scope's queue before clearing anything.
    for (const item of this.downloads.values()) {
      if (
        item.status === "downloading" ||
        item.status === "queued" ||
        item.status === "finalizing"
      ) {
        item.status = "paused";
      }
    }
    this.queue = [];

    await this.flushPersist().catch(() => {});

    // Stop native transfers so no further bytes are written or requested.
    const tasks = Array.from(this.activeTasks.values());
    this.activeTasks.clear();
    for (const task of tasks) {
      try {
        if (task && typeof task.cancelAsync === "function") {
          await task.cancelAsync();
        }
      } catch {
        // Non-fatal — the in-memory state is cleared regardless.
      }
    }

    this.downloads.clear();
    this.downloadConfigs.clear();
    this.resumeOffsets.clear();
    this.authRetried.clear();
    this.corruptionRestarted.clear();
    this.speedTrackers.clear();
    this.progressPersistMarkers.clear();
    this.jobGenerations.clear();
    this.finalizationInFlight.clear();
    this.completionNotified.clear();
    this.authContext = null;
    this.activeScope = null;
    this.initialized = false;
    this.initPromise = null;

    this.notify();
    await stopDownloadForeground().catch(() => {});
  }

  /**
   * Returns the set of local file paths actively tracked by the download manager,
   * so that orphan cleanup does not delete partial files that are still being
   * downloaded or queued for download.
   */
  public getTrackedLocalPaths(): string[] {
    return Array.from(this.downloads.values())
      .map((d) => d.localPath)
      .filter((p): p is string => Boolean(p));
  }

  /**
   * Keeps the foreground service in sync with the current download state and
   * refreshes the notification content: progress, speed, transferred bytes, ETA.
   */
  private async syncForegroundService(): Promise<void> {
    try {
      // A transfer is protected until its transaction has fully committed.
      // `finalizing` (file verification + catalog save) is just as much "still
      // working" as `downloading`, so it must keep the foreground service alive.
      const active = Array.from(this.downloads.values()).filter(
        (d) => d.status === "downloading" || d.status === "finalizing"
      );

      if (active.length === 0) {
        logger.info("[DownloadLifecycle] foregroundService stop (no active transfer)");
        await stopDownloadForeground();
        return;
      }

      const primary = active[0];
      const primaryConfig = this.downloadConfigs.get(primary.itemId);
      const primaryQuality =
        primaryConfig?.quality ?? primaryConfig?.options?.quality ?? "original";
      const primaryIsTranscode = isTranscodedQuality(primaryQuality);
      const hasTotal =
        primary.totalBytes > 0 ||
        (primaryIsTranscode && (primary.expectedBytes ?? 0) > 0);
      const percent = Math.min(99, Math.round(primary.progress * 100));
      const percentLabel = primary.isEstimatedTotal ? `~${percent} %` : `${percent} %`;

      const details: string[] = [];
      if (hasTotal) details.push(percentLabel);
      if (primary.totalBytes > 0) {
        details.push(
          `${formatBytes(primary.bytesDownloaded)} / ${formatBytes(primary.totalBytes)}`
        );
      } else {
        // Transcode estimate is deliberately NOT rendered as a denominator:
        // "900 MB / ~600 MB" is misleading when the final encoded size is unknown.
        details.push(formatBytes(primary.bytesDownloaded));
      }
      const speed = formatSpeed(primary.speedBytesPerSecond);
      if (speed) details.push(speed);
      const eta = formatTimeRemaining(primary.estimatedSecondsRemaining);
      if (eta) details.push(eta);

      const isMultiple = active.length > 1;
      const title = isMultiple ? `${active.length} téléchargements` : primary.title;
      const description = isMultiple
        ? `${primary.title} — ${details.join(" · ")}`
        : details.join(" · ");

      logger.info(
        `[DownloadLifecycle] foregroundService active count=${active.length} ` +
          `status=${primary.status} percent=${percent}`
      );

      // Unknown total with no estimate → indeterminate bar, never a fake 0 %.
      await startDownloadForeground(title, description, hasTotal ? percent : undefined);
    } catch {
      // Non-fatal — downloads work without the foreground service
    }
  }

  // ─── Public API ────────────────────────────────────────────────────────────

  public subscribe(listener: DownloadListener): () => void {
    this.listeners.add(listener);
    listener(this.getAllDownloads());
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    const list = this.getAllDownloads();
    this.listeners.forEach((listener) => {
      try {
        listener(list);
      } catch {
        // Safe execution
      }
    });
  }

  public getAllDownloads(): DownloadItem[] {
    return Array.from(this.downloads.values());
  }

  public getDownload(itemId: string): DownloadItem | undefined {
    return this.downloads.get(itemId);
  }

  public getQueueLength(): number {
    return this.queue.length;
  }

  public getActiveScope(): DownloadScope | null {
    return this.activeScope;
  }

  public async startDownload(
    item: Omit<
      DownloadItem,
      "status" | "progress" | "bytesDownloaded" | "totalBytes" | "startedAt"
    >,
    metadata?: Partial<OfflineMediaRecord>,
    options?: DownloadOptions
  ): Promise<DownloadItem> {
    const existing = this.downloads.get(item.itemId);
    if (existing && (existing.status === "downloading" || existing.status === "queued")) {
      return existing;
    }

    const identityScope: DownloadScope | null = options?.identity
      ? { serverId: options.identity.serverId, userId: options.identity.userId }
      : null;

    if (identityScope) {
      this.activeScope = identityScope;
      if (
        this.authContext &&
        (this.authContext.serverId !== identityScope.serverId ||
          this.authContext.userId !== identityScope.userId)
      ) {
        // The cached session belongs to a different account — never reuse it.
        this.authContext = null;
      }
    }

    this.downloadConfigs.set(item.itemId, {
      item,
      metadata,
      options,
      quality: options?.quality,
      identity: options?.identity
    });


    // A fresh attempt owns a fresh finalization/notification budget.
    this.finalizationInFlight.delete(item.itemId);
    this.completionNotified.delete(item.itemId);

    let localPath = item.localPath;
    if (identityScope || !localPath || !localPath.includes("://")) {
      if (FileSystem.documentDirectory) {
        const pathScope = identityScope ?? this.activeScope;
        const absolute = `${FileSystem.documentDirectory}${buildDownloadRelativePath(
          pathScope,
          item.itemId
        )}`;
        const directory = absolute.substring(0, absolute.lastIndexOf("/") + 1);
        try {
          await FileSystem.makeDirectoryAsync(directory, { intermediates: true });
          localPath = absolute;
        } catch {
          // Never fall back to an arbitrary caller path for a scoped download.
          if (identityScope) localPath = "";
        }
      } else if (identityScope) {
        localPath = "";
      }
    }

    if (typeof FileSystem.createDownloadResumable !== "function") {
      const errorMsg = "Moteur de téléchargement non disponible";
      logger.error(`[DownloadManager] FileSystem.createDownloadResumable is not available for ${item.itemId}`);
      const downloadItem: DownloadItem = {
        ...item,
        localPath: localPath || item.localPath || "",
        status: "failed",
        progress: 0,
        bytesDownloaded: 0,
        totalBytes: 0,
        error: errorMsg,
        startedAt: Date.now()
      };
      this.downloads.set(item.itemId, downloadItem);
      this.schedulePersist();
      this.notify();
      this.processQueue();
      return downloadItem;
    }

    if (!localPath || !localPath.startsWith("file://")) {
      const errorMsg = "Chemin de destination local invalide";
      logger.error(`[DownloadManager] Invalid localPath for ${item.itemId}: "${localPath}"`);
      const downloadItem: DownloadItem = {
        ...item,
        localPath: localPath || item.localPath || "",
        status: "failed",
        progress: 0,
        bytesDownloaded: 0,
        totalBytes: 0,
        error: errorMsg,
        startedAt: Date.now()
      };
      this.downloads.set(item.itemId, downloadItem);
      this.schedulePersist();
      this.notify();
      this.processQueue();
      return downloadItem;
    }

    // Transcode responses carry no Content-Length, so progress and disk-space
    // checks rely on an estimate derived from duration and target bitrate.
    const expectedBytes = estimateTranscodedBytes(
      options?.quality ?? "original",
      metadata?.totalTicks
    );

    const wifiOnly = usePlaybackPreferencesStore.getState().preferences.downloadWifiOnly;
    const isWifi = wifiOnly ? await isWifiConnected() : true;
    if (wifiOnly && !isWifi) {
      // DWN-03: a Wi-Fi-only download waits for the network instead of failing.
      // It is promoted automatically when Wi-Fi returns (network/foreground hook).
      logger.warn(`[DownloadManager] Download waiting for Wi-Fi: ${item.title}`);
      const downloadItem: DownloadItem = {
        ...item,
        localPath,
        status: "queued",
        progress: 0,
        bytesDownloaded: 0,
        totalBytes: 0,
        expectedBytes,
        isEstimatedTotal: false,
        error: WIFI_REQUIRED_ERROR,
        startedAt: Date.now()
      };
      this.downloads.set(item.itemId, downloadItem);
      if (!this.queue.includes(item.itemId)) {
        this.queue.push(item.itemId);
      }
      this.schedulePersist();
      this.notify();
      return downloadItem;
    }

    // DWN-01: refuse BEFORE any byte is written when the estimate does not fit.
    const storageCheck = await this.evaluateStorageForDownload(0, expectedBytes);
    if (!storageCheck.sufficient) {
      logger.warn(
        `[DownloadManager] Refusing download for ${item.title}: ` +
        `requires ${storageCheck.requiredBytes} bytes, ` +
        `${storageCheck.availableBytes} available, margin ${storageCheck.marginBytes}.`
      );
      const downloadItem: DownloadItem = {
        ...item,
        localPath,
        status: "failed",
        progress: 0,
        bytesDownloaded: 0,
        totalBytes: 0,
        expectedBytes,
        isEstimatedTotal: false,
        error: INSUFFICIENT_STORAGE_ERROR,
        startedAt: Date.now()
      };
      this.downloads.set(item.itemId, downloadItem);
      this.schedulePersist();
      this.notify();
      return downloadItem;
    }

    const activeCount = Array.from(this.downloads.values()).filter(
      (d) => d.status === "downloading"
    ).length;

    const shouldQueue = activeCount >= MAX_CONCURRENT_DOWNLOADS;

    const downloadItem: DownloadItem = {
      ...item,
      localPath,
      status: shouldQueue ? "queued" : "downloading",
      progress: 0,
      bytesDownloaded: 0,
      totalBytes: 0,
      expectedBytes,
      isEstimatedTotal: false,
      error: undefined,
      startedAt: Date.now()
    };

    this.downloads.set(item.itemId, downloadItem);
    this.logLifecycle(item.itemId, shouldQueue ? "queued" : "downloading");

    if (shouldQueue) {
      if (!this.queue.includes(item.itemId)) {
        this.queue.push(item.itemId);
      }
      logger.info(`[DownloadManager] Queued: ${item.title} (position ${this.queue.length})`);
      this.schedulePersist();
      this.notify();
    } else {
      this.schedulePersist();
      this.notify();
      this.executeDownload(item.itemId);
    }

    return downloadItem;
  }

  /**
   * DWN-01 helper: evaluates free space for the bytes a transfer still needs.
   * Never throws — an unreadable filesystem fails open (download proceeds).
   */
  private async evaluateStorageForDownload(
    alreadyOnDisk: number,
    expectedBytes?: number,
    totalBytes?: number
  ): Promise<ReturnType<typeof evaluateDiskSpace>> {
    const requiredBytes = requiredBytesForDownload(totalBytes, expectedBytes, alreadyOnDisk);
    if (requiredBytes <= 0) {
      return { requiredBytes: 0, availableBytes: null, marginBytes: 0, sufficient: true };
    }
    const availableBytes = await getAvailableDiskBytes();
    return evaluateDiskSpace(requiredBytes, availableBytes);
  }

  /**
   * Resolves the URL + headers used for a transfer.
   *
   * Credential-bearing requests must be bound to the authenticated server AND
   * user. Caller headers are not a source of authority; regenerate them from
   * the verified session, and never attach them to an arbitrary URL.
   */
  private async resolveRequest(
    itemId: string
  ): Promise<{ url: string; headers: Record<string, string> } | null> {
    const config = this.downloadConfigs.get(itemId);
    const item = this.downloads.get(itemId);
    if (!config || !item) return null;

    const providedHeaders = config.options?.headers ?? {};
    if (!httpOrigin(item.downloadUrl) || hasCredentialQuery(item.downloadUrl)) return null;

    // Unauthenticated, fresh tasks may not receive any session credentials.
    if (!config.identity) {
      if (config.restored || carriesCredentialHeaders(providedHeaders)) return null;
      return { url: item.downloadUrl, headers: providedHeaders };
    }

    const context = this.authContext || await getDownloadAuthContext();
    if (this.downloadConfigs.get(itemId) !== config || this.downloads.get(itemId) !== item) return null;
    if (!context || !this.isIdentityCompatible(config, context)) return null;
    this.authContext = context;
    if (!httpOrigin(context.serverUrl)) return null;

    // A URL constructed before a verified LAN/WAN route switch may still use
    // its original origin. It is safe only when rebuilt on the current route.
    if (!sameHttpOrigin(item.downloadUrl, context.serverUrl) &&
        !(config.quality && sameHttpOrigin(item.downloadUrl, config.identity.serverUrl))) {
      return null;
    }
    const url = config.quality
      ? buildDownloadUrl(context.serverUrl, item.itemId, context.accessToken, config.quality)
      : item.downloadUrl;
    if (!sameHttpOrigin(url, context.serverUrl) || hasCredentialQuery(url)) return null;

    return { url, headers: getDownloadHeaders(context.accessToken) };
  }

  /**
   * Byte offset to continue from.
   *
   * On Android the native layer turns `resumeData` into `Range: bytes=N-` and
   * opens the destination in append mode, so the offset is simply the current
   * partial file size. On iOS `resumeData` is an opaque NSURLSession blob that
   * embeds the original request headers (i.e. the access token), so it is never
   * persisted — a partial file with no live in-memory task is restarted instead.
   */
  private resolveResumeOffset(
    partialBytes: number,
    totalBytes: number,
    quality?: DownloadQuality
  ): number {
    if (isTranscodedQuality(quality)) return 0;
    if (partialBytes <= 0) return 0;
    if (totalBytes > 0 && partialBytes >= totalBytes) return 0;
    return Platform.OS === "android" ? partialBytes : 0;
  }

  /**
   * Discards a partial file and restarts the transfer from byte 0 exactly once,
   * so a source that ignores HTTP Range can never leave a concatenated file behind.
   */
  private async restartFromZero(
    itemId: string,
    localPath: string,
    reason: string
  ): Promise<void> {
    const item = this.downloads.get(itemId);
    if (!item) return;

    if (this.corruptionRestarted.has(itemId)) {
      // Only one automatic restart — never loop against a source without Range support.
      logger.error(`[DownloadManager] Restart already attempted for ${itemId} (${reason}).`);
      this.markFailed(itemId, reason);
      return;
    }
    this.corruptionRestarted.add(itemId);

    await FileSystem.deleteAsync(localPath, { idempotent: true }).catch(() => {});
    if (item.localPath !== localPath) {
      await FileSystem.deleteAsync(item.localPath, { idempotent: true }).catch(() => {});
    }

    this.resumeOffsets.set(itemId, 0);
    item.bytesDownloaded = 0;
    item.totalBytes = 0;
    item.progress = 0;
    item.status = "downloading";
    item.error = undefined;
    this.schedulePersist();
    this.notify();

    this.executeDownload(itemId);
  }

  /**
   * Applies the HTTP outcome of a transfer and enforces the resume safety rules.
   */
  private async handleDownloadResult(
    itemId: string,
    localPath: string,
    result: DownloadResultLike,
    metadata?: Partial<OfflineMediaRecord>,
    jobGeneration?: number
  ): Promise<void> {
    const downloadItem = this.downloads.get(itemId);
    if (!downloadItem) return;

    const status = result.status ?? 0;
    const resumeOffset = this.resumeOffsets.get(itemId) ?? 0;
    const config = this.downloadConfigs.get(itemId);
    const quality = config?.quality ?? config?.options?.quality ?? "original";
    const isTranscode = isTranscodedQuality(quality);

    logger.info(
      `[DownloadManager] Result ${itemId}: HTTP ${status}, ` +
      `resumeOffset=${resumeOffset}, uri=${result.uri ? "present" : "absent"}`
    );
    this.logLifecycle(itemId, "downloadAsync resolved", {
      http: status,
      uri: result.uri ? "present" : "absent"
    });

    // Bounded authorization recovery: refresh once, rebuild the request from the
    // fresh session, retry once, never loop.
    if ((status === 401 || status === 403) && !this.authRetried.has(itemId)) {
      this.authRetried.add(itemId);
      logger.warn(`[DownloadManager] HTTP ${status} for ${itemId} — refreshing session once.`);

      // Drop any caller-supplied headers (now stale) so resolveRequest rebuilds
      // the request from the refreshed secure session instead of resending the
      // token that was just rejected.
      const config = this.downloadConfigs.get(itemId);
      if (config) {
        config.options = config.options
          ? { ...config.options, headers: undefined }
          : config.options;
        config.restored = true;
      }

      this.authContext = await getDownloadAuthContext();
      this.executeDownload(itemId);
      return;
    }

    // 416 — requested range not satisfiable: either the file is already whole,
    // or the recorded offset is stale and the transfer must start over.
    if (status === 416 && !isTranscode) {
      const size = await this.getExistingFileSize(localPath);
      if (downloadItem.totalBytes > 0 && isFileComplete(size, downloadItem.totalBytes)) {
        await this.completeDownload(itemId, size, { ...metadata, localPath }, jobGeneration);
        return;
      }
      await this.restartFromZero(itemId, localPath, "Plage HTTP non satisfiable");
      return;
    }

    // We asked to continue from an offset but the server returned the FULL body.
    // The native layer appends on resume, so the file is now corrupt.
    if (!isTranscode && resumeOffset > 0 && status === 200) {
      logger.warn(
        `[DownloadManager] Source ignored Range for ${itemId} — discarding corrupt partial file.`
      );
      await this.restartFromZero(itemId, localPath, "Reprise non supportée par la source");
      return;
    }

    if (status >= 400) {
      // Keep the partial file: authorization and network failures are recoverable.
      logger.error(`[DownloadManager] HTTP ${status} while downloading ${itemId}.`);
      this.markFailed(itemId, `Erreur HTTP ${status} lors du téléchargement`);
      return;
    }

    if (!result.uri) return;

    // Integrity check — never mark a file complete that is missing or short.
    // For a transcode, expectedBytes is presentation/disk-planning metadata only:
    // it is NOT an integrity boundary because the final encoded size is unknown.
    const finalSize = await this.getExistingFileSize(result.uri);
    const authoritativeExpectedSize = isTranscode ? 0 : downloadItem.totalBytes;
    if (
      finalSize <= 0 ||
      (authoritativeExpectedSize > 0 && finalSize < authoritativeExpectedSize)
    ) {
      logger.error(
        `[DownloadManager] Incomplete file for ${itemId} (${finalSize}/${authoritativeExpectedSize} bytes).`
      );
      this.markFailed(itemId, "Fichier téléchargé incomplet");
      return;
    }

    logger.info(`[DownloadManager] Download complete: ${downloadItem.title} (${finalSize} bytes)`);
    await this.completeDownload(itemId, finalSize, { ...metadata, localPath: result.uri }, jobGeneration);
  }

  private async executeDownload(itemId: string): Promise<void> {
    const downloadItem = this.downloads.get(itemId);
    const config = this.downloadConfigs.get(itemId);
    if (!downloadItem || !config) return;

    // Exactly one native transfer per item. A duplicate retry/processQueue tick
    // must never create a second writer for the same destination file.
    if (this.activeTasks.has(itemId)) {
      this.logLifecycle(itemId, "native task already active; duplicate start ignored");
      return;
    }

    const quality = config.quality ?? config.options?.quality ?? "original";
    const isTranscode = isTranscodedQuality(quality);

    const wifiOnly = usePlaybackPreferencesStore.getState().preferences.downloadWifiOnly;
    if (wifiOnly) {
      const isWifi = await isWifiConnected();
      if (!isWifi) {
        // DWN-03: stay queued and wait for Wi-Fi instead of transitioning to failed.
        logger.warn(`[DownloadManager] Waiting for Wi-Fi before ${downloadItem.title}`);
        downloadItem.status = "queued";
        downloadItem.error = WIFI_REQUIRED_ERROR;
        if (!this.queue.includes(itemId)) {
          this.queue.push(itemId);
        }
        this.schedulePersist();
        this.notify();
        return;
      }
    }

    const { item, metadata } = config;
    const localPath = downloadItem.localPath;

    if (typeof FileSystem.createDownloadResumable !== "function") {
      logger.error(`[DownloadManager] FileSystem.createDownloadResumable is not available for ${itemId}`);
      this.failDownload(itemId, "Moteur de téléchargement non disponible");
      return;
    }

    if (!localPath || !localPath.startsWith("file://")) {
      logger.error(`[DownloadManager] Invalid localPath for ${itemId}: "${localPath}"`);
      this.failDownload(itemId, "Chemin de destination local invalide");
      return;
    }

    const request = await this.resolveRequest(itemId);
    if (this.downloadConfigs.get(itemId) !== config || this.downloads.get(itemId) !== downloadItem) return;
    if (!request) {
      // No usable Jellyfin session: keep the partial file and metadata so the
      // download can resume after signing back into the same server.
      logger.warn(`[DownloadManager] No usable session for ${item.itemId} — pausing until re-auth.`);
      this.markAuthRequired(itemId);
      return;
    }

    logger.info(`[DownloadManager] Executing download: ${item.title} -> ${localPath}`);

    try {
      // Reconcile against the real partial file before starting.
      let partialBytes = await this.getExistingFileSize(localPath);

      logger.info(
        `[DownloadManager] Resume check ${itemId}: partialBytes=${partialBytes}, ` +
        `totalBytes=${downloadItem.totalBytes}, quality=${quality}, platform=${Platform.OS}`
      );

      // Reconstructed transcoded requests are new live streams, not resumable
      // artifacts. Never append a new stream onto bytes from an older request.
      if (isTranscode && partialBytes > 0) {
        this.logLifecycle(itemId, "transcode restart from zero", {
          partialBytes,
          reason: "task-loss-or-retry"
        });
        await FileSystem.deleteAsync(localPath, { idempotent: true }).catch(() => {});
        partialBytes = 0;
        downloadItem.bytesDownloaded = 0;
        downloadItem.totalBytes = 0;
        downloadItem.progress = 0;
        downloadItem.isEstimatedTotal = (downloadItem.expectedBytes ?? 0) > 0;
        this.resumeOffsets.set(itemId, 0);
        this.schedulePersist();
        this.notify();
      }

      if (
        !isTranscode &&
        downloadItem.totalBytes > 0 &&
        isFileComplete(partialBytes, downloadItem.totalBytes)
      ) {
        // Original-file download already complete on disk — no transfer needed.
        await this.completeDownload(item.itemId, partialBytes, { ...metadata, localPath });
        return;
      }

      // DWN-01: re-check free space at execution time, accounting for the bytes
      // already downloaded. Refuse cleanly rather than writing into a full disk.
      const storageCheck = await this.evaluateStorageForDownload(
        partialBytes,
        downloadItem.expectedBytes,
        downloadItem.totalBytes
      );
      if (!storageCheck.sufficient) {
        logger.warn(
          `[DownloadManager] Insufficient space for ${item.itemId}: ` +
          `requires ${storageCheck.requiredBytes}, available ${storageCheck.availableBytes}.`
        );
        this.markFailed(item.itemId, INSUFFICIENT_STORAGE_ERROR);
        return;
      }

      const jobGeneration = this.beginJobGeneration(item.itemId);
      const resumeOffset = this.resolveResumeOffset(
        partialBytes,
        downloadItem.totalBytes,
        quality
      );
      logger.info(
        `[DownloadManager] resumeOffset=${resumeOffset} for ${itemId} ` +
        `(will pass resumeData=${resumeOffset > 0 ? String(resumeOffset) : "none"})`
      );

      if (resumeOffset === 0 && partialBytes > 0) {
        // A zero-offset reconstruction must never append to an existing file.
        // This covers iOS originals and any defensive fallback path.
        logger.info(
          `[DownloadManager] Discarding non-resumable partial file for ${item.itemId}.`
        );
        await FileSystem.deleteAsync(localPath, { idempotent: true }).catch(() => {});
        partialBytes = 0;
        downloadItem.bytesDownloaded = 0;
        downloadItem.totalBytes = 0;
        downloadItem.progress = 0;
      }

      if (this.downloadConfigs.get(itemId) !== config || this.downloads.get(itemId) !== downloadItem) return;
      const downloadResumable = FileSystem.createDownloadResumable(
        request.url,
        localPath,
        { headers: request.headers },
        (progressData) => {
          this.updateProgress(
            item.itemId,
            progressData.totalBytesWritten,
            progressData.totalBytesExpectedToWrite
          );
        },
        resumeOffset > 0 ? String(resumeOffset) : undefined
      );

      this.resumeOffsets.set(item.itemId, resumeOffset);
      this.activeTasks.set(item.itemId, downloadResumable);
      this.logLifecycle(item.itemId, "native task created", {
        mode: isTranscode ? "transcode" : "original",
        resumeOffset,
        appState: AppState.currentState
      });
      this.syncForegroundService();

      // Execute download in background
      downloadResumable
        .downloadAsync()
        .then(async (result) => {
          this.activeTasks.delete(item.itemId);
          if (result) {
            await this.handleDownloadResult(item.itemId, localPath, result, metadata, jobGeneration);
          }
        })
        .catch((err) => {
          this.activeTasks.delete(item.itemId);
          this.logLifecycle(item.itemId, "downloadAsync rejected");
          logger.error(`[DownloadManager] Download error for ${item.itemId}:`, err?.message || err);
          // DWN-01: a full disk is a distinct, actionable failure. The item is
          // never marked completed and the partial file is kept for a later retry.
          if (isDiskFullError(err)) {
            this.markFailed(item.itemId, STORAGE_FULL_ERROR);
            return;
          }
          // Keep the partial file so a retry can genuinely resume it.
          this.markFailed(item.itemId, err?.message || "Échec du téléchargement");
        });
    } catch (err: any) {
      this.activeTasks.delete(item.itemId);
      logger.error(`[DownloadManager] Initialization error for ${item.itemId}:`, err?.message || err);
      if (isDiskFullError(err)) {
        this.markFailed(item.itemId, STORAGE_FULL_ERROR);
        return;
      }
      this.markFailed(item.itemId, err?.message || "Erreur d'initialisation du téléchargement");
    }
  }

  public processQueue(): void {
    const activeCount = Array.from(this.downloads.values()).filter(
      (d) => d.status === "downloading"
    ).length;
    const availableSlots = MAX_CONCURRENT_DOWNLOADS - activeCount;

    for (let i = 0; i < availableSlots && this.queue.length > 0; i++) {
      const nextId = this.queue.shift();
      if (!nextId) break;

      const nextItem = this.downloads.get(nextId);
      if (nextItem && nextItem.status === "queued") {
        nextItem.status = "downloading";
        this.executeDownload(nextId);
      }
    }

    this.notify();
  }

  public async retryDownload(itemId: string): Promise<void> {
    const config = this.downloadConfigs.get(itemId);
    if (!config) return;

    // Never spawn a second writer while the original native task is still live.
    if (this.activeTasks.has(itemId)) {
      this.logLifecycle(itemId, "retry ignored; native task still active");
      return;
    }

    // A manual retry gets a fresh authorization and restart budget.
    this.authRetried.delete(itemId);
    this.corruptionRestarted.delete(itemId);

    const retryOptions: DownloadOptions = {
      ...(config.options ?? {}),
      quality: config.quality ?? config.options?.quality,
      identity: config.identity ?? config.options?.identity
    };
    await this.startDownload(config.item, config.metadata, retryOptions);
  }

  public updateProgress(
    itemId: string,
    bytesDownloaded: number,
    totalBytes: number
  ): void {
    const item = this.downloads.get(itemId);
    if (!item || item.status !== "downloading") return;

    const config = this.downloadConfigs.get(itemId);
    const quality = config?.quality ?? config?.options?.quality ?? "original";
    const isTranscode = isTranscodedQuality(quality);

    // For live transcodes, callback totalBytesExpectedToWrite is not an
    // authoritative final media size. Keep it out of totalBytes/integrity and use
    // the duration/bitrate estimate for presentation only.
    const realTotal = !isTranscode && totalBytes > 0 ? totalBytes : 0;
    const estimatedTotal =
      isTranscode && item.expectedBytes && item.expectedBytes > 0
        ? item.expectedBytes
        : 0;
    const displayTotal = realTotal > 0 ? realTotal : estimatedTotal;

    // Calculate speed and ETA
    const now = Date.now();
    const prev = this.speedTrackers.get(itemId);
    if (prev) {
      const timeDelta = (now - prev.timestamp) / 1000;
      if (timeDelta >= 0.5) {
        const bytesDelta = bytesDownloaded - prev.bytes;
        if (bytesDelta >= 0) {
          const currentSpeed = bytesDelta / timeDelta;
          const smoothedSpeed =
            prev.speed > 0 ? prev.speed * 0.4 + currentSpeed * 0.6 : currentSpeed;
          item.speedBytesPerSecond = Math.round(smoothedSpeed);

          if (displayTotal > bytesDownloaded && smoothedSpeed > 1024) {
            item.estimatedSecondsRemaining = Math.round(
              (displayTotal - bytesDownloaded) / smoothedSpeed
            );
          } else {
            item.estimatedSecondsRemaining = undefined;
          }

          this.speedTrackers.set(itemId, {
            timestamp: now,
            bytes: bytesDownloaded,
            speed: smoothedSpeed
          });
        }
      }
    } else {
      this.speedTrackers.set(itemId, {
        timestamp: now,
        bytes: bytesDownloaded,
        speed: 0
      });
    }

    const previouslyAtTransportTotal =
      totalBytes > 0 && bytesDownloaded >= totalBytes;

    item.bytesDownloaded = bytesDownloaded;
    item.totalBytes = realTotal;
    item.isEstimatedTotal = isTranscode && estimatedTotal > 0;
    if (isTranscode) {
      // An estimate may be lower than the real encoded size. Never display 100 %
      // before the authoritative completion transaction commits.
      item.progress =
        estimatedTotal > 0
          ? Math.min(0.95, bytesDownloaded / estimatedTotal)
          : 0;
    } else {
      item.progress =
        realTotal > 0
          ? Math.min(0.99, bytesDownloaded / realTotal)
          : 0;
    }

    // PROGRESS != COMPLETION.
    //
    // A progress callback only reports bytes handed to the native writer. It does
    // NOT prove the transfer is closed, that the HTTP result is valid, that the
    // file is whole, or that the offline catalog was saved. Reaching the reported
    // total must therefore never finalize the job: the item stays `downloading`
    // and only `completeDownload()` — driven by a resolved `downloadAsync()` —
    // may commit it. Falling through also guarantees the 100 % sample still flows
    // into the throttled persistence + foreground refresh below instead of being
    // dropped by an early return.
    if (previouslyAtTransportTotal) {
      this.logLifecycle(itemId, "transport progress reached reported total; waiting-native-completion", {
        mode: isTranscode ? "transcode" : "original"
      });
    }

    // Progress ticks are throttled — writing on every tick would hammer storage
    // during a multi-gigabyte transfer. Resume relies on the real file size anyway.
    const marker = this.progressPersistMarkers.get(itemId);
    const progressPersistDue =
      !marker ||
      now - marker.at >= PROGRESS_PERSIST_INTERVAL_MS ||
      Math.abs(item.progress - marker.progress) >= PROGRESS_PERSIST_MIN_DELTA;

    if (progressPersistDue) {
      this.progressPersistMarkers.set(itemId, { at: now, progress: item.progress });
      this.schedulePersist();
      // Refresh the foreground notification on the same throttle.
      this.syncForegroundService();
    }

    this.notify();
  }

  public async pauseDownload(itemId: string): Promise<void> {
    const item = this.downloads.get(itemId);
    if (!item || item.status !== "downloading") return;

    this.speedTrackers.delete(itemId);
    this.progressPersistMarkers.delete(itemId);
    item.speedBytesPerSecond = undefined;
    item.estimatedSecondsRemaining = undefined;

    const task = this.activeTasks.get(itemId);
    if (task && typeof task.pauseAsync === "function") {
      try {
        await task.pauseAsync();
      } catch {
        // Safe execution
      }
    }

    item.status = "paused";
    this.schedulePersist();
    this.notify();
    this.processQueue();
    this.syncForegroundService();
  }

  public async resumeDownload(itemId: string): Promise<void> {
    const item = this.downloads.get(itemId);
    if (!item || item.status !== "paused") return;

    const wifiOnly = usePlaybackPreferencesStore.getState().preferences.downloadWifiOnly;
    if (wifiOnly) {
      const isWifi = await isWifiConnected();
      if (!isWifi) {
        // DWN-03: waiting for the network is not a failure.
        item.status = "queued";
        item.error = WIFI_REQUIRED_ERROR;
        if (!this.queue.includes(itemId)) {
          this.queue.unshift(itemId);
        }
        this.schedulePersist();
        this.notify();
        return;
      }
    }

    // A manual resume is a fresh attempt: the user may have just re-authenticated.
    this.authRetried.delete(itemId);
    this.corruptionRestarted.delete(itemId);

    const activeCount = Array.from(this.downloads.values()).filter(
      (d) => d.status === "downloading"
    ).length;

    if (activeCount < MAX_CONCURRENT_DOWNLOADS) {
      item.status = "downloading";
      item.error = undefined;
      const task = this.activeTasks.get(itemId);
      if (task && typeof task.resumeAsync === "function") {
        try {
          task.resumeAsync().catch(() => {});
        } catch {
          // Safe execution
        }
      } else {
        // No live task after a process death — rebuild it from the partial file.
        this.executeDownload(itemId);
      }
    } else {
      item.status = "queued";
      if (!this.queue.includes(itemId)) {
        this.queue.unshift(itemId);
      }
    }

    this.schedulePersist();
    this.notify();
  }

  public async cancelDownload(itemId: string): Promise<void> {
    const item = this.downloads.get(itemId);
    if (!item) return;

    this.speedTrackers.delete(itemId);
    this.progressPersistMarkers.delete(itemId);
    this.resumeOffsets.delete(itemId);
    this.authRetried.delete(itemId);
    this.corruptionRestarted.delete(itemId);
    this.completionNotified.delete(itemId);
    // DWN-05: any in-flight finalization for this item must be discarded.
    this.invalidateJobGeneration(itemId);
    this.queue = this.queue.filter((id) => id !== itemId);

    const task = this.activeTasks.get(itemId);
    if (task && typeof task.cancelAsync === "function") {
      try {
        await task.cancelAsync();
      } catch {
        // Safe execution
      }
      this.activeTasks.delete(itemId);
    }

    if (item.localPath && typeof FileSystem.deleteAsync === "function") {
      FileSystem.deleteAsync(item.localPath, { idempotent: true }).catch(() => {});
    }

    item.status = "canceled";
    this.downloads.delete(itemId);

    // Remove from persistence immediately
    this.schedulePersist();
    this.notify();
    this.processQueue();
    this.syncForegroundService();
  }

  /**
   * Commits the terminal `completed` state.
   *
   * PRIVATE BY DESIGN: only `completeDownload()` may call this, never a progress
   * callback. Any other caller would reintroduce progress != completion.
   */
  private markCompleted(itemId: string, totalBytes: number): void {
    const item = this.downloads.get(itemId);
    if (!item) return;

    this.activeTasks.delete(itemId);
    this.speedTrackers.delete(itemId);
    this.progressPersistMarkers.delete(itemId);
    item.speedBytesPerSecond = undefined;
    item.estimatedSecondsRemaining = undefined;
    item.status = "completed";
    item.progress = 1.0;
    item.bytesDownloaded = totalBytes;
    item.totalBytes = totalBytes;
    item.completedAt = Date.now();
    this.logLifecycle(itemId, "completed", { bytes: totalBytes });
    this.schedulePersist();
    this.notify();
    this.syncForegroundService();
  }

  /**
   * Authoritative completion entry point — the ONLY path that may transition a
   * download to `completed`.
   *
   * Idempotent: a second request while the first is finalizing, or after the item
   * is already completed, is ignored. The transaction itself (file verification,
   * catalog save, generation guard, exactly-once notification) lives in
   * `finalizeDownload()`. A progress callback must never call this.
   */
  public async completeDownload(
    itemId: string,
    totalBytes: number,
    metadata?: Partial<OfflineMediaRecord>,
    jobGeneration?: number
  ): Promise<void> {
    const item = this.downloads.get(itemId);
    if (!item) return;

    // Already committed — idempotent no-op (also prevents a duplicate success
    // notification from a retried/reconciled completion).
    if (item.status === "completed") return;

    // A finalization for this item is already running — never run two at once.
    if (this.finalizationInFlight.has(itemId)) {
      logger.warn(
        `[DownloadManager] Duplicate completion request for ${itemId} ignored (finalization in flight).`
      );
      return;
    }

    this.finalizationInFlight.add(itemId);
    try {
      await this.finalizeDownload(itemId, totalBytes, metadata, jobGeneration);
    } finally {
      this.finalizationInFlight.delete(itemId);
    }
  }

  private async finalizeDownload(
    itemId: string,
    totalBytes: number,
    metadata?: Partial<OfflineMediaRecord>,
    jobGeneration?: number
  ): Promise<void> {
    const item = this.downloads.get(itemId);
    if (!item) return;

    // DWN-05: snapshot the job generation. If the user deletes/cancels the item
    // while we are finalizing, the generation changes and this completion is
    // discarded instead of resurrecting a catalog entry.
    const generation = jobGeneration ?? this.jobGenerations.get(itemId) ?? 0;

    // 1. Transition: DOWNLOADING -> FINALIZING
    this.activeTasks.delete(itemId);
    this.speedTrackers.delete(itemId);
    this.progressPersistMarkers.delete(itemId);
    item.speedBytesPerSecond = undefined;
    item.estimatedSecondsRemaining = undefined;
    item.status = "finalizing";
    item.progress = Math.min(0.99, Math.max(item.progress, 0.95));
    item.bytesDownloaded = totalBytes;
    item.totalBytes = totalBytes;

    this.logLifecycle(itemId, "finalizing", { bytes: totalBytes });

    // Persist immediately in finalizing state to protect crash window
    this.schedulePersist();
    this.notify();
    this.syncForegroundService();

    // 2. Validation du fichier sur disque
    const finalLocalPath = metadata?.localPath || item.localPath;
    item.localPath = finalLocalPath;

    let finalSize = 0;
    try {
      finalSize = await this.getExistingFileSize(finalLocalPath);
    } catch (e: any) {
      logger.warn(`[DownloadManager] Error checking file size during finalization for ${itemId}:`, e?.message || e);
    }

    if (finalSize <= 0 && totalBytes > 0) {
      logger.error(`[DownloadManager] File missing or empty on disk during finalization for ${itemId}`);
      this.failDownload(itemId, "Fichier téléchargé introuvable ou corrompu sur le disque");
      return;
    }

    const verifiedSize = finalSize > 0 ? finalSize : totalBytes;

    // 3. Persistence du catalogue offline
    const record: OfflineMediaRecord = {
      itemId: item.itemId,
      title: item.title,
      type: item.type,
      year: item.year,
      localPath: finalLocalPath,
      fileSizeBytes: verifiedSize,
      totalTicks: metadata?.totalTicks || 0,
      playbackPositionTicks: metadata?.playbackPositionTicks || 0,
      overview: metadata?.overview,
      posterPath: metadata?.posterPath || item.posterPath,
      seriesPosterPath: metadata?.seriesPosterPath || item.seriesPosterPath,
      posterLocalPath: metadata?.posterLocalPath || item.posterLocalPath,
      seriesId: item.seriesId,
      seriesName: item.seriesName,
      seasonIndex: item.seasonIndex,
      episodeIndex: item.episodeIndex,
      savedAt: Date.now()
    };

    const configIdentity = this.downloadConfigs.get(itemId)?.identity;
    const offlineScope = configIdentity
      ? { serverId: configIdentity.serverId, userId: configIdentity.userId }
      : this.activeScope ?? undefined;

    try {
      await offlineStorageService.saveOfflineMedia(record, offlineScope);
    } catch (err: any) {
      logger.error(
        `[DownloadManager] Failed to save offline media for ${itemId}:`,
        err?.message || err
      );
      this.failDownload(
        itemId,
        `Échec de l'enregistrement dans le catalogue hors-ligne: ${err?.message || err}`
      );
      return;
    }

    this.logLifecycle(itemId, "catalog saved", { bytes: verifiedSize });

    // Delete race guard: the catalog write is the slow step. If the item was
    // removed or its job invalidated while it was in flight, undo the catalog
    // entry and never claim completion.
    const stillCurrent =
      this.downloads.get(itemId) === item &&
      (this.jobGenerations.get(itemId) ?? generation) === generation;
    if (!stillCurrent) {
      logger.warn(
        `[DownloadManager] Completion for ${itemId} discarded (item removed during finalization).`
      );
      await offlineStorageService
        .deleteOfflineMedia(itemId, offlineScope)
        .catch(() => {});
      return;
    }

    // 4. Completed: mark completed only after persistent catalog save is guaranteed
    this.markCompleted(itemId, verifiedSize);

    // 5. Notify user of completed download — EXACTLY ONCE per committed
    // completion, and only after the catalog write succeeded.
    if (!this.completionNotified.has(itemId)) {
      this.completionNotified.add(itemId);
      notificationService
        .notifyDownloadComplete(item.title, item.itemId, item.type)
        .catch(() => {});
    }

    // 6. Retrait de la queue & promotion suivante
    this.schedulePersist();
    this.notify();
    this.processQueue();
    this.syncForegroundService();
  }

  /**
   * Explicitly fails a download, cancels any native task, cleans up references,
   * persists state, notifies observers, updates foreground service, and frees the slot.
   */
  public failDownload(itemId: string, error: string): void {
    const task = this.activeTasks.get(itemId);
    if (task && typeof task.cancelAsync === "function") {
      try {
        task.cancelAsync().catch(() => {});
      } catch {
        // Safe execution
      }
    }
    this.activeTasks.delete(itemId);
    this.markFailed(itemId, error);
  }

  public markFailed(itemId: string, error: string): void {
    const item = this.downloads.get(itemId);
    if (!item) return;

    this.activeTasks.delete(itemId);
    this.speedTrackers.delete(itemId);
    this.progressPersistMarkers.delete(itemId);
    item.speedBytesPerSecond = undefined;
    item.estimatedSecondsRemaining = undefined;
    item.status = "failed";
    item.error = error;
    // The partial file and its resume offset are deliberately kept so a later
    // retry can continue the transfer instead of starting over.
    this.schedulePersist();
    this.notify();
    this.processQueue();
    this.syncForegroundService();
  }

  /**
   * Parks a download that cannot be authenticated. The partial file and the
   * metadata stay intact so it can resume after signing back into the server.
   */
  private markAuthRequired(itemId: string): void {
    const item = this.downloads.get(itemId);
    if (!item) return;

    this.speedTrackers.delete(itemId);
    this.progressPersistMarkers.delete(itemId);
    item.speedBytesPerSecond = undefined;
    item.estimatedSecondsRemaining = undefined;
    item.status = "paused";
    item.error = AUTH_REQUIRED_ERROR;
    this.schedulePersist();
    this.notify();
    this.processQueue();
    this.syncForegroundService();
  }
}

export const downloadManager = new DownloadManager();
