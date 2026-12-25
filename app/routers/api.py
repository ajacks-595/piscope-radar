from __future__ import annotations

import asyncio
import logging
from typing import Any, Literal, Optional

import httpx
from fastapi import APIRouter, Body, HTTPException, Request, Response
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, ConfigDict, Field

import json
import math
import re
import shutil
import sqlite3
import time
from pathlib import Path

from fastapi import UploadFile, File

from ..services import adsbdb, events as events_store, flightaware, hexdb, insights as insights_store, planespotters
from ..services import analytics as analytics_store
from ..services import notable as notable_store
from ..services import records as records_store
from ..services import settings as settings_store
from ..services import ai as ai_svc
from ..services.ai import ollama as _ollama_provider
from ..services.ai import cloud_api as _cloud_api_provider
from ..services.ai import claude_cli as _claude_cli_provider
from ..services import digest as digest_svc
from ..services import dashboard as dashboard_svc
from ..services import hostguard
from ..services import ratelimit
from ..services._http import LRUCache, get_client, reset_client
from ..services.feed import feed_service
# Re-exported for back-compat; the source of truth moved to services/webhooks.py so
# /api/import can share the endpoint cleaning.
from ..services.webhooks import WEBHOOK_EVENT_TYPES  # noqa: F401


log = logging.getLogger("piscope.api")

router = APIRouter(prefix="/api")

# Global (process-wide) rate caps for the unauthenticated endpoints that cost
# real CPU or real money. Generous — interactive use and a dashboard polling
# every 5 s never trip these; only a scripted flood does. Global rather than
# per-IP because lighttpd proxies every LAN client from 127.0.0.1, so per-IP
# would be ineffective here (see services/ratelimit.py).
_AI_CALLS_PER_MIN = 60            # /api/explain (miss), /api/explain/followup, /api/digest/run
_DASHBOARD_RECOMPUTES_PER_MIN = 120   # /api/dashboard/summary cache MISSES only
_FA_LOOKUPS_PER_MIN = 20          # /api/flightaware/{callsign} — each miss is a billed AeroAPI call


# --- Expensive read endpoints (2026-11-08 P2-3) -------------------------------
# Analytics / heatmap rollups cost 1–5 s of Pi CPU each and change slowly, but were
# recomputed on every request — a LAN client looping them could pin the Pi. Results
# are memoised for a short TTL (single-flight: concurrent misses for one key share
# a single computation), at most two computations run at once, and cache MISSES
# share a rate bucket, so jittering the query params to dodge the cache is capped.
_EXPENSIVE_TTL_S = 60.0
_EXPENSIVE_MISSES_PER_MIN = 30


class _ExpensiveReadCache:
    def __init__(self, ttl_s: float, max_entries: int = 64, concurrency: int = 2) -> None:
        self.ttl_s = ttl_s
        self.max_entries = max_entries
        self._data: dict[Any, tuple[float, Any]] = {}
        self._inflight: dict[Any, asyncio.Future] = {}
        self._concurrency = concurrency
        self._sem: Optional[asyncio.Semaphore] = None

    def clear(self) -> None:
        self._data.clear()

    async def get(self, key: Any, fn, *args: Any) -> Any:
        hit = self._data.get(key)
        now = time.monotonic()
        if hit is not None and hit[0] > now:
            return hit[1]
        pending = self._inflight.get(key)
        if pending is not None:
            return await asyncio.shield(pending)
        if not ratelimit.allow("expensive_read", limit=_EXPENSIVE_MISSES_PER_MIN, window_s=60.0):
            raise HTTPException(status_code=429, detail="Too many uncached analytics requests; try again shortly")
        fut: asyncio.Future = asyncio.get_running_loop().create_future()
        self._inflight[key] = fut
        try:
            if self._sem is None:
                self._sem = asyncio.Semaphore(self._concurrency)
            async with self._sem:
                value = await run_in_threadpool(fn, *args)
        except asyncio.CancelledError:
            fut.cancel()
            raise
        except BaseException as exc:
            fut.set_exception(exc)
            fut.exception()   # mark retrieved: no "never retrieved" warning when nobody waits
            raise
        finally:
            self._inflight.pop(key, None)
        fut.set_result(value)
        self._data[key] = (time.monotonic() + self.ttl_s, value)
        while len(self._data) > self.max_entries:
            self._data.pop(next(iter(self._data)))
        return value


_EXPENSIVE_READS = _ExpensiveReadCache(_EXPENSIVE_TTL_S)


# --- Request models (iter 11) -----------------------------------------------
# Pydantic models for the endpoints where strict typing is a clean win: automatic
# 422 on malformed input + OpenAPI/Swagger docs. Deliberately NOT applied to
# /api/settings (the DEFAULTS whitelist in settings.py is the right validation
# there — a model duplicating ~50 keys would be brittle) nor to the webhook-save
# list (its lenient coerce-and-clean loop intentionally doesn't 422 a whole list
# over one bad entry).


class WebhookTestBody(BaseModel):
    model_config = ConfigDict(extra="ignore")
    kind: str = "generic"
    url: str


class ChatTurn(BaseModel):
    model_config = ConfigDict(extra="ignore")
    role: Literal["user", "assistant"]
    content: str = Field(..., min_length=1, max_length=2000)


class AircraftBrief(BaseModel):
    """Aircraft fields accepted by /api/explain (+ the followup's `aircraft`). Mirrors the
    old _EXPLAIN_ALLOWED_FIELDS whitelist; `extra='ignore'` drops anything else. Every value
    is independently re-sanitised in ai/_common (regex / range-clamp / printable-strip), so
    this is shape + docs validation, not the security boundary. Keep in sync with the field
    list there if you add inputs."""
    # allow_inf_nan=False: JSON NaN/Infinity (which Python's parser accepts) → 422
    # instead of overflowing int() in the prompt sanitisers (2026-11-08).
    model_config = ConfigDict(extra="ignore", allow_inf_nan=False)
    hex: str = Field(..., min_length=1)
    callsign: Optional[str] = None
    type_code: Optional[str] = None
    registration: Optional[str] = None
    airline_name: Optional[str] = None
    operator: Optional[str] = None
    origin_name: Optional[str] = None
    origin_municipality: Optional[str] = None
    origin_iata: Optional[str] = None
    origin_icao: Optional[str] = None
    origin_country_iso: Optional[str] = None
    destination_name: Optional[str] = None
    destination_municipality: Optional[str] = None
    destination_iata: Optional[str] = None
    destination_icao: Optional[str] = None
    destination_country_iso: Optional[str] = None
    altitude_baro: Optional[float] = None
    ground_speed: Optional[float] = None
    heading: Optional[float] = None
    vertical_rate: Optional[float] = None
    distance_nm: Optional[float] = None
    on_ground: Optional[bool] = None
    squawk: Optional[str] = None
    is_emergency_squawk: Optional[bool] = None
    military: Optional[bool] = None
    watchlist_match: Optional[bool] = None


class FollowupBody(BaseModel):
    model_config = ConfigDict(extra="ignore")
    aircraft: AircraftBrief
    history: list[ChatTurn] = Field(default_factory=list)
    question: str = Field(..., min_length=1, max_length=500)


