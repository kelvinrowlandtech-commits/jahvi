"""
plan_routes.py - the server side of every action. The browser sends small facts (numbers, ids) and gets back
decisions. No video or audio file ever arrives here, only small crops and numbers.

  POST /api/detect/start    hold 2 credits for a project (or restart its 30 min) and get the detection settings
  POST /api/detect/crops    small top-centre crops -> headshot timestamps (model, templates, rules stay here)
  POST /api/beats           model scores + 3 audio curves -> a beat_id (beat times never leave the server)
  POST /api/plan            the edit plan for ONE montage; charges 2 credits (or uses the held 2)
  POST /api/export/{t}/done|failed   closes an export; a real failure is refunded once
  GET  /api/effects, /api/songs      names only (effect code is sent inside a plan, only when used)
"""
import asyncio
import json
import logging
import math
import re
import struct
import time
from datetime import datetime, timedelta, timezone
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from starlette.concurrency import run_in_threadpool
from pydantic import BaseModel, Field
from sqlalchemy import func, text
from sqlalchemy.orm import Session

import assets
import beat_picker
import config
import headshot
import planner
from slugs import effect_slug
from database import BeatSet, DetectionHold, EffectPreset, ExportToken, SessionLocal, SongSuggestion, User, get_db
from me import get_current_user

log = logging.getLogger("jahvi.plan")
router = APIRouter(tags=["plan"])
ID_RE = re.compile(r"^[A-Za-z0-9_-]{4,64}$")


def utcnow():
    return datetime.now(timezone.utc)


def _lock(db, key):
    if db.bind.dialect.name == "postgresql":
        db.execute(text("SELECT pg_advisory_xact_lock(hashtext(:k))"), {"k": key})


def _take(db, user_id, amount):
    """Atomic check-and-deduct inside the current transaction (the caller commits)."""
    return db.execute(text("UPDATE users SET credits = credits - :a WHERE id = :u AND credits >= :a"),
                      {"a": amount, "u": user_id}).rowcount == 1


def _check_id(value, what):
    if not isinstance(value, str) or not ID_RE.match(value):
        raise HTTPException(400, f"Invalid {what}.")
    return value


def _finite(x):
    return isinstance(x, (int, float)) and not isinstance(x, bool) and math.isfinite(x)


def _not_enough():
    return HTTPException(402, f"You need at least {config.EXPORT_COST} credits for this. Top up to continue.")


# ============================================================ detection
class DetectVideo(BaseModel):
    id: str
    duration: float


class DetectStart(BaseModel):
    project_id: str
    videos: list[DetectVideo] = Field(min_length=1)


