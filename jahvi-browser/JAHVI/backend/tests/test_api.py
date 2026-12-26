"""Integration tests against a real PostgreSQL (set DATABASE_URL to a THROWAWAY database: it is wiped)."""
import json, os, struct, sys, uuid
from datetime import datetime, timedelta, timezone

import cv2
import numpy as np
import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(__file__)))
from fastapi.testclient import TestClient
from sqlalchemy import text

import config
import database
from database import Base, SessionLocal, engine


def _refuse_unless_test_database():
    """These tests WIPE the database they point at. Never let them near a real one."""
    from sqlalchemy.engine import make_url
    url = make_url(os.environ["DATABASE_URL"])
    if "test" not in (url.database or "").lower() or url.host not in ("localhost", "127.0.0.1", None):
        pytest.exit(f"Refusing to run: DATABASE_URL points at '{url.database}' on '{url.host}'. "
                    "These tests delete every table. Use a throwaway local database whose name contains 'test'.", returncode=2)


@pytest.fixture(scope="module")
def client():
    _refuse_unless_test_database()
    with engine.begin() as c:
        c.execute(text("DROP SCHEMA public CASCADE; CREATE SCHEMA public;"))
    import main
    import seed_effects, seed_packs, seed_songs
    with TestClient(main.app) as c:
        seed_effects.seed(); seed_packs.seed(); seed_songs.seed()
        yield c


def new_client():
    import main
    return TestClient(main.app)


def signup(c, email, device=None):
    return c.post("/auth/signup", json={"full_name": "Test User", "email": email, "password": "Passw0rd1",
                                         "device_id": device or ""})


def login_new_user(client, email=None):
    """A fresh client (fresh device) with its own logged-in user."""
    c = new_client()
    email = email or f"{uuid.uuid4().hex[:8]}@example.com"
    r = signup(c, email)
    assert r.status_code == 201, r.text
    return c, r.json()


# ---------------------------------------------------------------- devices + signup
def test_signup_gives_free_credits_and_no_ip_table(client):
    c, data = login_new_user(client)
    assert data["user"]["credits"] == config.FREE_SIGNUP_CREDITS == 4
    assert config.DEVICE_COOKIE in c.cookies
    assert data["device_id"] and len(data["device_id"]) == 36          # a plain uuid
    me = c.get("/api/me").json()
    assert me["credits"] == 4 and me["has_purchased"] is False and me["hold"] is None
    with engine.connect() as conn:
        assert conn.execute(text("select to_regclass('signup_security')")).scalar() is None


def test_device_limit_three_then_blocked(client):
    c = new_client()
    ids = []
    for i in range(3):
        r = signup(c, f"dev{i}_{uuid.uuid4().hex[:6]}@example.com", device=ids[-1] if ids else "")
        assert r.status_code == 201, r.text
        ids.append(r.json()["device_id"])
    assert len(set(ids)) == 1                                           # same device every time
    r = signup(c, f"dev4_{uuid.uuid4().hex[:6]}@example.com", device=ids[0])
    assert r.status_code == 403 and "device" in r.json()["detail"]


def test_clearing_cookie_but_keeping_local_id_is_still_blocked(client):
    c = new_client()
    local = c.get("/auth/device-id").json()["device_id"]
    for i in range(3):
        assert signup(c, f"a{i}_{uuid.uuid4().hex[:6]}@example.com", device=local).status_code == 201
    c2 = new_client()                                                   # cookie wiped, localStorage kept
    assert signup(c2, f"b_{uuid.uuid4().hex[:6]}@example.com", device=local).status_code == 403


def test_clearing_local_id_but_keeping_cookie_is_still_blocked(client):
    c = new_client()
    c.get("/auth/device-id")
    for i in range(3):
        assert signup(c, f"c{i}_{uuid.uuid4().hex[:6]}@example.com").status_code == 201
    assert signup(c, f"d_{uuid.uuid4().hex[:6]}@example.com", device="").status_code == 403


