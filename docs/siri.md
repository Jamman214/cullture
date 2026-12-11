# Rating with Siri

Rate the song that's playing by voice, with the phone locked: in the car with CarPlay, or with AirPods while cooking. Cullture doesn't need to be open.

## How it works

1. You say "Four stars". A Siri shortcut asks Spotify what's playing and adds it to a private playlist called **Cullture ★4**.
2. The next time Cullture starts, it reads the five playlists **Cullture ★1** to **Cullture ★5** (`importInbox` in `siri.ts`), and saves each song's rating. It skips any playlist whose version ID (`snapshot_id`, which comes with the playlist list Cullture already loads) is the same as when this browser last read it, so a start with no new Siri ratings costs no extra requests.

The playlists are never emptied, so every browser picks up every Siri rating, and **Cullture ★5** is a playlist you can listen to. It only works one way: ratings made in the app stay in that browser, so keep exporting them as a backup.

The rating time is when Siri added the song. A rating you make in the app afterwards wins, and if a song is in two inboxes, the newer one wins. Reading a song again changes nothing. A song you re-rate in the app stays in its old Siri playlist, but the app keeps the newer rating; delete songs from these playlists by hand whenever you like.

## Setting up

### 1. In Cullture

Choose **Set up Siri rating…** in the menu. This:

1. creates any of the five playlists that are missing
2. sends you to Spotify for a second sign-in, just for the shortcut. It asks only to read what's playing and change private playlists. It's separate from the browser's own sign-in, because each refresh uses up the refresh token, and the two would keep signing each other out.
3. comes back and shows the shortcut's settings: one line of JSON with your Client ID, the shortcut's refresh token and the five playlist IDs. Press **Copy**.

The refresh token signs in to your Spotify account. Paste it only into your shortcut.

### 2. A one-off "Cullture setup" shortcut

1. **Text**: paste the settings.
2. **Save File**: save to `Shortcuts/cullture.json`, with **Ask Where to Save** off and **Overwrite If File Exists** on.

Run it once. Run it again whenever you redo step 1.

### 3. A "Cullture rate" shortcut

It takes the rating as its input.

1. **Get File** `Shortcuts/cullture.json`, then **Get Dictionary from Input**. Call it *Settings*.
2. **Get Contents of URL** `https://accounts.spotify.com/api/token`
   - Method **POST**, Request Body **Form**
   - Fields: `grant_type` = `refresh_token`, `refresh_token` = *Settings* › `refresh_token`, `client_id` = *Settings* › `client_id`
3. **Get Dictionary Value** `refresh_token` from that result. **If** it has any value:
   - **Set Dictionary Value** `refresh_token` in *Settings*
   - **Save File** to `Shortcuts/cullture.json`, overwriting.

   Spotify replaces the refresh token on each use, so skipping this breaks the shortcut after one run.
4. **Get Dictionary Value** `access_token` from step 2's result. Call it *Token*.
5. **Get Contents of URL** `https://api.spotify.com/v1/me/player/currently-playing`, with the header `Authorization` = `Bearer ` + *Token*.
6. **Get Dictionary Value** `item.uri` from that result. Call it *Song*. If it's empty, nothing is playing: **Stop This Shortcut**.
7. **Get Dictionary Value** `playlists.<Shortcut Input>` from *Settings*. Call it *Inbox*.
8. **Get Contents of URL** `https://api.spotify.com/v1/playlists/<Inbox>/items`
   - Method **POST**, Request Body **JSON**
   - One field: `uris`, type **Array**, holding *Song*
   - Header `Authorization` = `Bearer ` + *Token*

Leave out actions that show or speak a result. They're the ones most likely to make Siri ask you to unlock.

### 4. Five tiny shortcuts Siri can hear

Each is one **Run Shortcut** action that runs *Cullture rate* with a number as input. The shortcut's name is what you say. Avoid "Rate four": Siri may take that as its own Apple Music rating. Names like **One star** … **Five stars** work.

## Limits

- **Every 6 months, set up again.** Since June 2026, Spotify refresh tokens expire after 6 months. Redo step 1 and run *Cullture setup*.
- **Locked-phone behaviour isn't guaranteed.** Siri runs shortcuts while locked as long as they don't open an app, but whether reading and saving `cullture.json` works while locked depends on iOS. Test it with the phone locked before relying on it in the car.
- **The playlists grow.** A changed playlist is read in full: a few hundred songs is a handful of requests.
- **Ratings appear when Cullture starts.** A Cullture tab left open shows them after a reload.
- **Not tested against real Spotify.** The app side is tested with a simulated Spotify. The shortcut and the second sign-in haven't been run against a real account.
