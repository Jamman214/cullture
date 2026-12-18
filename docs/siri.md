# Rating with Siri

Rate the song that's playing by voice, with the phone locked: in the car with CarPlay, or with AirPods while cooking. Cullture doesn't need to be open.

## How it works

1. You say "Four stars". A Siri shortcut asks the [ratings server](server.md) to rate what's playing; the server asks Spotify what that is and saves the rating.
2. The next sync, on any browser, brings the rating in.

The rating time is when Siri rated it, so a rating made in the app afterwards wins.

## Setting up

### 1. In Cullture

Choose **Set up Siri rating…** in the menu. This:

1. sends you to Spotify for a second sign-in, just for the shortcut. It asks only to read what's playing. It's separate from the browser's own sign-in, because each refresh uses up the refresh token, and the two would keep signing each other out.
2. comes back and shows the shortcut's settings: one line of JSON with your Client ID and the shortcut's refresh token. Press **Copy**.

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
5. **Get Contents of URL** `https://cullture.joshgt.dev/playing`
   - Method **POST**, Request Body **JSON**
   - One field: `r`, type **Number**, holding *Shortcut Input*
   - Header `Authorization` = `Bearer ` + *Token*

   The server rates the song you asked for even when Spotify plays another copy of it (from a different album, say), so the rating shows in your playlist.

Leave out actions that show or speak a result. They're the ones most likely to make Siri ask you to unlock.

### 4. Five tiny shortcuts Siri can hear

Each is one **Run Shortcut** action that runs *Cullture rate* with a number as input. The shortcut's name is what you say. Avoid "Rate four": Siri may take that as its own Apple Music rating. Names like **One star** … **Five stars** work.

## Limits

- **Every 6 months, set up again.** Since June 2026, Spotify refresh tokens expire after 6 months. Redo step 1 and run *Cullture setup*.
- **Locked-phone behaviour isn't guaranteed.** Siri runs shortcuts while locked as long as they don't open an app, but whether reading and saving `cullture.json` works while locked depends on iOS. Test it with the phone locked before relying on it in the car.
- **Ratings appear at the next sync:** at start-up, or when you come back to a Cullture tab.
- **Shortcuts made for the old playlist sync stop counting.** They add songs to the "Cullture ★" playlists, which nothing reads any more. Rebuild step 3, and redo step 1 for a sign-in without playlist access.
- **Not tested against real Spotify.** The app side is tested with a simulated Spotify. The shortcut and the second sign-in haven't been run against a real account.
