from __future__ import annotations

import json
import logging
import math
import re
import sqlite3
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Optional
from urllib.parse import urlparse


log = logging.getLogger("piscope.settings")

# Cap value sizes so a single setting can't blow up memory or the DB.
_MAX_VALUE_BYTES = 256 * 1024

# In-memory cache of the full settings dict (with defaults merged). Refreshed on every
# writer (`set_many`/`set_one`) so readers don't hit the DB on every poll cycle.
_CACHE: Optional[dict[str, Any]] = None
_CACHE_VERSION = 0   # bumped on every write so callers can invalidate any derived state


DB_PATH = Path(__file__).resolve().parent.parent.parent / "piscope.db"


DEFAULTS: dict[str, Any] = {
    "tar1090_base_url": "",                # blank → use adsb.lol global mode
    "poll_interval": 2,
    "trail_length": 30,
    "show_ground": True,
    # Theme id (a [data-theme] block in static/themes.css). "midnight" since 1.8.0;
    # installs that never chose a theme pick it up, anyone who picked one keeps theirs.
    "theme": "midnight",
    "map_style": "automatic",
    "range_rings_enabled": True,
    "range_rings_nm": "50,100,150,200",
    "antenna_range_nm": 200,
    "fa_api_key": "",
    "fa_monthly_limit_cents": 500,
    "watchlist": "",
    "notify_military": True,
    "notify_emergency": True,
    "notify_watchlist": True,
    "receiver_lat": None,
    "receiver_lon": None,
    "feed_mode": "global",                 # "local" or "global"
    "global_center_lat": 51.5,             # London — a busy default; user should override.
    "global_center_lon": -0.1,
    "global_radius_nm": 250,
    "always_show_labels": False,
    "openaip_api_key": "",
    "openaip_overlay_enabled": False,
    # Audio alerts
    "audio_alerts_enabled": False,
    "audio_directional": True,
    # Follow mode
    "follow_selected": False,
    # Replay
    "replay_retention_minutes": 60,
    # Multi-feed: JSON array of {name, url, type} (type = "tar1090" only for now)
    "extra_feeds_json": "[]",
    # Some upstream APIs (planespotters at least) now reject User-Agents that don't include a
    # contact URL or email. The default points at the project page; users should override it
    # via Settings → General once they have their own deployment so unknown traffic doesn't
    # get blamed on this repo.
    "contact_url": "https://github.com/ajacks-595/piscope-radar",
    # Overlay toggles
    "weather_overlay_enabled": False,
    "day_night_enabled": False,
    # Webhook endpoints: list of {kind: "discord"|"slack"|"ntfy"|"generic", url, types: ["emergency","military","watchlist"]}
    "webhooks_json": "[]",
    # Saved views (camera positions): list of {name, lat, lon, zoom}
    "saved_views_json": "[]",
    # Trail colouring: "single" (theme accent) | "altitude" (band-colour gradient) | "speed"
    "trail_colour_mode": "single",
    # Whether trails should fade towards the tail (CPU-cheap; opacity per segment)
    "trail_fade": True,
    # Daily DB snapshot — disk path; empty disables.
    "daily_backup_dir": "",
    # Map label rendering: "off" / "callsign" / "full" (tar1090-style block).
    "map_label_mode": "off",
    # In "full" mode, labels are hidden below this zoom to reduce clutter.
    "label_full_min_zoom": 8,
    # How often to persist a snapshot row to feed_snapshots. 1 = every poll. Higher values
    # reduce SQLite write pressure on slow storage (SD cards). Default 5 = every 10 s at
    # the default 2 s poll interval.
    "snapshot_every_n_polls": 5,
    # Receiver-health watchdog: if every feed has been failing continuously for this many
    # minutes, fire a `feed_down` webhook (and a `feed_recovered` webhook when it comes back).
    # 0 disables the watchdog entirely. Useful for "is my Pi still alive?" Discord alerts.
    "watchdog_outage_minutes": 5,
    # ---- AI explain (iteration 5) ----
    # Ollama (or any compatible) server URL. Empty disables AI explanations entirely; the
    # frontend's "Explain this aircraft" button hides itself when this is blank. The Pi must
    # be able to reach this URL — typical setup is `http://10.0.0.x:11434` on a LAN host
    # with Ollama bound to 0.0.0.0.
    "ollama_url": "",
    # Model name as known to Ollama, e.g. `gemma4:latest`, `llama3.1:8b`, `qwen2.5:7b`.
    "ollama_model": "gemma4:latest",
    # Master enable switch — separate from `ollama_url` so a user can pause AI calls without
    # losing their URL config.
    "ollama_enabled": False,
    # How long Ollama keeps the model resident after a request. Default `0` releases it
    # immediately (matches what most third-party tools do). Override to e.g. "5m" to keep
    # the model warm if you expect many requests in a short window — accepts Ollama's usual
    # duration string format ("30s", "5m", "1h") or a number of seconds.
    "ollama_keep_alive": 0,
    # ---- Multi-provider AI (iteration 7) ----
    # Active provider name. One of "ollama" | "cloud_api" | "claude_cli" | "" (none).
    # Empty falls back to the legacy `ollama_enabled` flag so existing deployments
    # keep working without an explicit migration step.
    "ai_provider": "",
    # Cloud LLM provider — bring-your-own API key. Vendors: "anthropic" | "openai" |
    # "google" (all hard-coded endpoints), plus "openai_compatible" which speaks the
    # OpenAI chat/completions schema against a user-supplied base URL — Ollama Cloud,
    # LiteLLM, vLLM, LocalAI, Groq, Together, OpenRouter, etc.
    "cloud_api_enabled": False,
    "cloud_api_vendor": "anthropic",       # "anthropic" | "openai" | "google" | "openai_compatible"
    "cloud_api_key": "",
    # Empty model name falls back to a sensible per-vendor default in ai/cloud_api.py.
    # (No default exists for openai_compatible — set the model your endpoint exposes.)
    "cloud_api_model": "",
    # Base URL for the openai_compatible vendor, e.g. "https://ollama.com/v1". Should
    # include the version segment; PiScope POSTs to "<base>/chat/completions" and
    # GETs "<base>/models". SSRF-validated (blocks link-local / cloud-metadata) since
    # it's user-supplied and fetched server-side. Ignored by the other vendors.
    "cloud_api_base_url": "",
    # Claude CLI provider — POSTs to a small shim daemon that wraps `claude -p`.
    # The shim lives on a LAN host that has Claude Code installed and authenticated.
    # See tools/claude-shim/ in the repo for a turnkey daemon + systemd unit.
    "claude_cli_enabled": False,
    "claude_cli_url": "",
    # Optional bearer token sent as `Authorization: Bearer <token>` to the shim.
    # Recommended even on a LAN — defence in depth against a compromised device.
    "claude_cli_token": "",
    # ---- AI chat follow-ups (iteration 8) ----
    # Maximum prior exchanges retained in /api/explain/followup prompts.
    # Each "turn" is one user message + one assistant reply. Higher values
    # cost more tokens per follow-up (cloud_api + claude_cli only — Ollama
    # is free). 5 keeps the prompt small while still feeling chatty.
    "ai_chat_max_turns": 5,
    # ---- Embed mode security (iteration 9.4) ----
    # Allowed parent origins for iframe embedding. Comma-separated list of
    # CSP frame-ancestors tokens — special keyword `'self'` (with quotes) or
    # an origin like `http://10.0.0.188:8090` or `https://home.example.com`.
    # Default `'self'` blocks all cross-origin embedding. Required for any
    # external dashboard (jacknet-home / SOC-dashboard / etc.) to iframe
    # PiScope via the iter-9.1 embed mode.
    "frame_ancestors": "'self'",
    # ---- Daily digest (iteration 5) ----
    "digest_enabled": True,
    # 24h "HH:MM" string. Cron fires once per local day at this time. Default 07:30 lands
    # in time for morning coffee on most schedules.
    "digest_local_time": "07:30",
    # Where to deliver. In-app is the no-setup baseline (renders under Stats → Today).
    # Webhooks reuse the existing fan-out subscribed to type "digest".
    # Email requires the SMTP_* settings below.
    "digest_deliver_in_app": True,
    "digest_deliver_webhook": False,
    "digest_deliver_email": False,
    # SMTP — only used when digest_deliver_email is on. Password lives in SECRET_KEYS so
    # it's never returned to the wire after being set.
    "smtp_host": "",
    "smtp_port": 587,
    "smtp_user": "",
    "smtp_pass": "",
    "smtp_from": "",
    "smtp_to": "",
    "smtp_use_starttls": True,
    # Implicit TLS (SMTPS, usually port 465) for providers that don't offer STARTTLS.
    # When on, STARTTLS is not attempted (the session is already encrypted).
    "smtp_use_ssl": False,
    # ---- Airport overlay (iteration 5) ----
    # Bundled large+medium airports rendered as a Leaflet layer. Zoom-aware: large always,
    # medium at zoom ≥ 8, IATA labels at ≥ 9. Default off so we don't add visual noise unsolicited.
    "airport_overlay_enabled": False,
    # Internal storage slot for the most-recent digest JSON — written by the digest service
    # and read by /api/digest. Keyed in DEFAULTS so set_many's whitelist accepts it; the value
    # is intentionally public (same data exposed via /api/digest), so no SECRET_KEYS entry.
    "digest_latest_json": None,
    # ---- Analytics (analytics feature, phase 1) ----
    # How long to keep the per-(hex, day) sighting ledger and hourly traffic stats.
    # ~1,000 unique aircraft/day ≈ 50 MB/year of sightings, so a year keeps the DB
    # comfortably bounded on SD storage while still allowing year-over-year views.
    # 0 = keep forever. Pruned alongside the snapshot prune in the feed loop.
    "analytics_retention_days": 365,
    # ---- DNS-rebinding host guard (iteration 13; default-on since 1.7.5) ----
    # Rejects requests whose Host header is not LAN-shaped (see services/hostguard.py)
    # to blunt DNS rebinding against this no-auth box. A custom DNS name that really
    # resolves to the Pi (e.g. `piscope.mylan.example`) is indistinguishable from a
    # rebinding attack by Host alone, so it must be listed in `allowed_hosts`
    # (Settings → Notifications → Network access, `piscope allow-host <name>`, or
    # automatically when Settings is saved from that hostname). .local/.lan/.home/
    # .home.arpa/.internal names and private/loopback/CGNAT IP literals always pass.
    # Default ON for fresh installs; the v4 migration pins it OFF on installs that
    # predate the change and never set it, so an upgrade can't lock anyone out.
    "host_guard_enabled": True,
    "allowed_hosts": "",
    # ---- Weekly summary (analytics feature, phase 4) ----
    # Posts a 7-day rollup (traffic, busiest hour/day, top types/operators,
    # notable + new returning aircraft, records broken) to every webhook
    # subscribed to the "weekly_digest" event type — point a `mattermost`-kind
    # webhook at a Mattermost incoming-webhook URL for channel delivery.
    "weekly_digest_enabled": False,
    "weekly_digest_day": "sun",            # mon..sun, local time
    "weekly_digest_local_time": "19:00",
}

