"""
seed_effects.py  -  run by hand:   python seed_effects.py
Adds / updates the effects in the effect_presets table (matched by class + name). Safe to run again.

How an effect works
  * shader_src      a small WebGL 1 fragment shader (GLSL). It is stored here and sent to the browser only inside an
                    export plan, only for the effect that was picked.
  * global_params   numbers applied to EVERY frame
  * headshot_params numbers applied on top of the global ones during each headshot window (hard on/off, like the
                    old FFmpeg  enable='between(t,a,b)')
The browser sets every uniform named u_<param>. Neutral values (used when a param is missing):
    contrast 1, brightness 0, saturation 1, hue 0 (degrees), shadow [0,0,0], vignette 0 (radians, 0 = off)
To make a new look you only change the numbers - no shader code needed. Write a new shader only for a new kind
of effect (it must declare:  precision mediump float; varying vec2 v_uv; uniform sampler2D u_frame; ).
The old FFmpeg look and these will not be pixel-identical: compare one frame side by side and nudge the numbers.
"""
import json

from database import EffectPreset, SessionLocal, init_db

GRADE = """precision mediump float;
varying vec2 v_uv;
uniform sampler2D u_frame;
uniform float u_contrast;
uniform float u_brightness;
uniform float u_saturation;
uniform float u_hue;
uniform vec3  u_shadow;
uniform float u_vignette;

vec3 hueRotate(vec3 c, float deg) {
  float a = radians(deg);
  float s = sin(a);
  float co = cos(a);
  mat3 toYIQ = mat3(0.299, 0.596, 0.211, 0.587, -0.274, -0.523, 0.114, -0.322, 0.312);
  mat3 fromYIQ = mat3(1.0, 1.0, 1.0, 0.956, -0.272, -1.106, 0.621, -0.647, 1.703);
  mat3 rot = mat3(1.0, 0.0, 0.0, 0.0, co, s, 0.0, -s, co);
  return fromYIQ * (rot * (toYIQ * c));
}

void main() {
  vec3 c = texture2D(u_frame, v_uv).rgb;
  float luma = dot(c, vec3(0.299, 0.587, 0.114));
  c += u_shadow * (1.0 - luma);
  c = (c - 0.5) * u_contrast + 0.5 + u_brightness;
  float grey = dot(c, vec3(0.299, 0.587, 0.114));
  c = mix(vec3(grey), c, u_saturation);
  if (abs(u_hue) > 0.001) {
    c = hueRotate(c, u_hue);
  }
  if (u_vignette > 0.001) {
    vec2 d = (v_uv - 0.5) * 2.0;
    float r = clamp(length(d) / 1.41421356, 0.0, 1.0);
    float f = cos(min(r * u_vignette * 1.6, 1.5707963));
    c *= f * f * f * f;
  }
  gl_FragColor = vec4(clamp(c, 0.0, 1.0), 1.0);
}
"""

# class, name, style, global params, headshot params   (from the original FFmpeg presets)
HOT = {"Crimson Night", "Electric Blue", "Frostbite", "Golden Hour", "Inferno", "Neon Pop", "Teal Noir", "Teal Orange"}

