"""
plan_routes.py - the server side of every action. The browser sends small facts (numbers, ids) and gets back
decisions. Nothing here receives or returns a video or an audio file.

  POST /api/detect/start    hold 2 credits for a project (or restart its 30 min) and get the detection settings
  POST /api/detect/scores   the browser's raw match scores -> headshot timestamps (the rules stay here)
  POST /api/beats           the browser's 3 song curves -> a beat_id (beat times never leave the server)
  POST /api/plan            the edit plan for ONE montage; charges 2 credits (or uses the held 2)
  POST /api/export/{t}/done|failed   closes an export; a real failure is refunded once
  GET  /api/effects, /api/songs      names only (effect code is sent inside a plan, only when used)
"""
import json
import logging
import math
import random
import re
from datetime import datetime, timedelta, timezone
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import func, text
from sqlalchemy.orm import Session

import assets
import beat_features
import config
import planner
from database import BeatSet, DetectionHold, EffectPreset, ExportToken, SongSuggestion, User, get_db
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
        # what the browser must MEASURE. The thresholds that decide what counts as a headshot are not here.
        "settings": {
            "ref": [config.DETECT_REF_W, config.DETECT_REF_H],
            "roi": list(config.DETECT_ROI),
            "strip": list(config.DETECT_STRIP),
            "interval": config.DETECT_INTERVAL,
            "window_seconds": config.DETECT_WINDOW_SECONDS,
            "max_windows": config.DETECT_MAX_WINDOWS,
            "skip_contrast": config.DETECT_SKIP_CONTRAST,
        },
    }


class Window(BaseModel):
    t: float
    c: float                 # contrast of the template
    s: list[float]           # match scores (0-100) against each frame of the window


class DetectScores(BaseModel):
    project_id: str
    video_id: str
    windows: list[Window]


def headshots_from_windows(windows):
    """The secret rules. Mirrors the original detector: contrast / first-average / static checks, then merge."""
    first_n = max(1, int(1 / config.DETECT_INTERVAL) + 1)
    hits = []
    for w in windows:
        if len(w.s) < 3 or not all(_finite(x) for x in w.s) or not _finite(w.t) or not _finite(w.c):
            continue
        avg1_scores = w.s[:first_n]
        avg1 = sum(avg1_scores) / len(avg1_scores)
        avg2 = sum(w.s) / len(w.s)
        if w.c >= config.DETECT_CONTRAST_MIN and avg1 >= config.DETECT_AVG1_MIN and avg2 <= config.DETECT_AVG2_STATIC:
            hits.append(round(w.t, 1))
    merged = []
    for ts in sorted(hits):
        if not merged or ts - merged[-1] > config.DETECT_MERGE_GAP:
            merged.append(ts)
    return sorted({max(0.0, round(t - config.DETECT_SHIFT_BACK, 1)) for t in merged})


@router.post("/api/detect/scores")
def detect_scores(body: DetectScores, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    _check_id(body.project_id, "project")
    if len(body.windows) > config.DETECT_MAX_WINDOWS:
        raise HTTPException(400, "That video is too long to analyse in one go.")
    now = utcnow()
    hold = (db.query(DetectionHold)
            .filter(DetectionHold.user_id == user.id, DetectionHold.project_id == body.project_id,
                    DetectionHold.status == "held", DetectionHold.expires_at > now)
            .order_by(DetectionHold.created_at.desc()).first())
    if hold is None:
        raise HTTPException(409, "Your detection session ran out. Press Auto Detect again.")
    if body.video_id not in json.loads(hold.videos or "{}"):
        raise HTTPException(400, "That video isn't part of this detection session.")
    hold.runs += 1
    if hold.runs > config.DETECT_MAX_RUNS:
        db.commit()
        raise HTTPException(429, "That is a lot of detection runs for one project. Please export it now.")
    hold.expires_at = now + timedelta(minutes=config.DETECT_HOLD_MINUTES)
    db.commit()
    stamps = headshots_from_windows(body.windows)
    return {"timestamps": stamps, "count": len(stamps), "expires_at": hold.expires_at.isoformat(),
            "server_now": now.isoformat()}


# ============================================================ beats
class BeatsIn(BaseModel):
    sr: int
    hop: int
    n: int
    rms: str
    bass: str
    onset: str


@router.post("/api/beats")
def beats(body: BeatsIn, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    try:
        times, song_seconds = beat_features.beats_from_payload(body.model_dump())
    except beat_features.FeatureError as exc:
        raise HTTPException(422, str(exc))
    if not times:
        raise HTTPException(422, "No clear beats were found in that song. Try a different one.")
    db.query(BeatSet).filter(BeatSet.user_id == user.id,
                             BeatSet.created_at < utcnow() - timedelta(hours=config.BEAT_SET_HOURS)
                             ).delete(synchronize_session=False)
    row = BeatSet(user_id=user.id, times=json.dumps(times), song_seconds=song_seconds)
    db.add(row)
    db.commit()
    return {"beat_id": row.id, "count": len(times), "song_seconds": song_seconds}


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
    effect_class_ids: list[str] = []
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


def _pick_effect(db, class_ids):
    if not class_ids:
        return None
    rows = (db.query(EffectPreset)
            .filter(EffectPreset.active.is_(True), EffectPreset.class_name.in_([str(c)[:60] for c in class_ids[:30]]),
                    EffectPreset.shader_src != "").all())
    random.shuffle(rows)
    for row in rows:
        try:
            g, h = json.loads(row.global_params or "{}"), json.loads(row.headshot_params or "{}")
        except ValueError:
            log.warning("effect %s skipped: params are not valid JSON", row.id)
            continue
        if isinstance(g, dict) and isinstance(h, dict) and len(row.shader_src) < 20000:
            return {"name": row.name, "src": row.shader_src, "global": g, "headshot": h}
    return None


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

    effect = _pick_effect(db, body.effect_class_ids) if body.page != "extraction" else None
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
def list_effect_classes(user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    rows = (db.query(EffectPreset.class_name, func.count(EffectPreset.id), func.min(EffectPreset.style))
            .filter(EffectPreset.active.is_(True), EffectPreset.shader_src != "")
            .group_by(EffectPreset.class_name).order_by(EffectPreset.class_name).all())
    return {"classes": [{"id": n, "name": n, "description": s or "", "count": c} for n, c, s in rows]}


@router.get("/api/songs")
def list_songs(user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    rows = (db.query(SongSuggestion).filter(SongSuggestion.active.is_(True))
            .order_by(SongSuggestion.sort_order, SongSuggestion.id).limit(100).all())
    return {"songs": [{"title": s.title, "artist": s.artist, "note": s.note} for s in rows]}
