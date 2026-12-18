import { KEY } from './config';
import { type Playback, initialPlayback } from './playback';
import { toast } from './toast';
import { TAGS, type TagKey } from './tags';
import type { Filter, Opts, RatingEntry, Ratings, Source, Track, SpotifyUser } from './types';
import { LS } from './util';

export interface AppState {
    me: SpotifyUser | null;
    sources: Source[];
    source: Source | null;
    tracks: Track[];
    byId: Map<string, Track>;
    view: Track[];
    sel: Set<string>;
    anchor: string | null;
    /** When set, playback order follows this list (e.g. "Play selected") instead of the visible list. */
    queue: string[] | null;
    filter: Filter;
    ratings: Ratings;
    opts: Opts;
    /** Everything about playback. Changed only through dispatch() in player.ts. */
    pb: Playback;
    sdk: Spotify.Player | null;
    deviceId: string | null;
    pollTimer: number | null;
    /** A song Cullture added to Spotify's queue that hasn't played yet (see followQueue in player.ts). */
    spotifyQueued: string | null;
}

export const S: AppState = {
    me: null, sources: [], source: null, tracks: [], byId: new Map(), view: [],
    sel: new Set(), anchor: null, queue: null,
    filter: { q: '', ratings: new Set(), sort: 'order', rev: false, tags: new Map() },
    ratings: loadRatings(),
    opts: { skipRated: true, autoAdvance: true, waitForRating: false, ...LS.get<Partial<Opts>>(KEY.opts, {}) },
    pb: initialPlayback,
    sdk: null, deviceId: null, pollTimer: null, spotifyQueued: null
};

const storageError = () => toast('Could not save to browser storage. Export your ratings as a backup.');

let edited = () => {};
/** Called whenever ratings or tags are changed here (not when a sync brings them in), so main.ts can sync. */
export function onRatingsEdited(f: () => void): void { edited = f; }

let saveTimer: number | undefined;
/** Saves after a change made here. Code bringing in other devices' changes uses flushRatings, so it doesn't trigger a sync back. */
export function saveRatings(): void {
    edited();
    clearTimeout(saveTimer);
    saveTimer = window.setTimeout(flushRatings, 250);
}
export function flushRatings(): void {
    clearTimeout(saveTimer);
    saveTimer = undefined;
    LS.set(KEY.ratings, S.ratings, storageError);
}
/** A change made here that saveRatings hasn't written yet. */
export const savePending = (): boolean => saveTimer !== undefined;
/** Saved ratings, without the play history older versions kept (`p`), which the app no longer uses. */
function loadRatings(): Ratings {
    const all = LS.get<Ratings>(KEY.ratings, {});
    for (const [id, e] of Object.entries(all)) {
        delete (e as { p?: number }).p;
        if (isEmpty(e)) delete all[id];
    }
    return all;
}

/** Another tab saved ratings: take its copy. A pending save here would only write that copy back, so it's dropped. */
export function reloadRatings(): void {
    // shortcut: a change made here in the 250 ms before the other tab saved is lost, merge per song if that bites
    clearTimeout(saveTimer);
    S.ratings = loadRatings();
}
export function saveOpts(): void { LS.set(KEY.opts, S.opts); }

export const rOf = (id: string | null | undefined): number => (id && S.ratings[id]?.r) || 0;

/** `t` is when it was rated; undo passes the original time back. */
export function setRating(ids: string[], r: number | null, t = Date.now()): void {
    for (const id of ids) {
        const e = S.ratings[id] || (S.ratings[id] = {});
        if (r) { e.r = r; e.t = t; } else delete e.r;
        if (isEmpty(e)) delete S.ratings[id];
    }
    saveRatings();
}

/** An entry with nothing left in it: no rating, no tags. A function declaration, so loadRatings can use it while S is set up. */
function isEmpty(e: RatingEntry): boolean { return !e.r && !TAGS.some(t => e[t.key]); }

export const hasTag = (id: string | null | undefined, tag: TagKey): boolean => !!(id && S.ratings[id]?.[tag]);

export function setTag(ids: string[], tag: TagKey, on: boolean): void {
    for (const id of ids) {
        const e = S.ratings[id] || (S.ratings[id] = {});
        if (on) e[tag] = true; else delete e[tag];
        if (isEmpty(e)) delete S.ratings[id];
    }
    saveRatings();
}

export function setTracks(tracks: Track[]): void {
    S.tracks = tracks;
    S.tracks.forEach((t, i) => { t.idx = i; });
    S.byId = new Map(S.tracks.map(t => [t.id, t]));
    for (const id of [...S.sel]) if (!S.byId.has(id)) S.sel.delete(id);
    if (S.queue) S.queue = S.queue.filter(id => S.byId.has(id));
}
