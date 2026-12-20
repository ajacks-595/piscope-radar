"""Regression tests for the 2026-12-20 repository review P1/P2 fixes."""
from __future__ import annotations

import asyncio
import importlib.util
import io
import json
import pathlib
import signal
import sqlite3
import stat
import subprocess
import sys
import zipfile

import httpx
import pytest

REPO = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO))


def _load_shim():
    spec = importlib.util.spec_from_file_location(
        "claude_shim_review_2026_12", REPO / "tools" / "claude-shim" / "shim.py")
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _make_zip(sql_text: str) -> io.BytesIO:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("piscope.sql", sql_text)
    buf.seek(0)
    return buf


# --- P1-1 & P2: restore.py comment bypass + webhooks_json redaction ---------

@pytest.mark.parametrize("default_expr", [
    "BLOB DEFAULT/**/(zeroblob(10000))",
    "BLOB DEFAULT -- comment\n(zeroblob(10000))",
    "BLOB DEFAULT/* a */ /* b */(randomblob(10000))",
])
def test_restore_rejects_commented_expression_default(temp_db, tmp_path, default_expr):
    from app.services import restore
    sql = f"CREATE TABLE evil (a INT, b {default_expr});\nINSERT INTO evil(a) VALUES(1);\n"
    with pytest.raises(restore.RestoreError, match="expression DEFAULT"):
        restore.restore_zip(_make_zip(sql), tmp_path / "out.db")


def test_iter_redacted_dump_strips_webhooks_json(temp_db):
    from app.services import restore, settings as settings_store
    hook = "https://discord.com/api/webhooks/123456/SUPER-SECRET-TOKEN"
    settings_store.set_one("webhooks_json", json.dumps([
        {"kind": "discord", "url": hook, "types": ["emergency"]},
    ]))
    dump = "\n".join(restore.iter_redacted_dump(settings_store.DB_PATH))
    assert "SUPER-SECRET-TOKEN" not in dump
    assert "webhooks_json" in dump


# --- P1-2: feed.py multi-feed dedup + emergency debounce --------------------

def test_feed_multifeed_dedup_and_emergency_debounce(temp_db, monkeypatch):
    from app.services import events as events_store, events_bus, feed as feed_mod, settings as settings_store, webhooks

    events_bus._ring.clear()
    events_bus._subscribers.clear()
    events_bus._next_id = 1
    monkeypatch.setattr(webhooks, "fan_out", lambda *a, **k: None)
    monkeypatch.setattr(settings_store, "get_all", lambda redact=False: {
        **settings_store.DEFAULTS,
        "receiver_lat": 51.5, "receiver_lon": -0.1,
        "tar1090_base_url": "http://localhost/tar1090",
        "extra_feeds_json": json.dumps([{"name": "b", "url": "http://localhost/feed-b", "type": "tar1090"}]),
        "poll_interval": 2, "trail_length": 30, "snapshot_every_n_polls": 0,
    })

    svc = feed_mod.FeedService()
    svc.start_time = 0.0
    now = [1000.0]
    monkeypatch.setattr(feed_mod.time, "time", lambda: now[0])

    rows_holder = [[]]

    async def fake_fetch(name, url, *, kind):
        svc.feed_status[name] = {"ok": True, "kind": kind, "url": url, "rows": len(rows_holder[0])}
        return list(rows_holder[0]) if name == "primary" else []

    monkeypatch.setattr(svc, "_fetch_one", fake_fetch)

    # Same poll: Feed A sends 7700 + type/callsign, Feed B sends squawk=None and no type.
    rows_holder[0] = [
        {"hex": "abc123", "lat": 51.51, "lon": -0.11, "flight": "BAW1", "t": "A320", "squawk": "7700"},
        {"hex": "abc123", "lat": 51.51, "lon": -0.11, "flight": None, "t": None, "squawk": "1200"},
    ]
    asyncio.run(svc._poll_once())
    ac = svc.aircraft["abc123"]
    assert ac.type_code == "A320" and ac.callsign == "BAW1" and ac.squawk == "7700"
    evs = events_store.recent_events(limit=20, kind="emergency")
    assert len(evs) == 1
    assert not any(e.kind == "emergency_resolved" for e in events_bus._ring)

    # Next poll: squawk=None (partial Mode-S frame) must NOT clear the emergency.
    now[0] = 1002.0
    rows_holder[0] = [{"hex": "abc123", "lat": 51.52, "lon": -0.12, "squawk": None}]
    asyncio.run(svc._poll_once())
    assert "abc123" in svc._notified_emergency
    assert not any(e.kind == "emergency_resolved" for e in events_bus._ring)

    # Explicit normal squawk for < _EMERGENCY_CLEAR_S must NOT resolve yet.
    now[0] = 1005.0
    rows_holder[0] = [{"hex": "abc123", "lat": 51.53, "lon": -0.13, "squawk": "1200"}]
    asyncio.run(svc._poll_once())
    assert "abc123" in svc._notified_emergency
    assert not any(e.kind == "emergency_resolved" for e in events_bus._ring)

    # Sustained normal squawk >= _EMERGENCY_CLEAR_S resolves cleanly once.
    now[0] = 1005.0 + feed_mod._EMERGENCY_CLEAR_S
    asyncio.run(svc._poll_once())
    assert "abc123" not in svc._notified_emergency
    assert sum(1 for e in events_bus._ring if e.kind == "emergency_resolved") == 1


