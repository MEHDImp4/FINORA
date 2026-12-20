import AsyncStorage from "@react-native-async-storage/async-storage";
import * as FileSystem from "expo-file-system/legacy";
import { OfflineStorageService, OFFLINE_CATALOG_STORAGE_KEY } from "../offlineStorage";
import { OfflineMediaRecord } from "../types";

const scope = { serverId: "server", userId: "alice" };
const service = () => new OfflineStorageService(scope);
const docs = FileSystem.documentDirectory!;
const relative = "finora_downloads/server/alice/movie.mp4";
const canonical = docs + relative;
const record = (localPath: string): OfflineMediaRecord => ({
  itemId: "movie", title: "Movie", type: "Movie", localPath,
  fileSizeBytes: 100, totalTicks: 1000, playbackPositionTicks: 0, savedAt: 1
});
const fs = FileSystem as unknown as {
  __reset(): void;
  __setDefaultFileSize(size: number | null): void;
  __setFileSize(path: string, size: number): void;
};

describe("offline URI ownership", () => {
  beforeEach(async () => {
    await AsyncStorage.clear();
    jest.clearAllMocks();
    fs.__reset();
    fs.__setDefaultFileSize(null);
  });

  it.each([
    docs + "finora_downloads/server/bob/movie.mp4",
    docs + "finora_downloads/other/alice/movie.mp4",
    docs + "finora_downloads/movie.mp4",
    docs + "finora_downloads/server/alice/../bob/movie.mp4",
    docs + "finora_downloads/server/alice/%2e%2e/bob/movie.mp4",
    "file:///private/movie.mp4"
  ])("does not probe or play a foreign or unscoped path: %s", async (path) => {
    fs.__setFileSize(path, 100);
    expect(await service().resolveLocalUri(record(path))).toBeNull();
    expect(FileSystem.getInfoAsync).not.toHaveBeenCalled();
  });

  it.each([relative, canonical, "file:///old-sandbox/" + relative])(
    "resolves the exact scoped path even after the sandbox changes: %s", async (path) => {
      fs.__setFileSize(canonical, 100);
      expect(await service().resolveLocalUri(record(path))).toBe(canonical);
    }
  );

  it("returns null for a missing scoped file even if an unscoped copy exists", async () => {
    fs.__setFileSize(docs + "finora_downloads/movie.mp4", 100);
    expect(await service().resolveLocalUri(record(canonical))).toBeNull();
    expect(FileSystem.getInfoAsync).toHaveBeenCalledTimes(1);
    expect(FileSystem.getInfoAsync).toHaveBeenCalledWith(canonical);
  });

  it("does not resolve any file without a scope", async () => {
    fs.__setFileSize(canonical, 100);
    expect(await new OfflineStorageService().resolveLocalUri(record(canonical))).toBeNull();
  });

  it("migrates an explicitly recorded legacy file only for the unique active account", async () => {
    const legacy = docs + "finora_downloads/movie_movie.mp4";
    fs.__setFileSize(legacy, 100);
    await AsyncStorage.setItem("finora_active_session", JSON.stringify(scope));
    await AsyncStorage.setItem("finora_saved_accounts", JSON.stringify([scope]));
    await AsyncStorage.setItem(OFFLINE_CATALOG_STORAGE_KEY, JSON.stringify([record(legacy)]));
    const storage = service();
    const migrated = await storage.getOfflineMedia("movie");
    expect(migrated?.localPath).toBe(canonical);
    expect(await storage.resolveLocalUri(migrated!)).toBe(canonical);
    expect(await FileSystem.getInfoAsync(legacy)).toMatchObject({ exists: false });
  });

  it("does not adopt global files when ownership is ambiguous", async () => {
    const legacy = docs + "finora_downloads/movie.mp4";
    fs.__setFileSize(legacy, 100);
    await AsyncStorage.setItem("finora_active_session", JSON.stringify(scope));
    await AsyncStorage.setItem("finora_saved_accounts", JSON.stringify([scope, { ...scope, userId: "bob" }]));
    await AsyncStorage.setItem(OFFLINE_CATALOG_STORAGE_KEY, JSON.stringify([record(legacy)]));
    expect(await service().getOfflineMedia("movie")).toBeNull();
    expect(FileSystem.moveAsync).not.toHaveBeenCalled();
  });
});
