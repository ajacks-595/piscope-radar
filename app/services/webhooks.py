"""Outbound webhook fan-out for events (military / emergency / watchlist / rare) plus
the receiver-health system events (feed_down / feed_recovered) and the daily/weekly
digests.

Configured by the user as a JSON list in the `webhooks_json` setting. Each entry:
    { "kind": "discord" | "slack" | "mattermost" | "ntfy" | "generic",
      "url": "https://...",
      "types": ["emergency", "military", "watchlist", "rare",
                "feed_down", "feed_recovered", "digest", "weekly_digest"] }

Mattermost incoming webhooks accept the Slack payload shape ({"text": ...}), so the
two kinds share a body builder — the separate kind exists so the Settings dropdown
is self-documenting.

Posts run via `fire_and_forget` so the feed loop never blocks waiting on a third party.
"""
from __future__ import annotations

import asyncio
import json
import logging
from datetime import datetime, timezone
from typing import Any, Optional, Union
from urllib.parse import urlparse

from . import settings as settings_store
from ._http import get_client, validate_external_url_async


log = logging.getLogger("piscope.webhooks")

# Event kinds an endpoint may subscribe to. Beyond the four aircraft kinds this includes
# the watchdog system kinds (feed_down/feed_recovered) and the daily digest: the Settings
# UI offers checkboxes for all of these and the feed loop / digest service fan out to them,
# so they MUST survive the save filter. (Previously only the four aircraft kinds were kept,
# which silently disabled receiver-offline alerts and digest-to-webhook delivery.)
WEBHOOK_EVENT_TYPES = frozenset({
    "emergency", "military", "watchlist", "rare",
    "feed_down", "feed_recovered", "digest", "weekly_digest",
})
WEBHOOK_KINDS = frozenset({"discord", "slack", "mattermost", "ntfy", "generic"})
MAX_ENDPOINTS = 50


def clean_endpoints(endpoints: Any) -> list[dict[str, Any]]:
    """Normalise a client- or backup-supplied webhook list: http(s) URLs only, known
    kinds and event types, labels capped. Lenient by design — a bad entry is dropped,
    it doesn't fail the whole list. Shared by POST /api/webhooks and /api/import."""
    if not isinstance(endpoints, list):
        return []
    clean: list[dict[str, Any]] = []
    for ep in endpoints[:MAX_ENDPOINTS]:
        if not isinstance(ep, dict):
            continue
        url = ep.get("url")
        url = url.strip() if isinstance(url, str) else ""
        if not url.startswith(("http://", "https://")) or len(url) > 2048:
            continue
        kind = ep.get("kind")
        kind = kind.lower() if isinstance(kind, str) else "generic"
        if kind not in WEBHOOK_KINDS:
            kind = "generic"
        types = ep.get("types")
        types = [t for t in types if isinstance(t, str) and t in WEBHOOK_EVENT_TYPES] \
            if isinstance(types, list) else []
        label = ep.get("label")
        clean.append({"kind": kind, "url": url, "types": types,
                      "label": label[:60] if isinstance(label, str) else ""})
    return clean


# Strong references to in-flight fire-and-forget posts. asyncio only holds a weak
# reference to tasks created via create_task, so without this a webhook POST can be
# garbage-collected mid-flight ("Task was destroyed but it is pending"). Tasks
# remove themselves on completion. Capped so an outage or alert spike cannot pile
# up unbounded background tasks against the shared HTTP pool.
MAX_INFLIGHT = 64
_INFLIGHT: set[asyncio.Task] = set()
_DISCORD_MAX_CONTENT = 2000


def _redact_url(url: str) -> str:
    """Return scheme://host/... so bearer-equivalent tokens in webhook paths/queries
    never hit logs."""
    try:
        p = urlparse(url)
        return f"{p.scheme}://{p.netloc}/..." if p.scheme and p.netloc else "(invalid-url)"
    except Exception:
        return "(invalid-url)"


def _format_text(kind: str, ac: dict[str, Any]) -> str:
    when = datetime.now(timezone.utc).strftime("%H:%M UTC")
    # System events (watchdog) don't have aircraft metadata — render the supplied message verbatim
    # rather than the aircraft template.
    if kind in ("feed_down", "feed_recovered"):
        label = "📡 Receiver offline" if kind == "feed_down" else "✅ Receiver back online"
        return f"{label}: {ac.get('message', '(no detail)')} at {when}"
    # Digests — payload's `message` is the already-rendered text body. The weekly
    # renderer includes its own header line, so it passes through verbatim.
    if kind == "digest":
        return f"📋 PiScope Daily Digest ({when})\n\n{ac.get('message', '(empty digest)')}"
    if kind == "weekly_digest":
        return ac.get("message", "(empty weekly digest)")
    name = ac.get("display_name") or ac.get("hex", "?")
    type_code = ac.get("type_code") or "?"
    dist = ac.get("distance_nm")
    label = {
        "emergency": "🚨 Emergency squawk",
        "military":  "🛡️ Military aircraft",
        "watchlist": "⭐ Watchlist match",
        "rare":      "✨ Rare type sighted",
    }.get(kind, kind.title())
    dist_str = f"{dist:.0f} nm" if isinstance(dist, (int, float)) else "—"
    extras = []
    if ac.get("squawk"):
        extras.append(f"squawk {ac['squawk']}")
    if ac.get("altitude_baro"):
        extras.append(f"FL{ac['altitude_baro']//100}")
    extra_str = (" · " + " · ".join(extras)) if extras else ""
    return f"{label}: **{name}** ({type_code}, {dist_str}){extra_str} at {when}"


