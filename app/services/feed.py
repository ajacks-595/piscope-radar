from __future__ import annotations

import asyncio
import json
import logging
import time
from collections import deque
from datetime import datetime, timezone
from typing import Any, Optional

import httpx

from ..models.aircraft import Aircraft, aircraft_from_wire, haversine_nm
from . import analytics as analytics_store
from . import backups as backups_store
from . import events as events_store
from . import events_bus
from . import hexdb as hexdb_service
from . import insights as insights_store
from . import notable as notable_store
from . import records as records_store
from . import settings as settings_store
from . import webhooks as webhooks_service
from ._http import validate_external_url, validate_external_url_async, _BLOCKED_METADATA_HOSTS, LRUCache  # noqa: F401


log = logging.getLogger("piscope.feed")

ADSB_LOL_URL = "https://api.adsb.lol/v2/lat/{lat}/lon/{lon}/dist/{nm}"
def _first_coord(*values: Any, default: float) -> float:
    """First of `values` that is set (not None / ""), as a float; else `default`."""
    for v in values:
        if v not in (None, ""):
            return float(v)
    return default


# Concurrent live-map WebSocket clients (one per open browser tab). Each receives
# every broadcast, so the Pi 3 saturates well before this; it bounds memory/FDs.
MAX_WS_SUBSCRIBERS = 100
# Seconds an aircraft must be out of coverage before its trail is dropped and its
# military/emergency/watchlist alert de-dup re-arms.
REARM_GRACE_S = 120
# Debounce for clearing an active emergency alert when an aircraft reports an
# explicit non-emergency squawk (single-frame Mode-S glitches / squawk=None no
# longer spam emergency + emergency_resolved).
_EMERGENCY_CLEAR_S = 15.0
_MAX_ENRICH_PENDING = 1024
_MERGE_FIELDS = (
    "lat", "lon", "callsign", "registration", "type_code", "category",
    "altitude_baro", "altitude_geom", "ground_speed", "ias", "tas", "mach",
    "track", "mag_heading", "true_heading", "baro_rate", "geom_rate", "rssi",
)
# NB: validate_external_url is imported from _http above (shared with webhooks.py
# to avoid an import cycle). feed's callers use the default resolve=False — the
# feed URL is admin-set and polled every cycle, so no per-poll DNS lookup.


