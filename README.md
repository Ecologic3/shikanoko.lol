# Shikanoko GIF Maker

Make your own shikanoko deer GIF: the deer head opens up and your image appears inside.
A GIF, animated WebP or video keeps moving inside the head (its first 4.5 seconds,
read with `ImageDecoder` where the browser has it, Chrome and Firefox; Safari gets the first frame of a GIF
but can still use videos).

The GIF is made in the visitor's browser with [gifenc](https://github.com/mattdesl/gifenc)
(MIT, vendored in `public/vendor/`), so the server does almost no work. The server
counts visits, keeps every creation and gives you a password protected dashboard.

## What's where

- `public/`: the site (`index.html`, `app.js`, `render.js`, frames, styles)
- `public/fonts/`: Dela Gothic One and M PLUS Rounded 1c (both SIL OFL, licenses next to them),
  cut down to Latin plus the kana of the chant, about 57 KB together
- `admin/`: the dashboard at `/admin/` (stats, charts, gallery of creations)
- `server/app.py`: Flask app serving both, plus the small API
- `data/` (created at runtime, not in git): `stats.db` (SQLite), `creations/*.webp`, `previews/*.jpg` and `*.gif` (link previews, rebuilt on demand: Discord's crawler gets the
  animated GIF, built by the server at most 200 times an hour, everyone else the still JPG),
  `secret.key` (makes like codes, keep it with the backup), `country.mmdb`

## What gets stored

- **Visits** (only the main page): time, IP address, country, referring site (host only),
  browser, OS, device type. Unique visitors are counted per day with a hash
  of IP + user agent and a daily salt. A visit is counted by the page's own script
  (`POST /api/visit`), not when the server sends the page, so the many scanners that fetch
  new sites while pretending to be browsers mostly don't count; bots that say so are dropped.
- **Creations**: shown on `/gallery` unless the visitor unticks the box (ticked by default). The picture inside the deer exactly as it shows in the GIF (173 x 274,
  re-encoded as lossless WebP by the server; a moving picture is a strip of up to 56 such frames,
  one per 80 ms, stored as lossy WebP), the IP address and country it came from,
  plus the intro, pause, speed and "close again" settings. The
  original uploaded file never leaves the browser. The admin page rebuilds the exact
  GIF from that, byte for byte for still pictures. Each public one also gets a share page at `/g/<number>`.
  Right after making it, the visitor can take it out of the gallery themselves (a one-time key
  only their tab has).
- **Likes**: one per creation per IP address, stored as an HMAC of the IP with `secret.key`.
  Liking again takes it back, bots and cross-site requests are refused, and each address
  gets at most 120 likes an hour.
- **Reports**: anyone can report a public creation from the gallery or its page, with one of four
  reasons. Stored like likes (one per creation per address, HMAC code), at most 20 an hour per
  address. Reported creations that are still public are listed first on the dashboard; hiding or
  deleting one, or dismissing its reports, deletes its reports.

The page tells visitors both of these things and links the privacy policy.

## Privacy policy and terms

`pages/privacy.html` and `pages/terms.html`, served at `/privacy` and `/terms`. Your name
and contact address come from `OPERATOR_NAME` and `CONTACT_EMAIL` in `.env`, so they
are not in the repo. Set them before going live: GDPR requires them on the page.

The policy makes promises the setup has to keep:

- IP addresses are wiped after 12 months (`IP_RETENTION_DAYS` in `server/app.py`, done
  automatically). If you change it, change the policy too.
- The app keeps no access log. The reverse proxy in front of it must not keep access
  logs with IPs either, or only for a short time that the policy then has to mention.
- The site is served over HTTPS.
- The gallery never shows IP addresses or countries (`/api/gallery` only returns number,
  date, animation settings and likes). Take down reported creations promptly from the admin
  ("Hide from gallery" or "Delete").

## Run locally

```sh
python3 -m venv .venv
.venv/bin/pip install -r server/requirements.txt
ADMIN_PASSWORD=local-test-password .venv/bin/flask --app server.app run --port 8000
```

Site: http://localhost:8000, dashboard: http://localhost:8000/admin/ (user `admin`).

## Deploy (Cloudflare Tunnel)

The internet reaches the site only through a Cloudflare Tunnel: no port is opened on the
router, the home IP stays hidden, and Cloudflare filters attacks before they arrive.
See the top of `compose.yaml` for the three containers and how they're isolated.

**In Cloudflare** (free plan):

1. Add the domain to Cloudflare and switch its nameservers at the registrar.
2. Zero Trust, Networks, Tunnels: create a tunnel, choose Docker, copy the token.
   Public hostname: your domain, service type HTTP, URL `shikanoko:8000`.
3. Security, WAF, custom rules: block when URI path starts with `/admin`
   (the app refuses it too, this is a second lock).
4. Security, WAF, rate limiting rules: for `/api/` paths, block an IP above
   20 requests per 10 seconds for 10 seconds.
5. SSL/TLS, Edge Certificates: turn on Always Use HTTPS and HSTS.
6. Security, Bots: turn on Bot Fight Mode.
7. Caching, Configuration: set Browser Cache TTL to "Respect Existing Headers". The site
   tells browsers to recheck its scripts on every visit; Cloudflare's default 4 hours would
   leave returning visitors with old scripts after an update.

**On the server:**

```sh
cp .env.example .env && chmod 600 .env                     # name, email, admin password
cp tunnel.env.example tunnel.env && chmod 600 tunnel.env   # the tunnel token
mkdir -p data && sudo chown 65534:65534 data               # the site runs as nobody
docker compose up -d --build
```

**The dashboard** is never reachable from the internet. The `admin` container relays it
to `127.0.0.1:8090` on the server; share it with your tailnet only (not Funnel):

```sh
tailscale serve --bg --https=8443 http://127.0.0.1:8090
```

Then open `https://<machine>.<tailnet>.ts.net:8443/admin/`.

**Check after deploying:**

- `https://<your domain>/admin/` gives 404.
- A visit shows your real country and IP in the dashboard (not one address for everyone).
- From inside the site container, the internet, the home network and the host's ports
  can't be reached.

**Updating:** rebuild now and then (`docker compose build --pull && docker compose up -d`)
for Python and Debian fixes, and keep the pinned versions in `server/requirements.txt`
and `compose.yaml` current (`pip-audit -r server/requirements.txt` lists known holes).

**Other setups:** without Cloudflare, drop `CLOUDFLARE` from `compose.yaml`, set
`TRUSTED_PROXIES` to the number of proxies that append `X-Forwarded-For`, and get countries
from a GeoIP file: `scripts/update-geoip.sh data` once and then monthly (DB-IP's free country
database, CC BY 4.0: credit DB-IP with a link wherever its data is shown publicly).

Back up the `data/` folder, including `secret.key`. `stats.db` uses WAL mode, so copy it with
`sqlite3 data/stats.db ".backup backup.db"` rather than a plain file copy.

## The deer frames

- `public/frames/intro-*.webp`: the first 24 frames of the original GIF (40 ms each),
  lossless, identical to the source pixels.
- `public/frames/open-*.webp`: the 16 opening frames with the hole cut out (80 ms each,
  they match every second frame of the original), lossless.

The hole masks were checked against the original GIF, where Nokotan shows through the
hole: they match it to within the one antialiased edge pixel, and the area under the
deer (`HOLE` in `render.js`) is the exact bounding box of every hole pixel.
