"""Shikanoko GIF Maker server.

Serves the static site from public/, counts visits, stores creations and serves
the password protected /admin dashboard. GIFs themselves are made in the browser.

Configuration (environment variables):
  ADMIN_PASSWORD    required for /admin, the dashboard is off without it
  ADMIN_USER        login name for /admin (default: admin)
  DATA_DIR          where the database and creations live (default: ./data)
  CLOUDFLARE        1 when the site is only reachable through a Cloudflare Tunnel: visitor IP,
                    country and https come from Cloudflare's headers, and /admin is refused
                    for anything that came through Cloudflare
  TRUSTED_PROXIES   reverse proxies in front of this app that set X-Forwarded-For (default: 0),
                    for setups without Cloudflare
  GEOIP_DB          path to a country .mmdb file (default: DATA_DIR/country.mmdb, optional)
  MIN_FREE_MB       stop saving creations when the disk has less free space than this (default: 2048)
  OPERATOR_NAME     your name, shown in the privacy policy and terms
  CONTACT_EMAIL     contact address, shown in the privacy policy and terms
"""
import hashlib
import hmac
import html
import io
import json
import os
import re
import secrets
import shutil
import sqlite3
import sys
import threading
import time
from collections import defaultdict, deque
from datetime import datetime, timedelta
from pathlib import Path
from urllib.parse import urlsplit

from flask import Flask, Response, abort, g, jsonify, request, send_file, send_from_directory
from PIL import Image
from werkzeug.middleware.proxy_fix import ProxyFix

ROOT = Path(__file__).resolve().parent.parent
PUBLIC = ROOT / "public"
ADMIN = ROOT / "admin"
PAGES = ROOT / "pages"
DATA = Path(os.environ.get("DATA_DIR", ROOT / "data")).resolve()
CREATIONS = DATA / "creations"
DB_PATH = DATA / "stats.db"

ADMIN_USER = os.environ.get("ADMIN_USER", "admin")
ADMIN_PASSWORD = os.environ.get("ADMIN_PASSWORD", "")
if ADMIN_PASSWORD and len(ADMIN_PASSWORD) < 16:
    print("WARNING: ADMIN_PASSWORD is shorter than 16 characters, the dashboard stays off", file=sys.stderr, flush=True)
    ADMIN_PASSWORD = ""
CLOUDFLARE = os.environ.get("CLOUDFLARE") == "1"
MIN_FREE_BYTES = int(os.environ.get("MIN_FREE_MB", "2048")) * 1024 * 1024
OPERATOR_NAME = os.environ.get("OPERATOR_NAME", "").strip()
CONTACT_EMAIL = os.environ.get("CONTACT_EMAIL", "").strip()
if not (OPERATOR_NAME and CONTACT_EMAIL):
    print("WARNING: OPERATOR_NAME and CONTACT_EMAIL are not set, the privacy policy and terms are incomplete",
          file=sys.stderr, flush=True)

# The privacy policy promises this: IP addresses are wiped from all records after it.
IP_RETENTION_DAYS = 365

# Must match HOLE, HOLE_GRID_COLS, MAX_PIC_FRAMES and MAX_HOLD in public/render.js.
# A moving picture is a grid of HOLE-sized tiles (up to 4 columns); older creations are
# 1-column strips at LEGACY_HOLE_SIZE and stay readable everywhere.
HOLE_SIZE = (458, 703)
LEGACY_HOLE_SIZE = (173, 274)
HOLE_GRID_COLS = 4
MAX_PIC_FRAMES = 56
MAX_HOLD = 3000
SPEEDS = (0.5, 0.75, 1, 1.25, 1.5, 1.75, 2)
MAX_UPLOAD = 8 * 1024 * 1024
PREVIEW_GIFS_PER_HOUR = 200     # for the whole site: each animated link preview is built once
CREATIONS_PER_HOUR = 30         # per IP address
CREATIONS_PER_HOUR_ALL = 600    # for the whole site, so many addresses together can't fill the disk
LIKES_PER_HOUR = 120            # per IP address
REPORTS_PER_HOUR = 20           # per IP address
REPORT_REASONS = ("sexual", "hateful", "private", "other")  # must match REASONS in public/social.js
VISITS_LOGGED_PER_HOUR = 60     # per IP address, reloads past this are not written to the database

CREATIONS.mkdir(parents=True, exist_ok=True)
PREVIEWS = DATA / "previews"
PREVIEWS.mkdir(parents=True, exist_ok=True)

# A secret that never leaves the server, used to turn IP addresses into like codes.
SECRET_PATH = DATA / "secret.key"
if not SECRET_PATH.exists():
    SECRET_PATH.write_bytes(secrets.token_bytes(32))
    SECRET_PATH.chmod(0o600)
SECRET = SECRET_PATH.read_bytes()

app = Flask(__name__, static_folder=None)
app.config["MAX_CONTENT_LENGTH"] = MAX_UPLOAD


