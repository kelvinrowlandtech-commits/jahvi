"""
config.py
Every environment-specific URL and tunable lives here (one server, one file).
All the "brain" numbers (cutting rules, beat rules, detection thresholds, prices of actions)
stay on the server. The browser never receives them; it only receives finished plans.
"""
from pathlib import Path

# --- Frontend: who may call this API ---------------------------------------------------------
FRONTEND_URL = "http://localhost:5000"
EXTRA_FRONTEND_ORIGINS = [
    "http://127.0.0.1:5000",
    "https://clipforge-ff.netlify.app",
]
CODESPACE_NAME = ""  # put your Codespace name here if you run in GitHub Codespaces
CODESPACE_FRONTEND_ORIGIN = (
    f"https://{CODESPACE_NAME}-5000.app.github.dev" if CODESPACE_NAME else None
)
FRONTEND_ORIGINS = list(dict.fromkeys([
    FRONTEND_URL.rstrip("/"),
    *EXTRA_FRONTEND_ORIGINS,
    *([CODESPACE_FRONTEND_ORIGIN] if CODESPACE_FRONTEND_ORIGIN else []),
]))

# --- Folders ---------------------------------------------------------------------------------
BASE_DIR = Path(__file__).resolve().parent
TITLES_DIR = BASE_DIR / "titles"          # red-text-on-black title images (png/jpg)
ASSETS_DIR = BASE_DIR / "assets"          # watermark.png (replace with your own brand image)
ENGINE_DIR = BASE_DIR / "engine_dist"     # built browser engine modules (served only to logged-in users)

# --- Credits ---------------------------------------------------------------------------------
EXPORT_COST = 2              # credits per finished montage (the same on all three pages)
JOB_COST = EXPORT_COST       # old name, kept so nothing else breaks
FREE_SIGNUP_CREDITS = 4      # = 2 watermarked exports
MAX_SIGNUPS_PER_DEVICE = 3   # accounts one browser/device may create (counted by the device cookie + local id)
DEVICE_COOKIE = "jh_dev"
DEVICE_COOKIE_DAYS = 400     # browsers cap cookie life at about 400 days
REFUNDS_PER_DAY = 3          # reported failed exports refunded per account per 24h

# --- Detection hold (Auto Detect) ------------------------------------------------------------
DETECT_HOLD_MINUTES = 30     # the held credits wait this long for an export to be requested
DETECT_MAX_VIDEOS = 10       # videos in one project
DETECT_MAX_RUNS = 40         # detection submissions per hold
DETECT_MAX_WINDOWS = 6000    # windows in one submission (~30 min of video)
DETECT_MAX_SECONDS = 3 * 3600  # total seconds of footage in one project

# --- Plan limits -----------------------------------------------------------------------------
PLAN_MAX_STAMPS = 300        # headshot marks per video
PLAN_MAX_CLIPS = 3000
PLAN_TOKEN_HOURS = 6         # how long an issued export token is remembered
BEAT_SET_HOURS = 24          # analysed songs are remembered this long

# --- Headshot detection (the browser measures, the server decides) -----------------------------
DETECT_SHIFT_BACK = 0.5
DETECT_REF_W, DETECT_REF_H = 1024, 576
DETECT_ROI = (485, 540, 72, 102)        # x1, x2, y1, y2 on the reference frame (the marker)
DETECT_STRIP = (380, 640, 0, 200)       # where the marker is searched for
DETECT_INTERVAL = 0.3                   # seconds between sampled frames
DETECT_WINDOW_SECONDS = 2               # a window spans this many seconds of samples
DETECT_CONTRAST_MIN = 50
DETECT_AVG1_MIN = 40
DETECT_AVG2_STATIC = 80
DETECT_MERGE_GAP = 1.0
# The phone skips windows whose marker picture is flatter than this (saves work). It is deliberately LOWER than
# DETECT_CONTRAST_MIN, so the real rule stays secret and nothing that could pass is ever skipped.
DETECT_SKIP_CONTRAST = 30

# --- Cutting knobs (shared by all 3 pages) -----------------------------------------------------
TAIL = 0.7           # seconds always kept AFTER a headshot stamp
START_MARGIN = 1.0   # a clip never starts closer than this to the previous stamp
CLEAN_MARGIN = 1.0   # patch footage stays this far from any stamp
MIN_LEAD = 0.5       # clip with less lead-up than this is merged into the previous clip
MIN_PATCH = 0.4      # ignore patch fragments shorter than this (except the last bit of a gap)
MERGE_EPS = 0.05     # cuts that touch within this gap are joined
AUDIO_FADE = 0.04    # tiny audio fade at every cut so joins don't pop
MIN_ZONE_TOTAL = 2.0 # if a video has less clean footage than this, the clean margin is relaxed
RELAXED_MARGINS = (CLEAN_MARGIN, 0.5, 0.25, 0.0)

# --- Beat Sync ---------------------------------------------------------------------------------
MIN_BEAT_GAP = 1.2       # beats closer than this to the last used beat are merged away
MAX_INTRO_SECONDS = 4.0  # if the first beat is later than this, the edit starts earlier in the song
BEAT_W_BASS, BEAT_W_RMS, BEAT_W_ONSET = 0.45, 0.30, 0.25
BEAT_KEEP_PERCENTILE = 75
BEAT_MIN_SPACING = 0.5

# --- Output ------------------------------------------------------------------------------------
RATIO_SIZES = {"9:16": (576, 768), "1:1": (1080, 1080), "16:9": (1920, 660)}
FPS_MIN, FPS_MAX, FPS_DEFAULT = 24, 60, 30
MUSIC_FADE_OUT = 0.6

# --- Auto title / watermark -------------------------------------------------------------------
TITLE_BOX_WIDTH = 0.60   # title max width as a fraction of the video width
TITLE_BOX_HEIGHT = 0.16  # title max height as a fraction of the video height
TITLE_TOP = 0.07         # distance from the top as a fraction of the video height
TITLE_DEFAULT_SECONDS = 3.0
TITLE_MAX_SECONDS = 10.0
TITLE_FADE_IN, TITLE_FADE_OUT = 0.25, 0.4
WATERMARK_WIDTH = 0.22   # fraction of the video width
WATERMARK_MARGIN = 0.03  # fraction of the video width, from the bottom-right corner
