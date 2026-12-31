"""Google Calendar 2-way sync for Pantry Pal Meal Plan & Shopping Trips.

Authenticates directly with a Google Cloud Service Account JSON key using
RS256 JWT assertion via ``cryptography`` + ``httpx`` (zero Google SDK
dependencies, zero OAuth browser redirects, works outbound from LAN-only
servers).

Design:
  * Supports either 1 combined Google Calendar (leave ``gcal_shopping_calendar_id``
    blank) or 2 separate calendars (Meals + Shopping Trips).
  * Every event created by Pantry Pal carries ``extendedProperties.private``
    with ``pantrypal_managed=1``, so Pantry Pal only ever reads or modifies
    its own events and never touches personal calendar events.
  * 2-way sync ("create in Pantry Pal, move/resize/delete from either side"):
      - Moving/resizing a meal in Google Calendar updates ``MealPlanEntry``.
      - Deleting a meal in Google Calendar removes ``MealPlanEntry``.
      - Moving/deleting a shopping trip occurrence in Google Calendar updates
        one-off trips or creates a move/skip override on repeating series.
  * Last-write-wins conflict avoidance via Google's ``updated`` timestamp and
    cached ``GcalSyncLink`` state.
"""
from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import logging
import os
import re
import time
from datetime import date, datetime, timedelta, timezone
from typing import Optional
from urllib.parse import quote
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import httpx
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding
from fastapi.concurrency import run_in_threadpool
from sqlalchemy.orm import Session

from ..config import settings
from ..models.db_models import GcalSyncLink, MealPlanEntry
from . import meal_plan, shopping_trips

logger = logging.getLogger(__name__)

_GCAL_API = "https://www.googleapis.com/calendar/v3"
_GCAL_SCOPE = "https://www.googleapis.com/auth/calendar"
_DEFAULT_TOKEN_URI = "https://oauth2.googleapis.com/token"
_PAST_WINDOW_DAYS = 7

_sync_lock = asyncio.Lock()
_push_debounce_task: Optional[asyncio.Task] = None
_push_runner_task: Optional[asyncio.Task] = None
_push_dirty: bool = False
_last_sync_info: dict = {"at": "", "ok": None, "summary": "", "error": ""}

_MEAL_EMOJI = {
    "breakfast": "☀️",
    "lunch": "🥗",
    "dinner": "🍽️",
    "side": "🥄",
}

MEAL_TYPES = ("breakfast", "lunch", "dinner", "side")

DEFAULT_COOK_MEAL_TIMES: dict[str, dict] = {
    "breakfast": {"enabled": False, "time": "08:00", "duration_min": 30},
    "lunch":     {"enabled": False, "time": "12:00", "duration_min": 45},
    "dinner":    {"enabled": True,  "time": "18:00", "duration_min": 60},
    "side":      {"enabled": False, "time": "18:00", "duration_min": 30},
}

DEFAULT_EVENT_CONFIG: dict = {
    "shopping": {
        "enabled": True,
        "all_day": True,
        "time": "10:00",
        "duration_min": 60,
    },
    "meal_banners": {
        "enabled": True,
    },
    "cook_events": {
        "enabled": False,
        "skip_eat_out": True,
        "meals": {k: dict(v) for k, v in DEFAULT_COOK_MEAL_TIMES.items()},
    },
}

_HHMM_RE = re.compile(r"^([01]\d|2[0-3]):([0-5]\d)$")
_NO_COOK_RE = re.compile(
    r"\b(eat(?:ing)?\s+out|take\s*-?\s*out|delivery|restaurant|leftovers?)\b",
    re.IGNORECASE,
)


def is_non_cooked_meal(entry: dict) -> bool:
    """True for entries like 'Eat Out', 'Takeout', or 'Leftovers' that shouldn't
    generate a 'Make: <meal>' cooking block. Pure."""
    title = str(entry.get("title") or "").strip()
    return bool(title and _NO_COOK_RE.search(title))


def _clean_hhmm(raw, fallback: str) -> str:
    s = str(raw or fallback).strip()
    return s if _HHMM_RE.match(s) else fallback


def _clean_dur(raw, fallback: int) -> int:
    try:
        v = int(raw if raw is not None else fallback)
    except (TypeError, ValueError):
        v = fallback
    return max(15, min(480, v))


def normalize_event_config(raw: dict | None) -> dict:
    """Normalize the 3-section Google Calendar event configuration. Pure.

    Sections:
      * ``shopping``: ``{enabled, all_day, time, duration_min}``
      * ``meal_banners``: ``{enabled}`` (all-day meal span across all days)
      * ``cook_events``: ``{enabled, meals: {breakfast|lunch|dinner|side: {enabled, time, duration_min}}}``
    """
    src = raw if isinstance(raw, dict) else {}

    # 1. Shopping trips
    s_in = src.get("shopping") if isinstance(src.get("shopping"), dict) else {}
    s_dflt = DEFAULT_EVENT_CONFIG["shopping"]
    shopping = {
        "enabled": bool(s_in["enabled"]) if "enabled" in s_in else s_dflt["enabled"],
        "all_day": bool(s_in["all_day"]) if "all_day" in s_in else s_dflt["all_day"],
        "time": _clean_hhmm(s_in.get("time"), s_dflt["time"]),
        "duration_min": _clean_dur(s_in.get("duration_min"), s_dflt["duration_min"]),
    }

    # 2. All-day meal banners
    b_in = src.get("meal_banners") if isinstance(src.get("meal_banners"), dict) else {}
    meal_banners = {
        "enabled": bool(b_in["enabled"]) if "enabled" in b_in else DEFAULT_EVENT_CONFIG["meal_banners"]["enabled"],
    }

    # 3. Cook-time ("Make: <meal>") events
    c_in = src.get("cook_events") if isinstance(src.get("cook_events"), dict) else {}
    c_meals_in = c_in.get("meals") if isinstance(c_in.get("meals"), dict) else {}
    meals_out: dict[str, dict] = {}
    for mt in MEAL_TYPES:
        md = DEFAULT_COOK_MEAL_TIMES[mt]
        m_in = c_meals_in.get(mt) if isinstance(c_meals_in.get(mt), dict) else {}
        meals_out[mt] = {
            "enabled": bool(m_in["enabled"]) if "enabled" in m_in else md["enabled"],
            "time": _clean_hhmm(m_in.get("time"), md["time"]),
            "duration_min": _clean_dur(m_in.get("duration_min"), md["duration_min"]),
        }
    cook_events = {
        "enabled": bool(c_in["enabled"]) if "enabled" in c_in else DEFAULT_EVENT_CONFIG["cook_events"]["enabled"],
        "skip_eat_out": bool(c_in["skip_eat_out"]) if "skip_eat_out" in c_in else True,
        "meals": meals_out,
    }

    return {
        "shopping": shopping,
        "meal_banners": meal_banners,
        "cook_events": cook_events,
    }


