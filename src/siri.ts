/**
 * Rating with Siri. A Siri shortcut adds the playing song to one of the sync playlists, "Cullture ★1"
 * to "Cullture ★5", and the next sync (sync.ts) brings the rating in. This module only sets the
 * shortcut up. See docs/siri.md.
 */
import { getClientId, login } from './auth';
import { confirmBox } from './cull';
import { MOCK } from './config';
import { type ListKey, createLists, missingLists, syncList } from './sync';
import { toast } from './toast';

const STARS: ListKey[] = ['1', '2', '3', '4', '5'];

/** Creates any missing sync playlists, then signs in again for the shortcut. */
export async function setupSiri(): Promise<void> {
    const ok = await confirmBox(
        'Set up Siri rating?',
        'This asks Spotify for a separate sign-in for your Siri shortcut, and creates the sync playlists if you don\'t have them yet. Follow docs/siri.md to build the shortcut.',
        'Continue'
    );
    if (!ok || !(await createLists())) return;
    if (MOCK) return showShortcutSettings('mock-refresh-token');
    await login(true);
}

/** Shows what the shortcut needs, as one block of JSON to paste into it, and offers to copy it. */
export async function showShortcutSettings(refresh: string): Promise<void> {
    if (missingLists().length) {
        toast('Some sync playlists are missing. Choose Set up Siri rating again.');
        return;
    }
    const json = JSON.stringify({
        client_id: getClientId(),
        refresh_token: refresh,
        playlists: Object.fromEntries(STARS.map(k => [k, syncList(k)!.id]))
    });
    let note = 'Paste this into your Cullture setup shortcut (see docs/siri.md).';
    // Shown until it's copied: this sign-in exists nowhere else, so a failed copy would mean signing in again.
    for (;;) {
        const copy = await confirmBox('Settings for your Siri shortcut', `${note} It signs in to your Spotify account, so don't share it.\n\n${json}`, 'Copy');
        if (!copy) return;
        try {
            await navigator.clipboard.writeText(json);
            toast('Copied. Paste it into your shortcut.');
            return;
        } catch {
            note = 'Copying didn\'t work. Select the text below and copy it yourself, or try Copy again.';
        }
    }
}
