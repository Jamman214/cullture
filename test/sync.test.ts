import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../server/server';
import { KEY, RATINGS_URL } from '../src/config';
import { S, reloadRatings, setRating } from '../src/state';
import { diff, merge, sync } from '../src/sync';
import { reset } from './helpers';

/** Song IDs the server accepts: 22 letters. */
const A = 'a'.repeat(22), B = 'b'.repeat(22), C = 'c'.repeat(22);

describe('merge and diff', () => {
    it('merge takes the newer rating and the tags of both', () => {
        expect(merge({ r: 2, t: 5, hid: true }, { r: 4, t: 9 })).toEqual({ r: 4, t: 9, hid: true });
        expect(merge({ r: 2, t: 9 }, { r: 4, t: 5, inst: true })).toEqual({ r: 2, t: 9, inst: true });
        expect(merge({ hid: true }, { r: 3, t: 1 })).toEqual({ r: 3, t: 1, hid: true });
    });
    it('diff names only what changed, and ignores a time left behind by a cleared rating', () => {
        expect(diff({ r: 3, t: 1 }, { r: 3, t: 1, hid: true })).toEqual({ hid: true });
        expect(diff({ r: 3, t: 1, inst: true }, { inst: true })).toEqual({ r: null });
        expect(diff({ inst: true }, { t: 5, inst: true })).toBeUndefined();
        expect(diff(undefined, { r: 2, t: 4 })).toEqual({ r: 2, t: 4 });
    });
});

type Sent = { songs: Record<string, unknown> };
/** Every sync goes to the real server code, with Spotify's /me faked. `other` is a second device. */
function server(users = ['me']) {
    const handle = app({ dir: mkdtempSync(join(tmpdir(), 'cullture-')), users, spotify: 'https://spotify.test' });
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
        if (url.startsWith('https://spotify.test')) {
            return url.endsWith('/me') ? Response.json({ id: 'me' }) : Response.json({ item: { id: A, type: 'track' } });
        }
        const { status, body } = await handle('POST', url.slice(RATINGS_URL.length), String((init.headers as Record<string, string>).Authorization), async () => String(init.body));
        return Response.json(body, { status });
    }));
    return {
        handle,
        other: async (since: number, songs: object) => (await handle('POST', '/sync', 'Bearer other', async () => JSON.stringify({ since, songs }))).body as { rev: number; songs: object }
    };
}
const lastSent = (): Sent => JSON.parse(String(vi.mocked(fetch).mock.calls.filter(([u]) => String(u).endsWith('/sync')).at(-1)![1]!.body));