# Settings the user should never read back over the wire.
SECRET_KEYS = {"fa_api_key", "openaip_api_key", "smtp_pass", "cloud_api_key", "claude_cli_token"}

# Keys the generic POST /api/settings must not write. digest_latest_json is an
# internal slot; saved views and webhooks have their own endpoints (/api/views,
# /api/webhooks) that validate each entry. Writing them raw here bypassed that
# cleaning and let arbitrary markup into fields the UI renders.
CLIENT_READONLY_KEYS = {"digest_latest_json", "saved_views_json", "webhooks_json"}


def clean_saved_views(views: Any) -> list[dict[str, Any]]:
    """Normalise a saved-views list (name + finite lat/lon + zoom). Shared by
    POST /api/views and /api/import so a restored backup gets the same cleaning."""
    if not isinstance(views, list):
        return []
    clean: list[dict[str, Any]] = []
    for v in views[:50]:
        if not isinstance(v, dict):
            continue
        name = v.get("name")
        name = name.strip()[:60] if isinstance(name, str) else ""
        try:
            lat = float(v["lat"])
            lon = float(v["lon"])
            zoom = max(1, min(int(v.get("zoom") or 6), 18))
        except (KeyError, TypeError, ValueError, OverflowError):
            continue
        # NaN fails both comparisons, so the range check also rejects it.
        if not name or not (-90 <= lat <= 90) or not (-180 <= lon <= 180):
            continue
        clean.append({"name": name, "lat": lat, "lon": lon, "zoom": zoom})
    return clean


