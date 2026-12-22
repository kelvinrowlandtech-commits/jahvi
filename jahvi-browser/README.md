# Jahvi — browser edition

The editing now happens **in the user's browser**. Videos are never uploaded. The server only handles accounts,
credits, payments, and the **"brain"**: which beats to use, what counts as a headshot, how to cut and patch, which
effect goes where. It sends the browser a finished plan and the browser carries it out.

```
jahvi-browser/
  JAHVI/backend/       FastAPI server (no FFmpeg, no queue, no storage)
  JAHVI/engine_src/    source of the browser engine + tests (build writes into backend/engine_dist)
  jahvi-web/           the website (plain HTML / CSS / JavaScript, no build step)
```

## How one export works
1. **Pick videos** — one upload field, one swipeable card per video, each with its own timeline (up to 10).
2. **Find headshots (optional)** — the browser measures small areas of sampled frames (OpenCV.js) and sends raw numbers;
   the **server** applies the secret thresholds and returns timestamps. This holds 2 credits for 30 minutes.
3. **Beat Sync** — the browser measures the song (Meyda: loudness, bass, onset) and sends three small curves
   (~100 KB); the **server** picks the beats. The beat times never go back to the browser.
4. **Generate** — `POST /api/plan` charges 2 credits (or uses the held 2) and returns ONE plan for ONE montage:
   clips from all videos in card order, effect code + numbers, title image, watermark (free users only).
5. **The browser renders it** — Mediabunny decodes/crops, WebGL applies the effect/title/watermark, audio is mixed
   per clip, and the MP4 streams into a file on the device (OPFS, 8 MB chunks). Download or find it later in
   *My videos* (kept 12 hours, deleted automatically).

The browser code that does the measuring/rendering is **not in the public site**. `jahvi-web` only has a tiny loader
(`engine_client.js`); the three engine modules live in `backend/engine_dist/` and are served by
`GET /api/engine/{analyze|detect|export}` to logged-in users only, uncached. It is obfuscated and still readable by
a determined developer with devtools — this makes copying harder, it cannot make it impossible. The valuable part
(all the decisions) never leaves the server.

## Run it
```bash
cd JAHVI/backend
pip install -r requirements.txt
cp .env.example .env        # fill DATABASE_URL, JWT_SECRET, PAYSTACK_SECRET_KEY
python seed_packs.py        # credit packs and prices (re-runnable)
python seed_effects.py      # effects: shader code + numbers (re-runnable)
python seed_songs.py        # song names shown in Beat Sync Lab (re-runnable)
uvicorn main:app --port 8001
```
Serve `jahvi-web/` as static files (e.g. `python -m http.server 5000`). The API address is set in `jahvi-web/url.js`.
Tables and new columns are created automatically on start. `migrations/007_browser_engine.sql` does the same by hand.

Rebuild the engine only if you change `engine_src`: `cd JAHVI/engine_src && npm install && npm run build`
(`READABLE=1 npm run build` skips obfuscation, for debugging).

## The rules that are built in
| Rule | Where |
|---|---|
| Every export costs **2 credits**, on all three pages | `config.EXPORT_COST` |
| Free signup: **4 credits** (2 watermarked exports) | `config.FREE_SIGNUP_CREDITS` |
| Watermark only until the user's **first purchase** | `users.has_purchased`, set in the same step that adds the credits |
| Packs: Starter ₦500 → 20 credits, Creator ₦1,500 → 80, Global shown **$5**, charged **₦7,400** → 300 | `seed_packs.py` (edit freely; stored in `credit_packs`) |
| Everything is **charged in NGN**; USD is display only. Checkout sends only the pack id | `paystack_routes.py` |
| Webhook: signature check + verify API + amount/currency check; credits added once (idempotent) | `paystack_routes.settle` |
| Auto Detect **holds 2 credits for 30 min**; an export in that time uses them, otherwise they are kept | `plan_routes.py`, `detection_holds` |
| A failed export is **refunded once** (max 3 per day per account) | `/api/export/{token}/failed` |
| Signup: up to **3 accounts per device**. A device = two random UUIDs (cookie + localStorage). **No IP, no fingerprinting** | `devices.py`, `signup.py` |
| Patch footage **loops** until a gap is filled (different start each pass), borrows from other videos if one has no clean footage, **never freezes** | `planner.PatchPool` |
| More headshots than beats: used in card order, the rest dropped. Fewer: they cycle | `planner.plan_beatsync` |

## Before you deploy — please read
1. **Rotate your keys.** `JAHVI/backend/.env` is in this package again, at your request, with your real database address,
   JWT secret and Paystack test key. **Do not share or upload this zip**, and never commit `.env` (it is in `.gitignore`).
   Your original zip also had two unrelated scripts, `data.py` and `mobile_data.py`, with API keys written in them. Those
   are **not** in this package. Treat all of those keys as exposed and rotate them before launch.
   `.env` is only for running on your computer. On Railway, set the variables in the dashboard with `STAGE=production`.
