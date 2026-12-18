import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { app, clean } from '../server/server';

const A = 'a'.repeat(22);
let dir: string;
let handle: ReturnType<typeof app>;
const call = (path: string, body: unknown, auth = 'Bearer tok') => handle('POST', path, auth, JSON.stringify(body));

function spotify(playing: unknown = null, me = 'me') {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
        if (url.endsWith('/me')) return Response.json({ id: me });
        return playing ? Response.json(playing) : new Response(null, { status: 204 });
    }));
}

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cullture-'));
    handle = app({ dir, users: ['me'], spotify: 'https://spotify.test' });
    spotify();
});

describe('clean', () => {
    it('keeps only what an entry may hold', () => {
        expect(clean({ r: 3, t: 5, inst: true, x: 1 })).toEqual({ r: 3, t: 5, inst: true });
        expect(clean({ t: 5 })).toBeNull();
        expect(clean({ r: 6 })).toBeUndefined();
        expect(clean([1])).toBeUndefined();
    });
});

describe('server', () => {
    it('saves changes and returns only what others changed since', async () => {
        const first = await call('/sync', { since: 0, songs: { [A]: { r: 4, t: 1 } } });
        expect(first).toEqual({ status: 200, body: { rev: 1, songs: {} } });
        expect((await call('/sync', { since: 0, songs: {} })).body).toEqual({ rev: 1, songs: { [A]: { r: 4, t: 1 } } });
        expect((await call('/sync', { since: 1, songs: {} })).body).toEqual({ rev: 1, songs: {} });
        await call('/sync', { since: 1, songs: { [A]: null } });
        expect((await call('/sync', { since: 1, songs: {} })).body).toEqual({ rev: 2, songs: { [A]: null } });
    });

    it('checks the token with Spotify once, not on every request', async () => {
        await call('/sync', { since: 0 });
        await call('/sync', { since: 0 });
        expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('refuses accounts not on the list, bad sign-ins and bad songs', async () => {
        expect((await call('/sync', { since: 0 }, '')).status).toBe(401);
        spotify(null, 'stranger');
        expect((await call('/sync', { since: 0 }, 'Bearer x')).status).toBe(403);
        spotify();
        expect((await call('/sync', { since: 0, songs: { nope: { r: 1 } } })).status).toBe(400);
        expect((await call('/sync', { since: -1 })).status).toBe(400);
        expect((await handle('POST', '/sync', 'Bearer tok', '{')).status).toBe(400);
        expect((await call('/other', {})).status).toBe(404);
    });

    it("won't save over a damaged file", async () => {
        writeFileSync(join(dir, 'me.json'), '{');
        vi.spyOn(console, 'error').mockImplementation(() => {});
        expect((await call('/sync', { since: 0, songs: { [A]: { r: 1 } } })).status).toBe(500);
        expect(readFileSync(join(dir, 'me.json'), 'utf8')).toBe('{');
    });

    it('rates the playing song for Siri, the copy you asked for, keeping its tags', async () => {
        await call('/sync', { since: 0, songs: { [A]: { hid: true } } });
        spotify({ item: { id: 'x'.repeat(22), type: 'track', linked_from: { id: A } } });
        expect(await call('/playing', { r: '4' })).toEqual({ status: 200, body: { id: A, r: 4 } });
        const { songs } = (await call('/sync', { since: 0 })).body as { songs: Record<string, object> };
        expect(songs[A]).toMatchObject({ r: 4, hid: true });
    });

    it('says when nothing is playing', async () => {
        expect((await call('/playing', { r: 4 })).status).toBe(404);
        expect((await call('/playing', { r: 9 })).status).toBe(400);
    });
});