# --- Value validation (iteration 13) ------------------------------------------
# DEFAULTS whitelists *keys*; this layer validates *values*. Without it a buggy
# (or hostile — this box has no auth) LAN client could store poll_interval="abc",
# which raised outside the poll loop's try/except and permanently killed the feed
# task, or a newline-bearing frame_ancestors that 500s every page load at the
# response-header layer. Validators run on every write AND on cache load, so
# garbage persisted by an older build is cleaned at startup too. Numeric values
# out of range are clamped; values of the wrong shape reject just that key
# (same silent-per-key contract as the whitelist).

_CTRL_RE = re.compile(r"[\x00-\x1f\x7f]")


def _v_int(lo: int, hi: int) -> Callable[[Any], Any]:
    def check(v: Any) -> Any:
        if isinstance(v, bool):
            raise ValueError("boolean is not a number")
        if isinstance(v, int):
            n = v   # arbitrarily large JSON ints are fine: clamped below, never float()ed
        else:
            # float() maps "1e999" / 1e400 / "Infinity" / "nan" to inf/nan rather than
            # raising, and int(inf) then raises OverflowError — which no caller
            # caught, so one such value 500'd every settings read (2026-11-08 P1-1).
            f = float(v)
            if not math.isfinite(f):
                raise ValueError("not a finite number")
            n = int(f)
        return max(lo, min(n, hi))
    return check


def _v_float(lo: float, hi: float, *, none_ok: bool = False) -> Callable[[Any], Any]:
    def check(v: Any) -> Any:
        if v is None or v == "":
            if none_ok:
                return None
            raise ValueError("value required")
        if isinstance(v, bool):
            raise ValueError("boolean is not a number")
        n = float(v)
        if not math.isfinite(n):
            raise ValueError("not a finite number")
        return max(lo, min(n, hi))
    return check


def _v_bool(v: Any) -> bool:
    if isinstance(v, bool):
        return v
    if isinstance(v, (int, float)) and v in (0, 1):
        return bool(v)
    if isinstance(v, str):
        s = v.strip().lower()
        if s in ("true", "1", "yes", "on"):
            return True
        if s in ("false", "0", "no", "off"):
            return False
    raise ValueError("not a boolean")


def _v_enum(*allowed: str, blank_ok: bool = False) -> Callable[[Any], Any]:
    def check(v: Any) -> Any:
        s = str(v or "").strip().lower()
        if not s and blank_ok:
            return ""
        if s in allowed:
            return s
        raise ValueError(f"must be one of {'/'.join(allowed)}")
    return check


