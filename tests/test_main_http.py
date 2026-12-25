"""Top-level HTTP behaviours: CSP frame-ancestors header + sw.js cache-tag rewrite.

These hit index() / sw.js, which read from static/, so the suite must be run with
static/ present alongside app/ (the case in the repo and in the Pi staging dir).
"""
from __future__ import annotations

import sys
import pathlib

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent))


def test_index_default_csp_is_self(client):
    r = client.get("/piscope")
    assert r.status_code == 200
    csp = r.headers.get("content-security-policy")
    # Enforced CSP: frame-ancestors defaults to 'self' (no cross-origin embedding),
    # the always-safe hardening directives, and — since iteration 13 — the
    # nonce'd script-src (promoted from Report-Only after the iter-12 clean
    # real-browser pass).
    assert csp.startswith("frame-ancestors 'self'")
    assert "object-src 'none'" in csp
    assert "base-uri 'self'" in csp
    # 13.2: Leaflet is vendored, so script-src is 'self' + nonce only — no CDN hosts.
    assert "script-src 'self' 'nonce-" in csp
    assert "unpkg.com" not in csp
    assert r.headers.get("content-security-policy-report-only") is None
    # The nonce in the header matches the one stamped onto the inline bootstrap.
    nonce = csp.split("'nonce-", 1)[1].split("'", 1)[0]
    assert f'<script nonce="{nonce}">' in r.text


def test_index_serves_vendored_leaflet(client):
    # 13.2: no CDN dependency — the served HTML must reference only the local
    # vendored copies (version-stamped), and those files must actually exist.
    # Check actual resource references, not the bare string ("unpkg" legitimately
    # appears in an explanatory HTML comment about the vendoring).
    r = client.get("/piscope")
    assert 'src="https://unpkg' not in r.text
    assert 'href="https://unpkg' not in r.text
    from app.main import VERSION
    for asset in ("vendor/leaflet/leaflet.css", "vendor/leaflet/leaflet.js",
                  "vendor/leaflet.heat/leaflet-heat.js"):
        assert f'"/piscope/static/{asset}?v={VERSION}"' in r.text
        assert client.get(f"/piscope/static/{asset}").status_code == 200


def test_security_headers_on_api_and_static(client):
    r = client.get("/piscope/api/version")
    assert r.headers.get("x-content-type-options") == "nosniff"
    assert r.headers.get("referrer-policy") == "no-referrer"
    assert "geolocation=()" in (r.headers.get("permissions-policy") or "")
    # Versioned static assets are immutable-cached; unversioned ones are not.
    r = client.get("/piscope/static/app.css?v=9.9.9")
    assert "immutable" in (r.headers.get("cache-control") or "")


def test_static_mount_html_gets_csp(client):
    # /piscope/static/index.html renders the whole app straight off the static mount.
    # It used to carry no CSP at all: any origin could frame it (clickjacking past the
    # frame_ancestors setting) and inline handlers from stored settings data executed.
    client.post("/piscope/api/settings", json={"frame_ancestors": "'self', https://dash.example"})
    r = client.get("/piscope/static/index.html")
    assert r.status_code == 200
    csp = r.headers.get("content-security-policy") or ""
    assert csp.startswith("frame-ancestors 'self' https://dash.example")
    assert "script-src 'self'" in csp
    assert "unsafe-inline" not in csp and "nonce-" not in csp
    # Non-HTML static assets are unaffected.
    assert client.get("/piscope/static/app.js").headers.get("content-security-policy") is None


def test_cross_site_writes_refused(client, monkeypatch):
    # Body-less POSTs are CORS "simple" requests: a hostile page can fire them with
    # no preflight. Browsers tag them Sec-Fetch-Site (Origin on older browsers).
    from app.services import digest as digest_svc
    ran = []

    async def _fake_run(**kw):
        ran.append(1)
        return {"generated_at": 0}
    monkeypatch.setattr(digest_svc, "run_digest", _fake_run)

    for headers in ({"Sec-Fetch-Site": "cross-site"}, {"Sec-Fetch-Site": "same-site"},
                    {"Origin": "http://evil.example"}, {"Origin": "null"}):
        r = client.post("/piscope/api/digest/run", headers=headers)
        assert r.status_code == 403, headers
    assert client.post("/piscope/api/flightaware/RCH123?confirm_over_budget=true",
                       headers={"Sec-Fetch-Site": "cross-site"}).status_code == 403
    assert not ran
    # Same-origin browser requests, direct navigation and non-browser clients pass.
    for headers in ({"Sec-Fetch-Site": "same-origin"}, {"Sec-Fetch-Site": "none"},
                    {"Origin": "http://testserver"}, {}):
        assert client.post("/piscope/api/digest/run", headers=headers).status_code == 200, headers
    assert len(ran) == 4
    # Reads are untouched (dashboards consume GETs cross-origin server-side).
    assert client.get("/piscope/api/version", headers={"Sec-Fetch-Site": "cross-site"}).status_code == 200


