import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/api', async importOriginal => ({ ...(await importOriginal<typeof import('../src/api')>()), api: vi.fn() }));
import { api } from '../src/api';
import { KEY } from '../src/config';
import { S, rOf } from '../src/state';
import { LISTS, type RemoteSong, createLists, plan, setupSync, sync } from '../src/sync';
import type { Ratings } from '../src/types';
import { reset } from './helpers';

const remote = (songs: Record<string, Partial<RemoteSong>>) =>
    new Map(Object.entries(songs).map(([id, s]) => [id, { rAt: 0, stars: s.r ? [s.r] : [], ...s }]));

describe('plan', () => {
    it('changes nothing when all three agree', () => {
        const p = plan({ a: { r: 3, t: 1 } }, { a: { r: 3 } }, remote({ a: { r: 3 } }));
        expect(p).toMatchObject({ local: {}, add: {}, remove: {}, cleared: [], base: { a: { r: 3 } } });
    });
    it('on a first sync only merges: uploads what Spotify lacks, takes what it has, clears nothing', () => {
        const p = plan({ a: { r: 3, t: 1 } }, {}, remote({ b: { r: 5, rAt: 50 } }));
        expect(p.add).toEqual({ 3: ['a'] });
        expect(p.local).toEqual({ b: { r: 5, t: 50 } });
        expect(p.cleared).toEqual([]);
    });
    it('sends a rating changed here: added to the new star playlist, removed from the old', () => {
        const p = plan({ a: { r: 5, t: 9 } }, { a: { r: 2 } }, remote({ a: { r: 2 } }));
        expect(p.add).toEqual({ 5: ['a'] });
        expect(p.remove).toEqual({ 2: ['a'] });
        expect(p.local).toEqual({});
    });
    it('takes a rating changed on another device, timed when it was added', () => {
        const p = plan({ a: { r: 2, t: 1 } }, { a: { r: 2 } }, remote({ a: { r: 4, rAt: 70 } }));
        expect(p.local).toEqual({ a: { r: 4, t: 70 } });
        expect(p.add).toEqual({});
    });
    it('clears a rating another device cleared, and lists it', () => {
        const p = plan({ a: { r: 2, t: 1 } }, { a: { r: 2 } }, remote({}));
        expect(p.local).toEqual({ a: {} });
        expect(p.cleared).toEqual(['a']);
        expect(p.base).toEqual({});
    });
    it('removes a rating cleared here from its playlist', () => {
        const p = plan({}, { a: { r: 2 } }, remote({ a: { r: 2 } }));
        expect(p.remove).toEqual({ 2: ['a'] });
        expect(p.local).toEqual({});
    });
    it('keeps a rating over a clear when both changed, whichever side cleared', () => {
        expect(plan({}, { a: { r: 2 } }, remote({ a: { r: 5, rAt: 1 } })).local).toEqual({ a: { r: 5, t: 1 } });
        const p = plan({ a: { r: 4, t: 1 } }, { a: { r: 2 } }, remote({}));
        expect(p.add).toEqual({ 4: ['a'] });
        expect(p.cleared).toEqual([]);
    });
    it('takes the newer of two ratings when both changed', () => {
        expect(plan({ a: { r: 4, t: 100 } }, { a: { r: 2 } }, remote({ a: { r: 5, rAt: 50 } })).add).toEqual({ 4: ['a'] });
        expect(plan({ a: { r: 4, t: 10 } }, { a: { r: 2 } }, remote({ a: { r: 5, rAt: 50 } })).local).toEqual({ a: { r: 5, t: 50 } });
    });
    it('takes the newest star playlist for a song in several (a Siri rating), and tidies the others', () => {
        const p = plan({ a: { r: 2, t: 1 } }, { a: { r: 2 } }, remote({ a: { r: 4, rAt: 80, stars: [2, 4] } }));
        expect(p.local).toEqual({ a: { r: 4, t: 80 } });
        expect(p.remove).toEqual({ 2: ['a'] });
        expect(p.base).toEqual({ a: { r: 4 } });
    });
    it('syncs tags both ways, and lists a tag another device removed', () => {
        const local: Ratings = { a: { inst: true }, b: { hid: true }, c: { r: 1, t: 1 } };
        const p = plan(local, { b: { hid: true }, c: { r: 1 } }, remote({ c: { r: 1, hid: true } }));
        expect(p.add).toEqual({ inst: ['a'] });
        expect(p.local).toEqual({ b: {}, c: { r: 1, t: 1, hid: true } });
        expect(p.cleared).toEqual(['b']);
    });
    it('with keepLocal, keeps what another device cleared and puts it back', () => {
        const p = plan({ a: { r: 2, t: 1 }, b: { hid: true } }, { a: { r: 2 }, b: { hid: true } }, remote({}), true);
        expect(p.local).toEqual({});
        expect(p.add).toEqual({ 2: ['a'], hid: ['b'] });
        expect(p.cleared).toEqual([]);
    });
});

