# Rating sync

Ratings and tags are kept on Cullture's ratings server at `https://cullture.joshgt.dev` (a Raspberry Pi; see [server.md](server.md)), so every browser you use shares them. It's on for any Spotify account the server allows; for any other account the server says no, and the app stops asking without showing an error.

Each browser still keeps its own copy in localStorage and works offline; `sync.ts` keeps the copy and the server in step. In test mode, sync is off.

## When it syncs

- At start-up, in the background once playlists have loaded. If it brings ratings in, the list redraws.
- 5 seconds after you last changed a rating or tag here, so a burst of ratings goes up together.
- 5 seconds after you come back to the tab.

Only one sync runs at a time, across tabs too (a Web Lock). A tab that finds another syncing tries again 5 seconds later. Asking for a sync while one runs queues one more, which everyone asking meanwhile shares. A failure shows a notification (the same one only once in a row) and the next sync tries again.

## How it decides

Each browser saves the **base**: what the server held after its last sync, and the server's revision number then. A sync is one request, `POST /sync`:

1. The browser sends every song that differs from the base (its own changes; `null` for a song cleared here) and the revision it has read up to.
2. The server saves them, and answers with every song anyone else changed since that revision, and its new revision.
3. The browser takes those songs, unless you changed that song here while the request was out: then yours is kept, and sent at the next sync.

If two browsers change the same song between syncs, the one that syncs last wins.

**The first sync merges.** A browser that has never synced (including one that used the old playlist sync) first downloads everything. For songs both sides have, it keeps the newer rating and the tags of both. Then it sends what the server lacks. Nothing is cleared on either side.

## Limits

- **Play history and preferences aren't synced**, only ratings and tags.
- **Clears from another device are taken without asking.** The old playlist sync asked before clearing more than 5 songs; the server makes an emptied playlist by accident impossible, so it doesn't.