# --- aircraft snapshot (REST fallback for clients that don't speak WS) -------


@router.get("/aircraft")
async def aircraft_snapshot() -> dict[str, Any]:
    return feed_service.snapshot()


# --- enrichment endpoints ----------------------------------------------------


# Path-param shape gates. The enrichment clients re-validate internally (and never
# interpolate raw input into an outbound URL), but rejecting malformed input at the
# edge returns a clean 400 instead of a 502, and keeps junk out of the caches.
_CALLSIGN_PATH_RE = re.compile(r"^[A-Za-z0-9]{2,8}$")


@router.get("/enrich/hexdb/{hex_id}")
async def enrich_hexdb(hex_id: str) -> dict[str, Any]:
    if not _HEX_RE.match(hex_id.lower()):
        raise HTTPException(status_code=400, detail="Invalid hex")
    data = await hexdb.lookup(hex_id)
    if data is None:
        raise HTTPException(status_code=502, detail="hexdb lookup failed")
    return data or {}


@router.get("/enrich/adsbdb/{callsign}")
async def enrich_adsbdb(callsign: str) -> dict[str, Any]:
    if not _CALLSIGN_PATH_RE.match(callsign):
        raise HTTPException(status_code=400, detail="Invalid callsign")
    data = await adsbdb.lookup(callsign)
    if data is None:
        raise HTTPException(status_code=502, detail="adsbdb lookup failed")
    return data or {}


@router.get("/enrich/photo/{hex_id}")
async def enrich_photo(hex_id: str) -> dict[str, Any]:
    if not _HEX_RE.match(hex_id.lower()):
        raise HTTPException(status_code=400, detail="Invalid hex")
    data = await planespotters.lookup(hex_id)
    if data is None:
        raise HTTPException(status_code=502, detail="planespotters lookup failed")
    return data or {}


# --- FlightAware (on-demand, budget-gated) ----------------------------------


@router.get("/flightaware/budget")
async def fa_budget() -> dict[str, Any]:
    return settings_store.fa_budget_status()


@router.post("/flightaware/{callsign}")
async def fa_lookup(callsign: str, confirm_over_budget: bool = False) -> dict[str, Any]:
    # Bound how fast this unauthenticated endpoint can spend money; a human clicking
    # "Fetch flight data" never gets near this.
    if not ratelimit.allow("flightaware", limit=_FA_LOOKUPS_PER_MIN, window_s=60.0):
        raise HTTPException(status_code=429, detail="FlightAware rate limit exceeded; try again shortly")
    budget = settings_store.fa_budget_status()
    if budget.get("over_budget") and not confirm_over_budget:
        # Friendly early return for the UI. The authoritative, race-free gate is
        # inside flightaware.lookup (atomic check-and-reserve) — this pre-check
        # just avoids a wasted call in the common case.
        return {
            "blocked": "over_budget",
            "budget": budget,
            "message": "Monthly budget reached; resend with confirm_over_budget=true to override.",
        }
    result = await flightaware.lookup(callsign, allow_over_budget=confirm_over_budget)
    result["budget"] = settings_store.fa_budget_status()
    return result


# --- settings ----------------------------------------------------------------


@router.get("/settings")
async def get_settings() -> dict[str, Any]:
    return settings_store.get_all(redact=True)


def _keep_request_host_allowed(request: Request, values: dict[str, Any]) -> None:
    """If this write would make the host guard reject the Host the request itself came
    in on (turning the guard on, or editing allowed_hosts), add that Host to
    allowed_hosts — otherwise saving Settings locks the user out of the very UI they
    are using. Safe: the request is being served, so this Host is either allowed
    already or the guard is off (when anyone could change the setting anyway)."""
    if "host_guard_enabled" not in values and "allowed_hosts" not in values:
        return
    try:
        enabled = settings_store._v_bool(values.get("host_guard_enabled",
                                                    settings_store.get("host_guard_enabled")))
    except ValueError:
        return   # set_many will reject the bad value and keep the current state
    allowed = values.get("allowed_hosts", settings_store.get("allowed_hosts"))
    allowed = allowed if isinstance(allowed, str) else ""
    host_header = request.headers.get("host", "")
    if enabled and not hostguard.host_allowed(host_header, allowed):
        name = hostguard._host_only(host_header)
        if name:
            values["allowed_hosts"] = ", ".join(t for t in (allowed.strip(), name) if t)


@router.post("/settings")
async def post_settings(request: Request, values: dict[str, Any] = Body(...)) -> dict[str, Any]:
    # Reject empty bodies — accidental wipes.
    if not values:
        raise HTTPException(status_code=400, detail="No settings provided")
    # Python's JSON parser accepts the non-standard NaN / Infinity tokens (and turns
    # 1e400 into inf). They are never a legitimate setting and used to 500 the write
    # (2026-11-08 P1-1), so refuse them at the boundary with a clear 400. Other bad
    # values keep the silent per-key rejection the Settings form relies on.
    non_finite = sorted(k for k, v in values.items() if isinstance(v, float) and not math.isfinite(v))
    if non_finite:
        raise HTTPException(status_code=400, detail="Non-finite number for: " + ", ".join(
            k[:64] for k in non_finite[:10]))
    values = {k: v for k, v in values.items() if k not in settings_store.CLIENT_READONLY_KEYS}
    _keep_request_host_allowed(request, values)
    # If the contact URL is changing, recycle the shared httpx client so the new User-Agent
    # gets used on subsequent calls, and drop the planespotters cache so previously-failed
    # lookups (e.g. 403s under the old UA) get retried with the new one.
    contact_changing = "contact_url" in values and values.get("contact_url") != settings_store.get("contact_url")
    settings_store.set_many(values)
    if "receiver_lat" in values or "receiver_lon" in values:
        feed_service.refresh_receiver_from_settings()
    if contact_changing:
        await reset_client()
        for mod in (planespotters, hexdb, adsbdb):
            mod._CACHE.clear()
            mod._BACKOFF.clear()
    return settings_store.get_all(redact=True)


@router.post("/settings/fa-key")
async def post_fa_key(body: dict[str, str] = Body(...)) -> dict[str, Any]:
    key = (body.get("key") or "").strip()
    settings_store.set_one("fa_api_key", key)
    return {"ok": True, "fa_api_key_set": bool(key)}


# --- connection test --------------------------------------------------------


@router.post("/test-connection")
async def test_connection(body: dict[str, str] = Body(default={})) -> Any:
    url = (body.get("url") or settings_store.get("tar1090_base_url") or "").strip()
    if not url:
        raise HTTPException(status_code=400, detail="No tar1090 URL provided")
    try:
        result = await feed_service.test_connection(url)
    except ValueError as exc:
        log.info("tar1090 test_connection blocked/invalid: %s", exc)
        return JSONResponse(status_code=200, content={"ok": False, "error": "Invalid or blocked URL"})
    except httpx.TimeoutException:
        return JSONResponse(status_code=200, content={"ok": False, "error": "Connection timed out"})
    except httpx.ConnectError:
        return JSONResponse(status_code=200, content={"ok": False, "error": "Could not connect to host"})
    except Exception as exc:
        log.warning("tar1090 test_connection failed: %s", exc)
        return JSONResponse(status_code=200, content={"ok": False, "error": "Connection test failed"})
    return result


