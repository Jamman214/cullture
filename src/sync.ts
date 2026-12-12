/**
 * Rating sync through Spotify. Seven private playlists hold every rating and tag: "Cullture ★1" to
 * "Cullture ★5", "Cullture: instrumental" and "Cullture: hidden". Each browser keeps its own copy and
 * remembers what the playlists held at its last sync (the base), which tells its own changes apart
 * from other devices'. See docs/sync.md.
 */
import { api, messageOf } from './api';
import { KEY, PAGE } from './config';
import { confirmBox } from './cull';
import { renderList } from './list';
import { renderDeck } from './player';
import { S, flushRatings } from './state';
import { addToPlaylist, createPlaylist, getSources, getTracks, removeFromSource } from './spotify';
import { TAGS, type TagKey } from './tags';
import { toast } from './toast';
import type { Paging, Ratings, Source, SpotifyPlaylist } from './types';
import { LS, plural } from './util';

/** What the playlists hold for one song. */
export type Synced = { r?: number } & Partial<Record<TagKey, true>>;
/** One song as the playlists hold it now: its rating is from the star playlist it was added to last. */
export type RemoteSong = Synced & { rAt: number; stars: number[] };
export type ListKey = '1' | '2' | '3' | '4' | '5' | TagKey;
interface Base { songs: Record<string, Synced>; snaps: Record<string, string> }

export const LISTS: { key: ListKey; name: string }[] = [
    ...[1, 2, 3, 4, 5].map(r => ({ key: String(r) as ListKey, name: `Cullture ★${r}` })),
    ...TAGS.map(t => ({ key: t.key, name: `Cullture: ${t.label.toLowerCase()}` }))
];
const isTag = (k: ListKey): k is TagKey => TAGS.some(t => t.key === k);
/** Asking before clearing more than this many songs because another device cleared them. */
const CONFIRM_OVER = 5;

export const syncList = (key: ListKey): Source | undefined => {
    const name = LISTS.find(l => l.key === key)!.name;
    return S.sources.find(s => s.editable && s.name === name);
};
export const missingLists = () => LISTS.filter(l => !syncList(l.key)).map(l => l.name);

export interface Plan {
    /** Songs whose entry here changes, and the new value ({} removes it). `t` is set for a new rating. */
    local: Record<string, Synced & { t?: number }>;
    add: Partial<Record<ListKey, string[]>>;
    remove: Partial<Record<ListKey, string[]>>;
    /** What the playlists hold once this plan has been carried out. */
    base: Record<string, Synced>;
    /** Songs losing a rating or tag here because another device removed it. */
    cleared: string[];
}

/**
 * Works out a sync, comparing each song three ways: here, at the last sync, and on Spotify now.
 * Whichever side changed since the last sync wins. If both did, a rating wins over a clear, and of
 * two ratings the newer one wins. `keepLocal` refuses other devices' clears: those songs are put back.
 */
export function plan(local: Ratings, base: Record<string, Synced>, remote: Map<string, RemoteSong>, keepLocal = false): Plan {
    const p: Plan = { local: {}, add: {}, remove: {}, base: {}, cleared: [] };
    const push = (to: Partial<Record<ListKey, string[]>>, k: ListKey, id: string) => (to[k] ??= []).push(id);
    const ids = new Set([...Object.keys(local), ...Object.keys(base), ...remote.keys()]);
    for (const id of ids) {
        const e = local[id] ?? {};
        const B = base[id] ?? {};
        const R = remote.get(id) ?? { rAt: 0, stars: [] };
        let cleared = false;

        let r: number | undefined;
        if (e.r === B.r) { r = R.r; cleared = !!e.r && !R.r; }
        else if (R.r === B.r || e.r === R.r) r = e.r;
        else if (!e.r || !R.r) r = e.r || R.r;
        else r = (e.t ?? 0) >= R.rAt ? e.r : R.r;
        if (cleared && keepLocal) r = e.r;

        const res: Synced = r ? { r } : {};
        const out: Synced & { t?: number } = { ...res };
        let changed = r !== e.r;
        if (r && changed) out.t = R.rAt || Date.now();
        else if (r) out.t = e.t;
        for (const { key: k } of TAGS) {
            const L = !!e[k], Bk = !!B[k], Rk = !!R[k];
            let v = L === Bk ? Rk : L;
            if (L && Bk && !Rk) { cleared = true; if (keepLocal) v = true; }
            if (v) res[k] = out[k] = true;
            if (v !== L) changed = true;
            if (v && !Rk) push(p.add, k, id);
            if (!v && Rk) push(p.remove, k, id);
        }
        if (changed) p.local[id] = out;
        if (cleared && !keepLocal) p.cleared.push(id);
        for (const s of R.stars) if (s !== r) push(p.remove, String(s) as ListKey, id);
        if (r && !R.stars.includes(r)) push(p.add, String(r) as ListKey, id);
        if (Object.keys(res).length) p.base[id] = res;
    }
    return p;
}

