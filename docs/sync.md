# Rating sync

Ratings and tags are kept in seven private Spotify playlists, so every browser you use shares them:

| Playlist | Holds |
| --- | --- |
| **Cullture ★1** to **Cullture ★5** | Songs with that rating |
| **Cullture: instrumental**, **Cullture: hidden** | Songs with that tag |

Each browser still keeps its own copy in localStorage and works offline; `sync.ts` keeps the copy and the playlists in step. Turn it on with **Sync ratings with Spotify…** in the menu on one browser: it creates the playlists. Any browser that finds all seven at start-up syncs by itself.

The playlists are Cullture's store: you can listen to them, but editing them by hand changes your ratings everywhere.

## When it syncs

- At start-up, in the background once playlists have loaded, so the page opens straight away. If it brings ratings in, the list redraws.
- 5 seconds after you last changed a rating or tag here, so a burst of ratings goes up together.
- 5 seconds after you come back to the tab.

Only one sync runs at a time, across tabs too (a Web Lock), so two tabs never upload the same songs from the same base. A tab that finds another syncing tries again 5 seconds later rather than waiting, since the other may be held on its "Clear N songs?" question. Asking for a sync while one runs queues one more, which everyone asking meanwhile shares, so syncs never pile up. A failure shows a notification (the same one only once in a row) and the next sync tries again.

## How it decides

Each browser saves the **base**: what the playlists held after its last sync, and each playlist's version ID (`snapshot_id`). Each sync first reads the versions from your list of playlists (one request, or one per 50 playlists until all seven are found) and downloads only the playlists whose version changed. A sync compares each song three ways, in `plan`:

| Here vs base | Spotify vs base | Result |
| --- | --- | --- |
| Same | Same | Nothing to do |
| Changed | Same | Spotify takes this browser's change |
| Same | Changed | This browser takes Spotify's change |
| Changed | Changed | A rating wins over a clear; of two ratings, the newer wins (when it was rated here vs when it was added on Spotify) |

Tags work the same way. A song in more than one star playlist (a Siri rating, or a move cut short) takes the star playlist it was added to last, and is removed from the others.

**Safeguards:**

- **The first sync only merges.** With no base, nothing counts as cleared on Spotify: songs Spotify lacks are uploaded, and songs only Spotify has are brought in. **Sync ratings with Spotify…** forgets the base, so it always starts this way.
- **Clearing more than 5 songs needs a yes.** If another device cleared the rating or a tag from more than 5 songs, a dialog asks first. **Cancel** keeps them here and puts them back on Spotify. This also catches a playlist emptied by mistake.
- **Nothing is lost if uploading fails.** Changes brought in are saved before anything is uploaded, and the base is saved only after every upload succeeds, so the next sync picks up where this one stopped.
- **Adds happen before removes**, so a song moving between star playlists is never in neither.
- **Sync stops if a playlist is missing.** If some but not all seven exist, start-up says which are missing; choosing **Sync ratings with Spotify…** recreates them.

## Cost

Each sync reads the seven playlists' version IDs from your list of playlists (one request per 50 playlists, usually one) and reads in full only the ones that changed since the base. The first sync uploads every rating, 10 songs a request, with progress shown when there are more than 50.

## Limits

- **Play history and preferences aren't synced**, only ratings and tags.
- **A change between a sync's read and its upload can be missed** until that playlist changes again. The window is the time the uploads take: seconds usually, but minutes on a first sync or while Spotify is rate-limiting. The playlists are read again after the clear-confirm question, so time spent on it doesn't count.
- **The time of a rating from another device is when it was uploaded**, not when it was made. Ratings upload within seconds, so this only matters for a browser that rated while offline.
