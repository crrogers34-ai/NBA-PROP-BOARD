"""Backtest projected minutes against the minutes players actually played.

For every past slate day D it rebuilds each team's minutes from box scores before D, the way
build_nba.project_players does (variant "old"), plus candidate fixes, and compares them with
the minutes actually played on D. Players who didn't play on D but played in one of the team's
last 5 games count as Out (production gets this from the injury report).

Run on GitHub Actions (it needs the ESPN box score cache):  python tools/backtest_minutes.py
Writes backtest_minutes.json and prints a summary.
"""
import json
import math
import os
import statistics
import sys
from collections import defaultdict
from datetime import date, timedelta

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import build_nba as B  # noqa: E402

START, LAST = date(2026, 11, 10), date.today() - timedelta(days=1)
CACHE = os.environ.get("NBA_CACHE", ".nba_cache")


def play_rate(pid, team, team_gids, played_gids):
    """Share of the team's last 10 games he played, counted from his first game in that window
    and ignoring absence streaks of 3+ games (usually an injury, not a coach's decision)."""
    last = team_gids[-10:]
    seq = [g in played_gids for g in last]
    if True in seq:
        seq = seq[seq.index(True):]
    out, run = [], []
    for s in seq + [True]:
        if s:
            if 0 < len(run) < 3:
                out += run
            run = []
            out.append(True)
        else:
            run.append(False)
    out = out[:-1]
    return (sum(out) / len(out)) if out else 1.0


def fit_old(R):
    B.fit_minutes(R)


def fit_prop(R):
    """Scale every rotation player by the same factor, capped at MAX_MINUTES."""
    for _ in range(12):
        tot = sum(p["min"] for p in R)
        if abs(tot - B.TEAM_MINUTES) < 0.5 or tot <= 0:
            return
        free = [p for p in R if p["min"] < B.MAX_MINUTES or tot > B.TEAM_MINUTES]
        fs = sum(p["min"] for p in free)
        f = (fs - (tot - B.TEAM_MINUTES)) / fs
        for p in free:
            p["min"] = min(B.MAX_MINUTES, p["min"] * f)


def fit_bench_share(R):
    """Too many minutes: cut in proportion to minutes (not to room under 36), but starters lose
    half as much. Too few: as before."""
    for _ in range(12):
        tot = sum(p["min"] for p in R)
        gap = tot - B.TEAM_MINUTES
        if abs(gap) < 0.5:
            return
        if gap > 0:
            w = {id(p): p["min"] * (0.5 if p.get("start") else 1.0) for p in R}
            W = sum(w.values())
            for p in R:
                p["min"] = max(0.0, p["min"] - gap * w[id(p)] / W)
        else:
            B.fit_minutes(R)
            return


def fit_capped(R):
    """Too many minutes: cut in proportion to minutes, but no player loses more than 20% of his
    projection; whatever is left comes off the lowest-minute players. Too few: as before."""
    for _ in range(20):
        tot = sum(p["min"] for p in R)
        gap = tot - B.TEAM_MINUTES
        if abs(gap) < 0.5:
            return
        if gap < 0:
            B.fit_minutes(R)
            return
        for p in R:
            p.setdefault("_m0", p["min"])
        room = {id(p): max(0.0, p["min"] - 0.8 * p["_m0"]) for p in R}
        W = sum(room.values())
        if W <= 0.5:
            # everyone at the cap: drop the rest from the lowest-minute players
            for p in sorted(R, key=lambda p: p["min"]):
                take = min(p["min"], gap)
                p["min"] -= take
                gap -= take
                if gap <= 0:
                    return
            return
        for p in R:
            p["min"] -= min(room[id(p)], gap * room[id(p)] / W)


OPTS = {}   # variant -> {"decay": minutes decay, "ret": cap players just back from injury}

VARIANTS = {
    # name: (use play rate, fit function)
    "old": (False, fit_old),
    "play_rate": (True, fit_old),
    "play_rate+prop_fit": (True, fit_prop),
    "prop_fit": (False, fit_prop),
    "play_rate+bench_share": (True, fit_bench_share),
    "return_cap": (False, fit_old),
    "return_cap+play_rate": (True, fit_old),
    "return_cap+role_drop": (False, fit_old),
    "return_cap+role_drop+play_rate": (True, fit_old),
}
OPTS.update({"return_cap": {"ret": True}, "return_cap+play_rate": {"ret": True},
             "return_cap+role_drop": {"ret": True, "drop": True},
             "return_cap+role_drop+play_rate": {"ret": True, "drop": True}})
