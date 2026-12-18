/**
 * Cullture's ratings store: one small HTTP server with no dependencies, run on a Raspberry Pi behind
 * cloudflared. Each Spotify user's ratings are one JSON file in DATA_DIR. Every request signs in with
 * that user's Spotify access token, and only users listed in CULLTURE_USERS are let in. See docs/server.md.
 *
 * Run with `node server/server.ts` (Node 22.18 or newer runs TypeScript directly).
 */
import { createServer } from 'node:http';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** One song: its rating (1–5), when it was rated, and its tags. The same shape as the app's RatingEntry. */
export interface Entry { r?: number; t?: number; inst?: true; hid?: true }
/** `v` is the revision a song last changed in; a cleared song is kept as null so other browsers hear of it. */
interface Store { rev: number; songs: Record<string, { e: Entry | null; v: number }> }
export interface Reply { status: number; body: unknown }

const SONG_ID = /^[A-Za-z0-9]{22}$/;
export const MAX_BODY = 4 << 20;
/** Spotify tokens last an hour, so a token is checked with Spotify once, not on every request. */
const TOKEN_TTL = 60 * 60_000;

const fail = (status: number, error: string) => Object.assign(new Error(error), { status });

/** A valid entry, cleaned of anything else; null for a cleared song; undefined if it isn't one. */
export function clean(x: unknown): Entry | null | undefined {
    if (x === null) return null;
    if (!x || typeof x !== 'object' || Array.isArray(x)) return undefined;
    const o = x as Record<string, unknown>;
    const e: Entry = {};
    if (o.r !== undefined) {
        if (typeof o.r !== 'number' || !Number.isInteger(o.r) || o.r < 1 || o.r > 5) return undefined;
        e.r = o.r;
        if (typeof o.t === 'number' && Number.isFinite(o.t)) e.t = o.t;
    }
    if (o.inst === true) e.inst = true;
    if (o.hid === true) e.hid = true;
    return Object.keys(e).length ? e : null;
}

