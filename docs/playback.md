# Playback

Songs play either in the browser tab or on another Spotify device. Playback is run by a state machine: all playback state is one value, and it only changes in one place.

## The state machine (playback.ts)

`S.pb` holds a `Playback` value:

| Field | Meaning |
| --- | --- |
| `mode` | `idle`, `playing`, `paused`, `waiting` or `ended` |
| `cur` | The current song's ID; null while showing a song that isn't in the open list |
| `pos`, `at` | Position in ms, and when it was read; while playing, the real position is `pos + (now − at)` |
| `dur` | The current song's length |
| `alone` | Spotify was given only this song, so the app has to start the next one itself |
| `expect` | A song just requested from Spotify; reports about other songs are ignored until it starts, for up to 4 s |
| `hold` | Just seeked; for 2 s, reports about the same song are ignored so an older position doesn't flick the seek bar back |

| Mode | Means | Play button |
| --- | --- | --- |
| `idle` | Nothing has played yet | Starts at Resume |
| `playing` | A song is playing | Pauses |
| `paused` | Paused part-way through | Resumes |
| `waiting` | A song ended unrated with **Wait for a rating** on; the beep plays | Disabled |
| `ended` | A song ended with nothing to move on to, or the preference was turned off while waiting | Plays the next song |

`transition(state, event, context)` is the only code that decides what happens. It returns the new state and a list of effects for `player.ts` to carry out. It's a pure function: it doesn't touch the page, the network or the clock, so every playback rule is in one file and can be tested on its own.

**Events** are what can happen: `play`, `toggle`, `next`, `prev`, `seek`, `spotify` (a report from Spotify), `tick` (four times a second), `rated`, `prefsChanged`, `failed` and `left` (the playing song is no longer in the open list, so it carries on as a song from outside it).

**Effects** are what the machine asks for: `play`, `pause`, `resume` and `seek` (sent to Spotify), `toast`, and `later` (send an event after a delay, used for the short pause before auto-advancing).

**Context** is what the machine needs to know about the rest of the app, passed in fresh each time: the time, the **Wait for a rating** preference, whether a song is rated, song lengths, and which song comes next or before.

## How it's wired up (player.ts)

`dispatch(event)` is the one way to change playback:

1. It asks `transition` for the new state and effects.
2. It stores the new state in `S.pb`.
3. It runs each effect.
4. If anything changed, it redraws the affected song rows and calls `renderDeck`.

`renderDeck` draws the whole player bar from `S.pb`: song details, the stars, the play or pause icon, which buttons are disabled, the `waiting` class, the tab title, and the reminder beep. Because all of these are derived from the mode, they can't drift out of step. For example, the beep is on exactly when the mode is `waiting`.

Everything else in the app calls actions that send events: `playSong`, `togglePlay`, `goNext`, `goPrev`, `seekTo`, `seekBy`, `seekToFraction`, `rateCurrent`, `ratingsChanged`, `prefsChanged` and `setList` (replaces the open list).

## Two playback routes

| | This browser | Another device (phone, Spotify app) |
| --- | --- | --- |
| How it plays | Web Playback SDK creates a device called "Cullture (this browser)" | Web API Spotify Connect commands |
| Play, pause, seek | SDK methods | `PUT /me/player/...` requests |
| Learning what's playing | SDK pushes `player_state_changed` events | Polls `GET /me/player`, one check at a time, skipped while the tab is hidden and made at once on start and when it's shown again (see below) |
| Needs | Premium, a desktop browser | Premium, Spotify awake on that device (on phones: playing, or iOS puts it to sleep) |

Both routes turn Spotify's reports into the same `spotify` event, after matching the song to the open list: first by the song Spotify was asked for, when it has swapped in a regional copy, then by ID, then by URI (see relinking in [spotify-integration.md](spotify-integration.md)).

A song that isn't in the open list (for example one started in the Spotify app) is reported with `other`. The player bar shows its title, artists and artwork with a moving seek bar, and play, pause and seek work, but the state has no `cur`, so the stars are hidden and it's never waited on, highlighted in the list or followed in Spotify's queue. Next goes to Resume. Reports about it are still ignored while a requested song is starting (`expect`).

How often it checks (a 2.5 s timer decides each time whether a check is due): every 2.5 s while a requested song is starting (`expect`), and while playing with under 8 s of the song left (or its length unknown), so Spotify moving on by itself is seen in time; every 15 s mid-song; every 30 s otherwise (idle, paused, waiting, ended). Any command sent to Spotify (play, pause, resume, seek) brings the next check forward to the next 2.5 s tick. Once the browser player is in use it stops checking: the SDK reports changes itself.

For other devices, a check that finds nothing playing on the chosen device, either nothing at all or something on another device, counts as paused (or, if a song from outside the list was showing, as nothing playing). If a song you asked for hasn't started within four seconds, the machine shows a notification saying nothing started on that device.

`loadSDK` loads Spotify's script at start-up and waits up to 15 seconds for the browser player. If it's ready, it becomes the device unless you picked a different one last time.

## Play order

Starting a song gives Spotify the next 50 songs to follow, so it keeps going by itself. The order comes from:

1. The play-selected list if one is set (from **Play selected**), otherwise the list as currently filtered and sorted.
2. If the song isn't in that list, the whole playlist in its own order.
3. Songs after the chosen one, minus already-rated songs when **Skip songs already rated** is on.

With **Wait for a rating** on, Spotify is given only the one song, so it can't move on before you rate it.

Through the Spotify app, the app instead asks Spotify to play the playlist (or Liked Songs) from the chosen song, since iPhones go silent when sent a bare list of songs. Spotify would then carry on in playlist order, so once a song is playing the app adds the next song in its own order to Spotify's queue, one at a time (Spotify's queue can't be cleared, so after a jump one queued song is left over). Before adding, and before deciding whether Next can skip to a song, it reads Spotify's queue (`GET /me/player/queue`): if the right song is already next, nothing is added. If the queue can't be read, it goes by the song it last queued. Next and moving on after a rating skip to the queued song. If, right as a song ends, Spotify plays something other than what should follow (a leftover, or its own pick), the app switches to the right song; a song picked in Spotify mid-song is left alone. Phones freeze the app in the background, so with **Wait for a rating** on Spotify is set to repeat the song (right after starting it, and again once Spotify reports it started, since starting a song can reset repeat; with the preference off, repeat is turned off only on that report); on return the app notices the song is over by its clock, pauses and waits.

## Spotting the end of a song

The app only needs to act at the end of a song when Spotify was given it alone or **Wait for a rating** is on; otherwise Spotify moves on by itself. Two signals count as the end:

- **The app's clock:** a `tick` while playing within 0.4 s of the end.
- **Spotify's report:** a "paused" report within 2 s of the end, or a report that the song has started again (Spotify is repeating it) within 2 s of the end. The app's clock runs a little behind Spotify, so the repeat can start before the clock gets there.

At the end, an unrated song with the preference on goes to `waiting`. Otherwise the next song starts, or the mode becomes `ended` if there isn't one.

While waiting, rating the song in any way moves on to the next song. Seeking back, with −15, M or the seek bar, replays from that point. Skipping forward does nothing, since the song is already over.

The seek bar is redrawn four times a second from the stored position and time, without asking Spotify.