describe('sync', () => {
    beforeEach(() => {
        reset();
        localStorage.setItem(KEY.token, JSON.stringify({ access: 'tok', refresh: 'r', exp: Date.now() + 3_600_000 }));
    });

    it('on a first sync merges both ways, then sends only what changed here', async () => {
        const { other } = server();
        await other(0, { [A]: { r: 5, t: 50 }, [B]: { r: 1, t: 1 } });
        S.ratings = { [B]: { r: 3, t: 9, hid: true }, [C]: { inst: true } };
        expect(await sync()).toEqual({ pulled: 1 });
        expect(S.ratings).toEqual({ [A]: { r: 5, t: 50 }, [B]: { r: 3, t: 9, hid: true }, [C]: { inst: true } });
        expect((await other(0, {})).songs).toEqual(S.ratings);

        S.ratings[A] = { r: 2, t: 60 };
        delete S.ratings[C];
        await sync();
        expect(lastSent().songs).toEqual({ [A]: { r: 2, t: 60 }, [C]: { inst: false } });
    });

    it('treats a base left by the old playlist sync as no base: merges, clears nothing', async () => {
        const { other } = server();
        await other(0, { [A]: { r: 5, t: 50 } });
        localStorage.setItem(KEY.syncBase, JSON.stringify({ songs: { [B]: { r: 2 } }, snaps: { p0: 'v1' } }));
        S.ratings = { [B]: { r: 2, t: 1 } };
        await sync();
        expect(S.ratings).toEqual({ [A]: { r: 5, t: 50 }, [B]: { r: 2, t: 1 } });
    });

    it("takes another device's changes, including clears", async () => {
        const { other } = server();
        S.ratings = { [A]: { r: 3, t: 1 }, [B]: { r: 4, t: 1 } };
        await sync();
        await other(0, { [A]: { r: 1, t: 99 }, [B]: { r: null } });
        expect(await sync()).toEqual({ pulled: 2 });
        expect(S.ratings).toEqual({ [A]: { r: 1, t: 99 } });
    });

    it("a tag added in a tab that hasn't synced in a while doesn't undo a newer Siri rating", async () => {
        const { handle } = server();
        S.ratings = { [A]: { r: 3, t: 1 } };
        await sync();
        await handle('POST', '/playing', 'Bearer siri', async () => '{"r":5}');
        S.ratings[A].hid = true;
        await sync();
        expect(S.ratings[A]).toMatchObject({ r: 5, hid: true });
    });

    it("keeps a first sync's merge when another tab saves while the sync is out", async () => {
        const { other } = server();
        await other(0, { [A]: { r: 5, t: 50 } });
        S.ratings = { [B]: { r: 2, t: 1 } };
        const f = vi.mocked(fetch).getMockImplementation()!;
        let calls = 0;
        vi.mocked(fetch).mockImplementation(async (u, i) => {
            // The storage event from another tab's save, while the first sync's second request is out.
            if (String(u).startsWith(RATINGS_URL) && ++calls === 2) reloadRatings();
            return f(u as string, i!);
        });
        await sync();
        await sync();
        expect((await other(0, {})).songs).toMatchObject({ [A]: { r: 5, t: 50 } });
    });

    it('an undo sent after a sync wins, though it carries the older rating time', async () => {
        const { other } = server();
        setRating([A], 3, 100);
        await sync();
        setRating([A], 5);
        await sync();
        setRating([A], 3, 100);
        await sync();
        expect(S.ratings[A]).toEqual({ r: 3, t: 100 });
        expect((await other(0, {})).songs).toEqual({ [A]: { r: 3, t: 100 } });
    });

    it('keeps a change made here while the sync was out, and sends it next time', async () => {
        const { other } = server();
        await sync();
        await other(0, { [A]: { r: 5, t: 9 } });
        const f = vi.mocked(fetch).getMockImplementation()!;
        vi.mocked(fetch).mockImplementationOnce(async (u, i) => { S.ratings[A] = { r: 2, t: 10 }; return f(u as string, i!); });
        await sync();
        expect(S.ratings[A]).toEqual({ r: 2, t: 10 });
        await sync();
        expect((await other(0, {})).songs).toEqual({ [A]: { r: 2, t: 10 } });
    });

    it('leaves out song IDs the server would refuse, rather than failing every sync', async () => {
        server();
        S.ratings = { 'not-a-spotify-id': { r: 4, t: 1 }, [A]: { r: 3, t: 1 } };
        await sync();
        expect(lastSent().songs).toEqual({ [A]: { r: 3, t: 1 } });
    });

    it('tries once more with a new token when the server says the sign-in failed', async () => {
        server();
        const f = vi.mocked(fetch).getMockImplementation()!;
        vi.mocked(fetch).mockImplementationOnce(async () => Response.json({ error: 'no' }, { status: 401 }));
        // the token refresh asks Spotify's accounts service
        vi.mocked(fetch).mockImplementationOnce(async () => Response.json({ access_token: 'new', expires_in: 3600 }));
        vi.mocked(fetch).mockImplementation(f);
        expect(await sync()).toEqual({ pulled: 0 });
        expect(localStorage.getItem(KEY.syncBase)).toContain('"rev"');
        const auths = vi.mocked(fetch).mock.calls.filter(([u]) => String(u).startsWith(RATINGS_URL)).map(([, i]) => (i!.headers as Record<string, string>).Authorization);
        expect(auths).toEqual(['Bearer tok', 'Bearer new', 'Bearer new']); // a first sync: two requests
    });

    it("keeps syncing after a 403 that isn't the server's own, such as a Cloudflare page", async () => {
        server();
        vi.mocked(fetch).mockImplementationOnce(async () => new Response('<html>blocked</html>', { status: 403 }));
        await sync();
        await sync();
        expect(localStorage.getItem(KEY.syncBase)).toContain('"rev"');
    });

    it('says what went wrong when the answer is not what the server sends', async () => {
        server();
        vi.mocked(fetch).mockImplementationOnce(async () => new Response('<html>tunnel error</html>'));
        await sync();
        expect(document.body.textContent).toContain("sent an answer Cullture doesn't understand");
    });

    // Last: once turned away, sync stays off for the rest of this module.
    it('goes quiet, without a message, when the server turns this account away', async () => {
        server(['someone-else']);
        S.ratings = { [A]: { r: 3, t: 1 } };
        expect(await sync()).toEqual({ pulled: 0 });
        vi.mocked(fetch).mockClear();
        await sync();
        expect(fetch).not.toHaveBeenCalled();
    });
});
