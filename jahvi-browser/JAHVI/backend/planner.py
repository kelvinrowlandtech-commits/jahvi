"""
planner.py  -  THE BRAIN (server only). Pure planning: no database, no video, no FFmpeg.

Input : the videos in card order  [{"duration": s, "stamps": [headshot seconds]}, ...]
Output: one ordered list of clips for ONE montage. Each clip says which video, where to cut,
        how long, and where the effect windows are. The browser only executes the list.

One clip is:  [patch footage] -> [lead-up] -> HEADSHOT -> [TAIL]
Rules shared by all pages (all knobs live in config.py):
  * a clip never starts closer than START_MARGIN to the previous headshot of the same video
  * patch footage is "clean" footage (no headshot nearby) from the same video, nearest-earlier first
  * if the footage runs out, patches LOOP (starting from a different point each pass) until the
    gap is filled; if the video has no clean footage at all, other videos are used. No freeze frames.
  * Beat Sync: every kept beat gets a headshot (card order, cycling), so headshots land on beats.
"""
from dataclasses import dataclass, field

import config


class PlanError(ValueError):
    """A problem the user can understand (shown as-is)."""


@dataclass
class Clip:
    v: int                                     # index of the video (card order)
    src: float                                 # where in that video the clip starts
    dur: float                                 # seconds of footage
    windows: list = field(default_factory=list)  # [(a, b)] effect windows, relative to the clip start


# ----------------------------------------------------------------------------- zones
def subtract(pool, cut_start, cut_end):
    out = []
    for s, e in pool:
        if cut_end <= s or cut_start >= e:
            out.append((s, e))
            continue
        if cut_start > s:
            out.append((s, cut_start))
        if cut_end < e:
            out.append((cut_end, e))
    return out


def clean_zones(stamps, duration=None, margin=None):
    """Footage with no headshot nearby: gaps between stamps shrunk by the margin on each side."""
    margin = config.CLEAN_MARGIN if margin is None else margin
    if not stamps:
        return [(0.0, duration)] if duration and duration >= config.MIN_PATCH else []
    zones = []
    bounds = [(None, stamps[0])] + list(zip(stamps, stamps[1:]))
    if duration:
        bounds.append((stamps[-1], None))
    for a, b in bounds:
        s = 0.0 if a is None else a + margin
        e = duration if b is None else b - margin
        if e is not None and e - s >= config.MIN_PATCH:
            zones.append((s, e))
    return zones


def relaxed_zones(stamps, duration):
    """Normal clean zones; if the video is packed with headshots, shrink the margin step by step."""
    zones = []
    for margin in config.RELAXED_MARGINS:
        zones = clean_zones(stamps, duration, margin)
        if sum(e - s for s, e in zones) >= config.MIN_ZONE_TOTAL:
            break
    return zones


