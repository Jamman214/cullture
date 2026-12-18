# Cullture: app structure and design

Cullture is a browser-only app for rating every song in a Spotify playlist or your Liked Songs from 1 to 5 stars, then removing the ones you don't want. The app itself has no server: the browser talks to Spotify directly and stores everything else locally, and syncs ratings through a small ratings server of its own (see [server.md](docs/server.md)).

The stack is plain TypeScript and CSS, with no UI framework, bundled by Vite. The compiled app is three static files (HTML, one JS bundle, one CSS file) of about 54 kB in total.

## Main design decisions

- **No backend for the app itself.** Sign-in uses Spotify's Authorization Code flow with PKCE, which needs no secret key. Each user registers their own Spotify app and pastes in its Client ID.
- **Ratings belong to songs, not playlists.** A rating is keyed by Spotify track ID, so a song rated in one playlist shows that rating everywhere.
- **Ratings live in the browser, and on a small ratings server.** They're saved to localStorage, and synced through a server on a Raspberry Pi at `cullture.joshgt.dev` that every browser shares; JSON export and import remain the backup.
- **Spotify does the queueing.** When a song starts, the app hands Spotify the next 50 songs in order, so playback continues by itself even if the tab is in the background.
- **Nothing destructive without confirmation.** Removing songs always goes through a confirm dialog, and group ratings can be undone.

## Contents

| File | Covers |
| --- | --- |
| [running-and-building.md](docs/running-and-building.md) | npm scripts, dev server address, Redirect URIs |
| [project-layout.md](docs/project-layout.md) | Every file, what it owns, and how modules depend on each other |
| [state-and-data.md](docs/state-and-data.md) | The app state object, rating entries, localStorage keys |
| [spotify-integration.md](docs/spotify-integration.md) | Sign-in, the API client, endpoints, February 2026 API changes |
| [playback.md](docs/playback.md) | Browser and remote playback, play order, staying in sync |
| [ui-and-rendering.md](docs/ui-and-rendering.md) | Screens, static and generated HTML, rendering strategy |
| [dashboard.md](docs/dashboard.md) | The stats screen: what it shows and where its data comes from |
| [user-flows.md](docs/user-flows.md) | Start-up, rating, group rating, culling, keepers, backup |
| [visual-design.md](docs/visual-design.md) | Colour tokens, typography, layout, small screens, accessibility |
| [sync.md](docs/sync.md) | Syncing ratings between browsers through the ratings server |
| [server.md](docs/server.md) | The ratings server: its API, and running it on a Raspberry Pi with cloudflared |
| [siri.md](docs/siri.md) | Rating by voice with a Siri shortcut, and how to build it |
| [keyboard-shortcuts.md](docs/keyboard-shortcuts.md) | Every shortcut and when they apply |
| [limits-and-changes.md](docs/limits-and-changes.md) | Known limits and where to make common changes |
