import { afterEach, describe, expect, it, vi } from 'vitest';
import { pausedUntil } from '../src/api';
import { SignedOutError, getToken, handleRedirect, hasToken } from '../src/auth';
import { KEY } from '../src/config';

const expired = { access: 'old', refresh: 'r1', exp: 0 };
const refreshAnswers = (status: number) => vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status })));
afterEach(() => { vi.unstubAllGlobals(); localStorage.clear(); });

describe('refreshing the sign-in', () => {
    it('stays signed in when Spotify is busy', async () => {
        localStorage.setItem(KEY.token, JSON.stringify(expired));
        refreshAnswers(503);
        await expect(getToken()).rejects.not.toBeInstanceOf(SignedOutError);
        expect(hasToken()).toBe(true);
    });
    it('pauses every request, and stays signed in, when the refresh is rate-limited', async () => {
        localStorage.setItem(KEY.token, JSON.stringify(expired));
        refreshAnswers(429);
        await expect(getToken()).rejects.toMatchObject({ status: 429 });
        expect(hasToken()).toBe(true);
        expect(pausedUntil()).toBeGreaterThan(Date.now());
    });
    it('signs out when Spotify refuses the refresh token', async () => {
        localStorage.setItem(KEY.token, JSON.stringify(expired));
        refreshAnswers(400);
        await expect(getToken()).rejects.toBeInstanceOf(SignedOutError);
        expect(hasToken()).toBe(false);
    });
    it('uses the token another tab saved when that tab refreshed first', async () => {
        localStorage.setItem(KEY.token, JSON.stringify(expired));
        vi.stubGlobal('fetch', vi.fn(async () => {
            localStorage.setItem(KEY.token, JSON.stringify({ access: 'new', refresh: 'r2', exp: Date.now() + 60_000 }));
            return new Response('{}', { status: 400 });
        }));
        expect(await getToken()).toBe('new');
    });
});

describe('refreshing in one tab at a time', () => {
    afterEach(() => { delete (navigator as { locks?: unknown }).locks; });
    it("doesn't send a refresh token another tab used up while this one waited its turn", async () => {
        localStorage.setItem(KEY.token, JSON.stringify(expired));
        Object.defineProperty(navigator, 'locks', {
            configurable: true,
            value: { request: async (_: string, f: () => Promise<void>) => {
                localStorage.setItem(KEY.token, JSON.stringify({ access: 'new', refresh: 'r2', exp: Date.now() + 60_000 }));
                return f();
            } }
        });
        const fetch = vi.fn();
        vi.stubGlobal('fetch', fetch);
        expect(await getToken()).toBe('new');
        expect(fetch).not.toHaveBeenCalled();
        expect(hasToken()).toBe(true);
    });
});

describe('finishing sign-in', () => {
    it("refuses a redirect when no sign-in was started, even if it carries no state either", async () => {
        history.replaceState(null, '', '/?code=abc');
        const fetchMock = vi.fn();
        vi.stubGlobal('fetch', fetchMock);
        await expect(handleRedirect()).rejects.toThrow(/Sign-in check failed/);
        expect(fetchMock).not.toHaveBeenCalled();
    });
    it("returns a Siri sign-in's refresh token without signing this browser in with it", async () => {
        localStorage.setItem(KEY.state, JSON.stringify('siri-abc'));
        history.replaceState(null, '', '/?code=abc&state=siri-abc');
        vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ access_token: 'a', refresh_token: 'shortcut', expires_in: 3600 }))));
        expect(await handleRedirect()).toBe('shortcut');
        expect(hasToken()).toBe(false);
    });
});