def configured_event_config() -> dict:
    """Return the normalized 3-section event config from settings."""
    return normalize_event_config(getattr(settings, "gcal_event_times", None))


def _resolve_tz(tz_name: str | None):
    """Return ``(tzinfo, iana_name_or_empty)`` for ``tz_name`` or local system tz."""
    name = (tz_name or "").strip()
    if name:
        try:
            return ZoneInfo(name), name
        except ZoneInfoNotFoundError:
            pass
    local_tz = datetime.now().astimezone().tzinfo or timezone.utc
    local_name = getattr(local_tz, "key", "") or ""
    return local_tz, local_name


def build_event_schedule(
    start_iso: str,
    end_iso: str,
    time_cfg: dict | None,
    tz_name: str = "",
    *,
    override: dict | None = None,
) -> tuple[dict, dict]:
    """Build Google Calendar ``(start_obj, end_obj)`` for an event. Pure.

    Multi-day events (``start_iso != end_iso``) always stay all-day banners.
    Single-day events honor any per-event user time override pulled from Google
    Calendar first, else the configured default time for that kind.
    """
    if start_iso != end_iso:
        return {"date": start_iso}, {"date": gcal_exclusive_end(end_iso)}

    ov = override or {}
    if ov.get("custom_all_day"):
        return {"date": start_iso}, {"date": gcal_exclusive_end(start_iso)}

    custom_t = str(ov.get("custom_start_time") or "").strip()
    if custom_t and _HHMM_RE.match(custom_t):
        hhmm = custom_t
        try:
            dur = max(15, min(720, int(ov.get("custom_duration_min") or 60)))
        except (TypeError, ValueError):
            dur = 60
        use_all_day = False
    else:
        cfg = time_cfg or {"all_day": True, "time": "18:00", "duration_min": 60}
        use_all_day = bool(cfg.get("all_day", True))
        hhmm = str(cfg.get("time") or "18:00").strip()
        if not _HHMM_RE.match(hhmm):
            hhmm = "18:00"
        try:
            dur = max(15, min(480, int(cfg.get("duration_min") or 60)))
        except (TypeError, ValueError):
            dur = 60

    if use_all_day:
        return {"date": start_iso}, {"date": gcal_exclusive_end(start_iso)}

    tz, iana = _resolve_tz(tz_name)
    d = date.fromisoformat(start_iso)
    hh, mm = int(hhmm[:2]), int(hhmm[3:5])
    start_dt = datetime(d.year, d.month, d.day, hh, mm, 0, tzinfo=tz)
    end_dt = start_dt + timedelta(minutes=dur)
    start_obj: dict = {"dateTime": start_dt.isoformat()}
    end_obj: dict = {"dateTime": end_dt.isoformat()}
    if iana:
        start_obj["timeZone"] = iana
        end_obj["timeZone"] = iana
    return start_obj, end_obj


def _patch_body_with_null_clearing(body: dict) -> dict:
    """Google Calendar PATCH requires explicitly clearing ``date`` when switching
    an existing event to ``dateTime`` (and vice versa)."""
    patched = dict(body)
    for field in ("start", "end"):
        obj = dict(patched.get(field) or {})
        if "dateTime" in obj:
            obj["date"] = None
        elif "date" in obj:
            obj["dateTime"] = None
            obj["timeZone"] = None
        patched[field] = obj
    return patched


class GcalError(Exception):
    """Raised when Google Calendar configuration, auth, or API calls fail."""


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def parse_service_account_json(raw: str | None) -> dict:
    """Validate and parse a Google Service Account JSON key string. Pure."""
    text = (raw or "").strip()
    if not text:
        raise GcalError("Service Account JSON is empty.")
    try:
        data = json.loads(text)
    except ValueError as e:
        raise GcalError(f"Service Account JSON is not valid JSON: {e}") from e
    if not isinstance(data, dict):
        raise GcalError("Service Account JSON must be a JSON object.")
    email = str(data.get("client_email") or "").strip()
    pkey = str(data.get("private_key") or "").strip()
    if not email or "@" not in email:
        raise GcalError("Service Account JSON is missing 'client_email'.")
    if "BEGIN" not in pkey or "PRIVATE KEY" not in pkey:
        raise GcalError("Service Account JSON is missing a valid 'private_key'.")
    return {
        "client_email": email,
        "private_key": pkey,
        "token_uri": str(data.get("token_uri") or _DEFAULT_TOKEN_URI).strip() or _DEFAULT_TOKEN_URI,
    }


def configured_service_account_email() -> str:
    """Return the configured service account's client_email, or '' if unset/invalid."""
    try:
        return parse_service_account_json(settings.gcal_service_account_json)["client_email"]
    except GcalError:
        return ""


def is_configured() -> bool:
    """True when Google Calendar sync is enabled with credentials and at least one calendar ID."""
    # Never let a local dev server (PR_DEV=1) silently sync to a live Google
    # Calendar from a copied database unless explicitly opted in.
    if os.environ.get("PR_DEV") == "1" and os.environ.get("PR_DEV_GCAL") != "1":
        return False
    if not getattr(settings, "gcal_enabled", False):
        return False
    if not configured_service_account_email():
        return False
    meals_id = (getattr(settings, "gcal_meals_calendar_id", "") or "").strip()
    shop_id = (getattr(settings, "gcal_shopping_calendar_id", "") or "").strip()
    return bool(meals_id or shop_id)


def get_last_sync_info() -> dict:
    return dict(_last_sync_info)


def build_jwt_assertion(sa: dict, now: int | None = None) -> str:
    """Build a signed RS256 JWT assertion for Google OAuth2 service-account token exchange."""
    iat = int(time.time()) if now is None else int(now)
    header = {"alg": "RS256", "typ": "JWT"}
    claims = {
        "iss": sa["client_email"],
        "scope": _GCAL_SCOPE,
        "aud": sa["token_uri"],
        "iat": iat,
        "exp": iat + 3600,
    }
    signing_input = (
        f"{_b64url(json.dumps(header, separators=(',', ':')).encode('utf-8'))}."
        f"{_b64url(json.dumps(claims, separators=(',', ':')).encode('utf-8'))}"
    )
    try:
        key = serialization.load_pem_private_key(
            sa["private_key"].encode("utf-8"), password=None
        )
        sig = key.sign(signing_input.encode("ascii"), padding.PKCS1v15(), hashes.SHA256())
    except Exception as e:  # noqa: BLE001
        raise GcalError(f"Could not sign Service Account key: {e}") from e
    return f"{signing_input}.{_b64url(sig)}"


