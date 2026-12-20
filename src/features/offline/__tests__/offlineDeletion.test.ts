import AsyncStorage from "@react-native-async-storage/async-storage";
import * as FileSystem from "expo-file-system/legacy";
import { OfflineStorageService, getScopedOfflineCatalogKey } from "../offlineStorage";
import { buildDownloadRelativePath } from "../downloadPaths";
import { OfflineMediaRecord } from "../types";

const scope = { serverId: "server", userId: "alice" };
const key = getScopedOfflineCatalogKey(scope);
const pathFor = (id: string) => FileSystem.documentDirectory + buildDownloadRelativePath(scope, id);
const record = (itemId: string): OfflineMediaRecord => ({
  itemId, title: itemId, type: "Episode", seriesId: "series", localPath: pathFor(itemId),
  fileSizeBytes: 100, totalTicks: 100, playbackPositionTicks: 100,
  completedWatchedAt: Date.now() - 3 * 86400000, savedAt: 1
});
const fs = FileSystem as unknown as {
  __reset(): void;
  __setDefaultFileSize(size: number | null): void;
  __setFileSize(path: string, size: number): void;
};
const remove = FileSystem.deleteAsync as jest.Mock;
const info = FileSystem.getInfoAsync as jest.Mock;

describe("Offline deletion transaction", () => {
  let service: OfflineStorageService;
  beforeEach(async () => {
    jest.clearAllMocks();
    await AsyncStorage.clear();
    fs.__reset();
    fs.__setDefaultFileSize(null);
    service = new OfflineStorageService(scope);
  });

  it("keeps the record while native deletion is pending, then commits", async () => {
    const item = record("one");
    fs.__setFileSize(item.localPath, 100);
    await service.saveOfflineMedia(item);
    let release!: () => void;
    let started!: () => void;
    const began = new Promise<void>(resolve => { started = resolve; });
    remove.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; started(); }));
    const deletion = service.deleteOfflineMedia(item.itemId);
    await began;
    expect(JSON.parse((await AsyncStorage.getItem(key))!)).toEqual([item]);
    release();
    await deletion;
    expect(await service.getOfflineMedia(item.itemId)).toBeNull();
  });

  it("serializes a concurrent catalog save from another service instance", async () => {
    const item = record("one"), other = record("two");
    fs.__setFileSize(item.localPath, 100);
    await service.saveOfflineMedia(item);
    let release!: () => void;
    let started!: () => void;
    const began = new Promise<void>(resolve => { started = resolve; });
    remove.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; started(); }));
    const deletion = service.deleteOfflineMedia(item.itemId);
    await began;
    const save = new OfflineStorageService(scope).saveOfflineMedia(other);
    release();
    await Promise.all([deletion, save]);
    expect(await service.getAllOfflineMedia()).toEqual([other]);
  });

  it("retains the record after a native failure and permits idempotent retry", async () => {
    const item = record("one");
    fs.__setFileSize(item.localPath, 100);
    await service.saveOfflineMedia(item);
    remove.mockRejectedValueOnce(new Error("disk unavailable"));
    await expect(service.deleteOfflineMedia(item.itemId)).rejects.toThrow();
    expect(await service.getOfflineMedia(item.itemId)).toEqual(item);
    await service.deleteOfflineMedia(item.itemId);
    expect(await service.getOfflineMedia(item.itemId)).toBeNull();
  });

  it("commits successful episodes but retains failed episodes in a series", async () => {
    const a = record("one"), b = record("two");
    fs.__setFileSize(a.localPath, 100);
    fs.__setFileSize(b.localPath, 100);
    await service.saveOfflineMedia(a);
    await service.saveOfflineMedia(b);
    remove.mockRejectedValueOnce(new Error("locked"));
    await expect(service.deleteSeriesOfflineMedia("series")).rejects.toThrow();
    expect(await service.getAllOfflineMedia()).toEqual([a]);
  });

  it("automatic retention reports only successful deletions", async () => {
    const a = record("one"), b = record("two");
    fs.__setFileSize(a.localPath, 100);
    fs.__setFileSize(b.localPath, 100);
    await service.saveOfflineMedia(a);
    await service.saveOfflineMedia(b);
    remove.mockRejectedValueOnce(new Error("locked"));
    expect(await service.cleanupExpiredWatchedMedia()).toEqual(["two"]);
    expect(await service.getAllOfflineMedia()).toEqual([a]);
  });

  it("never treats an unreadable file as missing", async () => {
    const item = record("one");
    await service.saveOfflineMedia(item);
    info.mockRejectedValueOnce(new Error("unreadable"));
    expect(await service.cleanupOrphanMedia()).toBe(0);
    expect(await service.getOfflineMedia(item.itemId)).toEqual(item);
  });

  it("refuses a foreign poster path before deleting anything", async () => {
    const item = { ...record("one"), posterLocalPath: "file:///mock-documents/finora_downloads/server/bob/one.jpg" };
    fs.__setFileSize(item.localPath, 100);
    await service.saveOfflineMedia(item);
    await expect(service.deleteOfflineMedia(item.itemId)).rejects.toThrow();
    expect(remove).not.toHaveBeenCalled();
    expect(await service.getOfflineMedia(item.itemId)).toEqual(item);
  });

  it("allows retry when the file was deleted but catalog commit failed", async () => {
    const item = record("one");
    fs.__setFileSize(item.localPath, 100);
    await service.saveOfflineMedia(item);
    (AsyncStorage.setItem as jest.Mock).mockRejectedValueOnce(new Error("storage unavailable"));
    await expect(service.deleteOfflineMedia(item.itemId)).rejects.toThrow();
    expect(await service.getOfflineMedia(item.itemId)).toEqual(item);
    expect(await FileSystem.getInfoAsync(item.localPath)).toMatchObject({ exists: false });
    await service.deleteOfflineMedia(item.itemId);
    expect(await service.getOfflineMedia(item.itemId)).toBeNull();
  });
});