/** Each sync playlist's version, from the list of your playlists: usually one request, where asking each would take seven. */
async function versions(ids: Set<string>): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    let next: string | null = `/me/playlists?limit=${PAGE}`;
    while (next && out.size < ids.size) {
        const pg: Paging<SpotifyPlaylist | null> = await api(next);
        for (const p of pg.items || []) if (p && ids.has(p.id) && p.snapshot_id) out.set(p.id, p.snapshot_id);
        next = pg.next;
    }
    return out;
}

/** Reads the playlists, using the base for any that haven't changed since the last sync. */
async function readRemote(lists: Record<ListKey, Source>, base: Base): Promise<{ remote: Map<string, RemoteSong>; snaps: Record<string, string> }> {
    const remote = new Map<string, RemoteSong>();
    const snaps: Record<string, string> = {};
    const current = await versions(new Set(LISTS.map(l => lists[l.key].id)));
    for (const { key } of LISTS) {
        const src = lists[key];
        const snap = current.get(src.id);
        let songs: [string, number][];
        if (snap && base.snaps[src.id] === snap) {
            songs = Object.entries(base.songs).filter(([, s]) => (isTag(key) ? !!s[key] : String(s.r) === key)).map(([id]) => [id, 0]);
            snaps[src.id] = snap;
        } else {
            songs = (await getTracks(src, undefined, snap)).map(t => [t.id, Date.parse(t.added) || 0]);
            if (src.snapshot) snaps[src.id] = src.snapshot;
        }
        for (const [id, at] of songs) {
            const s = remote.get(id) ?? { rAt: 0, stars: [] };
            if (isTag(key)) s[key] = true;
            else {
                s.stars.push(Number(key));
                if (!s.r || at >= s.rAt) { s.r = Number(key); s.rAt = at; }
            }
            remote.set(id, s);
        }
    }
    return { remote, snaps };
}

/** Set by "Sync ratings with Spotify…": the next sync that runs forgets the last one first (see setupSync). */
let fresh = false;

async function run(): Promise<SyncResult> {
    const lists = Object.fromEntries(LISTS.map(l => [l.key, syncList(l.key)])) as Record<ListKey, Source | undefined>;
    if (Object.values(lists).some(s => !s)) return { pulled: 0, pushed: 0 };
    // Here, holding the lock: a sync still running when it was asked for would save its base after a delete made then.
    if (fresh) { LS.del(KEY.syncBase); fresh = false; }
    const base = LS.get<Base>(KEY.syncBase, { songs: {}, snaps: {} });
    let { remote, snaps } = await readRemote(lists as Record<ListKey, Source>, base);

    let p = plan(S.ratings, base.songs, remote);
    if (p.cleared.length > CONFIRM_OVER) {
        const ok = await confirmBox(
            `Clear ${plural(p.cleared.length, 'song')} here too?`,
            `Another device removed the rating or a tag from ${plural(p.cleared.length, 'song')}. Clear them here too? Keep them puts them back on Spotify.`,
            'Clear them'
        );
        // Read and planned again: ratings here or on Spotify (a Siri rating) may have changed while the question was open.
        ({ remote, snaps } = await readRemote(lists as Record<ListKey, Source>, base));
        p = plan(S.ratings, base.songs, remote, !ok);
    }

    // Saved here first, so a failed upload loses nothing: the next sync tries again.
    for (const [id, v] of Object.entries(p.local)) {
        if (Object.keys(v).length) S.ratings[id] = v; else delete S.ratings[id];
    }
    const pulled = Object.keys(p.local).length;
    if (pulled) { flushRatings(); if (S.source) { renderList(); renderDeck(); } }

    const uri = (id: string) => `spotify:track:${id}`;
    const pushed = Object.values(p.add).reduce((n, a) => n + a.length, 0);
    let sent = 0;
    // Adds before removes, so a song moving between star playlists is never in neither.
    for (const { key } of LISTS) {
        const ids = p.add[key];
        if (!ids?.length) continue;
        const snap = await addToPlaylist(lists[key]!.id, ids.map(uri), n => {
            sent += n;
            if (pushed > 50) toast(`Syncing ratings to Spotify: ${sent} of ${pushed}…`);
        });
        if (snap) snaps[lists[key]!.id] = snap;
    }
    for (const { key } of LISTS) {
        const ids = p.remove[key];
        if (!ids?.length) continue;
        const src = lists[key]!;
        await removeFromSource(src, ids.map(uri), (_, snap) => { if (snap) snaps[src.id] = snap; });
    }
    // shortcut: a change another device made between this sync's read and write is taken as seen until that playlist changes again; read playlists in full each time if that bites
    LS.set(KEY.syncBase, { songs: p.base, snaps } satisfies Base);
    return { pulled, pushed };
}

