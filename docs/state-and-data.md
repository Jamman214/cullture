# State and data model

All runtime state lives in one object, `S`, exported from `state.ts`. Modules read and change it directly, then call the render function for whatever they changed; there is no reactive framework.

| Field group | Fields | Meaning |
| --- | --- | --- |
| Account | `me`, `sources`, `source` | Signed-in user, the playlist list, the open playlist |
| Songs | `tracks`, `byId`, `view` | All loaded songs, a lookup by ID, the filtered and sorted list on screen |
| Selection | `sel`, `anchor`, `queue` | Ticked song IDs, the last clicked row for shift-select, an optional play-selected order |
| Filters | `filter.q`, `filter.ratings`, `filter.tags`, `filter.sort` | Search text, rating chips, tag chips, sort order |
| Ratings | `ratings`, `opts` | Saved ratings and play history; the three preferences |
| Playback | `pb` | The playback state: mode, current song, position and length. It only changes through `dispatch` in `player.ts`; see [playback.md](playback.md) |
| Devices | `sdk`, `sdkDevice`, `deviceId`, `deviceName`, `pollTimer` | Browser player, chosen device, polling timer for remote devices |

A `Track` is trimmed from Spotify's song object to `id`, `uri`, `name`, `artists`, `album`, two image URLs, `dur`, `added` and `idx` (its position in the playlist), plus `year` (the album's release year), `artistList` (the artist names one by one, since `artists` joins them with ", " and names can contain commas) and `artistIds` (their Spotify IDs, in the same order; `''` where Spotify gave none). Songs saved before those three were added lack them, so code using them must cope; reloading a playlist from Spotify adds them. Local files, podcast episodes and duplicate songs are skipped when loading.

Each rating entry is `{ r, t, inst, hid }`: the rating from 1 to 5, when it was rated (in milliseconds), and its tags. An entry is deleted once it has no rating and no tags. Older versions also stored when a song was first played (`p`); it's dropped when ratings are loaded or imported.

## Saved data in localStorage

| Key | Holds |
| --- | --- |
| `culler:ratings` | Every rating entry, keyed by track ID (saved 250 ms after the last change, and on page close). When another tab saves it, this tab reloads it and redraws; a change made here in the 250 ms before that is lost |
| `culler:opts` | The three preferences: skip rated songs, go to next after rating, wait for a rating |
| `culler:token` | Access token, refresh token, expiry time |
| `culler:clientId` | Your Spotify app's Client ID |
| `culler:device`, `culler:sdkDevice` | Last chosen playback device and the browser player's ID |
| `culler:lastSource` | The playlist to reopen on next visit |
| `culler:rankArtists` | How the stats screen ranks top artists: `weighted`, `avg` or `count` |
| `culler:rankAlbums` | How the stats screen ranks top albums: `weighted`, `avg` or `count` |
| `culler:artistTiles` | How the stats screen's artist treemap draws its tiles: `colours` or `photos` |
| `culler:syncBase` | What the ratings server held after this browser's last sync, and the revision it read up to (see [sync.md](sync.md)). A base without a revision, left by the old playlist sync, makes the next sync a first sync |
| `culler:artistPhotos` | Artist photo URLs by Spotify artist ID, `''` for artists Spotify has no photo for, so each artist is asked for once. Kept in localStorage rather than IndexedDB: it's small (one URL per artist shown), read synchronously when the treemap draws, and losing it only costs a re-fetch |
| `culler:prog:<id>` | Rated count and total per playlist, for the picker's progress bars |
| `culler:cache:<id>` | When a playlist was saved, its Spotify version ID and song count |
| `culler:verifier`, `culler:state` | Temporary sign-in values, deleted once sign-in finishes |

The keys keep the `culler:` prefix from before the rename, so data saved by earlier versions still loads. localStorage is separate for each address, including the port.

## Saved songs in IndexedDB

Each playlist's songs are saved in an IndexedDB database called `cullture` (`cullture-mock` in test mode), so opening a playlist again doesn't download it. `cache.ts` reads and writes it, and the `culler:cache:<id>` entries above say what's saved and when.

One record isn't a playlist: `removed` holds the songs removed by culling (`saveRemoved`), so the stats screen still knows their details after they leave the playlist's copy. It has no `culler:cache:` entry, so `loadCached` never returns it and nothing opens it; only `loadAllCached`, which reads every record for the stats screen, includes it.