# --- OpenAIP aviation tile proxy --------------------------------------------
# Keeps the API key server-side. The tile cache is bounded to keep Pi memory in check —
# 1024 tiles × ~30 KB ≈ 30 MB worst case at standard zoom.

_TILE_CACHE = LRUCache(max_size=1024)
# Reject obviously bogus coords before they hit upstream.
_MAX_ZOOM = 14
_MAX_TILE_BYTES = 512 * 1024


@router.get("/tiles/openaip/{z}/{x}/{y}.png")
async def openaip_tile(z: int, x: int, y: int) -> Response:
    if not (0 <= z <= _MAX_ZOOM and 0 <= x < (1 << z) and 0 <= y < (1 << z)):
        raise HTTPException(status_code=400, detail="Tile coordinates out of range")
    api_key = (settings_store.get("openaip_api_key") or "").strip()
    if not api_key:
        raise HTTPException(status_code=503, detail="OpenAIP key not configured")
    key = (z, x, y)
    cached = _TILE_CACHE.get(key)
    if cached is not None:
        return Response(content=cached, media_type="image/png", headers={"Cache-Control": "public, max-age=86400"})
    if not ratelimit.allow("openaip", limit=300, window_s=60.0):
        raise HTTPException(status_code=429, detail="Tile rate limit exceeded; try again shortly")
    url = f"https://api.tiles.openaip.net/api/data/openaip/{z}/{x}/{y}.png?apiKey={api_key}"
    try:
        client = await get_client()
        r = await client.get(url, timeout=10.0)
    except httpx.HTTPError as exc:
        log.warning("OpenAIP fetch failed for %s/%s/%s: %s", z, x, y, type(exc).__name__)
        raise HTTPException(status_code=502, detail="OpenAIP request failed")
    if r.status_code == 404:
        # Tile doesn't exist (out of coverage / zoom range). Return a transparent 1×1 so Leaflet doesn't fall back to error.
        return Response(content=b"", status_code=204)
    if r.status_code != 200:
        raise HTTPException(status_code=r.status_code, detail="OpenAIP returned non-200")
    data = r.content
    if len(data) > _MAX_TILE_BYTES:
        raise HTTPException(status_code=502, detail="OpenAIP tile exceeds size limit")
    _TILE_CACHE.set(key, data)
    return Response(content=data, media_type="image/png", headers={"Cache-Control": "public, max-age=86400"})


@router.post("/settings/openaip-key")
async def set_openaip_key(body: dict[str, str] = Body(...)) -> dict[str, Any]:
    key = (body.get("key") or "").strip()
    settings_store.set_one("openaip_api_key", key)
    # Clear cache so re-keying takes effect immediately for re-fetches.
    _TILE_CACHE.clear()
    return {"ok": True, "openaip_api_key_set": bool(key)}


# --- Events / stats / health / replay ---------------------------------------


@router.get("/events")
async def list_events(limit: int = 100, kind: str | None = None) -> dict[str, Any]:
    if kind not in (None, "military", "emergency", "watchlist", "rare"):
        raise HTTPException(status_code=400, detail="kind must be one of military/emergency/watchlist/rare")
    return {"events": events_store.recent_events(limit=limit, kind=kind)}


@router.get("/stats")
async def stats(days: int = 7) -> dict[str, Any]:
    return events_store.get_stats(days=days)


@router.get("/health")
async def health() -> dict[str, Any]:
    return feed_service.health()


@router.get("/replay/timeline")
async def replay_timeline(max_points: int = 600) -> dict[str, Any]:
    pts = events_store.snapshot_timeline(max_points=max_points)
    return {"timestamps": pts, "earliest": pts[0] if pts else None, "latest": pts[-1] if pts else None}


@router.get("/replay/at")
async def replay_at(ts: float) -> dict[str, Any]:
    if not math.isfinite(ts):
        raise HTTPException(status_code=400, detail="Invalid timestamp")
    if not ratelimit.allow("replay", limit=120, window_s=60.0):
        raise HTTPException(status_code=429, detail="Replay rate limit exceeded; try again shortly")
    # Offload zlib-decompress + JSON-parse so a replay scrub can't hitch the live feed.
    snap = await run_in_threadpool(events_store.snapshot_nearest, ts)
    if snap is None:
        raise HTTPException(status_code=404, detail="No snapshot found")
    return snap


# --- Insights: coverage / heatmap / leaderboard / notes ---------------------


_HEX_RE = re.compile(r"^[0-9a-f]{6}$")


@router.get("/coverage")
async def coverage() -> dict[str, Any]:
    return {"bins": insights_store.polar_coverage()}


def _heatmap_payload(top: int) -> dict[str, Any]:
    pts = insights_store.heatmap_points(top_n=top)
    return {"points": [{"lat": p[0], "lon": p[1], "hits": p[2]} for p in pts]}


@router.get("/heatmap")
async def heatmap(top: int = 5000) -> dict[str, Any]:
    # Clamp before keying the cache so top=5001..∞ all share one entry.
    top = max(1, min(int(top), 20000))
    return await _EXPENSIVE_READS.get(("heatmap", top), _heatmap_payload, top)


@router.get("/leaderboard")
async def leaderboard(limit: int = 20) -> dict[str, Any]:
    return {"types": insights_store.leaderboard(limit=limit)}


@router.get("/notes")
async def list_notes() -> dict[str, Any]:
    return {"notes": insights_store.all_notes()}


@router.get("/notes/{hex_id}")
async def get_note(hex_id: str) -> dict[str, Any]:
    if not _HEX_RE.match(hex_id.lower()):
        raise HTTPException(status_code=400, detail="Invalid hex")
    return {"hex": hex_id.lower(), "note": insights_store.get_note(hex_id) or ""}


@router.put("/notes/{hex_id}")
async def put_note(hex_id: str, body: dict[str, str] = Body(...)) -> dict[str, Any]:
    if not _HEX_RE.match(hex_id.lower()):
        raise HTTPException(status_code=400, detail="Invalid hex")
    insights_store.set_note(hex_id, body.get("note") or "")
    return {"ok": True, "hex": hex_id.lower(), "note": insights_store.get_note(hex_id) or ""}


# --- Analytics (analytics feature, phase 1) -----------------------------------


@router.get("/analytics")
async def analytics_overview(range: str = "7d") -> dict[str, Any]:  # noqa: A002 — query-param name is user-facing
    """Aggregated historical analytics for the Analytics tab and the weekly digest:
    traffic over time (daily / hourly / hour×weekday matrix), type and operator
    breakdowns, altitude/range distributions, records, window totals.

    `range` is one of 24h / 7d / 30d / all. Per-aircraft detail only reaches back
    to `meta.sightings_coverage_start` (the ledger ships with this feature);
    per-day traffic backfills further via the long-standing daily_stats table."""
    # overview() runs 10+ aggregating queries + Python post-processing; offload it
    # so a 30-day rollup can't stall the feed poll / WS broadcast / SSE heartbeat.
    if range not in analytics_store.RANGE_SECONDS:
        raise HTTPException(status_code=400, detail=f"range must be one of {'/'.join(analytics_store.RANGE_SECONDS)}")
    try:
        return await _EXPENSIVE_READS.get(("overview", range), analytics_store.overview, range)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@router.get("/analytics/notable")
