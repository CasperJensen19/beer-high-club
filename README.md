# Beer-high club (first version)

Collect airports where you've had a beer, and see them light up on a world map.

## Run it
Open `index.html` in a browser (double-click works). No install, no server.
To share as a link, upload the whole folder to any static host (GitHub Pages, Netlify, ...).

## What's in it
- `index.html` – page and styles
- `app.js` – app logic (search, map, log, backup/restore)
- `data/airports.js` – ~8,000 airports with an IATA code (from the `airportsdata` package, Dec 2026)
- `data/world.js` – country outlines (Natural Earth 1:50m via `world-atlas`), pre-projected

## Where data is saved
In the browser you use (IndexedDB). Nothing is sent anywhere. Use **Back up** to copy/download
your log as JSON and **Restore** to load it on another device.

## Not yet built
Accounts, friends feed and leaderboard. These need a small backend (see the project thread).
