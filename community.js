// Community: members post props from the board, picks are graded from real box scores, and a leaderboard ranks everyone.
// Ported from Off Tackle. Storage is a Cloudflare D1 database bound as DB (created automatically on deploy). Identity is
// the Whop user id from the login session. Notes and comments are short, link-free and filtered.
// NBA slates are days, not weeks: the "week" column holds the slate date as a number (20261225).
// Props are checked and graded against community.json (the last few days of props_log.json, written by the board run).
import { getSession, enforcing } from "./functions/_lib.js";

const MARKETS = ["Points", "Rebounds", "Assists", "3PM", "PRA"];
const BOOKS = ["DK", "FD", "MGM", "CZR"];
const MAX_PER_DAY = 40;
const MIN_GRADED = 5;      // picks before someone appears on the leaderboard
const NOLINK = /https?:|www\.|\w\.(com|net|org|io|co|gg|ly|me|xyz)\b|t\.me|@\w+\.\w/i;
const MAX_COMMENTS = 30, HIDE_AT = 3;
const BAD = /fuck|shit|cunt|nigg|fag|rape|nazi|hitler|admin|pickandroll|support|mod\b/i;
const H = { "content-type": "application/json; charset=utf-8", "cache-control": "private, no-store" };
const out = (o, status = 200, extra) => new Response(JSON.stringify(o), { status, headers: extra ? { ...H, ...extra } : H });

let READY = false;
async function init(db) {
  if (READY) return;
  await db.batch([
    db.prepare("CREATE TABLE IF NOT EXISTS users (sub TEXT PRIMARY KEY, handle TEXT NOT NULL UNIQUE COLLATE NOCASE, created INTEGER NOT NULL)"),
    db.prepare("CREATE TABLE IF NOT EXISTS picks (id INTEGER PRIMARY KEY AUTOINCREMENT, sub TEXT NOT NULL, week INTEGER NOT NULL, " +
      "player TEXT NOT NULL, team TEXT, market TEXT NOT NULL, side TEXT NOT NULL, line REAL NOT NULL, odds INTEGER NOT NULL, bk TEXT NOT NULL, " +
      "kick INTEGER NOT NULL, posted INTEGER NOT NULL, result TEXT, actual REAL, UNIQUE(sub, week, player, market))"),
    db.prepare("CREATE INDEX IF NOT EXISTS picks_sub ON picks(sub)"),
    db.prepare("CREATE INDEX IF NOT EXISTS picks_open ON picks(result, kick)"),
    db.prepare("CREATE TABLE IF NOT EXISTS comments (id INTEGER PRIMARY KEY AUTOINCREMENT, pick_id INTEGER NOT NULL, sub TEXT NOT NULL, body TEXT NOT NULL, created INTEGER NOT NULL)"),
    db.prepare("CREATE INDEX IF NOT EXISTS comments_pick ON comments(pick_id)"),
    db.prepare("CREATE TABLE IF NOT EXISTS parlays (id INTEGER PRIMARY KEY AUTOINCREMENT, sub TEXT NOT NULL, week INTEGER NOT NULL, bk TEXT NOT NULL, " +
      "legs TEXT NOT NULL, odds INTEGER NOT NULL, dec REAL NOT NULL, kick INTEGER NOT NULL, last_kick INTEGER NOT NULL, posted INTEGER NOT NULL, " +
      "result TEXT, final REAL, note TEXT, parent INTEGER)"),
    db.prepare("CREATE INDEX IF NOT EXISTS parlays_sub ON parlays(sub)"),
    db.prepare("CREATE INDEX IF NOT EXISTS parlays_parent ON parlays(parent)"),
    db.prepare("CREATE TABLE IF NOT EXISTS reports (cid INTEGER NOT NULL, sub TEXT NOT NULL, PRIMARY KEY (cid, sub))"),
  ]);
  // Tails and fades are picks of their own that point back at the post they copied (parent) and say which (kind).
  const cols = (await db.prepare("PRAGMA table_info(picks)").all()).results.map((c) => c.name);
  if (!cols.includes("parent")) await db.prepare("ALTER TABLE picks ADD COLUMN parent INTEGER").run();
  if (!cols.includes("note")) await db.prepare("ALTER TABLE picks ADD COLUMN note TEXT").run();
  if (!cols.includes("kind")) await db.prepare("ALTER TABLE picks ADD COLUMN kind TEXT").run();
  await db.prepare("CREATE INDEX IF NOT EXISTS picks_parent ON picks(parent)").run();
  READY = true;
}

