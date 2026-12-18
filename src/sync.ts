/**
 * Rating sync through Cullture's own server (server/server.ts), so every browser shares ratings and
 * tags. Each browser keeps its own copy and remembers what the server held at its last sync (the base)
 * and how far it has read (`rev`): its own changes are whatever differs from the base. See docs/sync.md.
 */
import { messageOf } from './api';
import { getToken } from './auth';
import { KEY, RATINGS_URL } from './config';
import { renderList } from './list';
import { renderDeck } from './player';
import { S, flushRatings } from './state';
import { TAGS } from './tags';
import { toast } from './toast';
import type { RatingEntry, Ratings } from './types';
import { LS } from './util';

/** No `rev`: never synced (or a base left by the old playlist sync), so the next sync is a first sync. */
interface Base { rev?: number; songs: Ratings }
type Changes = Record<string, RatingEntry | null>;
interface Reply { rev: number; songs: Changes }

export class ServerError extends Error {
    constructor(message: string, readonly status: number) { super(message); }
}

export const same = (a?: RatingEntry, b?: RatingEntry): boolean =>
    (a?.r ?? 0) === (b?.r ?? 0) && (a?.t ?? 0) === (b?.t ?? 0) && TAGS.every(t => !!a?.[t.key] === !!b?.[t.key]);

/** Two copies of a song, for a first sync: the newer rating, and the tags of both. */
export function merge(a: RatingEntry = {}, b: RatingEntry = {}): RatingEntry {
    const newer = b.r && (!a.r || (b.t ?? 0) > (a.t ?? 0)) ? b : a;
    const out: RatingEntry = newer.r ? { r: newer.r, ...(newer.t ? { t: newer.t } : {}) } : {};
    for (const { key } of TAGS) if (a[key] || b[key]) out[key] = true;
    return out;
}

async function post(body: { since: number; songs: Changes }): Promise<Reply> {
    const r = await fetch(RATINGS_URL + '/sync', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + await getToken(), 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    });
    const j = (await r.json().catch(() => ({}))) as Partial<Reply> & { error?: string };
    if (!r.ok) throw new ServerError(j.error || `The ratings server returned ${r.status}`, r.status);
    return j as Reply;
}

/** Copies, never the same object: setRating changes entries in place, which would change the base too. */
const put = (to: Ratings, id: string, e: RatingEntry | null | undefined) => { if (e) to[id] = { ...e }; else delete to[id]; };

async function run(): Promise<SyncResult> {
    let base = LS.get<Base>(KEY.syncBase, { songs: {} });
    let pulled = 0;
    if (base.rev === undefined) {
        // First sync here: merge with the server, so neither side loses anything.
        const all = await post({ since: 0, songs: {} });
        base = { rev: all.rev, songs: {} };
        for (const [id, e] of Object.entries(all.songs)) put(base.songs, id, e);
        for (const id of Object.keys(base.songs)) {
            const m = merge(base.songs[id], S.ratings[id]);
            if (!same(m, S.ratings[id])) { put(S.ratings, id, m); pulled++; }
        }
    }

    const changes: Changes = {};
    for (const id of new Set([...Object.keys(S.ratings), ...Object.keys(base.songs)])) {
        if (!same(S.ratings[id], base.songs[id])) changes[id] = S.ratings[id] ? { ...S.ratings[id] } : null;
    }
    const res = await post({ since: base.rev ?? 0, songs: changes });
    for (const [id, e] of Object.entries(res.songs)) {
        // Changed here while the request was out: kept, and sent at the next sync.
        if (same(S.ratings[id], base.songs[id])) { put(S.ratings, id, e); pulled++; }
        put(base.songs, id, e);
    }
    for (const [id, e] of Object.entries(changes)) put(base.songs, id, e);
    base.rev = res.rev;
    if (pulled) { flushRatings(); if (S.source) { renderList(); renderDeck(); } }
    LS.set(KEY.syncBase, base);
    return { pulled };
}

/** `busy`: another tab was syncing, so this one didn't; it tries again in a few seconds. */
type SyncResult = { pulled: number; busy?: true };

let chain: Promise<unknown> = Promise.resolve();
/** The sync queued behind the running one, not started yet: later callers share it rather than queue more. */
let waiting: Promise<SyncResult> | undefined;
let lastError = '';
/** Set when the server turns this Spotify account away: someone else's copy of Cullture, so stay quiet. */
let off = !RATINGS_URL;
/** Syncs now, after any sync already running. Reports failures, but the same one only once in a row. */
export function sync(): Promise<SyncResult> {
    if (off) return Promise.resolve({ pulled: 0 });
    if (waiting) return waiting;
    const next = chain.then(async () => {
        waiting = undefined;
        // One sync at a time across tabs too, or two syncing from the same base both send the same change.
        if (!navigator.locks) return run();
        return await navigator.locks.request('cullture-sync', { ifAvailable: true }, (lock): Promise<SyncResult> | SyncResult => {
            if (lock) return run();
            syncSoon();
            return { pulled: 0, busy: true };
        });
    }).then(res => { lastError = ''; return res; }, (e: unknown) => {
        if (e instanceof ServerError && e.status === 403) { off = true; return { pulled: 0 }; }
        const msg = 'Couldn\'t sync ratings: ' + messageOf(e);
        if (msg !== lastError) toast(msg);
        lastError = msg;
        return { pulled: 0 };
    });
    chain = waiting = next;
    return next;
}

let soon: number | undefined;
/** Syncs a few seconds after the last change, so a burst of ratings goes up together. */
export function syncSoon(): void {
    if (off) return;
    clearTimeout(soon);
    soon = window.setTimeout(() => { void sync(); }, 5000);
}
