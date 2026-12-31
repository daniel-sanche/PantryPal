"""Tests for Google Calendar 2-way sync (Service Account JWT + Meals & Shopping Trips)."""
from __future__ import annotations

import asyncio
import datetime
import json
import os
import sys
from pathlib import Path
from unittest.mock import AsyncMock, patch

import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa

SERVICE = Path(__file__).resolve().parents[1] / "service"
sys.path.insert(0, str(SERVICE))

from app.config import settings  # noqa: E402
from app.services import gcal_sync, meal_plan, shopping_trips  # noqa: E402


def _make_fake_sa_json(email: str = "pantrypal@demo-proj.iam.gserviceaccount.com") -> str:
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    pem = key.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    ).decode("utf-8")
    return json.dumps({
        "type": "service_account",
        "client_email": email,
        "private_key": pem,
        "token_uri": "https://oauth2.googleapis.com/token",
    })


class _FakeGcalClient:
    """In-memory Google Calendar store for testing 2-way sync without network."""

    def __init__(self):
        self.events: dict[str, dict[str, dict]] = {}  # cal_id -> {event_id -> event}
        self._seq = 0
        self.calls: list[tuple[str, str, str]] = []   # (op, cal_id, event_id)

    def _next_updated(self) -> str:
        self._seq += 1
        return f"2026-12-01T12:00:{self._seq:02d}.000Z"

    async def list_managed_events(self, calendar_id: str, start_iso: str, end_iso: str) -> list[dict]:
        return [dict(e) for e in self.events.get(calendar_id, {}).values()]

    async def create_event(self, calendar_id: str, body: dict) -> dict:
        self._seq += 1
        eid = f"ev-{self._seq}"
        ev = {**body, "id": eid, "status": "confirmed", "updated": self._next_updated()}
        self.events.setdefault(calendar_id, {})[eid] = ev
        self.calls.append(("create", calendar_id, eid))
        return dict(ev)

    async def patch_event(self, calendar_id: str, event_id: str, body: dict) -> dict | None:
        cal = self.events.setdefault(calendar_id, {})
        if event_id not in cal:
            return None
        ev = {**cal[event_id], **body, "id": event_id, "status": "confirmed", "updated": self._next_updated()}
        cal[event_id] = ev
        self.calls.append(("patch", calendar_id, event_id))
        return dict(ev)

    async def delete_event(self, calendar_id: str, event_id: str) -> None:
        self.events.get(calendar_id, {}).pop(event_id, None)
        self.calls.append(("delete", calendar_id, event_id))


def test_service_account_json_validation_and_rs256_jwt():
    sa_raw = _make_fake_sa_json()
    parsed = gcal_sync.parse_service_account_json(sa_raw)
    assert parsed["client_email"] == "pantrypal@demo-proj.iam.gserviceaccount.com"
    jwt_str = gcal_sync.build_jwt_assertion(parsed, now=1700000000)
    parts = jwt_str.split(".")
    assert len(parts) == 3
    assert all(parts)

    with pytest.raises(gcal_sync.GcalError):
        gcal_sync.parse_service_account_json("not json")
    with pytest.raises(gcal_sync.GcalError):
        gcal_sync.parse_service_account_json(json.dumps({"client_email": "x@y.com"}))


def test_event_formatting_and_exclusive_dates():
    meal = {"id": 7, "date": "2026-12-06", "entry_type": "dinner", "title": "Chili", "span_days": 3}
    spec = gcal_sync.format_meal_event(meal)
    assert spec["local_key"] == "meal:7"
    assert spec["start_date"] == "2026-12-06"
    assert spec["end_date"] == "2026-12-08"
    assert spec["body"]["start"] == {"date": "2026-12-06"}
    assert spec["body"]["end"] == {"date": "2026-12-09"}  # exclusive end!
    assert "Chili" in spec["body"]["summary"]
    assert gcal_sync.gcal_inclusive_end("2026-12-06", "2026-12-09") == "2026-12-08"

    trip = {
        "id": 2,
        "series_id": 2,
        "occurrence_date": "2026-12-06",
        "date": "2026-12-06",
        "store_name": "Fred Meyer",
        "notes": "Bring bags",
        "items": [
            {"display": "Milk", "checked": False},
            {"display": "Eggs", "checked": True},
        ],
    }
    tspec = gcal_sync.format_trip_event(trip)
    assert tspec["local_key"] == "trip:2:2026-12-06"
    assert tspec["body"]["summary"] == "🛒 Fred Meyer"
    assert "- Milk" in tspec["body"]["description"]
    assert "Eggs" not in tspec["body"]["description"]
    assert "Bring bags" in tspec["body"]["description"]


