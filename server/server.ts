/**
 * Cullture's ratings store: one small HTTP server with no dependencies, run on a Raspberry Pi behind
 * cloudflared. Each Spotify user's ratings are one JSON file in DATA_DIR. Every request signs in with
 * that user's Spotify access token, and only users listed in CULLTURE_USERS are let in. See docs/server.md.
 *
 * Run with `node server/server.ts` (Node 22.18 or newer runs TypeScript directly).
 */
import { createServer } from 'node:http';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** One song: its rating (1–5), when it was rated, and its tags. The same shape as the app's RatingEntry. */
export interface Entry { r?: number; t?: number; inst?: true; hid?: true }
/**
 * What a browser changed about one song, and nothing else, so it never overwrites what it didn't touch.
 * `r: null` clears the rating; a tag set false removes it. The last change to arrive wins: `t` is only
 * kept for the app to show, never compared, since each device's clock is its own.
 */
export interface Patch { r?: number | null; t?: number; inst?: boolean; hid?: boolean }
/** `v` is the revision a song last changed in; a cleared song is kept as null so other browsers hear of it. */
interface Store { rev: number; songs: Record<string, { e: Entry | null; v: number }> }
export interface Reply { status: number; body: unknown }

const SONG_ID = /^[A-Za-z0-9]{22}$/;
/** About 10,000 songs' worth of changes: far more than a first sync sends. */
export const MAX_BODY = 1 << 20;
/** Spotify tokens last an hour, so a token is checked with Spotify once, not on every request. */
const TOKEN_TTL = 60 * 60_000;
const TAGS = ['inst', 'hid'] as const;

const fail = (status: number, error: string) => Object.assign(new Error(error), { status });
const isRating = (r: unknown): r is number => typeof r === 'number' && Number.isInteger(r) && r >= 1 && r <= 5;

/** A valid patch, cleaned of anything else; undefined if it isn't one. */
export function clean(x: unknown): Patch | undefined {
    if (!x || typeof x !== 'object' || Array.isArray(x)) return undefined;
    const o = x as Record<string, unknown>;
    const p: Patch = {};
    if (o.r === null) p.r = null;
    else if (o.r !== undefined) {
        if (!isRating(o.r)) return undefined;
        p.r = o.r;
        if (typeof o.t === 'number' && Number.isFinite(o.t)) p.t = o.t;
    }
    for (const k of TAGS) if (typeof o[k] === 'boolean') p[k] = o[k];
    return p;
}

export function apply(cur: Entry | null, p: Patch): Entry | null {
    const out: Entry = { ...cur };
    if (p.r !== undefined) { delete out.r; delete out.t; }
    if (p.r) { out.r = p.r; if (p.t !== undefined) out.t = p.t; }
    for (const k of TAGS) { if (p[k] === true) out[k] = true; else if (p[k] === false) delete out[k]; }
    return out.r || out.inst || out.hid ? out : null;
}