def test_made_up_ids_are_ignored(client):
    c = new_client()
    fake = "totally-made-up-local-id-123456"
    for i in range(5):                                                  # a fake id never accumulates a count
        c2 = new_client()
        assert signup(c2, f"e{i}_{uuid.uuid4().hex[:6]}@example.com", device=fake).status_code == 201


def test_merge_of_two_records_keeps_higher_count(client):
    ca, cb = new_client(), new_client()
    la = ca.get("/auth/device-id").json()["device_id"]
    lb = cb.get("/auth/device-id").json()["device_id"]
    for i in range(2):
        assert signup(cb, f"m{i}_{uuid.uuid4().hex[:6]}@example.com", device=lb).status_code == 201
    mixed = new_client()
    mixed.cookies.set(config.DEVICE_COOKIE, ca.cookies[config.DEVICE_COOKIE])
    assert signup(mixed, f"m3_{uuid.uuid4().hex[:6]}@example.com", device=lb).status_code == 201   # count 2 -> 3
    assert signup(mixed, f"m4_{uuid.uuid4().hex[:6]}@example.com", device=lb).status_code == 403


def test_duplicate_email(client):
    c, _ = login_new_user(client, "dupe@example.com")
    assert signup(new_client(), "dupe@example.com").status_code == 409


# ---------------------------------------------------------------- packs + payments
def test_packs_seed_and_list(client):
    c, _ = login_new_user(client)
    data = c.get("/api/credit-packs").json()
    packs = {p["name"]: p for p in data["packs"]}
    assert set(packs) == {"Starter", "Creator", "Global"}
    assert packs["Starter"]["price_ngn_minor"] == 50000 and packs["Starter"]["credits"] == 20 and packs["Starter"]["exports"] == 10
    assert packs["Creator"]["price_ngn_minor"] == 150000 and packs["Creator"]["credits"] == 80
    assert packs["Global"]["price_usd_minor"] == 500 and packs["Global"]["audience"] == "intl" and packs["Global"]["price_ngn_minor"] == 740000
    import seed_packs
    seed_packs.seed()                                                    # re-run: no duplicates
    assert len(c.get("/api/credit-packs").json()["packs"]) == 3


def test_settle_is_idempotent_and_sets_has_purchased(client):
    import paystack_routes
    from credit_packs import Payment
    c, data = login_new_user(client)
    uid = int(data["user"]["id"])
    ref = "jh_" + uuid.uuid4().hex
    with SessionLocal() as db:
        db.add(Payment(reference=ref, user_id=uid, pack_id=1, credits=20, amount_minor=50000, currency="NGN", status="pending"))
        db.commit()
    ok = {"status": "success", "amount": 50000, "currency": "NGN", "channel": "card"}
    assert paystack_routes.settle(ref, ok) == "success"
    assert paystack_routes.settle(ref, ok) == "success"                  # webhook retry
    me = c.get("/api/me").json()
    assert me["credits"] == 4 + 20 and me["has_purchased"] is True
    bad = "jh_" + uuid.uuid4().hex                                       # wrong amount -> mismatch, no credits
    with SessionLocal() as db:
        db.add(Payment(reference=bad, user_id=uid, pack_id=1, credits=20, amount_minor=50000, currency="NGN", status="pending"))
        db.commit()
    assert paystack_routes.settle(bad, {"status": "success", "amount": 100, "currency": "NGN"}) == "mismatch"
    assert c.get("/api/me").json()["credits"] == 24


def test_webhook_signature(client):
    import hmac, hashlib
    body = json.dumps({"event": "ping"}).encode()
    assert client.post("/api/payments/webhook", content=body, headers={"x-paystack-signature": "bad"}).status_code == 401
    sig = hmac.new(os.environ["PAYSTACK_SECRET_KEY"].encode(), body, hashlib.sha512).hexdigest()
    assert client.post("/api/payments/webhook", content=body, headers={"x-paystack-signature": sig}).status_code == 200


