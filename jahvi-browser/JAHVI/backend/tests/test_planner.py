import math, sys, os
sys.path.insert(0, os.path.dirname(os.path.dirname(__file__)))
import config, planner
from planner import PatchPool, plan_beatsync, plan_exact_gap, plan_cuts, plan_whole, finalize, PlanError

def vids(*specs):
    return [{"duration": d, "stamps": s} for d, s in specs]

def tiles(plan, times):
    """Every headshot of the main clips must land exactly on its beat (output time)."""
    clips, length = finalize(plan["clips"])
    return clips, length

def test_headshots_land_on_beats():
    v = vids((120.0, [10, 30, 55, 80]))
    beats = [2.0, 4.0, 6.5, 8.0, 12.0, 15.0]
    plan = plan_beatsync(v, beats)
    clips, length = finalize(plan["clips"])
    kept = planner.merge_close_beats(beats)
    offset = plan["music_offset"]
    targets = [b - offset for b in kept]
    # every clip with a window -> its headshot output time = out + window start
    hits = sorted(c["out"] + c["windows"][0][0] for c in clips if c["windows"])
    assert len(hits) == plan["beats_used"] == len(targets)
    for h, t in zip(hits, targets):
        assert abs(h - t) < 1e-3, (h, t)
    assert abs(length - (targets[-1] + config.TAIL)) < 1e-3

def test_no_gaps_and_no_freeze_fields():
    v = vids((200.0, [20, 21.5, 60, 100]))
    plan = plan_beatsync(v, [3, 5, 7, 9, 11, 13, 15, 17, 19, 21])
    clips, length = finalize(plan["clips"])
    t = 0
    for c in clips:
        assert abs(c["out"] - t) < 1e-3
        t += c["dur"]
    assert abs(t - length) < 1e-3
    assert not hasattr(plan["clips"][0], "freeze")

def test_more_headshots_than_beats_uses_card_order():
    v = vids((100.0, [10, 20, 30, 40, 50, 60, 70, 80]), (100.0, [15, 25, 35, 45, 55, 65]))   # 14 headshots
    beats = [2 + 2 * i for i in range(10)]                                                     # 10 beats
    plan = plan_beatsync(v, beats)
    mains = [c for c in plan["clips"] if c.windows]
    assert len(mains) == 10
    # first 8 come from video 0 in order, then 2 from video 1
    assert [c.v for c in mains] == [0] * 8 + [1] * 2
    stamps = [round(c.src + c.windows[0][0], 3) for c in mains]
    assert stamps == [10, 20, 30, 40, 50, 60, 70, 80, 15, 25]

def test_fewer_headshots_than_beats_cycles():
    v = vids((100.0, [10, 40]))
    plan = plan_beatsync(v, [2 + 2 * i for i in range(7)])
    mains = [c for c in plan["clips"] if c.windows]
    stamps = [round(c.src + c.windows[0][0], 3) for c in mains]
    assert stamps == [10, 40, 10, 40, 10, 40, 10]

def test_patches_loop_until_gap_filled():
    # tiny clean zone, long gaps needed -> must loop, never freeze, never short
    v = vids((40.0, [10, 20]))
    beats = [4 + 6 * i for i in range(12)]
    plan = plan_beatsync(v, beats)
    clips, length = finalize(plan["clips"])
    assert plan["beats_used"] == 12
    for c in plan["clips"]:
        assert c.src >= -1e-9 and c.src + c.dur <= 40.0 + 1e-6
    t = 0
    for c in clips:
        assert abs(c["out"] - t) < 1e-3; t += c["dur"]

def test_patches_stay_clean():
    v = vids((300.0, [50, 52, 120, 200]))
    plan = plan_beatsync(v, [3 + 3 * i for i in range(30)])
    stamps = v[0]["stamps"]
    for c in plan["clips"]:
        if c.windows:
            continue
        for s in stamps:   # a patch never contains a headshot instant
            assert not (c.src < s < c.src + c.dur), (c.src, c.dur, s)

def test_patch_variety_on_repeat():
    pool = PatchPool([(0.0, 5.0)])
    first, m1 = pool.take(4.0, 100, 100)
    second, m2 = pool.take(4.0, 100, 100)
    assert m1 == 0 and m2 == 0
    assert first != second               # a repeat must not show the exact same seconds

def test_borrow_from_other_video_when_dry():
    # video 0 is packed with headshots (no clean footage even relaxed), video 1 has none
    packed = [round(0.2 + 0.3 * i, 2) for i in range(99)]      # headshots all over the 30 s video
    v = vids((30.0, packed), (120.0, []))
    plan = plan_beatsync(v, [10 + 3 * i for i in range(5)])
    assert any(c.v == 1 for c in plan["clips"] if not c.windows)

def test_skip_when_no_footage_anywhere():
    packed = [round(0.2 + 0.3 * i, 2) for i in range(99)]
    v = vids((30.0, packed))
    try:
        plan_beatsync(v, [20 + 3 * i for i in range(5)])
        assert False, "should not invent footage"
    except PlanError:
        pass

def test_exact_gap_two_videos():
    v = vids((60.0, [10, 30]), (60.0, [5, 25, 45]))
    plan = plan_exact_gap(v, 3.0)
    clips, length = finalize(plan["clips"])
    assert sorted({c["v"] for c in clips}) == [0, 1]
    assert sum(1 for c in clips if c["windows"]) == 5
    t = 0
    for c in clips:
        assert abs(c["out"] - t) < 1e-3; t += c["dur"]

def test_cuts_and_whole():
    v = vids((60.0, [10, 40]), (30.0, [12]))
    cuts = plan_cuts(v, 3.0)
    assert [c.v for c in cuts["clips"]] == [0, 0, 1]
    whole = plan_whole(v)
    assert [round(c.dur) for c in whole["clips"]] == [60, 30]
    assert all(c.windows for c in whole["clips"])

def test_cuts_never_overlap_previous_headshot():
    v = vids((100.0, [10, 11.2, 11.9, 40]))
    clips = plan_cuts(v, 5.0)["clips"]
    last = -1
    for c in clips:
        assert c.src >= last - 1e-6
        last = c.src + c.dur

def test_errors():
    for bad in (lambda: plan_beatsync(vids((10.0, [])), [1, 2]),
                lambda: plan_beatsync(vids((10.0, [3])), [])):
        try:
            bad(); assert False
        except PlanError:
            pass
