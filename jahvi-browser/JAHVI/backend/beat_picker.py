"""
beat_picker.py - picks the beats. The phone measures the song and sends three numbers per frame
(loudness, bass, sudden hits; 50 frames a second) and everything that CHOOSES happens here.
"""
import numpy as np

import config

SR = 22050
MAX_FRAMES = 20 * 60 * 50 + 1


class FeatureError(ValueError):
    pass


def pick(rms, bass, onset, samples):
    L = len(rms)

    def rise(x):
        return np.array([max(0, x[i:i+8].mean() - x[max(0, i-15):i].mean()) if i > 0 else 0 for i in range(L)])

    feats = [rise(rms), rise(bass), onset]
    sharp = sum(np.minimum(f / (np.percentile(f, 99) + 1e-9), 1) for f in feats) / 3

    th = np.percentile(sharp, 90)
    use = [i for i in range(L) if sharp[i] > th and sharp[i] == sharp[max(0, i-7):i+8].max()]
    score = {i: sharp[max(0, i-3):i+4].max() for i in use}
    top = []
    for i in sorted(use, key=lambda i: -score[i]):
        if len(top) < samples / SR / config.BEAT_EVERY and all(abs(i - j) >= config.BEAT_GAP * 50 for j in top):
            top.append(i)
    return [i / 50 for i in sorted(top)]


def beats_from_bytes(raw, samples):
    """raw = float32 little-endian: loudness, bass, onset (equal lengths)."""
    if len(raw) % 12 or not (SR <= samples <= MAX_FRAMES * 441):
        raise FeatureError("That song analysis is not valid.")
    data = np.frombuffer(raw, "<f4")
    n = len(data) // 3
    if not (50 <= n <= MAX_FRAMES and n == samples // 441 + 1) or not np.isfinite(data).all():
        raise FeatureError("That song analysis is not valid.")
    rms, bass, onset = data.reshape(3, n)
    return pick(rms.astype(np.float64), bass, onset, samples), int(samples / SR)