# ---------------------------------------------------------------- effects + songs (names only)
def test_effect_and_song_lists_have_no_code(client):
    c, _ = login_new_user(client)
    effects = c.get("/api/effects").json()["effects"]
    assert {e["category"] for e in effects} == {"Rage", "Cinematic", "Funk", "Frost", "Retro"}
    assert {e["slug"] for e in effects if e["hot"]} >= {"funk--neon-pop", "cinematic--teal-noir"}
    assert len(effects) == 50 and sum(e["hot"] for e in effects) == 8
    assert "precision" not in json.dumps(effects)
    songs = c.get("/api/songs").json()["songs"]
    assert len(songs) == 4 and set(songs[0]) == {"title", "artist", "note"}
    assert c.get("/api/songs", cookies={}).status_code == 200
    assert new_client().get("/api/songs").status_code == 401


# ---------------------------------------------------------------- engine delivery
def test_engine_needs_login_and_name(client):
    c, _ = login_new_user(client)
    assert new_client().get("/api/engine/export").status_code == 401
    assert c.get("/api/engine/nope").status_code == 404
    path = config.ENGINE_DIR / "analyze.js"
    existed = path.exists()
    if not existed:
        path.write_text("/*test*/")
    r = c.get("/api/engine/analyze")
    assert r.status_code == 200 and "no-store" in r.headers["cache-control"]
    if not existed:
        path.unlink()


# ---------------------------------------------------------------- plans
VIDEOS = [
    {"id": "vid_one", "duration": 120.0, "fps": 30, "stamps": [10, 30, 55, 80]},
    {"id": "vid_two", "duration": 90.0, "fps": 30, "stamps": [15, 40]},
]


def _effect_id(name):
    with SessionLocal() as db:
        return db.execute(text("select id from effect_presets where name=:n"), {"n": name}).scalar()


def plan_body(**kw):
    body = {"page": "dashboard", "ratio": "9:16", "videos": VIDEOS, "gap_mode": "exact", "gap_value": 3.0,
            "effect_id": _effect_id("Blood Red"), "autotitle": True, "title_seconds": 3}
    body.update(kw)
    return body


def credits(c):
    return c.get("/api/me").json()["credits"]


def test_dashboard_plan_charges_2_and_has_watermark_effect_title(client):
    c, _ = login_new_user(client)
    r = c.post("/api/plan", json=plan_body())
    assert r.status_code == 200, r.text
    p = r.json()
    assert credits(c) == 2 and p["balance"] == 2
    assert p["size"] == [1080, 1920] and p["fps"] == 30
    assert p["watermark"] and p["watermark"]["png"]
    assert p["effect"]["src"].startswith("precision") and p["effect"]["name"] == "Blood Red"
    assert p["title"]["png"] and p["title"]["seconds"] <= 3.0
    assert {c_["v"] for c_ in p["clips"]} == {0, 1}
    t = 0
    for clip in p["clips"]:
        assert abs(clip["out"] - t) < 1e-3; t += clip["dur"]
    assert abs(t - p["length"]) < 1e-2
    # no brain leaks
    visible = {k: v for k, v in p.items() if k not in ("title", "watermark")}       # image data is random text, skip it
    visible["effect"] = {k: v for k, v in (p["effect"] or {}).items()}
    for secret in ("avg1", "start_margin", "detect_", "percentile", "min_beat_gap", "clean_margin"):
        assert secret.lower() not in json.dumps(visible).lower()


def test_not_enough_credits_no_charge_no_token(client):
    c, _ = login_new_user(client)
    assert c.post("/api/plan", json=plan_body()).status_code == 200
    assert c.post("/api/plan", json=plan_body()).status_code == 200      # 4 -> 0
    assert credits(c) == 0
    r = c.post("/api/plan", json=plan_body())
    assert r.status_code == 402
    assert credits(c) == 0


