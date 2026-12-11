import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/api', async importOriginal => ({ ...(await importOriginal<typeof import('../src/api')>()), api: vi.fn() }));
import { api } from '../src/api';
import { KEY } from '../src/config';
import { importInbox } from '../src/siri';
import { S, rOf, setRating } from '../src/state';
import { reset } from './helpers';

const inbox = (r: number, total: number) => ({ id: `in${r}`, name: `Cullture ★${r}`, total, readable: true, editable: true });
const item = (id: string, added: string) => ({ added_at: added, item: { id, uri: `spotify:track:${id}`, name: id, duration_ms: 1 } });

/** Answers like Spotify: each inbox holds the given songs; removals are recorded. */
function spotify(contents: Record<string, ReturnType<typeof item>[]>) {
    const removed: Record<string, string[]> = {};
    vi.mocked(api).mockImplementation(async (path, o) => {
        const m = path.match(/^\/playlists\/([^/]+)(\/items)?/);
        if (!m) throw new Error('unexpected ' + path);
        if (!m[2]) return { snapshot_id: 's' } as never;
        if (o?.method === 'DELETE') {
            const body = o.body as { items: { uri: string }[] };
            (removed[m[1]] ??= []).push(...body.items.map(i => i.uri));
            return { snapshot_id: 's2' } as never;
        }
        const items = contents[m[1]] ?? [];
        return { items, next: null, total: items.length } as never;
    });
    return removed;
}

beforeEach(() => { reset(); vi.mocked(api).mockReset(); });

describe('importInbox', () => {
    it('saves each song at its inbox rating, then empties the inbox', async () => {
        S.sources = [inbox(4, 2), inbox(2, 0)];
        const removed = spotify({ in4: [item('a', '2026-01-01T00:00:00Z'), item('b', '2026-01-02T00:00:00Z')] });
        expect(await importInbox()).toBe(2);
        expect([rOf('a'), rOf('b')]).toEqual([4, 4]);
        expect(S.ratings.a.t).toBe(Date.parse('2026-01-01T00:00:00Z'));
        expect(removed.in4).toEqual(['spotify:track:a', 'spotify:track:b']);
        // Empty inboxes aren't read.
        expect(vi.mocked(api).mock.calls.some(([p]) => p.includes('in2'))).toBe(false);
        // Saved to storage before the removal, not just queued.
        expect(JSON.parse(localStorage.getItem(KEY.ratings)!).a.r).toBe(4);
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