export function app({ dir, users, spotify = 'https://api.spotify.com/v1' }: { dir: string; users: string[]; spotify?: string }) {
    mkdirSync(dir, { recursive: true });
    const seen = new Map<string, { id: string; until: number }>();

    async function signIn(auth: string): Promise<string> {
        if (!auth.startsWith('Bearer ')) throw fail(401, 'Sign in with Spotify');
        const hit = seen.get(auth);
        if (hit && hit.until > Date.now()) return hit.id;
        const r = await fetch(`${spotify}/me`, { headers: { Authorization: auth } });
        if (r.status === 401) throw fail(401, 'Spotify didn\'t accept that sign-in');
        if (!r.ok) throw fail(502, `Couldn't check the sign-in with Spotify (${r.status})`);
        const { id } = (await r.json()) as { id: string };
        for (const [k, v] of seen) if (v.until <= Date.now()) seen.delete(k);
        seen.set(auth, { id, until: Date.now() + TOKEN_TTL });
        return id;
    }

    const file = (user: string) => join(dir, encodeURIComponent(user) + '.json');
    function load(user: string): Store {
        try {
            return JSON.parse(readFileSync(file(user), 'utf8')) as Store;
        } catch (e) {
            if ((e as { code?: string }).code === 'ENOENT') return { rev: 0, songs: {} };
            throw e; // a damaged file: refuse, rather than save over it
        }
    }
    function save(user: string, s: Store): void {
        // Written aside then renamed, so a power cut never leaves half a file.
        writeFileSync(file(user) + '.tmp', JSON.stringify(s));
        renameSync(file(user) + '.tmp', file(user));
    }

    /**
     * POST /sync `{ since, songs }`: saves the songs this browser changed (null clears one) and returns every
     * song changed since revision `since` by anyone else, with the revision it is now up to.
     */
    function sync(user: string, body: Record<string, unknown>): Reply {
        let since = body.since as number;
        const songs = body.songs ?? {};
        if (!Number.isInteger(since) || since < 0) throw fail(400, '`since` must be a revision number');
        if (!songs || typeof songs !== 'object' || Array.isArray(songs)) throw fail(400, '`songs` must be an object');
        const changes: Record<string, Entry | null> = {};
        for (const [id, x] of Object.entries(songs)) {
            const e = clean(x);
            if (!SONG_ID.test(id) || e === undefined) throw fail(400, `Not a valid song: ${id.slice(0, 40)}`);
            changes[id] = e;
        }
        const s = load(user);
        if (Object.keys(changes).length) {
            s.rev++;
            for (const [id, e] of Object.entries(changes)) s.songs[id] = { e, v: s.rev };
            save(user, s);
        }
        if (since > s.rev) since = 0; // the server's file was replaced by an older one: send everything
        const out: Record<string, Entry | null> = {};
        for (const [id, { e, v }] of Object.entries(s.songs)) if (v > since && !Object.hasOwn(changes, id)) out[id] = e;
        return { status: 200, body: { rev: s.rev, songs: out } };
    }

    /** POST /playing `{ r }`: rates the song playing now, for the Siri shortcut. Keeps its tags. */
    async function ratePlaying(user: string, auth: string, body: Record<string, unknown>): Promise<Reply> {
        const r = Number(body.r);
        if (!Number.isInteger(r) || r < 1 || r > 5) throw fail(400, '`r` must be 1 to 5');
        const res = await fetch(`${spotify}/me/player/currently-playing?market=from_token`, { headers: { Authorization: auth } });
        if (res.status === 204) throw fail(404, 'Nothing is playing');
        if (!res.ok) throw fail(502, `Spotify returned ${res.status}`);
        const { item } = (await res.json()) as { item?: { id?: string; type?: string; linked_from?: { id?: string } } | null };
        // linked_from is the song you asked for, when Spotify plays another copy of it: the one in your playlist.
        const id = item?.linked_from?.id ?? item?.id;
        if (!id || item?.type !== 'track') throw fail(404, 'No song is playing');
        const s = load(user);
        s.rev++;
        s.songs[id] = { e: { ...(s.songs[id]?.e ?? {}), r, t: Date.now() }, v: s.rev };
        save(user, s);
        return { status: 200, body: { id, r } };
    }

    /** Answers one request. `raw` is its body. */
    return async function handle(method: string, path: string, auth: string, raw: string): Promise<Reply> {
        try {
            if (method !== 'POST' || (path !== '/sync' && path !== '/playing')) throw fail(404, 'Not found');
            let body: unknown;
            try { body = JSON.parse(raw || '{}'); } catch { throw fail(400, 'The body isn\'t JSON'); }
            if (!body || typeof body !== 'object' || Array.isArray(body)) throw fail(400, 'The body must be a JSON object');
            const user = await signIn(auth);
            if (!users.includes(user)) throw fail(403, 'This Spotify account isn\'t allowed on this server');
            return path === '/sync' ? sync(user, body as Record<string, unknown>) : await ratePlaying(user, auth, body as Record<string, unknown>);
        } catch (e) {
            const status = (e as { status?: number }).status;
            if (!status) console.error(e);
            return { status: status ?? 500, body: { error: status ? (e as Error).message : 'Server error' } };
        }
    };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const users = (process.env.CULLTURE_USERS ?? '').split(',').map(u => u.trim()).filter(Boolean);
    if (!users.length) { console.error('Set CULLTURE_USERS to the Spotify user IDs allowed to use this server.'); process.exit(1); }
    const handle = app({ dir: process.env.DATA_DIR ?? 'data', users });
    const port = Number(process.env.PORT ?? 8787);
    createServer(async (req, res) => {
        // Bearer tokens, not cookies, so any page may call it: it still needs a Spotify sign-in.
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
        res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
        if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const c of req as AsyncIterable<Buffer>) {
            size += c.length;
            if (size > MAX_BODY) { res.writeHead(413).end(); req.destroy(); return; }
            chunks.push(c);
        }
        const url = new URL(req.url ?? '/', 'http://x');
        const { status, body } = await handle(req.method ?? 'GET', url.pathname, req.headers.authorization ?? '', Buffer.concat(chunks).toString());
        res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    }).listen(port, '127.0.0.1', () => console.log(`Cullture ratings server on http://127.0.0.1:${port}`));
}