const profit = (odds) => (odds > 0 ? odds / 100 : 100 / -odds);   // units won on a 1 unit win

// Slate date as a number (20261225) <-> the "2026-12-25" used in props_log ids.
const dstr = (w) => { const t = String(w); return t.slice(0, 4) + "-" + t.slice(4, 6) + "-" + t.slice(6, 8); };
// community.json: { props: { "2026-12-25|Name|Points": [line, kick, team, actual or null, void 0/1] } } for recent slates.
async function loadProps(env, origin) {
  try { const r = await env.ASSETS.fetch(new Request(origin + "/community.json")); return r.ok ? await r.json() : null; } catch (e) { return null; }
}
// A leg's result once the box score is in. Void when he did not play, or the slate has aged out of the file ungraded.
function legResult(C, week, name, market, side, line) {
  const e = C.props[`${dstr(week)}|${name}|${market}`];
  if (e && e[3] != null) { const v = e[3]; return { res: v === line ? "push" : (side === "Over" ? v > line : v < line) ? "win" : "loss", v }; }
  if (e && e[4]) return { res: "void", v: null };
  if (!e && C.oldest && dstr(week) < C.oldest) return { res: "void", v: null };
  return null;
}
async function grade(env, db, origin) {
  const now = Date.now();
  const open = await db.prepare("SELECT id, week, player, market, side, line, kick FROM picks WHERE result IS NULL AND kick < ? LIMIT 400").bind(now - 3.5 * 3600e3).all();
  const op = await db.prepare("SELECT id, week, legs FROM parlays WHERE result IS NULL AND kick < ? LIMIT 200").bind(now - 3.5 * 3600e3).all();
  if (!open.results.length && !op.results.length) return;
  const A = await loadProps(env, origin);
  if (!A || !A.props) return;
  const st = [];
  for (const p of open.results) {
    const g = legResult(A, p.week, p.player, p.market, p.side, p.line);
    if (g) st.push(db.prepare("UPDATE picks SET result = ?, actual = ? WHERE id = ? AND result IS NULL").bind(g.res, g.v, p.id));
  }
  for (const p of op.results) {
    const legs = JSON.parse(p.legs);
    for (const l of legs) {
      if (l.res || l.kick > now - 3.5 * 3600e3) continue;
      const g = legResult(A, p.week, l.n, l.m, l.side, l.line);
      if (g) { l.res = g.res; l.v = g.v; }
    }
    const lost = legs.some((l) => l.res === "loss"), pending = legs.some((l) => !l.res);
    if (!lost && pending) { st.push(db.prepare("UPDATE parlays SET legs = ? WHERE id = ? AND result IS NULL").bind(JSON.stringify(legs), p.id)); continue; }
    const live = legs.filter((l) => l.res === "win");
    const fin = live.reduce((a, l) => a * decOf(l.odds), 1);
    const res = lost ? "loss" : live.length ? "win" : "push";
    st.push(db.prepare("UPDATE parlays SET legs = ?, result = ?, final = ? WHERE id = ? AND result IS NULL").bind(JSON.stringify(legs), res, lost ? 0 : live.length ? fin : 1, p.id));
  }
  if (st.length) await db.batch(st);
}
const decOf = (o) => (o > 0 ? 1 + o / 100 : 1 + 100 / -o);
const amerOf = (d) => (d >= 2 ? Math.round((d - 1) * 100) : -Math.round(100 / (d - 1)));

