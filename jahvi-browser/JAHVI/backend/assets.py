"""
assets.py - title and watermark images, prepared on the server and sent INSIDE an export plan.

Titles in titles/ are red text on a black background. We turn "brightness" into transparency (soft edges
stay smooth, no dark fringe), shrink them, and send a ready transparent PNG. The browser just draws it.
"""
import base64
import functools
import io
import random
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont

import config

TITLE_MAX_WIDTH = 900
WATERMARK_PATH = config.ASSETS_DIR / "watermark.png"


def black_to_alpha(img):
    rgb = np.asarray(img.convert("RGB"), dtype=np.float64) / 255.0
    alpha = rgb.max(axis=2)
    color = np.where(alpha[..., None] > 1e-6, rgb / np.maximum(alpha[..., None], 1e-6), 0.0)
    out = np.dstack([np.clip(color, 0, 1), alpha])
    return Image.fromarray((out * 255).round().astype(np.uint8), "RGBA")


def _png_b64(img):
    buf = io.BytesIO()
    img.save(buf, "PNG", optimize=True)
    return base64.b64encode(buf.getvalue()).decode("ascii")


@functools.lru_cache(maxsize=64)
def _title(path_str, mtime):
    img = Image.open(path_str)
    if img.width > TITLE_MAX_WIDTH:
        img = img.resize((TITLE_MAX_WIDTH, max(1, round(img.height * TITLE_MAX_WIDTH / img.width))), Image.LANCZOS)
    img = black_to_alpha(img)
    return {"png": _png_b64(img), "w": img.width, "h": img.height}


def pick_title():
    """A random title as {"png": base64, "w", "h"}, or None if titles/ is empty."""
    files = [p for p in Path(config.TITLES_DIR).iterdir() if p.suffix.lower() in (".png", ".jpg", ".jpeg")]
    if not files:
        return None
    path = random.choice(files)
    return dict(_title(str(path), path.stat().st_mtime_ns))


def make_default_watermark(path=WATERMARK_PATH):
    """A plain 'JAHVI' mark. Replace assets/watermark.png with your own brand image any time."""
    path.parent.mkdir(parents=True, exist_ok=True)
    w, h = 640, 160
    img = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    try:
        font = ImageFont.load_default(size=110)
    except TypeError:                                   # very old Pillow
        font = ImageFont.load_default()
    box = draw.textbbox((0, 0), "JAHVI", font=font)
    x, y = (w - (box[2] - box[0])) // 2 - box[0], (h - (box[3] - box[1])) // 2 - box[1]
    draw.text((x + 3, y + 3), "JAHVI", font=font, fill=(0, 0, 0, 110))
    draw.text((x, y), "JAHVI", font=font, fill=(255, 255, 255, 190))
    img.save(path, "PNG", optimize=True)


@functools.lru_cache(maxsize=4)
def _watermark(mtime):
    if not WATERMARK_PATH.exists():
        make_default_watermark()
    img = Image.open(WATERMARK_PATH).convert("RGBA")
    if img.width > 700:
        img = img.resize((700, max(1, round(img.height * 700 / img.width))), Image.LANCZOS)
    return {"png": _png_b64(img), "w": img.width, "h": img.height}


def watermark():
    if not WATERMARK_PATH.exists():
        make_default_watermark()
    return dict(_watermark(WATERMARK_PATH.stat().st_mtime_ns))