def test_full_two_way_sync_meals_and_recurring_trips(monkeypatch, tmp_path):
    from datetime import date, timedelta
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker
    from app.database import Base
    from app.models.db_models import GcalSyncLink, MealPlanEntry

    engine = create_engine(f"sqlite:///{tmp_path / 'gcal.db'}", connect_args={"check_same_thread": False})
    Base.metadata.create_all(bind=engine)
    SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)

    monkeypatch.setattr(settings, "gcal_enabled", True, raising=False)
    monkeypatch.setattr(settings, "gcal_two_way", True, raising=False)
    monkeypatch.setattr(settings, "gcal_meals_calendar_id", "meals@group.calendar.google.com", raising=False)
    monkeypatch.setattr(settings, "gcal_shopping_calendar_id", "shop@group.calendar.google.com", raising=False)
    monkeypatch.setattr(settings, "gcal_sync_days_ahead", 14, raising=False)

    fake_client = _FakeGcalClient()
    today = datetime.date(2026, 12, 1)

    with SessionLocal() as db:
        m1 = meal_plan.add_entry(db, "2026-12-03", "dinner", title="Tacos", span_days=2)
        t1 = shopping_trips.create_trip(
            db, trip_date="2026-12-06", list_id="1", store_name="Fred Meyer",
            repeat_interval=1, repeat_unit="weeks",
        )

        # Stub Grocy shopping list lookup inside get_trips_for_range so no network is touched.
        async def fake_trips_range(db_sess, start, end):
            rows = shopping_trips.list_trips(db_sess, start, end)
            for r in rows:
                r["items"] = [{"display": "Milk", "checked": False}]
            return {"trips": rows}

        with patch.object(shopping_trips, "get_trips_for_range", fake_trips_range):
            # 1. Initial sync pushes 1 meal to meals cal and 2 weekly Sunday trips (Dec 6 & Dec 13) to shop cal
            res1 = asyncio.run(gcal_sync.sync_all(db, client=fake_client, today=today))
            assert res1["ok"] is True
            assert res1["created"] == 3
            assert len(fake_client.events["meals@group.calendar.google.com"]) == 1
            assert len(fake_client.events["shop@group.calendar.google.com"]) == 2

            # 2. Second sync with no changes performs zero writes
            fake_client.calls.clear()
            res2 = asyncio.run(gcal_sync.sync_all(db, client=fake_client, today=today))
            assert res2["created"] == 0 and res2["updated"] == 0 and res2["deleted"] == 0
            assert fake_client.calls == []

            # 3. User drags Tacos in Google Calendar from Dec 3-4 -> Dec 4-6 (3 days!)
            #    and drags Sunday Dec 6 Fred Meyer trip -> Saturday Dec 5!
            meal_ev = next(iter(fake_client.events["meals@group.calendar.google.com"].values()))
            meal_ev["start"] = {"date": "2026-12-04"}
            meal_ev["end"] = {"date": "2026-12-07"}  # inclusive Dec 6 -> 3 days
            meal_ev["updated"] = "2026-12-02T09:00:00.000Z"

            dec6_trip_ev = next(
                ev for ev in fake_client.events["shop@group.calendar.google.com"].values()
                if ev["start"]["date"] == "2026-12-06"
            )
            dec6_trip_ev["start"] = {"date": "2026-12-05"}
            dec6_trip_ev["end"] = {"date": "2026-12-06"}
            dec6_trip_ev["updated"] = "2026-12-02T09:05:00.000Z"

            res3 = asyncio.run(gcal_sync.sync_all(db, client=fake_client, today=today))
            assert res3["pulled_moved"] == 2

            # Verify Pantry Pal DB updated!
            refreshed_meal = db.query(MealPlanEntry).filter(MealPlanEntry.id == m1["id"]).first()
            assert refreshed_meal.date == "2026-12-04"
            assert refreshed_meal.span_days == 3

            trips_now = shopping_trips.list_trips(db, "2026-12-01", "2026-12-15")
            assert sorted(t["date"] for t in trips_now) == ["2026-12-05", "2026-12-13"]

            # 4. User deletes Dec 13 trip in Google Calendar -> skipped in Pantry Pal!
            dec13_ev = next(
                ev for ev in fake_client.events["shop@group.calendar.google.com"].values()
                if ev["start"]["date"] == "2026-12-13"
            )
            dec13_ev["status"] = "cancelled"
            dec13_ev["updated"] = "2026-12-02T10:00:00.000Z"

            res4 = asyncio.run(gcal_sync.sync_all(db, client=fake_client, today=today))
            assert res4["pulled_deleted"] == 1
            trips_after_skip = shopping_trips.list_trips(db, "2026-12-01", "2026-12-15")
            assert [t["date"] for t in trips_after_skip] == ["2026-12-05"]

            # 5. Local delete of Tacos removes the event from Google Calendar
            meal_plan.delete_entry(db, m1["id"])
            res5 = asyncio.run(gcal_sync.sync_all(db, client=fake_client, today=today))
            assert res5["deleted"] == 1
            assert fake_client.events["meals@group.calendar.google.com"] == {}
            assert db.query(GcalSyncLink).filter(GcalSyncLink.kind == "meal").count() == 0


