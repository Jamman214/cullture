import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/api', async importOriginal => ({ ...(await importOriginal<typeof import('../src/api')>()), api: vi.fn(async () => null) }));
import { SpotifyError, api } from '../src/api';
import { computeView } from '../src/list';
import { dispatch, followSpotify, loopIfWaiting, playSong, rateCurrent, setList, toggleTagCurrent } from '../src/player';
import { S, hasTag, rOf, setRating } from '../src/state';
import { reset, track } from './helpers';

/** The songs Cullture asked Spotify to play, in order, from the most recent play request. */
async function sentToSpotify(): Promise<string[]> {
    await vi.waitFor(() => expect(vi.mocked(api)).toHaveBeenCalledWith('/me/player/play', expect.anything()));
    const call = vi.mocked(api).mock.calls.filter(c => c[0] === '/me/player/play').at(-1)!;
    return ((call[1] as { body: { uris: string[] } }).body.uris).map(u => u.split(':')[2]);
}

beforeEach(() => {
    vi.mocked(api).mockClear();
    reset(['a', 'b', 'c', 'd', 'e'].map(id => track(id)));
    computeView();
});
afterEach(() => { vi.useRealTimers(); });

describe('what gets sent to the browser player', () => {
    beforeEach(() => { S.sdk = { activateElement: async () => {} } as unknown as Spotify.Player; });
    it('the chosen song and the rest of the list after it', async () => {
        await playSong('b');
        expect(await sentToSpotify()).toEqual(['b', 'c', 'd', 'e']);
    });
    it('skips songs already rated, when that preference is on', async () => {
        setRating(['c'], 3);
        await playSong('a');
        expect(await sentToSpotify()).toEqual(['a', 'b', 'd', 'e']);
    });
    it("keeps rated songs when that preference is off", async () => {
        setRating(['c'], 3);
        S.opts.skipRated = false;
        await playSong('a');
        expect(await sentToSpotify()).toEqual(['a', 'b', 'c', 'd', 'e']);
    });
    it('follows the filtered and sorted list', async () => {
        S.filter.sort = 'title'; S.tracks[4].name = 'A first'; computeView();
        await playSong('e');
        expect(await sentToSpotify()).toEqual(['e', 'a', 'b', 'c', 'd']);
    });
    it('follows the "Play selected" order when set', async () => {
        S.queue = ['d', 'a', 'c'];
        await playSong('d');
        expect(await sentToSpotify()).toEqual(['d', 'a', 'c']);
    });
    it('sends one song at a time when waiting for ratings', async () => {
        S.opts.waitForRating = true;
        await playSong('b');
        expect(await sentToSpotify()).toEqual(['b']);
    });
    it('explains, and plays nowhere else, when the browser player has lost its connection', async () => {
        S.deviceId = null;
        await playSong('a');
        await vi.waitFor(() => expect(document.querySelector('#toast')?.textContent).toMatch(/browser player lost its connection/));
        expect(vi.mocked(api)).not.toHaveBeenCalledWith('/me/player/devices');
        expect(vi.mocked(api)).not.toHaveBeenCalledWith('/me/player/play', expect.anything());
        expect(S.pb.mode).toBe('idle');
    });
});