def _v_str(max_len: int = 2048, pattern: Optional[str] = None) -> Callable[[Any], Any]:
    compiled = re.compile(pattern) if pattern else None
    def check(v: Any) -> Any:
        if v is None:
            return ""
        if not isinstance(v, str):
            raise ValueError("not a string")
        s = _CTRL_RE.sub("", v).strip()[:max_len]
        if compiled is not None and not compiled.fullmatch(s):
            raise ValueError("invalid format")
        return s
    return check


def _v_hhmm(v: Any) -> str:
    m = re.fullmatch(r"(\d{1,2}):(\d{2})", str(v or "").strip())
    if not m or not (0 <= int(m.group(1)) <= 23 and 0 <= int(m.group(2)) <= 59):
        raise ValueError("must be HH:MM")
    return f"{int(m.group(1)):02d}:{m.group(2)}"


def _v_keep_alive(v: Any) -> Any:
    """Ollama keep_alive: integer seconds or a duration string like '30s'/'5m'/'1h'."""
    if isinstance(v, bool):
        raise ValueError("not a duration")
    if isinstance(v, int):
        return max(-1, min(v, 86400))         # -1 = Ollama's "keep forever"
    if isinstance(v, float):
        if not math.isfinite(v):
            raise ValueError("not a finite duration")
        return max(-1, min(int(v), 86400))
    s = str(v or "").strip().lower()
    if re.fullmatch(r"-?\d{1,5}[smh]?", s):
        return s
    raise ValueError("must be seconds or '30s'/'5m'/'1h'")


def _v_digest_blob(v: Any) -> Any:
    """digest_latest_json: the digest service's internal slot — a dict (or None). It
    is never client-writable (CLIENT_READONLY_KEYS), but a restored backup can carry
    anything, and /api/digest returns it verbatim through a JSONResponse that 500s
    on NaN/Infinity, so insist on a strict-JSON object."""
    if v is None:
        return None
    if not isinstance(v, dict):
        raise ValueError("must be a JSON object")
    json.dumps(v, allow_nan=False)   # raises ValueError on non-finite numbers
    return v


def _v_json_list_str(v: Any) -> str:
    """Settings that hold a JSON array as a string (webhooks/views/extra feeds)."""
    if v is None or v == "":
        return "[]"
    if not isinstance(v, str):
        raise ValueError("must be a JSON string")
    if not isinstance(json.loads(v), list):
        raise ValueError("must be a JSON array")
    return v


_BOOL_KEYS = (
    "show_ground", "range_rings_enabled", "always_show_labels", "openaip_overlay_enabled",
    "audio_alerts_enabled", "audio_directional", "follow_selected", "trail_fade",
    "weather_overlay_enabled", "day_night_enabled", "airport_overlay_enabled",
    "notify_military", "notify_emergency", "notify_watchlist",
    "digest_enabled", "digest_deliver_in_app", "digest_deliver_webhook", "digest_deliver_email",
    "smtp_use_starttls", "smtp_use_ssl", "ollama_enabled", "cloud_api_enabled", "claude_cli_enabled",
    "weekly_digest_enabled", "host_guard_enabled",
)

_VALIDATORS: dict[str, Callable[[Any], Any]] = {
    # Numerics (clamped). poll_interval especially: the feed loop sleeps on it.
    "poll_interval": _v_int(1, 120),
    "trail_length": _v_int(2, 500),
    "antenna_range_nm": _v_int(10, 2000),
    "fa_monthly_limit_cents": _v_int(0, 1_000_000),
    "global_radius_nm": _v_int(10, 500),
    "replay_retention_minutes": _v_int(1, 1440),
    "snapshot_every_n_polls": _v_int(1, 100),
    "label_full_min_zoom": _v_int(1, 18),
    "watchdog_outage_minutes": _v_int(0, 1440),
    "ai_chat_max_turns": _v_int(1, 20),
    "analytics_retention_days": _v_int(0, 3650),
    "smtp_port": _v_int(1, 65535),
    # Coordinates (None allowed — "not configured").
    "receiver_lat": _v_float(-90.0, 90.0, none_ok=True),
    "receiver_lon": _v_float(-180.0, 180.0, none_ok=True),
    "global_center_lat": _v_float(-90.0, 90.0, none_ok=True),
    "global_center_lon": _v_float(-180.0, 180.0, none_ok=True),
    # Enums.
    "feed_mode": _v_enum("local", "global"),
    "ai_provider": _v_enum("ollama", "cloud_api", "claude_cli", blank_ok=True),
    "cloud_api_vendor": _v_enum("anthropic", "openai", "google", "openai_compatible"),
    "trail_colour_mode": _v_enum("single", "altitude", "speed"),
    "map_label_mode": _v_enum("off", "callsign", "full"),
    "weekly_digest_day": _v_enum("mon", "tue", "wed", "thu", "fri", "sat", "sun"),
    # Times.
    "digest_local_time": _v_hhmm,
    "weekly_digest_local_time": _v_hhmm,
    # Strings (control chars stripped, length-capped; pattern where shape is known).
    "tar1090_base_url": _v_str(2048),
    "contact_url": _v_str(2048),
    "ollama_url": _v_str(2048),
    "claude_cli_url": _v_str(2048),
    "ollama_model": _v_str(200),
    "cloud_api_model": _v_str(200),
    "cloud_api_base_url": _v_str(2048),
    "watchlist": _v_str(8192),
    "theme": _v_str(64),
    "map_style": _v_str(64),
    "range_rings_nm": _v_str(256, pattern=r"[0-9, ]*"),
    "daily_backup_dir": _v_str(1024),
    "smtp_host": _v_str(255),
    "smtp_user": _v_str(320),
    "smtp_from": _v_str(320),
    "smtp_to": _v_str(1024),
    "allowed_hosts": _v_str(2048),
    # frame_ancestors feeds a response header verbatim: restrict to CSP source-list
    # characters so a stored value can never smuggle header-breaking bytes.
    "frame_ancestors": _v_str(512, pattern=r"[A-Za-z0-9'\":*./\- ,_]*"),
    # Secrets — free-form but control-stripped + capped.
    "fa_api_key": _v_str(1024),
    "openaip_api_key": _v_str(1024),
    "cloud_api_key": _v_str(1024),
    "claude_cli_token": _v_str(1024),
    "smtp_pass": _v_str(1024),
    # JSON-array-as-string blobs.
    "webhooks_json": _v_json_list_str,
    "saved_views_json": _v_json_list_str,
    "extra_feeds_json": _v_json_list_str,
    # Special.
    "ollama_keep_alive": _v_keep_alive,
    # Internal slot the digest service writes; the size cap in set_many bounds it.
    "digest_latest_json": _v_digest_blob,
}
_VALIDATORS.update({k: _v_bool for k in _BOOL_KEYS})


