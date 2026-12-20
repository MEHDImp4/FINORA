import AsyncStorage from "@react-native-async-storage/async-storage";
import * as FileSystem from "expo-file-system/legacy";
import { authRepository } from "../../../core/jellyfin/authRepository";
import { DownloadManager, AUTH_REQUIRED_ERROR } from "../downloadManager";
import { DEFAULT_PLAYBACK_PREFERENCES, usePlaybackPreferencesStore } from "../../../stores/playbackPreferencesStore";

jest.mock("../../../core/jellyfin/authRepository", () => ({
  authRepository: { restoreSession: jest.fn() }
}));

const identity = { serverId: "server1", userId: "user1", serverUrl: "https://server.example" };
const session = { ...identity, token: "session-token" };
const restoreSession = authRepository.restoreSession as jest.Mock;
const fs = FileSystem as unknown as {
  __reset(): void;
  __getDownloadTasks(): Array<{ url: string; options: { headers: Record<string, string> } }>;
};
const item = (url: string) => ({
  itemId: "movie", title: "Movie", type: "Movie" as const,
  downloadUrl: url, localPath: "finora_downloads/movie.mp4"
});
const settle = async () => { for (let i = 0; i < 8; i++) await new Promise(r => setTimeout(r, 0)); };

describe("Download credential boundary", () => {
  let manager: DownloadManager;
  beforeEach(async () => {
    jest.clearAllMocks();
    await AsyncStorage.clear();
    fs.__reset();
    restoreSession.mockResolvedValue(session);
    usePlaybackPreferencesStore.setState({
      preferences: { ...DEFAULT_PLAYBACK_PREFERENCES, downloadWifiOnly: false }, isLoaded: true
    });
    manager = new DownloadManager();
  });
  afterEach(() => DownloadManager.destroyAll());

  it.each([
    "https://other.example/Items/movie/Download",
    "http://server.example/Items/movie/Download",
    "https://server.example:8443/Items/movie/Download",
    "https://server.example/Items/movie/Download?API_KEY=private",
    "https://user:secret@server.example/Items/movie/Download"
  ])("does not start an authenticated native request for %s", async (url) => {
    await manager.startDownload(item(url), undefined, {
      identity, headers: { "X-Emby-Token": "caller-token" }
    });
    await settle();
    expect(fs.__getDownloadTasks()).toHaveLength(0);
    expect(manager.getDownload("movie")?.error).toBe(AUTH_REQUIRED_ERROR);
  });

  it("rejects a credential header without proven identity even if a session exists", async () => {
    await manager.startDownload(item(identity.serverUrl + "/Items/movie/Download"), undefined, {
      headers: { authorization: "caller-token" }
    });
    await settle();
    expect(fs.__getDownloadTasks()).toHaveLength(0);
  });

  it("rejects another user's identity despite matching origin", async () => {
    await manager.startDownload(item(identity.serverUrl + "/Items/movie/Download"), undefined, {
      identity: { ...identity, userId: "other" }, quality: "original",
      headers: { "X-Emby-Token": "caller-token" }
    });
    await settle();
    expect(fs.__getDownloadTasks()).toHaveLength(0);
  });

  it("uses only the verified session token on the current LAN/WAN route", async () => {
    restoreSession.mockResolvedValue({ ...session, serverUrl: "http://192.168.1.20:8096" });
    await manager.startDownload(item(identity.serverUrl + "/Items/movie/Download"), undefined, {
      identity, quality: "original", headers: { "X-Emby-Token": "caller-token" }
    });
    await settle();
    expect(fs.__getDownloadTasks()).toHaveLength(1);
    const [task] = fs.__getDownloadTasks();
    expect(task.url).toBe("http://192.168.1.20:8096/Items/movie/Download");
    expect(task.options.headers["X-Emby-Token"]).toBe("session-token");
    expect(JSON.stringify(task)).not.toContain("caller-token");
  });

  it("rejects a download with identity when secure session is absent", async () => {
    restoreSession.mockResolvedValue(null);
    await manager.startDownload(item(identity.serverUrl + "/Items/movie/Download"), undefined, {
      identity, quality: "original", headers: { "X-Emby-Token": "caller-token" }
    });
    await settle();
    expect(fs.__getDownloadTasks()).toHaveLength(0);
  });
});
