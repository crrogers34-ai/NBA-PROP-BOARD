// Share links for props. /s?... is the link people share: its page carries the preview tags (Open Graph,
// X cards) that messaging apps and social sites read, then sends visitors on to the player's Matchup
// Analyzer. /og.png?... draws the preview image. Both check the player and market against props_log.json
// for that date, so a hand-made link can't put a made-up player under our name.
import { ImageResponse } from "workers-og";

const BOOKS = { DK: "DraftKings", FD: "FanDuel", MGM: "BetMGM", CZR: "Caesars" };
const MK = { Points: "points", Rebounds: "rebounds", Assists: "assists", "3PM": "threes", PRA: "PRA" };
const INK = "#1C1712", MAPLE = "#F4EDE3", ORANGE = "#E2662B", MUTE = "#B8AC9C", GREEN = "#3F9E6A", RED = "#C9553B";

function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
const odds = (o) => (o > 0 ? "+" + o : "\u2212" + Math.abs(o));
const num = (x) => (Number.isInteger(x) ? String(x) : x.toFixed(1));

// The share link's fields, checked; null if anything is off.
async function prop(url, env) {
  const q = url.searchParams;
  const d = q.get("d") || "", n = (q.get("n") || "").slice(0, 60), m = q.get("m") || "", side = q.get("s") || "";
  const line = parseFloat(q.get("l")), o = parseInt(q.get("o"), 10), bk = q.get("b") || "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !MK[m] || !["Over", "Under"].includes(side) || !BOOKS[bk]) return null;
  if (!isFinite(line) || line < 0 || line > 99 || !isFinite(o) || Math.abs(o) < 100 || Math.abs(o) > 2000) return null;
  const v = (q.get("v") || "").split(",").filter((x) => x !== "").slice(0, 5).map(Number).filter((x) => isFinite(x) && x >= 0 && x < 100);
  let log;
  try {
    const r = await env.ASSETS.fetch(new Request(url.origin + "/props_log.json"));
    log = r.ok ? await r.json() : null;
  } catch (e) { log = null; }
  const p = log && (log.props || []).find((x) => x.id === d + "|" + n + "|" + m);
  if (!p || Math.abs(p.line - line) > 3) return null;
  const hits = v.filter((x) => (side === "Over" ? x > line : x < line)).length;
  const day = new Date(d + "T12:00:00Z").toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
  return { d, n, m, side, line, o, bk, v, hits, proj: p.proj, t: p.t, day,
    title: `${n} ${side} ${num(line)} ${MK[m]}`,
    desc: `${odds(o)} at ${BOOKS[bk]} \u00b7 Our projection ${num(p.proj)}` + (v.length ? ` \u00b7 ${side} in ${hits} of his last ${v.length}` : "") };
}

export async function sharePage(request, env) {
  const url = new URL(request.url);
  const p = await prop(url, env);
  const player = new URL("/prop-board.html", url.origin);
  if (p) player.searchParams.set("player", p.n);
  const go = p ? player.pathname + player.search : "/";
  if (!p) return Response.redirect(url.origin + "/", 302);
  const img = url.origin + "/og.png" + url.search;
  const title = esc(p.title), desc = esc(p.desc);
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<title>${title} | Pick &amp; Roll Analytics</title>
<meta name="description" content="${desc}">
<meta property="og:type" content="website"><meta property="og:site_name" content="Pick &amp; Roll Analytics">
<meta property="og:title" content="${title}"><meta property="og:description" content="${desc}">
<meta property="og:url" content="${esc(url.href)}">
<meta property="og:image" content="${esc(img)}"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630">
<meta property="og:image:alt" content="${title}">
<meta name="twitter:card" content="summary_large_image"><meta name="twitter:title" content="${title}">
<meta name="twitter:description" content="${desc}"><meta name="twitter:image" content="${esc(img)}">
<meta http-equiv="refresh" content="0;url=${esc(go)}">
</head><body><p><a href="${esc(go)}">See ${esc(p.n)} on Pick &amp; Roll Analytics</a></p></body></html>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=3600" } });
}