# Everything a validator (or the JSON round-trip around it) can raise on a hostile
# value: OverflowError from int()/float() of huge numbers, RecursionError from
# pathologically nested JSON. Callers catch this tuple, never a bare Exception.
_REJECT_ERRORS = (ValueError, TypeError, OverflowError, RecursionError)


def _validated(key: str, value: Any) -> Any:
    """Canonical value for `key`, or raise ValueError/TypeError to reject the write.
    OverflowError / RecursionError are folded into ValueError so no validator can
    leak an exception type callers don't expect."""
    fn = _VALIDATORS.get(key)
    if fn is None:
        return value
    try:
        return fn(value)
    except (OverflowError, RecursionError) as exc:
        raise ValueError(f"unrepresentable value ({type(exc).__name__})") from exc


def _connect() -> sqlite3.Connection:
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(DB_PATH, isolation_level="DEFERRED", check_same_thread=True)
    conn.row_factory = sqlite3.Row
    # PRAGMA tuning for SD-card-friendly write throughput. These are safe defaults for a
    # local Pi: WAL gives parallel reads + faster writes; NORMAL trades a tiny crash window
    # (last few seconds of unflushed events) for ~5-10× fewer fsyncs.
    conn.execute("PRAGMA journal_mode = WAL")
    conn.execute("PRAGMA synchronous = NORMAL")
    conn.execute("PRAGMA temp_store = MEMORY")
    conn.execute("PRAGMA mmap_size = 67108864")           # 64 MB memory-mapped pages
    conn.execute("PRAGMA cache_size = -8192")             # 8 MB page cache
    conn.execute("PRAGMA busy_timeout = 5000")            # wait 5 s before raising on lock contention
    return conn


# The user_version a fully-migrated DB carries. Bump it AND add an `if v < N: …` block
# below whenever the schema changes; tests assert a fresh DB lands on exactly this.
SCHEMA_VERSION = 4