def test_bad_plans_dont_charge(client):
    c, _ = login_new_user(client)
    bad = [plan_body(ratio="4:3"), plan_body(videos=[{"id": "a_b_c", "duration": 10, "stamps": []}]),
           plan_body(videos=[{"id": "vid_one", "duration": 10, "stamps": [50]}]),
           plan_body(gap_mode="weird"), plan_body(page="beatsync", beat_id="nope")]
    for b in bad:
        assert c.post("/api/plan", json=b).status_code in (400, 404, 422), b
    assert credits(c) == 4


def test_paying_user_gets_no_watermark(client):
    import paystack_routes
    from credit_packs import Payment
    c, data = login_new_user(client)
    ref = "jh_" + uuid.uuid4().hex
    with SessionLocal() as db:
        db.add(Payment(reference=ref, user_id=int(data["user"]["id"]), pack_id=1, credits=20, amount_minor=50000, currency="NGN"))
        db.commit()
    paystack_routes.settle(ref, {"status": "success", "amount": 50000, "currency": "NGN"})
    p = c.post("/api/plan", json=plan_body()).json()
    assert p["watermark"] is None


def test_extraction_has_no_effect_or_title(client):
    c, _ = login_new_user(client)
    p = c.post("/api/plan", json=plan_body(page="extraction", max_gap=3.0, patch=True)).json()
    assert p["effect"] is None and p["title"] is None and p["music"] is None


def test_refund_once_and_daily_cap(client):
    c, _ = login_new_user(client)
    tok = c.post("/api/plan", json=plan_body()).json()["token"]
    assert credits(c) == 2
    r = c.post(f"/api/export/{tok}/failed", json={"reason": "encoder error"}).json()
    assert r["refunded"] == 2 and credits(c) == 4
    assert c.post(f"/api/export/{tok}/failed", json={}).json()["refunded"] == 0     # only once
    assert credits(c) == 4
    tok2 = c.post("/api/plan", json=plan_body()).json()["token"]
    assert c.post(f"/api/export/{tok2}/done").status_code == 200
    assert c.post(f"/api/export/{tok2}/failed", json={}).json()["refunded"] == 0     # done = no refund after


def test_refund_limit(client):
    c, data = login_new_user(client)
    with SessionLocal() as db:
        db.execute(text("update users set credits=100 where id=:u"), {"u": int(data["user"]["id"])}); db.commit()
    got = []
    for _ in range(config.REFUNDS_PER_DAY + 1):
        tok = c.post("/api/plan", json=plan_body()).json()["token"]
        r = c.post(f"/api/export/{tok}/failed", json={})
        got.append(r.status_code)
    assert got[:config.REFUNDS_PER_DAY] == [200] * config.REFUNDS_PER_DAY and got[-1] == 429


# ---------------------------------------------------------------- detection hold
def start(c, pid="proj_abc123", videos=None):
    return c.post("/api/detect/start", json={"project_id": pid, "videos": videos or [{"id": "vid_one", "duration": 120.0}]})


TEMPLATE = sorted((config.DETECTOR_DIR / "templates").iterdir())[0].read_bytes()
BLANK = cv2.imencode(".jpg", np.full((90, 130, 3), 128, np.uint8))[1].tobytes()


def send(c, pid, times=(), vid="vid_one", first=0, final=True):
    crops = [(t, TEMPLATE) for t in times] + [(90.0, BLANK)]
    raw = b"".join(struct.pack("<fI", t, len(d)) + d for t, d in crops)
    return c.post(f"/api/detect/crops?project_id={pid}&video_id={vid}&first={first}&final={str(final).lower()}", content=raw)