async def analytics_notable(range: str = "7d", limit: int = 80) -> dict[str, Any]:  # noqa: A002
    """Military/government + unusual aircraft in the window (rule matches from
    app/data/notable_rules.json, each with human-readable reasons) plus
    emergency-squawk events from the events pipeline."""
    try:
        notable_store.window_since(range)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    limit = max(1, min(int(limit or 80), 500))
    return await _EXPENSIVE_READS.get(("notable", range, limit), _notable_payload, range, limit)


@router.get("/analytics/returning")
async def analytics_returning(range: str = "7d", min_days: int = 2,  # noqa: A002
                              limit: int = 100) -> dict[str, Any]:
    """Aircraft seen on ≥ min_days distinct days (whole retained ledger) that were
    active in the window. `is_new` flags ones that became returning during it."""
    try:
        notable_store.window_since(range)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    min_days = max(2, min(int(min_days or 2), 365))
    limit = max(1, min(int(limit or 100), 500))
    aircraft = await _EXPENSIVE_READS.get(("returning", range, min_days, limit),
                                          _returning_payload, range, min_days, limit)
    return {"aircraft": aircraft, "min_days": min_days}


# The window's since-timestamp is computed INSIDE the cached call (not passed in), so
# the cache key is the range name and a cached result is at most one TTL stale.
def _notable_payload(range_key: str, limit: int) -> dict[str, Any]:
    return notable_store.notable_in_window(notable_store.window_since(range_key), limit)


def _returning_payload(range_key: str, min_days: int, limit: int) -> list[dict[str, Any]]:
    return notable_store.returning_in_window(notable_store.window_since(range_key), min_days, limit)


@router.get("/analytics/aircraft/{hex_id}")
async def analytics_aircraft(hex_id: str) -> dict[str, Any]:
    """Per-tail sighting history from the ledger: days seen, first/last, dwell,
    extremes, and a recent per-day breakdown. 404 if never logged."""
    if not _HEX_RE.match(hex_id.lower()):
        raise HTTPException(status_code=400, detail="Invalid hex")
    hist = await run_in_threadpool(analytics_store.aircraft_history, hex_id)
    if hist is None:
        raise HTTPException(status_code=404, detail="No history for this aircraft")
    return hist


@router.get("/analytics/export")
async def analytics_export(request: Request, kind: str = "daily") -> Response:
    """Download analytics as streamed CSV. `kind=daily` (per-day traffic) or
    `kind=sightings` (the full per-(hex, day) ledger)."""
    site = request.headers.get("sec-fetch-site")
    if site is not None and site not in ("same-origin", "none"):
        raise HTTPException(status_code=403, detail="Cross-site export refused")
    if kind not in ("daily", "sightings"):
        raise HTTPException(status_code=400, detail="kind must be 'daily' or 'sightings'")
    if not ratelimit.allow("analytics_export", limit=10, window_s=600.0):
        raise HTTPException(status_code=429, detail="Export rate limit exceeded; try again later")
    fname = f"piscope-analytics-{kind}-{time.strftime('%Y%m%d')}.csv"
    return StreamingResponse(
        analytics_store.iter_export_csv(kind),
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="{fname}"'},
    )


@router.get("/analytics/rules")
async def analytics_rules() -> dict[str, Any]:
    """The active notable-aircraft rule set (validated view of
    app/data/notable_rules.json). Read-only by design — this box has no auth,
    so rule edits happen on disk, not over the wire."""
    from ..services import categorize
    return {
        "rules": notable_store.rules(),
        "source": "app/data/notable_rules.json",
        "helicopter_types": sorted(categorize.types_for_category("helicopter")),
    }


# --- Webhooks management ----------------------------------------------------

@router.get("/webhooks")
async def list_webhooks() -> dict[str, Any]:
    try:
        endpoints = json.loads(settings_store.get("webhooks_json") or "[]")
    except Exception:
        endpoints = []
    return {"webhooks": endpoints if isinstance(endpoints, list) else []}


@router.post("/webhooks")
async def save_webhooks(body: dict[str, Any] = Body(...)) -> dict[str, Any]:
    from ..services import webhooks as webhooks_service
    endpoints = body.get("webhooks") or []
    if not isinstance(endpoints, list):
        raise HTTPException(status_code=400, detail="webhooks must be a list")
    clean = webhooks_service.clean_endpoints(endpoints)
    settings_store.set_one("webhooks_json", json.dumps(clean))
    return {"webhooks": clean}


@router.post("/webhooks/test")
async def test_webhook(body: WebhookTestBody) -> dict[str, Any]:
    """Send a sample notification to a single webhook so the user can verify their setup."""
    from ..services import webhooks as webhooks_service
    from ..services._http import validate_external_url_async
    ep = {
        "kind": (body.kind or "generic").lower(),
        "url": body.url or "",
        "types": ["emergency", "military", "watchlist", "rare"],
    }
    if not ep["url"].startswith(("http://", "https://")):
        raise HTTPException(status_code=400, detail="Invalid URL")
    # Surface the SSRF guard's verdict here rather than letting _post_one swallow it —
    # otherwise the "Test" button reports success for a URL we actually refused to hit.
    # _async so slow/dead DNS never stalls the event loop.
    try:
        await validate_external_url_async(ep["url"], resolve=True)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=f"URL blocked: {exc}")
    sample_ac = {"display_name": "SAMPLE", "hex": "abcdef", "type_code": "A320",
                 "distance_nm": 12.3, "squawk": "1234", "altitude_baro": 35000}
    res = await webhooks_service._post_one(
        ep, "Test alert from PiScope Radar — webhook is working.", sample_ac,
        skip_validate=True,
    )
    if res is None:
        return {"ok": True}
    ok, err = res
    if not ok:
        return {"ok": False, "error": err or "delivery failed"}
    return {"ok": True}


# --- Saved views ------------------------------------------------------------


@router.get("/views")
async def list_views() -> dict[str, Any]:
    try:
        views = json.loads(settings_store.get("saved_views_json") or "[]")
    except Exception:
        views = []
    return {"views": views if isinstance(views, list) else []}


@router.post("/views")
async def save_views(body: dict[str, Any] = Body(...)) -> dict[str, Any]:
    views = body.get("views") or []
    if not isinstance(views, list):
        raise HTTPException(status_code=400, detail="views must be a list")
    clean = settings_store.clean_saved_views(views)
    settings_store.set_one("saved_views_json", json.dumps(clean))
    return {"views": clean}


# --- Prometheus-style metrics + DB export/import ---------------------------