def _migrate(conn: sqlite3.Connection) -> None:
    cur = conn.execute("PRAGMA user_version").fetchone()
    v = cur[0] if cur else 0
    # v0 → v1: initial tables created below in CREATE TABLE IF NOT EXISTS statements.
    # v1 → v2: add bookmarks + records + close-pass log
    if v < 2:
        conn.execute(
            "CREATE TABLE IF NOT EXISTS bookmarks ("
            "hex TEXT PRIMARY KEY, "
            "label TEXT, "
            "callsign TEXT, registration TEXT, type_code TEXT, "
            "added_at REAL NOT NULL)"
        )
        # All-time bests for records panel — one row per category, replaced when beaten.
        conn.execute(
            "CREATE TABLE IF NOT EXISTS records ("
            "category TEXT PRIMARY KEY, "
            "hex TEXT, callsign TEXT, registration TEXT, type_code TEXT, "
            "value REAL, lat REAL, lon REAL, altitude INTEGER, "
            "recorded_at REAL NOT NULL)"
        )
        conn.execute("PRAGMA user_version = 2")
    # v2 → v3: analytics feature — per-(hex, UTC-day) sighting ledger + per-UTC-hour
    # traffic stats. Both are DERIVED tables fed incrementally by the feed loop
    # (services/analytics.py); raw ingestion and all pre-existing tables are untouched.
    if v < 3:
        conn.execute(
            "CREATE TABLE IF NOT EXISTS aircraft_sightings ("
            "hex TEXT NOT NULL, "
            "date TEXT NOT NULL, "                 # UTC YYYY-MM-DD
            "first_ts REAL NOT NULL, "
            "last_ts REAL NOT NULL, "
            "polls INTEGER NOT NULL DEFAULT 0, "   # poll cycles the hex appeared in (≈ dwell)
            "callsign TEXT, registration TEXT, type_code TEXT, "
            "military INTEGER NOT NULL DEFAULT 0, "
            "max_alt INTEGER, min_alt INTEGER, max_gs REAL, "
            "max_range_nm REAL, min_range_nm REAL, "
            "PRIMARY KEY(hex, date))"
        )
        # Window queries scan by date; hex lookups use the PK prefix.
        conn.execute("CREATE INDEX IF NOT EXISTS idx_sightings_date ON aircraft_sightings(date)")
        conn.execute(
            "CREATE TABLE IF NOT EXISTS hourly_stats ("
            "hour TEXT PRIMARY KEY, "              # UTC YYYY-MM-DDTHH
            "unique_aircraft INTEGER NOT NULL DEFAULT 0, "
            "obs INTEGER NOT NULL DEFAULT 0, "     # sum of per-poll contact counts
            "max_range_nm REAL NOT NULL DEFAULT 0, "
            "military INTEGER NOT NULL DEFAULT 0, "
            # Observation-weighted altitude-band counters (one increment per
            # aircraft per poll) — powers the altitude-distribution chart.
            "alt_ground INTEGER NOT NULL DEFAULT 0, "
            "alt_low INTEGER NOT NULL DEFAULT 0, "
            "alt_mid INTEGER NOT NULL DEFAULT 0, "
            "alt_high INTEGER NOT NULL DEFAULT 0, "
            "alt_very_high INTEGER NOT NULL DEFAULT 0)"
        )
        conn.execute("PRAGMA user_version = 3")
    # v3 → v4 (data only, no schema change): the host guard became default-ON. Pin
    # it OFF on existing installs that never set it, so upgrading can't lock out
    # anyone who reaches the Pi by a custom hostname; fresh installs keep the new
    # default. "Existing" = the DB already holds data — a restored backup arrives
    # with user_version 0 (iterdump drops it) but counts as existing too.
    if v < 4:
        has_data = conn.execute(
            "SELECT EXISTS(SELECT 1 FROM settings) OR EXISTS(SELECT 1 FROM events) "
            "OR EXISTS(SELECT 1 FROM daily_stats)"
        ).fetchone()[0]
        if has_data:
            cur = conn.execute(
                "INSERT OR IGNORE INTO settings(key, value) VALUES('host_guard_enabled', 'false')")
            if cur.rowcount:
                log.warning("host guard left OFF on this existing install (it is now on by "
                            "default for new installs) — enable it under Settings → "
                            "Notifications → Network access to block DNS rebinding")
        conn.execute("PRAGMA user_version = 4")
    if v < SCHEMA_VERSION:
        log.info("database schema migrated v%d -> v%d", v, SCHEMA_VERSION)
    conn.commit()


def _migrate_ai_provider() -> None:
    """One-time migration for iteration 7's multi-provider AI:
    if a deployment had `ollama_enabled=True` but no explicit `ai_provider`
    set, pin `ai_provider='ollama'` so the new UI dropdown reflects the
    current behaviour. Default-state installs (Ollama never enabled) keep
    `ai_provider=''` and stay in the no-AI state."""
    if (get("ai_provider") or "").strip():
        return
    if bool(get("ollama_enabled")):
        set_one("ai_provider", "ollama")


def init_db() -> None:
    with _connect() as conn:
        # Enable incremental auto-vacuum so the DB file shrinks after we prune old snapshots.
        # `auto_vacuum=INCREMENTAL` only takes effect on a fresh DB; we VACUUM here as a no-op
        # on already-existing DBs, but new installs will reclaim space automatically.
        try:
            current = conn.execute("PRAGMA auto_vacuum").fetchone()[0]
            if current == 0:
                conn.execute("PRAGMA auto_vacuum = INCREMENTAL")
                # The new auto_vacuum mode only sticks after a VACUUM. Run it once per startup if needed.
                conn.commit()
                conn.execute("VACUUM")
        except sqlite3.Error:
            pass
        ensure_schema(conn)
    # Settings-level migrations live outside the open connection because they go through
    # `set_one` (which manages its own connection + cache invalidation).
    _migrate_ai_provider()


