import { HttpClient } from "../httpClient";

describe("HttpClient response deadline", () => {
  const originalFetch = globalThis.fetch;
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    jest.useRealTimers();
    globalThis.fetch = originalFetch;
  });

  it.each([200, 401, 503])("bounds stalled body reads for HTTP %i", async status => {
    const stalled = jest.fn(() => new Promise<never>(() => {}));
    let signal: AbortSignal | undefined;
    globalThis.fetch = jest.fn(async (_url, options) => {
      signal = options?.signal as AbortSignal;
      return { ok: status === 200, status, json: stalled, text: stalled } as unknown as Response;
    });
    const client = new HttpClient({ baseUrl: "https://server.example", defaultTimeoutMs: 100 });
    const result = client.get("/Items");
    const check = expect(result).rejects.toMatchObject({ code: "NETWORK_TIMEOUT", isTimeout: true });
    await jest.advanceTimersByTimeAsync(100);
    await check;
    expect(signal?.aborted).toBe(true);
    expect(stalled).toHaveBeenCalledTimes(1);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it("uses one deadline for headers plus body rather than restarting it", async () => {
    globalThis.fetch = jest.fn(() => new Promise(resolve => {
      setTimeout(() => resolve({
        ok: true, status: 200, json: () => new Promise(r => setTimeout(() => r({ ok: true }), 60))
      } as Response), 60);
    }));
    const request = new HttpClient({ baseUrl: "https://server.example", defaultTimeoutMs: 100 }).get("/Items");
    const check = expect(request).rejects.toMatchObject({ isTimeout: true });
    await jest.advanceTimersByTimeAsync(100);
    await check;
    await jest.advanceTimersByTimeAsync(20);
  });

  it("cleans up the deadline on successful JSON and 204 responses", async () => {
    globalThis.fetch = jest.fn()
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ id: 1 }) })
      .mockResolvedValueOnce({ ok: true, status: 204 });
    const client = new HttpClient({ baseUrl: "https://server.example", defaultTimeoutMs: 100 });
    await expect(client.get("/Items")).resolves.toEqual({ id: 1 });
    await expect(client.delete("/Items/1")).resolves.toEqual({});
    expect(jest.getTimerCount()).toBe(0);
  });
});
