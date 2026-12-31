"""
headshot.py - your headshot_test/test.py, fed with crops from the phone instead of reading a video.
The model, the templates and the rules stay on the server. Settings live in config.py.
"""
import glob
from functools import lru_cache

import cv2
import numpy as np
import onnxruntime as ort

import config

MEAN = np.array([.485, .456, .406], np.float32)
STD = np.array([.229, .224, .225], np.float32)


@lru_cache(maxsize=1)
def _load():
    options = ort.SessionOptions()
    options.intra_op_num_threads = 1
    sess = ort.InferenceSession(str(config.DETECTOR_DIR / "mnv3.onnx"), options, providers=["CPUExecutionProvider"])
    files = sorted(glob.glob(str(config.DETECTOR_DIR / "templates" / "*")))
    templates = np.stack([_embed(sess, cv2.imread(f)) for f in files])
    return sess, templates


def _embed(sess, img):
    x = cv2.resize(cv2.cvtColor(img, cv2.COLOR_BGR2RGB), (224, 224)).astype(np.float32) / 255
    x = ((x - MEAN) / STD).transpose(2, 0, 1)[None]
    v = sess.run(None, {"image": x})[0].ravel()
    return v / np.linalg.norm(v)


def warm_up():
    """Load the model and templates at server start, so the first user does not wait for it."""
    _load()


def hit_times(crops):
    """crops = [(seconds, image bytes)] -> the seconds whose crop matches a template."""
    hits = []
    sess, templates = _load()
    for t, data in crops:
        img = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR)
        if img is None or max(img.shape[:2]) > 1024:
            raise ValueError("bad image")
        if float((templates @ _embed(sess, img)).max()) > config.HEAD_THRESHOLD:
            hits.append(t)
    return hits


def stamps(hits):
    """Hits no more than HEAD_MERGE_GAP apart are one event. Stamp = event start - shift (icons pop after the kill)."""
    events = []
    for t in sorted(hits):
        if events and t - events[-1][1] <= config.HEAD_MERGE_GAP:
            events[-1][1] = t
        else:
            events.append([t, t])
    return sorted({round(max(0.0, start - config.DETECT_SHIFT_BACK), 2) for start, _end in events})
