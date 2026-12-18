# Rating sync

Ratings and tags are kept on Cullture's ratings server at `https://cullture.joshgt.dev` (a Raspberry Pi; see [server.md](server.md)), so every browser you use shares them. It's on for any Spotify account the server allows; for any other account the server says no, and the app stops asking without showing an error.

Each browser still keeps its own copy in localStorage and works offline; `sync.ts` keeps the copy and the server in step. In test mode, sync is off.

## When it syncs

- At start-up, in the background once playlists have loaded. If it brings ratings in, the list redraws.
- 5 seconds after you last changed a rating or tag here, so a burst of ratings goes up together.
- 5 seconds after you come back to the tab.

Only one sync runs at a time, across tabs too (a Web Lock). A tab that finds another syncing tries again 5 seconds later. Asking for a sync while one runs queues one more, which everyone asking meanwhile shares. A failure shows a notification (the same one only once in a row) and the next sync tries again.

## How it decides

Each browser saves the **base**: what the server held after its last sync, and the server's revision number then. A sync is one request, `POST /sync` (a first sync is two):

1. The browser sends what changed about each song that differs from the base (only the fields that changed: the rating, or one tag) and the revision it has read up to. Song IDs that aren't Spotify's, which only an imported file could hold, stay here unsent.
2. The server applies them field by field, and answers with every song changed since that revision as it now stands, the ones just sent included, and its new revision.
3. The browser takes those songs, unless you changed that song here while the request was out: then yours is kept, and sent at the next sync.

If two browsers change the same thing about a song between syncs, the one that syncs last wins: the server goes by when changes arrive, not by the time on each device's clock. A browser that only changed a tag never undoes a rating made elsewhere, such as by Siri.

The first sync saves its merge before its second request, and every sync saves this tab's waiting edits before it saves the base, so another tab doesn't read a base ahead of the ratings it came from.

**The first sync merges.** A browser that has never synced (including one that used the old playlist sync) first downloads everything. For songs both sides have, it keeps the newer rating and the tags of both. Then it sends what the server lacks. Nothing is cleared on either side.

## Limits

- **Play history and preferences aren't synced**, only ratings and tags.
- **An offline device's changes count from when it syncs.** Rate a song offline on Monday, by Siri on Tuesday, sync the offline device on Wednesday: Monday's rating wins.
- **Two tabs can undo an edit in a short window.** If another tab saves while this one's sync is out, and that tab hadn't yet heard of this one's latest edit, the next sync can send the older value back. The window is a fraction of a second; closing it would need merging song by song whenever another tab saves.
- **Restoring the server's file from a backup** can make a browser miss changes made since, until it syncs from scratch (clear `culler:syncBase`).
- **Clears from another device are taken without asking.** The old playlist sync asked before clearing more than 5 songs, mostly in case a playlist was emptied by hand. There are no playlists to empty now, so it doesn't.
