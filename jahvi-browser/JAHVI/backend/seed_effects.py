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
        db.commit()
    print(f"effects: {added} added, {updated} updated")


if __name__ == "__main__":
    seed()