def gcal_exclusive_end(inclusive_end_iso: str) -> str:
    """Convert inclusive YYYY-MM-DD end date to Google Calendar's exclusive end.date."""
    d = date.fromisoformat(inclusive_end_iso)
    return (d + timedelta(days=1)).isoformat()


def gcal_inclusive_end(start_iso: str, exclusive_end_iso: str) -> str:
    """Convert Google Calendar's exclusive end.date back to inclusive YYYY-MM-DD."""
    s = date.fromisoformat(start_iso)
    e = date.fromisoformat(exclusive_end_iso) - timedelta(days=1)
    return max(s, e).isoformat()


def _clean_gcal_ingredient(raw: str) -> str:
    """Clean internal Pantry Pal markers on an ingredient line for Google Calendar."""
    from . import recipe_match

    text = recipe_match.strip_consumes_marker(str(raw or ""))
    text = re.sub(r"\s*\[optional\]", " (optional)", text, flags=re.IGNORECASE)
    return re.sub(r"\s{2,}", " ", text).strip()


def _format_recipe_details_lines(recipe: dict | None) -> list[str]:
    """Build optional Recipe URL + Ingredients lines for a meal calendar event. Pure."""
    if not isinstance(recipe, dict):
        return []
    out: list[str] = []
    org_url = str(recipe.get("orgURL") or recipe.get("source_url") or "").strip()
    if org_url.lower().startswith(("http://", "https://")):
        out.append(f"Recipe: {org_url}")

    ing_lines: list[str] = []
    for ing in recipe.get("recipeIngredient") or []:
        if not isinstance(ing, dict):
            continue
        sec = str(ing.get("title") or "").strip()
        raw = str(ing.get("display") or ing.get("originalText") or ing.get("note") or "").strip()
        cleaned = _clean_gcal_ingredient(raw)
        if sec:
            ing_lines.append(f"{sec}:")
        if cleaned:
            ing_lines.append(f"- {cleaned}")
    if ing_lines:
        if out:
            out.append("")
        out.append("Ingredients:")
        out.extend(ing_lines)
    return out


def format_meal_event(entry: dict, *, recipe: dict | None = None) -> dict:
    """Build the all-day meal banner event body covering all days of a meal. Pure."""
    start_iso = str(entry["date"])[:10]
    span = meal_plan.clamp_span_days(entry.get("span_days", 1))
    end_iso = (date.fromisoformat(start_iso) + timedelta(days=span - 1)).isoformat()
    etype = str(entry.get("entry_type") or "dinner").strip().lower()
    emoji = _MEAL_EMOJI.get(etype, "🍽️")
    title = str(entry.get("title") or "Planned Meal").strip() or "Planned Meal"
    summary = f"{emoji} {title}"
    desc_lines = [f"{etype.capitalize()} · {span} day" + ("" if span == 1 else "s")]
    recipe_lines = _format_recipe_details_lines(recipe)
    if recipe_lines:
        desc_lines.append("")
        desc_lines.extend(recipe_lines)
    desc_lines.append("")
    desc_lines.append("Managed by Pantry Pal")
    local_key = f"meal:{entry['id']}"
    return {
        "local_key": local_key,
        "kind": "meal",
        "start_date": start_iso,
        "end_date": end_iso,
        "meal_entry_id": int(entry["id"]),
        "trip_id": None,
        "series_id": None,
        "occurrence_date": None,
        "body": {
            "summary": summary,
            "description": "\n".join(desc_lines),
            "start": {"date": start_iso},
            "end": {"date": gcal_exclusive_end(end_iso)},
            "extendedProperties": {
                "private": {
                    "pantrypal_managed": "1",
                    "pantrypal_kind": "meal",
                    "pantrypal_key": local_key,
                }
            },
        },
    }


def format_meal_make_event(
    entry: dict,
    *,
    cook_cfg: dict | None = None,
    tz_name: str = "",
    override: dict | None = None,
    make_date: str | None = None,
    recipe: dict | None = None,
) -> dict | None:
    """Build the timed Day-1 '🍳 Make: <meal>' event when cook-time events are
    enabled for this meal type (returns None if disabled). Pure."""
    meal_day1 = str(entry["date"])[:10]
    target_day = str(make_date or meal_day1)[:10]
    etype = str(entry.get("entry_type") or "dinner").strip().lower()
    cfg_root = cook_cfg if isinstance(cook_cfg, dict) else DEFAULT_EVENT_CONFIG["cook_events"]
    if not cfg_root.get("enabled", False):
        return None
    if cfg_root.get("skip_eat_out", True) and is_non_cooked_meal(entry):
        return None
    meals_map = cfg_root.get("meals") if isinstance(cfg_root.get("meals"), dict) else {}
    mcfg = meals_map.get(etype) or DEFAULT_COOK_MEAL_TIMES.get(etype, DEFAULT_COOK_MEAL_TIMES["dinner"])
    if not mcfg.get("enabled", False):
        return None
    title = str(entry.get("title") or "Planned Meal").strip() or "Planned Meal"
    summary = f"🍳 Make: {title}"
    desc_lines = [f"Time to make {title} ({etype.capitalize()})"]
    recipe_lines = _format_recipe_details_lines(recipe)
    if recipe_lines:
        desc_lines.append("")
        desc_lines.extend(recipe_lines)
    desc_lines.append("")
    desc_lines.append("Managed by Pantry Pal")
    desc = "\n".join(desc_lines)
    local_key = f"meal_make:{entry['id']}"
    time_cfg = {
        "all_day": False,
        "time": mcfg.get("time") or "18:00",
        "duration_min": mcfg.get("duration_min") or 60,
    }
    start_obj, end_obj = build_event_schedule(
        target_day, target_day, time_cfg, tz_name, override=override
    )
    return {
        "local_key": local_key,
        "kind": "meal_make",
        "start_date": target_day,
        "end_date": target_day,
        "meal_entry_id": int(entry["id"]),
        "trip_id": None,
        "series_id": None,
        "occurrence_date": meal_day1,
        "body": {
            "summary": summary,
            "description": desc,
            "start": start_obj,
            "end": end_obj,
            "extendedProperties": {
                "private": {
                    "pantrypal_managed": "1",
                    "pantrypal_kind": "meal_make",
                    "pantrypal_key": local_key,
                }
            },
        },
    }