def test_gcal_settings_endpoints_and_ui_docs(monkeypatch, tmp_path):
    cwd = os.getcwd()
    os.chdir(SERVICE)
    monkeypatch.setattr(settings, "data_dir", str(tmp_path), raising=False)
    monkeypatch.setattr(settings, "auth_required", False, raising=False)
    monkeypatch.setattr(settings, "gcal_enabled", False, raising=False)
    monkeypatch.setattr(settings, "gcal_service_account_json", "", raising=False)
    monkeypatch.setattr(settings, "gcal_meals_calendar_id", "", raising=False)
    monkeypatch.setattr(settings, "gcal_shopping_calendar_id", "", raising=False)

    from fastapi.testclient import TestClient
    from app.main import app

    sa_raw = _make_fake_sa_json("syncbot@home-kitchen.iam.gserviceaccount.com")
    try:
        client = TestClient(app)
        with patch.object(type(settings), "is_configured", lambda self: True):
            # Reject malformed JSON
            bad = client.post("/setup/gcal", json={"enabled": True, "service_account_json": "{broken"})
            assert bad.status_code == 400

            # Save valid credentials + calendar IDs
            ok = client.post("/setup/gcal", json={
                "enabled": True,
                "two_way": True,
                "service_account_json": sa_raw,
                "meals_calendar_id": "meals123@group.calendar.google.com",
                "shopping_calendar_id": "",
                "sync_days_ahead": 45,
            })
            assert ok.status_code == 200
            assert ok.json()["configured"] is True
            assert ok.json()["client_email"] == "syncbot@home-kitchen.iam.gserviceaccount.com"

            # Re-saving with empty service_account_json preserves stored secret key
            ok2 = client.post("/setup/gcal", json={
                "enabled": True,
                "two_way": True,
                "service_account_json": "",
                "meals_calendar_id": "meals123@group.calendar.google.com",
                "shopping_calendar_id": "shop456@group.calendar.google.com",
            })
            assert ok2.status_code == 200
            assert ok2.json()["client_email"] == "syncbot@home-kitchen.iam.gserviceaccount.com"

            # Settings page renders setup instructions + email, and NEVER leaks private_key
            setup_html = client.get("/setup").text
            assert "How to set up Google Calendar sync" in setup_html
            assert "syncbot@home-kitchen.iam.gserviceaccount.com" in setup_html
            assert "BEGIN PRIVATE KEY" not in setup_html

            # Meal Plan page renders the Sync button when configured
            mp_html = client.get("/ui/mealplan").text
            assert 'id="mp-gcal-sync-btn"' in mp_html

            # Clear secret key & save 3-section event_config
            clr = client.post("/setup/gcal", json={
                "enabled": False,
                "service_account_json": "__CLEAR__",
                "meals_calendar_id": "meals123@group.calendar.google.com",
                "event_config": {
                    "shopping": {"enabled": True, "all_day": False, "time": "10:30", "duration_min": 90},
                    "meal_banners": {"enabled": True},
                    "cook_events": {
                        "enabled": True,
                        "meals": {
                            "dinner": {"enabled": True, "time": "18:00", "duration_min": 60},
                            "breakfast": {"enabled": False, "time": "08:00", "duration_min": 30},
                        },
                    },
                },
            })
            assert clr.status_code == 200
            assert clr.json()["client_email"] == ""
            assert clr.json()["configured"] is False
            ec = clr.json()["event_config"]
            assert ec["shopping"] == {"enabled": True, "all_day": False, "time": "10:30", "duration_min": 90}
            assert ec["meal_banners"] == {"enabled": True}
            assert ec["cook_events"]["enabled"] is True
            assert ec["cook_events"]["meals"]["dinner"] == {"enabled": True, "time": "18:00", "duration_min": 60}
            assert ec["cook_events"]["meals"]["breakfast"]["enabled"] is False
            for el_id in ("gcalShopEnabled", "gcalBannersEnabled", "gcalCookEnabled"):
                assert f'id="{el_id}"' in setup_html
    finally:
        os.chdir(cwd)