2. **Password reset is not implemented on the server.** In your zip `password_reset.py` was an empty file, yet
   `forgot.html` / `reset.html` exist. I left both as they were. That feature still needs to be written.
3. **Cookies need the same site.** Your frontend (Netlify) and API (Railway) are on different domains, so browsers
   treat the login and device cookies as third-party and Safari blocks them. Put both on one domain
   (`www.yourdomain` and `api.yourdomain`), then set `PRODUCTION_BACKEND_URL` in `url.js`.
4. **Mention the device cookie** (`jh_dev`, up to 400 days) in your privacy terms. It is a random id, nothing else.
5. **Check the ₦7,400 price now and then.** Paystack charges 3.9% + ₦100 on international cards and the naira moves.
   The change is one number in `seed_packs.py`.
6. Free fonts are loaded from Google Fonts (as before). The Auto Detect module is ~3.4 MB (gzipped) because OpenCV is
   large. It is only fetched when someone presses *Find headshots*.

## Payments: what to set so credits arrive
1. On Railway set `PAYSTACK_CALLBACK_URL` to your site's top-up page, e.g. `https://your-site.netlify.app/topup.html`.
   (If it is missing on a live server the code now falls back to your https website in `config.py`, never to localhost.)
2. In the Paystack dashboard (Settings → API Keys & Webhooks) put `https://your-api-address/api/payments/webhook` in the
   webhook field. Test mode and live mode have separate fields. With it set, credits are added even if the buyer closes the page.
3. A purchase is also confirmed when the buyer lands on `topup.html?reference=...` while logged in, so the callback address
   must be your real site. Use your live key (`sk_live_`) when you go live.
To recover a test purchase that went to the wrong address: copy the `reference=` value from the address you were sent to,
open `https://your-site/topup.html?reference=THAT_VALUE` while logged in as the same account.

## Changes in this version
- **Faster Auto Detect, same results.** The phone now skips windows whose marker picture is too flat to ever count (the
  server sends a loose floor of 30; the real rule stays secret) and no longer computes the first comparison of each window,
  which is always exactly 100. On your three test videos: 77%, 44% and 53% fewer comparisons, identical timestamps.
  Frames are NOT shrunk. Decoding the video is unchanged, so very long videos on weak phones are still slow.
- **Your original timeline is back**, once per video card: draggable bars that stop at their neighbours, mouse-wheel and
  arrow-key nudging, and the list with - / + buttons, step size (0.5 ... 0.02), time box, jump and delete. Detection
  replaces the bars, as before. The swipe cards, dots, counter, Replace and Delete are kept.
- `timeline.css` is back and linked. (Deleting it had also removed the styling of the Gap mode buttons.)
- The tests refuse to run against a database that is not a local test database (they delete every table).

## What was tested, and what was NOT
Passed here (47 server tests against a real PostgreSQL, 23 JavaScript tests):
- planner rules (headshots land on beats, no gaps, looping patches, card order, borrowing, errors)
- signup limits (cookie / local id / merge / made-up ids / 8 simultaneous signups), credits, holds (also under
  concurrency), refunds, payments (idempotent settle, amount mismatch, webhook signature), watermark rule
- real output of the browser code fed to the server: song curves → beats (tempo and grid match librosa within ~30 ms
  on a test track); OpenCV.js scores match the original `cv2` detector (max difference 0.06 of 100) and the server's
  final timestamps are **identical** to your original detector's on test footage
- audio mixing maths (cut fades, music offset/fade, 44.1↔48 kHz without glitches at buffer joins), frame/sample
  boundaries, title fade, the cards UI (in a simulated browser), the built engine files load and fail cleanly

**Not tested — I cannot run a real phone from here.** The first thing to do is export a short montage on a weak
Android phone (Chrome) and an iPhone (Safari), then a longer one with 3–5 videos:
- the real encode/decode path (Mediabunny + WebCodecs), WebGL drawing, the OPFS file writer, memory on low-RAM phones
- how the effects *look* next to the old FFmpeg versions (they are close, not identical: compare a frame and adjust
  the numbers in `seed_effects.py` / the `effect_presets` table)
- Auto Detect on real recordings: colour conversion in the browser differs slightly from OpenCV's decoder, the
  thresholds are loose enough that it should not matter, but check it on a few of your real matches

## Known differences from the old version
- Beat analysis has no HPSS step (percussive separation). The grid matched in tests; if a song's beats feel off, the
  place to tune is `beat_features.py`.
- Output MP4 has its index at the end (not "fast-start"). It plays everywhere after download.
- No cancel button during an export yet.
- The frame rate of the montage is the first video's (24–60).
- Limits: 10 videos and 3 hours of footage per montage (`config.py`).
- Rate limiting and e-mail verification at signup were left out on purpose (you asked to add them after launch).