def ensure_schema(conn: sqlite3.Connection) -> None:
    """Create every table/index (idempotent) and run the user_version migrations on
    `conn`. Split out of init_db so /api/import can build a restore target with
    exactly the canonical schema (services/restore.py) instead of trusting the
    schema a backup file declares."""
    conn.execute("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)")
    conn.execute(
        "CREATE TABLE IF NOT EXISTS fa_budget ("
        "month TEXT PRIMARY KEY, spent_cents INTEGER DEFAULT 0)"
    )
    # Event log: watchlist matches, military entries, emergency squawks. Searchable by time.
    conn.execute(
        "CREATE TABLE IF NOT EXISTS events ("
        "id INTEGER PRIMARY KEY AUTOINCREMENT, "
        "ts REAL NOT NULL, "
        "kind TEXT NOT NULL, "
        "hex TEXT, callsign TEXT, registration TEXT, "
        "distance_nm REAL, payload TEXT)"
    )
    conn.execute("CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts DESC)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_events_kind ON events(kind, ts DESC)")
    # Per-day aggregates. Updated incrementally by the feed loop.
    conn.execute(
        "CREATE TABLE IF NOT EXISTS daily_stats ("
        "date TEXT PRIMARY KEY, "
        "total_polls INTEGER DEFAULT 0, "
        "unique_aircraft INTEGER DEFAULT 0, "
        "max_range_nm REAL DEFAULT 0, "
        "emergencies INTEGER DEFAULT 0, "
        "military_seen INTEGER DEFAULT 0)"
    )
    # Snapshot ring buffer used by replay. The payload is a JSON dump of the WS snapshot.
    conn.execute(
        "CREATE TABLE IF NOT EXISTS feed_snapshots ("
        "ts REAL PRIMARY KEY, payload TEXT NOT NULL)"
    )
    conn.execute("CREATE INDEX IF NOT EXISTS idx_snapshots_ts ON feed_snapshots(ts DESC)")
    # Per-aircraft personal notes — small free-form text the user can attach to a hex.
    conn.execute(
        "CREATE TABLE IF NOT EXISTS aircraft_notes ("
        "hex TEXT PRIMARY KEY, note TEXT NOT NULL, updated_at REAL NOT NULL)"
    )
    # Type ledger — every unique ICAO type_code we've seen, plus first/last and count.
    # Powers the "rare type" alert and the type leaderboard.
    conn.execute(
        "CREATE TABLE IF NOT EXISTS seen_types ("
        "type_code TEXT PRIMARY KEY, "
        "first_seen REAL, last_seen REAL, sightings INTEGER DEFAULT 0)"
    )
    # 360-bin polar coverage diagram: best (max) range observed per integer-degree bearing.
    conn.execute(
        "CREATE TABLE IF NOT EXISTS polar_coverage ("
        "bearing INTEGER PRIMARY KEY, max_nm REAL NOT NULL DEFAULT 0, "
        "last_hex TEXT, last_seen REAL)"
    )
    # Coarse position heatmap for the activity layer. Lat/lon are bucketed to 0.05° (~3 nm)
    # and we just keep a hit counter — perfect for Leaflet.heat.
    conn.execute(
        "CREATE TABLE IF NOT EXISTS position_heatmap ("
        "lat_bucket INTEGER NOT NULL, lon_bucket INTEGER NOT NULL, "
        "hits INTEGER NOT NULL DEFAULT 0, "
        "PRIMARY KEY(lat_bucket, lon_bucket))"
    )
    # Run migrations after the base CREATE TABLEs so we don't fight CREATE TABLE IF NOT EXISTS.
    _migrate(conn)
    conn.commit()


def _coerce(key: str, raw: Optional[str]) -> Any:
    if raw is None:
        return DEFAULTS.get(key)
    try:
        return json.loads(raw)
    except (ValueError, TypeError, RecursionError):
        # ValueError covers JSONDecodeError and the int-digit-limit error; a deeply
        # nested value (e.g. from a crafted restore) raises RecursionError.
        return raw


from contextlib import contextmanager


@contextmanager
def batch():
    """Open a single SQLite connection for the duration of a poll cycle. Helpers given this
    connection write without their own commit; the context manager commits once on exit,
    turning ~thousands of fsyncs/min into ~tens/min on a Pi."""
    conn = _connect()
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def _populate_cache() -> dict[str, Any]:
    """Read every settings row from disk and rebuild the in-memory cache. Holds raw values
    (no redaction) so writers can compare deltas without hitting disk again."""
    global _CACHE
    with _connect() as conn:
        rows = conn.execute("SELECT key, value FROM settings").fetchall()
    stored: dict[str, Any] = {}
    for r in rows:
        k = r["key"]
        v = _coerce(k, r["value"])
        # Re-validate on load so garbage persisted by an older build (before the
        # write-time validators existed) falls back to the default instead of
        # crashing whatever reads it (the feed loop, header builders, int() calls).
        if k in _VALIDATORS:
            try:
                v = _validated(k, v)
            except _REJECT_ERRORS:
                log.warning("stored setting %r has invalid value; using default", k)
                v = DEFAULTS.get(k)
        stored[k] = v
    _CACHE = {**DEFAULTS, **stored}
    return _CACHE


def cache_version() -> int:
    """Monotonic counter — callers (e.g. the feed loop) can stash this and re-read settings
    only when it changes. Saves a hash map copy per poll."""
    return _CACHE_VERSION


def reload_cache() -> None:
    """Discard and rebuild the in-memory settings cache from disk, bumping the version.
    Needed after the DB file is swapped underneath us (import/restore): otherwise readers
    keep serving the pre-restore values and the feed loop never notices the new settings."""
    global _CACHE, _CACHE_VERSION
    _CACHE = None
    _CACHE_VERSION += 1
    _populate_cache()


def _cache() -> dict[str, Any]:
    return _CACHE if _CACHE is not None else _populate_cache()


def get(key: str) -> Any:
    return _cache().get(key, DEFAULTS.get(key))