class CloudflareTunnel:
    """Takes the visitor's address from CF-Connecting-IP, which Cloudflare always sets itself
    and visitors can't forge. Only correct when nothing but the tunnel can reach the app."""

    def __init__(self, wsgi_app):
        self.wsgi_app = wsgi_app

    def __call__(self, environ, start_response):
        ip = environ.get("HTTP_CF_CONNECTING_IP", "").strip()
        environ["shikanoko.via_cloudflare"] = bool(ip)
        if ip:
            environ["REMOTE_ADDR"] = ip
            environ["wsgi.url_scheme"] = "https"
        return self.wsgi_app(environ, start_response)


if CLOUDFLARE:
    app.wsgi_app = CloudflareTunnel(app.wsgi_app)
else:
    proxies = int(os.environ.get("TRUSTED_PROXIES", "0"))
    if proxies:
        # the Host header is never taken from proxies: it ends up in share links
        app.wsgi_app = ProxyFix(app.wsgi_app, x_for=proxies, x_proto=proxies)

# ---------- database ----------

SCHEMA = """
CREATE TABLE IF NOT EXISTS visits (
    id INTEGER PRIMARY KEY,
    ts INTEGER NOT NULL,
    day TEXT NOT NULL,
    visitor TEXT NOT NULL,
    ip TEXT NOT NULL DEFAULT '',
    country TEXT NOT NULL,
    referrer TEXT NOT NULL,
    browser TEXT NOT NULL,
    os TEXT NOT NULL,
    device TEXT NOT NULL,
    bot INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS visits_day ON visits (day);
CREATE TABLE IF NOT EXISTS creations (
    id INTEGER PRIMARY KEY,
    ts INTEGER NOT NULL,
    day TEXT NOT NULL,
    visitor TEXT NOT NULL,
    ip TEXT NOT NULL DEFAULT '',
    country TEXT NOT NULL,
    intro INTEGER NOT NULL,
    public INTEGER NOT NULL DEFAULT 0,
    hold INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS creations_day ON creations (day);
CREATE TABLE IF NOT EXISTS likes (
    creation_id INTEGER NOT NULL,
    voter TEXT NOT NULL,
    ts INTEGER NOT NULL,
    PRIMARY KEY (creation_id, voter)
);
CREATE TABLE IF NOT EXISTS reports (
    creation_id INTEGER NOT NULL,
    reporter TEXT NOT NULL,
    reason TEXT NOT NULL,
    ts INTEGER NOT NULL,
    PRIMARY KEY (creation_id, reporter)
);
CREATE TABLE IF NOT EXISTS salts (
    day TEXT PRIMARY KEY,
    salt BLOB NOT NULL
);
"""


def db():
    if "db" not in g:
        g.db = sqlite3.connect(DB_PATH, timeout=10)
        g.db.row_factory = sqlite3.Row
    return g.db


@app.teardown_appcontext
def close_db(_exc):
    conn = g.pop("db", None)
    if conn is not None:
        conn.close()


with sqlite3.connect(DB_PATH) as conn:
    conn.execute("PRAGMA journal_mode=WAL")
    conn.executescript(SCHEMA)
    # databases created before IPs were stored get the column added
    for table in ("visits", "creations"):
        if "ip" not in [r[1] for r in conn.execute(f"PRAGMA table_info({table})")]:
            conn.execute(f"ALTER TABLE {table} ADD COLUMN ip TEXT NOT NULL DEFAULT ''")
    if "public" not in [r[1] for r in conn.execute("PRAGMA table_info(creations)")]:
        conn.execute("ALTER TABLE creations ADD COLUMN public INTEGER NOT NULL DEFAULT 0")
    cols = [r[1] for r in conn.execute("PRAGMA table_info(creations)")]
    if "likes" not in cols:
        conn.execute("ALTER TABLE creations ADD COLUMN likes INTEGER NOT NULL DEFAULT 0")
    if "owner_key" not in cols:
        conn.execute("ALTER TABLE creations ADD COLUMN owner_key TEXT NOT NULL DEFAULT ''")
    if "speed" not in cols:
        conn.execute("ALTER TABLE creations ADD COLUMN speed REAL NOT NULL DEFAULT 1")
    if "boomerang" not in cols:
        conn.execute("ALTER TABLE creations ADD COLUMN boomerang INTEGER NOT NULL DEFAULT 0")
    if "frames" not in cols:
        conn.execute("ALTER TABLE creations ADD COLUMN frames INTEGER NOT NULL DEFAULT 0")
    conn.execute("CREATE INDEX IF NOT EXISTS creations_public ON creations (public, id)")
    conn.execute("CREATE INDEX IF NOT EXISTS creations_top ON creations (public, likes, id)")

# ---------- visitor info ----------

geo = None
geo_path = Path(os.environ.get("GEOIP_DB", DATA / "country.mmdb"))
if geo_path.exists():
    try:
        import maxminddb

        geo = maxminddb.open_database(str(geo_path))
    except Exception as e:  # a broken file should not take the site down
        print(f"GeoIP database not loaded: {e}")

BOT_RE = re.compile(r"bot|crawl|spider|slurp|preview|fetch|monitor|curl|wget|python|headless|scan|http", re.I)


