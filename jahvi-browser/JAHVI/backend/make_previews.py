"""
make_previews.py - run by hand after adding or changing effects:   python make_previews.py
Writes one small picture per effect into jahvi-web/effect-previews/ (the headshot-moment look on a kill frame).
It imitates the standard GRADE shader in seed_effects.py. Effects with their own shader are skipped:
drop a 600x450 picture named after the effect into the folder yourself.
"""
import hashlib
import json
from pathlib import Path

import numpy as np
from PIL import Image

from slugs import effect_slug

OUT = Path(__file__).resolve().parents[2] / "jahvi-web" / "effect-previews"
FRAMES = ("kill_1.jpg", "kill_2.jpg", "kill_3.jpg")


def grade(img, p):
    a = np.asarray(img, np.float32) / 255
    luma = np.array([.299, .587, .114], np.float32)
    c = a + np.array(p.get("shadow", [0, 0, 0]), np.float32) * (1 - (a @ luma))[..., None]
    c = (c - .5) * p.get("contrast", 1) + .5 + p.get("brightness", 0)
    grey = (c @ luma)[..., None]
    c = grey + (c - grey) * p.get("saturation", 1)
    if abs(p.get("hue", 0)) > .001:
        t = np.radians(p["hue"])
        to = np.array([[.299, .587, .114], [.596, -.274, -.322], [.211, -.523, .312]])
        back = np.array([[1, .956, .621], [1, -.272, -.647], [1, -1.106, 1.703]])
        rot = np.array([[1, 0, 0], [0, np.cos(t), np.sin(t)], [0, -np.sin(t), np.cos(t)]])
        c = c @ (back @ rot @ to).T
    if p.get("vignette", 0) > .001:
        h, w = a.shape[:2]
        y, x = np.mgrid[0:h, 0:w]
        r = np.clip(np.hypot(((x + .5) / w - .5) * 2, ((y + .5) / h - .5) * 2) / 1.41421356, 0, 1)
        c = c * (np.cos(np.minimum(r * p["vignette"] * 1.6, 1.5707963)) ** 4)[..., None]
    return Image.fromarray((np.clip(c, 0, 1) * 255).round().astype(np.uint8))


def build(effects, standard_shader):
    """effects = [(category, name, shader, global params, headshot params)]"""
    path = OUT / "manifest.json"
    manifest = json.loads(path.read_text()) if path.is_file() else {}
    for category, name, shader, g, h in effects:
        slug = effect_slug(category, name)
        if shader != standard_shader:
            print("skipped (own shader):", slug)
            continue
        frame = manifest.get(slug, {}).get("frame") or FRAMES[len(manifest) % len(FRAMES)]
        with Image.open(OUT / frame) as img:
            grade(img.convert("RGB"), {**g, **h}).save(OUT / f"{slug}.jpg", quality=85)
        version = hashlib.md5((OUT / f"{slug}.jpg").read_bytes()).hexdigest()[:8]
        manifest[slug] = {"frame": frame, "v": version}
        print("made:", slug, frame)
    path.write_text(json.dumps(manifest, indent=1))


if __name__ == "__main__":
    from database import EffectPreset, SessionLocal, init_db
    from seed_effects import GRADE
    init_db()
    with SessionLocal() as db:
        build([(e.class_name, e.name, e.shader_src, json.loads(e.global_params or "{}"), json.loads(e.headshot_params or "{}"))
               for e in db.query(EffectPreset).filter(EffectPreset.active.is_(True), EffectPreset.shader_src != "")
               .order_by(EffectPreset.id)], GRADE)