/** `busy`: another tab was syncing, so this one didn't; it tries again in a few seconds. */
type SyncResult = { pulled: number; pushed: number; busy?: true };

let chain: Promise<unknown> = Promise.resolve();
/** The sync queued behind the running one, not started yet: later callers share it rather than queue more. */
let waiting: Promise<SyncResult> | undefined;
let lastError = '';
/** Syncs now, after any sync already running. Reports failures, but the same one only once in a row. */
export function sync(): Promise<SyncResult> {
    if (waiting) return waiting;
    const next = chain.then(async () => {
        waiting = undefined;
        // One sync at a time across tabs too, or two syncing from the same base both add the same songs.
        // Not waiting for the lock: another tab's sync may sit on its "Clear N songs?" question for ever. Try again shortly.
        if (!navigator.locks) return run();
        return await navigator.locks.request('cullture-sync', { ifAvailable: true }, (lock): Promise<SyncResult> | SyncResult => {
            if (lock) return run();
            syncSoon();
            return { pulled: 0, pushed: 0, busy: true };
        });
    }).then(res => { lastError = ''; return res; }, (e: unknown) => {
        const msg = 'Couldn\'t sync ratings with Spotify: ' + messageOf(e);
        if (msg !== lastError) toast(msg);
        lastError = msg;
        return { pulled: 0, pushed: 0 };
    });
    chain = waiting = next;
    return next;
}

let soon: number | undefined;
/** Syncs a few seconds after the last change, so a burst of ratings goes up together. */
export function syncSoon(): void {
    clearTimeout(soon);
    soon = window.setTimeout(() => { void sync(); }, 5000);
}

/** Creates any of the seven playlists that are missing. Returns false if that failed. */
export async function createLists(): Promise<boolean> {
    if (!S.me) return false;
    try {
        // Another device may have made them since this page loaded: look again, or a second set gets made.
        const fresh = await getSources(S.me);
        S.sources = fresh.map(f => S.sources.find(s => s.id === f.id) ?? f);
        for (const l of LISTS) {
            if (syncList(l.key)) continue;
            const { pl } = await createPlaylist(S.me, l.name, [], 'Cullture keeps your ratings here. Edit with care.');
            S.sources.push({ id: pl.id, name: pl.name, img: null, total: 0, readable: true, editable: true });
        }
        return true;
    } catch (e) {
        toast('Couldn\'t create the playlists: ' + messageOf(e));
        return false;
    }
}

/**
 * Turns sync on, or starts it afresh. Forgetting the last sync means this one only merges: it never
 * clears anything, and uploads every rating Spotify is missing.
 */
export async function setupSync(): Promise<void> {
    const ok = await confirmBox(
        'Sync ratings with Spotify?',
        'This keeps your ratings and tags in seven private playlists, "Cullture ★1" to "★5", "Cullture: instrumental" and "Cullture: hidden", so every browser you use shares them. The first sync uploads all your ratings, which can take a few minutes.',
        'Sync'
    );
    if (!ok || !(await createLists())) return;
    fresh = true;
    toast('Syncing ratings with Spotify…');
    const { pulled, pushed, busy } = await sync();
    if (busy) toast('Another tab is syncing ratings. This one will sync in a few seconds.');
    else if (!lastError) toast(`Synced: ${plural(pulled, 'song')} updated here, ${plural(pushed, 'song')} sent to Spotify.`);
}
