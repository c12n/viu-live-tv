# Viu Live TV for the web (PWA)

The iOS app as an installable progressive web app, live at
[viu.07051969.xyz](https://viu.07051969.xyz).

Sign in with a Viu account and the first screen is Favorites, then every
category from the account. Included: channel and programme search,
now and next with progress bars and end times, a 6 hour timeline guide,
Live Sports Now, jump back in, favorites that sync with the account,
recent channels, sleep timer, audio-only mode, Picture in Picture,
AirPlay in Safari, open in VLC, Infuse or OutPlayer, light and dark
modes, accent colours and extra-large text. The app shell works offline
once installed.

## Why a small server

The Viu API sends no CORS headers, so a browser cannot call it directly.
`server.py` serves the static app and proxies the fixed set of Viu
endpoints the app uses, with the same user agent as the native apps. It
also proxies HLS playlists and segments for streams a browser cannot
play directly (plain HTTP streams on an HTTPS page, or missing CORS
headers); direct playback is tried first. No password or token is stored
or logged on the server. The sign-in token lives only in the browser.

## Run it

```sh
python3 server.py            # port 8931, override with VIU_PWA_PORT
```

Put it behind any HTTPS reverse proxy or tunnel. HTTPS is required for
installation and the service worker.

Copyright (c) 2026 c12n Apps | MIT License. Not affiliated with Viu.