def test_default_event_times_and_preserving_user_dragged_time(monkeypatch, tmp_path):
    from datetime import date, timedelta
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker
    from app.database import Base

    engine = create_engine(f"sqlite:///{tmp_path / 'gcal_times.db'}", connect_args={"check_same_thread": False})
    Base.metadata.create_all(bind=engine)
    SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)

    monkeypatch.setattr(settings, "gcal_enabled", True, raising=False)
    monkeypatch.setattr(settings, "gcal_two_way", True, raising=False)
    monkeypatch.setattr(settings, "gcal_meals_calendar_id", "meals@group.calendar.google.com", raising=False)
    monkeypatch.setattr(settings, "gcal_shopping_calendar_id", "shop@group.calendar.google.com", raising=False)
    monkeypatch.setattr(settings, "gcal_sync_days_ahead", 14, raising=False)
    monkeypatch.setattr(settings, "gcal_event_times", {
        "shopping": {"enabled": True, "all_day": False, "time": "10:00", "duration_min": 60},
        "meal_banners": {"enabled": True},
        "cook_events": {
            "enabled": True,
            "meals": {
                "dinner": {"enabled": True, "time": "18:00", "duration_min": 60},
                "breakfast": {"enabled": False, "time": "08:00", "duration_min": 30},
            },
        },
    }, raising=False)

    class _TzFakeGcalClient(_FakeGcalClient):
        async def get_calendar_timezone(self, calendar_id: str) -> str:
            return "America/Los_Angeles"

    fake_client = _TzFakeGcalClient()
    today = datetime.date(2026, 12, 1)

    with SessionLocal() as db:
        # Both 1-day Steak and 3-day Chili get an all-day banner covering all days + a Day-1 'Make:' block!
        # 'Eat Out' gets an all-day banner, but skips 'Make: Eat Out'.
        m_steak = meal_plan.add_entry(db, "2026-12-03", "dinner", title="Steak", span_days=1)
        m_chili = meal_plan.add_entry(db, "2026-12-05", "dinner", title="Chili", span_days=3)
        meal_plan.add_entry(db, "2026-12-07", "dinner", title="Eat Out - Thai", span_days=1)
        shopping_trips.create_trip(db, trip_date="2026-12-06", list_id="1", store_name="Fred Meyer")

        items_state = [{"display": "Milk", "checked": False}]

        async def fake_trips_range(db_sess, start, end):
            rows = shopping_trips.list_trips(db_sess, start, end)
            for r in rows:
                r["items"] = list(items_state)
            return {"trips": rows}

        with patch.object(shopping_trips, "get_trips_for_range", fake_trips_range):
            res1 = asyncio.run(gcal_sync.sync_all(db, client=fake_client, today=today))
            assert res1["created"] == 6  # 3 meal banners + 2 Make blocks (not Eat Out!) + 1 shopping trip

            meal_evs = list(fake_client.events["meals@group.calendar.google.com"].values())
            assert any(e["summary"] == "🍽️ Eat Out - Thai" for e in meal_evs)
            assert not any("Make: Eat Out" in e["summary"] for e in meal_evs)
            steak_banner = next(e for e in meal_evs if e["summary"] == "🍽️ Steak")
            steak_make = next(e for e in meal_evs if e["summary"] == "🍳 Make: Steak")
            chili_banner = next(e for e in meal_evs if e["summary"] == "🍽️ Chili")
            chili_make = next(e for e in meal_evs if e["summary"] == "🍳 Make: Chili")

            assert steak_banner["start"] == {"date": "2026-12-03"}
            assert steak_banner["end"] == {"date": "2026-12-04"}
            assert steak_make["start"]["dateTime"].startswith("2026-12-03T18:00:00")
            assert steak_make["end"]["dateTime"].startswith("2026-12-03T19:00:00")

            assert chili_banner["start"] == {"date": "2026-12-05"}
            assert chili_banner["end"] == {"date": "2026-12-08"}  # covers all 3 days!
            assert chili_make["start"]["dateTime"].startswith("2026-12-05T18:00:00")
            assert chili_make["end"]["dateTime"].startswith("2026-12-05T19:00:00")

            shop_ev = next(iter(fake_client.events["shop@group.calendar.google.com"].values()))
            assert shop_ev["start"]["dateTime"].startswith("2026-12-06T10:00:00")

            # User drags Fred Meyer shopping trip to 14:30-16:00 (90 min)
            # and drags 'Make: Chili' to Dec 4 15:00-16:30 (meal prep a day early!)
            # and deletes 'Make: Steak' (doesn't want a cook block for Steak)
            shop_ev["start"] = {"dateTime": "2026-12-06T14:30:00-08:00", "timeZone": "America/Los_Angeles"}
            shop_ev["end"] = {"dateTime": "2026-12-06T16:00:00-08:00", "timeZone": "America/Los_Angeles"}
            shop_ev["updated"] = "2026-12-02T11:00:00.000Z"

            chili_make["start"] = {"dateTime": "2026-12-04T15:00:00-08:00", "timeZone": "America/Los_Angeles"}
            chili_make["end"] = {"dateTime": "2026-12-04T16:30:00-08:00", "timeZone": "America/Los_Angeles"}
            chili_make["updated"] = "2026-12-02T11:05:00.000Z"

            steak_make["status"] = "cancelled"
            steak_make["updated"] = "2026-12-02T11:10:00.000Z"

            # Meanwhile, user also adds Eggs to the shopping list in Pantry Pal -> description updates!
            items_state.append({"display": "Eggs", "checked": False})

            res2 = asyncio.run(gcal_sync.sync_all(db, client=fake_client, today=today))
            assert res2["pulled_moved"] == 2
            assert res2["pulled_deleted"] == 1

            # Shopping list updated with Eggs AND 14:30-16:00 preserved
            updated_shop = next(iter(fake_client.events["shop@group.calendar.google.com"].values()))
            assert "- Eggs" in updated_shop["description"]
            assert updated_shop["start"]["dateTime"].startswith("2026-12-06T14:30:00")
            assert updated_shop["end"]["dateTime"].startswith("2026-12-06T16:00:00")

            # 'Make: Chili' stayed on Dec 4 15:00-16:30 while Chili banner stayed Dec 5-7!
            meal_evs2 = list(fake_client.events["meals@group.calendar.google.com"].values())
            cm2 = next(e for e in meal_evs2 if e["summary"] == "🍳 Make: Chili")
            assert cm2["start"]["dateTime"].startswith("2026-12-04T15:00:00")
            assert cm2["end"]["dateTime"].startswith("2026-12-04T16:30:00")

            # Deleting 'Make: Steak' did NOT delete the Steak meal or its all-day banner, and did not recreate Make: Steak
            active_meals = [e for e in meal_evs2 if e.get("status") != "cancelled"]
            assert any(e["summary"] == "🍽️ Steak" for e in active_meals)
            assert not any(e["summary"] == "🍳 Make: Steak" for e in active_meals)

            # Deleting Chili in Pantry Pal removes BOTH Chili banner and Make: Chili
            meal_plan.delete_entry(db, m_chili["id"])
            res3 = asyncio.run(gcal_sync.sync_all(db, client=fake_client, today=today))
            assert res3["deleted"] == 2
            remaining_summaries = sorted(e["summary"] for e in fake_client.events["meals@group.calendar.google.com"].values() if e.get("status") != "cancelled")
            assert remaining_summaries == ["🍽️ Eat Out - Thai", "🍽️ Steak"]

    # Verify PATCH null-clearing helper handles all-day <-> timed transitions cleanly.
    p_timed = gcal_sync._patch_body_with_null_clearing({
        "start": {"dateTime": "2026-12-06T14:30:00-08:00", "timeZone": "America/Los_Angeles"},
        "end": {"dateTime": "2026-12-06T15:30:00-08:00", "timeZone": "America/Los_Angeles"},
    })
    assert p_timed["start"]["date"] is None
    p_allday = gcal_sync._patch_body_with_null_clearing({
        "start": {"date": "2026-12-06"},
        "end": {"date": "2026-12-07"},
    })
    assert p_allday["start"]["dateTime"] is None