def today():
    return datetime.now().strftime("%Y-%m-%d")


def daily_salt(day):
    """A random salt per day, used to count unique visitors per day."""
    conn = db()
    row = conn.execute("SELECT salt FROM salts WHERE day = ?", (day,)).fetchone()
    if row:
        return row["salt"]
    salt = secrets.token_bytes(32)
    conn.execute("INSERT OR IGNORE INTO salts (day, salt) VALUES (?, ?)", (day, salt))
    conn.execute("DELETE FROM salts WHERE day < ?", (day,))
    conn.commit()
    return conn.execute("SELECT salt FROM salts WHERE day = ?", (day,)).fetchone()["salt"]


def visitor_id(day):
    ip = request.remote_addr or ""
    ua = request.headers.get("User-Agent", "")
    return hashlib.sha256(daily_salt(day) + f"{ip}|{ua}".encode()).hexdigest()[:16]


def country():
    if CLOUDFLARE and request.environ.get("shikanoko.via_cloudflare"):
        cc = request.headers.get("CF-IPCountry", "")
        if re.fullmatch(r"[A-Z]{2}", cc):
            return cc
    if geo and request.remote_addr:
        try:
            rec = geo.get(request.remote_addr)
            cc = (rec or {}).get("country", {}).get("iso_code")
            if cc:
                return cc
        except ValueError:
            pass
    return "??"


def referrer_host(ref):
    if not ref:
        return ""
    host = (urlsplit(ref).hostname or "").lower()
    if host.startswith("www."):
        host = host[4:]
    own = (request.host or "").split(":")[0].lower()
    return "" if host in ("", own, "www." + own) else host[:100]


def parse_ua(ua):
    if re.search(r"Edg/", ua):
        browser = "Edge"
    elif re.search(r"OPR/|Opera", ua):
        browser = "Opera"
    elif "SamsungBrowser" in ua:
        browser = "Samsung Internet"
    elif re.search(r"Firefox/|FxiOS", ua):
        browser = "Firefox"
    elif re.search(r"Chrome/|CriOS", ua):
        browser = "Chrome"
    elif "Safari/" in ua:
        browser = "Safari"
    else:
        browser = "Other"
    if re.search(r"iPhone|iPad|iPod", ua):
        os_name = "iOS"
    elif "Android" in ua:
        os_name = "Android"
    elif "Windows" in ua:
        os_name = "Windows"
    elif "CrOS" in ua:
        os_name = "ChromeOS"
    elif "Mac OS X" in ua:
        os_name = "macOS"
    elif "Linux" in ua:
        os_name = "Linux"
    else:
        os_name = "Other"
    if re.search(r"iPad|Tablet", ua) or (os_name == "Android" and "Mobile" not in ua):
        device = "Tablet"
    elif re.search(r"Mobi|iPhone|iPod", ua):
        device = "Phone"
    else:
        device = "Desktop"
    return browser, os_name, device


last_purge = 0.0
purge_lock = threading.Lock()


def purge_old_ips():
    """Blank out IP addresses older than IP_RETENTION_DAYS, at most once an hour."""
    global last_purge
    now = time.time()
    with purge_lock:
        if now - last_purge < 3600:
            return
        last_purge = now
    cutoff = int(now - IP_RETENTION_DAYS * 86400)
    conn = db()
    for table in ("visits", "creations"):
        conn.execute(f"UPDATE {table} SET ip = '' WHERE ts < ? AND ip != ''", (cutoff,))
    conn.commit()


def log_visit(referrer):
    if rate_limited("visit:" + (request.remote_addr or ""), VISITS_LOGGED_PER_HOUR):
        return
    try:
        purge_old_ips()
        ua = request.headers.get("User-Agent", "")
        day = today()
        browser, os_name, device = parse_ua(ua)
        conn = db()
        conn.execute(
            "INSERT INTO visits (ts, day, visitor, ip, country, referrer, browser, os, device, bot)"
            " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (int(time.time()), day, visitor_id(day), request.remote_addr or "", country(), referrer_host(referrer),
             browser, os_name, device, 0),  # bots aren't stored at all; the column is from before
        )
        conn.commit()
    except sqlite3.Error as e:  # stats must never break the page
        print(f"visit not logged: {e}")


# ---------- public site ----------

@app.after_request
def headers(resp):
    resp.headers.setdefault("X-Content-Type-Options", "nosniff")
    resp.headers.setdefault("Referrer-Policy", "strict-origin-when-cross-origin")
    resp.headers.setdefault("X-Frame-Options", "DENY")
    resp.headers.setdefault("Cross-Origin-Opener-Policy", "same-origin")
    resp.headers.setdefault("Cross-Origin-Resource-Policy", "same-origin")
    resp.headers.setdefault("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=(), usb=()")
    return resp


@app.get("/")
def index():
    resp = send_from_directory(PUBLIC, "index.html")
    resp.headers["Cache-Control"] = "no-cache"
    return resp