def test_flightaware_lookups_rate_limited(client, monkeypatch):
    from app.services import flightaware
    calls = []

    async def _fake_lookup(callsign, *, allow_over_budget=False):
        calls.append(callsign)
        return {"flight": None}
    monkeypatch.setattr(flightaware, "lookup", _fake_lookup)
    codes = [client.post(f"/piscope/api/flightaware/TST{i}").status_code for i in range(25)]
    assert codes[:20] == [200] * 20 and set(codes[20:]) == {429}
    assert len(calls) == 20


def test_tile_layer_overrides_referrer_policy(client):
    # Regression guard: the page-wide `Referrer-Policy: no-referrer` (asserted above)
    # strips the Referer from every sub-request, which makes OSM's volunteer tile
    # servers answer "403r. Referer is required" and blank the map. The base Leaflet
    # tile layer must therefore opt back in to a Referer via a per-element
    # referrerPolicy, which overrides the document policy for just those tile <img>s.
    # If a refactor drops this option, tiles silently break again — fail loudly here.
    js = client.get("/piscope/static/app.js").text
    assert "referrerPolicy:" in js
    # Must be one of the policies OSM's usage policy accepts (i.e. not 'no-referrer'
    # or 'same-origin'); we ship the most privacy-preserving acceptable value.
    assert "'strict-origin-when-cross-origin'" in js
    r = client.get("/piscope/static/app.css")
    assert "immutable" not in (r.headers.get("cache-control") or "")


def test_detail_panel_has_close_control(client):
    # Regression guard: the aircraft detail panel must ship a way to dismiss it. It had
    # none — no close button, no deselect, and Escape skipped it — so on mobile (where the
    # panel is a full-screen `.detail.open` overlay) the only way back to the map was a
    # full page reload. Keep the close button + its deselect handler wired.
    js = client.get("/piscope/static/app.js").text
    assert "function deselectAircraft" in js   # the clear-selection / close handler
    assert "detail-close" in js                # the ✕ button (wired to deselectAircraft)


def test_trail_render_cache_keys_on_newest_point(client):
    # Regression guard: refreshTrails' diff-skip cache was keyed on trail length. Once a
    # trail reaches trail_length every append shifts one point out, the length stays
    # constant, and the drawn trail froze — on the live Pi every full trail lagged its
    # aircraft by up to 9 nm after 30 s. The key must include the newest point.
    js = client.get("/piscope/static/app.js").text
    assert "const last = pts[pts.length - 1];" in js
    assert "cached.last === last" in js


def test_host_guard_blocks_public_hostnames(client):
    from app.services import settings as s
    s.set_one("host_guard_enabled", True)
    # Enabled: a public FQDN in Host (the DNS-rebinding signature) is rejected…
    r = client.get("/piscope/api/version", headers={"host": "evil.example.com"})
    assert r.status_code == 421
    # …while LAN-shaped hosts pass: single-label (TestClient's own "testserver"),
    # private IP literals, mDNS names, loopback with port.
    for ok_host in ("testserver", "10.0.0.231", "piaware.local", "127.0.0.1:8765",
                    "192.168.1.5:8080", "100.71.2.3"):
        r = client.get("/piscope/api/version", headers={"host": ok_host})
        assert r.status_code == 200, ok_host


def test_host_guard_allow_list_and_disable(client):
    from app.services import settings as s
    s.set_one("host_guard_enabled", True)
    s.set_one("allowed_hosts", "piscope.my-tailnet.ts.net")
    r = client.get("/piscope/api/version", headers={"host": "piscope.my-tailnet.ts.net"})
    assert r.status_code == 200
    r = client.get("/piscope/api/version", headers={"host": "piscope.my-tailnet.ts.net:443"})
    assert r.status_code == 200
    r = client.get("/piscope/api/version", headers={"host": "other.example.net"})
    assert r.status_code == 421
    s.set_one("host_guard_enabled", False)
    r = client.get("/piscope/api/version", headers={"host": "other.example.net"})
    assert r.status_code == 200