@router.get("/metrics", include_in_schema=False)
async def prometheus_metrics() -> Response:
    h = feed_service.health()
    lines = [
        "# HELP piscope_uptime_seconds Process uptime in seconds.",
        "# TYPE piscope_uptime_seconds gauge",
        f"piscope_uptime_seconds {h['uptime_seconds']}",
        "# HELP piscope_polls_total Total poll cycles since start.",
        "# TYPE piscope_polls_total counter",
        f"piscope_polls_total {h['polls']}",
        "# HELP piscope_errors_total Poll cycles that ended in an error.",
        "# TYPE piscope_errors_total counter",
        f"piscope_errors_total {h['errors']}",
        "# HELP piscope_last_poll_duration_ms Duration of the most recent poll cycle.",
        "# TYPE piscope_last_poll_duration_ms gauge",
        f"piscope_last_poll_duration_ms {h['last_poll_duration_ms']}",
        "# HELP piscope_aircraft Current aircraft in coverage.",
        "# TYPE piscope_aircraft gauge",
        f"piscope_aircraft {h['aircraft_count']}",
        "# HELP piscope_subscribers Connected WebSocket clients.",
        "# TYPE piscope_subscribers gauge",
        f"piscope_subscribers {h['subscriber_count']}",
        "# HELP piscope_unique_today Unique aircraft seen today.",
        "# TYPE piscope_unique_today gauge",
        f"piscope_unique_today {h['daily']['unique_aircraft']}",
        "# HELP piscope_max_range_nm_today Maximum range observed today (nm).",
        "# TYPE piscope_max_range_nm_today gauge",
        f"piscope_max_range_nm_today {h['daily']['max_range_nm']}",
    ]
    for name, feed in (h.get("feeds") or {}).items():
        safe = re.sub(r"[^a-z0-9_]", "_", name.lower()) or "feed"
        ok = 1 if feed.get("ok") else 0
        lines.append(f'piscope_feed_ok{{feed="{safe}"}} {ok}')
        if feed.get("duration_ms") is not None:
            lines.append(f'piscope_feed_duration_ms{{feed="{safe}"}} {feed["duration_ms"]}')
        if feed.get("rows") is not None:
            lines.append(f'piscope_feed_rows{{feed="{safe}"}} {feed["rows"]}')
    body = "\n".join(lines) + "\n"
    return Response(content=body, media_type="text/plain; version=0.0.4; charset=utf-8")


# --- Records + bookmarks ---------------------------------------------------


@router.get("/records")
async def list_records() -> dict[str, Any]:
    return {"records": records_store.all_records()}


@router.get("/bookmarks")
async def list_bookmarks() -> dict[str, Any]:
    return {"bookmarks": records_store.list_bookmarks()}


@router.post("/bookmarks/{hex_id}")
async def add_bookmark(hex_id: str, body: dict[str, Any] = Body(default={})) -> dict[str, Any]:
    if not _HEX_RE.match(hex_id.lower()):
        raise HTTPException(status_code=400, detail="Invalid hex")
    try:
        bm = records_store.add_bookmark(
            hex_id,
            label=body.get("label") or "",
            callsign=body.get("callsign"),
            registration=body.get("registration"),
            type_code=body.get("type_code"),
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return bm


@router.delete("/bookmarks/{hex_id}")
async def delete_bookmark(hex_id: str) -> dict[str, Any]:
    if not _HEX_RE.match(hex_id.lower()):
        raise HTTPException(status_code=400, detail="Invalid hex")
    records_store.remove_bookmark(hex_id)
    return {"ok": True}


_EXPORT_README = (
    "PiScope Radar backup.\n\n"
    "For your security, secret values (API keys, SMTP password, AI provider tokens) "
    "have been STRIPPED from this backup. After restoring, re-enter them under "
    "Settings. Everything else (events, records, coverage, settings) restores as-is.\n"
)
# Export and import are the two heaviest operations on the Pi (whole-DB dump /
# rebuild). One of each at a time; extra concurrent requests get a 429 instead of
# queueing up CPU and SD-card I/O. The export bucket also bounds a hostile page
# that loops <img src=/piscope/api/export> (a cross-site GET needs no preflight).
_EXPORT_LOCK = asyncio.Lock()
_IMPORT_LOCK = asyncio.Lock()
_EXPORTS_PER_10_MIN = 10
# A full-year analytics ledger exports to ~40 MB (see services/restore.py). The
# upload is read from Starlette's disk-spooled temp file, never into RAM. Keep the
# lighttpd `server.max-request-size` in install.sh above this.
MAX_IMPORT_UPLOAD_BYTES = 64 * 1024 * 1024


def _build_export_file(db_path: Path) -> str:
    """Write the secret-redacted backup zip to a private temp file and return its
    path. Synchronous + CPU/IO-bound; run via run_in_threadpool. Streams the dump
    into the zip (services/restore.py) so neither the 54 MB dump nor the zip is
    held in memory on the 1 GB Pi; the response then streams the file.

    Secrets are stripped on a throwaway in-memory copy (iter 11), so the live DB is
    untouched. On restore those keys come back blank and must be re-entered."""
    import os
    import tempfile
    from ..services import restore
    fd, path = tempfile.mkstemp(prefix="piscope-export-", suffix=".zip")
    try:
        with os.fdopen(fd, "wb") as fh:
            restore.write_backup_zip(db_path, fh, {
                "exported_at.txt": restore.utc_stamp(),
                "README-RESTORE.txt": _EXPORT_README,
            })
    except BaseException:
        os.unlink(path)
        raise
    return path


@router.get("/export")
async def export_db(request: Request) -> Response:
    """Return the entire database as a downloadable ZIP. Settings + events + history."""
    import os
    from fastapi.responses import FileResponse
    from starlette.background import BackgroundTask

    # The UI downloads this same-origin; nothing legitimate pulls it cross-site.
    site = request.headers.get("sec-fetch-site")
    if site is not None and site not in ("same-origin", "none"):
        raise HTTPException(status_code=403, detail="Cross-site export refused")
    db_path = Path(settings_store.DB_PATH)
    if not db_path.exists():
        raise HTTPException(status_code=404, detail="No database file yet")
    if _EXPORT_LOCK.locked():
        raise HTTPException(status_code=429, detail="An export is already running; try again shortly")
    if not ratelimit.allow("export", limit=_EXPORTS_PER_10_MIN, window_s=600.0):
        raise HTTPException(status_code=429, detail="Export rate limit exceeded; try again later")
    async with _EXPORT_LOCK:
        path = await run_in_threadpool(_build_export_file, db_path)
    fname = f"piscope-backup-{time.strftime('%Y%m%d-%H%M%S')}.zip"
    return FileResponse(path, media_type="application/zip", filename=fname,
                        background=BackgroundTask(os.unlink, path))


@router.post("/import")
async def import_db(request: Request, file: UploadFile = File(...)) -> dict[str, Any]:
    """Restore from a PiScope Radar backup .zip (the file produced by /api/export).

    Strategy: validate the dump and rebuild it into a brand-new SQLite file with the
    canonical schema (services/restore.py — size caps, whitelist authorizer, per-row
    settings validation), atomically move that over the live DB, and ask the feed
    service to re-init. Caller should reload the UI.
    """
    # CSRF hardening. multipart/form-data is a CORS "simple request" — a hostile
    # page could otherwise auto-submit a <form> that wipes/replaces the whole DB
    # with no JS, no auth, cross-origin. Requiring a non-safelisted header forces
    # the browser to send a CORS preflight first, which this no-CORS box never
    # answers, so cross-origin reaches die at the preflight. Same-origin callers
    # (the real UI) set the header freely; see static/app.js. (Not a secret: a
    # non-browser LAN client can send it — the restore validation below is what
    # makes a hostile file harmless.)
    if request.headers.get("x-piscope-import", "").strip() != "1":
        raise HTTPException(status_code=403, detail="Missing X-PiScope-Import header")
    from ..services import restore

    # Size from the spooled file itself (UploadFile.size can be None for some
    # clients). The old code read at most 20 MB and silently truncated anything
    # bigger, which then failed as "not a valid zip".
    upload = file.file
    upload.seek(0, 2)
    size = upload.tell()
    upload.seek(0)
    if not size:
        raise HTTPException(status_code=400, detail="Empty file")
    if size > MAX_IMPORT_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail=(
            f"Backup file is larger than {MAX_IMPORT_UPLOAD_BYTES // (1024 * 1024)} MB"))
    def _swap_restored_db() -> None:
        import os
        if db_path.exists():
            # Flush the old WAL into the main file, then snapshot it as a recovery point so a
            # mistaken import is reversible and the .bak is internally consistent. Best-effort.
            try:
                old = sqlite3.connect(db_path)
                try:
                    old.execute("PRAGMA wal_checkpoint(TRUNCATE)")
                finally:
                    old.close()
                bak_path = db_path.with_name(db_path.name + ".pre-import.bak")
                shutil.copy2(db_path, bak_path)
                os.chmod(bak_path, 0o600)
            except (sqlite3.Error, OSError) as exc:
                log.warning("pre-import backup failed (continuing with restore): %s", exc)
        # Remove stale WAL/SHM sidecars before AND after the rename so no concurrent
        # reader can pair the new inode with an unrelated old WAL.
        sidecars = [db_path.with_name(s) for s in (db_path.name + "-wal", db_path.name + "-shm")]
        for sc in sidecars:
            sc.unlink(missing_ok=True)
        # Atomically replace the live DB. Path.replace is a single rename — never leaves
        # a window with no database at all.
        tmp_path.replace(db_path)
        for sc in sidecars:
            sc.unlink(missing_ok=True)
        # Re-apply schema/pragmas/migrations, then drop the now-stale in-memory caches so
        # reads reflect the restored data rather than the pre-import values.
        settings_store.init_db()
        settings_store.reload_cache()

    if _IMPORT_LOCK.locked() or _EXPORT_LOCK.locked():
        raise HTTPException(status_code=429, detail="An import or export is already running")
    async with _IMPORT_LOCK, _EXPORT_LOCK:
        db_path = Path(settings_store.DB_PATH)
        tmp_path = db_path.with_name(db_path.name + ".import.tmp")
        # Heavy (whole-DB rebuild) → worker thread, so the feed / WS / SSE keep going.
        try:
            report = await run_in_threadpool(restore.restore_zip, upload, tmp_path)
        except restore.RestoreError as exc:
            raise HTTPException(status_code=400, detail=str(exc))
        except sqlite3.Error as exc:
            raise HTTPException(status_code=400, detail=f"Could not restore: {exc}")
        log.info("import validated: %d statements in %.1fs; rows=%s; settings reset=%s",
                 report["statements"], report["seconds"], report["rows"], report["settings_reset"])
        # Pause the feed so nothing writes while we swap the file out from under it.
        await feed_service.stop()
        try:
            await run_in_threadpool(_swap_restored_db)
            insights_store._KNOWN_TYPES = None
            _EXPENSIVE_READS.clear()
        finally:
            await feed_service.start()
    msg = "Database restored; please refresh the page."
    if report["settings_reset"]:
        msg += (" These settings in the backup were invalid and were reset to defaults: "
                + ", ".join(report["settings_reset"]) + ".")
    return {"ok": True, "message": msg, "settings_reset": report["settings_reset"]}


