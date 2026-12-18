import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../server/server';
import { KEY, RATINGS_URL } from '../src/config';
import { S } from '../src/state';
import { merge, sync } from '../src/sync';
import { reset } from './helpers';

/** Song IDs the server accepts: 22 letters. */
const A = 'a'.repeat(22), B = 'b'.repeat(22), C = 'c'.repeat(22);

describe('merge', () => {
    it('takes the newer rating and the tags of both', () => {
        expect(merge({ r: 2, t: 5, hid: true }, { r: 4, t: 9 })).toEqual({ r: 4, t: 9, hid: true });
        expect(merge({ r: 2, t: 9 }, { r: 4, t: 5, inst: true })).toEqual({ r: 2, t: 9, inst: true });
        expect(merge({ hid: true }, { r: 3, t: 1 })).toEqual({ r: 3, t: 1, hid: true });
    });
});

/** Every sync goes to the real server code, with Spotify's /me faked. `other` is a second device. */
function server(users = ['me']) {
    const handle = app({ dir: mkdtempSync(join(tmpdir(), 'cullture-')), users, spotify: 'https://spotify.test' });
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
        if (url === 'https://spotify.test/me') return Response.json({ id: 'me' });
        const { status, body } = await handle('POST', url.slice(RATINGS_URL.length), String((init.headers as Record<string, string>).Authorization), String(init.body));
        return Response.json(body, { status });
    }));
    return {
        other: async (since: number, songs: object) => (await handle('POST', '/sync', 'Bearer other', JSON.stringify({ since, songs }))).body as { rev: number; songs: object }
    };
}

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
        const fetches = vi.mocked(fetch).mock.calls.filter(([u]) => String(u).endsWith('/sync'));
        expect(JSON.parse(String(fetches.at(-1)![1]!.body)).songs).toEqual({ [A]: { r: 2, t: 60 }, [C]: null });
    });

    it("takes another device's changes, including clears", async () => {
        const { other } = server();
        S.ratings = { [A]: { r: 3, t: 1 }, [B]: { r: 4, t: 1 } };
        await sync();
        const { rev } = await other(0, {});
        await other(rev, { [A]: { r: 1, t: 99 }, [B]: null });
        expect(await sync()).toEqual({ pulled: 2 });
        expect(S.ratings).toEqual({ [A]: { r: 1, t: 99 } });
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

    it('goes quiet, without a message, when the server turns this account away', async () => {
        server(['someone-else']);
        S.ratings = { [A]: { r: 3, t: 1 } };
        expect(await sync()).toEqual({ pulled: 0 });
        expect(document.querySelector('#toast')?.textContent ?? '').not.toContain('sync');
        vi.mocked(fetch).mockClear();
        await sync();
        expect(fetch).not.toHaveBeenCalled();
    });
});