def format_trip_event(
    trip: dict,
    *,
    shopping_cfg: dict | None = None,
    tz_name: str = "",
    override: dict | None = None,
) -> dict:
    """Build a Google Calendar event body for one Pantry Pal shopping trip occurrence. Pure."""
    trip_date = str(trip["date"])[:10]
    store = str(trip.get("store_name") or "Shopping Trip").strip() or "Shopping Trip"
    summary = f"🛒 {store}"
    lines: list[str] = []
    notes = str(trip.get("notes") or "").strip()
    if notes:
        lines.append(notes)
        lines.append("")
    items = [it for it in (trip.get("items") or []) if not it.get("checked")]
    projected = [it for it in (trip.get("projected") or []) if not it.get("checked")]
    if items:
        lines.append(f"{store} shopping list:")
        for it in items:
            lbl = str(it.get("display") or it.get("note") or "").strip()
            if lbl:
                lines.append(f"- {lbl}")
    if projected:
        if items:
            lines.append("")
        lines.append("Scheduled / recurring items:")
        for it in projected:
            lbl = str(it.get("display") or it.get("note") or "").strip()
            if lbl:
                lines.append(f"- {lbl}")
    if not items and not projected:
        lines.append("No items on list yet.")
    lines.append("")
    lines.append("Managed by Pantry Pal")

    series_id = trip.get("series_id")
    if series_id is not None:
        occ = str(trip.get("occurrence_date") or trip_date)[:10]
        local_key = f"trip:{int(series_id)}:{occ}"
        trip_id = int(trip["id"]) if trip.get("id") is not None else int(series_id)
    else:
        occ = None
        trip_id = int(trip["id"])
        local_key = f"trip:{trip_id}"

    scfg = shopping_cfg if isinstance(shopping_cfg, dict) else DEFAULT_EVENT_CONFIG["shopping"]
    start_obj, end_obj = build_event_schedule(
        trip_date, trip_date, scfg, tz_name, override=override
    )

    return {
        "local_key": local_key,
        "kind": "trip",
        "start_date": trip_date,
        "end_date": trip_date,
        "meal_entry_id": None,
        "trip_id": trip_id,
        "series_id": int(series_id) if series_id is not None else None,
        "occurrence_date": occ,
        "body": {
            "summary": summary,
            "description": "\n".join(lines),
            "start": start_obj,
            "end": end_obj,
            "extendedProperties": {
                "private": {
                    "pantrypal_managed": "1",
                    "pantrypal_kind": "trip",
                    "pantrypal_key": local_key,
                }
            },
        },
    }


def _payload_hash(calendar_id: str, body: dict) -> str:
    stable = json.dumps(
        {
            "cal": calendar_id,
            "summary": body.get("summary", ""),
            "description": body.get("description", ""),
            "start": body.get("start", {}),
            "end": body.get("end", {}),
        },
        sort_keys=True,
    )
    return hashlib.sha256(stable.encode("utf-8")).hexdigest()[:24]


class GcalClient:
    """Thin async Google Calendar v3 REST client using a Service Account JSON key."""

    _token_cache: dict[str, tuple[str, float]] = {}
    _tz_cache: dict[str, str] = {}

    def __init__(self, service_account_json: str | None = None):
        raw = service_account_json if service_account_json is not None else settings.gcal_service_account_json
        self.sa = parse_service_account_json(raw)

    async def get_calendar_timezone(self, calendar_id: str) -> str:
        cid = (calendar_id or "").strip()
        if not cid:
            return ""
        if cid in self._tz_cache:
            return self._tz_cache[cid]
        try:
            info = await self.get_calendar(cid)
            tz = str(info.get("timeZone") or "").strip()
            if tz:
                self._tz_cache[cid] = tz
                return tz
        except Exception:  # noqa: BLE001
            pass
        return ""

    async def _access_token(self, client: httpx.AsyncClient) -> str:
        cache_key = self.sa["client_email"]
        cached = self._token_cache.get(cache_key)
        now = time.time()
        if cached and cached[1] > now + 120:
            return cached[0]
        assertion = build_jwt_assertion(self.sa)
        try:
            r = await client.post(
                self.sa["token_uri"],
                data={
                    "grant_type": "urn:ietf:params:oauth:grant-type:jwt-bearer",
                    "assertion": assertion,
                },
            )
        except httpx.HTTPError as e:
            raise GcalError(f"Could not reach Google OAuth server: {e}") from e
        if r.status_code >= 400:
            raise GcalError(f"Google auth failed ({r.status_code}): {r.text[:250]}")
        tok = r.json()
        access_token = str(tok.get("access_token") or "").strip()
        if not access_token:
            raise GcalError("Google OAuth response did not contain an access_token.")
        expires_in = int(tok.get("expires_in") or 3600)
        self._token_cache[cache_key] = (access_token, now + expires_in)
        return access_token

    async def _request(self, method: str, path: str, *, params: dict | None = None,
                       body: dict | None = None, allow_not_found: bool = False) -> dict | None:
        async with httpx.AsyncClient(timeout=20.0) as client:
            token = await self._access_token(client)
            try:
                r = await client.request(
                    method,
                    f"{_GCAL_API}{path}",
                    headers={"Authorization": f"Bearer {token}"},
                    params=params,
                    json=body,
                )
            except httpx.HTTPError as e:
                raise GcalError(f"Could not reach Google Calendar: {e}") from e
        if allow_not_found and r.status_code in (404, 410):
            return None
        if r.status_code >= 400:
            detail = r.text[:260]
            try:
                err_obj = r.json().get("error") or {}
                if isinstance(err_obj, dict) and err_obj.get("message"):
                    detail = str(err_obj["message"])
            except Exception:  # noqa: BLE001
                pass
            if r.status_code == 404:
                raise GcalError(
                    f"Calendar not found (404): {detail}. Make sure the Calendar ID is exact "
                    f"and shared with {self.sa['client_email']}."
                )
            if r.status_code == 403:
                raise GcalError(
                    f"Permission denied (403): {detail}. Share the calendar with "
                    f"{self.sa['client_email']} using 'Make changes to events'."
                )
            raise GcalError(f"Google Calendar error ({r.status_code}): {detail}")
        if not r.content:
            return {}
        return r.json()

    async def get_calendar(self, calendar_id: str) -> dict:
        cid = quote(calendar_id.strip(), safe="")
        return await self._request("GET", f"/calendars/{cid}") or {}

    async def list_managed_events(self, calendar_id: str, start_iso: str, end_iso: str) -> list[dict]:
        cid = quote(calendar_id.strip(), safe="")
        # Pad time window by 2 days on each side to catch timezone boundaries cleanly.
        t_min = (date.fromisoformat(start_iso) - timedelta(days=2)).isoformat() + "T00:00:00Z"
        t_max = (date.fromisoformat(end_iso) + timedelta(days=2)).isoformat() + "T23:59:59Z"
        items: list[dict] = []
        page_token: str | None = None
        for _ in range(10):
            params: dict = {
                "privateExtendedProperty": "pantrypal_managed=1",
                "showDeleted": "true",
                "singleEvents": "true",
                "timeMin": t_min,
                "timeMax": t_max,
                "maxResults": 250,
            }
            if page_token:
                params["pageToken"] = page_token
            data = await self._request("GET", f"/calendars/{cid}/events", params=params) or {}
            items.extend(data.get("items") or [])
            page_token = data.get("nextPageToken")
            if not page_token:
                break
        return items

    async def create_event(self, calendar_id: str, body: dict) -> dict:
        cid = quote(calendar_id.strip(), safe="")
        return await self._request("POST", f"/calendars/{cid}/events", body=body) or {}

    async def patch_event(self, calendar_id: str, event_id: str, body: dict) -> dict | None:
        cid = quote(calendar_id.strip(), safe="")
        eid = quote(event_id.strip(), safe="")
        return await self._request(
            "PATCH", f"/calendars/{cid}/events/{eid}",
            body=_patch_body_with_null_clearing(body),
            allow_not_found=True,
        )

    async def delete_event(self, calendar_id: str, event_id: str) -> None:
        cid = quote(calendar_id.strip(), safe="")
        eid = quote(event_id.strip(), safe="")
        await self._request("DELETE", f"/calendars/{cid}/events/{eid}", allow_not_found=True)