def get_all(redact: bool = True) -> dict[str, Any]:
    cache = _cache()
    merged = dict(cache)
    if redact:
        for k in SECRET_KEYS:
            merged[k] = "***" if merged.get(k) else ""
        # Derived `<key>_set` flags let the UI show "stored" without revealing the value.
        # Generated for EVERY secret so a new one can't be added without its flag
        # (smtp_pass had none, so the UI couldn't tell whether a password was stored).
        for k in SECRET_KEYS:
            merged[f"{k}_set"] = bool(cache.get(k))
        # The digest blob is large (~10 KB) and the frontend pulls it from /api/digest
        # when it actually needs it — strip it from the generic settings response to keep
        # the payload lean.
        merged.pop("digest_latest_json", None)
    return merged


# --- Secrets are bound to where they get sent ------------------------------------
# Redaction keeps secrets off the wire, but this box has no auth: anyone on the LAN
# could point a secret's destination at their own server (openai_compatible base
# URL, shim URL, SMTP host) and press "Test" to receive the stored key. Each such
# secret is tied to its destination; a write that moves the destination without
# also supplying the secret clears the stored one, so it must be re-entered.


def _origin(url: Any) -> str:
    try:
        p = urlparse(str(url or "").strip())
        return f"{p.scheme}://{p.netloc}".lower() if p.scheme and p.netloc else ""
    except ValueError:
        return ""


def _cloud_api_destination(s: dict[str, Any]) -> str:
    vendor = str(s.get("cloud_api_vendor") or "").lower()
    # Hosted vendors have one fixed endpoint each; openai_compatible goes wherever
    # the base URL points.
    return _origin(s.get("cloud_api_base_url")) if vendor == "openai_compatible" else vendor


_SECRET_DESTINATIONS: dict[str, Callable[[dict[str, Any]], str]] = {
    "cloud_api_key": _cloud_api_destination,
    "claude_cli_token": lambda s: _origin(s.get("claude_cli_url")),
    "smtp_pass": lambda s: str(s.get("smtp_host") or "").strip().lower(),
}


def _unbind_redirected_secrets(pending: dict[str, Any]) -> None:
    """Add `<secret>: ""` to `pending` for each stored secret whose destination this
    write changes without supplying a replacement."""
    current = _cache()
    merged = {**current, **pending}
    for secret, destination in _SECRET_DESTINATIONS.items():
        if secret in pending or not current.get(secret):
            continue
        if destination(current) != destination(merged):
            log.warning("clearing stored %s: its destination changed — re-enter it for "
                        "the new endpoint", secret)
            pending[secret] = ""


def set_many(values: dict[str, Any]) -> None:
    """Persist a batch of settings updates. Only keys present in DEFAULTS are accepted —
    this whitelists what callers can write so a hostile (or buggy) client cannot pollute the
    settings table with arbitrary keys or shadow internal config."""
    global _CACHE_VERSION
    pending: dict[str, Any] = {}
    for k, v in values.items():
        if k not in DEFAULTS:
            continue  # whitelist: silently ignore unknown keys
        if k in SECRET_KEYS and (v == "***" or v is None):
            # don't overwrite a stored secret with the redaction placeholder
            continue
        try:
            v = _validated(k, v)
            encoded = json.dumps(v, allow_nan=False)
        except _REJECT_ERRORS as exc:
            log.info("rejecting invalid value for setting %r: %s", k, exc)
            continue
        if len(encoded) > _MAX_VALUE_BYTES:
            log.info("rejecting oversized value for setting %r", k)
            continue
        pending[k] = v
    _unbind_redirected_secrets(pending)
    with _connect() as conn:
        for k, v in pending.items():
            conn.execute(
                "INSERT INTO settings(key, value) VALUES(?, ?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                (k, json.dumps(v)),
            )
        conn.commit()
    # Rebuild the in-memory cache so subsequent reads see the new values without hitting disk.
    _populate_cache()
    _CACHE_VERSION += 1


def set_one(key: str, value: Any) -> None:
    set_many({key: value})


def redacted_sql_dump(db_path: Path) -> str:
    """Full SQL dump of the DB with every SECRET_KEYS value blanked, as one string.
    Thin wrapper over restore.iter_redacted_dump (which /api/export and the daily
    backup stream from directly, so the whole dump never sits in memory)."""
    from .restore import iter_redacted_dump   # local: restore imports this module
    return "\n".join(iter_redacted_dump(db_path))


# --- FlightAware monthly budget bucket ---------------------------------------


def _current_month() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m")


def fa_budget_status() -> dict[str, Any]:
    month = _current_month()
    with _connect() as conn:
        row = conn.execute("SELECT spent_cents FROM fa_budget WHERE month = ?", (month,)).fetchone()
    spent = row["spent_cents"] if row else 0
    limit = int(get("fa_monthly_limit_cents") or 0)
    return {
        "month": month,
        "spent_cents": spent,
        "limit_cents": limit,
        "remaining_cents": max(0, limit - spent) if limit > 0 else None,
        "over_budget": limit > 0 and spent >= limit,
    }


def fa_record_call(cost_cents: int = 5, month: Optional[str] = None) -> dict[str, Any]:
    month = month or _current_month()
    with _connect() as conn:
        conn.execute(
            "INSERT INTO fa_budget(month, spent_cents) VALUES(?, ?) "
            "ON CONFLICT(month) DO UPDATE SET spent_cents = MAX(0, spent_cents + ?)",
            (month, max(0, cost_cents), cost_cents),
        )
        conn.commit()
    return fa_budget_status()