@router.post("/api/detect/start")
def detect_start(body: DetectStart, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    _check_id(body.project_id, "project")
    if len(body.videos) > config.DETECT_MAX_VIDEOS:
        raise HTTPException(400, f"You can add up to {config.DETECT_MAX_VIDEOS} videos in one project.")
    seen = {}
    for v in body.videos:
        _check_id(v.id, "video")
        if not _finite(v.duration) or not (0 < v.duration <= 36000):
            raise HTTPException(400, "A video has an invalid length.")
        seen[v.id] = round(v.duration, 1)
    if sum(seen.values()) > config.DETECT_MAX_SECONDS:
        raise HTTPException(400, "That is more footage than one project can hold. Remove a video or two.")

    now = utcnow()
    _lock(db, f"hold:{user.id}:{body.project_id}")
    hold = (db.query(DetectionHold)
            .filter(DetectionHold.user_id == user.id, DetectionHold.project_id == body.project_id,
                    DetectionHold.status == "held").order_by(DetectionHold.created_at.desc()).first())
    if hold is not None and hold.expires_at > now:
        hold.runs += 1
        if hold.runs > config.DETECT_MAX_RUNS:
            db.commit()
            raise HTTPException(429, "That is a lot of detection runs for one project. Please export it now.")
    else:
        if hold is not None:                         # the 30 minutes ran out: the 2 credits were its price
            hold.status = "kept"
            db.flush()
        if not _take(db, user.id, config.EXPORT_COST):
            db.commit()
            raise _not_enough()
        hold = DetectionHold(user_id=user.id, project_id=body.project_id, cost=config.EXPORT_COST, runs=1,
                             expires_at=now)
        db.add(hold)
    hold.videos = json.dumps(seen)
    hold.expires_at = now + timedelta(minutes=config.DETECT_HOLD_MINUTES)
    db.commit()
    db.refresh(hold)
    balance = db.execute(text("SELECT credits FROM users WHERE id=:u"), {"u": user.id}).scalar()
    return {
        "hold": {"credits": hold.cost, "expires_at": hold.expires_at.isoformat(), "server_now": now.isoformat()},
        "balance": balance,
        # what the phone must crop. Model, templates and threshold are not here.
        "settings": {**config.HEAD_ROI, "fps": config.HEAD_FPS, "quality": config.HEAD_JPEG_QUALITY,
                     "batch": config.DETECT_MAX_BATCH},
    }


# hits of videos still being uploaded: {(hold id, video id): [next crop number, hit seconds]}
# Kept in memory, so run ONE server process (the default uvicorn command does).
_progress: dict = {}
# the queue: waiting batches hold no server thread and no database connection
_slots = asyncio.Semaphore(config.HEAD_CONCURRENT)


def _read_crops(raw):
    """Repeated: float32 seconds, uint32 length, image bytes."""
    crops, i = [], 0
    while i < len(raw):
        if len(crops) >= config.DETECT_MAX_BATCH or i + 8 > len(raw):
            raise ValueError("bad batch")
        t, size = struct.unpack_from("<fI", raw, i)
        i += 8
        if not math.isfinite(t) or t < 0 or size > 200_000 or i + size > len(raw):
            raise ValueError("bad batch")
        crops.append((float(t), raw[i:i + size]))
        i += size
    return crops


def _detect_batch(user_id, project_id, video_id, first, final, raw):
    now = utcnow()
    with SessionLocal() as db:
        hold = (db.query(DetectionHold)
                .filter(DetectionHold.user_id == user_id, DetectionHold.project_id == project_id,
                        DetectionHold.status == "held", DetectionHold.expires_at > now)
                .order_by(DetectionHold.created_at.desc()).first())
        if hold is None:
            raise HTTPException(409, "Your detection session ran out. Press Auto Detect again.")
        seconds = json.loads(hold.videos or "{}").get(video_id)
        if seconds is None:
            raise HTTPException(400, "That video isn't part of this detection session.")
        key = (hold.id, video_id)
        if first == 0:
            if hold.runs >= config.DETECT_MAX_RUNS:
                raise HTTPException(429, "That is a lot of detection runs for one project. Please export it now.")
            hold.runs += 1
            if len(_progress) > 2000:
                _progress.clear()
            _progress[key] = [0, []]
        state = _progress.get(key)
        if state is None or state[0] != first:
            raise HTTPException(409, "Detection was interrupted. Press Find headshots again.")
        expires = now + timedelta(minutes=config.DETECT_HOLD_MINUTES)
        hold.expires_at = expires
        db.commit()
    try:
        crops = _read_crops(raw)
        if first + len(crops) > seconds * config.HEAD_FPS * 1.6 + 30:
            raise ValueError("more frames than the video has")
        started = time.perf_counter()
        state[1] += headshot.hit_times(crops)
        ai_ms = (time.perf_counter() - started) * 1000
    except (ValueError, struct.error):
        raise HTTPException(400, "Those video frames could not be read.")
    state[0] += len(crops)
    log.info("Headshot batch | video %s | frames %d to %d | AI checking took %.2f s",
             video_id, first + 1, state[0], ai_ms / 1000)
    out = {"expires_at": expires.isoformat(), "server_now": now.isoformat()}
    if final:
        found = headshot.stamps(_progress.pop(key)[1])
        out.update(timestamps=found, count=len(found))
    return out


@router.post("/api/detect/crops")
async def detect_crops(request: Request, project_id: str, video_id: str, first: int = 0, final: bool = False,
                       user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    user_id = user.id
    db.close()                      # sign-in is checked; give the connection back before queueing
    _check_id(project_id, "project")
    _check_id(video_id, "video")
    raw = await request.body()
    if len(raw) > 6_000_000:
        raise HTTPException(413, "That upload is too large.")
    started = time.perf_counter()
    async with _slots:
        out = await run_in_threadpool(_detect_batch, user_id, project_id, video_id, first, final, raw)
    out["server_ms"] = (time.perf_counter() - started) * 1000
    return out


class DetectTiming(BaseModel):
    video_id: str
    total_ms: float
    decode_ms: float
    jpeg_ms: float
    wait_ms: float
    upload_ms: float
    server_ms: float


@router.post("/api/detect/timing")
def detect_timing(t: DetectTiming, user: User = Depends(get_current_user)):
    """The phone reports where the time of one detection went, so it shows in this terminal."""
    _check_id(t.video_id, "video")
    log.info("Headshot timing for video %s\n"
             "    Whole detection:                      %.2f s\n"
             "    Phone, reading the video:             %.2f s\n"
             "    Phone, cropping and making JPEGs:     %.2f s\n"
             "    Phone, idle waiting for the server:   %.2f s\n"
             "    Upload and network (all batches):     %.2f s\n"
             "    Server, queue and checking:           %.2f s\n"
             "    (the phone works while uploads run, so these lines add up to more than the whole)",
             t.video_id, t.total_ms / 1000, t.decode_ms / 1000, t.jpeg_ms / 1000, t.wait_ms / 1000,
             max(0.0, t.upload_ms - t.server_ms) / 1000, t.server_ms / 1000)
    return {"ok": True}


# ============================================================ beats
def _save_beats(user_id, raw, samples):
    try:
        times, song_seconds = beat_picker.beats_from_bytes(raw, samples)
    except beat_picker.FeatureError as exc:
        raise HTTPException(422, str(exc))
    if not times:
        raise HTTPException(422, "No clear beats were found in that song. Try a different one.")
    with SessionLocal() as db:
        db.query(BeatSet).filter(BeatSet.user_id == user_id,
                                 BeatSet.created_at < utcnow() - timedelta(hours=config.BEAT_SET_HOURS)
                                 ).delete(synchronize_session=False)
        row = BeatSet(user_id=user_id, times=json.dumps(times), song_seconds=song_seconds)
        db.add(row)
        db.commit()
        return {"beat_id": row.id, "count": len(times), "song_seconds": song_seconds}


@router.post("/api/beats")
async def beats(request: Request, samples: int, user: User = Depends(get_current_user)):
    raw = await request.body()
    if len(raw) > 1_000_000:
        raise HTTPException(413, "Please use a song shorter than 20 minutes.")
    return await run_in_threadpool(_save_beats, user.id, raw, samples)


# ============================================================ the plan
class VideoIn(BaseModel):
    id: str
    duration: float
    fps: float = 30.0
    stamps: list[float] = []


class PlanIn(BaseModel):
    page: Literal["dashboard", "extraction", "beatsync"]
    project_id: str | None = None
    ratio: str = "9:16"
    videos: list[VideoIn] = Field(min_length=1)
    gap_mode: str = "normal"
    gap_value: float = 3.0
    max_gap: float = 3.0
    patch: bool = False
    effect_id: int | None = None
    autotitle: bool = False
    title_seconds: float = config.TITLE_DEFAULT_SECONDS
    beat_id: str | None = None
    music_volume: float = 1.0
    video_volume: float = 0.5


def _clamp(x, lo, hi):
    return max(lo, min(hi, x))


def _volume(raw, default):
    value = float(raw) if _finite(raw) else default
    value = value / 100 if value > 5 else value
    return _clamp(value, 0.0, 2.0)


def _validate_videos(videos):
    if len(videos) > config.DETECT_MAX_VIDEOS:
        raise HTTPException(400, f"You can add up to {config.DETECT_MAX_VIDEOS} videos in one project.")
    ids, total, cleaned = set(), 0.0, []
    for v in videos:
        _check_id(v.id, "video")
        if v.id in ids:
            raise HTTPException(400, "Two videos have the same id.")
        ids.add(v.id)
        if not _finite(v.duration) or not (0 < v.duration <= 36000):
            raise HTTPException(400, "A video has an invalid length.")
        stamps = sorted({round(float(s), 3) for s in v.stamps if _finite(s)})
        if len(stamps) > config.PLAN_MAX_STAMPS:
            raise HTTPException(400, f"Please mark no more than {config.PLAN_MAX_STAMPS} headshots per video.")
        if stamps and (stamps[0] < 0 or stamps[-1] > v.duration + 0.5):
            raise HTTPException(400, "A headshot mark is outside its video.")
        total += v.duration
        cleaned.append({"id": v.id, "duration": float(v.duration), "stamps": stamps,
                        "fps": float(v.fps) if _finite(v.fps) else 30.0})
    if total > config.DETECT_MAX_SECONDS:
        raise HTTPException(400, "That is more footage than one project can hold. Remove a video or two.")
    if not any(v["stamps"] for v in cleaned):
        raise HTTPException(400, "Please mark at least one headshot.")
    return cleaned


def _load_effect(db, effect_id):
    if effect_id is None:
        return None
    row = db.query(EffectPreset).filter(EffectPreset.id == effect_id, EffectPreset.active.is_(True),
                                        EffectPreset.shader_src != "").first()
    try:
        g, h = json.loads(row.global_params or "{}"), json.loads(row.headshot_params or "{}")
    except (AttributeError, ValueError):
        g = h = None
    if not (isinstance(g, dict) and isinstance(h, dict) and len(row.shader_src) < 20000):
        raise HTTPException(422, "That effect isn't available. Please choose another.")
    return {"name": row.name, "src": row.shader_src, "global": g, "headshot": h}


def _output_fps(videos):
    """The page can't read a video's frame rate, so it sends 0 and the export engine measures it (24-60, else 30).
    A real value from the client is accepted and clamped."""
    fps = videos[0]["fps"]
    return int(_clamp(round(fps), config.FPS_MIN, config.FPS_MAX)) if fps and fps >= 1 else 0


@router.post("/api/plan")
def make_plan(body: PlanIn, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    ratio = body.ratio if body.ratio in config.RATIO_SIZES else None
    if ratio is None:
        raise HTTPException(400, "Choose an export ratio.")
    videos = _validate_videos(body.videos)
    planner_videos = [{"duration": v["duration"], "stamps": v["stamps"]} for v in videos]

    music = None
    try:
        if body.page == "beatsync":
            row = db.get(BeatSet, body.beat_id or "")
            if row is None or row.user_id != user.id:
                raise HTTPException(404, "Please add your song again so it can be analysed.")
            result = planner.plan_beatsync(planner_videos, json.loads(row.times))
            music = {"offset": round(result["music_offset"], 4), "volume": _volume(body.music_volume, 1.0),
                     "video_volume": _volume(body.video_volume, 0.5), "fade_out": config.MUSIC_FADE_OUT}
            length_hint = result["length"]
        elif body.page == "dashboard":
            gap = _clamp(float(body.gap_value) if _finite(body.gap_value) else 3.0, 0.5, 10.0)
            if body.gap_mode == "normal":
                result = planner.plan_whole(planner_videos)
            elif body.gap_mode == "maximum":
                result = planner.plan_exact_gap(planner_videos, gap)
            elif body.gap_mode == "exact":
                result = planner.plan_cuts(planner_videos, gap)
            else:
                raise HTTPException(400, "Unknown gap mode.")
        else:                                          # extraction
            gap = _clamp(float(body.max_gap) if _finite(body.max_gap) else 3.0, 0.5, 10.0)
            result = planner.plan_exact_gap(planner_videos, gap) if body.patch else planner.plan_cuts(planner_videos, gap)
    except planner.PlanError as exc:
        raise HTTPException(422, str(exc))

    clips, length = planner.finalize(result["clips"])
    if not clips or len(clips) > config.PLAN_MAX_CLIPS:
        raise HTTPException(422, "That edit would be too long. Mark fewer headshots or remove a video.")

    effect = _load_effect(db, body.effect_id) if body.page != "extraction" else None
    title = None
    if body.autotitle and body.page != "extraction":
        picked = assets.pick_title()
        if picked:
            seconds = _clamp(float(body.title_seconds) if _finite(body.title_seconds) else config.TITLE_DEFAULT_SECONDS,
                             0.5, config.TITLE_MAX_SECONDS)
            title = {**picked, "seconds": round(min(seconds, length), 3), "box_w": config.TITLE_BOX_WIDTH,
                     "box_h": config.TITLE_BOX_HEIGHT, "top": config.TITLE_TOP,
                     "fade_in": config.TITLE_FADE_IN, "fade_out": config.TITLE_FADE_OUT}

    # ----- charge (only now: the plan is valid) -----
    now = utcnow()
    hold_id = None
    if body.project_id:
        _check_id(body.project_id, "project")
        row = db.execute(text(
            "UPDATE detection_holds SET status='applied' WHERE user_id=:u AND project_id=:p AND status='held' "
            "AND expires_at > :now RETURNING id"), {"u": user.id, "p": body.project_id, "now": now}).first()
        hold_id = row[0] if row else None
    if hold_id is None and not _take(db, user.id, config.EXPORT_COST):
        db.rollback()
        raise _not_enough()
    watermark = not bool(user.has_purchased)
    token = ExportToken(user_id=user.id, page=body.page, cost=config.EXPORT_COST, watermark=watermark, hold_id=hold_id)
    db.add(token)
    db.commit()
    balance = db.execute(text("SELECT credits FROM users WHERE id=:u"), {"u": user.id}).scalar()

    w, h = config.RATIO_SIZES[ratio]
    plan = {
        "token": token.id,
        "balance": balance,
        "size": [w, h],
        "fps": _output_fps(videos),
        "videos": [v["id"] for v in videos],
        "clips": clips,
        "length": round(length, 4),
        "audio_fade": config.AUDIO_FADE,
        "effect": effect,
        "title": title,
        "watermark": None,
        "music": music,
        "warnings": result.get("warnings", []),
        "beats_used": result.get("beats_used"),
    }
    if watermark:
        plan["watermark"] = {**assets.watermark(), "width": config.WATERMARK_WIDTH, "margin": config.WATERMARK_MARGIN}
    return plan


# ============================================================ closing an export
class FailedIn(BaseModel):
    reason: str = ""


@router.post("/api/export/{token}/done")
def export_done(token: str, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    db.execute(text("UPDATE export_tokens SET status='done', closed_at=now() WHERE id=:t AND user_id=:u "
                    "AND status='issued'"), {"t": token, "u": user.id})
    db.commit()
    return {"ok": True}


@router.post("/api/export/{token}/failed")
def export_failed(token: str, body: FailedIn, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    """The browser reports that the export really failed. Refunded once, within a daily limit."""
    since = utcnow() - timedelta(hours=24)
    refunded_today = (db.query(func.count(ExportToken.id))
                      .filter(ExportToken.user_id == user.id, ExportToken.status == "refunded",
                              ExportToken.closed_at > since).scalar() or 0)
    if refunded_today >= config.REFUNDS_PER_DAY:
        raise HTTPException(429, "You've reached today's automatic refund limit. Please contact support.")
    row = db.execute(text(
        "UPDATE export_tokens SET status='refunded', closed_at=now() WHERE id=:t AND user_id=:u AND status='issued' "
        "AND created_at > :since RETURNING cost"),
        {"t": token, "u": user.id, "since": utcnow() - timedelta(hours=config.PLAN_TOKEN_HOURS)}).first()
    if row is None:
        db.rollback()
        return {"refunded": 0}
    db.execute(text("UPDATE users SET credits = credits + :c WHERE id=:u"), {"c": row[0], "u": user.id})
    db.commit()
    log.info("export %s refunded for user %s (%s)", token, user.id, (body.reason or "")[:80])
    balance = db.execute(text("SELECT credits FROM users WHERE id=:u"), {"u": user.id}).scalar()
    return {"refunded": row[0], "balance": balance}


# ============================================================ names only
@router.get("/api/effects")
def list_effects(user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    rows = (db.query(EffectPreset).filter(EffectPreset.active.is_(True), EffectPreset.shader_src != "")
            .order_by(EffectPreset.hot.desc(), EffectPreset.class_name, EffectPreset.name).all())
    return {"effects": [{"id": e.id, "name": e.name, "category": e.class_name, "hot": e.hot,
                         "slug": effect_slug(e.class_name, e.name)} for e in rows]}


@router.get("/api/songs")
def list_songs(user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    rows = (db.query(SongSuggestion).filter(SongSuggestion.active.is_(True))
            .order_by(SongSuggestion.sort_order, SongSuggestion.id).limit(100).all())
    return {"songs": [{"title": s.title, "artist": s.artist, "note": s.note} for s in rows]}