describe('playing through the Spotify app (no browser player, as on phones)', () => {
    const lastBody = () => vi.mocked(api).mock.calls.filter(c => c[0] === '/me/player/play').at(-1)?.[1]?.body;
    it('plays from the playlist at the chosen song', async () => {
        S.deviceId = 'ph';
        await playSong('b');
        await vi.waitFor(() => expect(lastBody()).toBeTruthy());
        expect(lastBody()).toEqual({ context_uri: 'spotify:playlist:pl', offset: { uri: 'spotify:track:b' }, position_ms: 0 });
    });
    describe("queuing the next song in Spotify's queue", () => {
        /** What was added to Spotify's queue. */
        const queuedUris = () => vi.mocked(api).mock.calls.filter(c => c[0] === '/me/player/queue' && c[1]?.method === 'POST').map(c => c[1]?.query?.uri);
        const started = (id: string) => dispatch({ type: 'spotify', id, paused: false, pos: 0, dur: 200_000 });
        it('queues the next song once Spotify has started this one, and only once', async () => {
            S.deviceId = 'ph';
            await playSong('b');
            expect(queuedUris()).toEqual([]); // not before Spotify confirms
            started('b');
            started('b');
            await vi.waitFor(() => expect(queuedUris()).toEqual(['spotify:track:c']));
        });
        /** Spotify's queue, as it answers when asked what's coming up. */
        const spotifyQueue = (...ids: string[]) => vi.mocked(api).mockImplementation(async (path, o) =>
            path === '/me/player/queue' && !o?.method ? { queue: ids.map(id => ({ id, uri: `spotify:track:${id}` })) } : null);
        it("adds nothing when Spotify is already going to play the right song next", async () => {
            S.deviceId = 'ph';
            spotifyQueue('c', 'd');
            await playSong('b');
            started('b');
            await vi.waitFor(() => expect(S.spotifyQueued).toBe('c'));
            expect(queuedUris()).toEqual([]);
        });
        it("adds the next song when Spotify would play something else, even if Cullture thought it had queued one", async () => {
            S.deviceId = 'ph';
            spotifyQueue('e');
            await playSong('b');
            S.spotifyQueued = 'd'; // out of date: it played while the app was in the background
            started('b');
            await vi.waitFor(() => expect(queuedUris()).toContain('spotify:track:c'));
        });
        it('on two quick presses, plays the second song, never the first after it', async () => {
            S.deviceId = 'ph';
            let answer!: () => void;
            const slow = new Promise<void>(r => { answer = r; });
            // Spotify's queue has b next, and is slow to say so.
            vi.mocked(api).mockImplementation(async (path, o) => {
                if (path !== '/me/player/queue' || o?.method) return null;
                await slow;
                return { queue: [{ id: 'b', uri: 'spotify:track:b' }] };
            });
            await playSong('b');
            await playSong('c');
            answer();
            await vi.waitFor(() => expect(lastBody()).toMatchObject({ offset: { uri: 'spotify:track:c' } }));
            await new Promise(r => setTimeout(r, 20));
            expect(vi.mocked(api).mock.calls.filter(c => c[0] === '/me/player/next' || c[0] === '/me/player/play')).toHaveLength(1);
        });
        it("starts a song directly, not by skipping, when Spotify's queue shows it isn't next", async () => {
            S.deviceId = 'ph';
            S.spotifyQueued = 'b';
            spotifyQueue('e');
            await playSong('b');
            await vi.waitFor(() => expect(lastBody()).toMatchObject({ offset: { uri: 'spotify:track:b' } }));
            expect(vi.mocked(api)).not.toHaveBeenCalledWith('/me/player/next', expect.anything());
        });
        it('queues nothing while waiting for ratings (Spotify repeats the song instead)', async () => {
            S.deviceId = 'ph';
            S.opts.waitForRating = true;
            await playSong('b');
            started('b');
            expect(queuedUris()).toEqual([]);
        });
        it('skips to the queued song for Next, instead of starting it again and leaving it queued', async () => {
            S.deviceId = 'ph';
            await playSong('b');
            started('b');
            await vi.waitFor(() => expect(S.spotifyQueued).toBe('c'));
            dispatch({ type: 'next' });
            await vi.waitFor(() => expect(vi.mocked(api)).toHaveBeenCalledWith('/me/player/next', expect.anything()));
            expect(vi.mocked(api).mock.calls.filter(c => c[0] === '/me/player/play')).toHaveLength(1);
        });
        it('still knows the song is queued after a skip to it fails, so trying again skips to it', async () => {
            S.deviceId = 'ph';
            await playSong('b');
            started('b');
            await vi.waitFor(() => expect(S.spotifyQueued).toBe('c'));
            vi.mocked(api).mockImplementation(async path => { if (path === '/me/player/next') throw new SpotifyError('Restricted', 403); return null; });
            dispatch({ type: 'next' });
            await vi.waitFor(() => expect(S.pb.mode).toBe('idle'));
            vi.mocked(api).mockImplementation(async () => null);
            expect(S.spotifyQueued).toBe('c');
        });
        it('when a song ends and Spotify picks another (a leftover after a jump), goes to the one that should follow', async () => {
            S.deviceId = 'ph';
            S.spotifyQueued = 'c'; // queued before jumping to a
            dispatch({ type: 'spotify', id: 'a', paused: false, pos: 199_000, dur: 200_000 }); // a is about to end
            vi.mocked(api).mockClear();
            started('c'); // Spotify plays the leftover when a ends
            await vi.waitFor(() => expect(lastBody()).toMatchObject({ offset: { uri: 'spotify:track:b' } }));
        });
        it('goes along with a song picked in Spotify mid-song, and queues what follows it', async () => {
            S.deviceId = 'ph';
            S.spotifyQueued = 'c';
            dispatch({ type: 'spotify', id: 'a', paused: false, pos: 50_000, dur: 200_000 });
            vi.mocked(api).mockClear();
            started('d');
            expect(S.pb.cur).toBe('d');
            expect(lastBody()).toBeUndefined();
            await vi.waitFor(() => expect(queuedUris()).toContain('spotify:track:e'));
        });
    });
    it('on opening, sets Spotify to repeat only when waiting for ratings, on the active device if none is chosen yet', () => {
        S.deviceId = null;
        S.opts.waitForRating = false;
        loopIfWaiting();
        expect(vi.mocked(api)).not.toHaveBeenCalledWith('/me/player/repeat', expect.anything());
        S.opts.waitForRating = true;
        loopIfWaiting();
        expect(vi.mocked(api)).toHaveBeenCalledWith('/me/player/repeat', { method: 'PUT', query: { state: 'track' } });
    });
    describe('on opening while Spotify is already playing', () => {
        const nowPlaying = (device: object) => vi.mocked(api).mockImplementation(async path => path === '/me/player'
            ? { is_playing: true, progress_ms: 5000, device, item: { id: 'c', uri: 'spotify:track:c', duration_ms: 200_000 } }
            : null);
        afterEach(() => { clearInterval(S.pollTimer!); S.pollTimer = null; });
        it('shows the song and follows that device', async () => {
            S.deviceId = null;
            nowPlaying({ id: 'ph', name: 'iPhone', type: 'Smartphone', is_active: true });
            followSpotify();
            await vi.waitFor(() => expect(S.pb).toMatchObject({ mode: 'playing', cur: 'c' }));
            expect(S.deviceId).toBe('ph');
        });
        it('recognises another copy of a song in the list (same title and artists, any capitalisation)', async () => {
            S.deviceId = null;
            vi.mocked(api).mockImplementation(async path => path === '/me/player'
                ? { is_playing: true, progress_ms: 5000, device: { id: 'ph', name: 'iPhone', type: 'Smartphone', is_active: true },
                    item: { id: 'single', uri: 'spotify:track:single', name: 'song C', artists: [{ name: 'artist C' }], duration_ms: 200_000 } }
                : null);
            followSpotify();
            await vi.waitFor(() => expect(S.pb).toMatchObject({ mode: 'playing', cur: 'c' }));
        });
        it("shows a song that isn't in the list, without stars", async () => {
            S.deviceId = 'ph';
            vi.mocked(api).mockImplementation(async path => path === '/me/player'
                ? { is_playing: true, progress_ms: 5000, device: { id: 'ph', name: 'iPhone', type: 'Smartphone', is_active: true },
                    item: { id: 'zz', uri: 'spotify:track:zz', name: 'Elsewhere', artists: [{ name: 'Someone' }], duration_ms: 200_000 } }
                : null);
            followSpotify();
            await vi.waitFor(() => expect(document.querySelector('#dTitle')?.textContent).toBe('Elsewhere'));
            expect(S.pb).toMatchObject({ mode: 'playing', cur: null });
            expect(document.querySelector('#dArtist')?.textContent).toBe('Someone');
            expect((document.querySelector('#dStars') as HTMLElement).hidden).toBe(true);
        });
        it('ignores a check that was on its way when you paused, rather than flipping back to playing', async () => {
            S.pb = { mode: 'playing', cur: 'c', pos: 5000, at: Date.now(), dur: 200_000, alone: false, expect: null };
            const answers: ((v: unknown) => void)[] = [];
            vi.mocked(api).mockImplementation(path => (path === '/me/player' ? new Promise(r => { answers.push(r); }) : Promise.resolve(null)));
            followSpotify();
            await vi.waitFor(() => expect(answers).toHaveLength(1));
            dispatch({ type: 'toggle' });
            expect(S.pb.mode).toBe('paused');
            answers[0]({ is_playing: true, progress_ms: 6000, device: { id: 'test-device' }, item: { id: 'c', uri: 'spotify:track:c', duration_ms: 200_000 } });
            await new Promise(r => setTimeout(r));
            expect(S.pb.mode).toBe('paused');
            vi.mocked(api).mockImplementation(async () => null);
        });
        it("doesn't follow another tab's browser player", async () => {
            S.deviceId = null;
            nowPlaying({ id: 'tab', name: 'Cullture (this browser)', type: 'Computer', is_active: true });
            followSpotify();
            await vi.waitFor(() => expect(vi.mocked(api)).toHaveBeenCalledWith('/me/player', expect.anything()));
            await new Promise(r => setTimeout(r));
            expect(S.deviceId).toBeNull();
            expect(S.pb.cur).toBeNull();
        });
    });
    describe('how often it checks on Spotify', () => {
        const polls = () => vi.mocked(api).mock.calls.filter(c => c[0] === '/me/player').length;
        /** Spotify answers every check with song c playing at `pos` ms. */
        const playingAt = (pos: number) => vi.mocked(api).mockImplementation(async path => path === '/me/player'
            ? { is_playing: true, progress_ms: pos, device: { id: 'test-device' }, item: { id: 'c', uri: 'spotify:track:c', duration_ms: 200_000 } }
            : null);
        beforeEach(() => { vi.useFakeTimers(); });
        afterEach(() => { clearInterval(S.pollTimer!); S.pollTimer = null; vi.mocked(api).mockImplementation(async () => null); });

        it('while nothing plays, checks once every 30 s', async () => {
            followSpotify();
            await vi.advanceTimersByTimeAsync(27_500);
            expect(polls()).toBe(1);
            await vi.advanceTimersByTimeAsync(2500);
            expect(polls()).toBe(2);
        });
        it('mid-song, checks every 15 s; near the end, every tick', async () => {
            playingAt(5000);
            followSpotify();
            await vi.advanceTimersByTimeAsync(12_500);
            expect(polls()).toBe(1);
            await vi.advanceTimersByTimeAsync(2500);
            expect(polls()).toBe(2);
            playingAt(195_000);
            await vi.advanceTimersByTimeAsync(15_000);
            vi.mocked(api).mockClear();
            await vi.advanceTimersByTimeAsync(7500);
            expect(polls()).toBe(3);
        });
        it('checks at once when asked (start, returning to the tab), whatever the gap', async () => {
            followSpotify();
            await vi.advanceTimersByTimeAsync(0);
            followSpotify();
            await vi.advanceTimersByTimeAsync(0);
            expect(polls()).toBe(2);
        });
        it('checks at the next tick after a command, then every tick until a requested song starts', async () => {
            playingAt(5000);
            followSpotify();
            await vi.advanceTimersByTimeAsync(0);
            dispatch({ type: 'toggle' }); // pause
            await vi.advanceTimersByTimeAsync(2500);
            expect(polls()).toBe(2);
            vi.mocked(api).mockImplementation(async () => null);
            await playSong('a'); // Spotify never reports it
            await vi.advanceTimersByTimeAsync(5000);
            expect(polls()).toBe(4);
        });
        it("doesn't check while the browser player is in use (it reports by itself)", async () => {
            S.sdk = {} as Spotify.Player;
            followSpotify();
            await vi.advanceTimersByTimeAsync(60_000);
            expect(polls()).toBe(0);
        });
    });
    it('sets repeat once per started song, when Spotify reports it started', async () => {
        S.deviceId = 'ph';
        await playSong('b');
        const repeats = () => vi.mocked(api).mock.calls.filter(c => c[0] === '/me/player/repeat').length;
        await vi.waitFor(() => expect(vi.mocked(api)).toHaveBeenCalledWith('/me/player/play', expect.anything()));
        expect(repeats()).toBe(0);
        dispatch({ type: 'spotify', id: 'b', paused: false, pos: 0, dur: 200_000 });
        await vi.waitFor(() => expect(repeats()).toBe(1));
        dispatch({ type: 'spotify', id: 'b', paused: false, pos: 1000, dur: 200_000 });
        await new Promise(r => setTimeout(r, 20));
        expect(repeats()).toBe(1);
    });
    it('sets repeat again once Spotify reports the new song started, in case starting it reset repeat', async () => {
        S.deviceId = 'ph';
        S.opts.waitForRating = true;
        await playSong('b');
        const repeats = () => vi.mocked(api).mock.calls.filter(c => c[0] === '/me/player/repeat').length;
        await vi.waitFor(() => expect(repeats()).toBe(1));
        dispatch({ type: 'spotify', id: 'b', paused: false, pos: 0, dur: 200_000 });
        await vi.waitFor(() => expect(repeats()).toBe(2));
    });
    it('plays Liked Songs from your collection', async () => {
        S.source = { ...S.source!, id: 'liked', liked: true };
        S.me = { id: 'me' };
        S.deviceId = 'ph';
        await playSong('b');
        await vi.waitFor(() => expect(lastBody()).toBeTruthy());
        expect(lastBody()).toMatchObject({ context_uri: 'spotify:user:me:collection', offset: { uri: 'spotify:track:b' } });
    });
    it.each([[true, 'track'], [false, 'off']])('with wait for a rating %s, sets Spotify to repeat %s so it can\'t move on while the app is frozen', async (wait, state) => {
        S.deviceId = 'ph';
        S.opts.waitForRating = wait;
        await playSong('b');
        dispatch({ type: 'spotify', id: 'b', paused: false, pos: 0, dur: 200_000 });
        await vi.waitFor(() => expect(vi.mocked(api)).toHaveBeenCalledWith('/me/player/repeat', expect.objectContaining({ query: { state, device_id: 'ph' } })));
    });
    const devices = (...list: object[]) => vi.mocked(api).mockImplementation(async path =>
        path === '/me/player/devices' ? { devices: list } : null);
    const playedOn = () => vi.mocked(api).mock.calls.find(c => c[0] === '/me/player/play')?.[1]?.query?.device_id;
    beforeEach(() => { S.deviceId = null; });
    afterEach(() => { vi.mocked(api).mockImplementation(async () => null); });

    it('uses the active device', async () => {
        devices({ id: 'tv', name: 'TV', type: 'TV', is_active: false }, { id: 'lap', name: 'Laptop', type: 'Computer', is_active: true });
        await playSong('a');
        await vi.waitFor(() => expect(playedOn()).toBeTruthy());
        expect(playedOn()).toBe('lap');
        expect(document.querySelector('#toast')?.textContent).toBe('Playing on Laptop');
    });
    it('prefers a phone when none is active, and skips restricted ones and other tabs', async () => {
        devices(
            { id: 'r', name: 'Locked', type: 'Smartphone', is_active: true, is_restricted: true },
            { id: 'tv', name: 'TV', type: 'TV', is_active: false },
            { id: 'tab', name: 'Cullture (this browser)', type: 'Computer', is_active: true },
            { id: 'ph', name: 'iPhone', type: 'Smartphone', is_active: false });
        await playSong('a');
        await vi.waitFor(() => expect(playedOn()).toBeTruthy());
        expect(playedOn()).toBe('ph');
        expect(S.deviceId).toBe('ph');
    });
    it.each([404, 502])('forgets the device when Spotify answers %i (app asleep), and looks again next time', async status => {
        S.deviceId = 'ph';
        vi.mocked(api).mockImplementation(async path => {
            if (path === '/me/player/play') throw new SpotifyError('Device not found', status);
            return null;
        });
        await playSong('a');
        await vi.waitFor(() => expect(S.deviceId).toBeNull());
        expect(document.querySelector('#toast')?.textContent).toMatch(/Couldn.t reach the Spotify app/);
        expect(vi.mocked(api)).not.toHaveBeenCalledWith('/me/player/repeat', expect.anything());
    });
});