EFFECTS = [
    ("Rage", "Blood Red", "Hot red grade, punchy on the kill",
     {"contrast": 1.12, "saturation": 1.3},
     {"shadow": [0.35, -0.1, -0.25], "contrast": 1.3, "saturation": 1.8}),
    ("Rage", "Red Flash", "Bright saturated flash on the headshot",
     {},
     {"saturation": 2.6, "brightness": 0.06, "contrast": 1.35}),
    ("Cinematic", "Teal Noir", "Cool, darker look with a vignette",
     {"contrast": 1.1, "saturation": 0.9, "vignette": 0.6283},
     {"contrast": 1.4, "saturation": 0.6, "brightness": -0.03}),
    ("Funk", "Neon Pop", "Colour-shifted pop on every hit",
     {"saturation": 1.25},
     {"hue": 35, "saturation": 2.2}),
    ("Rage", "Crimson Night", "Crimson Night on every kill",
     {"contrast": 1.123, "saturation": 1.105},
     {"contrast": 1.35, "saturation": 1.3, "brightness": -0.06, "shadow": [0.22, -0.06, -0.1], "vignette": 0.6}),
    ("Rage", "Inferno", "Inferno on every kill",
     {"contrast": 1.087, "saturation": 1.315},
     {"contrast": 1.25, "saturation": 1.9, "brightness": 0.03, "shadow": [0.3, 0.08, -0.25]}),
    ("Rage", "Ember Glow", "Ember Glow on every kill",
     {"contrast": 1.035, "saturation": 1.123},
     {"contrast": 1.1, "saturation": 1.35, "brightness": 0.04, "shadow": [0.2, 0.07, -0.08], "vignette": 0.35}),
    ("Rage", "Demon Mode", "Demon Mode on every kill",
     {"contrast": 1.228, "saturation": 0.807},
     {"contrast": 1.65, "saturation": 0.45, "brightness": -0.08, "shadow": [0.3, -0.12, -0.12], "vignette": 0.65}),
    ("Rage", "Scarlet Punch", "Scarlet Punch on every kill",
     {"contrast": 1.192, "saturation": 1.385},
     {"contrast": 1.55, "saturation": 2.1, "brightness": -0.02, "hue": -12.0, "shadow": [0.08, -0.05, -0.05]}),
    ("Rage", "Lava Core", "Lava Core on every kill",
     {"contrast": 1.157, "saturation": 1.21},
     {"contrast": 1.45, "saturation": 1.6, "brightness": -0.05, "hue": -22.0, "shadow": [0.32, 0.02, -0.22], "vignette": 0.45}),
    ("Rage", "War Paint", "War Paint on every kill",
     {"contrast": 1.245, "saturation": 0.948},
     {"contrast": 1.7, "saturation": 0.85, "shadow": [0.14, 0.0, -0.14]}),
    ("Rage", "Sunset Fury", "Sunset Fury on every kill",
     {"contrast": 1.052, "saturation": 1.245},
     {"contrast": 1.15, "saturation": 1.7, "brightness": 0.02, "hue": -30.0, "shadow": [0.18, 0.0, 0.08], "vignette": 0.25}),
    ("Rage", "Blood Moon", "Blood Moon on every kill",
     {"contrast": 1.105, "saturation": 0.738},
     {"contrast": 1.3, "saturation": 0.25, "brightness": -0.07, "shadow": [0.4, -0.08, -0.08], "vignette": 0.7}),
    ("Rage", "Berserk", "Berserk on every kill",
     {"contrast": 1.28, "saturation": 1.49},
     {"contrast": 1.8, "saturation": 2.4, "brightness": 0.02, "vignette": 0.3}),
    ("Cinematic", "Teal Orange", "Teal Orange on every kill",
     {"contrast": 1.07, "saturation": 1.105},
     {"contrast": 1.2, "saturation": 1.3, "shadow": [-0.12, 0.06, 0.16], "vignette": 0.3}),
    ("Cinematic", "Silver Screen", "Silver Screen on every kill",
     {"contrast": 1.087, "saturation": 0.65},
     {"contrast": 1.25, "saturation": 0.0, "vignette": 0.45}),
    ("Cinematic", "Hard Noir", "Hard Noir on every kill",
     {"contrast": 1.262, "saturation": 0.65},
     {"contrast": 1.75, "saturation": 0.0, "brightness": -0.08, "vignette": 0.75}),
    ("Cinematic", "Bleach Bypass", "Bleach Bypass on every kill",
     {"contrast": 1.175, "saturation": 0.79},
     {"contrast": 1.5, "saturation": 0.4, "brightness": 0.05}),
    ("Cinematic", "Midnight Blue", "Midnight Blue on every kill",
     {"contrast": 1.07, "saturation": 0.878},
     {"contrast": 1.2, "saturation": 0.65, "brightness": -0.09, "shadow": [-0.1, -0.02, 0.28], "vignette": 0.55}),
    ("Cinematic", "Golden Hour", "Golden Hour on every kill",
     {"contrast": 1.028, "saturation": 1.07},
     {"contrast": 1.08, "saturation": 1.2, "brightness": 0.05, "shadow": [0.14, 0.09, -0.12], "vignette": 0.25}),
    ("Cinematic", "Matte Film", "Matte Film on every kill",
     {"contrast": 0.937, "saturation": 0.937},
     {"contrast": 0.82, "saturation": 0.82, "brightness": 0.05, "shadow": [0.06, 0.05, 0.07], "vignette": 0.2}),
    ("Cinematic", "Emerald City", "Emerald City on every kill",
     {"contrast": 1.07, "saturation": 0.965},
     {"contrast": 1.2, "saturation": 0.9, "brightness": -0.03, "shadow": [-0.1, 0.18, -0.02], "vignette": 0.45}),
    ("Cinematic", "Deep Shadow", "Deep Shadow on every kill",
     {"contrast": 1.192, "saturation": 1.035},
     {"contrast": 1.55, "saturation": 1.1, "brightness": -0.12, "shadow": [0.0, 0.0, 0.04], "vignette": 0.65}),
    ("Cinematic", "Dream Haze", "Dream Haze on every kill",
     {"contrast": 0.923, "saturation": 1.052},
     {"contrast": 0.78, "saturation": 1.15, "brightness": 0.13, "shadow": [0.1, 0.04, 0.1]}),
    ("Cinematic", "Steel Grit", "Steel Grit on every kill",
     {"contrast": 1.157, "saturation": 0.843},
     {"contrast": 1.45, "saturation": 0.55, "brightness": -0.02, "shadow": [-0.06, 0.0, 0.08], "vignette": 0.4}),
    ("Cinematic", "Royal Dusk", "Royal Dusk on every kill",
     {"contrast": 1.052, "saturation": 0.982},
     {"contrast": 1.15, "saturation": 0.95, "brightness": -0.04, "shadow": [0.12, -0.06, 0.24], "vignette": 0.4}),
    ("Funk", "Acid Green", "Acid Green on every kill",
     {"contrast": 1.07, "saturation": 1.35},
     {"contrast": 1.2, "saturation": 2.0, "hue": 95.0, "shadow": [0.0, 0.08, 0.0]}),
    ("Funk", "Purple Haze", "Purple Haze on every kill",
     {"contrast": 1.035, "saturation": 1.175},
     {"contrast": 1.1, "saturation": 1.5, "hue": -70.0, "shadow": [0.2, -0.04, 0.3], "vignette": 0.3}),
    ("Funk", "Candy Pop", "Candy Pop on every kill",
     {"contrast": 1.018, "saturation": 1.35},
     {"contrast": 1.05, "saturation": 2.0, "brightness": 0.09, "hue": -25.0, "shadow": [0.12, 0.0, 0.14]}),
    ("Funk", "Electric Blue", "Electric Blue on every kill",
     {"contrast": 1.105, "saturation": 1.315},
     {"contrast": 1.3, "saturation": 1.9, "hue": 180.0, "shadow": [0.0, 0.0, 0.14]}),
    ("Funk", "Alien Vision", "Alien Vision on every kill",
     {"contrast": 1.105, "saturation": 1.245},
     {"contrast": 1.3, "saturation": 1.7, "brightness": -0.02, "hue": 130.0, "shadow": [-0.1, 0.22, -0.1], "vignette": 0.5}),
    ("Funk", "Vapor Wave", "Vapor Wave on every kill",
     {"contrast": 1.0, "saturation": 1.14},
     {"contrast": 1.0, "saturation": 1.4, "brightness": 0.06, "hue": -110.0, "shadow": [0.14, -0.04, 0.28]}),
    ("Funk", "Toxic Lime", "Toxic Lime on every kill",
     {"contrast": 1.14, "saturation": 1.56},
     {"contrast": 1.4, "saturation": 2.6, "brightness": 0.03, "hue": 60.0, "shadow": [0.0, 0.1, -0.14]}),
    ("Funk", "Magenta Rush", "Magenta Rush on every kill",
     {"contrast": 1.087, "saturation": 1.455},
     {"contrast": 1.25, "saturation": 2.3, "hue": -55.0, "shadow": [0.16, -0.1, 0.16]}),
    ("Funk", "Disco Fever", "Disco Fever on every kill",
     {"contrast": 1.052, "saturation": 1.7},
     {"contrast": 1.15, "saturation": 3.0, "brightness": 0.02, "hue": 20.0}),
    ("Funk", "Inverse World", "Inverse World on every kill",
     {"contrast": 1.052, "saturation": 1.21},
     {"contrast": 1.15, "saturation": 1.6, "hue": -150.0, "vignette": 0.3}),
    ("Funk", "Sugar Mint", "Sugar Mint on every kill",
     {"contrast": 0.982, "saturation": 1.157},
     {"contrast": 0.95, "saturation": 1.45, "brightness": 0.1, "hue": 150.0, "shadow": [0.0, 0.14, 0.08]}),
    ("Funk", "Laser Night", "Laser Night on every kill",
     {"contrast": 1.21, "saturation": 1.42},
     {"contrast": 1.6, "saturation": 2.2, "brightness": -0.1, "hue": -90.0, "shadow": [0.05, 0.0, 0.3], "vignette": 0.6}),
    ("Frost", "Ice Cold", "Ice Cold on every kill",
     {"contrast": 1.052, "saturation": 0.912},
     {"contrast": 1.15, "saturation": 0.75, "brightness": 0.06, "shadow": [-0.06, 0.08, 0.24]}),
    ("Frost", "Arctic White", "Arctic White on every kill",
     {"contrast": 1.018, "saturation": 0.807},
     {"contrast": 1.05, "saturation": 0.45, "brightness": 0.08, "shadow": [0.0, 0.04, 0.1]}),
    ("Frost", "Frostbite", "Frostbite on every kill",
     {"contrast": 1.192, "saturation": 0.93},
     {"contrast": 1.55, "saturation": 0.8, "brightness": -0.03, "shadow": [-0.18, 0.02, 0.3], "vignette": 0.4}),
    ("Frost", "Glacier", "Glacier on every kill",
     {"contrast": 1.035, "saturation": 1.105},
     {"contrast": 1.1, "saturation": 1.3, "brightness": 0.02, "shadow": [-0.2, 0.14, 0.2]}),
    ("Frost", "Snow Noir", "Snow Noir on every kill",
     {"contrast": 1.14, "saturation": 0.678},
     {"contrast": 1.4, "saturation": 0.08, "brightness": 0.07, "shadow": [-0.02, 0.03, 0.14], "vignette": 0.55}),
    ("Frost", "Blue Fire", "Blue Fire on every kill",
     {"contrast": 1.14, "saturation": 1.28},
     {"contrast": 1.4, "saturation": 1.8, "brightness": -0.04, "shadow": [-0.25, -0.05, 0.4], "vignette": 0.45}),
    ("Retro", "Old Sepia", "Old Sepia on every kill",
     {"contrast": 1.018, "saturation": 0.65},
     {"contrast": 1.05, "saturation": 0.35, "brightness": 0.02, "shadow": [0.28, 0.15, -0.04], "vignette": 0.35}),
    ("Retro", "VHS Fade", "VHS Fade on every kill",
     {"contrast": 0.958, "saturation": 1.087},
     {"contrast": 0.88, "saturation": 1.25, "brightness": 0.06, "hue": -8.0, "shadow": [0.1, -0.02, 0.14], "vignette": 0.25}),
    ("Retro", "Polaroid", "Polaroid on every kill",
     {"contrast": 0.965, "saturation": 0.965},
     {"contrast": 0.9, "saturation": 0.9, "brightness": 0.1, "shadow": [0.14, 0.1, 0.0], "vignette": 0.3}),
    ("Retro", "Game Boy", "Game Boy on every kill",
     {"contrast": 1.105, "saturation": 0.65},
     {"contrast": 1.3, "saturation": 0.4, "brightness": -0.02, "shadow": [-0.06, 0.3, -0.06], "vignette": 0.2}),
    ("Retro", "Seventies", "Seventies on every kill",
     {"contrast": 1.028, "saturation": 0.912},
     {"contrast": 1.08, "saturation": 0.75, "brightness": 0.01, "hue": -18.0, "shadow": [0.22, 0.12, -0.14], "vignette": 0.4}),
    ("Retro", "Arcade", "Arcade on every kill",
     {"contrast": 1.21, "saturation": 1.35},
     {"contrast": 1.6, "saturation": 2.0, "brightness": 0.04, "hue": 10.0, "shadow": [0.06, -0.08, 0.14]}),
]


def seed():
    init_db()
    with SessionLocal() as db:
        have = {(e.class_name, e.name): e for e in db.query(EffectPreset).all()}
        added = updated = 0
        for class_name, name, style, g, h in EFFECTS:
            row = have.get((class_name, name))
            if row is None:
                row = EffectPreset(class_name=class_name, name=name, global_filter="", headshot_filter="")
                db.add(row)
                added += 1
            else:
                updated += 1
            row.style, row.shader_src = style, GRADE
            row.global_params, row.headshot_params = json.dumps(g), json.dumps(h)
            row.active = True
            row.hot = name in HOT
        db.commit()
    print(f"effects: {added} added, {updated} updated")


if __name__ == "__main__":
    seed()