@app.post("/api/visit")
def visit():
    """Counts a visit to the main page. Sent by the page's own script, so scanners that only fetch
    the HTML (most of them, pretending to be browsers) never count. Bots that run scripts and
    say so in their user agent are dropped without a trace."""
    ua = request.headers.get("User-Agent", "")
    if same_origin() and ua and not BOT_RE.search(ua):
        log_visit(str((request.get_json(silent=True) or {}).get("referrer", ""))[:500])
    return Response(status=204)


def legal_page(name):
    text = (PAGES / f"{name}.html").read_text(encoding="utf-8")
    email = html.escape(CONTACT_EMAIL or "(contact address not set yet)")
    link = f'<a href="mailto:{email}">{email}</a>' if CONTACT_EMAIL else email
    text = (text.replace("{{OPERATOR_NAME}}", html.escape(OPERATOR_NAME or "the site operator"))
                .replace("{{CONTACT_EMAIL}}", link))
    return Response(text, mimetype="text/html", headers={"Cache-Control": "no-cache"})


@app.get("/privacy")
def privacy():
    return legal_page("privacy")


@app.get("/terms")
def terms():
    return legal_page("terms")


@app.get("/<path:name>")
def static_file(name):
    resp = send_from_directory(PUBLIC, name)
    # the frames never change, everything else is revalidated
    resp.headers["Cache-Control"] = "public, max-age=604800" if name.startswith("frames/") else "no-cache"
    return resp


recent = defaultdict(deque)
recent_lock = threading.Lock()


def rate_limited(key, limit, window=3600):
    now = time.time()
    with recent_lock:
        q = recent[key]
        while q and q[0] < now - window:
            q.popleft()
        if len(q) >= limit:
            return True
        q.append(now)
        if len(recent) > 10000:  # forget idle keys now and then
            for k in [k for k, v in recent.items() if not v or v[-1] < now - window]:
                del recent[k]
        return False


@app.post("/api/creations")
def save_creation():
    day = today()
    visitor = visitor_id(day)
    # by address, not by visitor code: the code includes the browser name, which anyone can change
    if (rate_limited("create:" + (request.remote_addr or ""), CREATIONS_PER_HOUR)
            or rate_limited("create:all", CREATIONS_PER_HOUR_ALL)):
        return jsonify(error="too many"), 429
    if shutil.disk_usage(DATA).free < MIN_FREE_BYTES:
        print("creation refused: disk almost full", file=sys.stderr, flush=True)
        return jsonify(error="full"), 503
    upload = request.files.get("image")
    try:
        settings = json.loads(request.form.get("settings", "{}"))
        intro = bool(settings.get("intro", True))
        public = settings.get("public") is True
        hold = int(settings.get("hold", 0))
        speed = float(settings.get("speed", 1))
        boomerang = settings.get("boomerang") is True
        req_frames = int(settings.get("frames", 0))
    except (ValueError, TypeError, AttributeError):
        return jsonify(error="bad settings"), 400
    if not upload or not 0 <= hold <= MAX_HOLD or speed not in SPEEDS or req_frames < 0:
        return jsonify(error="bad request"), 400
    try:
        # only the PNG and WebP readers ever see the upload, no other image parser in Pillow
        img = Image.open(upload.stream, formats=("PNG", "WEBP"))
        w, h = img.size
        if getattr(img, "n_frames", 1) != 1:
            return jsonify(error="bad image"), 400
        if w % HOLE_SIZE[0] == 0 and h % HOLE_SIZE[1] == 0 and 1 <= w // HOLE_SIZE[0] <= HOLE_GRID_COLS and h >= HOLE_SIZE[1]:
            cols = w // HOLE_SIZE[0]
            rows = h // HOLE_SIZE[1]
            slots = cols * rows
            frames = req_frames or slots
            if not (1 <= frames <= MAX_PIC_FRAMES and cols == min(frames, HOLE_GRID_COLS) and slots - cols < frames <= slots):
                return jsonify(error="bad image"), 400
        elif w == LEGACY_HOLE_SIZE[0] and h % LEGACY_HOLE_SIZE[1] == 0 and 1 <= h // LEGACY_HOLE_SIZE[1] <= MAX_PIC_FRAMES:
            frames = h // LEGACY_HOLE_SIZE[1]
        else:
            return jsonify(error="bad image"), 400
        img = img.convert("RGBA")
        # keep the alpha only when something is see-through (a transparent background)
        if img.getextrema()[3][0] == 255:
            img = img.convert("RGB")
    except Exception:
        return jsonify(error="bad image"), 400

    # only the browser that made it gets this key, it lets them take it out of the gallery
    key = secrets.token_urlsafe(24)
    conn = db()
    cur = conn.execute(
        "INSERT INTO creations (ts, day, visitor, ip, country, intro, hold, speed, boomerang, frames, public, owner_key)"
        " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (int(time.time()), day, visitor, request.remote_addr or "", country(), int(intro), hold, speed,
         int(boomerang), frames, int(public), hashlib.sha256(key.encode()).hexdigest()),
    )
    # re-encoded by us, so nothing the visitor sent is stored as-is
    buf = io.BytesIO()
    if frames == 1:
        img.save(buf, "WEBP", lossless=True, method=4)
    else:  # a moving picture: lossless would be several MB
        img.save(buf, "WEBP", quality=88, method=4)
    (CREATIONS / f"{cur.lastrowid}.webp").write_bytes(buf.getvalue())
    conn.commit()
    return jsonify(ok=True, id=cur.lastrowid, public=public, key=key), 201


