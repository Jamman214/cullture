import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/auth', () => ({ getToken: vi.fn(async (force?: boolean) => (force ? 'fresh-token' : 'token')) }));
import { SpotifyError, api, messageOf, pausedUntil, statusOf } from '../src/api';
import { getToken } from '../src/auth';
import { KEY } from '../src/config';

const res = (status: number, body?: unknown, headers: Record<string, string> = {}) =>
    new Response(body === undefined ? null : JSON.stringify(body), { status, headers });
const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();

// The request budget lives in the module for the whole file: move the fake clock well past it for each test.
let clock = Date.now();
beforeEach(() => {
    fetchMock.mockReset(); vi.stubGlobal('fetch', fetchMock);
    vi.useFakeTimers(); vi.setSystemTime(clock += 24 * 3_600_000); // past any pause an earlier test left, kept in memory too
    localStorage.removeItem(KEY.pausedUntil); localStorage.removeItem(KEY.pauseStep); localStorage.removeItem(KEY.pauseQuota); localStorage.removeItem(KEY.pauseFrom);
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('api', () => {
    it('calls the Web API with the access token and returns the parsed JSON', async () => {
        fetchMock.mockResolvedValueOnce(res(200, { id: 'me' }));
        expect(await api('/me')).toEqual({ id: 'me' });
        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe('https://api.spotify.com/v1/me');
        expect((init.headers as Record<string, string>).Authorization).toBe('Bearer token');
    });
    it('returns null for an empty reply', async () => {
        fetchMock.mockResolvedValueOnce(res(204));
        expect(await api('/me/player/pause', { method: 'PUT' })).toBeNull();
    });
    it('adds query parameters, and sends a body as JSON', async () => {
        fetchMock.mockResolvedValueOnce(res(204));
        await api('/me/player/play', { method: 'PUT', query: { device_id: 'd1' }, body: { uris: ['x'] } });
        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe('https://api.spotify.com/v1/me/player/play?device_id=d1');
        expect(init.body).toBe('{"uris":["x"]}');
        expect((init.headers as Record<string, string>)['Content-Type']).toBe('application/json');
    });
    it("uses Spotify's own next-page links as they are", async () => {
        fetchMock.mockResolvedValueOnce(res(200, {}));
        await api('https://api.spotify.com/v1/me/tracks?offset=50&limit=50');
        expect(fetchMock.mock.calls[0][0]).toBe('https://api.spotify.com/v1/me/tracks?offset=50&limit=50');
    });
    it('refreshes the sign-in once after a 401, then retries', async () => {
        fetchMock.mockResolvedValueOnce(res(401)).mockResolvedValueOnce(res(200, { ok: 1 }));
        expect(await api('/me')).toEqual({ ok: 1 });
        expect(vi.mocked(getToken)).toHaveBeenLastCalledWith(true);
    });
    it('gives up if the sign-in is still refused after refreshing', async () => {
        fetchMock.mockResolvedValue(res(401));
        await expect(api('/me')).rejects.toMatchObject({ status: 401 });
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });
    it('pauses every request after a 429, without retrying, and says until when', async () => {
        fetchMock.mockResolvedValue(res(429));
        const err = (await api('/me').catch((e: unknown) => e)) as SpotifyError;
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(err).toBeInstanceOf(SpotifyError);
        expect(err.status).toBe(429);
        expect(err.message).toMatch(/paused talking to it until \d/);
        expect(pausedUntil()).toBe(Date.now() + 60_000);
        expect(document.querySelector('#toast')!.textContent).toBe(err.message);
    });
    it('refuses calls during the pause without sending them, even urgent ones', async () => {
        fetchMock.mockResolvedValueOnce(res(429));
        await api('/me').catch(() => {});
        fetchMock.mockResolvedValue(res(200, {}));
        await expect(api('/me', { urgent: true })).rejects.toMatchObject({ status: 429 });
        expect(fetchMock).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(await api('/me')).toEqual({});
    });
    it('honours a pause started by another tab', async () => {
        localStorage.setItem(KEY.pausedUntil, String(Date.now() + 5_000));
        await expect(api('/me')).rejects.toMatchObject({ status: 429 });
        expect(fetchMock).not.toHaveBeenCalled();
    });
    it("pauses 60 seconds, then 120, after 429s, even with a success between", async () => {
        fetchMock.mockResolvedValue(res(429));
        await api('/me').catch(() => {});
        expect(pausedUntil()).toBe(Date.now() + 60_000);
        await vi.advanceTimersByTimeAsync(60_000);
        fetchMock.mockResolvedValueOnce(res(200, {}));
        await api('/me');
        await api('/me').catch(() => {});
        expect(pausedUntil()).toBe(Date.now() + 120_000);
    });
    it('pauses an hour at once when Spotify says the quota is used up', async () => {
        fetchMock.mockResolvedValue(res(429, { error: { status: 429, message: 'Too many requests', reason: 'QUOTA_EXCEEDED' } }));
        await api('/me').catch(() => {});
        expect(pausedUntil()).toBe(Date.now() + 3_600_000);
        expect(document.querySelector('#toast')?.textContent).toMatch(/quota/);
        await expect(api('/me')).rejects.toThrow(/quota/); // and every call refused during it says so
    });
    it('ends the pause when a request sent after the refused one succeeds, but not one sent before it', async () => {
        let answer!: (r: Response) => void;
        fetchMock.mockReturnValueOnce(new Promise(ok => { answer = ok; })); // in flight before the 429
        const early = api('/me');
        await vi.advanceTimersByTimeAsync(10);
        fetchMock.mockResolvedValueOnce(res(429, { error: { reason: 'QUOTA_EXCEEDED' } }));
        await api('/me').catch(() => {});
        answer(res(200, {}));
        await early;
        expect(pausedUntil()).toBe(Date.now() + 3_600_000); // the early success said nothing about the limit
        // Another tab 429'd on a request sent just before one of ours that then came back fine.
        localStorage.setItem(KEY.pauseFrom, String(Date.now() - 1));
        fetchMock.mockResolvedValueOnce(res(200, {}));
        localStorage.removeItem(KEY.pausedUntil); // ours left before the pause began
        const late = api('/me');
        localStorage.setItem(KEY.pausedUntil, String(Date.now() + 3_600_000));
        expect(await late).toEqual({});
        expect(pausedUntil()).toBe(0);
        fetchMock.mockResolvedValueOnce(res(200, { id: 'x' }));
        expect(await api('/me')).toEqual({ id: 'x' });
    });
    it('starts over at 60 seconds after 15 minutes without a 429', async () => {
        fetchMock.mockResolvedValue(res(429));
        await api('/me').catch(() => {});
        await vi.advanceTimersByTimeAsync(60_000 + 15 * 60_000 + 1);
        await api('/me').catch(() => {});
        expect(pausedUntil()).toBe(Date.now() + 60_000);
    });
    it("still pauses when localStorage can't be written", async () => {
        const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('full'); });
        fetchMock.mockResolvedValue(res(429));
        await api('/me').catch(() => {});
        set.mockRestore();
        await expect(api('/me')).rejects.toMatchObject({ status: 429 });
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });
    it('sends at most 20 requests per 30 seconds, but never holds up a button press', async () => {
        fetchMock.mockImplementation(async () => res(200, {}));
        for (let i = 0; i < 20; i++) await api('/me');
        await vi.advanceTimersByTimeAsync(10_000);
        const late = api('/me');
        await vi.advanceTimersByTimeAsync(0);
        expect(fetchMock).toHaveBeenCalledTimes(20);
        await api('/me/player/next', { method: 'POST', urgent: true });
        expect(fetchMock).toHaveBeenCalledTimes(21);
        await vi.advanceTimersByTimeAsync(19_900);
        expect(fetchMock).toHaveBeenCalledTimes(21);
        await vi.advanceTimersByTimeAsync(100);
        expect(await late).toEqual({});
        expect(fetchMock).toHaveBeenCalledTimes(22);
    });
    it('retries a server error twice before giving up', async () => {
        fetchMock.mockResolvedValue(res(503, { error: { message: 'Busy' } }));
        const call = api('/me').catch((e: unknown) => e as SpotifyError);
        await vi.advanceTimersByTimeAsync(2_000);
        const err = (await call) as SpotifyError;
        expect(fetchMock).toHaveBeenCalledTimes(3);
        expect(err).toBeInstanceOf(SpotifyError);
        expect(err.message).toBe('Busy');
    });
    it("doesn't repeat a POST after a server error, since Spotify may have carried it out", async () => {
        fetchMock.mockResolvedValue(res(502));
        await expect(api('/me/player/next', { method: 'POST' })).rejects.toMatchObject({ status: 502 });
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });
    it("passes on Spotify's error message and status", async () => {
        fetchMock.mockResolvedValueOnce(res(403, { error: { message: 'Premium required' } }));
        const err = await api('/me').catch(e => e);
        expect(statusOf(err)).toBe(403);
        expect(messageOf(err)).toBe('Premium required');
    });
});
