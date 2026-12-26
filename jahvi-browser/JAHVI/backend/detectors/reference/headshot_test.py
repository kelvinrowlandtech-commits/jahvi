import argparse, glob, os, cv2, numpy as np, onnxruntime as ort

p = argparse.ArgumentParser()
p.add_argument('video')
p.add_argument('--roi', type=int, nargs=4, metavar=('X1', 'Y1', 'X2', 'Y2'))
p.add_argument('--threshold', type=float, default=0.75)
a = p.parse_args()

here = os.path.dirname(os.path.abspath(__file__))
sess = ort.InferenceSession(os.path.join(here, 'mnv3.onnx'))
MEAN = np.array([.485, .456, .406], np.float32)
STD = np.array([.229, .224, .225], np.float32)

def embed(img):
    x = cv2.resize(cv2.cvtColor(img, cv2.COLOR_BGR2RGB), (224, 224)).astype(np.float32) / 255
    x = ((x - MEAN) / STD).transpose(2, 0, 1)[None]
    v = sess.run(None, {'image': x})[0].ravel()
    return v / np.linalg.norm(v)

templates = np.stack([embed(cv2.imread(f)) for f in sorted(glob.glob(os.path.join(here, 'templates', '*')))])

cap = cv2.VideoCapture(a.video)
fps = cap.get(cv2.CAP_PROP_FPS) or 30
step = max(1, round(fps / 10))          # about 10 checks per second
os.makedirs('hits', exist_ok=True)
events, i = [], 0
while True:
    ok, frame = cap.read()
    if not ok:
        break
    if i % step == 0:
        h, w = frame.shape[:2]
        if a.roi:
            x1, y1, x2, y2 = a.roi
        else:                           # top-centre box, scaled from 576p
            s = h / 576
            x1, x2 = int(w / 2 - 52 * s), int(w / 2 + 52 * s)
            y1, y2 = int(54 * s), int(126 * s)
        score = float((templates @ embed(frame[y1:y2, x1:x2])).max())
        if score > a.threshold:
            t = i / fps
            if events and t - events[-1][1] <= 1:
                events[-1][1] = t
                events[-1][2] = max(events[-1][2], score)
            else:
                events.append([t, t, score])
                shot = frame.copy()
                cv2.rectangle(shot, (x1, y1), (x2, y2), (0, 0, 255), 2)
                cv2.imwrite(f'hits/{t:.2f}s.png', shot)
    i += 1

for start, end, best in events:
    print(f'{start:7.2f}s to {end:7.2f}s   best {best:.2f}')
print(len(events), 'events. Frames saved in hits/')