async def test_connection(
    *,
    service_account_json: str | None = None,
    meals_calendar_id: str | None = None,
    shopping_calendar_id: str | None = None,
) -> dict:
    """Verify Service Account auth and access to configured calendar(s)."""
    client = GcalClient(service_account_json)
    m_id = (meals_calendar_id if meals_calendar_id is not None else settings.gcal_meals_calendar_id or "").strip()
    s_id = (shopping_calendar_id if shopping_calendar_id is not None else settings.gcal_shopping_calendar_id or "").strip()
    if not m_id and not s_id:
        raise GcalError("Enter at least one Google Calendar ID.")

    checked: list[dict] = []
    seen: set[str] = set()
    for role, cid in (("Meals", m_id), ("Shopping Trips", s_id)):
        if not cid:
            continue
        if cid in seen:
            continue
        seen.add(cid)
        info = await client.get_calendar(cid)
        checked.append({
            "role": "Meals & Shopping Trips" if (m_id and not s_id) or (m_id == s_id) else role,
            "calendar_id": cid,
            "summary": str(info.get("summary") or cid),
        })
    return {
        "ok": True,
        "client_email": client.sa["client_email"],
        "calendars": checked,
    }


def _extract_event_time_override(ev: dict, tz_name: str = "") -> dict:
    """Extract a user-dragged time override from a Google Calendar event. Pure.

    Returns ``{"custom_start_time": "HH:MM" | None, "custom_duration_min": int | None,
    "custom_all_day": 0 | 1}``.
    """
    start_obj = ev.get("start") or {}
    end_obj = ev.get("end") or {}
    raw_s = str(start_obj.get("dateTime") or "").strip()
    if raw_s:
        try:
            sdt = datetime.fromisoformat(raw_s.replace("Z", "+00:00"))
            tz, _ = _resolve_tz(start_obj.get("timeZone") or tz_name)
            if sdt.tzinfo is not None:
                sdt = sdt.astimezone(tz)
            raw_e = str(end_obj.get("dateTime") or "").strip()
            dur = 60
            if raw_e:
                edt = datetime.fromisoformat(raw_e.replace("Z", "+00:00"))
                if edt.tzinfo is not None:
                    edt = edt.astimezone(tz)
                diff = int(round((edt - sdt).total_seconds() / 60))
                if diff >= 15:
                    dur = min(720, diff)
            return {
                "custom_start_time": f"{sdt.hour:02d}:{sdt.minute:02d}",
                "custom_duration_min": dur,
                "custom_all_day": 0,
            }
        except ValueError:
            pass
    if start_obj.get("date"):
        return {
            "custom_start_time": None,
            "custom_duration_min": None,
            "custom_all_day": 1,
        }
    return {"custom_start_time": None, "custom_duration_min": None, "custom_all_day": 0}


def _link_time_override(link: GcalSyncLink | None) -> dict | None:
    if link is None:
        return None
    if link.custom_all_day == 1:
        return {"custom_all_day": 1}
    if link.custom_start_time:
        return {
            "custom_start_time": link.custom_start_time,
            "custom_duration_min": link.custom_duration_min or 60,
            "custom_all_day": 0,
        }
    return None


def _extract_event_dates(ev: dict) -> tuple[str, str] | None:
    """Return ``(start_iso, inclusive_end_iso)`` from a Google Calendar event, or None."""
    start_obj = ev.get("start") or {}
    end_obj = ev.get("end") or {}
    raw_start = str(start_obj.get("date") or start_obj.get("dateTime") or "").strip()[:10]
    raw_end = str(end_obj.get("date") or end_obj.get("dateTime") or "").strip()[:10]
    if not raw_start:
        return None
    try:
        date.fromisoformat(raw_start)
    except ValueError:
        return None
    if start_obj.get("date") and end_obj.get("date"):
        try:
            return raw_start, gcal_inclusive_end(raw_start, raw_end)
        except ValueError:
            return raw_start, raw_start
    # Timed event (single day; keep start date so a late-night event crossing midnight stays on its start day)
    return raw_start, raw_start