# --- P1-3, P1-4, P1-5 & P2: claude-shim -------------------------------------

def test_shim_empty_bind_host_is_not_loopback():
    shim = _load_shim()
    assert shim._is_loopback_bind("") is False
    assert shim._is_loopback_bind("0.0.0.0") is False
    assert shim._is_loopback_bind("127.0.0.1") is True
    assert shim._is_loopback_bind("::1") is True
    assert shim._is_loopback_bind("localhost") is True


def test_shim_health_caches_version_and_omits_bin(monkeypatch):
    shim = _load_shim()
    shim._VERSION_CACHE = (0.0, None)
    calls = []

    def fake_run(args, **kw):
        calls.append(args)
        return subprocess.CompletedProcess(args, 0, stdout="2.1.0\n", stderr="")

    monkeypatch.setattr(shim.shutil, "which", lambda name: "/usr/bin/fake-claude")
    monkeypatch.setattr(shim.subprocess, "run", fake_run)
    assert shim._claude_version() == "2.1.0"
    assert shim._claude_version() == "2.1.0"
    assert len(calls) == 1

    sent = []
    handler = object.__new__(shim.Handler)
    handler.path = "/health"
    handler.client_address = ("127.0.0.1", 12345)
    handler._send_json = lambda status, body: sent.append((status, body))
    monkeypatch.setattr(shim, "ALLOW_IPS", set())
    handler.do_GET()
    assert sent[0][0] == 200
    assert "bin" not in sent[0][1]
    assert sent[0][1]["version"] == "2.1.0"


def test_shim_timeout_kills_process_group(monkeypatch):
    shim = _load_shim()
    killed = []

    class FakeProc:
        pid = 42424
        returncode = -9

        def __init__(self, *a, **kw):
            self.calls = 0

        def communicate(self, input=None, timeout=None):
            self.calls += 1
            if self.calls == 1:
                raise subprocess.TimeoutExpired(cmd="claude", timeout=timeout)
            return ("", "")

    monkeypatch.setattr(shim.shutil, "which", lambda name: "/usr/bin/fake-claude")
    monkeypatch.setattr(shim.subprocess, "Popen", FakeProc)
    monkeypatch.setattr(shim.os, "killpg", lambda pid, sig: killed.append((pid, sig)))
    text, err = shim._run_claude("hello")
    assert text is None and "timed out" in (err or "")
    assert killed == [(42424, signal.SIGKILL)]


def test_shim_rejects_non_object_json_body(monkeypatch):
    shim = _load_shim()
    sent = []
    handler = object.__new__(shim.Handler)
    handler.path = "/generate"
    handler.headers = {"Content-Length": "2"}
    handler.rfile = io.BytesIO(b"[]")
    handler.client_address = ("127.0.0.1", 12345)
    handler._send_json = lambda status, body: sent.append((status, body))
    monkeypatch.setattr(shim, "ALLOW_IPS", set())
    monkeypatch.setattr(shim, "BEARER_TOKEN", "")
    handler.do_POST()
    assert sent == [(400, {"error": "JSON body must be an object"})]


# --- P1-6 & P2: install.sh hardening ----------------------------------------

def test_install_sh_db_permissions_and_nginx_config():
    sh = (REPO / "install.sh").read_text(encoding="utf-8")
    assert 'chmod 600 "${dbfile}"' in sh
    assert "umask 077" in sh
    assert "client_max_body_size 65m;" in sh
    assert "proxy_buffering off;" in sh


