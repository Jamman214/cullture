/**
 * A stand-in for the Spotify Web API, used by `npm run dev:mock`.
 * api.ts sends every request here instead of to Spotify. It keeps changes in memory,
 * so reloading the page restores the original test library (ratings are kept).
 *
 * Add `?chaos` to the page address to make about 1 in 8 requests fail with
 * a 429 or 503, to test error handling: a 429 pauses every request for a second (its Retry-After).
 */
import { API, MOCK_DEVICE } from '../config';
import type { SpotifyTrack } from '../types';
import { buildLibrary, type MockPlaylist } from './data';

const lib = buildLibrary();
const byUri = new Map(lib.tracks.map(t => [t.uri, t]));
const chaos = new URLSearchParams(location.search).has('chaos');
let created = 0;

/**
 * Relinking, like Spotify does when a song isn't available in your country: playing song 6 of
 * "Late night" actually plays song 21, a copy of it on another album that's also in the playlist.
 */
const relinks = new Map<string, SpotifyTrack>();
{
    const late = lib.playlists.find(p => p.id === 'mockpllatenight')!;
    const asked = late.items[5].item!, copy = late.items[20].item!;
    Object.assign(copy, { name: asked.name, artists: asked.artists, duration_ms: asked.duration_ms });
    copy.album = { ...copy.album!, name: (copy.album?.name ?? '') + ' (Deluxe)' };
    relinks.set(asked.uri, copy);
}