def _body_for(kind_endpoint: str, message: str, ac: dict[str, Any]) -> tuple[str, Union[str, dict[str, Any]]]:
    """Return (content_type, body) tailored to the endpoint flavour: a JSON-able dict,
    or plain text for ntfy."""
    if kind_endpoint == "discord":
        content = message if len(message) <= _DISCORD_MAX_CONTENT else message[:_DISCORD_MAX_CONTENT - 1] + "…"
        return "application/json", {"content": content, "allowed_mentions": {"parse": []}}
    if kind_endpoint in ("slack", "mattermost"):
        # Mattermost incoming webhooks are Slack-payload-compatible.
        return "application/json", {"text": message}
    if kind_endpoint == "ntfy":
        # ntfy uses plain text in the body and headers for title/tags.
        return "text/plain", message  # special-cased below
    # generic — POST the full payload as JSON
    return "application/json", {"message": message, "aircraft": ac}


async def _post_one(endpoint: dict[str, Any], message: str, ac: dict[str, Any],
                    *, skip_validate: bool = False) -> tuple[bool, Optional[str]]:
    url = endpoint.get("url")
    kind_endpoint = (endpoint.get("kind") or "generic").lower()
    if not isinstance(url, str) or not url.startswith(("http://", "https://")):
        return False, "Invalid URL"
    safe_url = _redact_url(url)
    # SSRF guard — same validation the tar1090/feed URLs get. resolve=True
    # because webhook URLs are user-supplied and we post to them on demand,
    # so the DNS-rebind-to-metadata vector is worth the lookup cost here.
    # _async so the blocking getaddrinfo runs off the event loop — this fires
    # from the feed poll loop on every alert and must never stall it.
    if not skip_validate:
        try:
            await validate_external_url_async(url, resolve=True)
        except ValueError as exc:
            log.info("webhook to %s blocked by SSRF guard: %s", safe_url, exc)
            return False, f"URL blocked: {exc}"
    try:
        content_type, body = _body_for(kind_endpoint, message, ac)
        client = await get_client()
        if isinstance(body, str):   # ntfy
            # ntfy expects text/plain body + optional Title / Tags headers.
            headers = {
                "Content-Type": "text/plain; charset=utf-8",
                "Title": "PiScope Radar alert",
                "Tags": str(ac.get("hex") or ""),
            }
            r = await client.post(url, content=body, headers=headers, timeout=6.0)
        else:
            r = await client.post(url, json=body, headers={"Content-Type": content_type}, timeout=6.0)
        if 200 <= r.status_code < 300:
            return True, None
        log.info("webhook to %s returned HTTP %d", safe_url, r.status_code)
        return False, f"HTTP {r.status_code}"
    except Exception as exc:
        # Webhooks failing must NEVER break the feed loop.
        log.info("webhook to %s failed: %s", safe_url, type(exc).__name__)
        return False, type(exc).__name__


def fan_out(kind: str, ac_payload: dict[str, Any]) -> None:
    """Fire-and-forget broadcast. Reads the current webhook list, fans out to each that
    subscribed to this event kind. Returns immediately; failed posts are silently dropped."""
    try:
        raw = settings_store.get("webhooks_json") or "[]"
        endpoints = json.loads(raw)
    except Exception:
        endpoints = []
    if not isinstance(endpoints, list) or not endpoints:
        return
    message = _format_text(kind, ac_payload)
    interested = [e for e in endpoints if isinstance(e, dict) and (kind in (e.get("types") or []))]
    if not interested:
        return
    # Schedule the posts without awaiting — we don't want the feed loop to block.
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        return
    for ep in interested:
        if len(_INFLIGHT) >= MAX_INFLIGHT:
            log.warning("webhook in-flight cap (%d) reached — dropping %s delivery", MAX_INFLIGHT, kind)
            return
        task = loop.create_task(_post_one(ep, message, ac_payload))
        _INFLIGHT.add(task)
        task.add_done_callback(_INFLIGHT.discard)