function tally(rows) {
  let w = 0, l = 0, p = 0, units = 0;
  for (const r of rows) {
    if (r.result === "win") { w++; units += profit(r.odds); } else if (r.result === "loss") { l++; units -= 1; } else if (r.result === "push") p++;
  }
  const n = w + l;
  return { w, l, p, n, units: Math.round(units * 100) / 100, roi: n ? Math.round((units / n) * 1000) / 10 : 0, pct: n ? Math.round((w / n) * 1000) / 10 : 0 };
}

// The price for the other side of a post's line, from the live board: the same book if it still has that line, else the best one.
async function opposite(env, origin, post) {
  let board;
  try { const r = await env.ASSETS.fetch(new Request(origin + "/board.json")); board = r.ok ? await r.json() : null; } catch (e) { board = null; }
  const p = board && (board.props || []).find((x) => x.n === post.player && x.m === post.market);
  if (!p) return null;
  const key = post.side === "Over" ? "un" : "ov";
  const at = (p.books || []).filter((x) => x.line === post.line && x[key] != null);
  if (!at.length) return null;
  const same = at.find((x) => x.bk === post.bk);
  const best = same || at.reduce((a, c) => (c[key] > a[key] ? c : a));
  const o = best[key];
  return { odds: o > -100 && o < 100 ? -100 : o, bk: best.bk };
}

async function propOk(env, origin, b) {
  const C = await loadProps(env, origin);
  const e = C && C.props && C.props[`${dstr(b.w)}|${b.n}|${b.m}`];
  if (!e || Math.abs(e[0] - b.l) > Math.max(2, 0.08 * e[0])) return null;
  const kick = Date.parse(e[1]);
  return { team: e[2], kick: isFinite(kick) ? kick : 0 };
}

