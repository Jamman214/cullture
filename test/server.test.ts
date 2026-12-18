import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { app, apply, clean, listen } from '../server/server';

const A = 'a'.repeat(22);
let dir: string;
let handle: ReturnType<typeof app>;
const call = (path: string, body: unknown, auth = 'Bearer tok') => handle('POST', path, auth, async () => JSON.stringify(body));
const songs = async (since = 0) => ((await call('/sync', { since })).body as { songs: Record<string, unknown> }).songs;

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

describe('clean and apply', () => {
    it('keeps only what a patch may hold', () => {
        expect(clean({ r: 3, t: 5, inst: false, x: 1 })).toEqual({ r: 3, t: 5, inst: false });
        expect(clean({ r: null })).toEqual({ r: null });
        expect(clean({ r: 6 })).toBeUndefined();
        expect(clean(null)).toBeUndefined();
    });
    it('changes only what the patch names; the last change wins, whatever its time', () => {
        expect(apply({ r: 5, t: 9 }, { hid: true })).toEqual({ r: 5, t: 9, hid: true });
        expect(apply({ r: 5, t: 9 }, { r: 3, t: 1 })).toEqual({ r: 3, t: 1 });
        expect(apply({ r: 5, t: 9 }, { r: 3 })).toEqual({ r: 3 });
        expect(apply({ r: 5, t: 9, hid: true }, { r: null })).toEqual({ hid: true });
        expect(apply({ hid: true }, { hid: false })).toBeNull();
    });
});

describe('server', () => {
    it('saves patches and returns what changed since, its own included', async () => {
        expect(await call('/sync', { since: 0, songs: { [A]: { r: 4, t: 1 } } })).toEqual({ status: 200, body: { rev: 1, songs: { [A]: { r: 4, t: 1 } } } });
        expect(await songs(1)).toEqual({});
        await call('/sync', { since: 1, songs: { [A]: { r: null } } });
        expect(await songs(1)).toEqual({ [A]: null });
        expect(await songs(99)).toEqual({ [A]: null }); // a revision it never reached: everything
    });

    it('saves nothing, and keeps the revision, for a change that changes nothing', async () => {
        await call('/sync', { since: 0, songs: { [A]: { r: 4 } } });
        expect(await call('/sync', { since: 1, songs: { [A]: { r: 4 }, ['z'.repeat(22)]: { hid: false } } }))
            .toEqual({ status: 200, body: { rev: 1, songs: { [A]: { r: 4 }, ['z'.repeat(22)]: null } } });
        expect(await songs()).toEqual({ [A]: { r: 4 } });
    });

    it('checks the token with Spotify once, not on every request', async () => {
        await call('/sync', { since: 0 });
        await call('/sync', { since: 0 });
        expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('refuses accounts not on the list, bad sign-ins and bad songs', async () => {
        expect((await call('/sync', { since: 0 }, '')).status).toBe(401);
        spotify(null, 'stranger');
        const read = vi.fn(async () => '{}');
        expect((await handle('POST', '/sync', 'Bearer x', read)).status).toBe(403);
        expect((await handle('POST', '/sync', 'Bearer x', read)).status).toBe(403);
        expect(read).not.toHaveBeenCalled(); // turned away before the body is read
        expect(fetch).toHaveBeenCalledTimes(2); // and not remembered
        spotify();
        expect((await call('/sync', { since: 0, songs: { nope: { r: 1 } } })).status).toBe(400);
        expect((await call('/sync', { since: -1 })).status).toBe(400);
        expect((await handle('POST', '/sync', 'Bearer tok', async () => '{')).status).toBe(400);
        expect((await call('/other', {})).status).toBe(404);
        vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 401 }));
        expect((await call('/sync', { since: 0 }, 'Bearer revoked')).status).toBe(401);
        vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 503 }));
        expect((await call('/sync', { since: 0 }, 'Bearer busy')).status).toBe(502);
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
        expect((await songs())[A]).toMatchObject({ r: 4, hid: true });
        expect((await call('/playing', { r: true })).status).toBe(400);
    });

    it('says when nothing is playing', async () => {
        expect((await call('/playing', { r: 4 })).status).toBe(404);
        expect((await call('/playing', { r: 9 })).status).toBe(400);
    });
});

describe('HTTP', () => {
    it('survives a client hanging up mid-body, and turns away anonymous requests unread', async () => {
        const srv = listen(handle, 0);
        await new Promise(r => srv.once('listening', r));
        const port = (srv.address() as AddressInfo).port;
        const send = (headers: Record<string, string>, body: string, hangUp = false) => new Promise<number>(done => {
            const req = request({ port, method: 'POST', path: '/sync', headers }, res => { res.resume(); done(res.statusCode!); });
            req.on('error', () => done(0));
            req.write(body);
            if (hangUp) setTimeout(() => { req.destroy(); done(0); }, 50); else req.end();
        });
        await send({ Authorization: 'Bearer tok', 'Content-Length': '1000' }, '{"si', true);
        expect(await send({}, '{}')).toBe(401);
        expect(await send({ Authorization: 'Bearer tok' }, '{"since":0}')).toBe(200);
        srv.close();
    });
});