def same_origin():
    origin = request.headers.get("Origin")
    return bool(origin) and urlsplit(origin).netloc == request.host


@app.post("/api/creations/<int:cid>/unpublish")
def unpublish(cid):
    key = str((request.get_json(silent=True) or {}).get("key", ""))
    conn = db()
    row = conn.execute("SELECT owner_key FROM creations WHERE id = ?", (cid,)).fetchone()
    if not row or not row["owner_key"] or not key or not hmac.compare_digest(
            row["owner_key"], hashlib.sha256(key.encode()).hexdigest()):
        return jsonify(error="not allowed"), 403
    conn.execute("UPDATE creations SET public = 0 WHERE id = ?", (cid,))
    conn.execute("DELETE FROM reports WHERE creation_id = ?", (cid,))  # out of the gallery: dealt with
    conn.commit()
    return jsonify(ok=True, public=False)


def voter_code():
    """Same code for the same IP address, every time. One like per creation per code."""
    return hmac.new(SECRET, (request.remote_addr or "").encode(), hashlib.sha256).hexdigest()[:32]


@app.post("/api/creations/<int:cid>/like")
def toggle_like(cid):
    ua = request.headers.get("User-Agent", "")
    if not same_origin() or not ua or BOT_RE.search(ua):
        return jsonify(error="not allowed"), 403
    voter = voter_code()
    if rate_limited("like:" + voter, LIKES_PER_HOUR):
        return jsonify(error="too many"), 429
    conn = db()
    if not conn.execute("SELECT 1 FROM creations WHERE id = ? AND public = 1", (cid,)).fetchone():
        return jsonify(error="not found"), 404
    # liking twice takes the like back, so repeating a request can never add up
    cur = conn.execute("DELETE FROM likes WHERE creation_id = ? AND voter = ?", (cid, voter))
    liked = cur.rowcount == 0
    if liked:
        conn.execute("INSERT INTO likes (creation_id, voter, ts) VALUES (?, ?, ?)", (cid, voter, int(time.time())))
    conn.execute("UPDATE creations SET likes = (SELECT COUNT(*) FROM likes WHERE creation_id = ?) WHERE id = ?",
                 (cid, cid))
    conn.commit()
    likes = conn.execute("SELECT likes FROM creations WHERE id = ?", (cid,)).fetchone()["likes"]
    return jsonify(liked=liked, likes=likes)


@app.post("/api/creations/<int:cid>/report")
def report(cid):
    ua = request.headers.get("User-Agent", "")
    if not same_origin() or not ua or BOT_RE.search(ua):
        return jsonify(error="not allowed"), 403
    reason = (request.get_json(silent=True) or {}).get("reason")
    if reason not in REPORT_REASONS:
        return jsonify(error="bad reason"), 400
    reporter = voter_code()
    if rate_limited("report:" + reporter, REPORTS_PER_HOUR):
        return jsonify(error="too many"), 429
    conn = db()
    if not conn.execute("SELECT 1 FROM creations WHERE id = ? AND public = 1", (cid,)).fetchone():
        return jsonify(error="not found"), 404
    # one report per address and creation: reporting again only changes the reason
    conn.execute("INSERT OR REPLACE INTO reports (creation_id, reporter, reason, ts) VALUES (?, ?, ?, ?)",
                 (cid, reporter, reason, int(time.time())))
    conn.commit()
    return jsonify(reported=True)


# ---------- public gallery ----------

@app.get("/gallery")
def gallery_page():
    resp = send_from_directory(PUBLIC, "gallery.html")
    resp.headers["Cache-Control"] = "no-cache"
    return resp


@app.get("/api/gallery")
def gallery_list():
    # only what the gallery needs: never IP, country or visitor codes
    limit = max(1, min(request.args.get("limit", 36, type=int), 100))
    fields = ("SELECT id, ts, intro, hold, speed, boomerang, frames, likes,"
              " EXISTS (SELECT 1 FROM likes WHERE creation_id = creations.id AND voter = :v) AS liked,"
              " EXISTS (SELECT 1 FROM reports WHERE creation_id = creations.id AND reporter = :v) AS reported"
              " FROM creations WHERE public = 1")
    voter = voter_code()
    if request.args.get("sort") == "top":
        offset = max(0, min(request.args.get("offset", 0, type=int), 100_000))
        rows = db().execute(fields + " ORDER BY likes DESC, id DESC LIMIT :limit OFFSET :offset",
                            {"v": voter, "limit": limit, "offset": offset}).fetchall()
    else:
        before = request.args.get("before", type=int) or 2**62
        rows = db().execute(fields + " AND id < :before ORDER BY id DESC LIMIT :limit",
                            {"v": voter, "before": before, "limit": limit}).fetchall()
    total = db().execute("SELECT COUNT(*) FROM creations WHERE public = 1").fetchone()[0]
    return jsonify(creations=[dict(r) for r in rows], total=total)


