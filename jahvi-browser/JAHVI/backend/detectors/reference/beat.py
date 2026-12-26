import argparse, os, subprocess, numpy as np, onnxruntime as ort

p = argparse.ArgumentParser()
p.add_argument('video')
p.add_argument('--gap', type=float, default=1.5, help='minimum seconds between hits')
p.add_argument('--every', type=float, default=3.0, help='at most about 1 hit per this many seconds')
p.add_argument('--flash', type=float, default=0.3, help='black and white duration in seconds')
a = p.parse_args()
if not os.path.isfile(a.video):
    raise SystemExit('Cannot find video: ' + a.video)

FF = "ffmpeg"
SR = 22050
raw = subprocess.run([FF, '-v', 'error', '-i', a.video, '-vn', '-ac', '1', '-ar', str(SR),
                      '-f', 'f32le', '-'], capture_output=True).stdout
y = np.frombuffer(raw, np.float32)
if len(y) < SR:
    raise SystemExit('No usable audio in this video')

# mel spectrogram, 50 frames per second
def hz2mel(f): return np.where(f < 1000, f / (200 / 3), 15 + np.log(np.maximum(f, 1000) / 1000) / (np.log(6.4) / 27))
def mel2hz(m): return np.where(m < 15, m * 200 / 3, 1000 * np.exp((np.log(6.4) / 27) * (m - 15)))
freqs = np.linspace(0, SR / 2, 513)
pts = mel2hz(np.linspace(hz2mel(30.), hz2mel(11000.), 130))
FB = np.stack([np.maximum(0, np.minimum((freqs - pts[i]) / (pts[i+1] - pts[i]),
                                        (pts[i+2] - freqs) / (pts[i+2] - pts[i+1]))) for i in range(128)])
pad = np.pad(y, 512, mode='reflect')
win = np.hanning(1025)[:-1]
L = (len(pad) - 1024) // 441 + 1
mel = np.concatenate([
    np.log1p(1000 * (np.abs(np.fft.rfft(np.stack([pad[i*441:i*441+1024] * win
             for i in range(s, min(s + 2000, L))]), axis=1)) / 1024) @ FB.T)
    for s in range(0, L, 2000)]).astype(np.float32)

# beat model, in chunks of 1500 frames
sess = ort.InferenceSession(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'small.onnx'))
out = []
for s in range(0, L, 1500):
    chunk = np.zeros((1500, 128), np.float32)
    seg = mel[s:s+1500]
    chunk[:len(seg)] = seg
    out.append(sess.run(None, {'mel': chunk[None]})[0][0])
b = np.concatenate(out)[:L]
beats = [i for i in range(L) if b[i] > 0 and b[i] == b[max(0, i-3):i+4].max()]

# sharpness: loudness jump, bass jump, onset
rms = np.array([np.sqrt(np.mean(y[i*441:i*441+1102] ** 2) + 1e-12) if i*441 < len(y) else 0 for i in range(L)])
def rise(x):
    return np.array([max(0, x[i:i+8].mean() - x[max(0, i-15):i].mean()) if i > 0 else 0 for i in range(L)])
feats = [rise(rms), rise(mel[:, :15].mean(1)), np.r_[0, np.maximum(0, np.diff(mel, axis=0)).sum(1)]]
sharp = sum(np.minimum(f / (np.percentile(f, 99) + 1e-9), 1) for f in feats) / 3

use = beats
if len(beats) <= len(y) / SR / 3:          # model found too few beats
    th = np.percentile(sharp, 90)
    use = [i for i in range(L) if sharp[i] > th and sharp[i] == sharp[max(0, i-7):i+8].max()]
score = {i: sharp[max(0, i-3):i+4].max() for i in use}
top = []
for i in sorted(use, key=lambda i: -score[i]):
    if len(top) < len(y) / SR / a.every and all(abs(i - j) >= a.gap * 50 for j in top):
        top.append(i)
hits = [i / 50 for i in sorted(top)]
if not hits:
    raise SystemExit('No hits found')
print(len(hits), 'hits:', hits)

# black and white during every hit
name = os.path.splitext(os.path.basename(a.video))[0] + '_hits.mp4'
when = '+'.join(f'between(t,{t:.2f},{t + a.flash:.2f})' for t in hits)
subprocess.run([FF, '-v', 'error', '-y', '-i', a.video, '-vf', f"hue=s=0:enable='{when}'",
                '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p',
                '-c:a', 'aac', name], check=True)
print('Saved', name)