def test_detect_hold_then_export_costs_2_total(client):
    c, _ = login_new_user(client)
    r = start(c).json()
    assert r["hold"]["credits"] == 2 and r["balance"] == 2
    assert "threshold" not in json.dumps(r["settings"])
    a = send(c, "proj_abc123", (10.0, 10.5), final=False)
    assert a.status_code == 200 and "timestamps" not in a.json()
    s = send(c, "proj_abc123", (11.4, 30.0), first=3).json()
    assert s["timestamps"] == [9.5, 29.5]                      # one event across two batches, start minus 0.5
    assert send(c, "proj_abc123", (1.0,), first=7).status_code == 409
    assert start(c).json()["balance"] == 2
    p = c.post("/api/plan", json=plan_body(project_id="proj_abc123")).json()
    assert p["balance"] == 2
    assert c.get("/api/me").json()["hold"] is None
    assert c.post("/api/plan", json=plan_body(project_id="proj_abc123")).json()["balance"] == 0


def test_hold_expires_and_is_kept(client):
    c, data = login_new_user(client)
    start(c, pid="proj_expire")
    with SessionLocal() as db:
        db.execute(text("update detection_holds set expires_at = now() - interval '1 minute' where project_id='proj_expire'"))
        db.commit()
    r = send(c, "proj_expire", (10.0,))
    assert r.status_code == 409
    assert credits(c) == 2
    p = c.post("/api/plan", json=plan_body(project_id="proj_expire")).json()          # expired: normal charge
    assert p["balance"] == 0
    with SessionLocal() as db:
        assert db.execute(text("select status from detection_holds where project_id='proj_expire'")).scalar() == "held"
    assert start(c, pid="proj_expire").status_code == 402                              # 0 credits, can't hold again


def test_detect_needs_credits_and_valid_input(client):
    c, data = login_new_user(client)
    with SessionLocal() as db:
        db.execute(text("update users set credits=1 where id=:u"), {"u": int(data["user"]["id"])}); db.commit()
    assert start(c).status_code == 402
    with SessionLocal() as db:
        db.execute(text("update users set credits=10 where id=:u"), {"u": int(data["user"]["id"])}); db.commit()
    assert start(c, pid="bad id!").status_code == 400
    assert start(c, videos=[{"id": f"v_{i:03d}", "duration": 10} for i in range(11)]).status_code == 400
    assert credits(c) == 10
    start(c, pid="proj_ok_1")
    r = send(c, "proj_ok_1", vid="not_declared")
    assert r.status_code == 400


# ---------------------------------------------------------------- beats
def synthetic_song(seconds=60):
    samples = seconds * 22050
    n = samples // 441 + 1
    i = np.arange(n)
    pulse = (i % 100 == 0).astype("<f4")                        # a hit every 2 s
    logits = np.where(i % 100 == 0, 5.0, -5.0).astype("<f4")
    return np.concatenate([logits, pulse, pulse, pulse]).tobytes(), samples


def test_beats_and_beatsync_plan(client):
    c, _ = login_new_user(client)
    raw, samples = synthetic_song()
    r = c.post(f"/api/beats?samples={samples}", content=raw)
    assert r.status_code == 200, r.text
    info = r.json()
    assert set(info) == {"beat_id", "count", "song_seconds"} and info["count"] == 20      # 60 s / 3
    p = c.post("/api/plan", json=plan_body(page="beatsync", beat_id=info["beat_id"], music_volume=1.0, video_volume=0.5)).json()
    assert p["beats_used"] >= 2
    other, _ = login_new_user(client)
    assert other.post("/api/plan", json=plan_body(page="beatsync", beat_id=info["beat_id"])).status_code == 404
    assert c.post(f"/api/beats?samples={samples}", content=raw[:-4]).status_code == 422
    assert c.post("/api/beats?samples=5", content=raw).status_code == 422