def test_sync_prunes_duplicate_and_orphaned_managed_events_and_adopts_unlinked(monkeypatch, tmp_path):
    """Full sync adopts an existing unlinked managed event instead of duplicating
    it, prunes duplicate/orphaned future managed events, and preserves historical
    past events."""
    from datetime import date, timedelta
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker
    from app.database import Base

    engine = create_engine(f"sqlite:///{tmp_path / 'gcal_dedup.db'}", connect_args={"check_same_thread": False})
    Base.metadata.create_all(bind=engine)
    SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)

    cal_id = "combined@group.calendar.google.com"
    monkeypatch.setattr(settings, "gcal_enabled", True, raising=False)
    monkeypatch.setattr(settings, "gcal_two_way", True, raising=False)
    monkeypatch.setattr(settings, "gcal_meals_calendar_id", cal_id, raising=False)
    monkeypatch.setattr(settings, "gcal_shopping_calendar_id", "", raising=False)
    monkeypatch.setattr(settings, "gcal_sync_days_ahead", 30, raising=False)
    monkeypatch.setattr(settings, "gcal_event_times", {
        "shopping": {"enabled": True, "all_day": True, "time": "10:00", "duration_min": 60},
        "meal_banners": {"enabled": True},
        "cook_events": {"enabled": False},
    }, raising=False)

    fake_client = _FakeGcalClient()
    today = datetime.date(2026, 12, 10)

    with SessionLocal() as db:
        m = meal_plan.add_entry(db, "2026-12-12", "dinner", title="Tacos", span_days=2)
        lk = f"meal:{m['id']}"

        # Pre-seed remote calendar with:
        #  1) Two duplicate events for meal:{id} (simulating an interrupted push)
        #  2) An orphaned future trip from an old series / dev instance
        #  3) A past historical trip from Dec 5 (must be preserved)
        fake_client.events[cal_id] = {
            "ev-keep": {
                "id": "ev-keep", "status": "confirmed", "summary": "🍽️ Tacos",
                "start": {"date": "2026-12-12"}, "end": {"date": "2026-12-14"},
                "updated": "2026-12-10T01:00:00.000Z",
                "extendedProperties": {"private": {"pantrypal_managed": "1", "pantrypal_key": lk, "pantrypal_kind": "meal"}},
            },
            "ev-dup": {
                "id": "ev-dup", "status": "confirmed", "summary": "🍽️ Tacos",
                "start": {"date": "2026-12-12"}, "end": {"date": "2026-12-14"},
                "updated": "2026-12-10T01:00:03.000Z",
                "extendedProperties": {"private": {"pantrypal_managed": "1", "pantrypal_key": lk, "pantrypal_kind": "meal"}},
            },
            "ev-orphan-future": {
                "id": "ev-orphan-future", "status": "confirmed", "summary": "🛒 Fred Meyer",
                "start": {"date": "2026-12-20"}, "end": {"date": "2026-12-21"},
                "updated": "2026-12-10T01:00:05.000Z",
                "extendedProperties": {"private": {"pantrypal_managed": "1", "pantrypal_key": "trip:99:2026-12-20", "pantrypal_kind": "trip"}},
            },
            "ev-past-history": {
                "id": "ev-past-history", "status": "confirmed", "summary": "🛒 Fred Meyer",
                "start": {"date": "2026-12-05"}, "end": {"date": "2026-12-06"},
                "updated": "2026-12-01T01:00:00.000Z",
                "extendedProperties": {"private": {"pantrypal_managed": "1", "pantrypal_key": "trip:4:2026-12-05", "pantrypal_kind": "trip"}},
            },
        }

        async def empty_trips(db_sess, start, end):
            return {"trips": []}

        with patch.object(shopping_trips, "get_trips_for_range", empty_trips):
            res = asyncio.run(gcal_sync.sync_all(db, client=fake_client, today=today))
            assert res["ok"] is True
            assert res["created"] == 0  # adopted ev-keep instead of creating a 3rd!
            assert res["deleted"] == 2  # pruned ev-dup and ev-orphan-future
            assert set(fake_client.events[cal_id].keys()) == {"ev-keep", "ev-past-history"}