def test_index_csp_reflects_frame_ancestors_setting(client):
    from app.services import settings as s
    s.set_one("frame_ancestors", "'self', http://10.0.0.188:8090")
    r = client.get("/piscope")
    csp = r.headers.get("content-security-policy")
    assert "http://10.0.0.188:8090" in csp
    assert csp.startswith("frame-ancestors 'self'")


def test_sw_js_cache_tag_rewritten(client):
    from app.main import VERSION
    r = client.get("/piscope/sw.js")
    assert r.status_code == 200
    body = r.text
    # The literal placeholder must have been replaced with the content-hash tag,
    # which embeds the running version (derived, so version bumps can't break this).
    assert "piscope-shell-rewritten" not in body
    assert f"piscope-shell-{VERSION.replace('.', '_')}-" in body
    assert r.headers.get("service-worker-allowed") == "/piscope"


def test_sw_js_has_csp(client):
    r = client.get("/piscope/sw.js")
    assert "frame-ancestors" in (r.headers.get("content-security-policy") or "")


def test_root_redirects_to_piscope(client):
    r = client.get("/", follow_redirects=False)
    assert r.status_code in (307, 308)
    assert r.headers["location"] == "/piscope"


def test_health_reports_feed_staleness(client):
    import time
    from app.services.feed import feed_service
    # Fresh poll → 200 ok.
    feed_service.last_ok_poll_at = time.time()
    r = client.get("/piscope/health")
    assert r.status_code == 200
    assert r.json()["status"] == "ok"
    # Stale poll → 503 degraded, so an uptime monitor alerts on a wedged feed.
    feed_service.last_ok_poll_at = time.time() - 600
    r = client.get("/piscope/health")
    assert r.status_code == 503
    body = r.json()
    assert body["status"] == "degraded"
    assert body["last_poll_age_s"] > 30
    feed_service.last_ok_poll_at = 0.0   # reset for other tests


def test_host_guard_on_by_default_for_fresh_install(client):
    # temp_db is a brand-new DB → the 1.7.5 default (guard ON) applies.
    r = client.get("/piscope/api/version", headers={"host": "evil.example.com"})
    assert r.status_code == 421
    assert "piscope allow-host evil.example.com" in r.text      # tells the owner how to fix it
    assert client.get("/piscope/api/version", headers={"host": "10.0.0.231"}).status_code == 200


def test_saving_settings_never_locks_out_the_current_host(client):
    from app.services import settings as s
    s.set_one("host_guard_enabled", False)
    # Owner browsing via a custom DNS name turns the guard on: that name is kept.
    r = client.post("/piscope/api/settings", headers={"host": "piscope.example.com"},
                    json={"host_guard_enabled": True, "allowed_hosts": "pi.tailnet.ts.net"})
    assert r.status_code == 200
    assert s.get("allowed_hosts") == "pi.tailnet.ts.net, piscope.example.com"
    assert client.get("/piscope/api/version", headers={"host": "piscope.example.com"}).status_code == 200
    assert client.get("/piscope/api/version", headers={"host": "evil.example.com"}).status_code == 421
    # Clearing the list from that same name keeps it; LAN-shaped hosts add nothing.
    client.post("/piscope/api/settings", headers={"host": "piscope.example.com"},
                json={"allowed_hosts": ""})
    assert s.get("allowed_hosts") == "piscope.example.com"
    client.post("/piscope/api/settings", headers={"host": "10.0.0.231"}, json={"allowed_hosts": ""})
    assert s.get("allowed_hosts") == ""


def test_health_degraded_when_attempt_fresh_but_ok_stale(client):
    import time
    from app.services.feed import feed_service
    feed_service.last_poll_at = time.time()        # recent failed attempt
    feed_service.last_ok_poll_at = time.time() - 600  # last good poll 10m ago
    r = client.get("/piscope/health")
    assert r.status_code == 503
    assert r.json()["status"] == "degraded"
    feed_service.last_poll_at = 0.0
    feed_service.last_ok_poll_at = 0.0
