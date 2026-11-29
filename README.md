# omniconvert (PWA)

Convert Minecraft modpacks between launcher formats, in the browser.
Runs on phones and desktops. Once installed, it works with the server offline or gone.

## What's in this folder

- `index.html`, `app.css`, `app.js`: the app. `app.js` is a single bundle that includes the converter, JSZip and the TOML parser.
- `sw.js`: service worker. Caches the whole app on first load.
- `manifest.webmanifest`, `icons/`: installable app metadata and icons.
- `source/`: readable source (`src/core.js` is the converter, `src/main.js` is the UI), plus tests.

## Host it once

Upload this folder's contents to any static HTTPS host:
GitHub Pages, Netlify, Cloudflare Pages, S3 + CloudFront, or nginx/Caddy on your own box.
It must be served from one origin with the files at its root (or a subfolder; all paths are relative).

Service workers only run on HTTPS (or `localhost`), so plain `http://` won't install.

## Install

- **Android / Chrome / Edge:** open the URL, then tap "Install app" (or the browser menu, then Install).
- **iPhone / iPad:** open the URL in Safari, tap Share, then "Add to Home Screen".
- **Desktop Chrome / Edge:** click the install icon in the address bar.

## How "works without the server" holds up

1. The first load, while the server is alive, caches every file in `sw.js`'s `SHELL` list.
2. After that, the app opens from the device's cache. The server can be off.
3. Converting happens entirely in the browser. Your packs never leave the device.

Caveats:

- Do the first load on the network. If the first visit is interrupted, the cache may be incomplete.
- Updates need the server. To ship a new version, change `VERSION` in `sw.js` and deploy. Devices pick it up the next time they are online.
- "Fetch URL-only files" in Export needs the network, and the host must allow cross-origin downloads. Modrinth's CDN does. Some CurseForge CDN links don't, so those files stay skipped; the app lists them.
- Clearing site data for the page removes the offline copy. Reinstall or reload online to restore it.
- Safari on iOS can evict data for sites you haven't used in a while. Home-screen installs are much less affected. Open the app now and then.
- Very large packs are held in memory on the device. Phones struggle above a few hundred MB.

## Build and test (optional)

```
cd source
npm install
npm run build      # rebuilds ../app.js from src/main.js
npm test           # core export/round-trip, DOM smoke test, offline service worker test
```

The tests read a skpack from `/mnt/user-data/uploads/` by path. Change the path in `tests/*.mjs` to test with your own pack.
