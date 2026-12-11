"""Print one team's projected minutes on one day (before and after the 240-minute trim), each
player's last 8 games, and the minutes actually played.  TEAM=ORL DAY=2026-12-06 python tools/debug_team_minutes.py"""
import os, sys, statistics
from datetime import date, timedelta
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import build_nba as B
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import backtest_minutes as T

TEAM, DAY = os.environ.get("TEAM", "ORL"), date.fromisoformat(os.environ.get("DAY", "2026-12-06"))
season = B.season_for(DAY)
cur_rows, prev_rows, _r, used = B.load_season_data(season, date.today(), T.CACHE, "espn")
cur, prev = B.clean_logs(cur_rows), B.clean_logs(prev_rows)
rows = [g for g in cur if g["team"] == TEAM and g["date"] == DAY.isoformat()]
played = {g["name"]: g["MIN"] for g in rows}
tg = sorted({(g["date"], g["gid"]) for g in cur if g["team"] == TEAM and g["date"] < DAY.isoformat()})
print("team games before:", [d for d, _ in tg[-8:]])
orig = B.fit_minutes
pre = {}
def spy(R):
    for p in R: pre[p["n"]] = p["min"]
    print(f"rotation total before trim: {sum(p['min'] for p in R):.1f} over {len(R)} players")
    orig(R)
T.VARIANTS["old"] = (False, spy)
recent = {g["name"] for g in cur if g["team"] == TEAM and (g["date"], g["gid"]) in set(tg[-5:]) and g["MIN"] > 0}
outs = recent - {n for n, m in played.items() if m > 0}
P = T.minutes_for(cur, prev, TEAM, DAY, outs, set(), "old")
print("outs (recent players who sat):", sorted(outs))
for p in sorted(P, key=lambda p: -p["min"]):
    hist = [(g["date"][5:], int(g["MIN"])) for g in sorted((g for g in cur if g["pid"] == p["pid"] and g["date"] < DAY.isoformat()), key=lambda g: g["date"])[-8:]]
    print(f"{p['n']:24} pre-trim {pre.get(p['n'], p['min']):5.1f}  final {p['min']:5.1f}  actual {played.get(p['n'], 0):5.1f}  last8 {hist}")
