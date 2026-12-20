import AsyncStorage from "@react-native-async-storage/async-storage";
import * as FileSystem from "expo-file-system/legacy";
import { OfflineMediaRecord, SyncQueueEntry } from "./types";
import { DOWNLOAD_ROOT_DIR, sanitizePathSegment, buildDownloadRelativePath } from "./downloadPaths";

/**
 * DWN-05 — a suspect file is only deleted once it is clearly past any
 * in-flight finalization window. Keeping one orphan a little longer is always
 * preferable to deleting a valid file that is still being written.
 */
export const ORPHAN_FILE_MIN_AGE_MS = 10 * 60 * 1000;

/** Legacy unscoped keys kept only for a safe one-account migration. */
export const OFFLINE_CATALOG_STORAGE_KEY = "@finora_offline_catalog";
export const OFFLINE_SYNC_QUEUE_STORAGE_KEY = "@finora_offline_sync_queue";

// Mirrored from the auth/server managers to keep this storage layer independent
// from Jellyfin runtime singletons and avoid circular imports.
const ACTIVE_SESSION_STORAGE_KEY = "finora_active_session";
const SAVED_ACCOUNTS_STORAGE_KEY = "finora_saved_accounts";
const DOWNLOAD_QUEUE_STORAGE_KEY = "@finora_download_queue";

export interface OfflineStorageScope {
  serverId: string;
  userId: string;
}

function isValidScope(scope: Partial<OfflineStorageScope> | null | undefined): scope is OfflineStorageScope {
  return Boolean(scope?.serverId && scope?.userId);
}

function getScopeSuffix(scope: OfflineStorageScope): string {
  return `${encodeURIComponent(scope.serverId)}:${encodeURIComponent(scope.userId)}`;
}

export function getScopedOfflineCatalogKey(scope: OfflineStorageScope): string {
  return `${OFFLINE_CATALOG_STORAGE_KEY}:${getScopeSuffix(scope)}`;
}

export function getScopedOfflineSyncQueueKey(scope: OfflineStorageScope): string {
  return `${OFFLINE_SYNC_QUEUE_STORAGE_KEY}:${getScopeSuffix(scope)}`;
}

