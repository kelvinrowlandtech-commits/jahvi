import os
import uuid
from datetime import datetime, timezone

from sqlalchemy import (
    Boolean, Column, DateTime, ForeignKey, Index, Integer, String, Text, UniqueConstraint,
    create_engine, text,
)
from sqlalchemy.orm import declarative_base, sessionmaker

from environment import load_environment

load_environment()
DATABASE_URL = os.getenv("DATABASE_URL")
if not DATABASE_URL:
    raise RuntimeError("DATABASE_URL is not set")
if not DATABASE_URL.startswith("postgresql"):
    raise RuntimeError("DATABASE_URL must point to a PostgreSQL database")

engine = create_engine(DATABASE_URL, pool_pre_ping=True)
SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)
Base = declarative_base()

DEFAULT_CREDITS = 4          # = config.FREE_SIGNUP_CREDITS (2 watermarked exports)


def _now():
    return datetime.now(timezone.utc)


class User(Base):
    __tablename__ = "users"

    id = Column(Integer, primary_key=True, autoincrement=True)
    user_id = Column(String, nullable=False)
    full_name = Column(String(120), nullable=False)
    email = Column(String(255), unique=True, nullable=False, index=True)
    password_hash = Column(Text, nullable=False)
    credits = Column(Integer, nullable=False, default=DEFAULT_CREDITS, server_default=str(DEFAULT_CREDITS))
    # set (in the same step that adds the credits) when a user's first payment succeeds -> no watermark
    has_purchased = Column(Boolean, nullable=False, default=False, server_default="false")


class AppFlag(Base):
    __tablename__ = "app_flags"

    key = Column(String(40), primary_key=True)
    value = Column(String(20), nullable=False, default="false")


class Device(Base):
    """
    One browser/device. Two server-issued ids point at it: `id` lives in an HttpOnly cookie,
    `local_id` in the page's localStorage. A signup is blocked once either one has `signups` >= the limit.
    """
    __tablename__ = "devices"

    id = Column(String(48), primary_key=True)
    local_id = Column(String(64), unique=True, nullable=False)
    signups = Column(Integer, nullable=False, default=0, server_default="0")
    created_at = Column(DateTime(timezone=True), nullable=False, default=_now)
    last_seen = Column(DateTime(timezone=True), nullable=False, default=_now)


class EffectPreset(Base):
    """
    One effect. The list shown to users only has names. The shader code is sent ONLY inside an export plan.
      shader_src       GLSL fragment shader (WebGL 1) - see seed_effects.py for the contract
      global_params    JSON, applied to every frame
      headshot_params  JSON, applied on top of the global ones around each headshot
    (global_filter / headshot_filter are the old FFmpeg columns, kept so old databases keep working.)
    """
    __tablename__ = "effect_presets"

    id = Column(Integer, primary_key=True, autoincrement=True)
    class_name = Column(String(60), nullable=False, index=True)
    name = Column(String(80), nullable=False)
    style = Column(String(200), nullable=True)
    global_filter = Column(Text, nullable=False, default="")
    headshot_filter = Column(Text, nullable=False, default="")
    shader_src = Column(Text, nullable=False, default="", server_default="")
    global_params = Column(Text, nullable=False, default="{}", server_default="{}")
    headshot_params = Column(Text, nullable=False, default="{}", server_default="{}")
    active = Column(Boolean, nullable=False, default=True)
    hot = Column(Boolean, nullable=False, default=False, server_default="false")


class SongSuggestion(Base):
    """Text only: song names shown in the Beat Sync Lab (the user finds and downloads them himself)."""
    __tablename__ = "song_suggestions"

    id = Column(Integer, primary_key=True, autoincrement=True)
    title = Column(String(120), nullable=False)
    artist = Column(String(120), nullable=False, default="")
    note = Column(String(200), nullable=True)
    sort_order = Column(Integer, nullable=False, default=0)
    active = Column(Boolean, nullable=False, default=True)