/** A fake Spotify holding the seven sync playlists. Each edit bumps the playlist's version. */
function spotify(start: Record<string, [string, string][]> = {}) {
    const lists = new Map(LISTS.map((l, i) => [`p${i}`, { name: l.name, items: start[l.key] ?? [], v: 1 }]));
    S.sources = [...lists].map(([id, l]) => ({ id, name: l.name, total: l.items.length, readable: true, editable: true }));
    const writes: string[] = [];
    vi.mocked(api).mockImplementation(async (path, o) => {
        if (path.startsWith('/me/playlists')) return { items: [...lists].map(([id, l]) => ({ id, name: l.name, snapshot_id: `v${l.v}`, owner: { id: 'me' } })), next: null } as never;
        const m = path.match(/^\/playlists\/([^/?]+)(\/items)?/)!;
        const l = lists.get(m[1])!;
        const method = o?.method ?? 'GET';
        if (!m[2]) return { snapshot_id: `v${l.v}` } as never;
        if (method === 'GET') {
            return { items: l.items.map(([id, at]) => ({ added_at: at, item: { id, uri: `spotify:track:${id}`, name: id, duration_ms: 1 } })), next: null, total: l.items.length } as never;
        }
        writes.push(`${method} ${l.name}`);
        if (method === 'POST') for (const u of (o!.body as { uris: string[] }).uris) l.items.push([u.split(':')[2], new Date().toISOString()]);
        else { const gone = new Set((o!.body as { items: { uri: string }[] }).items.map(i => i.uri.split(':')[2])); l.items = l.items.filter(([id]) => !gone.has(id)); }
        l.v++;
        return { snapshot_id: `v${l.v}` } as never;
    });
    const itemReads = () => vi.mocked(api).mock.calls.filter(([p, o]) => p.includes('/items') && !o?.method).length;
    return { lists, writes, itemReads };
}

