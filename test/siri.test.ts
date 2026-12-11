import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/api', async importOriginal => ({ ...(await importOriginal<typeof import('../src/api')>()), api: vi.fn() }));
import { api } from '../src/api';
import { KEY } from '../src/config';
import { importInbox } from '../src/siri';
import { S, rOf, setRating } from '../src/state';
import { reset } from './helpers';

const inbox = (r: number, total: number, snapshot = 'v1') => ({ id: `in${r}`, name: `Cullture ★${r}`, total, readable: true, editable: true, snapshot });
const item = (id: string, added: string) => ({ added_at: added, item: { id, uri: `spotify:track:${id}`, name: id, duration_ms: 1 } });

/** Answers like Spotify: each playlist holds the given songs, at version 'v1'. Anything but reading fails. */
function spotify(contents: Record<string, ReturnType<typeof item>[]>) {
    vi.mocked(api).mockImplementation(async (path, o) => {
        const m = path.match(/^\/playlists\/([^/]+)(\/items)?/);
        if (!m || (o?.method ?? 'GET') !== 'GET') throw new Error('unexpected ' + path);
        if (!m[2]) return { snapshot_id: 'v1' } as never;
        const items = contents[m[1]] ?? [];
        return { items, next: null, total: items.length } as never;
    });
}
const reads = (id: string) => vi.mocked(api).mock.calls.filter(([p]) => p.includes(id)).length;

beforeEach(() => { reset(); vi.mocked(api).mockReset(); });

describe('importInbox', () => {
    it("saves each song at its playlist's rating, without changing the playlist", async () => {
        S.sources = [inbox(4, 2), inbox(2, 0)];
        spotify({ in4: [item('a', '2026-01-01T00:00:00Z'), item('b', '2026-01-02T00:00:00Z')] });
        expect(await importInbox()).toBe(2);
        expect([rOf('a'), rOf('b')]).toEqual([4, 4]);
        expect(S.ratings.a.t).toBe(Date.parse('2026-01-01T00:00:00Z'));
        // Empty playlists aren't read.
        expect(reads('in2')).toBe(0);
        // Saved to storage at once, not just queued.
        expect(JSON.parse(localStorage.getItem(KEY.ratings)!).a.r).toBe(4);
    });
    it('skips a playlist that has not changed since it was last read, and reads it again once it has', async () => {
        S.sources = [inbox(4, 1)];
        spotify({ in4: [item('a', '2026-01-01T00:00:00Z')] });
        await importInbox();
        const first = reads('in4');
        expect(await importInbox()).toBe(0);
        expect(reads('in4')).toBe(first);
        S.sources = [inbox(4, 1, 'v2')];
        await importInbox();
        expect(reads('in4')).toBeGreaterThan(first);
    });
    it('reads a playlist again if the last read failed part-way', async () => {
        S.sources = [inbox(4, 1)];
        vi.mocked(api).mockRejectedValue(new Error('Server error'));
        await expect(importInbox()).rejects.toThrow();
        spotify({ in4: [item('a', '2026-01-01T00:00:00Z')] });
        expect(await importInbox()).toBe(1);
    });
    it('changes nothing when reading the same songs again', async () => {
        S.sources = [inbox(3, 1)];
        spotify({ in3: [item('a', '2026-01-01T00:00:00Z')] });
        await importInbox();
        localStorage.removeItem(KEY.siriSeen);
        expect(await importInbox()).toBe(0);
        expect(rOf('a')).toBe(3);
    });
    it('keeps a rating made in the app after Siri rated the song', async () => {
        setRating(['a'], 1, Date.parse('2026-03-01T00:00:00Z'));
        S.sources = [inbox(5, 1)];
        spotify({ in5: [item('a', '2026-02-01T00:00:00Z')] });
        expect(await importInbox()).toBe(0);
        expect(rOf('a')).toBe(1);
    });
    it('takes the newer of two inboxes holding the same song', async () => {
        S.sources = [inbox(2, 1), inbox(5, 1)];
        spotify({ in2: [item('a', '2026-02-02T00:00:00Z')], in5: [item('a', '2026-02-01T00:00:00Z')] });
        await importInbox();
        expect(rOf('a')).toBe(2);
    });
    it("ignores playlists with the right name that aren't yours", async () => {
        S.sources = [{ ...inbox(3, 1), editable: false }];
        spotify({});
        expect(await importInbox()).toBe(0);
        expect(api).not.toHaveBeenCalled();
    });
});
