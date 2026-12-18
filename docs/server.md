# The ratings server

`server/server.ts` stores ratings so browsers can share them (see [sync.md](sync.md)) and so Siri can rate the playing song (see [siri.md](siri.md)). It's one file with no dependencies, built for a Raspberry Pi Zero 2 W reached through a Cloudflare Tunnel at `https://cullture.joshgt.dev`.

## API

Every request is a `POST` with a JSON body and the header `Authorization: Bearer <Spotify access token>`. The server asks Spotify's `/me` who the token belongs to (once per token per hour) and turns away accounts not listed in `CULLTURE_USERS` with 403. Errors come back as `{ "error": "…" }`.

| Endpoint | Body | Answer |
| --- | --- | --- |
| `/sync` | `{ since, songs }`: the revision read up to (0 for everything), and songs changed here by Spotify track ID: `{ r, t, inst, hid }`, or `null` to clear | `{ rev, songs }`: every song others changed since `since` (`null` for cleared), and the revision now |
| `/playing` | `{ r }`: 1 to 5 | `{ id, r }`. Rates the song playing on the account now, keeping its tags. 404 if nothing is playing. The token needs the `user-read-currently-playing` scope |

Each user's ratings are one file, `DATA_DIR/<Spotify user ID>.json`. It's written beside the old one and renamed over it, so a power cut can't leave half a file. If the file can't be read as JSON, the server answers 500 rather than save over it. Cleared songs stay in the file as `null`, so browsers that haven't synced yet hear of the clear.

## Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `CULLTURE_USERS` | (required) | Spotify user IDs allowed, separated by commas. Yours is at the end of your Spotify profile link |
| `DATA_DIR` | `data` | Where the ratings files go |
| `PORT` | `8787` | The port it listens on, on 127.0.0.1 only, for cloudflared |

## On the Raspberry Pi

1. Install Node 22.18 or newer (it runs TypeScript directly), for example from nodejs.org's arm64 build. Check with `node --version`.
2. Copy `server/server.ts` to `/opt/cullture/server.ts`.
3. Create `/etc/systemd/system/cullture.service`:

   ```ini
   [Unit]
   Description=Cullture ratings server
   After=network-online.target

   [Service]
   ExecStart=/usr/bin/node /opt/cullture/server.ts
   Environment=CULLTURE_USERS=<your Spotify user ID>
   Environment=DATA_DIR=/var/lib/cullture
   StateDirectory=cullture
   DynamicUser=yes
   Restart=on-failure

   [Install]
   WantedBy=multi-user.target
   ```

   Then `sudo systemctl enable --now cullture`. Test it with `curl -X POST localhost:8787/sync`: it should answer `{"error":"Sign in with Spotify"}`.
4. Point the tunnel at it. In cloudflared's `config.yml`:

   ```yaml
   ingress:
     - hostname: cullture.joshgt.dev
       service: http://localhost:8787
     - service: http_status:404
   ```

   and run `cloudflared tunnel route dns <tunnel name> cullture.joshgt.dev`.

**Back up `/var/lib/cullture`.** It's an SD card. Exporting ratings from the app now and then is a backup too.

## The app's side

`RATINGS_URL` in `config.ts` is the server address, `https://cullture.joshgt.dev` unless the build sets `VITE_RATINGS_URL`. The server allows any page to call it (`Access-Control-Allow-Origin: *`): it uses tokens, not cookies, so a page can only act as an account it already holds a Spotify token for.