# --- AI explain (iteration 5) -----------------------------------------------
# The payload allow-list that used to live here is now the AircraftBrief Pydantic
# model near the top of this file (iter 11) — same fields, with extra='ignore'.


def _provider_model_label() -> str:
    """Best-effort 'what model is this going to call?' string for the UI.
    Returns a vendor-specific default when the user hasn't set one explicitly,
    so the status pill always has something to show."""
    name = ai_svc.active_provider_name()
    if name == "ollama":
        return (settings_store.get("ollama_model") or "").strip()
    if name == "cloud_api":
        from ..services.ai.cloud_api import DEFAULT_MODELS, _vendor
        configured = (settings_store.get("cloud_api_model") or "").strip()
        return configured or DEFAULT_MODELS.get(_vendor(), "")
    if name == "claude_cli":
        # The shim picks the model; we have no model name here.
        return "claude (via shim)"
    return ""


@router.get("/explain/status")
async def explain_status() -> dict[str, Any]:
    """Cheap predicate the frontend uses to decide whether to show the "Explain" button.
    Doesn't actually call the provider — only reports the configured-ness of the feature.

    Response shape:
        {
          "configured": bool,                      # any provider ready?
          "provider": {"name", "configured", "model",
                       "reachable", "checked_at", "error"},   # cached ping (P2-1)
          "model": "...", "url_set": bool          # legacy Ollama fields, kept for back-compat
        }
    """
    name = ai_svc.active_provider_name()
    configured = ai_svc.is_configured()
    reach = ai_svc.reachability() if configured else {"reachable": None, "checked_at": None, "error": None}
    return {
        "configured": configured,
        "provider": {
            "name": name,
            "configured": configured,
            "model": _provider_model_label(),
            # Last background ping (None = not probed yet). Never blocks this call.
            "reachable": reach["reachable"],
            "checked_at": reach["checked_at"],
            "error": reach["error"],
        },
        # Legacy fields — pre-iteration-7 clients (cached HTML on a stale browser) read these.
        # They will be removed once we're confident no one's still on the old shell.
        "model": settings_store.get("ollama_model") or "",
        "url_set": bool((settings_store.get("ollama_url") or "").strip()),
    }


@router.post("/explain")
async def explain(body: AircraftBrief) -> dict[str, Any]:
    """Generate a short natural-language brief for one aircraft."""
    # Bound how fast this unauthenticated endpoint can drive (billed) AI calls.
    if not ratelimit.allow("ai", limit=_AI_CALLS_PER_MIN, window_s=60.0):
        raise HTTPException(status_code=429, detail="AI rate limit exceeded; try again shortly")
    if not ai_svc.is_configured():
        raise HTTPException(status_code=503, detail="AI explanations not configured")
    # Model already validated shape + required hex; extra keys dropped. Nones trimmed so
    # the prompt builder's `.get()` checks behave as before.
    payload = body.model_dump(exclude_none=True)
    result = await ai_svc.explain(payload)
    # 200 with an envelope (including "unavailable") rather than 5xx — the frontend renders
    # an inline error instead of a console-spew red 500.
    return result