async def sync_all(
    db: Session,
    *,
    pull: bool = True,
    push: bool = True,
    client: Optional[GcalClient] = None,
    today: Optional[date] = None,
) -> dict:
    """Run a full Google Calendar sync (optional 2-way pull followed by push).

    Serialized with an asyncio.Lock so concurrent edits and periodic polls
    never race. Returns a summary dict of pulled/pushed counts.
    """
    global _last_sync_info
    async with _sync_lock:
        if client is None:
            if not is_configured():
                return {"ok": False, "skipped": True, "reason": "Google Calendar sync is not configured."}
            client = GcalClient()

        meals_cal = (settings.gcal_meals_calendar_id or "").strip()
        shop_cal = (settings.gcal_shopping_calendar_id or "").strip()
        eff_meals_cal = meals_cal or shop_cal
        eff_shop_cal = shop_cal or meals_cal
        if not eff_meals_cal and not eff_shop_cal:
            return {"ok": False, "skipped": True, "reason": "No Google Calendar ID configured."}

        ref_today = today or date.today()
        days_ahead = max(7, min(365, int(getattr(settings, "gcal_sync_days_ahead", 60) or 60)))
        win_start = (ref_today - timedelta(days=_PAST_WINDOW_DAYS)).isoformat()
        win_end = (ref_today + timedelta(days=days_ahead)).isoformat()

        stats = {
            "pulled_moved": 0,
            "pulled_deleted": 0,
            "created": 0,
            "updated": 0,
            "deleted": 0,
            "window": [win_start, win_end],
        }

        ev_cfg = configured_event_config()
        shopping_cfg = ev_cfg["shopping"]
        banners_enabled = bool(ev_cfg["meal_banners"]["enabled"])
        cook_cfg = ev_cfg["cook_events"]
        cook_enabled = bool(cook_cfg["enabled"])

        tz_by_cal: dict[str, str] = {}
        get_tz_fn = getattr(client, "get_calendar_timezone", None)
        for cid in {c for c in (eff_meals_cal, eff_shop_cal) if c}:
            if callable(get_tz_fn):
                tz_by_cal[cid] = await get_tz_fn(cid)
            else:
                tz_by_cal[cid] = ""

        remote_by_cal: dict[str, dict[str, dict]] = {}
        try:
            # ── Phase A: Pull edits/deletions from Google Calendar (2-way) ──
            if pull and getattr(settings, "gcal_two_way", True):
                links = await run_in_threadpool(lambda: db.query(GcalSyncLink).all())
                cals_to_poll = sorted({l.calendar_id for l in links if l.calendar_id} | {c for c in (eff_meals_cal, eff_shop_cal) if c})
                for cid in cals_to_poll:
                    evs = await client.list_managed_events(cid, win_start, win_end)
                    remote_by_cal[cid] = {str(e.get("id")): e for e in evs if e.get("id")}

                def _apply_pulls() -> tuple[int, int]:
                    moved = 0
                    deleted = 0
                    for link in db.query(GcalSyncLink).all():
                        if link.custom_all_day == -1:
                            # Dismissed meal_make event — nothing to pull.
                            continue
                        if link.last_start_date < win_start or link.last_start_date > win_end:
                            continue
                        ev_map = remote_by_cal.get(link.calendar_id, {})
                        ev = ev_map.get(link.gcal_event_id)
                        if ev is None:
                            continue
                        gcal_updated = str(ev.get("updated") or "")
                        status = str(ev.get("status") or "").lower()
                        if status == "cancelled":
                            if link.kind == "meal_make":
                                # Deleting just the 'Make:' event suppresses it without deleting the meal banner.
                                link.custom_all_day = -1
                                link.last_gcal_updated = gcal_updated
                                db.commit()
                                deleted += 1
                                continue
                            if link.kind == "meal" and link.meal_entry_id:
                                row = db.query(MealPlanEntry).filter(MealPlanEntry.id == link.meal_entry_id).first()
                                if row is not None and row.date == link.last_start_date:
                                    meal_plan.delete_entry(db, link.meal_entry_id)
                                    deleted += 1
                            elif link.kind == "trip":
                                if link.series_id and link.occurrence_date:
                                    shopping_trips.delete_trip(
                                        db, link.series_id, scope="single",
                                        occurrence_date=link.occurrence_date,
                                    )
                                    deleted += 1
                                elif link.trip_id:
                                    shopping_trips.delete_trip(db, link.trip_id, scope="series")
                                    deleted += 1
                            db.delete(link)
                            db.commit()
                            continue

                        if gcal_updated and gcal_updated == link.last_gcal_updated:
                            continue

                        dates = _extract_event_dates(ev)
                        if not dates:
                            continue
                        new_start, new_end = dates
                        cal_tz = tz_by_cal.get(link.calendar_id, "")
                        ov = _extract_event_time_override(ev, cal_tz)

                        if link.kind == "meal_make":
                            # User dragged 'Make: <meal>' to a new time or prep day — preserve it independently!
                            changed_make = (
                                new_start != link.last_start_date
                                or (ov["custom_start_time"] or None) != (link.custom_start_time or None)
                                or (ov["custom_duration_min"] or None) != (link.custom_duration_min or None)
                                or int(ov["custom_all_day"] or 0) != int(link.custom_all_day or 0)
                            )
                            if changed_make:
                                link.last_start_date = new_start
                                link.last_end_date = new_start
                                link.custom_start_time = ov["custom_start_time"]
                                link.custom_duration_min = ov["custom_duration_min"]
                                link.custom_all_day = ov["custom_all_day"]
                                link.last_payload_hash = ""
                                moved += 1
                            link.last_gcal_updated = gcal_updated
                            db.commit()
                            continue

                        # Record any time-of-day change made by the user in Google Calendar
                        # so subsequent Pantry Pal syncs preserve their custom time.
                        time_changed = (
                            new_start == new_end
                            and (
                                (ov["custom_start_time"] or None) != (link.custom_start_time or None)
                                or (ov["custom_duration_min"] or None) != (link.custom_duration_min or None)
                                or int(ov["custom_all_day"] or 0) != int(link.custom_all_day or 0)
                            )
                        )
                        if new_start == link.last_start_date and new_end == link.last_end_date:
                            if time_changed:
                                link.custom_start_time = ov["custom_start_time"]
                                link.custom_duration_min = ov["custom_duration_min"]
                                link.custom_all_day = ov["custom_all_day"]
                                link.last_payload_hash = ""
                                moved += 1
                            link.last_gcal_updated = gcal_updated
                            db.commit()
                            continue

                        if link.kind == "meal" and link.meal_entry_id:
                            row = db.query(MealPlanEntry).filter(MealPlanEntry.id == link.meal_entry_id).first()
                            if row is not None:
                                local_span = meal_plan.clamp_span_days(row.span_days)
                                local_end = (date.fromisoformat(row.date) + timedelta(days=local_span - 1)).isoformat()
                                if row.date == link.last_start_date and local_end == link.last_end_date:
                                    new_span = meal_plan.clamp_span_days(
                                        (date.fromisoformat(new_end) - date.fromisoformat(new_start)).days + 1
                                    )
                                    meal_plan.update_entry(db, link.meal_entry_id, date=new_start, span_days=new_span)
                                    link.last_start_date = new_start
                                    link.last_end_date = (date.fromisoformat(new_start) + timedelta(days=new_span - 1)).isoformat()
                                    if new_span == 1:
                                        link.custom_start_time = ov["custom_start_time"]
                                        link.custom_duration_min = ov["custom_duration_min"]
                                        link.custom_all_day = ov["custom_all_day"]
                                    else:
                                        link.custom_start_time = None
                                        link.custom_duration_min = None
                                        link.custom_all_day = 0
                                    link.last_gcal_updated = gcal_updated
                                    link.last_payload_hash = ""
                                    db.commit()
                                    moved += 1
                        elif link.kind == "trip":
                            if link.series_id and link.occurrence_date:
                                shopping_trips.update_trip(
                                    db, link.series_id, scope="single",
                                    occurrence_date=link.occurrence_date,
                                    trip_date=new_start,
                                )
                                link.last_start_date = new_start
                                link.last_end_date = new_start
                                link.custom_start_time = ov["custom_start_time"]
                                link.custom_duration_min = ov["custom_duration_min"]
                                link.custom_all_day = ov["custom_all_day"]
                                link.last_gcal_updated = gcal_updated
                                link.last_payload_hash = ""
                                db.commit()
                                moved += 1
                            elif link.trip_id:
                                shopping_trips.update_trip(
                                    db, link.trip_id, scope="single",
                                    trip_date=new_start,
                                )
                                link.last_start_date = new_start
                                link.last_end_date = new_start
                                link.custom_start_time = ov["custom_start_time"]
                                link.custom_duration_min = ov["custom_duration_min"]
                                link.custom_all_day = ov["custom_all_day"]
                                link.last_gcal_updated = gcal_updated
                                link.last_payload_hash = ""
                                db.commit()
                                moved += 1
                    return moved, deleted

                pulled_moved, pulled_deleted = await run_in_threadpool(_apply_pulls)
                stats["pulled_moved"] = pulled_moved
                stats["pulled_deleted"] = pulled_deleted

            # ── Phase B: Push Pantry Pal meals & shopping trips -> Google Calendar ──
            if push:
                existing_links = await run_in_threadpool(
                    lambda: {l.local_key: l for l in db.query(GcalSyncLink).all()}
                )
                desired: dict[str, tuple[str, dict]] = {}  # local_key -> (calendar_id, spec)

                dismissed_keys: set[str] = {
                    lk for lk, l in existing_links.items() if l.custom_all_day == -1
                }

                if meals_cal and (banners_enabled or cook_enabled):
                    meal_tz = tz_by_cal.get(meals_cal, "")
                    meal_rows = await run_in_threadpool(meal_plan.list_range, db, win_start, win_end)
                    active_meal_ids = {int(m["id"]) for m in meal_rows}
                    slugs = sorted({
                        str(m.get("recipe_slug") or "").strip()
                        for m in meal_rows
                        if m.get("recipe_slug")
                    })

                    def _load_recipes() -> dict[str, dict]:
                        from . import recipe_store
                        out_map: dict[str, dict] = {}
                        for sl in slugs:
                            try:
                                det = recipe_store.detail(db, sl)
                                if det:
                                    out_map[sl] = det
                            except Exception:  # noqa: BLE001
                                pass
                        return out_map

                    recipes_by_slug = await run_in_threadpool(_load_recipes) if slugs else {}
                    for m in meal_rows:
                        rec = recipes_by_slug.get(str(m.get("recipe_slug") or "").strip())
                        if banners_enabled:
                            spec = format_meal_event(m, recipe=rec)
                            desired[spec["local_key"]] = (meals_cal, spec)
                        if cook_enabled:
                            make_lk = f"meal_make:{m['id']}"
                            if make_lk not in dismissed_keys:
                                make_link = existing_links.get(make_lk)
                                meal_day1 = str(m["date"])[:10]
                                target_make_day = (
                                    make_link.last_start_date
                                    if (make_link and make_link.occurrence_date == meal_day1 and make_link.last_start_date)
                                    else meal_day1
                                )
                                make_spec = format_meal_make_event(
                                    m,
                                    cook_cfg=cook_cfg,
                                    tz_name=meal_tz,
                                    override=_link_time_override(make_link),
                                    make_date=target_make_day,
                                    recipe=rec,
                                )
                                if make_spec is not None:
                                    desired[make_spec["local_key"]] = (meals_cal, make_spec)
                    dismissed_keys = {
                        lk for lk in dismissed_keys
                        if existing_links[lk].meal_entry_id in active_meal_ids
                    }
                else:
                    dismissed_keys = set()

                if eff_shop_cal and shopping_cfg.get("enabled", True):
                    shop_tz = tz_by_cal.get(eff_shop_cal, "")
                    trip_data = await shopping_trips.get_trips_for_range(db, win_start, win_end)
                    for t in trip_data.get("trips") or []:
                        if t.get("series_id") is not None:
                            occ = str(t.get("occurrence_date") or t["date"])[:10]
                            lk = f"trip:{int(t['series_id'])}:{occ}"
                        else:
                            lk = f"trip:{int(t['id'])}"
                        spec = format_trip_event(
                            t,
                            shopping_cfg=shopping_cfg,
                            tz_name=shop_tz,
                            override=_link_time_override(existing_links.get(lk)),
                        )
                        desired[spec["local_key"]] = (eff_shop_cal, spec)

                # Track events deleted during Phase B so orphan reconciliation
                # below doesn't delete or double-count them from the Phase A snapshot.
                deleted_in_run: set[tuple[str, str]] = set()

                # Map any existing non-cancelled remote managed events by
                # (calendar_id, pantrypal_key) so we adopt them instead of
                # creating duplicates if a previous push lost its link row.
                remote_by_key: dict[tuple[str, str], dict] = {}
                for cid, ev_map in remote_by_cal.items():
                    for ev in ev_map.values():
                        if str(ev.get("status") or "").lower() == "cancelled":
                            continue
                        priv = ((ev.get("extendedProperties") or {}).get("private") or {})
                        pk = str(priv.get("pantrypal_key") or "").strip()
                        if pk and (cid, pk) not in remote_by_key:
                            remote_by_key[(cid, pk)] = ev

                for local_key, (cal_id, spec) in desired.items():
                    h = _payload_hash(cal_id, spec["body"])
                    link = existing_links.get(local_key)
                    if link is None:
                        adopted = remote_by_key.get((cal_id, local_key))
                        if adopted and adopted.get("id"):
                            ev_id = str(adopted["id"])
                            patched = await client.patch_event(cal_id, ev_id, spec["body"])
                            if patched is None:
                                patched = await client.create_event(cal_id, spec["body"])
                            ev_id = str(patched.get("id") or ev_id)
                            upd_ts = str(patched.get("updated") or "")
                            stats["updated"] += 1
                        else:
                            created = await client.create_event(cal_id, spec["body"])
                            ev_id = str(created.get("id") or "")
                            upd_ts = str(created.get("updated") or "")
                            if ev_id:
                                stats["created"] += 1
                        if ev_id:
                            def _insert(lk=local_key, sp=spec, cid=cal_id, eid=ev_id,
                                        ph=h, upd=upd_ts):
                                db.add(GcalSyncLink(
                                    local_key=lk,
                                    kind=sp["kind"],
                                    calendar_id=cid,
                                    gcal_event_id=eid,
                                    last_start_date=sp["start_date"],
                                    last_end_date=sp["end_date"],
                                    last_payload_hash=ph,
                                    last_gcal_updated=upd,
                                    meal_entry_id=sp["meal_entry_id"],
                                    trip_id=sp["trip_id"],
                                    series_id=sp["series_id"],
                                    occurrence_date=sp["occurrence_date"],
                                ))
                                db.commit()
                            await run_in_threadpool(_insert)
                        continue

                    # Calendar ID changed (e.g. user split shopping trips into separate calendar)
                    if link.calendar_id != cal_id:
                        await client.delete_event(link.calendar_id, link.gcal_event_id)
                        deleted_in_run.add((link.calendar_id, link.gcal_event_id))
                        created = await client.create_event(cal_id, spec["body"])
                        ev_id = str(created.get("id") or "")
                        if ev_id:
                            def _move_cal(link_id=link.id, sp=spec, cid=cal_id, eid=ev_id,
                                          ph=h, upd=str(created.get("updated") or "")):
                                row = db.query(GcalSyncLink).filter(GcalSyncLink.id == link_id).first()
                                if row:
                                    row.calendar_id = cid
                                    row.gcal_event_id = eid
                                    row.last_start_date = sp["start_date"]
                                    row.last_end_date = sp["end_date"]
                                    row.last_payload_hash = ph
                                    row.last_gcal_updated = upd
                                    db.commit()
                            await run_in_threadpool(_move_cal)
                            stats["updated"] += 1
                        continue

                    if link.last_payload_hash == h:
                        continue

                    patched = await client.patch_event(cal_id, link.gcal_event_id, spec["body"])
                    if patched is None:
                        # Event was deleted out-of-band; recreate it.
                        patched = await client.create_event(cal_id, spec["body"])
                    ev_id = str(patched.get("id") or link.gcal_event_id)
                    def _upd(link_id=link.id, sp=spec, eid=ev_id, ph=h,
                             upd=str(patched.get("updated") or "")):
                        row = db.query(GcalSyncLink).filter(GcalSyncLink.id == link_id).first()
                        if row:
                            row.gcal_event_id = eid
                            row.last_start_date = sp["start_date"]
                            row.last_end_date = sp["end_date"]
                            row.occurrence_date = sp["occurrence_date"]
                            row.last_payload_hash = ph
                            row.last_gcal_updated = upd
                            db.commit()
                    await run_in_threadpool(_upd)
                    stats["updated"] += 1

                # Clean up links deleted locally (preserve aged historical events older than win_start)
                for local_key, link in existing_links.items():
                    if local_key in desired or local_key in dismissed_keys:
                        continue
                    if link.custom_all_day != -1 and link.last_start_date >= win_start:
                        await client.delete_event(link.calendar_id, link.gcal_event_id)
                        deleted_in_run.add((link.calendar_id, link.gcal_event_id))
                        stats["deleted"] += 1
                    def _del_link(link_id=link.id):
                        row = db.query(GcalSyncLink).filter(GcalSyncLink.id == link_id).first()
                        if row:
                            db.delete(row)
                            db.commit()
                    await run_in_threadpool(_del_link)

                # Reconcile orphaned or duplicate PantryPal-managed remote events
                # (e.g. left behind by an interrupted push or another instance).
                if remote_by_cal:
                    active_links = await run_in_threadpool(lambda: db.query(GcalSyncLink).all())
                    valid_ids_by_cal: dict[str, set[str]] = {}
                    valid_keys_by_cal: dict[str, set[str]] = {}
                    for lnk in active_links:
                        if lnk.custom_all_day == -1:
                            continue
                        if lnk.calendar_id and lnk.gcal_event_id:
                            valid_ids_by_cal.setdefault(lnk.calendar_id, set()).add(lnk.gcal_event_id)
                        if lnk.calendar_id and lnk.local_key:
                            valid_keys_by_cal.setdefault(lnk.calendar_id, set()).add(lnk.local_key)

                    today_iso = ref_today.isoformat()
                    for cid, ev_map in remote_by_cal.items():
                        valid_ids = valid_ids_by_cal.get(cid, set())
                        valid_keys = valid_keys_by_cal.get(cid, set())
                        for ev_id, ev in ev_map.items():
                            if ev_id in valid_ids or (cid, ev_id) in deleted_in_run:
                                continue
                            if str(ev.get("status") or "").lower() == "cancelled":
                                continue
                            priv = ((ev.get("extendedProperties") or {}).get("private") or {})
                            pk = str(priv.get("pantrypal_key") or "").strip()
                            dates = _extract_event_dates(ev)
                            ev_start = dates[0] if dates else ""
                            # Remove any unlinked managed event from today onward,
                            # or any past duplicate sharing an active key.
                            if (ev_start and ev_start >= today_iso) or (pk and pk in valid_keys):
                                await client.delete_event(cid, ev_id)
                                stats["deleted"] += 1

            now_iso = datetime.now(timezone.utc).isoformat(timespec="seconds")
            parts = []
            if stats["pulled_moved"] or stats["pulled_deleted"]:
                parts.append(f"pulled {stats['pulled_moved']} moved / {stats['pulled_deleted']} deleted")
            if stats["created"] or stats["updated"] or stats["deleted"]:
                parts.append(f"pushed {stats['created']} new / {stats['updated']} updated / {stats['deleted']} removed")
            summary = ", ".join(parts) if parts else "Up to date"
            _last_sync_info = {"at": now_iso, "ok": True, "summary": summary, "error": ""}
            return {"ok": True, "synced_at": now_iso, "summary": summary, **stats}
        except Exception as e:  # noqa: BLE001
            now_iso = datetime.now(timezone.utc).isoformat(timespec="seconds")
            _last_sync_info = {"at": now_iso, "ok": False, "summary": "", "error": str(e)}
            raise


