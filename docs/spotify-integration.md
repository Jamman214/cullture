# Spotify integration

Cullture uses three Spotify services: the Accounts service for sign-in, the Web API for data and playback control, and the Web Playback SDK for playing in the browser.

## Sign-in (auth.ts)

1. `login` creates a random 64-character verifier and a 16-character state value, stores both, and sends you to Spotify's authorise page with the SHA-256 hash of the verifier.
2. Spotify redirects back with a code. `handleRedirect` checks the state value matches, swaps the code and verifier for tokens, and clears the address bar.
3. `getToken` returns the stored access token, refreshing it 60 seconds before it expires. Refreshes are shared, so several requests at once only refresh once. A failed refresh deletes the token and throws `SignedOutError`, which sends you back to the setup screen.

**Set up Siri rating** runs the same flow a second time, with `siri-` at the start of the state value and only the `user-read-playback-state` and `playlist-modify-private` scopes. `handleRedirect` returns that sign-in's refresh token for the shortcut instead of saving it (see [siri.md](siri.md)).

The scopes requested are listed in `config.ts`: reading and changing your library and playlists, playback control, `streaming` for the browser player, and your profile.

## API client (api.ts)

`api(path, { method, body, query })` accepts a path or one of Spotify's full `next` page links, and returns parsed JSON (or `null` for empty responses). It handles errors itself:

- **401:** refreshes the token once and retries.
- **429:** stops at once, without retrying, and pauses every request from every open tab (the end time is kept in localStorage). Calls made during the pause fail straight away with a 429 `SpotifyError` saying until when, without reaching Spotify, and a toast says so when the pause starts. A 429 whose body has `"reason": "QUOTA_EXCEEDED"` means the app's quota is used up, a lockout of many hours: the pause goes straight to an hour, and the app tries once an hour after that. For other 429s, Spotify doesn't expose `Retry-After` to pages, so the length is a guess: 60 seconds, doubling with each further 429 up to an hour, and back to 60 seconds only after 15 minutes without a 429 (a success in between doesn't reset it). A 429 from the sign-in refresh starts the pause too. Spotify locks out apps that keep sending requests while limited, for many hours. Play, pause, seek and skip also go to Spotify one at a time, in the order pressed, and a play is dropped if a newer one was asked for meanwhile.
- **Request budget:** each tab sends at most 20 requests in any 30 seconds; further calls wait for a free slot. Button presses (`urgent`), and the device and queue checks a play makes first, never wait, but still count. Held keys don't repeat: each repeat would be another request.
- **5xx:** retries twice after 700 ms, except for `POST` requests: Spotify often answers 5xx to a request it carried out, and repeating one would queue a song twice, skip two songs or create two playlists.
- **Other errors:** throws `SpotifyError` with Spotify's message and the HTTP status.

## Endpoints used

| Task | Endpoint | Module |
| --- | --- | --- |
| Profile | `GET /me` | spotify.ts |
| Playlists | `GET /me/playlists` | spotify.ts |
| Liked Songs | `GET /me/tracks` | spotify.ts |
| Playlist songs | `GET /playlists/{id}/items` | spotify.ts |
| Remove from playlist | `DELETE /playlists/{id}/items` | spotify.ts |
| Remove from Liked Songs | `DELETE /me/library`, falling back to `DELETE /me/tracks` | spotify.ts |
| Create playlist | `POST /me/playlists`, falling back to `POST /users/{id}/playlists` | spotify.ts |
| Add to playlist (keepers, rating sync) | `POST /playlists/{id}/items` | spotify.ts |
| Artist photos (stats treemap) | `GET /artists?ids=…` (up to 50), falling back to `GET /artists/{id}` one at a time | spotify.ts |
| Devices | `GET /me/player/devices` | spotify.ts |
| Play, pause, seek | `PUT /me/player/play`, `/pause`, `/seek` | player.ts |
| Remote playback state | `GET /me/player` | player.ts |

Lists are read 50 at a time. Removals and additions go in batches of 10 for playlists and 40 for Liked Songs.

## February 2026 API changes

Spotify changed the Web API for apps in Development Mode in February 2026, and the code allows for it:

- Playlist contents moved from `/tracks` to `/items`, and each entry's song from `track` to `item`. The loader reads either.
- Only playlists you own or collaborate on return their songs. Others show greyed out on the picker.
- Library removal moved to `/me/library`. The fallbacks keep older endpoints working if the new ones fail.
- Per-request limits were lowered, hence the small write batches.
- Batch lookups such as `GET /artists?ids=` may be refused. Artist photos try the batch, and on a 400, 403, 404 or 405 ask for one artist at a time, in turn, stopping quietly at the first failure; tiles then keep the album cover. Only the mock server's version of these endpoints has been exercised.

## Relinking

When a song isn't available in your country, Spotify plays another copy of it, often from a different album, and reports which song it was asked for as `linked_from`. Cullture matches reports by that first, then by the song's own ID, then by URI. The copy may also be in the playlist, and matching it instead would move playback to the copy's place in the list. Requests for the current playback state include `market=from_token` so Spotify includes `linked_from`.