for _v in ("prop_fit", "play_rate+prop_fit", "play_rate+bench_share"):
    VARIANTS.pop(_v)


def minutes_for(cur_logs, prev_logs, team, D, outs_names, starters, variant):
    """Projected minutes for one team on day D, following project_players' minutes steps."""
    use_pr, fit = VARIANTS[variant]
    before = [g for g in cur_logs if g["date"] < D.isoformat()]
    tg = sorted({(g["date"], g["gid"]) for g in before if g["team"] == team})
    team_gids = [x[1] for x in tg]
    team_last = tg[-1][0] if tg else ""
    by_cur, by_prev = defaultdict(list), defaultdict(list)
    for g in before:
        if g["MIN"] > 0:
            by_cur[g["pid"]].append(g)
    for g in prev_logs:
        if g["MIN"] > 0:
            by_prev[g["pid"]].append(g)
    last_team = {}
    for g in sorted(before, key=lambda g: g["date"]):
        last_team[g["pid"]] = g["team"]
    P, outs = [], []
    for pid, t in last_team.items():
        if t != team:
            continue
        cur = sorted([g for g in by_cur.get(pid, []) if g["team"] == team] or by_cur.get(pid, []),
                     key=lambda g: g["date"], reverse=True)
        prev = sorted(by_prev.get(pid, []), key=lambda g: g["date"], reverse=True)
        if not cur:
            continue
        name = cur[0]["name"]
        n = len(cur)
        gap = (D - date.fromisoformat(cur[0]["date"])).days
        team_gap = (D - date.fromisoformat(team_last)).days if team_last else 0
        if gap - team_gap > B.STALE_DAYS:
            continue
        moved = bool(prev) and prev[0]["team"] != team
        k_min = B.MIN_PRIOR_K / 2 if moved else B.MIN_PRIOR_K
        o = OPTS.get(variant, {})
        ws = [o.get("decay", B.DECAY) ** k for k in range(B.RECENT_N)]
        rc = cur[:B.RECENT_N]
        min_cur = B.wavg([g["MIN"] for g in rc], ws)
        pr_ = prev[:25]
        min_prev = statistics.fmean(g["MIN"] for g in pr_) if pr_ else 0.0
        mins = (n / (n + k_min)) * min_cur + (1 - n / (n + k_min)) * min_prev if prev else min_cur
        if n >= 4:
            avg3 = statistics.fmean(g["MIN"] for g in cur[1:4])
            if avg3 >= 8:
                ch = cur[0]["MIN"] / avg3 - 1
                mins *= 1 + max(-B.ROLE_CAP, min(B.ROLE_CAP, 0.3 * ch))
        if o.get("drop") and n >= 6:
            # role collapse: his last 3 games average under 60% of the projection -> meet halfway
            l3 = statistics.fmean(g["MIN"] for g in cur[:3])
            if l3 < 0.6 * mins:
                mins = 0.5 * mins + 0.5 * l3
        if o.get("ret"):
            # Just back from a long absence (5+ team games missed): until he has 4 games back,
            # project at most 1.3x his average since returning.
            back = 99
            for i, g in enumerate(cur):
                lo = cur[i + 1]["date"] if i + 1 < len(cur) else ""
                if sum(1 for dd, _g in tg if lo < dd < g["date"]) >= 5:
                    back = i + 1
                    break
            if back <= 3:
                mins = min(mins, 1.3 * statistics.fmean(g["MIN"] for g in cur[:back]))
        pos = B.pos_group(next((g.get("POS") for g in cur + prev if g.get("POS")), ""))
        if name in outs_names:
            outs.append({"t": team, "n": name, "min": mins, "pos": pos})
            continue
        pr = play_rate(pid, team, team_gids, {g["gid"] for g in cur}) if use_pr else 1.0
        P.append({"pid": pid, "n": name, "t": team, "min": mins * pr, "pos": pos, "pr": pr,
                  "role_min": max(mins, 0.8 * min_prev), "start": name in starters})
    B.give_out_minutes(P, outs)
    R = [p for p in P if p["min"] >= B.ROTATION_MIN]
    fit(R)
    return P