function parseArray<T>(raw: string | null): T[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

export class OfflineStorageService {
  /** Serialize catalog mutations across service instances for the same account. */
  private static catalogMutations = new Map<string, Promise<unknown>>();

  private async withCatalogMutation<T>(scope: OfflineStorageScope, work: () => Promise<T>): Promise<T> {
    const key = getScopedOfflineCatalogKey(scope);
    const previous = OfflineStorageService.catalogMutations.get(key) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(work);
    OfflineStorageService.catalogMutations.set(key, current);
    try {
      return await current;
    } finally {
      if (OfflineStorageService.catalogMutations.get(key) === current) {
        OfflineStorageService.catalogMutations.delete(key);
      }
    }
  }

  private async readCatalogForMutation(scope: OfflineStorageScope): Promise<OfflineMediaRecord[]> {
    await this.migrateLegacyIfSafe(scope);
    const raw = await AsyncStorage.getItem(getScopedOfflineCatalogKey(scope));
    if (raw === null) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new Error("Invalid offline catalog");
    return parsed as OfflineMediaRecord[];
  }

  private fixedScope?: OfflineStorageScope;
  private migrationCheckedScopes = new Set<string>();

  constructor(scope?: OfflineStorageScope) {
    this.fixedScope = isValidScope(scope) ? scope : undefined;
  }

  private async getActiveScope(): Promise<OfflineStorageScope | null> {
    if (this.fixedScope) return this.fixedScope;

    try {
      const raw = await AsyncStorage.getItem(ACTIVE_SESSION_STORAGE_KEY);
      if (!raw) return null;
      const descriptor = JSON.parse(raw) as Partial<OfflineStorageScope>;
      return isValidScope(descriptor)
        ? { serverId: descriptor.serverId, userId: descriptor.userId }
        : null;
    } catch {
      return null;
    }
  }

  /**
   * DownloadManager already persists non-sensitive serverId/userId beside every
   * pending download. Prefer that identity when a completed download is saved so
   * switching accounts while a transfer is running cannot assign the file to the
   * newly active account.
   */
  private async getDownloadScope(itemId: string): Promise<OfflineStorageScope | null> {
    try {
      const raw = await AsyncStorage.getItem(DOWNLOAD_QUEUE_STORAGE_KEY);
      const entries = parseArray<{
        itemId?: string;
        serverId?: string;
        userId?: string;
      }>(raw);
      const entry = entries.find(
        (candidate) =>
          candidate.itemId === itemId && candidate.serverId && candidate.userId
      );
      return entry && isValidScope(entry)
        ? { serverId: entry.serverId, userId: entry.userId }
        : null;
    } catch {
      return null;
    }
  }

  private async resolveScope(
    explicitScope?: OfflineStorageScope,
    itemIdForDownloadLookup?: string
  ): Promise<OfflineStorageScope | null> {
    if (isValidScope(explicitScope)) return explicitScope;
    if (this.fixedScope) return this.fixedScope;

    if (itemIdForDownloadLookup) {
      const downloadScope = await this.getDownloadScope(itemIdForDownloadLookup);
      if (downloadScope) return downloadScope;
    }

    return this.getActiveScope();
  }

  /**
   * Legacy v1 data used global keys. It is safe to migrate automatically only
   * when FINORA has exactly one saved account and that account is the active
   * scope. With multiple accounts ownership is ambiguous, so legacy data remains
   * inaccessible rather than being exposed to the wrong user.
   */
  private async migrateLegacyIfSafe(scope: OfflineStorageScope): Promise<void> {
    const scopeId = getScopeSuffix(scope);
    if (this.migrationCheckedScopes.has(scopeId)) return;
    this.migrationCheckedScopes.add(scopeId);

    try {
      const accounts = parseArray<Partial<OfflineStorageScope>>(
        await AsyncStorage.getItem(SAVED_ACCOUNTS_STORAGE_KEY)
      );
      const activeRaw = await AsyncStorage.getItem(ACTIVE_SESSION_STORAGE_KEY);
      const active = activeRaw ? JSON.parse(activeRaw) as Partial<OfflineStorageScope> : null;
      const isOnlyAccount =
        active?.serverId === scope.serverId && active?.userId === scope.userId &&
        accounts.length === 1 &&
        accounts[0]?.serverId === scope.serverId &&
        accounts[0]?.userId === scope.userId;

      if (!isOnlyAccount) return;

      const catalogKey = getScopedOfflineCatalogKey(scope);
      const syncKey = getScopedOfflineSyncQueueKey(scope);
      const [scopedCatalog, scopedSync, legacyCatalog, legacySync] = await Promise.all([
        AsyncStorage.getItem(catalogKey),
        AsyncStorage.getItem(syncKey),
        AsyncStorage.getItem(OFFLINE_CATALOG_STORAGE_KEY),
        AsyncStorage.getItem(OFFLINE_SYNC_QUEUE_STORAGE_KEY)
      ]);

      if (scopedCatalog === null && legacyCatalog !== null) {
        const records = parseArray<OfflineMediaRecord>(legacyCatalog);
        // Only a legacy catalog with a unique saved owner can claim an explicitly
        // recorded unscoped file. Never search by itemId or filename alone.
        for (const record of records) {
          await this.migrateLegacyFile(record, scope);
        }
        await AsyncStorage.setItem(catalogKey, JSON.stringify(records));
        await AsyncStorage.removeItem(OFFLINE_CATALOG_STORAGE_KEY);
      }

      if (scopedSync === null && legacySync !== null) {
        await AsyncStorage.setItem(syncKey, legacySync);
        await AsyncStorage.removeItem(OFFLINE_SYNC_QUEUE_STORAGE_KEY);
      }
    } catch {
      // Migration is best effort. Never fall back to exposing a global catalog.
    }
  }

  private async migrateLegacyFile(record: OfflineMediaRecord, scope: OfflineStorageScope): Promise<void> {
    if (!record?.localPath || !record.itemId || !FileSystem.documentDirectory) return;
    const safeId = sanitizePathSegment(record.itemId);
    const legacyNames = [safeId, `movie_${safeId}`, `ep_${safeId}`];
    const relative = legacyNames.map((name) => `${DOWNLOAD_ROOT_DIR}/${name}.mp4`).find(
      (path) => record.localPath === path ||
        (record.localPath.startsWith("file:///") && record.localPath.endsWith(`/${path}`))
    );
    if (!relative) return;
    const from = `${FileSystem.documentDirectory}${relative}`;
    const to = `${FileSystem.documentDirectory}${buildDownloadRelativePath(scope, record.itemId)}`;
    try {
      const source = await FileSystem.getInfoAsync(from);
      const destination = await FileSystem.getInfoAsync(to);
      if (!source.exists || source.isDirectory || destination.exists) return;
      await FileSystem.makeDirectoryAsync(to.slice(0, to.lastIndexOf("/") + 1), { intermediates: true });
      await FileSystem.moveAsync({ from, to });
      record.localPath = to;
    } catch {
      // Preserve the record and never expose an unproven global path on failure.
    }
  }

  private async getCatalogKey(scope?: OfflineStorageScope): Promise<string | null> {
    const resolved = await this.resolveScope(scope);
    if (!resolved) return null;
    await this.migrateLegacyIfSafe(resolved);
    return getScopedOfflineCatalogKey(resolved);
  }

  private async getSyncQueueKey(scope?: OfflineStorageScope): Promise<string | null> {
    const resolved = await this.resolveScope(scope);
    if (!resolved) return null;
    await this.migrateLegacyIfSafe(resolved);
    return getScopedOfflineSyncQueueKey(resolved);
  }

  /**
   * Saves or updates an offline media record in account-scoped local storage.
   * Download identity wins over the currently active session when available.
   */
  public async saveOfflineMedia(
    record: OfflineMediaRecord,
    scope?: OfflineStorageScope
  ): Promise<void> {
    const resolved = await this.resolveScope(scope, record.itemId);
    if (!resolved) return;
    await this.withCatalogMutation(resolved, async () => {
      const all = await this.readCatalogForMutation(resolved);
      const filtered = all.filter((item) => item.itemId !== record.itemId);
      filtered.push(record);
      await AsyncStorage.setItem(getScopedOfflineCatalogKey(resolved), JSON.stringify(filtered));
    });
  }

  /**
   * Retrieves a single offline media record by itemId for the active/supplied account.
   */
  public async getOfflineMedia(
    itemId: string,
    scope?: OfflineStorageScope
  ): Promise<OfflineMediaRecord | null> {
    const all = await this.getAllOfflineMedia(scope);
    const found = all.find((item) => item.itemId === itemId);
    return found || null;
  }

  /**
   * Retrieves downloaded media belonging only to the active/supplied account.
   */
  public async getAllOfflineMedia(scope?: OfflineStorageScope): Promise<OfflineMediaRecord[]> {
    try {
      const key = await this.getCatalogKey(scope);
      if (!key) return [];
      return parseArray<OfflineMediaRecord>(await AsyncStorage.getItem(key));
    } catch {
      return [];
    }
  }

  /** Return the trusted current-sandbox path without touching the filesystem. */
  private scopedMediaPath(record: OfflineMediaRecord, scope: OfflineStorageScope): string | null {
    if (!record?.localPath || !record.itemId || !FileSystem.documentDirectory) return null;
    const relative = buildDownloadRelativePath(scope, record.itemId);
    return this.matchesRelativePath(record.localPath, relative)
      ? `${FileSystem.documentDirectory}${relative}` : null;
  }

  private matchesRelativePath(stored: string, relative: string): boolean {
    return stored === relative || (stored.startsWith("file:///") && stored.endsWith(`/${relative}`));
  }

  /** Never delete directories; a storage read failure is not proof of absence. */
  private async deleteFileIfPresent(path: string): Promise<void> {
    const info = await FileSystem.getInfoAsync(path);
    if (!info.exists) return;
    if (info.isDirectory) throw new Error("Refusing to delete a directory");
    await FileSystem.deleteAsync(path, { idempotent: true });
  }

  private async deleteRecordFiles(record: OfflineMediaRecord, scope: OfflineStorageScope): Promise<void> {
    const localUri = this.scopedMediaPath(record, scope);
    if (!localUri) throw new Error("Offline file ownership cannot be verified");

    // No current writer produces local posters. Only an item-specific image
    // in the same account namespace is safe to remove, never an arbitrary URI.
    let posterUri: string | undefined;
    if (record.posterLocalPath) {
      const base = buildDownloadRelativePath(scope, record.itemId).slice(0, -4);
      const relative = ["jpg", "jpeg", "png", "webp"].map(ext => `${base}.${ext}`)
        .find(path => this.matchesRelativePath(record.posterLocalPath!, path));
      if (!relative) throw new Error("Offline poster ownership cannot be verified");
      posterUri = `${FileSystem.documentDirectory}${relative}`;
    }

    if (posterUri) await this.deleteFileIfPresent(posterUri);
    await this.deleteFileIfPresent(localUri);
  }

  /** Remove metadata only after the owned files are gone. Failed entries stay
   * in the catalog for retry; successful entries in a batch are committed. */
  private async deleteMatching(
    scope: OfflineStorageScope,
    predicate: (record: OfflineMediaRecord) => boolean
  ): Promise<{ deleted: string[]; failed: string[] }> {
    return this.withCatalogMutation(scope, async () => {
      const all = await this.readCatalogForMutation(scope);
      const deleted: string[] = [];
      const failed: string[] = [];
      const remaining: OfflineMediaRecord[] = [];
      for (const record of all) {
        if (!predicate(record)) {
          remaining.push(record);
          continue;
        }
        try {
          await this.deleteRecordFiles(record, scope);
          deleted.push(record.itemId);
        } catch {
          failed.push(record.itemId);
          remaining.push(record);
        }
      }
      if (deleted.length > 0) {
        await AsyncStorage.setItem(getScopedOfflineCatalogKey(scope), JSON.stringify(remaining));
      }
      return { deleted, failed };
    });
  }

  public async deleteOfflineMedia(itemId: string, scope?: OfflineStorageScope): Promise<void> {
    const resolved = await this.resolveScope(scope);
    if (!resolved) return;
    const { failed } = await this.deleteMatching(resolved, item => item.itemId === itemId);
    if (failed.length) throw new Error("Offline file deletion failed; catalog retained");
  }

  public async deleteSeriesOfflineMedia(seriesIdOrName: string): Promise<void> {
    const scope = await this.resolveScope();
    if (!scope) return;
    const { failed } = await this.deleteMatching(scope,
      item => item.seriesId === seriesIdOrName || item.seriesName === seriesIdOrName);
    if (failed.length) throw new Error("Some offline files could not be deleted; catalog retained");
  }

  /**
   * Updates playback position locally for an offline media record.
   * If the playback reaches >= 90% of total duration, it is automatically marked as watched.
   */
  public async updateLocalPlaybackPosition(
    itemId: string,
    positionTicks: number,
    totalTicks?: number
  ): Promise<void> {
    const scope = await this.resolveScope();
    if (!scope) return;
    const item = await this.getOfflineMedia(itemId, scope);
    if (!item) return;

    item.playbackPositionTicks = positionTicks;
    const effectiveTotal = totalTicks || item.totalTicks;
    if (effectiveTotal > 0 && positionTicks / effectiveTotal >= 0.9 && !item.isPlayed) {
      item.isPlayed = true;
      item.completedWatchedAt = Date.now();
    }
    await this.saveOfflineMedia(item, scope);
  }

  /**
   * Explicitly marks an offline media record as watched and stamps the completion time.
   */
  public async markAsWatched(itemId: string): Promise<void> {
    const scope = await this.resolveScope();
    if (!scope) return;
    const item = await this.getOfflineMedia(itemId, scope);
    if (!item) return;

    item.isPlayed = true;
    item.completedWatchedAt = Date.now();
    await this.saveOfflineMedia(item, scope);
  }

  /**
   * Automatically cleans up watched downloads older than retentionHours (default: 48h / 2 days).
   * Deletes only media owned by the active account.
   */
  public async cleanupExpiredWatchedMedia(retentionHours: number = 48): Promise<string[]> {
    const scope = await this.resolveScope();
    if (!scope) return [];

    const cutoff = Date.now() - retentionHours * 60 * 60 * 1000;
    const { deleted } = await this.deleteMatching(scope, item =>
      Boolean(item.completedWatchedAt && item.completedWatchedAt <= cutoff));
    return deleted;
  }

  /**
   * Collects every known account-scoped catalog plus the legacy catalog so disk
   * cleanup can never delete another account's media just because it is hidden
   * from the currently active account.
   */
  private async getAllKnownCatalogRecords(): Promise<OfflineMediaRecord[]> {
    const records: OfflineMediaRecord[] = [];
    const seenScopes = new Set<string>();

    try {
      const accounts = parseArray<Partial<OfflineStorageScope>>(
        await AsyncStorage.getItem(SAVED_ACCOUNTS_STORAGE_KEY)
      );
      const activeScope = await this.getActiveScope();
      if (activeScope) accounts.push(activeScope);
      if (this.fixedScope) accounts.push(this.fixedScope);

      for (const candidate of accounts) {
        if (!isValidScope(candidate)) continue;
        const id = getScopeSuffix(candidate);
        if (seenScopes.has(id)) continue;
        seenScopes.add(id);
        records.push(
          ...parseArray<OfflineMediaRecord>(
            await AsyncStorage.getItem(getScopedOfflineCatalogKey(candidate))
          )
        );
      }

      // Protect old files until ownership can be migrated safely.
      records.push(
        ...parseArray<OfflineMediaRecord>(
          await AsyncStorage.getItem(OFFLINE_CATALOG_STORAGE_KEY)
        )
      );
    } catch {
      // Conservative fallback: return what was collected so far.
    }

    return records;
  }

  /**
   * Recursively lists every file under a directory (bounded depth), so
   * server/user-namespaced download folders are fully covered.
   */
  private async listFilesRecursively(dir: string, depth: number = 0): Promise<string[]> {
    if (depth > 6 || typeof FileSystem.readDirectoryAsync !== "function") return [];

    const results: string[] = [];
    let names: string[] = [];
    try {
      names = await FileSystem.readDirectoryAsync(dir);
    } catch {
      return results;
    }

    for (const name of names) {
      const full = `${dir}${name}`;
      let isDirectory = false;
      try {
        const info = await FileSystem.getInfoAsync(full);
        isDirectory = Boolean(info && "isDirectory" in info && (info as { isDirectory?: boolean }).isDirectory);
      } catch {
        isDirectory = false;
      }
      if (isDirectory) {
        results.push(...(await this.listFilesRecursively(`${full}/`, depth + 1)));
      } else {
        results.push(full);
      }
    }

    return results;
  }

  /** Every account scope FINORA currently knows about. */
  private async collectKnownScopes(): Promise<OfflineStorageScope[]> {
    const scopes: OfflineStorageScope[] = [];
    try {
      const accounts = parseArray<Partial<OfflineStorageScope>>(
        await AsyncStorage.getItem(SAVED_ACCOUNTS_STORAGE_KEY)
      );
      const activeScope = await this.getActiveScope();
      if (activeScope) accounts.push(activeScope);
      if (this.fixedScope) accounts.push(this.fixedScope);
      for (const candidate of accounts) {
        if (isValidScope(candidate)) scopes.push(candidate);
      }
    } catch {
      // Unknown scopes → caller stays conservative and deletes nothing scoped.
    }
    return scopes;
  }

  /**
   * Scans the shared finora_downloads directory tree and removes only files that
   * satisfy ALL of the following:
   *  - they belong to no known account catalog (and are not actively tracked),
   *  - if they live under a server/user namespace, that namespace is a KNOWN
   *    account (a removed account's files are handled explicitly, never here),
   *  - they are older than ORPHAN_FILE_MIN_AGE_MS (never race a finalization).
   *
   * This replaces the previous "delete anything not in a catalog" behaviour,
   * which could delete another account's media or a file still being written.
   */
  public async cleanupOrphanDiskFiles(excludePaths?: string[]): Promise<number> {
    let deletedCount = 0;
    try {
      if (FileSystem.documentDirectory && typeof FileSystem.readDirectoryAsync === "function") {
        const mediaDir = `${FileSystem.documentDirectory}${DOWNLOAD_ROOT_DIR}/`;
        const dirInfo = await FileSystem.getInfoAsync(mediaDir);
        if (!dirInfo || !dirInfo.exists) return 0;

        const files = await this.listFilesRecursively(mediaDir);
        const catalog = await this.getAllKnownCatalogRecords();
        const activePaths = new Set(
          catalog
            .map((item) => item.localPath)
            .filter(Boolean)
            .map((p) => p.replace(/\\/g, "/"))
        );

        if (excludePaths) {
          for (const p of excludePaths) {
            activePaths.add(p.replace(/\\/g, "/"));
          }
        }

        const knownScopes = await this.collectKnownScopes();
        const knownScopeKeys = new Set(
          knownScopes.map(
            (scope) =>
              `${sanitizePathSegment(scope.serverId)}/${sanitizePathSegment(scope.userId)}`
          )
        );

        const marker = `${DOWNLOAD_ROOT_DIR}/`;

        for (const filePath of files) {
          const normalized = filePath.replace(/\\/g, "/");
          if (activePaths.has(filePath) || activePaths.has(normalized)) continue;

          // Confine deletion to known account namespaces (or the unscoped root).
          const markerIndex = normalized.indexOf(marker);
          const relative = markerIndex >= 0 ? normalized.slice(markerIndex + marker.length) : "";
          const segments = relative.split("/").filter(Boolean);
          if (segments.length >= 3) {
            const scopeKey = `${segments[0]}/${segments[1]}`;
            if (!knownScopeKeys.has(scopeKey)) continue;
          }

          // Never delete a file that may still be finalizing.
          try {
            const info = await FileSystem.getInfoAsync(filePath);
            const modificationTime =
              info && "modificationTime" in info
                ? (info as { modificationTime?: number }).modificationTime
                : undefined;
            if (typeof modificationTime !== "number") continue;
            if (
              modificationTime > 0 &&
              Date.now() - modificationTime < ORPHAN_FILE_MIN_AGE_MS
            ) {
              continue;
            }
          } catch {
            continue;
          }

          if (typeof FileSystem.deleteAsync === "function") {
            await FileSystem.deleteAsync(filePath, { idempotent: true });
            deletedCount++;
          }
        }
      }
    } catch {
      // Safe execution
    }
    return deletedCount;
  }

  /**
   * Removes every trace of an account (catalog, sync queue and physical files)
   * when the user explicitly REMOVES the account. A simple logout must never
   * call this — downloads are intentionally retained across logout.
   */
  public async purgeScope(scope: OfflineStorageScope): Promise<void> {
    if (!isValidScope(scope)) return;

    // Physical files, confined to this account's namespace.
    if (FileSystem.documentDirectory && typeof FileSystem.deleteAsync === "function") {
      const scopeDir = `${FileSystem.documentDirectory}${DOWNLOAD_ROOT_DIR}/${sanitizePathSegment(
        scope.serverId
      )}/${sanitizePathSegment(scope.userId)}/`;
      try {
        await FileSystem.deleteAsync(scopeDir, { idempotent: true });
      } catch {
        // Best effort — metadata removal below still makes the files unreachable.
      }
    }

    await AsyncStorage.removeItem(getScopedOfflineCatalogKey(scope)).catch(() => {});
    await AsyncStorage.removeItem(getScopedOfflineSyncQueueKey(scope)).catch(() => {});
  }

  /**
   * Enqueues a watch progress event in the active account's sync queue.
   */
  public async enqueueProgressSync(
    itemId: string,
    positionTicks: number,
    isPlayed: boolean
  ): Promise<SyncQueueEntry> {
    const scope = await this.resolveScope();
    if (!scope) {
      throw new Error("Cannot queue offline progress without an active Jellyfin account scope");
    }

    const entries = await this.getPendingSyncEntries(scope);
    const filtered = entries.filter((e) => e.itemId !== itemId);

    const newEntry: SyncQueueEntry = {
      id: `sync_${itemId}_${Date.now()}`,
      itemId,
      positionTicks,
      isPlayed,
      createdAt: Date.now()
    };

    filtered.push(newEntry);
    await AsyncStorage.setItem(
      getScopedOfflineSyncQueueKey(scope),
      JSON.stringify(filtered)
    );
    return newEntry;
  }

  /**
   * Retrieves pending watch progress for the active/supplied account only.
   */
  public async getPendingSyncEntries(scope?: OfflineStorageScope): Promise<SyncQueueEntry[]> {
    try {
      const key = await this.getSyncQueueKey(scope);
      if (!key) return [];
      return parseArray<SyncQueueEntry>(await AsyncStorage.getItem(key));
    } catch {
      return [];
    }
  }

  /**
   * Clears synced entries from the active/supplied account queue by ID.
   */
  public async clearSyncEntries(
    entryIds: string[],
    scope?: OfflineStorageScope
  ): Promise<void> {
    if (entryIds.length === 0) return;
    const resolved = await this.resolveScope(scope);
    if (!resolved) return;

    const current = await this.getPendingSyncEntries(resolved);
    const idSet = new Set(entryIds);
    const remaining = current.filter((entry) => !idSet.has(entry.id));
    await AsyncStorage.setItem(
      getScopedOfflineSyncQueueKey(resolved),
      JSON.stringify(remaining)
    );
  }

  /**
   * Clears offline catalog and sync queue only for the active/supplied account.
   */
  public async clearAll(scope?: OfflineStorageScope): Promise<void> {
    const resolved = await this.resolveScope(scope);
    if (!resolved) return;
    await AsyncStorage.removeItem(getScopedOfflineCatalogKey(resolved));
    await AsyncStorage.removeItem(getScopedOfflineSyncQueueKey(resolved));
  }

  /**
   * Checks real physical disk space used by downloaded files for the active account.
   */
  public async getVerifiedOfflineMedia(): Promise<{
    items: (OfflineMediaRecord & { fileExists: boolean; actualBytes: number })[];
    totalPhysicalBytes: number;
    hasOrphans: boolean;
  }> {
    const scope = await this.resolveScope();
    const all = scope ? await this.getAllOfflineMedia(scope) : [];
    let totalPhysicalBytes = 0;
    let hasOrphans = false;

    const items = await Promise.all(
      all.map(async (record) => {
        let fileExists = false;
        let actualBytes = 0;

        const localUri = scope ? await this.resolveLocalUri(record, scope) : null;
        if (localUri) {
          try {
            const info = await FileSystem.getInfoAsync(localUri);
            if (info && info.exists) {
              fileExists = true;
              actualBytes =
                "size" in info && typeof info.size === "number"
                  ? info.size
                  : record.fileSizeBytes || 0;
            }
          } catch {
            fileExists = false;
          }
        }

        if (fileExists) {
          totalPhysicalBytes += actualBytes;
        } else {
          hasOrphans = true;
        }

        return {
          ...record,
          fileExists,
          actualBytes
        };
      })
    );

    return {
      items,
      totalPhysicalBytes,
      hasOrphans
    };
  }

  /**
   * Deletes offline records for the active account whose media files no longer exist.
   */
  public async cleanupOrphanMedia(): Promise<number> {
    const scope = await this.resolveScope();
    if (!scope) return 0;

    return this.withCatalogMutation(scope, async () => {
      const all = await this.readCatalogForMutation(scope);
      const remaining: OfflineMediaRecord[] = [];
      let orphanCount = 0;
      for (const record of all) {
        const path = this.scopedMediaPath(record, scope);
        // A missing video can still have a poster pending deletion. Preserve
        // the entry unless all associated files are known to be gone.
        if (path) {
          try {
            const info = await FileSystem.getInfoAsync(path);
            if (!info.exists) {
              await this.deleteRecordFiles(record, scope);
              orphanCount++;
              continue;
            }
          } catch {
            // Unreadable or unsafe files are not confirmed orphans.
          }
        }
        remaining.push(record);
      }
      if (orphanCount > 0) {
        await AsyncStorage.setItem(getScopedOfflineCatalogKey(scope), JSON.stringify(remaining));
      }
      return orphanCount;
    });
  }

  /**
   * Resolve only the deterministic path of this (server, user, item). A stored
   * path may have an old sandbox prefix, but it must identify the same scoped
   * file. Never probe another account's path or guess a global filename.
   */
  public async resolveLocalUri(
    record: OfflineMediaRecord,
    scope?: OfflineStorageScope
  ): Promise<string | null> {
    const resolved = await this.resolveScope(scope);
    if (!resolved) return null;
    const candidate = this.scopedMediaPath(record, resolved);
    if (!candidate) return null;
    try {
      const info = await FileSystem.getInfoAsync(candidate);
      return info.exists && !info.isDirectory ? candidate : null;
    } catch {
      return null;
    }
  }

}

export const offlineStorageService = new OfflineStorageService();
