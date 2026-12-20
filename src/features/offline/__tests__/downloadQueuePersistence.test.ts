import AsyncStorage from "@react-native-async-storage/async-storage";
import { DownloadQueuePersistence, getScopedDownloadQueueKey, getScopedDownloadOrderKey, DOWNLOAD_QUEUE_STORAGE_KEY } from "../downloadQueuePersistence";
import { DownloadItem } from "../types";

describe("DownloadQueuePersistence", () => {
  const scope = { serverId: "server", userId: "user" };
  const persistence = new DownloadQueuePersistence();
  beforeEach(async () => { await AsyncStorage.clear(); });

  it("preserves scoped FIFO and strips tokens from snapshots, excluding terminal jobs", async () => {
    const base: DownloadItem = {
      itemId: "one", title: "One", type: "Movie", status: "queued",
      downloadUrl: "https://server.example/Items/one/Download?API_KEY=secret&name=one",
      localPath: "file:///data/one.mp4", progress: 0, bytesDownloaded: 0, totalBytes: 0, startedAt: 1
    };
    const downloads = new Map<string, DownloadItem>([
      ["one", base], ["two", { ...base, itemId: "two", status: "completed" }]
    ]);
    await persistence.write(scope, downloads, new Map(), new Map([["one", 42]]), ["one"]);
    const raw = await AsyncStorage.getItem(getScopedDownloadQueueKey(scope));
    expect(raw).not.toContain("secret");
    expect(await persistence.readEntries(getScopedDownloadQueueKey(scope))).toMatchObject([
      { itemId: "one", downloadUrl: "https://server.example/Items/one/Download?name=one", resumeOffset: 42, ...scope }
    ]);
    expect(await AsyncStorage.getItem(getScopedDownloadOrderKey(scope))).toBe(JSON.stringify(["one"]));
    expect(await AsyncStorage.getItem(DOWNLOAD_QUEUE_STORAGE_KEY)).toBeNull();
  });

  it("keeps legacy entries owned by other users during migration", async () => {
    const other = { ...scope, userId: "other", itemId: "two" };
    await AsyncStorage.setItem(DOWNLOAD_QUEUE_STORAGE_KEY, JSON.stringify([{ ...scope, itemId: "one" }, other]));
    await persistence.removeMigratedLegacyEntries(scope);
    expect(await persistence.readEntries(DOWNLOAD_QUEUE_STORAGE_KEY)).toEqual([other]);
  });
});