def test_schedule_push_never_cancels_inflight_sync(monkeypatch):
    """A second schedule_push() arriving while sync_all() is already running
    must NOT cancel the in-flight sync; it should let it finish and then run one
    clean follow-up pass."""
    monkeypatch.delenv("PR_DEV", raising=False)
    monkeypatch.setattr(settings, "gcal_enabled", True, raising=False)
    monkeypatch.setattr(settings, "gcal_service_account_json", _make_fake_sa_json(), raising=False)
    monkeypatch.setattr(settings, "gcal_meals_calendar_id", "cal@group.calendar.google.com", raising=False)

    started = asyncio.Event()
    release = asyncio.Event()
    completed = []
    cancelled = []

    async def fake_sync_all(db, *, pull=True, push=True, **kwargs):
        idx = len(completed) + 1
        started.set()
        try:
            if idx == 1:
                await release.wait()
            completed.append(idx)
            return {"ok": True}
        except asyncio.CancelledError:
            cancelled.append(idx)
            raise

    async def run_test():
        gcal_sync._push_debounce_task = None
        gcal_sync._push_runner_task = None
        gcal_sync._push_dirty = False
        with patch.object(gcal_sync, "sync_all", fake_sync_all):
            gcal_sync.schedule_push(delay=0.01)
            await asyncio.wait_for(started.wait(), timeout=2.0)
            # Trigger a second push while #1 is in flight!
            gcal_sync.schedule_push(delay=0.01)
            await asyncio.sleep(0.03)
            release.set()
            if gcal_sync._push_runner_task:
                await asyncio.wait_for(gcal_sync._push_runner_task, timeout=2.0)

    asyncio.run(run_test())
    assert cancelled == []
    assert completed == [1, 2]