class PatchPool:
    """
    Hands out clean footage for lead-ups that are too short. Nearest-earlier first, from the END of a
    zone backwards. When every zone is used up, a new pass starts at a different point inside each
    zone, so repeats show different moments. It keeps going until the need is filled.
    """
    MAX_PASSES = 60

    def __init__(self, zones):
        self.zones = [(float(s), float(e)) for s, e in zones]
        self.used = [0.0] * len(self.zones)
        self.base = [0.0] * len(self.zones)
        self.pass_no = 0

    def _order(self, ref):
        def key(i):
            zs, ze = self.zones[i]
            return (0, ref - ze) if ze <= ref else (1, zs - ref)
        return sorted(range(len(self.zones)), key=key)

    def _new_pass(self):
        self.pass_no += 1
        self.used = [0.0] * len(self.zones)
        frac = (self.pass_no * 0.382) % 1.0               # a different start point each pass
        self.base = [frac * max(0.0, (e - s) - config.MIN_PATCH) for s, e in self.zones]

    def take(self, need, avoid_start, avoid_end):
        """Returns ([(start, end)...] ascending, seconds still missing)."""
        out, passes = [], 0
        while need > 0.02 and self.zones and passes <= self.MAX_PASSES:
            progress = False
            for zi in self._order(avoid_start):
                if need <= 0.02:
                    break
                zs, ze = self.zones[zi]
                top = ze - self.base[zi] - self.used[zi]
                if top > avoid_start and zs < avoid_end:          # never overlap the clip it belongs to
                    top = min(top, avoid_start)
                minimum = min(config.MIN_PATCH, need)             # the last bit of a gap may be short
                if top - zs < minimum - 1e-9:
                    continue
                take = min(need, top - zs)
                out.append((top - take, top))
                self.used[zi] = ze - self.base[zi] - (top - take)   # everything below the new top counts as used
                need -= take
                progress = True
            if need <= 0.02:
                break
            if not progress:
                passes += 1
                self._new_pass()
                # one more try after the reset; if still nothing, there is no usable footage here
                if passes > 1 and not self._anything_left(avoid_start, avoid_end):
                    break
        return sorted(out), max(need, 0.0)

    def _anything_left(self, avoid_start, avoid_end):
        for zi, (zs, ze) in enumerate(self.zones):
            top = ze - self.base[zi] - self.used[zi]
            if top > avoid_start and zs < avoid_end:
                top = min(top, avoid_start)
            if top - zs >= min(config.MIN_PATCH, 0.05):
                return True
        return False

    def total(self):
        return sum(e - s for s, e in self.zones)


# ----------------------------------------------------------------------------- simple cuts
def _main_segments(stamps, max_gap):
    segs, prev_stamp = [], None
    for stamp in stamps:
        end = stamp + config.TAIL
        if prev_stamp is None:
            start = max(0.0, stamp - max_gap)
        else:
            floor = max(prev_stamp + config.START_MARGIN, segs[-1]["end"])
            start = max(stamp - max_gap, floor)
        lead = stamp - start
        if segs and lead < min(config.MIN_LEAD, max_gap) - 1e-9:
            segs[-1]["end"] = max(segs[-1]["end"], end)
        else:
            segs.append({"stamp": stamp, "start": start, "end": end})
        prev_stamp = stamp
    return segs


def _merge_contiguous(trims):
    merged = []
    for s, e in trims:
        if merged and abs(s - merged[-1][1]) <= config.MERGE_EPS:
            merged[-1] = (merged[-1][0], e)
        else:
            merged.append((s, e))
    return merged


def plan_trims(stamps, max_gap):
    stamps = sorted({round(float(s), 3) for s in stamps})
    if not stamps:
        return []
    return _merge_contiguous([(s["start"], s["end"]) for s in _main_segments(stamps, float(max_gap))])


def clips_from_trims(v, trims, stamps):
    clips = []
    for start, end in trims:
        windows = []
        for stamp in stamps:
            if start <= stamp < end:
                a = stamp - start
                windows.append((a, min(a + config.TAIL, end - start)))
        clips.append(Clip(v=v, src=start, dur=end - start, windows=windows))
    return clips


# ----------------------------------------------------------------------------- beats
def merge_close_beats(beats, min_gap=None):
    min_gap = config.MIN_BEAT_GAP if min_gap is None else min_gap
    kept = []
    for beat in sorted(float(b) for b in beats):
        if not kept or beat - kept[-1] >= min_gap - 1e-9:
            kept.append(beat)
    return kept


def _clean_videos(videos):
    out = []
    for v in videos:
        stamps = sorted({round(float(s), 3) for s in v.get("stamps", [])})
        out.append({"duration": float(v["duration"]), "stamps": stamps})
    return out