def schedule_push(delay: float = 1.5) -> None:
    """Debounced background push to Google Calendar after a local meal/trip edit.

    Only cancels the sleep debounce timer — NEVER an in-flight ``sync_all()``
    call — so rapid consecutive edits cannot abort a push between
    ``create_event()`` and committing ``GcalSyncLink`` (which previously created
    duplicate events on Google Calendar). If an edit arrives while a push is
    already running, a clean follow-up push runs as soon as it completes.
    """
    global _push_debounce_task, _push_runner_task, _push_dirty
    if not is_configured():
        return
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        return

    _push_dirty = True
    if _push_debounce_task and not _push_debounce_task.done():
        _push_debounce_task.cancel()

    async def _run_pushes():
        global _push_dirty
        while _push_dirty:
            _push_dirty = False
            try:
                from ..database import SessionLocal
                db = SessionLocal()
                try:
                    await sync_all(db, pull=False, push=True)
                finally:
                    db.close()
            except Exception as e:  # noqa: BLE001
                logger.warning("Google Calendar background push failed: %s", e)

    async def _wait_then_run():
        global _push_runner_task
        try:
            await asyncio.sleep(delay)
        except asyncio.CancelledError:
            return
        if _push_runner_task is None or _push_runner_task.done():
            _push_runner_task = loop.create_task(_run_pushes())

    _push_debounce_task = loop.create_task(_wait_then_run())