# ---------------------------------------------------------------- concurrency
def test_concurrent_signups_one_device_never_exceed_limit(client):
    from concurrent.futures import ThreadPoolExecutor
    seed = new_client()
    local = seed.get("/auth/device-id").json()["device_id"]
    cookie = seed.cookies[config.DEVICE_COOKIE]

    def go(i):
        c = new_client()
        c.cookies.set(config.DEVICE_COOKIE, cookie)
        return signup(c, f"race{i}_{uuid.uuid4().hex[:6]}@example.com", device=local).status_code

    with ThreadPoolExecutor(8) as pool:
        codes = list(pool.map(go, range(8)))
    assert codes.count(201) == config.MAX_SIGNUPS_PER_DEVICE and codes.count(403) == 8 - config.MAX_SIGNUPS_PER_DEVICE


def test_concurrent_detect_start_charges_once(client):
    from concurrent.futures import ThreadPoolExecutor
    c, data = login_new_user(client)
    cookies = dict(c.cookies)

    def go(_):
        k = new_client()
        for name, val in cookies.items():
            k.cookies.set(name, val)
        return start(k, pid="proj_race1").status_code

    with ThreadPoolExecutor(6) as pool:
        codes = list(pool.map(go, range(6)))
    assert codes.count(200) == 6
    assert credits(c) == 2                                               # only ONE hold of 2 credits
    with SessionLocal() as db:
        assert db.execute(text("select count(*) from detection_holds where project_id='proj_race1'")).scalar() == 1


def test_concurrent_plans_with_one_hold_charge_once(client):
    from concurrent.futures import ThreadPoolExecutor
    c, data = login_new_user(client)
    start(c, pid="proj_race2")
    cookies = dict(c.cookies)

    def go(_):
        k = new_client()
        for name, val in cookies.items():
            k.cookies.set(name, val)
        return k.post("/api/plan", json=plan_body(project_id="proj_race2")).status_code

    with ThreadPoolExecutor(4) as pool:
        codes = list(pool.map(go, range(4)))
    assert codes.count(200) == 2 and codes.count(402) == 2               # 4 credits: hold(2) + one more export(2)
    assert credits(c) == 0


# ---------------------------------------------------------------- contract with the browser engine (real engine output)
def test_unknown_fps_is_passed_through(client):
    c, _ = login_new_user(client)
    vids = [{**v, "fps": 0} for v in VIDEOS]
    p = c.post("/api/plan", json=plan_body(videos=vids)).json()
    assert p["fps"] == 0                                                 # the export engine measures it
    p2 = c.post("/api/plan", json=plan_body(videos=[{**v, "fps": 60} for v in VIDEOS])).json()
    assert p2["fps"] == 60


def test_plan_with_the_title_that_contains_a_checked_word(client, monkeypatch):
    import assets
    from pathlib import Path
    bad = Path(config.TITLES_DIR) / "menaaura.png"
    if not bad.exists():
        pytest.skip("title not present")
    monkeypatch.setattr(assets.random, "choice", lambda files: bad)
    c, _ = login_new_user(client)
    assert c.post("/api/plan", json=plan_body()).status_code == 200


def test_payment_callback_address(monkeypatch):
    import paystack_routes
    monkeypatch.delenv("PAYSTACK_CALLBACK_URL", raising=False)
    monkeypatch.setenv("STAGE", "production")
    assert paystack_routes._callback_url().startswith("https://") and "localhost" not in paystack_routes._callback_url()
    monkeypatch.setenv("STAGE", "development")
    assert paystack_routes._callback_url() == config.FRONTEND_URL.rstrip("/") + "/topup.html"
    monkeypatch.setenv("PAYSTACK_CALLBACK_URL", "https://example.com/topup.html")
    assert paystack_routes._callback_url() == "https://example.com/topup.html"


def test_tests_refuse_a_real_database(monkeypatch):
    monkeypatch.setenv("DATABASE_URL", "postgresql://u:p@ep-x.neon.tech/neondb")
    with pytest.raises(BaseException) as e:
        _refuse_unless_test_database()
    assert "Refusing" in str(e.value) or e.type.__name__ == "Exit"