describe('rating the playing song', () => {
    it('saves the rating, then moves on with auto-advance', async () => {
        vi.useFakeTimers();
        await playSong('a');
        rateCurrent(4);
        expect(rOf('a')).toBe(4);
        expect(S.pb.cur).toBe('a');
        await vi.advanceTimersByTimeAsync(350);
        expect(S.pb.cur).toBe('b');
    });
    it('stays on the song without auto-advance', async () => {
        vi.useFakeTimers();
        S.opts.autoAdvance = false;
        await playSong('a');
        rateCurrent(4);
        await vi.advanceTimersByTimeAsync(350);
        expect(S.pb.cur).toBe('a');
    });
    it('shows the rating in the player bar', async () => {
        await playSong('a');
        rateCurrent(3);
        expect(document.querySelector('#dStars')?.getAttribute('data-r')).toBe('3');
    });
});

describe('opening another playlist while a song plays', () => {
    it('keeps showing the song, with nothing to rate, and Next starts the new list', async () => {
        await playSong('b');
        setList(['x', 'y'].map(id => track(id)));
        computeView();
        expect(S.pb).toMatchObject({ mode: 'playing', cur: null });
        expect(document.querySelector('#dTitle')?.textContent).toBe('Song b');
        expect(document.querySelector<HTMLElement>('#dStars')!.hidden).toBe(true);
        dispatch({ type: 'next' });
        expect(S.pb.cur).toBe('x');
    });
    it('stops waiting for a rating it can no longer take', async () => {
        S.opts.waitForRating = true;
        await playSong('b');
        S.pb = { ...S.pb, mode: 'waiting' };
        setList([track('x')]);
        expect(S.pb).toMatchObject({ mode: 'idle', cur: null });
        expect(document.title).not.toMatch(/Rate to continue/);
    });
});