class DetectionHold(Base):
    """A Find headshots session: which videos belong to a project. It costs nothing (cost is 0)."""
    __tablename__ = "detection_holds"

    id = Column(String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    user_id = Column(Integer, nullable=False, index=True)
    project_id = Column(String(64), nullable=False)
    status = Column(String(10), nullable=False, default="held")    # held = open session
    cost = Column(Integer, nullable=False, default=0)
    runs = Column(Integer, nullable=False, default=0)
    videos = Column(Text, nullable=False, default="{}")            # JSON {video_id: seconds}
    created_at = Column(DateTime(timezone=True), nullable=False, default=_now)
    expires_at = Column(DateTime(timezone=True), nullable=False)

    __table_args__ = (Index("ix_holds_user_project", "user_id", "project_id"),)


class BeatSet(Base):
    """A song the browser has analysed. Only the id goes back to the browser, never the beat times."""
    __tablename__ = "beat_sets"

    id = Column(String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    user_id = Column(Integer, nullable=False, index=True)
    times = Column(Text, nullable=False)                           # JSON list of seconds
    song_seconds = Column(Integer, nullable=False, default=0)
    created_at = Column(DateTime(timezone=True), nullable=False, default=_now)


class ExportToken(Base):
    """One paid export. Created when the plan is issued; refunded once if the browser reports a real failure."""
    __tablename__ = "export_tokens"

    id = Column(String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    user_id = Column(Integer, nullable=False, index=True)
    page = Column(String(20), nullable=False)
    status = Column(String(10), nullable=False, default="issued")  # issued | done | refunded
    cost = Column(Integer, nullable=False, default=2)
    watermark = Column(Boolean, nullable=False, default=False)
    hold_id = Column(String(36), nullable=True)
    created_at = Column(DateTime(timezone=True), nullable=False, default=_now)
    closed_at = Column(DateTime(timezone=True), nullable=True)


def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


# Columns added after the first release. create_all() never alters an existing table, so these are
# added here (idempotent, safe to run on every start).
_COLUMN_UPGRADES = (
    "ALTER TABLE effect_presets ADD COLUMN IF NOT EXISTS hot BOOLEAN NOT NULL DEFAULT false",
    "ALTER TABLE users ADD COLUMN IF NOT EXISTS has_purchased BOOLEAN NOT NULL DEFAULT false",
    "ALTER TABLE effect_presets ADD COLUMN IF NOT EXISTS shader_src TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE effect_presets ADD COLUMN IF NOT EXISTS global_params TEXT NOT NULL DEFAULT '{}'",
    "ALTER TABLE effect_presets ADD COLUMN IF NOT EXISTS headshot_params TEXT NOT NULL DEFAULT '{}'",
    "ALTER TABLE credit_packs ADD COLUMN IF NOT EXISTS display_usd_minor INTEGER",
    "ALTER TABLE credit_packs ADD COLUMN IF NOT EXISTS audience VARCHAR(8) NOT NULL DEFAULT 'local'",
)


def init_db():
    import credit_packs  # noqa: F401  (registers CreditPack / Payment on Base)
    Base.metadata.create_all(bind=engine)
    with engine.begin() as conn:
        for statement in _COLUMN_UPGRADES:
            conn.execute(text(statement))
        # everybody who already paid keeps the no-watermark status
        conn.execute(text(
            "UPDATE users SET has_purchased = true WHERE has_purchased = false AND EXISTS "
            "(SELECT 1 FROM payments p WHERE p.user_id = users.id AND p.status = 'success')"))
        # give back credits that the old 30-minute hold took and that have not run out yet (safe to run every start)
        conn.execute(text(
            "WITH old AS (SELECT id, user_id, cost FROM detection_holds "
            "             WHERE status = 'held' AND cost > 0 AND expires_at > now() FOR UPDATE), "
            "cleared AS (UPDATE detection_holds SET cost = 0 WHERE id IN (SELECT id FROM old)) "
            "UPDATE users SET credits = users.credits + back.total "
            "FROM (SELECT user_id, SUM(cost) AS total FROM old GROUP BY user_id) back WHERE users.id = back.user_id"))