def test_pr_dev_disables_gcal_sync_by_default(monkeypatch):
    monkeypatch.setattr(settings, "gcal_enabled", True, raising=False)
    monkeypatch.setattr(settings, "gcal_service_account_json", _make_fake_sa_json(), raising=False)
    monkeypatch.setattr(settings, "gcal_meals_calendar_id", "cal@group.calendar.google.com", raising=False)

    monkeypatch.setenv("PR_DEV", "1")
    monkeypatch.delenv("PR_DEV_GCAL", raising=False)
    assert gcal_sync.is_configured() is False

    monkeypatch.setenv("PR_DEV_GCAL", "1")
    assert gcal_sync.is_configured() is True


def test_trip_sync_includes_real_shopping_list_items_and_projected(monkeypatch, tmp_path):
    """Regression: get_trips_for_range must populate items/projected so Google
    Calendar shopping trip events list actual items instead of 'No items on list yet.'"""
    from datetime import date, timedelta
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker
    from app.database import Base
    from app.services import grocy as grocy_mod, shopping_automations, shopping_source

    engine = create_engine(f"sqlite:///{tmp_path / 'gcal_shop.db'}", connect_args={"check_same_thread": False})
    Base.metadata.create_all(bind=engine)
    SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)

    monkeypatch.setattr(settings, "gcal_enabled", True, raising=False)
    monkeypatch.setattr(settings, "gcal_two_way", False, raising=False)
    monkeypatch.setattr(settings, "gcal_meals_calendar_id", "cal@group.calendar.google.com", raising=False)
    monkeypatch.setattr(settings, "gcal_shopping_calendar_id", "", raising=False)
    monkeypatch.setattr(settings, "gcal_sync_days_ahead", 30, raising=False)
    monkeypatch.setattr(settings, "gcal_event_times", None, raising=False)

    fake_lists = [{"id": 1, "name": "Costco"}]
    fake_items = [
        {"id": 11, "shopping_list_id": 1, "note": "Chicken Strips", "amount": 2, "done": 0},
        {"id": 12, "shopping_list_id": 1, "note": "Milk", "amount": 1, "done": 0},
        {"id": 13, "shopping_list_id": 1, "note": "Already Bought", "amount": 1, "done": 1},
    ]

    db = SessionLocal()
    try:
        today_d = date.today()
        trip1_iso = (today_d + timedelta(days=2)).isoformat()
        trip2_iso = (today_d + timedelta(days=9)).isoformat()
        shopping_trips.create_trip(db, trip_date=trip1_iso, list_id="1", store_name="Costco")
        shopping_trips.create_trip(db, trip_date=trip2_iso, list_id="1", store_name="Costco")
        shopping_automations.create_rule(
            db,
            item_name="Paper Towels",
            list_id="1",
            quantity=1,
            interval_value=1,
            interval_unit="weeks",
            next_run_date=trip2_iso,
            enabled=True,
        )

        fake_gcal = _FakeGcalClient()
        with patch.object(shopping_source, "active_backend", lambda: shopping_source.BACKEND_GROCY), \
             patch.object(grocy_mod.GrocyClient, "ensure_shopping_list", AsyncMock(return_value=1)), \
             patch.object(grocy_mod.GrocyClient, "get_shopping_lists", AsyncMock(return_value=fake_lists)), \
             patch.object(grocy_mod.GrocyClient, "get_all_shopping_items", AsyncMock(return_value=fake_items)):
            res = asyncio.run(gcal_sync.sync_all(db, pull=False, push=True, client=fake_gcal, today=today_d))

        assert res["ok"] is True
        assert res["created"] == 2
        descs = {
            (ev["start"].get("date") or ev["start"].get("dateTime"))[:10]: ev["description"]
            for ev in fake_gcal.events["cal@group.calendar.google.com"].values()
        }
        assert "Costco shopping list:" in descs[trip1_iso]
        assert "- 2 x Chicken Strips" in descs[trip1_iso]
        assert "- Milk" in descs[trip1_iso]
        assert "Already Bought" not in descs[trip1_iso]
        assert "No items on list yet." not in descs[trip1_iso]

        # Subsequent trip shows projected recurring items instead of "No items on list yet."
        assert "Scheduled / recurring items:" in descs[trip2_iso]
        assert "- Paper Towels" in descs[trip2_iso]
        assert "No items on list yet." not in descs[trip2_iso]
    finally:
        db.close()


