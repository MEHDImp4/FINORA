import AsyncStorage from "@react-native-async-storage/async-storage";
import { DownloadItem, DownloadStatus, OfflineMediaRecord } from "./types";
import { DownloadQuality } from "./downloadQuality";
import { DownloadIdentity } from "./downloadAuthContext";
import { DownloadScope, getDownloadScopeKey } from "./downloadPaths";
import { isCredentialQueryParameter } from "../../core/network/credentialOrigin";
import { logger } from "../../core/network/logger";

export interface DownloadOptions {
  headers?: Record<string, string>;
  /** Jellyfin quality profile used to build the URL. Persisted so it can be rebuilt. */
  quality?: DownloadQuality;
  /** Non-sensitive Jellyfin identity, so the download stays bound to its server/user. */
  identity?: DownloadIdentity;
}

export interface StoredDownloadTask {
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

/** Persistence boundary; scheduling and native transfers stay in DownloadManager. */
export class DownloadQueuePersistence {
  /**
   * Serializes and writes the current download state to AsyncStorage.
   *
   * INVARIANT: an item may only be absent from this snapshot if it is
   * authoritatively `completed` (committed by `completeDownload`) or
   * `canceled`. Every other state — including `downloading` and `finalizing` —
   * MUST be persisted, so a process death can never silently drop pending work.
   * Tokens are stripped from URLs before persistence.
   */
  public async write(
    scope: DownloadScope | null,
    downloads: ReadonlyMap<string, DownloadItem>,
    configs: ReadonlyMap<string, StoredDownloadTask>,
    resumeOffsets: ReadonlyMap<string, number>,
    queue: readonly string[]
  ): Promise<void> {
    try {
      const entries: PersistedDownloadEntry[] = [];

      const queueKey = scope ? getScopedDownloadQueueKey(scope) : DOWNLOAD_QUEUE_STORAGE_KEY;
      const orderKey = scope
        ? getScopedDownloadOrderKey(scope)
        : DOWNLOAD_QUEUE_ORDER_STORAGE_KEY;

      for (const [itemId, item] of downloads.entries()) {
        // Skip completed and canceled — they don't need restoration
        if (item.status === "completed" || item.status === "canceled") continue;

        const config = configs.get(itemId);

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
          resumeOffset: resumeOffsets.get(itemId),
          expectedBytes: item.expectedBytes,
          metadata: config?.metadata
        });
      }

      await AsyncStorage.setItem(queueKey, JSON.stringify(entries));
      await AsyncStorage.setItem(orderKey, JSON.stringify(queue.slice()));
    } catch (err: any) {
      logger.warn("[DownloadManager] Failed to persist queue:", err?.message ?? err);
    }
  }

  public async readEntries(key: string): Promise<PersistedDownloadEntry[] | null> {
    return this.parseEntries(await AsyncStorage.getItem(key));
  }

  /**
   * Reads the persisted queue order (FIFO position of queued item ids).
   * Tolerant of missing/corrupt data — order then falls back to file order.
   */
  public async readOrder(scope?: DownloadScope | null): Promise<string[]> {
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
  private parseEntries(raw: string | null): PersistedDownloadEntry[] | null {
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
  public async removeMigratedLegacyEntries(scope: DownloadScope): Promise<void> {
    try {
      const legacy = this.parseEntries(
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

}