let FONTS = null;
async function fonts(url, env) {
  if (FONTS) return FONTS;
  const get = async (f) => (await env.ASSETS.fetch(new Request(url.origin + "/fonts/" + f))).arrayBuffer();
  FONTS = [
    { name: "Barlow Condensed", data: await get("BarlowCondensed-Bold.ttf"), weight: 700, style: "normal" },
    { name: "Barlow Condensed", data: await get("BarlowCondensed-SemiBold.ttf"), weight: 600, style: "normal" },
    { name: "Barlow", data: await get("Barlow-Regular.ttf"), weight: 400, style: "normal" },
    { name: "Barlow", data: await get("Barlow-SemiBold.ttf"), weight: 600, style: "normal" },
  ];
  return FONTS;
}

// The image library (satori) needs every box with more than one piece of content to be display:flex,
// and its HTML parser can split text into several pieces, so every <div> here is a flex box.
// Text for the card: this HTML reader shows entities literally (&amp;), so use plain characters and only
// keep out the two that could start or end a tag.
const txt = (s) => String(s == null ? "" : s).replace(/[<>]/g, "");
function card(p) {
  const stat = (big, small) => `<div style="display:flex;flex-direction:column;margin-right:56px">
<div style="display:flex;font-family:'Barlow Condensed';font-weight:700;font-size:58px;line-height:1;color:${MAPLE}">${txt(big)}</div>
<div style="display:flex;font-family:Barlow;font-size:24px;color:${MUTE};margin-top:8px">${txt(small)}</div></div>`;
  const top = Math.max(p.line * 1.35, ...p.v, 1);
  const bars = p.v.length ? `<div style="display:flex;flex-direction:column;align-items:flex-end">
<div style="display:flex;align-items:flex-end;height:150px">${p.v.map((x) => {
    const hit = p.side === "Over" ? x > p.line : x < p.line;
    const h = Math.max(6, Math.round((x / top) * 120));
    return `<div style="display:flex;flex-direction:column;align-items:center;justify-content:flex-end;margin-left:12px;height:150px">
<div style="display:flex;font-family:Barlow;font-weight:600;font-size:22px;color:${MAPLE};margin-bottom:6px">${txt(num(x))}</div>
<div style="display:flex;width:40px;height:${h}px;border-radius:4px;background:${hit ? GREEN : RED}"></div></div>`;
  }).join("")}</div>
<div style="display:flex;font-family:Barlow;font-size:22px;color:${MUTE};margin-top:10px">Last ${p.v.length} games vs ${txt(num(p.line))}</div></div>` : "";
  return `<div style="display:flex;flex-direction:column;justify-content:space-between;width:1200px;height:630px;padding:56px 64px;background:${INK};color:${MAPLE}">
<div style="display:flex;justify-content:space-between;align-items:center">
<div style="display:flex;font-family:'Barlow Condensed';font-weight:700;font-size:34px;letter-spacing:2px;color:${MAPLE}">PICK\u00a0<span style="color:${ORANGE}">&</span>\u00a0ROLL ANALYTICS</div>
<div style="display:flex;font-family:Barlow;font-size:26px;color:${MUTE}">${txt(p.t)} \u00b7 ${txt(p.day)}</div></div>
<div style="display:flex;flex-direction:column">
<div style="display:flex;font-family:'Barlow Condensed';font-weight:600;font-size:72px;line-height:1;color:${MAPLE}">${txt(p.n)}</div>
<div style="display:flex;font-family:'Barlow Condensed';font-weight:700;font-size:118px;line-height:1;color:${ORANGE};margin-top:6px">${txt(p.side.toUpperCase())} ${txt(num(p.line))} ${txt(MK[p.m].toUpperCase())}</div></div>
<div style="display:flex;justify-content:space-between;align-items:flex-end">
<div style="display:flex">${stat(odds(p.o), BOOKS[p.bk])}${stat(num(p.proj), "Our projection")}${p.v.length ? stat(`${p.hits} of ${p.v.length}`, `${p.side}, last ${p.v.length}`) : ""}</div>
${bars}</div></div>`;
}

export async function shareImage(request, env, ctx) {
  const url = new URL(request.url);
  const cache = caches.default, key = new Request(url.href);
  const hit = await cache.match(key);
  if (hit) return hit;
  const p = await prop(url, env);
  if (!p) return new Response("Not found", { status: 404 });
  const html = card(p).replace(/>\s+</g, "><");   // whitespace between boxes would be drawn as text
  const img = new ImageResponse(html, { width: 1200, height: 630, fonts: await fonts(url, env) });
  const res = new Response(img.body, { headers: { "content-type": "image/png", "cache-control": "public, max-age=604800" } });
  if (ctx) ctx.waitUntil(cache.put(key, res.clone()));
  return res;
}