@app.get("/api/gallery/<int:cid>")
def gallery_one(cid):
    row = db().execute(
        "SELECT id, ts, intro, hold, speed, boomerang, frames, likes,"
        " EXISTS (SELECT 1 FROM likes WHERE creation_id = creations.id AND voter = :v) AS liked,"
        " EXISTS (SELECT 1 FROM reports WHERE creation_id = creations.id AND reporter = :v) AS reported"
        " FROM creations WHERE id = :id AND public = 1", {"v": voter_code(), "id": cid}).fetchone()
    if not row:
        abort(404)
    return jsonify(dict(row))


@app.get("/api/gallery/random")
def gallery_random():
    row = db().execute("SELECT id FROM creations WHERE public = 1 ORDER BY RANDOM() LIMIT 1").fetchone()
    if not row:
        abort(404)
    return gallery_one(row["id"])


def public_creation(cid):
    row = db().execute("SELECT id, ts, intro, hold, speed, boomerang, frames FROM creations WHERE id = ? AND public = 1",
                       (cid,)).fetchone()
    if not row or not (CREATIONS / f"{cid}.webp").exists():
        abort(404)
    return row


@app.get("/g/<int:cid>")
def share_page(cid):
    row = public_creation(cid)
    base = request.url_root.rstrip("/")
    text = (PAGES / "creation.html").read_text(encoding="utf-8")
    # Discord plays an animated GIF in its link preview; other apps get the crisp 720p still
    discord = "Discordbot" in request.headers.get("User-Agent", "")
    ext = "gif" if discord else "jpg"
    img_w, img_h = PREVIEW_GIF_SIZE if discord else (1280, 720)
    for k, v in {"ID": str(row["id"]), "PAGE_URL": f"{base}/g/{row['id']}",
                 "IMAGE_URL": f"{base}/g/{row['id']}.{ext}",
                 "IMAGE_W": str(img_w), "IMAGE_H": str(img_h)}.items():
        text = text.replace("{{" + k + "}}", html.escape(v))
    return Response(text, mimetype="text/html", headers={"Cache-Control": "no-cache"})


# ---------- link previews ----------

# A copy of timeline() in public/render.js, for previews made here: (frame name, open, delay, pic).
INTRO_COUNT, INTRO_DELAY, OPEN_COUNT, OPEN_DELAY = 24, 40, 16, 80
PIC_TICK = OPEN_DELAY
HOLE_AT = (413, 17)
PREVIEW_GIF_SIZE = (640, 360)