@router.post("/explain/followup")
async def explain_followup(body: FollowupBody) -> dict[str, Any]:
    """Follow-up question about an aircraft the user has already seen the brief for.

    Body shape (validated by FollowupBody):
      {
        "aircraft": {hex, callsign, ...},          # same fields as /api/explain
        "history":  [{"role": "user"|"assistant", "content": "..."}, ...],
        "question": "..."                          # 1–500 chars
      }

    Caching deliberately skipped — each conversation is unique and a stale
    answer to a follow-up would be more confusing than helpful. Token cost is
    bounded by the `ai_chat_max_turns` setting (default 5 exchanges).
    """
    if not ratelimit.allow("ai", limit=_AI_CALLS_PER_MIN, window_s=60.0):
        raise HTTPException(status_code=429, detail="AI rate limit exceeded; try again shortly")
    if not ai_svc.is_configured():
        raise HTTPException(status_code=503, detail="AI explanations not configured")

    payload = body.aircraft.model_dump(exclude_none=True)
    history = [{"role": t.role, "content": t.content} for t in body.history]

    max_turns = settings_store.get("ai_chat_max_turns") or 5
    try:
        max_turns = int(max_turns)
    except (TypeError, ValueError):
        max_turns = 5
    max_turns = max(1, min(max_turns, 20))

    from ..services.ai._common import build_followup_prompt, cap_response
    prompt = build_followup_prompt(payload, history, body.question, max_turns=max_turns)
    text = await ai_svc.generate(prompt, num_predict=240, temperature=0.5)
    provider = ai_svc.active_provider_name()
    if not text:
        return {"source": "unavailable", "error": f"no response from {provider}", "provider": provider}
    return {"text": cap_response(text), "source": "ai", "provider": provider}


@router.post("/ollama/test")
async def ollama_test() -> dict[str, Any]:
    """Settings → AI test-connection button. Returns reachability + a list of models so
    the user can confirm their configured model exists. Explicitly pings the Ollama
    provider regardless of the active provider — this is the per-provider Ollama test."""
    return await _ollama_provider.ping()


@router.post("/cloud-api/test")
async def cloud_api_test() -> dict[str, Any]:
    """Settings → Cloud API test-connection button. Pings the cloud_api provider with
    the currently-configured vendor + key, returns the vendor's models list."""
    return await _cloud_api_provider.ping()


@router.post("/claude-cli/test")
async def claude_cli_test() -> dict[str, Any]:
    """Settings → Claude CLI test-connection button. Hits the shim's /health endpoint
    so the user can confirm the shim is reachable and the bearer token (if any) matches."""
    return await _claude_cli_provider.ping()


# --- Daily digest (iteration 5) ---------------------------------------------


@router.get("/digest")
async def digest_latest() -> dict[str, Any]:
    """Return the most-recently-persisted digest. The frontend uses this to render the
    Stats → Today card. If nothing has been generated yet, returns `null`."""
    latest = digest_svc.get_latest()
    return {"digest": latest}


@router.post("/digest/run")
async def digest_run() -> dict[str, Any]:
    """Build and deliver a digest right now — used by the "Send test digest" button."""
    # Digest runs AI commentary + (optionally) SMTP — share the AI spend cap so
    # this can't be hammered to burn tokens / mailserver connections.
    if not ratelimit.allow("ai", limit=_AI_CALLS_PER_MIN, window_s=60.0):
        raise HTTPException(status_code=429, detail="Rate limit exceeded; try again shortly")
    try:
        d = await digest_svc.run_digest(with_ai=True)
        return {"ok": True, "digest": d}
    except Exception as exc:
        log.exception("digest run failed")
        raise HTTPException(status_code=500, detail=f"{type(exc).__name__}: {exc}")


@router.post("/digest/weekly/run")
async def weekly_digest_run() -> dict[str, Any]:
    """Build and deliver the weekly summary right now — Settings → Digest →
    "Send weekly summary now". Templated-only (no AI spend), but shares the
    same rate bucket so the unauthenticated endpoint can't be hammered into
    webhook spam."""
    if not ratelimit.allow("ai", limit=_AI_CALLS_PER_MIN, window_s=60.0):
        raise HTTPException(status_code=429, detail="Rate limit exceeded; try again shortly")
    try:
        d = await digest_svc.run_weekly_digest()
        return {"ok": True, "digest": d}
    except Exception as exc:
        log.exception("weekly digest run failed")
        raise HTTPException(status_code=500, detail=f"{type(exc).__name__}: {exc}")


# --- Dashboard integration (iter 9.2) ---------------------------------------
#
# `/api/dashboard/*` is the public-facing surface for external dashboards
# (jacknet-home, anything anyone wants to build) to consume PiScope data
# without iframing the full map. Endpoints under this prefix follow the
# `{success, data, error}` envelope convention shared with similar projects.

@router.get("/dashboard/summary")
async def dashboard_summary(
    lat: float,
    lon: float,
    radius_km: float = 50.0,
    filters: Optional[str] = None,
    top: int = 3,
    min_alt: Optional[float] = None,
    max_alt: Optional[float] = None,
    min_speed: Optional[float] = None,
    overhead_threshold_s: float = 60.0,
    overhead_radius_km: float = 2.0,
) -> Response:
    """Read-only summary for dashboard widgets: counts by category, nearest
    contact, overhead-imminent list, top-N highlights. 5 s response cache."""
    # Sanity-bound inputs to prevent abusive computations / coordinate typos.
    if not (-90 <= lat <= 90) or not (-180 <= lon <= 180):
        return JSONResponse(status_code=400, content={"success": False, "data": None,
                                                       "error": "lat/lon out of range"})
    # Query floats accept "inf"/"nan"; the cache key int()s the optional filters,
    # which raised (500) on them. Refuse non-finite values with the usual envelope.
    numeric = (radius_km, overhead_threshold_s, overhead_radius_km, min_alt, max_alt, min_speed)
    if any(v is not None and not math.isfinite(v) for v in numeric):
        return JSONResponse(status_code=400, content={"success": False, "data": None,
                                                       "error": "parameters must be finite numbers"})
    radius_km = max(0.1, min(float(radius_km), 500.0))
    top = max(1, min(int(top), 10))
    overhead_threshold_s = max(5.0, min(float(overhead_threshold_s), 300.0))
    overhead_radius_km = max(0.1, min(float(overhead_radius_km), 50.0))

    cache_key = (round(lat, 4), round(lon, 4), round(radius_km, 1),
                 filters or "", top,
                 None if min_alt is None else int(min_alt),
                 None if max_alt is None else int(max_alt),
                 None if min_speed is None else int(min_speed),
                 round(overhead_threshold_s, 1), round(overhead_radius_km, 2))
    cached = dashboard_svc.cache_get(cache_key)
    if cached is not None:
        return JSONResponse(content={"success": True, "data": cached, "error": None},
                            headers={"Cache-Control": "public, max-age=5"})

    # Cache miss → we're about to do the expensive single-pass recompute
    # (haversine + overhead projection over the whole feed). Cheap cache hits
    # above don't count; only genuine recomputes do, so an attacker jittering
    # coords to dodge the cache gets capped while real dashboards (stable coords,
    # one recompute per 5 s TTL) sail through.
    if not ratelimit.allow("dashboard_recompute", limit=_DASHBOARD_RECOMPUTES_PER_MIN, window_s=60.0):
        return JSONResponse(status_code=429,
                            content={"success": False, "data": None, "error": "rate_limited"})

    # Pull live state from feed_service. snapshot() builds full aircraft dicts;
    # we iterate them once to build the summary.
    snap = feed_service.snapshot()
    health = feed_service.health()
    data = dashboard_svc.build_summary(
        snap.get("aircraft") or [],
        observer_lat=lat,
        observer_lon=lon,
        radius_km=radius_km,
        filters=filters,
        top=top,
        min_alt=min_alt,
        max_alt=max_alt,
        min_speed=min_speed,
        overhead_threshold_s=overhead_threshold_s,
        overhead_radius_km=overhead_radius_km,
        feed_total_messages=int(snap.get("total_messages") or 0),
        feed_uptime_seconds=float(health.get("uptime_seconds") or 0.0),
        feed_last_poll_at=snap.get("last_ok_at"),
        feed_connection_state=str(snap.get("connection_state") or "unknown"),
        daily_unique_count=int((health.get("daily") or {}).get("unique_aircraft") or 0),
        watchlist=dashboard_svc.parse_watchlist(),
    )
    dashboard_svc.cache_set(cache_key, data)
    return JSONResponse(content={"success": True, "data": data, "error": None},
                        headers={"Cache-Control": "public, max-age=5"})