/** Artists by ID; every fifth has no photo, so tiles fall back to an album cover. */
const artistsById = new Map(lib.tracks.flatMap(t => t.artists ?? []).map(a => [a.id!, a.name]));
function artistObj(id: string) {
    const name = artistsById.get(id);
    if (name == null) return null;
    const n = parseInt(id.slice(-4), 36);
    if (n % 5 === 4) return { id, name, images: [] };
    // A portrait silhouette on a two-tone gradient: plainly not one of the flat album covers.
    const hue = (n * 47) % 360;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x2="1" y2="1"><stop offset="0" stop-color="hsl(${hue},80%,70%)"/><stop offset="1" stop-color="hsl(${(hue + 60) % 360},70%,35%)"/></linearGradient></defs><rect width="64" height="64" fill="url(#g)"/><circle cx="32" cy="25" r="11" fill="#1a1a1a" opacity=".8"/><path d="M10 64c2-16 12-22 22-22s20 6 22 22z" fill="#1a1a1a" opacity=".8"/></svg>`;
    const url = 'data:image/svg+xml,' + encodeURIComponent(svg);
    return { id, name, images: [{ url, width: 640, height: 640 }, { url, width: 300, height: 300 }, { url, width: 64, height: 64 }] };
}

/** Playlist version IDs, bumped on every edit like Spotify's snapshot_id. */
const revs = new Map<string, number>();
const snapshotOf = (p: MockPlaylist) => `${p.id}-${revs.get(p.id) ?? 0}`;
const bump = (p: MockPlaylist) => { revs.set(p.id, (revs.get(p.id) ?? 0) + 1); return snapshotOf(p); };

/** Simulated playback: a queue of URIs, the current index, and position at time `at`. */
let repeatTrack = false;
/** Songs added with the queue endpoint and not reached yet; kept when another song is started, like Spotify's. */
let upNext: string[] = [];
let player: { uris: string[]; index: number; playing: boolean; pos: number; at: number } | null = null;

const json = (status: number, body?: unknown, headers: Record<string, string> = {}) =>
    new Response(body === undefined || status === 204 ? null : JSON.stringify(body), {
        status, headers: { 'Content-Type': 'application/json', ...headers }
    });
const fail = (status: number, message: string, headers?: Record<string, string>) =>
    json(status, { error: { status, message } }, headers);

function page<T>(all: T[], url: URL, path: string) {
    const offset = Number(url.searchParams.get('offset') || 0);
    const limit = Math.min(Number(url.searchParams.get('limit') || 20), 50);
    const next = offset + limit;
    return {
        items: all.slice(offset, next), total: all.length, limit, offset,
        next: next < all.length ? `${API}${path}?offset=${next}&limit=${limit}` : null
    };
}

const playlistObj = (p: MockPlaylist) => ({
    id: p.id, name: p.name, collaborative: p.collaborative,
    images: [{ url: p.image }],
    owner: { id: p.ownerId, display_name: p.ownerName },
    items: { total: p.items.length },
    snapshot_id: snapshotOf(p), external_urls: {}
});

/** Moves simulated playback forward to now, advancing through the queue as songs finish. */
function tick(): void {
    if (!player) return;
    const now = Date.now();
    if (player.playing) {
        let pos = player.pos + (now - player.at);
        for (; ;) {
            const d = byUri.get(player.uris[player.index])?.duration_ms ?? 0;
            if (pos < d) break;
            if (repeatTrack && d) { pos -= d; continue; }
            if (player.index >= player.uris.length - 1) { pos = 0; player.playing = false; break; }
            pos -= d;
            player.index++;
            if (upNext[0] === player.uris[player.index]) upNext.shift();
        }
        player.pos = pos;
    }
    player.at = now;
}

interface Body { uris?: string[]; context_uri?: string; offset?: { uri: string }; items?: { uri: string }[]; name?: string; position_ms?: number }

export async function mockFetch(method: string, rawUrl: string, payload?: string): Promise<Response> {
    await new Promise(r => setTimeout(r, 60 + Math.random() * 140));
    if (chaos) {
        const x = Math.random();
        if (x < 0.08) return fail(429, 'Rate limited (simulated)', { 'Retry-After': '1' });
        if (x < 0.12) return fail(503, 'Server error (simulated)');
    }

    const url = new URL(rawUrl);
    const path = url.pathname.replace(/^\/v1/, '');
    const data: Body = payload ? JSON.parse(payload) : {};
    const route = `${method} ${path}`;
    const now = () => new Date().toISOString();

    if (route === 'GET /me') return json(200, lib.me);
    if (route === 'GET /me/playlists') return json(200, page(lib.playlists.map(playlistObj), url, '/me/playlists'));
    if (route === 'GET /me/tracks') return json(200, page(lib.liked, url, '/me/tracks'));

    if (route === 'DELETE /me/library') {
        const uris = new Set([...(url.searchParams.get('uris') || '').split(','), ...(data.uris || [])].filter(Boolean));
        lib.liked = lib.liked.filter(l => !uris.has(l.track.uri));
        return json(200);
    }

    if (route === 'POST /me/playlists') {
        const p: MockPlaylist = {
            id: `mockplnew${++created}`, name: data.name || 'New playlist', ownerId: lib.me.id,
            ownerName: lib.me.display_name, collaborative: false, image: lib.playlists[0].image, items: []
        };
        lib.playlists.unshift(p);
        return json(201, playlistObj(p));
    }

    if (route === 'GET /artists') return json(200, { artists: (url.searchParams.get('ids') ?? '').split(',').slice(0, 50).map(artistObj) });
    const artist = route.match(/^GET \/artists\/([^/]+)$/);
    if (artist) { const a = artistObj(decodeURIComponent(artist[1])); return a ? json(200, a) : fail(404, 'Not found'); }

    const one = route.match(/^GET \/playlists\/([^/]+)$/);
    if (one) {
        const p = lib.playlists.find(x => x.id === one[1]);
        return p ? json(200, playlistObj(p)) : fail(404, 'Playlist not found');
    }

    const items = path.match(/^\/playlists\/([^/]+)\/items$/);
    if (items) {
        const p = lib.playlists.find(x => x.id === items[1]);
        if (!p) return fail(404, 'Playlist not found');
        if (p.ownerId !== lib.me.id && !p.collaborative) return fail(403, 'Forbidden');
        if (method === 'GET') return json(200, page(p.items, url, path));
        if (method === 'DELETE') {
            const uris = new Set((data.items || []).map(i => i.uri));
            p.items = p.items.filter(e => !e.item || !uris.has(e.item.uri));
            return json(200, { snapshot_id: bump(p) });
        }
        if (method === 'POST') {
            for (const u of data.uris || []) {
                const t = byUri.get(u);
                if (t) p.items.push({ added_at: now(), item: t });
            }
            return json(201, { snapshot_id: bump(p) });
        }
    }

    if (route === 'GET /me/player/devices') {
        return json(200, {
            devices: [
                { id: MOCK_DEVICE, name: 'Test speaker (simulated)', type: 'Speaker', is_active: !!player },
            ]
        });
    }

    if (path.startsWith('/me/player')) {
        const device = url.searchParams.get('device_id');
        if (device && device !== MOCK_DEVICE) return fail(404, 'Device not found');
        tick();
        switch (route) {
            case 'PUT /me/player/play':
                if (data.context_uri) {
                    const p = lib.playlists.find(x => `spotify:playlist:${x.id}` === data.context_uri);
                    const liked = data.context_uri === `spotify:user:${lib.me.id}:collection`;
                    if (!p && !liked) return fail(404, 'Context not found');
                    const uris = p ? p.items.flatMap(e => (e.item ? [e.item.uri] : [])) : lib.liked.map(l => l.track.uri);
                    player = { uris, index: Math.max(0, uris.indexOf(data.offset?.uri ?? '')), playing: true, pos: data.position_ms ?? 0, at: Date.now() };
                } else if (data.uris?.length) player = { uris: data.uris, index: 0, playing: true, pos: data.position_ms ?? 0, at: Date.now() };
                if (player && (data.context_uri || data.uris?.length)) player.uris.splice(player.index + 1, 0, ...upNext);
                else if (player) player.playing = true;
                else return fail(404, 'No active device');
                return json(204);
            case 'POST /me/player/queue': {
                if (!player) return fail(404, 'No active device');
                const u = url.searchParams.get('uri') ?? '';
                player.uris.splice(player.index + upNext.length + 1, 0, u);
                upNext.push(u);
                return json(204);
            }
            case 'GET /me/player/queue':
                return json(200, { queue: player ? player.uris.slice(player.index + 1, player.index + 21).map(u => byUri.get(u)) : [] });
            case 'POST /me/player/next':
                if (!player || player.index >= player.uris.length - 1) return fail(404, 'Nothing next');
                Object.assign(player, { index: player.index + 1, pos: 0, playing: true });
                if (upNext[0] === player.uris[player.index]) upNext.shift();
                return json(204);
            case 'PUT /me/player/repeat':
                repeatTrack = url.searchParams.get('state') === 'track';
                return json(204);
            case 'PUT /me/player/pause':
                if (player) player.playing = false;
                return json(204);
            case 'PUT /me/player/seek':
                if (player) player.pos = Number(url.searchParams.get('position_ms') || 0);
                return json(204);
            case 'GET /me/player': {
                if (!player) return json(204);
                const asked = byUri.get(player.uris[player.index]);
                const copy = asked && relinks.get(asked.uri);
                const item = copy ? { ...copy, linked_from: { id: asked!.id!, uri: asked!.uri } } : asked;
                return json(200, { is_playing: player.playing, progress_ms: Math.round(player.pos), device: { id: MOCK_DEVICE }, item });
            }
        }
    }

    return fail(404, `The test server has no handler for ${route}`);
}