def timeline(intro, hold, speed, boomerang, pics):
    out = []
    pic = 0

    def shut(i):
        out.append((f"intro-{i:02d}", False, INTRO_DELAY, 0))

    def opened(i, delay):
        nonlocal pic
        out.append((f"open-{i:02d}", True, delay, pic))
        pic += 1

    if intro:
        for i in range(INTRO_COUNT):
            shut(i)
    for i in range(OPEN_COUNT):
        opened(i, OPEN_DELAY + (hold if i == OPEN_COUNT - 1 and pics == 1 else 0))
    if pics > 1 and hold > 0:
        steps = -(-hold // PIC_TICK)
        for j in range(steps):
            opened(OPEN_COUNT - 1, PIC_TICK if j < steps - 1 else hold - PIC_TICK * (steps - 1))
    if boomerang:
        for i in range(OPEN_COUNT - 2, -1 if intro else 0, -1):
            opened(i, OPEN_DELAY)
        if intro:
            for i in range(INTRO_COUNT - 1, 0, -1):
                shut(i)
    # Math.round in JavaScript rounds halves up, so the same here (Python's round() would not)
    return [(f, o, max(20, int(d / speed / 10 + 0.5) * 10), p) for f, o, d, p in out]


deer_cache = {}
preview_lock = threading.Lock()  # one GIF at a time: each takes a few seconds and ~50 MB


def deer(name):
    if name not in deer_cache:
        deer_cache[name] = Image.open(PUBLIC / "frames" / f"{name}.webp").convert("RGBA")
    return deer_cache[name]


def picture_frames(cid, count=0):
    strip = Image.open(CREATIONS / f"{cid}.webp").convert("RGBA")
    if strip.width == LEGACY_HOLE_SIZE[0] and strip.height % LEGACY_HOLE_SIZE[1] == 0:
        lw, lh = LEGACY_HOLE_SIZE
        n = max(1, strip.height // lh)
        if count > 0:
            n = min(n, count)
        return [strip.crop((0, i * lh, lw, (i + 1) * lh)).resize(HOLE_SIZE, Image.LANCZOS) for i in range(n)]
    tw, th = HOLE_SIZE
    cols = max(1, strip.width // tw)
    rows = max(1, strip.height // th)
    n = min(count, cols * rows) if count > 0 else cols * rows
    return [strip.crop(((i % cols) * tw, (i // cols) * th, ((i % cols) + 1) * tw, ((i // cols) + 1) * th))
            for i in range(max(1, n))]


def composite(name, opened, pic):
    # previews can't be see-through: a transparent background shows as black
    out = Image.new("RGBA", deer(name).size, (0, 0, 0, 255))
    if opened:
        out.alpha_composite(pic, HOLE_AT)
    out.alpha_composite(deer(name))
    return out.convert("RGB")


def write_preview(path, save):
    tmp = path.with_suffix(f".{secrets.token_hex(4)}.tmp")
    save(tmp)
    tmp.replace(path)


@app.get("/g/<int:cid>.jpg")
def share_preview(cid):
    """The fully open frame as a still picture, for link previews in chat apps."""
    row = public_creation(cid)
    path = PREVIEWS / f"{cid}.jpg"
    if not path.exists():
        pics = picture_frames(cid, row["frames"])
        still = composite(f"open-{OPEN_COUNT - 1:02d}", True, pics[(OPEN_COUNT - 1) % len(pics)])
        write_preview(path, lambda tmp: still.save(tmp, "JPEG", quality=90))
    resp = send_file(path, mimetype="image/jpeg")
    resp.headers["Cache-Control"] = "public, max-age=600"
    return resp


@app.get("/g/<int:cid>.gif")
def share_preview_gif(cid):
    """The whole animation, for chat apps that play GIFs in link previews (Discord). Built here
    from the stored picture and the deer frames, never taken from a visitor."""
    row = public_creation(cid)
    path = PREVIEWS / f"{cid}.gif"
    if not path.exists():
        with preview_lock:
            if not path.exists():
                if rate_limited("preview:all", PREVIEW_GIFS_PER_HOUR):
                    abort(429)
                pics = picture_frames(cid, row["frames"])
                items = timeline(bool(row["intro"]), row["hold"], row["speed"], bool(row["boomerang"]), len(pics))
                frames = [composite(name, opened, pics[pic % len(pics)]).resize(PREVIEW_GIF_SIZE, Image.LANCZOS)
                          for name, opened, _, pic in items]
                write_preview(path, lambda tmp: frames[0].save(
                    tmp, "GIF", save_all=True, append_images=frames[1:],
                    duration=[d for _, _, d, _ in items], loop=0))
    resp = send_file(path, mimetype="image/gif")
    resp.headers["Cache-Control"] = "public, max-age=600"
    return resp


@app.get("/gallery/<int:cid>.webp")
def gallery_image(cid):
    row = db().execute("SELECT public FROM creations WHERE id = ?", (cid,)).fetchone()
    path = CREATIONS / f"{cid}.webp"
    if not row or not row["public"] or not path.exists():
        abort(404)
    resp = send_file(path, mimetype="image/webp")
    # short, so a creation hidden or deleted by the admin disappears from caches soon
    resp.headers["Cache-Control"] = "public, max-age=600"
    return resp


# ---------- admin ----------

failed_logins = defaultdict(deque)


def require_admin():
    # behind Cloudflare the dashboard is only reachable from inside the tailnet, never the internet
    if not ADMIN_PASSWORD or request.environ.get("shikanoko.via_cloudflare"):
        abort(404)
    ip = request.remote_addr or ""
    now = time.time()
    q = failed_logins[ip]
    while q and q[0] < now - 600:
        q.popleft()
    if len(q) >= 10:
        abort(429)
    if len(failed_logins) > 1000:  # forget old failures now and then
        for k in [k for k, v in failed_logins.items() if not v or v[-1] < now - 600]:
            del failed_logins[k]
    auth = request.authorization
    if (auth and auth.type == "basic"
            and hmac.compare_digest((auth.username or "").encode(), ADMIN_USER.encode())
            and hmac.compare_digest((auth.password or "").encode(), ADMIN_PASSWORD.encode())):
        return
    if auth:
        q.append(now)
    abort(Response("Login required", 401, {"WWW-Authenticate": 'Basic realm="Shikanoko admin", charset="UTF-8"'}))


@app.before_request
def guard_admin():
    if request.path == "/admin" or request.path.startswith("/admin/"):
        require_admin()
        if request.method not in ("GET", "HEAD"):
            if not same_origin():
                abort(403)


@app.after_request
def no_store_admin(resp):
    if request.path.startswith("/admin"):
        resp.headers["Cache-Control"] = "private, no-store"
    return resp


@app.get("/admin")
def admin_redirect():
    return Response(status=308, headers={"Location": "/admin/"})


@app.get("/admin/")
def admin_index():
    return send_from_directory(ADMIN, "index.html")


@app.get("/admin/<name>")
def admin_static(name):
    return send_from_directory(ADMIN, name)


@app.get("/admin/creations/<int:cid>.webp")
def admin_creation_image(cid):
    path = CREATIONS / f"{cid}.webp"
    if not path.exists():
        abort(404)
    return send_file(path, mimetype="image/webp")


@app.delete("/admin/api/creations/<int:cid>")
def admin_delete_creation(cid):
    conn = db()
    conn.execute("DELETE FROM creations WHERE id = ?", (cid,))
    conn.execute("DELETE FROM likes WHERE creation_id = ?", (cid,))
    conn.execute("DELETE FROM reports WHERE creation_id = ?", (cid,))
    conn.commit()
    (CREATIONS / f"{cid}.webp").unlink(missing_ok=True)
    (PREVIEWS / f"{cid}.jpg").unlink(missing_ok=True)
    (PREVIEWS / f"{cid}.gif").unlink(missing_ok=True)
    return jsonify(ok=True)


@app.post("/admin/api/creations/<int:cid>/public")
def admin_set_public(cid):
    public = (request.get_json(silent=True) or {}).get("public") is True
    conn = db()
    conn.execute("UPDATE creations SET public = ? WHERE id = ?", (int(public), cid))
    if not public:  # hidden: the reports are dealt with, and the privacy policy says they then go
        conn.execute("DELETE FROM reports WHERE creation_id = ?", (cid,))
    conn.commit()
    return jsonify(ok=True, public=public)


ADMIN_FIELDS = ("SELECT id, ts, country, intro, hold, speed, boomerang, frames, public, likes,"
                " (SELECT COUNT(*) FROM reports WHERE creation_id = creations.id) AS reports,"
                " (SELECT group_concat(reason) FROM reports WHERE creation_id = creations.id) AS reasons"
                " FROM creations")


@app.get("/admin/api/creations")
def admin_creations():
    before = request.args.get("before", type=int) or 2**62
    limit = min(request.args.get("limit", 48, type=int), 200)
    rows = db().execute(ADMIN_FIELDS + " WHERE id < ? ORDER BY id DESC LIMIT ?", (before, limit)).fetchall()
    return jsonify(creations=[dict(r) for r in rows])


@app.get("/admin/api/reported")
def admin_reported():
    rows = db().execute(
        ADMIN_FIELDS + " WHERE public = 1 AND id IN (SELECT creation_id FROM reports)"
        " ORDER BY reports DESC, id DESC LIMIT 200").fetchall()
    return jsonify(creations=[dict(r) for r in rows])


@app.delete("/admin/api/creations/<int:cid>/reports")
def admin_dismiss_reports(cid):
    conn = db()
    conn.execute("DELETE FROM reports WHERE creation_id = ?", (cid,))
    conn.commit()
    return jsonify(ok=True)


def top(conn, column, start, limit=8):
    rows = conn.execute(
        f"SELECT {column} AS name, COUNT(*) AS views, COUNT(DISTINCT day || visitor) AS visitors"
        f" FROM visits WHERE day >= ? AND bot = 0 AND {column} != ''"
        f" GROUP BY {column} ORDER BY visitors DESC, views DESC LIMIT ?",
        (start, limit),
    ).fetchall()
    return [dict(r) for r in rows]


@app.get("/admin/api/stats")
def admin_stats():
    days = max(1, min(request.args.get("days", 30, type=int), 3650))
    now = datetime.now()
    conn = db()
    # never further back than the first day anything happened: days before the site existed are no data
    first = conn.execute("SELECT MIN(day) FROM (SELECT MIN(day) AS day FROM visits"
                         " UNION ALL SELECT MIN(day) FROM creations)").fetchone()[0]
    if first:
        since_first = (now.date() - datetime.strptime(first, "%Y-%m-%d").date()).days + 1
        days = max(1, min(days, since_first))
    start = (now - timedelta(days=days - 1)).strftime("%Y-%m-%d")

    daily = {}
    for i in range(days):
        d = (now - timedelta(days=days - 1 - i)).strftime("%Y-%m-%d")
        daily[d] = {"day": d, "views": 0, "visitors": 0, "creations": 0}
    for r in conn.execute(
        "SELECT day, COUNT(*) AS views, COUNT(DISTINCT visitor) AS visitors"
        " FROM visits WHERE day >= ? AND bot = 0 GROUP BY day", (start,)
    ):
        if r["day"] in daily:  # anything outside the range (bad clock, odd rows) is skipped
            daily[r["day"]].update(views=r["views"], visitors=r["visitors"])
    for r in conn.execute("SELECT day, COUNT(*) AS n FROM creations WHERE day >= ? GROUP BY day", (start,)):
        if r["day"] in daily:
            daily[r["day"]]["creations"] = r["n"]

    rows = list(daily.values())
    totals = {
        "views": sum(r["views"] for r in rows),
        "visitors": sum(r["visitors"] for r in rows),
        "creations": sum(r["creations"] for r in rows),
        "all_time_views": conn.execute("SELECT COUNT(*) FROM visits WHERE bot = 0").fetchone()[0],
        "all_time_creations": conn.execute("SELECT COUNT(*) FROM creations").fetchone()[0],
    }
    return jsonify(
        days=days,
        totals=totals,
        daily=rows,
        countries=top(conn, "country", start),
        referrers=top(conn, "referrer", start),
        browsers=top(conn, "browser", start),
        systems=top(conn, "os", start),
        devices=top(conn, "device", start),
    )


if __name__ == "__main__":
    app.run(host="127.0.0.1", port=8000, debug=False)