class FeedService:
    """Polls a tar1090 (or adsb.lol) JSON feed and keeps an in-memory aircraft store.

    Subscribers (e.g. the WebSocket endpoint) receive a snapshot after each successful poll
    via async queues registered through `subscribe()`.
    """

    def __init__(self) -> None:
        self.aircraft: dict[str, Aircraft] = {}
        # hex → deque of (lat, lon, ts, altitude_baro_or_None, ground_speed_or_None)
        self.trails: dict[str, deque[tuple[float, float, float, Optional[int], Optional[float]]]] = {}
        self.receiver: Optional[dict[str, float]] = None
        self.connection_state: str = "idle"            # idle | polling | error
        self.last_error: Optional[str] = None
        self.total_messages: int = 0
        self.last_poll_at: float = 0.0
        self.last_ok_poll_at: float = 0.0
        self._receiver_probed: bool = False
        self._last_receiver_probe_at: float = 0.0
        self.feed_now: float = 0.0
        # Receiver health counters surfaced through /api/health and the topbar.
        self.start_time: float = time.time()
        self.poll_count: int = 0
        self.error_count: int = 0
        self.last_poll_duration_ms: float = 0.0
        # Watchdog: track the most recent successful-feed timestamp so we can detect an outage
        # and fire a `feed_down` webhook once (then re-arm + fire `feed_recovered` when polls succeed).
        # `_watchdog_armed=True` means "ready to fire feed_down on the next sustained outage".
        self._last_any_feed_ok_at: float = time.time()
        self._watchdog_armed: bool = True
        self._outage_notified: bool = False
        # Component-level perf so we can tell HTTP-fetch wait from SQL/CPU work.
        self.last_fetch_ms: float = 0.0
        self.last_sql_ms: float = 0.0
        self.last_process_ms: float = 0.0
        # Per-feed status (multi-receiver support). Keyed by feed-source name.
        self.feed_status: dict[str, dict[str, Any]] = {}

        # Daily aggregates. Reset when the date rolls over.
        self._daily_date: str = datetime.now(timezone.utc).strftime("%Y-%m-%d")
        self._daily_unique: set[str] = set()
        self._daily_max_range: float = 0.0
        self._daily_emergencies: set[str] = set()
        self._daily_military: set[str] = set()

        # De-dup for event emission. Re-armed when an aircraft leaves coverage.
        self._notified_military: set[str] = set()
        self._notified_emergency: set[str] = set()
        self._notified_watchlist: set[str] = set()
        # When an emergency squawk first appeared. Used to emit `emergency_resolved`
        # bus events with the squawk's lifetime when the aircraft drops the
        # emergency code (or leaves coverage).
        self._emergency_started_at: dict[str, float] = {}
        # First poll where an active emergency reported an explicit normal squawk.
        self._emergency_clear_since: dict[str, float] = {}
        # Last poll each notified hex was in coverage — drives the re-arm grace.
        self._notified_last_seen: dict[str, float] = {}

        # Snapshot persistence cadence — every Nth poll write to feed_snapshots. Read from
        # settings on each poll so it can be retuned without a restart.
        self._snapshot_counter = 0
        self._next_prune_at = 0.0
        # Trail deltas: per-poll map of hex → newest trail point (only set if the position
        # changed this poll). Frontends append these to their local trail history; the
        # full history is sent only on initial WS connect (see `snapshot()`).
        self._last_trail_appends: dict[str, tuple] = {}
        # Cache of decoded settings + the version that produced it; lets the poll loop
        # skip the per-cycle JSON merge when nothing changed.
        self._settings_cached: Optional[dict[str, Any]] = None
        self._settings_cache_version: int = -1

        self._subscribers: list[asyncio.Queue] = []
        self._task: Optional[asyncio.Task] = None
        self._enrich_task: Optional[asyncio.Task] = None
        self._stop = asyncio.Event()
        self._client: Optional[httpx.AsyncClient] = None

        # Hex IDs queued for hexdb type-enrichment. Some tar1090 deployments omit `t` for many
        # aircraft, so we backfill the ICAO type code from hexdb in the background.
        # `_enrich_pending` drains as the loop pops it, so it's self-bounding. The other two
        # accumulate per unique hex over the process lifetime, so they're LRU-bounded (iter 11):
        # eviction is harmless — worst case a returning aircraft gets re-enriched once. Accessed
        # via .get() (which refreshes recency) so aircraft continuously in view stay warm.
        self._enrich_pending: set[str] = set()
        self._enriched_hexes = LRUCache(max_size=8192)   # hex -> True (bounded set)
        # Map hex → ICAO type code we've discovered via hexdb. Lets subsequent polls reuse it.
        self._known_types = LRUCache(max_size=8192)
        # Types discovered by the enrichment loop but not yet written to seen_types. Drained
        # into the poll batch so we don't open competing write transactions on SQLite.
        self._pending_type_records: list[str] = []
        # Analytics ledger buffer (analytics feature): coalesces per-(hex, day) sighting
        # rows + per-hour traffic counters in memory; flushed inside the poll batch.
        self._analytics = analytics_store.SightingsBuffer()

    # --- lifecycle -----------------------------------------------------------

    async def start(self) -> None:
        if self._task is not None:
            return
        self._client = httpx.AsyncClient(timeout=8.0, follow_redirects=False)
        self._stop.clear()
        self._seed_daily_counters()
        self._task = asyncio.create_task(self._run(), name="feed-poll-loop")
        self._enrich_task = asyncio.create_task(self._enrichment_loop(), name="feed-type-enrich")
        log.info("FeedService started")

    def _seed_daily_counters(self) -> None:
        """Restore today's in-memory daily aggregates from durable state after a
        restart. Without this, every restart wiped `_daily_unique` and the next
        `update_daily_stats` overwrote today's count with "aircraft seen since the
        restart" (e.g. 674 → 46 observed during the analytics-phase-1 deploy).
        The sighting ledger gives the unique set back; the events table gives the
        emergency/military sets. `_daily_max_range` needs no seed — daily_stats
        already MAXes that column on upsert. Best-effort: a failure just means the
        old fresh-counter behaviour."""
        try:
            self._daily_unique |= analytics_store.seen_hexes_for_date(self._daily_date)
            midnight_ts = datetime.strptime(self._daily_date, "%Y-%m-%d").replace(
                tzinfo=timezone.utc).timestamp()
            self._daily_emergencies |= events_store.distinct_event_hexes_since(
                midnight_ts, "emergency")
            self._daily_military |= events_store.distinct_event_hexes_since(
                midnight_ts, "military")
            if self._daily_unique:
                log.info("daily counters re-seeded: %d unique / %d emergency / %d military",
                         len(self._daily_unique), len(self._daily_emergencies),
                         len(self._daily_military))
        except Exception as exc:
            log.warning("daily counter seeding failed (continuing fresh): %s", exc)

    async def stop(self) -> None:
        self._stop.set()
        for t in (self._task, self._enrich_task):
            if t:
                t.cancel()
                try:
                    await t
                except (asyncio.CancelledError, Exception):
                    pass
        if self._client:
            await self._client.aclose()
        self._task = None
        self._enrich_task = None
        self._client = None
        # Flush any buffered sighting rows so a clean shutdown doesn't lose the
        # last ~30 s of dwell / last-seen data. Best-effort — never block shutdown.
        try:
            with settings_store.batch() as conn:
                self._analytics.flush(conn, force=True)
        except Exception as exc:
            log.warning("final analytics flush failed: %s", exc)

    async def _enrichment_loop(self) -> None:
        """Drain `_enrich_pending` slowly so we don't hammer hexdb. ~one lookup per 0.2 s."""
        while not self._stop.is_set():
            try:
                if self._enrich_pending:
                    hex_id = self._enrich_pending.pop()
                    try:
                        result = await hexdb_service.lookup(hex_id)
                    except Exception:
                        result = None
                    # Only mark enriched once lookup() returned a definite result
                    # (dict or {}), not None (transient 429/5xx/network failure),
                    # so transient errors can be retried after hexdb backoff expires.
                    if result is not None:
                        self._enriched_hexes.set(hex_id, True)
                    if result:
                        icao_type = (result.get("icao_type_code") or "").strip().upper()
                        if icao_type:
                            self._known_types.set(hex_id, icao_type)
                            # Defer the write — the next poll's batch will flush it. This avoids
                            # opening a competing SQLite write transaction every 0.2 s, which
                            # was causing the poll loop to block for the busy_timeout (5 s).
                            self._pending_type_records.append(icao_type)
                            # Backfill the live record so the next snapshot carries the type.
                            cur = self.aircraft.get(hex_id)
                            if cur and not cur.type_code:
                                cur.type_code = icao_type
                await asyncio.sleep(0.2)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                log.warning("enrichment loop error: %s", exc)
                await asyncio.sleep(1.0)

    # --- pub/sub -------------------------------------------------------------

    def subscribe(self) -> Optional[asyncio.Queue]:
        """Attach a WebSocket subscriber, or return None at MAX_WS_SUBSCRIBERS
        (2026-11-08 P2-4: the list was unbounded, so one LAN client could open
        sockets until the Pi ran out of memory / file descriptors)."""
        if len(self._subscribers) >= MAX_WS_SUBSCRIBERS:
            return None
        q: asyncio.Queue = asyncio.Queue(maxsize=4)
        self._subscribers.append(q)
        return q

    def unsubscribe(self, q: asyncio.Queue) -> None:
        if q in self._subscribers:
            self._subscribers.remove(q)

    def _broadcast(self, payload: dict[str, Any]) -> None:
        # Pre-serialise to JSON text once per broadcast instead of once per subscriber.
        # Before iter-10 the WS endpoint called `ws.send_json(payload)` which did its
        # own json.dumps for every connected client — `iterencode` showed up as ~6%
        # of active CPU in the profile. With one dumps here, each subscriber just
        # ships the same string via `ws.send_text`.
        try:
            text = json.dumps(payload, default=str, separators=(",", ":"))
        except Exception as exc:
            log.warning("broadcast serialise failed: %s", exc)
            return
        for q in list(self._subscribers):
            try:
                if q.full():
                    # Drop the oldest queued snapshot if a client is slow — we don't want unbounded growth.
                    try:
                        q.get_nowait()
                    except asyncio.QueueEmpty:
                        pass
                q.put_nowait(text)
            except Exception as exc:
                log.warning("broadcast to subscriber failed: %s", exc)

    # --- snapshot for new connections ---------------------------------------

    def snapshot(self) -> dict[str, Any]:
        """Full snapshot — sent on initial WS connect and from the REST fallback. The live
        broadcast (`broadcast_payload`) is much smaller because it only ships new trail points
        rather than the full trail history per aircraft."""
        return {
            "type": "aircraft_update",
            "now": self.feed_now,
            "polled_at": self.last_poll_at,
            "last_ok_at": self.last_ok_poll_at,
            "aircraft": [a.to_json() for a in self.aircraft.values()],
            "receiver": self.receiver,
            "connection_state": self.connection_state,
            "last_error": self.last_error,
            "total_messages": self.total_messages,
            "trails": {hex_id: list(pts) for hex_id, pts in self.trails.items()},
            "trails_full": True,    # tells the client to replace its trail state
            "feeds": self.feed_status,
        }

    def broadcast_payload(self) -> dict[str, Any]:
        """Slim payload for WS broadcasts. Sends just the most recently appended trail
        point per aircraft as `trail_appends` instead of the full 30-point history — the
        client merges these into its local trail state. Saves ~70% of WS bandwidth.
        """
        return {
            "type": "aircraft_update",
            "now": self.feed_now,
            "polled_at": self.last_poll_at,
            "last_ok_at": self.last_ok_poll_at,
            "aircraft": [a.to_json() for a in self.aircraft.values()],
            "receiver": self.receiver,
            "connection_state": self.connection_state,
            "last_error": self.last_error,
            "total_messages": self.total_messages,
            "trail_appends": self._last_trail_appends,
            "feeds": self.feed_status,
        }

    def health(self) -> dict[str, Any]:
        uptime = time.time() - self.start_time
        return {
            "uptime_seconds": round(uptime, 1),
            "polls": self.poll_count,
            "errors": self.error_count,
            "last_poll_duration_ms": round(self.last_poll_duration_ms, 1),
            "last_fetch_ms": round(self.last_fetch_ms, 1),
            "last_sql_ms": round(self.last_sql_ms, 1),
            "last_process_ms": round(self.last_process_ms, 1),
            "polls_per_min": round((self.poll_count / max(1, uptime)) * 60.0, 2),
            "connection_state": self.connection_state,
            "last_error": self.last_error,
            "receiver": self.receiver,
            "feeds": self.feed_status,
            "subscriber_count": len(self._subscribers),
            "subscriber_limit": MAX_WS_SUBSCRIBERS,
            "aircraft_count": len(self.aircraft),
            "trails_count": len(self.trails),
            "daily": {
                "date": self._daily_date,
                "unique_aircraft": len(self._daily_unique),
                "max_range_nm": round(self._daily_max_range, 1),
                "emergencies": len(self._daily_emergencies),
                "military_seen": len(self._daily_military),
            },
        }

    # --- poll loop -----------------------------------------------------------

    async def _run(self) -> None:
        # Probe receiver position once at startup (best effort).
        await self._try_load_receiver()
        while not self._stop.is_set():
            try:
                await self._poll_once()
            except Exception as exc:
                log.exception("poll cycle failed: %s", exc)
                self.connection_state = "error"
                self.last_error = str(exc)
                self.error_count += 1
            # Defensive parse: this line sits OUTSIDE the try/except above, so a
            # non-numeric stored value would otherwise raise here and permanently
            # kill the poll task (the write-time validator now prevents storing
            # one, but a pre-validator DB or direct DB edit must not be fatal).
            try:
                interval = max(1, min(int(float(settings_store.get("poll_interval") or 2)), 120))
            except (TypeError, ValueError):
                interval = 2
            try:
                await asyncio.wait_for(self._stop.wait(), timeout=interval)
            except asyncio.TimeoutError:
                pass

    def refresh_receiver_from_settings(self) -> None:
        """Apply stored receiver_lat/receiver_lon immediately (PSCO-03)."""
        lat = settings_store.get("receiver_lat")
        lon = settings_store.get("receiver_lon")
        if lat is not None and lon is not None and lat != "" and lon != "":
            try:
                self.receiver = {"lat": float(lat), "lon": float(lon)}
            except (TypeError, ValueError):
                pass

    async def _try_load_receiver(self) -> None:
        self._last_receiver_probe_at = time.time()
        raw = settings_store.get("tar1090_base_url") or ""
        if not raw:
            self.refresh_receiver_from_settings()
            self._receiver_probed = True
            return
        try:
            base = validate_external_url(raw).rstrip("/")
        except ValueError as exc:
            log.warning("Refusing to probe receiver.json: %s", exc)
            self.refresh_receiver_from_settings()
            return
        client = self._client
        if client is None:   # stopped (or not started) — nothing to probe with
            self.refresh_receiver_from_settings()
            return
        try:
            r = await client.get(f"{base}/data/receiver.json")
            r.raise_for_status()
            data = r.json()
            lat = data.get("lat")
            lon = data.get("lon")
            if isinstance(lat, (int, float)) and isinstance(lon, (int, float)):
                self.receiver = {"lat": float(lat), "lon": float(lon)}
                settings_store.set_many({"receiver_lat": float(lat), "receiver_lon": float(lon)})
                self._receiver_probed = True
        except Exception as exc:
            log.info("receiver.json probe failed (will rely on configured location): %s", exc)
            self.refresh_receiver_from_settings()

    async def _fetch_one(self, name: str, url: str, *, kind: str) -> list[dict[str, Any]]:
        """Fetch a single source. Tracks per-feed status."""
        started = time.time()
        client = self._client
        if client is None:
            return []
        try:
            r = await client.get(url, headers={"User-Agent": "PiScope-Radar/1.0"})
            r.raise_for_status()
            data = r.json()
            rows = (data.get("aircraft") if kind == "tar1090" else (data.get("ac") or data.get("aircraft"))) or []
            self.feed_status[name] = {
                "kind": kind, "url": url, "ok": True, "rows": len(rows),
                "duration_ms": round((time.time() - started) * 1000, 1), "last_ok_at": time.time(),
            }
            return rows
        except Exception as exc:
            self.feed_status[name] = {
                "kind": kind, "url": url, "ok": False, "error": type(exc).__name__,
                "duration_ms": round((time.time() - started) * 1000, 1),
                "last_error_at": time.time(),
            }
            log.warning("feed %s fetch failed: %s", name, exc)
            return []

    async def _poll_once(self) -> None:
        self.connection_state = "polling"
        poll_start = time.time()
        # Reuse the cached settings dict when nothing has been written since the last poll.
        v = settings_store.cache_version()
        if v != self._settings_cache_version or self._settings_cached is None:
            self._settings_cached = settings_store.get_all(redact=False)
            self._settings_cache_version = v
        s = self._settings_cached
        feed_mode = s.get("feed_mode") or "global"
        tar_base = (s.get("tar1090_base_url") or "").strip()

        # Build the list of feeds to poll this cycle. The primary depends on feed_mode; any
        # extra feeds from the settings are merged on top (latest poll wins per hex).
        feeds: list[tuple[str, str, str]] = []   # (name, url, kind)
        if feed_mode == "local" and tar_base:
            try:
                base = validate_external_url(tar_base).rstrip("/")
            except ValueError as exc:
                raise RuntimeError(f"Invalid tar1090 URL: {exc}") from exc
            feeds.append(("primary", f"{base}/data/aircraft.json", "tar1090"))
        else:
            # Prefer the user's receiver coords as the global feed centre — they nearly always
            # want adsb.lol traffic around their actual location, not some unrelated default.
            # The dedicated global_center_* fields are only used when receiver coords aren't set.
            lat = _first_coord(s.get("global_center_lat"), s.get("receiver_lat"), default=51.5)
            lon = _first_coord(s.get("global_center_lon"), s.get("receiver_lon"), default=-0.1)
            nm = int(s.get("global_radius_nm") or 250)
            feeds.append(("primary", ADSB_LOL_URL.format(lat=lat, lon=lon, nm=nm), "adsblol"))
            if self.receiver is None:
                self.receiver = {"lat": lat, "lon": lon}

        try:
            extra = json.loads(s.get("extra_feeds_json") or "[]")
        except Exception:
            extra = []
        for feed in (extra if isinstance(extra, list) else []):
            try:
                name = str(feed.get("name") or "extra")
                raw = feed.get("url") or ""
                base = validate_external_url(raw).rstrip("/")
                feeds.append((name, f"{base}/data/aircraft.json", "tar1090"))
            except Exception as exc:
                log.info("ignoring invalid extra feed: %s", exc)

        # Drop status entries for feeds that are no longer configured. A stale
        # ok:True row from a removed extra feed would otherwise satisfy the
        # any-ok checks (connection_state + watchdog) forever and mask a real
        # outage of the remaining feeds.
        current_names = {name for name, _, _ in feeds}
        for stale in [n for n in self.feed_status if n not in current_names]:
            self.feed_status.pop(stale, None)

        # Poll all feeds in parallel.
        fetch_started = time.time()
        results = await asyncio.gather(
            *[self._fetch_one(name, url, kind=kind) for (name, url, kind) in feeds],
            return_exceptions=False,
        )
        self.last_fetch_ms = (time.time() - fetch_started) * 1000

        now_ts = time.time()
        self.feed_now = now_ts
        self.last_poll_at = now_ts
        # Aggregate row count across feeds for the topbar "total" indicator.
        all_rows: list[dict[str, Any]] = []
        for rows in results:
            all_rows.extend(rows)

        # Transient-failure guard (iteration 13). When EVERY feed failed this
        # cycle, the old behaviour treated the empty row set as truth: the map
        # blanked, trails GC'd, and — worse — the military/emergency/watchlist
        # de-dup sets re-armed, so a single 8 s timeout re-fired every alert
        # (webhooks included) when the feed came back two seconds later. Instead:
        # keep the previous store + de-dup state through short blips and only
        # surface an empty store (with proper emergency_resolved events) once the
        # outage is sustained. `_last_any_feed_ok_at` is tracked here, not in the
        # watchdog, so this works even with the watchdog disabled.
        if not self._receiver_probed and (now_ts - self._last_receiver_probe_at) >= 30:
            await self._try_load_receiver()
        any_ok = any(self.feed_status.get(name, {}).get("ok") for name, _, _ in feeds)
        if any_ok:
            self._last_any_feed_ok_at = now_ts
            self.last_ok_poll_at = now_ts
        elif feeds:
            if (now_ts - self._last_any_feed_ok_at) > 60 and (self.aircraft or self.trails):
                self._expire_all_aircraft(now_ts)
            self.connection_state = "error"
            self.last_error = "all feeds failed"
            self.poll_count += 1
            self.error_count += 1
            self.last_poll_duration_ms = (time.time() - poll_start) * 1000
            self.last_sql_ms = 0.0
            self.last_process_ms = 0.0
            self._check_watchdog(now_ts)
            self._last_trail_appends = {}
            self._broadcast(self.broadcast_payload())
            return

        self.total_messages = len(all_rows)

        new_store: dict[str, Aircraft] = {}
        receiver_lat = self.receiver["lat"] if self.receiver else None
        receiver_lon = self.receiver["lon"] if self.receiver else None
        trail_len = int(s.get("trail_length") or 30)

        watchlist = events_store.parse_watchlist(s.get("watchlist") or "")

        # Open ONE SQLite connection for the whole poll so polar / heatmap / records / types
        # writes all share a single transaction. Without this we'd commit per aircraft
        # (potentially thousands of fsyncs per minute on SD storage).
        poll_aircraft: list[Aircraft] = []
        new_appends: dict[str, tuple] = {}
        # Coalesce per-bucket heatmap counts so we issue one UPSERT per distinct bucket
        # at the end of the loop, not one per aircraft.
        heatmap_counts: dict[tuple[int, int], int] = {}
        # Coalesce per-type sightings (iter 10.3). Pre-iter-10 each aircraft caused
        # a SELECT + UPDATE — ~200 SQL ops/poll at 50 contacts. Now it's one
        # executemany per poll per distinct type. The in-memory `known_types` set
        # tells us whether a type is new (for "rare" event firing) without a DB hit.
        type_counts_this_poll: dict[str, int] = {}
        rare_fired_this_poll: set[str] = set()
        known_types = insights_store.ensure_known_types()
        # Pass 1: parse and deduplicate across all feeds BEFORE aggregating stats
        # or firing alerts. Previously, multi-feed duplicates double-counted
        # heatmap/polar/type metrics, let a partial feed clobber non-null fields,
        # and caused emergency/emergency_resolved spam when two feeds disagreed on
        # squawk in the same poll.
        for row in all_rows:
            ac = aircraft_from_wire(row, now_ts)
            if not ac:
                continue
            existing = new_store.get(ac.hex)
            if existing is not None:
                for field in _MERGE_FIELDS:
                    if getattr(ac, field) is None and getattr(existing, field) is not None:
                        setattr(ac, field, getattr(existing, field))
                if not ac.squawk and existing.squawk:
                    ac.squawk = existing.squawk
                elif existing.is_emergency_squawk and not ac.is_emergency_squawk:
                    ac.squawk = existing.squawk
                    ac.emergency = existing.emergency
                if existing.military_db:
                    ac.military_db = True
                if existing.military and not ac.military:
                    ac.military = True
                    ac.military_reason = ac.military_reason or existing.military_reason
                if ac.on_ground is False and existing.on_ground and ac.altitude_baro is None:
                    ac.on_ground = existing.on_ground
            if not ac.military:
                # dbFlags is only set by receivers with an aircraft database; apply
                # the notable panel's hex-range / callsign rules so live alerts see
                # the same military aircraft the analytics do.
                mil_label = notable_store.live_military_label(ac.hex, ac.callsign)
                if mil_label:
                    ac.military = True
                    ac.military_reason = mil_label
            if ac.distance_nm is None and ac.lat is not None and ac.lon is not None \
                    and receiver_lat is not None and receiver_lon is not None:
                ac.distance_nm = haversine_nm(receiver_lat, receiver_lon, ac.lat, ac.lon)
            new_store[ac.hex] = ac

        poll_aircraft = list(new_store.values())
        sql_started = time.time()
        with settings_store.batch() as poll_conn:
            for ac in poll_aircraft:
                if ac.lat is not None and ac.lon is not None:
                    trail = self.trails.get(ac.hex)
                    if trail is None:
                        trail = deque(maxlen=trail_len)
                        self.trails[ac.hex] = trail
                    if not trail or trail[-1][0] != ac.lat or trail[-1][1] != ac.lon:
                        # 5-tuple: (lat, lon, ts, altitude_baro_or_None, ground_speed_or_None)
                        point = (ac.lat, ac.lon, now_ts, ac.altitude_baro, ac.ground_speed)
                        trail.append(point)
                        # Remember this point so the broadcast can ship it as a delta.
                        new_appends[ac.hex] = point
                    if trail.maxlen != trail_len:
                        self.trails[ac.hex] = deque(trail, maxlen=trail_len)

                # Daily aggregates
                self._daily_unique.add(ac.hex)
                if ac.distance_nm is not None and ac.distance_nm > self._daily_max_range:
                    self._daily_max_range = ac.distance_nm

                # Insights — polar coverage + heatmap + type ledger (rare alerts) + all-time records.
                # All four share the same SQLite connection so the per-aircraft work is one row
                # in the eventual single transaction (committed at the end of the poll).
                if ac.lat is not None and ac.lon is not None and receiver_lat is not None and receiver_lon is not None:
                    if ac.distance_nm is not None:
                        insights_store.update_polar(receiver_lat, receiver_lon,
                                                    hex_id=ac.hex, lat=ac.lat, lon=ac.lon,
                                                    distance_nm=ac.distance_nm,
                                                    conn=poll_conn)
                    bucket = insights_store.heatmap_bucket(ac.lat, ac.lon)
                    heatmap_counts[bucket] = heatmap_counts.get(bucket, 0) + 1
                # Records updated in one batch at the end of the loop (O(5) DB ops total).
                # If the wire data didn't carry a type code, but we previously enriched it via hexdb,
                # restore that value before the snapshot ships. .get() refreshes LRU recency.
                if not ac.type_code:
                    cached_type = self._known_types.get(ac.hex)
                    if cached_type:
                        ac.type_code = cached_type

                is_new_type = False
                if ac.type_code:
                    code = ac.type_code.upper().strip()
                    type_counts_this_poll[code] = type_counts_this_poll.get(code, 0) + 1
                    # New = type isn't in the persisted known set AND we haven't
                    # already fired "rare" for it earlier in this same poll.
                    if code not in known_types and code not in rare_fired_this_poll:
                        is_new_type = True
                        rare_fired_this_poll.add(code)
                elif self._enriched_hexes.get(ac.hex) is None and len(self._enrich_pending) < _MAX_ENRICH_PENDING:
                    # Queue this hex for background type enrichment via hexdb (capped).
                    self._enrich_pending.add(ac.hex)

                ac_dict = ac.to_json()

                # Event emission (de-duped — re-armed when aircraft leaves coverage below).
                def _fire(kind: str, payload: dict[str, Any], ac: Aircraft = ac,
                          ac_dict: dict[str, Any] = ac_dict) -> None:
                    events_store.record_event(
                        kind, hex=ac.hex, callsign=ac.callsign, registration=ac.registration,
                        distance_nm=ac.distance_nm, payload=payload, conn=poll_conn,
                    )
                    webhooks_service.fan_out(kind, ac_dict)
                    try:
                        events_bus.publish(
                            kind, hex=ac.hex, lat=ac.lat, lon=ac.lon,
                            data={
                                "callsign": ac.callsign,
                                "registration": ac.registration,
                                "type_code": ac.type_code,
                                "altitude_ft": ac.altitude_baro,
                                "distance_nm": ac.distance_nm,
                                **payload,
                            },
                        )
                    except Exception as exc:
                        log.warning("events_bus.publish failed for %s: %s", kind, exc)

                if ac.military and ac.hex not in self._notified_military:
                    self._notified_military.add(ac.hex)
                    self._daily_military.add(ac.hex)
                    _fire("military", {"type_code": ac.type_code, "altitude": ac.altitude_baro,
                                        "reason": ac.military_reason})
                if ac.is_emergency_squawk:
                    self._emergency_clear_since.pop(ac.hex, None)
                    if ac.hex not in self._notified_emergency:
                        self._notified_emergency.add(ac.hex)
                        self._daily_emergencies.add(ac.hex)
                        self._emergency_started_at[ac.hex] = now_ts
                        _fire("emergency", {"squawk": ac.squawk, "altitude": ac.altitude_baro,
                                             "lat": ac.lat, "lon": ac.lon, "type_code": ac.type_code})
                elif ac.hex in self._notified_emergency and (ac.squawk or "").strip():
                    # Only resolve after an explicit non-empty normal squawk persists
                    # across _EMERGENCY_CLEAR_S — ignores squawk=None frames and brief flickers.
                    first_clear = self._emergency_clear_since.setdefault(ac.hex, now_ts)
                    if (now_ts - first_clear) >= _EMERGENCY_CLEAR_S:
                        self._emergency_clear_since.pop(ac.hex, None)
                        started = self._emergency_started_at.pop(ac.hex, None)
                        duration = (now_ts - started) if started else None
                        self._notified_emergency.discard(ac.hex)
                        try:
                            events_bus.publish(
                                "emergency_resolved", hex=ac.hex, lat=ac.lat, lon=ac.lon,
                                data={
                                    "callsign": ac.callsign,
                                    "registration": ac.registration,
                                    "type_code": ac.type_code,
                                    "duration_s": round(duration, 1) if duration is not None else None,
                                    "reason": "squawk_normalised",
                                },
                            )
                        except Exception as exc:
                            log.warning("emergency_resolved publish failed: %s", exc)
                if watchlist and ac.hex not in self._notified_watchlist:
                    tokens = {t.upper() for t in [ac.callsign, ac.registration, ac.hex] if t}
                    if tokens & set(watchlist):
                        self._notified_watchlist.add(ac.hex)
                        _fire("watchlist", {"type_code": ac.type_code, "altitude": ac.altitude_baro})
                if is_new_type:
                    if time.time() - self.start_time > 30:
                        _fire("rare", {"type_code": ac.type_code, "altitude": ac.altitude_baro})

            # End of for-loop. Push the per-poll bests for records + heatmap in single batches.
            records_store.update_records_bulk(poll_aircraft, conn=poll_conn)
            insights_store.flush_heatmap_batch(heatmap_counts, conn=poll_conn)
            # Drain anything the enrichment loop queued while this poll was building.
            # Each enrichment-discovered type counts as one sighting; merge into the
            # per-poll counts so flush_type_sightings handles it in the same batch.
            pending = list(self._pending_type_records)
            self._pending_type_records.clear()
            for type_code in pending:
                code = (type_code or "").upper().strip()
                if code:
                    type_counts_this_poll[code] = type_counts_this_poll.get(code, 0) + 1
            # One executemany per distinct type instead of two SQL ops per aircraft.
            insights_store.flush_type_sightings(type_counts_this_poll, conn=poll_conn)
            # Analytics ledger: observe the DE-DUPED store (multi-feed echoes of the
            # same hex already merged), then flush within this same transaction. The
            # hourly row writes every poll; the sightings batch every ~15 polls.
            self._analytics.observe_poll(new_store.values(), now_ts)
            self._analytics.flush(poll_conn)
        self.last_sql_ms = (time.time() - sql_started) * 1000

        # Trail GC + re-arm event de-dup once aircraft drop out of coverage for ≥120 s.
        for hex_id in list(self.trails.keys()):
            if hex_id not in new_store:
                last = self.trails[hex_id][-1] if self.trails[hex_id] else None
                last_ts = last[2] if last else 0
                if now_ts - last_ts > REARM_GRACE_S:
                    del self.trails[hex_id]
        # De-dup re-arms only after REARM_GRACE_S out of coverage, like trails. It used
        # to re-arm on the first missed poll, so a fringe contact flickering in and out
        # re-fired its alert (and webhook) each time: 298 of 375 military events in
        # May 2026 repeated the same hex within 10 minutes.
        notified = self._notified_military | self._notified_emergency | self._notified_watchlist
        for h in notified:
            if h in new_store:
                self._notified_last_seen[h] = now_ts
        for s_set in (self._notified_military, self._notified_emergency, self._notified_watchlist):
            for h in list(s_set):
                if h not in new_store and \
                        now_ts - self._notified_last_seen.get(h, now_ts) > REARM_GRACE_S:
                    # Coverage-loss resolves a still-active emergency. Other
                    # event kinds (military, watchlist) just re-arm silently.
                    if s_set is self._notified_emergency:
                        self._emergency_clear_since.pop(h, None)
                        started = self._emergency_started_at.pop(h, None)
                        duration = (now_ts - started) if started else None
                        try:
                            events_bus.publish(
                                "emergency_resolved", hex=h, lat=None, lon=None,
                                data={
                                    "duration_s": round(duration, 1) if duration is not None else None,
                                    "reason": "coverage_lost",
                                },
                            )
                        except Exception as exc:
                            log.warning("emergency_resolved publish failed: %s", exc)
                    s_set.discard(h)
        for h in [h for h in self._notified_last_seen
                  if h not in self._notified_military and h not in self._notified_emergency
                  and h not in self._notified_watchlist]:
            del self._notified_last_seen[h]

        # Roll the daily counters when the date changes.
        today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
        if today != self._daily_date:
            self._daily_date = today
            self._daily_unique.clear()
            self._daily_max_range = 0.0
            self._daily_emergencies.clear()
            self._daily_military.clear()

        self.aircraft = new_store
        self.connection_state = "polling" if any(f.get("ok") for f in self.feed_status.values()) else "error"
        self.last_error = None if self.connection_state == "polling" else "all feeds failed"
        self.poll_count += 1
        self.last_poll_duration_ms = (time.time() - poll_start) * 1000
        self.last_process_ms = max(0.0, self.last_poll_duration_ms - self.last_fetch_ms - self.last_sql_ms)
        self._check_watchdog(now_ts)

        # Persist & update daily stats every poll (cheap), then broadcast.
        events_store.update_daily_stats(
            unique_hexes_today=len(self._daily_unique),
            max_range_nm_today=self._daily_max_range,
            emergencies_today=len(self._daily_emergencies),
            military_today=len(self._daily_military),
        )

        # Stash the per-poll trail deltas so `broadcast_payload()` can ship them.
        self._last_trail_appends = new_appends

        snap = self.snapshot()
        snap_every = max(1, int(s.get("snapshot_every_n_polls") or 5))
        self._snapshot_counter += 1
        if self._snapshot_counter >= snap_every:
            self._snapshot_counter = 0
            events_store.record_snapshot(now_ts, snap)
        # Prune old snapshots every 5 minutes to keep DB bounded.
        if now_ts > self._next_prune_at:
            self._next_prune_at = now_ts + 300
            retention_s = float(s.get("replay_retention_minutes") or 60) * 60
            events_store.prune_old_snapshots(retention_s)
            # Analytics retention — sightings/hourly rows beyond the configured window.
            analytics_store.prune_old_analytics(s.get("analytics_retention_days"))
            # Daily backup check — only writes if the date has rolled over and
            # `daily_backup_dir` is set. Awaited (it offloads the heavy whole-DB
            # dump to a worker thread) so the poll loop doesn't freeze during it.
            await backups_store.maybe_run_daily()

        # Broadcast the slim payload (trail deltas only) — full snapshots only ship on initial
        # WS connect via the WS endpoint, or via the REST `/api/aircraft` fallback.
        self._broadcast(self.broadcast_payload())

    # --- watchdog ------------------------------------------------------------

    def _check_watchdog(self, now_ts: float) -> None:
        """Fire `feed_down` once after the configured outage threshold; fire `feed_recovered`
        once when feeds come back. Re-arms automatically. Failure to emit a webhook never
        affects the feed loop."""
        threshold_min = settings_store.get("watchdog_outage_minutes") or 0
        try:
            threshold_sec = max(0, int(threshold_min)) * 60
        except (TypeError, ValueError):
            threshold_sec = 0
        if threshold_sec <= 0:
            return  # watchdog disabled
        any_ok = any(f.get("ok") for f in self.feed_status.values())
        if any_ok:
            self._last_any_feed_ok_at = now_ts
            if self._outage_notified:
                # Recovery — fire once, then re-arm for the next outage.
                self._outage_notified = False
                self._watchdog_armed = True
                webhooks_service.fan_out("feed_recovered", {
                    "message": "PiScope Radar feeds recovered after outage.",
                    "now": now_ts,
                })
            return
        outage_sec = now_ts - self._last_any_feed_ok_at
        if outage_sec >= threshold_sec and self._watchdog_armed:
            # First time crossing the threshold this outage — alert once, then disarm so
            # we don't spam every poll for the whole duration.
            self._watchdog_armed = False
            self._outage_notified = True
            minutes = int(outage_sec // 60)
            webhooks_service.fan_out("feed_down", {
                "message": f"PiScope Radar feeds down for ~{minutes} min. "
                           f"Last successful poll: {int(outage_sec)}s ago.",
                "outage_sec": int(outage_sec),
                "last_error": self.last_error,
                "now": now_ts,
            })

    def _expire_all_aircraft(self, now_ts: float) -> None:
        """Sustained outage: drop the stale store and re-arm event de-dup, emitting
        emergency_resolved (coverage_lost) exactly as if every aircraft left
        coverage. Called once per outage — afterwards the store is empty so the
        `self.aircraft or self.trails` gate stops repeat calls."""
        for h in list(self._notified_emergency):
            started = self._emergency_started_at.pop(h, None)
            duration = (now_ts - started) if started else None
            try:
                events_bus.publish(
                    "emergency_resolved", hex=h, lat=None, lon=None,
                    data={
                        "duration_s": round(duration, 1) if duration is not None else None,
                        "reason": "coverage_lost",
                    },
                )
            except Exception as exc:
                log.warning("emergency_resolved publish failed: %s", exc)
        self._notified_military.clear()
        self._notified_emergency.clear()
        self._notified_watchlist.clear()
        self._emergency_started_at.clear()
        self._emergency_clear_since.clear()
        self._notified_last_seen.clear()
        self.aircraft = {}
        self.trails.clear()

    # --- helpers used by REST endpoints --------------------------------------

    async def test_connection(self, base_url: str) -> dict[str, Any]:
        # resolve=True: user-supplied URL hit on demand from the settings UI.
        # _async so the blocking getaddrinfo doesn't stall the event loop.
        base = (await validate_external_url_async(base_url, resolve=True)).rstrip("/")
        url = f"{base}/data/aircraft.json"
        async with httpx.AsyncClient(timeout=6.0, follow_redirects=False) as client:
            r = await client.get(url)
            r.raise_for_status()
            data = r.json()
            count = len(data.get("aircraft") or [])
            return {"ok": True, "count": count, "messages": data.get("messages")}


feed_service = FeedService()