@router.get("/dashboard/categorize")
async def dashboard_categorize_stats() -> dict[str, Any]:
    """Diagnostic for the categorization table. Returns size + currently-loaded
    categories. Useful when extending app/data/type_categories.json."""
    from ..services import categorize
    return {
        "table_size": categorize.table_size(),
        "categories": list(categorize.CATEGORIES),
    }


def _require_valid_observer(lat: Optional[float], lon: Optional[float]) -> None:
    """Raise HTTP 400 if a supplied observer lat/lon is out of range. Both are optional
    on the events stream (absent = no location filter), so validate only what's given.
    Longitude spans the full -180..180; an earlier -90 lower bound wrongly rejected the
    western hemisphere (the Americas / Pacific)."""
    if lat is not None and not (-90 <= lat <= 90):
        raise HTTPException(status_code=400, detail="lat out of range")
    if lon is not None and not (-180 <= lon <= 180):
        raise HTTPException(status_code=400, detail="lon out of range")


@router.get("/dashboard/events")
async def dashboard_events(
    request: Request,
    lat: Optional[float] = None,
    lon: Optional[float] = None,
    radius_km: float = 50.0,
) -> StreamingResponse:
    """Server-Sent Events stream of significant aircraft events (iter 9.3).

    Emits: `emergency`, `emergency_resolved`, `military`, `watchlist`, `rare`,
    and periodic `heartbeat`. If `lat`/`lon` are supplied, events with known
    coordinates outside `radius_km` are filtered out — events without coords
    (e.g. emergency_resolved due to coverage loss) always pass through.

    Reconnects via the standard SSE `Last-Event-ID` header replay anything
    that's still in the ring buffer (~500 most recent events).
    """
    from ..services import events_bus
    from ..services.dashboard import haversine_km

    _require_valid_observer(lat, lon)
    if not math.isfinite(radius_km):
        raise HTTPException(status_code=400, detail="radius_km must be a finite number")
    radius_km = max(0.1, min(float(radius_km), 1000.0))
    # Cheap pre-check so a full bus answers 503 before the stream starts; the
    # subscribe() inside the generator enforces the cap for real.
    if events_bus.at_capacity():
        raise HTTPException(status_code=503, detail="Too many event-stream subscribers; try again later",
                            headers={"Retry-After": "30"})

    # Last-Event-ID for replay-after-reconnect. Header is preferred; query
    # `since` is an explicit fallback for clients that can't set it.
    last_id_raw = request.headers.get("Last-Event-ID") or request.query_params.get("since") or "0"
    try:
        last_id = int(last_id_raw)
    except (TypeError, ValueError):
        last_id = 0

    async def stream():
        # Initial server-comment line nudges proxies (and tells the browser
        # the stream is alive immediately).
        yield ":piscope dashboard events stream\n\n"
        # Recommended client retry on disconnect (5 s).
        yield "retry: 5000\n\n"

        try:
            sub = events_bus.subscribe(start_after_id=last_id)
        except events_bus.SubscriberLimitError:
            # Lost the race to the cap between the pre-check and here.
            yield "event: error\ndata: {\"error\": \"too_many_subscribers\"}\n\n"
            return
        loop_done = False
        try:
            while not loop_done:
                try:
                    # Race the next bus event against a 25 s heartbeat. sub.next()
                    # is a plain coroutine over a queue — cancelling it on timeout
                    # (what wait_for does) leaves the subscription intact, so the
                    # heartbeat holds the connection open instead of tearing the
                    # stream down (iteration 13; see events_bus.Subscription).
                    try:
                        ev = await asyncio.wait_for(sub.next(), timeout=25.0)
                    except asyncio.TimeoutError:
                        yield f"event: heartbeat\ndata: {json.dumps({'as_of': time.time()})}\n\n"
                        continue

                    # Location filter — events without coords always pass.
                    if (lat is not None and lon is not None
                            and ev.lat is not None and ev.lon is not None):
                        d = haversine_km(lat, lon, ev.lat, ev.lon)
                        if d > radius_km:
                            continue

                    payload = {
                        "hex": ev.hex,
                        "ts": ev.ts,
                        "lat": ev.lat,
                        "lon": ev.lon,
                        **(ev.data or {}),
                    }
                    yield f"id: {ev.id}\nevent: {ev.kind}\ndata: {json.dumps(payload)}\n\n"
                except asyncio.CancelledError:
                    # Client disconnected — stop cleanly (re-raised after cleanup).
                    loop_done = True
                    raise
                except Exception as exc:
                    # Don't kill the stream over one bad event — log + send a comment
                    # so the client knows something happened but isn't disconnected.
                    log.warning("dashboard SSE stream error: %s", exc)
                    yield f": error: {type(exc).__name__}\n\n"
        finally:
            # Always detach the subscription from the bus, however the stream ends
            # (client disconnect, cancellation, server shutdown).
            sub.close()

    return StreamingResponse(
        stream(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache, no-transform",
            "X-Accel-Buffering": "no",   # nginx / lighttpd: don't buffer
            "Connection": "keep-alive",
        },
    )


@router.get("/dashboard/events/stats")
async def dashboard_events_stats() -> dict[str, Any]:
    """Bus diagnostics — current subscriber count + ring size + latest event id.
    Cheap, intended for the dashboard agent's debug overlays."""
    from ..services import events_bus
    return {
        "subscribers": events_bus.subscriber_count(),
        "subscriber_limit": events_bus.MAX_SUBSCRIBERS,
        "ring_size": events_bus.ring_size(),
        "latest_event_id": events_bus.latest_event_id(),
    }
