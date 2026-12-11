/**
 * Rating with Siri. A Siri shortcut adds the playing song to one of five private "inbox"
 * playlists, "Cullture ★1" to "Cullture ★5". On start-up the app reads them, saves each song's
 * rating, and empties them. See docs/siri.md.
 */
import { messageOf } from './api';
import { getClientId, login } from './auth';
import { confirmBox } from './cull';
import { MOCK } from './config';
import { S, flushRatings } from './state';
import { createPlaylist, getTracks, removeFromSource } from './spotify';
import { toast } from './toast';
import type { Source } from './types';
import { plural } from './util';

const STARS = [1, 2, 3, 4, 5] as const;
const inboxName = (r: number) => `Cullture ★${r}`;
const inbox = (r: number): Source | undefined => S.sources.find(s => s.editable && s.name === inboxName(r));

/**
 * Saves the ratings waiting in the inbox playlists, then empties them. A song's rating time is when
 * Siri added it, so a rating made later in the app wins, and of two inboxes the newer one wins.
 * Ratings are saved before anything is removed; if removing fails, the next start reads them again harmlessly.
 */
export async function importInbox(): Promise<number> {
    let n = 0;
    for (const r of STARS) {
        const src = inbox(r);
        if (!src?.total) continue;
        const tracks = await getTracks(src);
        for (const t of tracks) {
            const at = Date.parse(t.added) || Date.now();
            const e = S.ratings[t.id] || (S.ratings[t.id] = {});
            if (e.r && (e.t || 0) >= at) continue;
            e.r = r;
            e.t = at;
            n++;
        }
        flushRatings();
        await removeFromSource(src, tracks.map(t => t.uri), () => {});
        src.total = 0;
    }
    return n;
}

/** Creates any missing inbox playlists, then signs in again for the shortcut. */
export async function setupSiri(): Promise<void> {
    const ok = await confirmBox(
        'Set up Siri rating?',
        'This creates five private playlists, “Cullture ★1” to “Cullture ★5”, then asks Spotify for a separate sign-in for your Siri shortcut. Follow docs/siri.md to build the shortcut.',
        'Continue'
    );
    if (!ok || !S.me) return;
    try {
        for (const r of STARS) {
            if (inbox(r)) continue;
            const { pl } = await createPlaylist(S.me, inboxName(r), [], `Inbox for Siri ratings. Cullture empties it.`);
            S.sources.push({ id: pl.id, name: pl.name, img: null, total: 0, readable: true, editable: true });
        }
    } catch (e) {
        toast('Couldn\'t create the playlists: ' + messageOf(e));
        return;
    }
    if (MOCK) return showShortcutSettings('mock-refresh-token');
    await login(true);
}

/** Shows what the shortcut needs, as one block of JSON to paste into it, and offers to copy it. */
export async function showShortcutSettings(refresh: string): Promise<void> {
    const missing = STARS.filter(r => !inbox(r));
    if (missing.length) {
        toast(`Missing ${plural(missing.length, 'inbox playlist')}. Choose Set up Siri rating again.`);
        return;
    }
    const json = JSON.stringify({
        client_id: getClientId(),
        refresh_token: refresh,
        playlists: Object.fromEntries(STARS.map(r => [r, inbox(r)!.id]))
    });
    const copy = await confirmBox(
        'Settings for your Siri shortcut',
        `Paste this into your Cullture setup shortcut (see docs/siri.md). It signs in to your Spotify account, so don't share it.\n\n${json}`,
        'Copy'
    );
    if (copy) void navigator.clipboard?.writeText(json).then(() => toast('Copied. Paste it into your shortcut.'));
}