def plan_beatsync(videos, beats, max_intro=None, base_index=0):
    """
    videos: [{"duration", "stamps"}] in card order. Beats cycle through ALL headshots in card order
    (extra headshots are simply not used; too few headshots -> they are reused).
    """
    videos = _clean_videos(videos)
    entries = [(vi, k, s) for vi, v in enumerate(videos) for k, s in enumerate(v["stamps"])]
    if not entries:
        raise PlanError("No headshot timestamps were sent.")
    kept = merge_close_beats(beats)
    if not kept:
        raise PlanError("No usable beats were found in that audio.")

    limit = config.MAX_INTRO_SECONDS if max_intro is None else max_intro
    offset = max(0.0, kept[0] - limit)
    times = [b - offset for b in kept]

    pools = [PatchPool(relaxed_zones(v["stamps"], v["duration"])) for v in videos]
    spare_order = sorted(range(len(videos)), key=lambda i: -pools[i].total())
    tail = config.TAIL
    clips, prev_end, used, warnings = [], 0.0, 0, []

    for i, beat in enumerate(times):
        vi, k, stamp = entries[i % len(entries)]
        stamps = videos[vi]["stamps"]
        lead = max(0.0, beat - prev_end)
        floor = 0.0 if k == 0 else max(0.0, stamps[k - 1] + config.START_MARGIN)
        usable = min(lead, max(0.0, stamp - floor))
        main = Clip(v=vi, src=stamp - usable, dur=usable + tail, windows=[(usable, usable + tail)])

        patches, need = [], lead - usable
        if need > 0.02:
            got, need = pools[vi].take(need, main.src, main.src + main.dur)
            patches += [Clip(v=vi, src=a, dur=b - a) for a, b in got]
            for oi in spare_order:                              # this video ran dry: borrow another
                if need <= 0.02:
                    break
                if oi == vi:
                    continue
                got, need = pools[oi].take(need, -1.0, -1.0)
                patches += [Clip(v=oi, src=a, dur=b - a) for a, b in got]
        if need > 0.02:
            warnings.append(f"beat at {beat:.1f}s skipped: no footage to fill the gap before it")
            continue
        clips.extend(patches + [main])
        prev_end = beat + tail
        used += 1

    if not clips:
        raise PlanError("There wasn't enough usable footage to build this edit. Add more footage or marks.")
    return {"clips": clips, "length": prev_end, "music_offset": offset, "beats_used": used,
            "beats_total": len(times), "warnings": warnings}


def plan_exact_gap(videos, gap):
    """Every headshot sits `gap` seconds into its piece, spaced evenly; one video after another."""
    videos = _clean_videos(videos)
    spacing = gap + config.TAIL
    clips, warnings = [], []
    for vi, v in enumerate(videos):
        if not v["stamps"]:
            continue
        slots = [gap + i * spacing for i in range(len(v["stamps"]))]
        plan = plan_beatsync([v], slots, max_intro=gap)
        for c in plan["clips"]:
            c.v = vi
        clips += plan["clips"]
        warnings += plan["warnings"]
    if not clips:
        raise PlanError("Please mark at least one headshot.")
    return {"clips": clips, "warnings": warnings}


def plan_cuts(videos, gap):
    videos = _clean_videos(videos)
    clips = []
    for vi, v in enumerate(videos):
        clips += clips_from_trims(vi, plan_trims(v["stamps"], gap), v["stamps"])
    if not clips:
        raise PlanError("Please mark at least one headshot.")
    return {"clips": clips, "warnings": []}


def plan_whole(videos):
    videos = _clean_videos(videos)
    clips = []
    for vi, v in enumerate(videos):
        clips += clips_from_trims(vi, [(0.0, v["duration"])], v["stamps"])
    return {"clips": clips, "warnings": []}


# ----------------------------------------------------------------------------- final timeline
def finalize(clips):
    """Clip list -> JSON-ready list with each clip's start on the OUTPUT timeline."""
    out, t = [], 0.0
    for c in clips:
        out.append({"v": c.v, "src": round(c.src, 4), "dur": round(c.dur, 4), "out": round(t, 4),
                    "windows": [[round(a, 4), round(b, 4)] for a, b in c.windows]})
        t += c.dur
    return out, t
