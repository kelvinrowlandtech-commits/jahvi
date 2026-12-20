"""
beat_features.py  -  server-side beat choice (the secret part of Beat Sync).

The browser only MEASURES the song (loudness, bass energy, onset strength per ~11 ms) and sends three small
curves. Everything that decides which beats are strong enough lives here: the weights, the percentile cut,
the minimum spacing and the tempo / beat tracking.
librosa is imported lazily (it is slow to load) and warmed up at start (see warm_up()).
"""
import base64
import logging

import numpy as np

import config

log = logging.getLogger("jahvi.beats")
MAX_FRAMES = 450_000            # ~ 90 min at hop 512 / 44.1 kHz


class FeatureError(ValueError):
    pass


def decode_curve(b64, n):
    """Browser sends each curve as little-endian uint16, base64."""
    try:
        raw = base64.b64decode(b64, validate=True)
    except Exception:
        raise FeatureError("The song analysis could not be read.")
    if len(raw) != 2 * n:
        raise FeatureError("The song analysis was incomplete.")
    return np.frombuffer(raw, dtype="<u2").astype(np.float64) / 65535.0


def _normalize(values):
    lo, hi = values.min(), values.max()
    return (values - lo) / (hi - lo + 1e-9)


def beats_from_curves(sr, hop, rms, bass, onset):
    """Strong, chronologically ordered beat times (seconds)."""
    import librosa

    length = min(len(rms), len(bass), len(onset))
    if length < 50:
        return []
    rms, bass, onset = rms[:length], bass[:length], onset[:length]
    score = (config.BEAT_W_BASS * _normalize(bass) + config.BEAT_W_RMS * _normalize(rms)
             + config.BEAT_W_ONSET * _normalize(onset))

    frames = np.array([], dtype=int)
    try:
        _tempo, found = librosa.beat.beat_track(onset_envelope=onset, sr=sr, hop_length=hop)
        frames = np.asarray([f for f in found if 0 <= f < length], dtype=int)
    except Exception as exc:                                    # never let the tracker break an export
        log.warning("beat_track failed: %s", exc)

    if len(frames) < 4:                                         # fallback: strongest peaks of the score
        from scipy.signal import find_peaks
        spacing = max(1, int(config.BEAT_MIN_SPACING * sr / hop))
        frames, _ = find_peaks(score, distance=spacing)
        if len(frames) == 0:
            return []

    beat_scores = score[frames]
    threshold = np.percentile(beat_scores, config.BEAT_KEEP_PERCENTILE) if len(beat_scores) > 1 else beat_scores[0]
    candidates = frames[beat_scores >= threshold]
    times = librosa.frames_to_time(candidates, sr=sr, hop_length=hop)

    chosen = []
    for t in sorted(float(x) for x in times):
        if not chosen or t - chosen[-1] >= config.BEAT_MIN_SPACING:
            chosen.append(t)
    return [round(t, 3) for t in chosen if np.isfinite(t) and t >= 0]


def beats_from_payload(body):
    """body = {sr, hop, n, rms, bass, onset}. Returns (beat times, song seconds)."""
    try:
        sr, hop, n = int(body["sr"]), int(body["hop"]), int(body["n"])
    except (KeyError, TypeError, ValueError):
        raise FeatureError("The song analysis could not be read.")
    if not (8000 <= sr <= 192000 and 64 <= hop <= 8192 and 50 <= n <= MAX_FRAMES):
        raise FeatureError("That song analysis is not valid.")
    curves = [decode_curve(body.get(k, ""), n) for k in ("rms", "bass", "onset")]
    times = beats_from_curves(sr, hop, *curves)
    return times, int(n * hop / sr)


def warm_up():
    """Imports librosa and compiles its numba code once, so the first real request isn't slow."""
    try:
        t = np.abs(np.sin(np.linspace(0, 80, 4000))) ** 8
        beats_from_curves(22050, 512, t, t, t)
    except Exception as exc:
        log.warning("beat warm-up failed: %s", exc)