def test_meal_events_include_ingredients_and_source_url(monkeypatch, tmp_path):
    """Both all-day meal banners and timed 'Make:' events include the recipe's
    source URL (when available) and formatted ingredient list (with sections)."""
    from datetime import date, timedelta
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker
    from app.database import Base
    from app.services import recipe_store

    engine = create_engine(f"sqlite:///{tmp_path / 'gcal_meal.db'}", connect_args={"check_same_thread": False})
    Base.metadata.create_all(bind=engine)
    SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)

    monkeypatch.setattr(settings, "gcal_enabled", True, raising=False)
    monkeypatch.setattr(settings, "gcal_two_way", False, raising=False)
    monkeypatch.setattr(settings, "gcal_meals_calendar_id", "cal@group.calendar.google.com", raising=False)
    monkeypatch.setattr(settings, "gcal_shopping_calendar_id", "", raising=False)
    monkeypatch.setattr(settings, "gcal_sync_days_ahead", 30, raising=False)
    monkeypatch.setattr(
        settings,
        "gcal_event_times",
        {
            "shopping": {"enabled": False},
            "meal_banners": {"enabled": True},
            "cook_events": {
                "enabled": True,
                "meals": {"dinner": {"enabled": True, "time": "18:00", "duration_min": 60}},
            },
        },
        raising=False,
    )

    db = SessionLocal()
    try:
        saved = recipe_store.create_from_parsed(
            db,
            {
                "name": "Chicken Mole Enchiladas",
                "orgURL": "https://www.foodnetwork.com/recipes/chicken-mole-enchiladas",
                "ingredients": [
                    {"section": "For the sauce", "items": ["1 box mole paste", "2 cups chicken broth [consumes]"]},
                    {"section": "For the enchiladas", "items": ["2 cups shredded chicken", "Sesame seeds [optional]"]},
                ],
                "steps": ["Simmer sauce and bake."],
            },
        )
        today_d = date.today()
        meal_iso = (today_d + timedelta(days=1)).isoformat()
        meal_plan.add_entry(
            db,
            meal_iso,
            "dinner",
            recipe_id=saved["slug"],
            title="Chicken Mole Enchiladas",
            span_days=2,
        )

        fake_gcal = _FakeGcalClient()
        res = asyncio.run(gcal_sync.sync_all(db, pull=False, push=True, client=fake_gcal, today=today_d))
        assert res["ok"] is True
        assert res["created"] == 2

        by_kind = {
            ev["extendedProperties"]["private"]["pantrypal_kind"]: ev["description"]
            for ev in fake_gcal.events["cal@group.calendar.google.com"].values()
        }
        for kind in ("meal", "meal_make"):
            desc = by_kind[kind]
            assert "Recipe: https://www.foodnetwork.com/recipes/chicken-mole-enchiladas" in desc
            assert "Ingredients:" in desc
            assert "For the sauce:" in desc
            assert "- 1 box mole paste" in desc
            assert "- 2 cups chicken broth" in desc
            assert "[consumes]" not in desc
            assert "For the enchiladas:" in desc
            assert "- 2 cups shredded chicken" in desc
            assert "- Sesame seeds (optional)" in desc
    finally:
        db.close()