export async function community(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api\/c\//, "");
  if (!enforcing(env)) return out({ error: "setup", message: "The community opens when member logins go live. Check back soon." }, 503);
  if (!env.DB) return out({ error: "setup", message: "The community is being set up." }, 503);
  try { await init(env.DB); } catch (e) { return out({ error: "setup", message: "The community database is not ready yet." }, 503); }
  const db = env.DB, s = await getSession(request, env);
  const cookie = s.cookie ? { "set-cookie": s.cookie } : undefined;
  const me = s.loggedIn ? await db.prepare("SELECT handle FROM users WHERE sub = ?").bind(s.sub).first() : null;
  const member = !!s.member;
  const reply = (o, st = 200) => out(o, st, cookie);

  if (request.method === "GET" && path === "me") return reply({ loggedIn: s.loggedIn, member, handle: me ? me.handle : null });

  if (request.method === "GET" && path === "leaderboard") {
    await grade(env, db, url.origin);
    const per = url.searchParams.get("p") || "season";
    const wk = parseInt(url.searchParams.get("w"), 10);
    let where = "result IN ('win','loss','push')", args = [];
    if (per === "day" && wk) { where += " AND week = ?"; args.push(wk); }
    else if (per === "30d") { where += " AND kick > ?"; args.push(Date.now() - 30 * 864e5); }
    const rows = (await db.prepare(`SELECT p.sub, u.handle, p.odds, p.result, p.kick FROM picks p JOIN users u ON u.sub = p.sub WHERE ${where.replace(/result|week|kick/g, (m) => "p." + m)}`).bind(...args).all()).results;
    const by = {};
    for (const r of rows) (by[r.handle] = by[r.handle] || []).push(r);
    let list = Object.keys(by).map((h) => {
      const g = by[h].sort((a, b) => b.kick - a.kick), t = tally(g);
      return { handle: h, ...t, last10: tally(g.slice(0, 10)).w + "-" + tally(g.slice(0, 10)).l };
    }).filter((x) => x.n >= (per === "day" ? 1 : MIN_GRADED));
    list.sort((a, b) => b.units - a.units || b.pct - a.pct);
    list = list.slice(0, member ? 100 : 10);
    return reply({ period: per, min: per === "day" ? 1 : MIN_GRADED, teaser: !member, list });
  }

  if (request.method === "GET" && path === "profile") {
    await grade(env, db, url.origin);
    const h = (url.searchParams.get("h") || "").slice(0, 24);
    const u = await db.prepare("SELECT sub, handle FROM users WHERE handle = ?").bind(h).first();
    if (!u) return reply({ error: "No such user" }, 404);
    const all = (await db.prepare("SELECT * FROM picks WHERE sub = ? ORDER BY kick DESC LIMIT 300").bind(u.sub).all()).results;
    const body = { handle: u.handle, record: tally(all), pending: all.filter((r) => !r.result).length, you: !!(me && me.handle === u.handle) };
    if (member) body.picks = all.slice(0, 60).map(pub);
    return reply(body);
  }

  if (request.method === "GET" && (path === "feed" || path === "recent")) {
    if (!member) return reply({ error: "members only" }, 401);
    await grade(env, db, url.origin);
    const before = parseInt(url.searchParams.get("before"), 10) || 9e15, who = (url.searchParams.get("h") || "").slice(0, 24);
    const q = `SELECT p.*, u.handle,
      (SELECT COUNT(*) FROM picks c WHERE c.parent = p.id AND c.kind = 'tail') AS tails,
      (SELECT COUNT(*) FROM picks c WHERE c.parent = p.id AND c.kind = 'fade') AS fades,
      (SELECT COUNT(*) FROM picks c WHERE c.parent = p.id AND c.kind = 'tail' AND c.result = 'win') AS tw,
      (SELECT COUNT(*) FROM picks c WHERE c.parent = p.id AND c.kind = 'tail' AND c.result = 'loss') AS tl,
      (SELECT COUNT(*) FROM picks c WHERE c.parent = p.id AND c.kind = 'fade' AND c.result = 'win') AS fw,
      (SELECT COUNT(*) FROM picks c WHERE c.parent = p.id AND c.kind = 'fade' AND c.result = 'loss') AS fl,
      (SELECT COUNT(*) FROM comments m WHERE m.pick_id = p.id AND (SELECT COUNT(*) FROM reports r WHERE r.cid = m.id) < ${HIDE_AT}) AS cmts,
      (SELECT c.kind FROM picks c WHERE c.parent = p.id AND c.sub = ?) AS mine
      FROM picks p JOIN users u ON u.sub = p.sub WHERE p.parent IS NULL AND p.posted < ? ${who ? "AND u.handle = ?" : ""} ORDER BY p.posted DESC LIMIT 25`;
    const rows = (await db.prepare(q).bind(...(who ? [s.sub, before, who] : [s.sub, before])).all()).results;
    const items = rows.map((r) => ({ ...pub(r), handle: r.handle, posted: r.posted, you: r.sub === s.sub, tails: r.tails, fades: r.fades,
      tw: r.tw, tl: r.tl, fw: r.fw, fl: r.fl, cmts: r.cmts, mine: r.mine }));
    if (!who) {
      const pq = `SELECT p.*, u.handle,
        (SELECT COUNT(*) FROM parlays c WHERE c.parent = p.id) AS tails,
        (SELECT COUNT(*) FROM parlays c WHERE c.parent = p.id AND c.result = 'win') AS tw,
        (SELECT COUNT(*) FROM parlays c WHERE c.parent = p.id AND c.result = 'loss') AS tl,
        (SELECT COUNT(*) FROM comments m WHERE m.pick_id = -p.id AND (SELECT COUNT(*) FROM reports r WHERE r.cid = m.id) < ${HIDE_AT}) AS cmts,
        (SELECT COUNT(*) FROM parlays c WHERE c.parent = p.id AND c.sub = ?) AS mine
        FROM parlays p JOIN users u ON u.sub = p.sub WHERE p.parent IS NULL AND p.posted < ? ORDER BY p.posted DESC LIMIT 25`;
      for (const r of (await db.prepare(pq).bind(s.sub, before).all()).results)
        items.push({ type: "parlay", id: -r.id, week: r.week, bk: r.bk, odds: r.odds, kick: r.kick, result: r.result, note: r.note || null, handle: r.handle, posted: r.posted,
          you: r.sub === s.sub, legs: JSON.parse(r.legs), tails: r.tails, tw: r.tw, tl: r.tl, cmts: r.cmts, mine: r.mine ? "tail" : null });
      items.sort((a, b) => b.posted - a.posted);
    }
    return reply({ picks: items.slice(0, 25) });
  }

  if (request.method === "GET" && path === "comments") {
    if (!member) return reply({ error: "members only" }, 401);
    const id = parseInt(url.searchParams.get("id"), 10) || 0;
    const rows = (await db.prepare(`SELECT m.id, m.body, m.created, m.sub, u.handle, (SELECT COUNT(*) FROM reports r WHERE r.cid = m.id) AS rep
      FROM comments m JOIN users u ON u.sub = m.sub WHERE m.pick_id = ? ORDER BY m.id ASC LIMIT 200`).bind(id).all()).results;
    return reply({ comments: rows.filter((r) => r.rep < HIDE_AT).map((r) => ({ id: r.id, body: r.body, created: r.created, handle: r.handle, you: r.sub === s.sub })) });
  }

  if (request.method === "GET" && path === "mine") {
    if (!s.loggedIn || !me) return reply({ picks: [], record: tally([]) });
    await grade(env, db, url.origin);
    const rows = (await db.prepare("SELECT * FROM picks WHERE sub = ? ORDER BY posted DESC LIMIT 100").bind(s.sub).all()).results;
    const pl = (await db.prepare("SELECT * FROM parlays WHERE sub = ? ORDER BY posted DESC LIMIT 50").bind(s.sub).all()).results;
    return reply({ picks: rows.map(pub), record: tally(rows), parlays: pl.map(pubParlay) });
  }

  if (request.method !== "POST") return reply({ error: "Not found" }, 404);
  if (!s.loggedIn) return reply({ error: "login" }, 401);
  if (!member) return reply({ error: "members only" }, 403);
  let b; try { b = await request.json(); } catch (e) { return reply({ error: "Bad request" }, 400); }

  if (path === "handle") {
    const h = String(b.handle || "").trim();
    if (!/^[A-Za-z0-9_]{3,20}$/.test(h)) return reply({ error: "Use 3 to 20 letters, numbers or underscores." }, 400);
    if (BAD.test(h)) return reply({ error: "That name isn't available." }, 400);
    try {
      if (me) await db.prepare("UPDATE users SET handle = ? WHERE sub = ?").bind(h, s.sub).run();
      else await db.prepare("INSERT INTO users (sub, handle, created) VALUES (?, ?, ?)").bind(s.sub, h, Date.now()).run();
    } catch (e) { return reply({ error: "That name is taken." }, 409); }
    return reply({ handle: h });
  }

  if (!me) return reply({ error: "handle" }, 409);

  if (path === "pick") {
    const w = parseInt(b.w, 10), n = String(b.n || "").slice(0, 60), m = String(b.m || ""), side = b.s, line = parseFloat(b.l), odds = parseInt(b.o, 10), bk = String(b.b || "");
    if (!w || !MARKETS.includes(m) || !["Over", "Under"].includes(side) || !BOOKS.includes(bk) || !isFinite(line) || !isFinite(odds) || Math.abs(odds) < 100 || Math.abs(odds) > 2000)
      return reply({ error: "That pick isn't valid." }, 400);
    const note = String(b.note || "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
    if (note.length > 200) return reply({ error: "Notes are up to 200 characters." }, 400);
    if (note && NOLINK.test(note)) return reply({ error: "Links aren't allowed in notes." }, 400);
    if (note && BAD.test(note.replace(/\s/g, ""))) return reply({ error: "That note isn't allowed." }, 400);
    const ok = await propOk(env, url.origin, { w, n, m, l: line });
    if (!ok) return reply({ error: "That prop isn't on the board." }, 400);
    if (!ok.kick || Date.now() >= ok.kick) return reply({ error: "That game has started." }, 400);
    const day = await db.prepare("SELECT COUNT(*) c FROM picks WHERE sub = ? AND posted > ?").bind(s.sub, Date.now() - 864e5).first();
    if (day.c >= MAX_PER_DAY) return reply({ error: "That's the daily limit for picks." }, 429);
    try {
      await db.prepare("INSERT INTO picks (sub, week, player, team, market, side, line, odds, bk, kick, posted, note) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
        .bind(s.sub, w, n, ok.team, m, side, line, odds, bk, ok.kick, Date.now(), note || null).run();
    } catch (e) { return reply({ error: "You already picked that prop." }, 409); }
    return reply({ ok: true });
  }

  if (path === "comment") {
    const id = parseInt(b.id, 10) || 0, body = String(b.body || "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
    if (!body || body.length > 280) return reply({ error: "Comments are 1 to 280 characters." }, 400);
    if (NOLINK.test(body)) return reply({ error: "Links aren't allowed in comments." }, 400);
    if (BAD.test(body.replace(/\s/g, ""))) return reply({ error: "That comment isn't allowed." }, 400);
    const post = await db.prepare(id < 0 ? "SELECT id FROM parlays WHERE id = ? AND parent IS NULL" : "SELECT id FROM picks WHERE id = ? AND parent IS NULL").bind(Math.abs(id)).first();
    if (!post) return reply({ error: "That post is gone." }, 404);
    const day = await db.prepare("SELECT COUNT(*) c FROM comments WHERE sub = ? AND created > ?").bind(s.sub, Date.now() - 864e5).first();
    if (day.c >= MAX_COMMENTS) return reply({ error: "That's the daily limit for comments." }, 429);
    const last = await db.prepare("SELECT created FROM comments WHERE sub = ? ORDER BY id DESC LIMIT 1").bind(s.sub).first();
    if (last && Date.now() - last.created < 5000) return reply({ error: "Slow down a little." }, 429);
    await db.prepare("INSERT INTO comments (pick_id, sub, body, created) VALUES (?,?,?,?)").bind(id, s.sub, body, Date.now()).run();
    return reply({ ok: true });
  }

  if (path === "comment/delete") {
    const r = await db.prepare("DELETE FROM comments WHERE id = ? AND sub = ?").bind(parseInt(b.id, 10) || 0, s.sub).run();
    return reply({ ok: !!(r.meta && r.meta.changes) });
  }

  if (path === "report") {
    const id = parseInt(b.id, 10) || 0;
    const c = await db.prepare("SELECT sub FROM comments WHERE id = ?").bind(id).first();
    if (!c || c.sub === s.sub) return reply({ ok: false });
    await db.prepare("INSERT OR IGNORE INTO reports (cid, sub) VALUES (?, ?)").bind(id, s.sub).run();
    return reply({ ok: true });
  }

  // Tail copies a post (same side, line and price). Fade takes the other side at that book's price for it.
  // Clicking the same button again takes it back; the other button switches. Only before kickoff.
  if (path === "react") {
    const id = parseInt(b.id, 10) || 0, kind = b.kind;
    if (!["tail", "fade"].includes(kind)) return reply({ error: "Bad request" }, 400);
    const post = await db.prepare("SELECT * FROM picks WHERE id = ? AND parent IS NULL").bind(id).first();
    if (!post) return reply({ error: "That post is gone." }, 404);
    if (post.sub === s.sub) return reply({ error: "That's your own pick." }, 400);
    if (Date.now() >= post.kick) return reply({ error: "That game has started." }, 400);
    const mine = await db.prepare("SELECT id, kind FROM picks WHERE sub = ? AND parent = ?").bind(s.sub, id).first();
    if (mine) {
      await db.prepare("DELETE FROM picks WHERE id = ?").bind(mine.id).run();
      if (mine.kind === kind) return reply({ ok: true, mine: null });
    } else {
      const own = await db.prepare("SELECT id FROM picks WHERE sub = ? AND week = ? AND player = ? AND market = ?").bind(s.sub, post.week, post.player, post.market).first();
      if (own) return reply({ error: "You already have a pick on that prop." }, 409);
      const day = await db.prepare("SELECT COUNT(*) c FROM picks WHERE sub = ? AND posted > ?").bind(s.sub, Date.now() - 864e5).first();
      if (day.c >= MAX_PER_DAY) return reply({ error: "That's the daily limit for picks." }, 429);
    }
    let side = post.side, odds = post.odds, bk = post.bk;
    if (kind === "fade") {
      side = post.side === "Over" ? "Under" : "Over";
      const px = await opposite(env, url.origin, post);
      if (!px) { return reply({ error: "No price is available to fade that." }, 400); }
      odds = px.odds; bk = px.bk;
    }
    try {
      await db.prepare("INSERT INTO picks (sub, week, player, team, market, side, line, odds, bk, kick, posted, parent, kind) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)")
        .bind(s.sub, post.week, post.player, post.team, post.market, side, post.line, odds, bk, post.kick, Date.now(), id, kind).run();
    } catch (e) { return reply({ error: "You already have a pick on that prop." }, 409); }
    return reply({ ok: true, mine: kind });
  }

  if (path === "parlay") {
    const w = parseInt(b.w, 10), bk = String(b.b || ""), ls = Array.isArray(b.legs) ? b.legs : [];
    if (!w || !BOOKS.includes(bk) || ls.length < 2 || ls.length > 8) return reply({ error: "A parlay needs 2 to 8 legs at one book." }, 400);
    const note = String(b.note || "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
    if (note.length > 200) return reply({ error: "Notes are up to 200 characters." }, 400);
    if (note && NOLINK.test(note)) return reply({ error: "Links aren't allowed in notes." }, 400);
    if (note && BAD.test(note.replace(/\s/g, ""))) return reply({ error: "That note isn't allowed." }, 400);
    const seen = new Set(), legs = [];
    for (const l of ls) {
      const n = String(l.n || "").slice(0, 60), m = String(l.m || ""), side = l.s, line = parseFloat(l.l), odds = parseInt(l.o, 10);
      if (!MARKETS.includes(m) || !["Over", "Under"].includes(side) || !isFinite(line) || !isFinite(odds) || Math.abs(odds) < 100 || Math.abs(odds) > 2000)
        return reply({ error: "One of the legs isn't valid." }, 400);
      if (seen.has(n + "|" + m)) return reply({ error: "A prop can only be in a parlay once." }, 400);
      seen.add(n + "|" + m);
      const ok = await propOk(env, url.origin, { w, n, m, l: line });
      if (!ok) return reply({ error: n + " isn't on the board." }, 400);
      if (!ok.kick || Date.now() >= ok.kick) return reply({ error: "The game for " + n + " has started." }, 400);
      legs.push({ n, t: ok.team, m, side, line, odds, kick: ok.kick, res: null, v: null });
    }
    const day = await db.prepare("SELECT COUNT(*) c FROM parlays WHERE sub = ? AND posted > ?").bind(s.sub, Date.now() - 864e5).first();
    if (day.c >= 10) return reply({ error: "That's the daily limit for parlays." }, 429);
    const d = legs.reduce((a, l) => a * decOf(l.odds), 1), kicks = legs.map((l) => l.kick);
    await db.prepare("INSERT INTO parlays (sub, week, bk, legs, odds, dec, kick, last_kick, posted, note) VALUES (?,?,?,?,?,?,?,?,?,?)")
      .bind(s.sub, w, bk, JSON.stringify(legs), amerOf(d), d, Math.min(...kicks), Math.max(...kicks), Date.now(), note || null).run();
    return reply({ ok: true });
  }

  // Tail a parlay: a copy of the same legs and price under your name. Press again to take it back. Only before the first kickoff.
  if (path === "ptail") {
    const id = Math.abs(parseInt(b.id, 10) || 0);
    const post = await db.prepare("SELECT * FROM parlays WHERE id = ? AND parent IS NULL").bind(id).first();
    if (!post) return reply({ error: "That post is gone." }, 404);
    if (post.sub === s.sub) return reply({ error: "That's your own parlay." }, 400);
    if (Date.now() >= post.kick) return reply({ error: "A game in that parlay has started." }, 400);
    const mine = await db.prepare("SELECT id FROM parlays WHERE sub = ? AND parent = ?").bind(s.sub, id).first();
    if (mine) { await db.prepare("DELETE FROM parlays WHERE id = ?").bind(mine.id).run(); return reply({ ok: true, mine: null }); }
    const day = await db.prepare("SELECT COUNT(*) c FROM parlays WHERE sub = ? AND posted > ?").bind(s.sub, Date.now() - 864e5).first();
    if (day.c >= 10) return reply({ error: "That's the daily limit for parlays." }, 429);
    await db.prepare("INSERT INTO parlays (sub, week, bk, legs, odds, dec, kick, last_kick, posted, parent) VALUES (?,?,?,?,?,?,?,?,?,?)")
      .bind(s.sub, post.week, post.bk, post.legs, post.odds, post.dec, post.kick, post.last_kick, Date.now(), id).run();
    return reply({ ok: true, mine: "tail" });
  }

  if (path === "unparlay") {
    const id = Math.abs(parseInt(b.id, 10) || 0);
    const r = await db.prepare("DELETE FROM parlays WHERE id = ? AND sub = ? AND kick > ? AND result IS NULL").bind(id, s.sub, Date.now()).run();
    const ok = !!(r.meta && r.meta.changes);
    if (ok) await db.batch([db.prepare("DELETE FROM parlays WHERE parent = ?").bind(id), db.prepare("DELETE FROM comments WHERE pick_id = ?").bind(-id)]);
    return reply({ ok });
  }

  if (path === "unpick") {
    const id = parseInt(b.id, 10) || 0;
    const r = await db.prepare("DELETE FROM picks WHERE id = ? AND sub = ? AND kick > ? AND result IS NULL").bind(id, s.sub, Date.now()).run();
    const ok = !!(r.meta && r.meta.changes);
    if (ok) await db.batch([db.prepare("DELETE FROM picks WHERE parent = ?").bind(id), db.prepare("DELETE FROM comments WHERE pick_id = ?").bind(id)]);
    return reply({ ok });
  }
  return reply({ error: "Not found" }, 404);
}

function pubParlay(r) {
  return { id: -r.id, week: r.week, bk: r.bk, odds: r.odds, kick: r.kick, result: r.result, note: r.note || null, legs: JSON.parse(r.legs), posted: r.posted, tail: !!r.parent };
}

function pub(r) {
  return { id: r.id, week: r.week, n: r.player, t: r.team, m: r.market, side: r.side, line: r.line, odds: r.odds, bk: r.bk, kick: r.kick, result: r.result, actual: r.actual, kind: r.kind || null, parent: r.parent || null, note: r.note || null };
}