def main():
    season = B.season_for(LAST)
    cur_rows, prev_rows, _roster, used = B.load_season_data(season, LAST + timedelta(days=1), CACHE, "espn")
    cur, prev = B.clean_logs(cur_rows), B.clean_logs(prev_rows)
    print(f"{len(cur)} player-games this season ({used})")
    games = defaultdict(list)
    for g in cur:
        games[(g["date"], g["gid"], g["team"])].append(g)
    res = defaultdict(list)
    detail = []
    D = START
    while D <= LAST:
        day = [(k, v) for k, v in games.items() if k[0] == D.isoformat()]
        for (d, gid, team), rows in day:
            played = {g["name"]: g for g in rows if g["MIN"] > 0}
            tg = sorted({(g["date"], g["gid"]) for g in cur if g["team"] == team and g["date"] < d})[-5:]
            recent = {g["name"] for g in cur if g["team"] == team and (g["date"], g["gid"]) in set(tg) and g["MIN"] > 0}
            outs = recent - set(played)
            starters = {g["name"] for g in rows if g.get("START")}   # actual starters, for grouping results only
            own = {}
            for g in cur:   # starters as production sees them: started the last game he played
                if g["team"] == team and g["date"] < d and g["MIN"] > 0 and g.get("START") is not None:
                    if g["date"] > own.get(g["name"], ("", False))[0]:
                        own[g["name"]] = (g["date"], bool(g["START"]))
            pre_starters = {k for k, v in own.items() if v[1]}
            pos_of = {g["name"]: B.pos_group(g.get("POS")) for g in cur if g["team"] == team}
            big_out = any(pos_of.get(o) in ("C", "F") for o in outs)
            for v in VARIANTS:
                P = minutes_for(cur, prev, team, D, outs, pre_starters, v)
                for p in P:
                    a = played.get(p["n"])
                    if not a:
                        continue
                    err = p["min"] - a["MIN"]
                    recent5 = [g["MIN"] for g in sorted((g for g in cur if g["pid"] == p["pid"] and g["date"] < d and g["MIN"] > 0), key=lambda g: g["date"])[-5:]]
                    r5 = statistics.fmean(recent5) if recent5 else 0
                    tier = "starter" if p["n"] in pre_starters else ("bench 15+ recent" if r5 >= 15 else "bench <15 recent")
                    res[(v, "all")].append(err)
                    res[(v, tier)].append(err)
                    if p["pos"] in ("C", "F") and p["n"] not in pre_starters and big_out:
                        res[(v, "bench F/C, teammate out")].append(err)
                    if v == "old" or v == "play_rate":
                        if p["n"] == "Goga Bitadze" and d >= "2026-12-01":
                            detail.append({"d": d, "v": v, "proj": round(p["min"], 1), "actual": a["MIN"],
                                           "pr": round(p.get("pr", 1), 2), "outs": sorted(outs)})
        D += timedelta(days=1)
    out = {}
    tiers = ["all", "starter", "bench 15+ recent", "bench <15 recent", "bench F/C, teammate out"]
    print(f"{'variant':24} " + " ".join(f"{t:>26}" for t in tiers))
    for v in VARIANTS:
        row = {}
        cells = []
        for t in tiers:
            e = res[(v, t)]
            if not e:
                cells.append(f"{'-':>26}")
                continue
            mae, bias = statistics.fmean(abs(x) for x in e), statistics.fmean(e)
            row[t] = {"n": len(e), "mae": round(mae, 2), "bias": round(bias, 2)}
            cells.append(f"{'MAE ' + format(mae, '.2f') + ' bias ' + format(bias, '+.2f') + ' n' + str(len(e)):>26}")
        out[v] = row
        print(f"{v:24} " + " ".join(cells))
    for x in detail:
        print("Goga", x)
    with open("backtest_minutes.json", "w") as f:
        json.dump({"summary": out, "goga": detail}, f, indent=1)


if __name__ == "__main__":
    main()
