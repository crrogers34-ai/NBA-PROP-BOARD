// Entry point for Cloudflare Workers hosting. Reuses the same login and lock code as the functions folder.
import { onRequest as gate } from "./functions/_middleware.js";
import { onRequestGet as login } from "./functions/api/login.js";
import { onRequestGet as callback } from "./functions/api/callback.js";
import { onRequestGet as me } from "./functions/api/me.js";
import { onRequestGet as logout } from "./functions/api/logout.js";
import { sharePage, shareImage } from "./share.js";
import { LOCK_ON } from "./functions/_lib.js";
import { community } from "./community.js";

const ROUTES = { "/api/login": login, "/api/callback": callback, "/api/me": me, "/api/logout": logout };
const NAMES = ["WHOP_CLIENT_ID", "WHOP_API_KEY", "WHOP_PRODUCT_ID", "SESSION_SECRET"];

// Board updates, New York time (24-hour clock).
const UPDATE_TIMES = ["07:00", "14:00", "18:30"];

export default {
  async fetch(request, env, ctx) {
    const u = new URL(request.url);
    // Login only works on the one address registered with Whop, so send other hostnames (www, workers.dev) there first.
    // CANONICAL_HOST is set in wrangler.jsonc.
    const home = env.CANONICAL_HOST;
    if (home && u.hostname !== home && (u.hostname === "www." + home || u.hostname.endsWith(".workers.dev"))) {
      return Response.redirect("https://" + home + u.pathname + u.search, 301);
    }
    const path = u.pathname;
    if (path === "/api/ping") {
      // Setup check: shows this code is live and which setting names are missing (never the values).
      return new Response(JSON.stringify({ worker: "v3", lock: LOCK_ON ? "on" : "off (site open to everyone)", missing: NAMES.filter((k) => !env[k]),
        updates: env.GH_DISPATCH_TOKEN ? "scheduled by Cloudflare at " + UPDATE_TIMES.join(", ") + " New York time"
          : "add GH_DISPATCH_TOKEN to schedule updates" }), {
        headers: { "content-type": "application/json", "cache-control": "no-store" },
      });
    }
    // Share links and their preview images are public (link previews are fetched without a login).
    if (path === "/s") return sharePage(request, env);
    if (path === "/og.png") return shareImage(request, env, ctx);
    if (path.startsWith("/api/c/")) return community(request, env, ctx);
    const h = ROUTES[path];
    if (h) return h({ request, env });
    return gate({ request, env, next: () => env.ASSETS.fetch(request) });
  },
  // Cloudflare's cron (every half hour, see "triggers" in wrangler.jsonc) starts the GitHub "Update board"
  // workflow at UPDATE_TIMES, New York time, so daylight saving time is handled here rather than in UTC crons.
  // GitHub's own schedule often runs hours late, so it is only a backup.
  async scheduled(event, env, ctx) {
    if (!env.GH_DISPATCH_TOKEN) return;
    const et = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit",
      hourCycle: "h23" }).format(new Date(event.scheduledTime));
    if (!UPDATE_TIMES.includes(et)) return;
    const repo = env.GH_REPO || "crrogers34-ai/NBA-PROP-BOARD";
    ctx.waitUntil(
      fetch(`https://api.github.com/repos/${repo}/actions/workflows/update-board.yml/dispatches`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.GH_DISPATCH_TOKEN}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "nba-prop-board-scheduler",
        },
        body: JSON.stringify({ ref: "main" }),
      }).then(async (r) => { if (!r.ok) console.log("Update board dispatch failed", r.status, await r.text()); })
    );
  },
};