# --- P2: SSRF Teredo & backslash authority ----------------------------------

@pytest.mark.parametrize("url", [
    "http://[2001:0000:4136:e378:8000:63bf:5601:5601]/",  # Teredo embedding 169.254.169.254
    "http://169.254.169.254\\@example.com/",
])
def test_ssrf_blocks_teredo_and_backslash(url):
    from app.services._http import validate_external_url
    with pytest.raises(ValueError):
        validate_external_url(url)


# --- P2: daily backup file mode 0o600 ---------------------------------------

def test_daily_backup_mode_0600(temp_db, tmp_path):
    from app.services import backups, settings as settings_store
    backups._LAST_BACKUP_DATE = None
    settings_store.set_one("daily_backup_dir", str(tmp_path))
    out = asyncio.run(backups.maybe_run_daily())
    assert out is not None
    assert stat.S_IMODE(pathlib.Path(out).stat().st_mode) == 0o600


# --- P2: webhooks error surfacing, discord cap, URL redaction ---------------

def test_webhook_test_surfaces_http_500_and_discord_cap(client, monkeypatch, caplog):
    from app.services import _http, webhooks

    msg = "x" * 2500
    ct, body = webhooks._body_for("discord", msg, {})
    assert ct == "application/json"
    assert len(body["content"]) == 2000
    assert body["allowed_mentions"] == {"parse": []}

    class FakeClient:
        async def post(self, url, **kw):
            return httpx.Response(500)

    async def fake_client():
        return FakeClient()

    async def fake_validate(url, resolve=False):
        return url

    monkeypatch.setattr(webhooks, "get_client", fake_client)
    monkeypatch.setattr(_http, "validate_external_url_async", fake_validate)
    caplog.set_level("INFO", logger="piscope.webhooks")
    r = client.post("/piscope/api/webhooks/test", json={
        "kind": "discord",
        "url": "https://discord.com/api/webhooks/111/SECRET_TOKEN_ABC",
    })
    assert r.status_code == 200
    assert r.json() == {"ok": False, "error": "HTTP 500"}
    assert "SECRET_TOKEN_ABC" not in caplog.text


# --- P2 / CodeQL #1: test-connection sanitized error, replay, OpenAIP, CSV ---

def test_test_connection_sanitizes_unexpected_exception(client, monkeypatch):
    from app.services import feed

    async def boom(url):
        raise RuntimeError("secret-internal-host:9999 leaked")

    monkeypatch.setattr(feed.feed_service, "test_connection", boom)
    r = client.post("/piscope/api/test-connection", json={"url": "http://127.0.0.1"})
    assert r.status_code == 200
    assert r.json()["ok"] is False
    assert "secret-internal-host" not in r.text


def test_analytics_export_neutralizes_csv_formulas_and_blocks_cross_site(client, temp_db):
    from app.services import analytics as analytics_store
    with sqlite3.connect(temp_db) as conn:
        conn.execute(
            "INSERT INTO aircraft_sightings(hex, date, first_ts, last_ts, polls, callsign) "
            "VALUES('abc123', '2026-12-20', 100, 200, 1, '=CMD|\"/C calc\"!A0')"
        )
        conn.commit()
    csv_text = analytics_store.export_csv("sightings")
    assert "'=CMD|" in csv_text
    r_cs = client.get("/piscope/api/analytics/export?kind=sightings", headers={"Sec-Fetch-Site": "cross-site"})
    assert r_cs.status_code == 403
    r_ok = client.get("/piscope/api/analytics/export?kind=sightings")
    assert r_ok.status_code == 200
    assert "'=CMD|" in r_ok.text


def test_replay_at_rejects_nan_and_openaip_bounds(client):
    assert client.get("/piscope/api/replay/at?ts=nan").status_code == 400
    assert client.get("/piscope/api/replay/at?ts=inf").status_code == 400
    assert client.get("/piscope/api/tiles/openaip/1/5/0.png").status_code == 400


def test_snapshot_nearest_returns_closest(temp_db):
    from app.services import events as events_store
    for ts in (100.0, 200.0, 400.0):
        events_store.record_snapshot(ts, {"ts": ts})
    assert events_store.snapshot_nearest(50.0)["_replay_ts"] == 100.0
    assert events_store.snapshot_nearest(140.0)["_replay_ts"] == 100.0
    assert events_store.snapshot_nearest(160.0)["_replay_ts"] == 200.0
    assert events_store.snapshot_nearest(500.0)["_replay_ts"] == 400.0