export function app({ dir, users, spotify = 'https://api.spotify.com/v1' }: { dir: string; users: string[]; spotify?: string }) {
    mkdirSync(dir, { recursive: true });
    const seen = new Map<string, { id: string; until: number }>();
    const ask = (path: string, auth: string) => fetch(spotify + path, { headers: { Authorization: auth }, signal: AbortSignal.timeout(5000) });

    /** Who the token belongs to, if they're allowed in. Only allowed accounts are remembered. */
    async function signIn(auth: string): Promise<string> {
        if (!auth.startsWith('Bearer ')) throw fail(401, 'Sign in with Spotify');
        const hit = seen.get(auth);
        if (hit && hit.until > Date.now()) return hit.id;
        const r = await ask('/me', auth).catch(() => { throw fail(502, 'Couldn\'t reach Spotify to check the sign-in'); });
        if (r.status === 401) throw fail(401, 'Spotify didn\'t accept that sign-in');
        if (!r.ok) throw fail(502, `Couldn't check the sign-in with Spotify (${r.status})`);
        const { id } = (await r.json()) as { id: string };
        if (!users.includes(id)) throw fail(403, 'This Spotify account isn\'t allowed on this server');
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
        // Written aside, flushed to the card, then renamed: a power cut leaves the old file or the new one, never an empty one.
        const tmp = file(user) + '.tmp';
        const fd = openSync(tmp, 'w');
        try { writeFileSync(fd, JSON.stringify(s)); fsyncSync(fd); } finally { closeSync(fd); }
        renameSync(tmp, file(user));
        const d = openSync(dir, 'r');
        try { fsyncSync(d); } finally { closeSync(d); }
    }

    /**
     * POST /sync `{ since, songs }`: applies the patches this browser sent, and returns every song changed
     * since revision `since` and every song it sent, as they now stand, with the revision it is now up to.
     */
    function sync(user: string, body: Record<string, unknown>): Reply {
        let since = body.since as number;
        const songs = body.songs ?? {};
        if (!Number.isInteger(since) || since < 0) throw fail(400, '`since` must be a revision number');
        if (!songs || typeof songs !== 'object' || Array.isArray(songs)) throw fail(400, '`songs` must be an object');
        const patches: [string, Patch][] = [];
        for (const [id, x] of Object.entries(songs)) {
            const p = clean(x);
            if (!SONG_ID.test(id) || !p) throw fail(400, `Not a valid song: ${id.slice(0, 40)}`);
            patches.push([id, p]);
        }
        const s = load(user);
        if (since > s.rev) since = 0; // the server's file was replaced by an older one: send everything
        const rev = s.rev + 1;
        for (const [id, p] of patches) {
            const e = apply(s.songs[id]?.e ?? null, p);
            // Only real changes: others would download every no-op, and junk IDs would fill the file.
            if (JSON.stringify(e) !== JSON.stringify(s.songs[id]?.e ?? null)) s.songs[id] = { e, v: s.rev = rev };
        }
        if (s.rev === rev) save(user, s);
        const out: Record<string, Entry | null> = {};
        for (const [id, { e, v }] of Object.entries(s.songs)) if (v > since) out[id] = e;
        for (const [id] of patches) out[id] = s.songs[id]?.e ?? null;
        return { status: 200, body: { rev: s.rev, songs: out } };
    }

    /** POST /playing `{ r }`: rates the song playing now, for the Siri shortcut. Keeps its tags. */
    async function ratePlaying(user: string, auth: string, body: Record<string, unknown>): Promise<Reply> {
        // A string too: Shortcuts may send the number as text.
        const r = typeof body.r === 'string' ? Number(body.r) : body.r;
        if (!isRating(r)) throw fail(400, '`r` must be 1 to 5');
        const res = await ask('/me/player/currently-playing?market=from_token', auth).catch(() => { throw fail(502, 'Couldn\'t reach Spotify'); });
        if (res.status === 204) throw fail(404, 'Nothing is playing');
        if (!res.ok) throw fail(502, `Spotify returned ${res.status}`);
        const { item } = (await res.json()) as { item?: { id?: string; type?: string; linked_from?: { id?: string } } | null };
        // linked_from is the song you asked for, when Spotify plays another copy of it: the one in your playlist.
        const id = item?.linked_from?.id ?? item?.id;
        if (!id || item?.type !== 'track') throw fail(404, 'No song is playing');
        const s = load(user);
        s.rev++;
        s.songs[id] = { e: apply(s.songs[id]?.e ?? null, { r, t: Date.now() }), v: s.rev };
        save(user, s);
        return { status: 200, body: { id, r } };
    }

    /** Answers one request. Its body is only read, by `read`, once the sign-in checks out. */
    return async function handle(method: string, path: string, auth: string, read: () => Promise<string>): Promise<Reply> {
        try {
            if (method !== 'POST' || (path !== '/sync' && path !== '/playing')) throw fail(404, 'Not found');
            const user = await signIn(auth);
            const raw = await read();
            let body: unknown;
            try { body = JSON.parse(raw || '{}'); } catch { throw fail(400, 'The body isn\'t JSON'); }
            if (!body || typeof body !== 'object' || Array.isArray(body)) throw fail(400, 'The body must be a JSON object');
            return path === '/sync' ? sync(user, body as Record<string, unknown>) : await ratePlaying(user, auth, body as Record<string, unknown>);
        } catch (e) {
            const status = (e as { status?: number }).status;
            if (!status) console.error(e);
            return { status: status ?? 500, body: { error: status ? (e as Error).message : 'Server error' } };
        }
    };
}

/** The HTTP side: CORS, the body size limit, and never letting one bad request take the server down. */
export function listen(handle: ReturnType<typeof app>, port: number) {
    return createServer(async (req, res) => {
        try {
            // Bearer tokens, not cookies, so any page may call it: it still needs a Spotify sign-in.
            res.setHeader('Access-Control-Allow-Origin', '*');
            res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
            res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
            if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
            const url = new URL(req.url ?? '/', 'http://x');
            const read = async () => {
                const chunks: Buffer[] = [];
                let size = 0;
                try {
                    for await (const c of req as AsyncIterable<Buffer>) {
                        size += c.length;
                        if (size > MAX_BODY) break;
                        chunks.push(c);
                    }
                } catch { throw fail(400, 'The request was cut off'); }
                if (size > MAX_BODY) throw fail(413, 'The body is too big');
                return Buffer.concat(chunks).toString();
            };
            const { status, body } = await handle(req.method ?? 'GET', url.pathname, req.headers.authorization ?? '', read);
            res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
            if (status === 413) req.destroy();
        } catch {
            if (res.headersSent) res.destroy(); else res.writeHead(500).end();
        }
    }).listen(port, '127.0.0.1');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const users = (process.env.CULLTURE_USERS ?? '').split(',').map(u => u.trim()).filter(Boolean);
    if (!users.length) { console.error('Set CULLTURE_USERS to the Spotify user IDs allowed to use this server.'); process.exit(1); }
    const port = Number(process.env.PORT ?? 8787);
    listen(app({ dir: process.env.DATA_DIR ?? 'data', users }), port)
        .on('listening', () => console.log(`Cullture ratings server on http://127.0.0.1:${port}`));
}