describe('sync', () => {
    // jsdom has no modal dialogs.
    HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) { this.open = true; };
    HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) { this.open = false; };
    beforeEach(() => { reset(); vi.mocked(api).mockReset(); });

    it('brings ratings in, sends its own up, then skips playlists that have not changed', async () => {
        S.ratings = { a: { r: 3, t: 1 } };
        const fake = spotify({ 5: [['b', '2026-01-01T00:00:00Z']] });
        expect(await sync()).toEqual({ pulled: 1, pushed: 1 });
        expect(rOf('b')).toBe(5);
        expect(fake.lists.get('p2')!.items.map(([id]) => id)).toEqual(['a']);
        expect(JSON.parse(localStorage.getItem(KEY.ratings)!).b.r).toBe(5);

        vi.mocked(api).mockClear();
        expect(await sync()).toEqual({ pulled: 0, pushed: 0 });
        expect(fake.itemReads()).toBe(0);
        expect(api).toHaveBeenCalledTimes(1); // one look at your playlists' versions, not one per playlist
        expect(fake.writes).toEqual(['POST Cullture ★3']);
    });
    it('takes a Siri rating added to another star playlist after a sync, and removes the old one', async () => {
        S.ratings = { a: { r: 5, t: 1 } };
        const fake = spotify();
        await sync();
        const one = fake.lists.get('p0')!;
        one.items.push(['a', new Date(Date.now() + 1000).toISOString()]); one.v++;
        expect(await sync()).toEqual({ pulled: 1, pushed: 0 });
        expect(rOf('a')).toBe(1);
        expect(fake.lists.get('p4')!.items).toEqual([]);
    });
    it('does nothing without all seven playlists', async () => {
        S.ratings = { a: { r: 3, t: 1 } };
        spotify();
        S.sources.pop();
        expect(await sync()).toEqual({ pulled: 0, pushed: 0 });
        expect(api).not.toHaveBeenCalled();
    });
    it('asks before clearing many songs, and puts them back if told to keep them', async () => {
        const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
        S.ratings = Object.fromEntries(ids.map(id => [id, { r: 2, t: 1 }]));
        const fake = spotify();
        await sync();
        fake.lists.get('p1')!.items = []; fake.lists.get('p1')!.v++; // another device cleared them all
        const done = sync();
        await vi.waitFor(() => expect(document.querySelector<HTMLDialogElement>('#confirmDlg')!.open).toBe(true));
        expect(document.querySelector('#cfTitle')!.textContent).toMatch(/Clear 6 songs/);
        document.querySelector<HTMLButtonElement>('#cfNo')!.click();
        await done;
        expect(rOf('f')).toBe(2);
        expect(fake.lists.get('p1')!.items).toHaveLength(6);
    });
    it('takes a Siri rating made while the clear question was open', async () => {
        const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
        S.ratings = Object.fromEntries(ids.map(id => [id, { r: 2, t: 1 }]));
        const fake = spotify();
        await sync();
        fake.lists.get('p1')!.items = []; fake.lists.get('p1')!.v++;
        const done = sync();
        await vi.waitFor(() => expect(document.querySelector<HTMLDialogElement>('#confirmDlg')!.open).toBe(true));
        const four = fake.lists.get('p3')!;
        four.items.push(['z', new Date().toISOString()]); four.v++;
        document.querySelector<HTMLButtonElement>('#cfNo')!.click();
        await done;
        expect(rOf('z')).toBe(4);
    });
    it('does not make a second set of playlists that another device made after this page loaded', async () => {
        S.me = { id: 'me' };
        const fake = spotify();
        S.sources = [];
        expect(await createLists()).toBe(true);
        expect(fake.writes).toEqual([]);
        expect(vi.mocked(api).mock.calls.some(([p, o]) => p.includes('/users/') || o?.method === 'POST')).toBe(false);
        expect(S.sources.filter(s => s.name.startsWith('Cullture'))).toHaveLength(7);
    });
    it('queues one sync behind a running one, shared by every caller meanwhile, which sends changes made during the first', async () => {
        S.ratings = { a: { r: 3, t: 1 } };
        const fake = spotify();
        const real = vi.mocked(api).getMockImplementation()!;
        let open!: () => void;
        const gate = new Promise<void>(r => { open = r; });
        vi.mocked(api).mockImplementation(async (p, o) => { if (o?.method === 'POST') await gate; return real(p, o); });
        const first = sync();
        await vi.waitFor(() => expect(vi.mocked(api).mock.calls.some(([, o]) => o?.method === 'POST')).toBe(true));
        S.ratings.b = { r: 4, t: 2 }; // rated while the first sync is uploading
        const second = sync(), third = sync();
        expect(third).toBe(second);
        open();
        expect(await first).toEqual({ pulled: 0, pushed: 1 });
        expect(await second).toEqual({ pulled: 0, pushed: 1 });
        expect(vi.mocked(api).mock.calls.filter(([p]) => p.startsWith('/me/playlists'))).toHaveLength(2);
        expect(fake.lists.get('p3')!.items.map(([id]) => id)).toEqual(['b']);
    });
    it('"Sync ratings with Spotify" asked during a sync forgets that sync too, and reads every playlist afresh', async () => {
        S.me = { id: 'me' };
        S.ratings = { a: { r: 3, t: 1 } };
        const fake = spotify();
        const real = vi.mocked(api).getMockImplementation()!;
        let open!: () => void;
        const gate = new Promise<void>(r => { open = r; });
        vi.mocked(api).mockImplementation(async (p, o) => { if (o?.method === 'POST') await gate; return real(p, o); });
        const running = sync();
        await vi.waitFor(() => expect(vi.mocked(api).mock.calls.some(([, o]) => o?.method === 'POST')).toBe(true));
        const setup = setupSync();
        await vi.waitFor(() => expect(document.querySelector<HTMLDialogElement>('#confirmDlg')!.open).toBe(true));
        document.querySelector<HTMLButtonElement>('#cfYes')!.click();
        await vi.waitFor(() => expect(document.querySelector('#toast')?.textContent).toMatch(/Syncing ratings/));
        open();
        await running;
        await setup;
        // 7 for the first sync; 7 again for the fresh one, which would read none had the first's base been kept.
        expect(fake.itemReads()).toBe(14);
    });
    it('keeps the ratings it brought in when sending fails, and tries again next time', async () => {
        S.ratings = { a: { r: 3, t: 1 } };
        const fake = spotify({ 5: [['b', '2026-01-01T00:00:00Z']] });
        const real = vi.mocked(api).getMockImplementation()!;
        vi.mocked(api).mockImplementation(async (p, o) => { if (o?.method === 'POST') throw new Error('Server error'); return real(p, o); });
        expect(await sync()).toEqual({ pulled: 0, pushed: 0 });
        expect(rOf('b')).toBe(5);
        expect(document.querySelector('#toast')?.textContent).toMatch(/Couldn.t sync.*Server error/);
        vi.mocked(api).mockImplementation(real);
        await sync();
        expect(fake.lists.get('p2')!.items.map(([id]) => id)).toEqual(['a']);
    });
});