# --- P2: events_bus stale pre-restart Last-Event-ID -------------------------

def test_events_bus_resets_stale_last_event_id():
    from app.services import events_bus
    events_bus._ring.clear()
    events_bus._subscribers.clear()
    events_bus._next_id = 1

    async def run():
        sub = events_bus.subscribe(start_after_id=999)
        try:
            events_bus.publish("military", hex="aa11bb")
            ev = await asyncio.wait_for(sub.next(), timeout=1.0)
            return ev.hex
        finally:
            sub.close()

    assert asyncio.run(run()) == "aa11bb"


# --- P2: FlightAware refund, month rollover, in-flight dedup ----------------

def test_flightaware_invalid_json_refunds_original_month(temp_db, monkeypatch):
    from app.services import flightaware, settings as settings_store
    flightaware._CACHE.clear()
    flightaware._INFLIGHT.clear()
    settings_store.set_many({"fa_api_key": "fake-key", "fa_monthly_limit_cents": 100})

    class FakeClient:
        async def get(self, url, **kw):
            return httpx.Response(200, content=b"not-json", request=httpx.Request("GET", url))

    async def fake_client():
        return FakeClient()

    monkeypatch.setattr(flightaware, "get_client", fake_client)
    res = asyncio.run(flightaware.lookup("BAW123"))
    assert "error" in res
    assert settings_store.fa_budget_status()["spent_cents"] == 0


def test_flightaware_dedups_concurrent_lookups(temp_db, monkeypatch):
    from app.services import flightaware, settings as settings_store
    flightaware._CACHE.clear()
    flightaware._INFLIGHT.clear()
    settings_store.set_many({"fa_api_key": "fake-key", "fa_monthly_limit_cents": 100})
    calls = []

    class FakeClient:
        async def get(self, url, **kw):
            calls.append(url)
            await asyncio.sleep(0.05)
            return httpx.Response(200, json={"flights": []}, request=httpx.Request("GET", url))

    async def fake_client():
        return FakeClient()

    monkeypatch.setattr(flightaware, "get_client", fake_client)

    async def run():
        return await asyncio.gather(
            flightaware.lookup("VIR45"),
            flightaware.lookup("VIR45"),
            flightaware.lookup("VIR45"),
        )

    out = asyncio.run(run())
    assert len(calls) == 1
    assert all(r == {"flight": None} for r in out)
    assert settings_store.fa_budget_status()["spent_cents"] == flightaware.COST_CENTS_PER_CALL


# --- P2: Google Gemini model charset guard ----------------------------------

def test_cloud_api_rejects_bad_google_model(temp_db, monkeypatch):
    from app.services import settings as settings_store
    from app.services.ai import cloud_api
    settings_store.set_many({
        "cloud_api_enabled": True,
        "cloud_api_vendor": "google",
        "cloud_api_key": "fake-key",
        "cloud_api_model": "../evil?x=1",
    })
    called = []

    class FakeClient:
        async def post(self, url, **kw):
            called.append(url)
            return httpx.Response(200, json={})

    async def fake_client():
        return FakeClient()

    monkeypatch.setattr(cloud_api, "get_client", fake_client)
    assert asyncio.run(cloud_api.generate("hi")) is None
    assert called == []


# --- P2: dashboard hex-only watchlist parity --------------------------------

def test_dashboard_matches_hex_only_watchlist():
    from app.services import dashboard
    ac = {"hex": "deadbe", "callsign": "CIV123", "registration": "G-ABCD", "lat": 51.5, "lon": -0.1}
    res = dashboard.build_summary([ac], observer_lat=51.5, observer_lon=-0.1, radius_km=50.0, watchlist=["DEADBE"])
    assert res["counts"]["watchlist"] == 1


# --- P3: main.py _SHELL_FILES parity + immutable only on 200 ----------------

def test_shell_files_cover_sw_js_and_404_not_immutable(client):
    import re
    from app import main as app_main
    sw = (REPO / "static" / "sw.js").read_text(encoding="utf-8")
    urls = re.findall(r"'/piscope/static/([^']+)'", sw)
    missing = [u for u in urls if u not in app_main._SHELL_FILES]
    assert not missing, f"_SHELL_FILES missing precached assets: {missing}"
    r = client.get("/piscope/static/does-not-exist.js?v=1.9.1")
    assert r.status_code == 404
    assert "immutable" not in r.headers.get("cache-control", "")