describe('waiting for a rating', () => {
    it('beeps-and-waits state shows in the player bar, and rating moves on', async () => {
        S.opts.waitForRating = true;
        await playSong('a');
        // the song reaches its end: the app's clock says so on the next tick
        S.pb = { ...S.pb, pos: S.pb.dur, at: Date.now() };
        dispatch({ type: 'tick' });
        expect(S.pb.mode).toBe('waiting');
        expect(document.querySelector('#deck')?.classList.contains('waiting')).toBe(true);
        expect((document.querySelector('#playBtn') as HTMLButtonElement).disabled).toBe(true);
        rateCurrent(5);
        expect(S.pb.cur).toBe('b');
        expect(document.querySelector('#deck')?.classList.contains('waiting')).toBe(false);
    });
});

describe('tagging the playing song', () => {
    it('toggles a tag and shows it in the player bar', async () => {
        await playSong('a');
        toggleTagCurrent('inst');
        expect(hasTag('a', 'inst')).toBe(true);
        expect(document.querySelectorAll('#dTags .tag')).toHaveLength(1);
        toggleTagCurrent('inst');
        expect(hasTag('a', 'inst')).toBe(false);
    });
    it('does nothing with nothing playing', () => {
        toggleTagCurrent('hid');
        expect(S.ratings).toEqual({});
    });
});
