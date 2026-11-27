// Metro Studios staff API (Cloudflare Pages Function).
// Needs: KV binding STAFF, env vars DISCORD_CLIENT_ID, DISCORD_CLIENT_SECRET, SESSION_SECRET, OWNER_DISCORD_ID.

function slug(s) { return String(s).toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40); }

const DEFAULTS = {
  games: [
    { id: "westbrook-county", name: "Westbrook County" },
    { id: "project-alba", name: "Project Alba" },
    { id: "oath-of-caledonia", name: "Oath of Caledonia" }
  ],
  roles: ["Game lead", "Scripter", "Builder", "Modeller", "UI and graphics", "Marketing", "Community"].map(n => ({ id: slug(n), name: n }))
};

const enc = new TextEncoder();
// The studio TikTok account that "Sync from TikTok" reads.
const TIKTOK_USER = "metrostudiosoffical";
// Metro Studios Discord server and staff role (IDs are not secret). Env vars of the same name override these.
const GUILD_ID = "1464024797263429645";
const STAFF_ROLE_ID = "1464024797695705203";
const json = (o, status = 200, headers = {}) =>
  new Response(JSON.stringify(o), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers } });
const fail = (error, status = 400) => json({ error }, status);
const clip = (s, n) => String(s ?? "").trim().slice(0, n);

async function sign(env, data) {
  const k = await crypto.subtle.importKey("raw", enc.encode(env.SESSION_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", k, enc.encode(data));
  return btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
async function makeSession(env, id) {
  const p = btoa(JSON.stringify({ id, exp: Date.now() + 864e5 }));
  return p + "." + (await sign(env, p));
}
async function readSession(env, request) {
  const m = (request.headers.get("Cookie") || "").match(/ms_session=([^;]+)/);
  if (!m) return null;
  const [p, s] = m[1].split(".");
  if (!p || !s || (await sign(env, p)) !== s) return null;
  try { const d = JSON.parse(atob(p)); return d.exp > Date.now() ? d.id : null; } catch { return null; }
}
const cookie = (n, v, age) => `${n}=${v}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${age}`;

async function getConfig(env) {
  const c = JSON.parse((await env.STAFF.get("config")) || "null") || DEFAULTS;
  return { ...c, rates: { tiktok: 0, campaign: 0, ...(c.rates || {}) } };
}

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
// Ask TikTok for a video's title, author and thumbnail. Photo posts are retried as video links.
async function fetchOembed(clean) {
  const tries = [clean];
  if (/\/photo\//.test(clean)) tries.push(clean.replace("/photo/", "/video/"));
  for (const v of tries) {
    try {
      const r = await fetch("https://www.tiktok.com/oembed?url=" + encodeURIComponent(v), { headers: { "User-Agent": UA, Accept: "application/json" } });
      if (r.ok) { const o = await r.json(); if (o && (o.title || o.thumbnail_url)) return o; }
    } catch {}
  }
  return null;
}

// Add a TikTok to the list (used by the manual form and the automatic ingest webhook).
async function addTikTok(env, raw, source, by, extra = {}) {
  let u;
  try { u = new URL(String(raw || "").trim()); } catch { return { error: "That is not a link.", status: 400 }; }
  if (!/(^|\.)tiktok\.com$/i.test(u.hostname)) return { error: "It must be a tiktok.com link.", status: 400 };
  u.search = ""; u.hash = "";
  const clean = u.toString().replace(/\/$/, "");
  const id = (clean.match(/\/(?:video|photo)\/(\d+)/) || [])[1] || slug(clean).slice(0, 80);
  if (await env.STAFF.get("tt:" + id)) return { error: "That TikTok is already on the list.", status: 409, duplicate: true };
  let title = "", author = "", thumb = "";
  const o = await fetchOembed(clean);
  if (o) { title = o.title || ""; author = o.author_name || ""; thumb = o.thumbnail_url || ""; }
  const rec = {
    id, url: clean, title: clip(extra.title || title || "TikTok", 200), author: clip(author, 60),
    thumb: /^https:\/\//.test(thumb) ? thumb : "", added: Date.now(), by, source, claim: null
  };
  await env.STAFF.put("tt:" + id, JSON.stringify(rec));
  return { rec };
}

// Ad campaigns: "dm" (a successful DM advert), "server" (a successful server advert) or "other".
const CAMP_TYPES = ["dm", "server", "other"];
const userKey = v => String(v || "").trim().replace(/^@/, "").replace(/\s+/g, "").toLowerCase().slice(0, 40);
const nameKey = v => String(v || "").trim().replace(/\s+/g, " ").toLowerCase().slice(0, 80);
// Accepts a bare code or any discord.gg / discord.com/invite link and returns just the lower-case code.
const codeKey = v => {
  const t = String(v || "").trim();
  const m = t.match(/(?:discord\.gg|discord(?:app)?\.com\/invite)\/([A-Za-z0-9-]{2,40})/i);
  if (m) return m[1].toLowerCase();
  return /^[A-Za-z0-9-]{2,40}$/.test(t) ? t.toLowerCase() : "";
};
// Returns the earlier claim (if any) that has already logged this DM target or server. Rejected claims do not count.
async function findDuplicate(env, c) {
  if (c.type !== "dm" && c.type !== "server") return null;
  for (const x of await listAll(env, "camp:")) {
    if (x.status === "rejected" || x.type !== c.type) continue;
    if (c.type === "dm" ? (c.userKey && x.userKey === c.userKey) : ((c.code && x.code === c.code) || (c.nameKey && x.nameKey === c.nameKey))) return x;
  }
  return null;
}
const dupMsg = (x, what) => what + " has already been claimed by " + x.name + " on " + new Date(x.created).toLocaleDateString("en-GB") + (x.status === "paid" ? " (paid)" : x.status === "approved" ? " (approved)" : " (waiting for approval)") + ".";
function campTarget(body) {
  const type = CAMP_TYPES.includes(body.type) ? body.type : "other";
  const c = { type };
  if (type === "dm") { c.target = clip(body.username, 40).replace(/^@/, "").trim(); c.userKey = userKey(c.target); }
  if (type === "server") {
    c.serverName = clip(body.serverName, 80).trim(); c.nameKey = nameKey(c.serverName);
    c.invite = clip(body.invite, 120).trim(); c.code = codeKey(c.invite);
    c.target = c.serverName || c.code;
  }
  return c;
}

// Optional: set a NOTIFY_WEBHOOK secret (a Discord channel webhook URL) to get a message when staff submit claims.
async function notify(env, text) {
  const u = String(env.NOTIFY_WEBHOOK || "");
  if (!/^https:\/\/(?:discord|discordapp)\.com\/api\/webhooks\//.test(u)) return;
  try {
    await fetch(u, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content: String(text).slice(0, 1800), allowed_mentions: { parse: [] } }), signal: AbortSignal.timeout(3000) });
  } catch {}
}

async function payouts(env) {
  const [tts, camps, users] = await Promise.all([listAll(env, "tt:"), listAll(env, "camp:"), listAll(env, "user:")]);
  const items = [
    ...tts.filter(t => t.claim).map(t => ({ kind: "tiktok", id: t.id, what: "TikTok: " + (t.title && t.title !== "TikTok" ? t.title : "…" + String(t.id).slice(-6)), by: t.claim.by, status: t.claim.status, amount: t.claim.amount || 0, at: t.claim.at || 0, paidAt: t.claim.paidAt || 0 })),
    ...camps.map(x => ({ kind: "campaign", id: x.id, what: "Campaign: " + x.title, by: x.by, status: x.status, amount: x.amount || 0, at: x.created || 0, paidAt: x.paidAt || 0 }))
  ];
  const claimers = new Set(items.map(i => i.by));
  return users.filter(u => u.id === env.OWNER_DISCORD_ID ? claimers.has(u.id) : (u.roles.length || u.games.length || claimers.has(u.id))).map(u => {
    const mine = items.filter(x => x.by === u.id && x.status !== "rejected").sort((x, y) => y.at - x.at);
    const sum = st => mine.filter(x => x.status === st).reduce((n, x) => n + (x.amount || 0), 0);
    return { id: u.id, name: u.name, roblox: u.roblox || "", rates: { tiktok: u.rates?.tiktok ?? null, campaign: u.rates?.campaign ?? null }, pending: sum("pending"), owed: sum("approved"), paid: sum("paid"), lastPaid: Math.max(0, ...mine.map(x => x.paidAt || 0)), items: mine };
  });
}
async function listAll(env, prefix) {
  const out = [];
  let cursor;
  do {
    const r = await env.STAFF.list({ prefix, cursor });
    for (const k of r.keys) { const v = await env.STAFF.get(k.name); if (v) out.push(JSON.parse(v)); }
    cursor = r.list_complete ? null : r.cursor;
  } while (cursor);
  return out;
}

async function handle({ request, env }) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api\/?/, "").split("/").filter(Boolean);
  const method = request.method;
  const [a, b, c] = path;

  if (!env.STAFF || !env.SESSION_SECRET || !env.DISCORD_CLIENT_ID || !env.DISCORD_CLIENT_SECRET || !env.OWNER_DISCORD_ID)
    return fail("Server is not configured yet. See SETUP.md.", 500);

  // ---- Automatic TikTok ingest (called by an automation tool, not by a person) ----
  if (a === "ingest" && b === "tiktok" && method === "POST") {
    const tok = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "") || url.searchParams.get("token") || "";
    if (!env.INGEST_TOKEN || !tok || (await sign(env, tok)) !== (await sign(env, env.INGEST_TOKEN))) return fail("Bad token.", 401);
    const body = await request.json().catch(() => ({}));
    const r = await addTikTok(env, body.url, "auto", "", body);
    return r.rec ? json({ ok: true }) : r.duplicate ? json({ ok: true, duplicate: true }) : fail(r.error, r.status);
  }

  // ---- Discord login flow ----
  if (a === "login") {
    const state = crypto.randomUUID();
    const q = new URLSearchParams({
      client_id: env.DISCORD_CLIENT_ID, response_type: "code", scope: "identify guilds.members.read",
      redirect_uri: url.origin + "/api/callback", state, prompt: "none"
    });
    return new Response(null, { status: 302, headers: { Location: "https://discord.com/api/oauth2/authorize?" + q, "Set-Cookie": cookie("ms_state", state, 600) } });
  }
  if (a === "callback") {
    const st = (request.headers.get("Cookie") || "").match(/ms_state=([^;]+)/)?.[1];
    const code = url.searchParams.get("code");
    if (!code || !st || st !== url.searchParams.get("state")) return fail("Login failed, please try again.");
    const tr = await fetch("https://discord.com/api/oauth2/token", {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: env.DISCORD_CLIENT_ID, client_secret: env.DISCORD_CLIENT_SECRET, grant_type: "authorization_code",
        code, redirect_uri: url.origin + "/api/callback"
      })
    });
    if (!tr.ok) return fail("Discord rejected the login.");
    const { access_token } = await tr.json();
    const d = await (await fetch("https://discord.com/api/users/@me", { headers: { Authorization: "Bearer " + access_token } })).json();
    if (!d.id) return fail("Could not read your Discord account.");
    // Only members of the Discord server who hold a staff role may log in (the owner always can).
    if (d.id !== env.OWNER_DISCORD_ID) {
      const mr = await fetch(`https://discord.com/api/users/@me/guilds/${env.DISCORD_GUILD_ID || GUILD_ID}/member`, { headers: { Authorization: "Bearer " + access_token } });
      const member = mr.ok ? await mr.json() : null;
      const allowed = (env.DISCORD_STAFF_ROLE_ID || STAFF_ROLE_ID).split(",").map(x => x.trim()).filter(Boolean);
      if (!member || !(member.roles || []).some(r => allowed.includes(r))) {
        await env.STAFF.delete("user:" + d.id);
        return new Response(null, { status: 302, headers: { Location: "/staff/?denied=1", "Set-Cookie": cookie("ms_state", "", 0) } });
      }
    }
    const old = JSON.parse((await env.STAFF.get("user:" + d.id)) || "null") || { roles: [], games: [], joined: Date.now() };
    const user = {
      ...old, id: d.id, name: d.global_name || d.username,
      avatar: d.avatar ? `https://cdn.discordapp.com/avatars/${d.id}/${d.avatar}.png?size=64` : "", seen: Date.now()
    };
    await env.STAFF.put("user:" + d.id, JSON.stringify(user));
    const h = new Headers({ Location: "/staff/" });
    h.append("Set-Cookie", cookie("ms_session", await makeSession(env, d.id), 86400));
    h.append("Set-Cookie", cookie("ms_state", "", 0));
    return new Response(null, { status: 302, headers: h });
  }
  if (a === "logout") {
    return new Response(null, { status: 302, headers: { Location: "/staff/", "Set-Cookie": cookie("ms_session", "", 0) } });
  }

  // ---- Public: staff application form (no login needed) ----
  if (a === "apply" && method === "POST") {
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    const rk = "rl:apply:" + String(await sign(env, ip)).slice(0, 24);
    const used = parseInt((await env.STAFF.get(rk)) || "0", 10);
    if (used >= 3) return fail("You have already sent a few applications. Please try again in an hour.", 429);
    const input = await request.json().catch(() => null);
    if (!input || typeof input !== "object") return fail("Something went wrong. Please try again.");
    if (input.website) return json({ ok: true }); // hidden field: only bots fill it in
    const app = {
      discord: clip(input.discord, 60), roblox: clip(input.roblox, 40).replace(/^@/, ""), role: clip(input.role, 40), game: clip(input.game, 40),
      experience: clip(input.experience, 2000), portfolio: clip(input.portfolio, 300), why: clip(input.why, 2000)
    };
    if (!app.discord) return fail("Enter your Discord username.");
    if (!app.roblox) return fail("Enter your Roblox username.");
    if (!app.role) return fail("Choose what you would like to do.");
    if (app.experience.length < 20) return fail("Tell us a little more about your experience (at least a sentence).");
    if (app.why.length < 10) return fail("Tell us why you would like to join.");
    if (app.portfolio && !/^https?:\/\/\S+$/i.test(app.portfolio)) return fail("The portfolio link must start with http:// or https://.");
    const existing = await env.STAFF.list({ prefix: "app:", limit: 1000 });
    if (existing.keys.length >= 500) return fail("Applications are paused right now. Please ask in the Discord.", 503);
    const rec = { id: crypto.randomUUID(), created: Date.now(), status: "new", note: "", ...app };
    await env.STAFF.put("app:" + rec.id, JSON.stringify(rec));
    await env.STAFF.put(rk, String(used + 1), { expirationTtl: 3600 });
    await notify(env, "📝 New staff application: **" + app.discord + "** (" + app.role + ", " + (app.game || "any game") + "). Review it in the staff area.");
    return json({ ok: true });
  }

  // ---- Everything below needs a session ----
  const uid = await readSession(env, request);
  if (!uid) return fail("Not logged in.", 401);
  if (method !== "GET") {
    const o = request.headers.get("Origin");
    if (o && o !== url.origin) return fail("Bad origin.", 403);
  }
  const me = JSON.parse((await env.STAFF.get("user:" + uid)) || "null");
  if (!me) return fail("Not logged in.", 401);
  const owner = uid === env.OWNER_DISCORD_ID;
  const cfg = await getConfig(env);
  const myGames = owner ? cfg.games.map(g => g.id) : me.games.filter(g => cfg.games.some(x => x.id === g));
  const myRoles = me.roles.filter(r => cfg.roles.some(x => x.id === r));
  const lead = !owner && myRoles.includes("game-lead");
  const marketing = owner || myRoles.includes("marketing");
  const rateFor = (u, k) => (Number.isFinite(u.rates?.[k]) ? u.rates[k] : cfg.rates[k] || 0);
  const int = v => { if (v === "" || v == null) return null; const n = Math.floor(Number(v)); return Number.isFinite(n) && n >= 0 && n <= 1e7 ? n : null; };
  // Owner decisions on a payment claim: approve, mark paid, reject, or just change the amount.
  const decide = (o, body) => {
    const amt = int(body.amount);
    if (amt !== null) o.amount = amt;
    const act = body.action;
    if (act === "approve" && o.status === "pending") o.status = "approved";
    else if (act === "reopen" && o.status === "paid") { o.status = "approved"; delete o.paidAt; }
    else if (act === "paid" && o.status === "approved") { o.status = "paid"; o.paidAt = Date.now(); }
    else if (act === "reject" && o.status !== "paid") return "reject";
    else if (act !== "amount") return "invalid";
    return "ok";
  };
  const access = owner || myGames.length > 0 || myRoles.length > 0;
  // ---- Files: upload (raw body) and download. Stored in KV, 20 MB max each. ----
  const visible = x => !x.game || myGames.includes(x.game);

  if (a === "files") {
    if (!access) return fail("Waiting for the owner to give you access.", 403);
    if (method === "GET" && !b) {
      const all = (await listAll(env, "fmeta:")).filter(visible).sort((x, y) => y.created - x.created);
      return json({ files: all });
    }
    if (method === "POST" && !b) {
      const game = url.searchParams.get("game") || "";
      if (!myGames.includes(game)) return fail("Pick one of your teams.");
      const buf = await request.arrayBuffer();
      if (!buf.byteLength) return fail("That file is empty.");
      if (buf.byteLength > 20 * 1024 * 1024) return fail("Files can be up to 20 MB.");
      let name = "file";
      try { name = decodeURIComponent(request.headers.get("X-Filename") || "file"); } catch {}
      name = clip(name.replace(/[\\/\r\n"]/g, "_"), 120) || "file";
      const rec = { id: crypto.randomUUID(), game, name, size: buf.byteLength, type: clip(request.headers.get("Content-Type"), 80) || "application/octet-stream", folder: clip(url.searchParams.get("folder"), 40), by: uid, created: Date.now() };
      await env.STAFF.put("fdata:" + rec.id, buf);
      await env.STAFF.put("fmeta:" + rec.id, JSON.stringify(rec));
      return json(rec);
    }
    const rec = JSON.parse((await env.STAFF.get("fmeta:" + b)) || "null");
    if (!rec || !visible(rec)) return fail("Not found.", 404);
    if (method === "GET" && c === "download") {
      const data = await env.STAFF.get("fdata:" + rec.id, "arrayBuffer");
      if (!data) return fail("File data is missing.", 404);
      const safe = /^(image\/(png|jpeg|gif|webp)|application\/pdf|video\/(mp4|webm)|audio\/(mpeg|ogg|wav))$/.test(rec.type);
      const inline = url.searchParams.get("inline") === "1" && safe;
      return new Response(data, { headers: { "Content-Type": inline ? rec.type : "application/octet-stream", "Content-Disposition": (inline ? "inline" : "attachment") + '; filename="' + rec.name.replace(/[^\x20-\x7e]/g, "_") + '"', "X-Content-Type-Options": "nosniff", "Cache-Control": "private, max-age=300" } });
    }
    if (method === "DELETE") {
      if (!owner && rec.by !== uid && !(lead && myGames.includes(rec.game))) return fail("Only the uploader, a lead or the owner can delete this.", 403);
      await env.STAFF.delete("fmeta:" + rec.id); await env.STAFF.delete("fdata:" + rec.id);
      return json({ ok: true });
    }
    return fail("Not found.", 404);
  }

  const body = method === "GET" || method === "DELETE" ? {} : await request.json().catch(() => ({}));

  if (a === "me") {
    return json({ user: { id: me.id, name: me.name, avatar: me.avatar, owner, lead, marketing, roblox: me.roblox || "", rates: { tiktok: rateFor(me, "tiktok"), campaign: rateFor(me, "campaign") }, access, games: myGames, roles: myRoles }, config: cfg });
  }
  if (!access) return fail("Waiting for the owner to give you access.", 403);

  if (a === "data" && method === "GET") {
    const [items, announcements, links, users] = await Promise.all([listAll(env, "item:"), listAll(env, "ann:"), listAll(env, "link:"), listAll(env, "user:")]);
    const names = Object.fromEntries(users.map(u => [u.id, u.name]));
    return json({
      items: items.filter(visible).sort((x, y) => y.created - x.created),
      announcements: announcements.filter(visible).sort((x, y) => y.created - x.created).slice(0, 30),
      links: links.filter(visible),
      people: users.filter(u => u.id === env.OWNER_DISCORD_ID || u.games.length || u.roles.length).map(u => ({ id: u.id, name: u.name, games: u.id === env.OWNER_DISCORD_ID ? cfg.games.map(g => g.id) : u.games, roles: u.roles })),
      names
    });
  }

  // Tasks and bug reports (any staff member, for their own games)
  if (a === "items") {
    if (method === "POST") {
      if (!myGames.includes(body.game)) return fail("Pick one of your games.");
      const title = clip(body.title, 120);
      if (!title) return fail("Add a title.");
      const it = {
        id: crypto.randomUUID(), type: body.type === "bug" ? "bug" : "task", title, notes: clip(body.notes, 1000),
        game: body.game, priority: ["low", "med", "high"].includes(body.priority) ? body.priority : "med",
        status: "todo", assignee: clip(body.assignee, 40), due: /^\d{4}-\d{2}-\d{2}$/.test(body.due || "") ? body.due : "", by: uid, created: Date.now()
      };
      await env.STAFF.put("item:" + it.id, JSON.stringify(it));
      return json(it);
    }
    const it = JSON.parse((await env.STAFF.get("item:" + b)) || "null");
    if (!it || !visible(it)) return fail("Not found.", 404);
    if (method === "PATCH") {
      if (["todo", "doing", "done"].includes(body.status)) it.status = body.status;
      if ("assignee" in body) it.assignee = clip(body.assignee, 40);
      await env.STAFF.put("item:" + it.id, JSON.stringify(it));
      return json(it);
    }
    if (method === "DELETE") {
      if (!owner && it.by !== uid) return fail("Only the creator or the owner can delete this.", 403);
      await env.STAFF.delete("item:" + it.id);
      return json({ ok: true });
    }
  }

  // ---- Profile ----
  if (a === "profile" && method === "PUT") {
    const r = clip(body.roblox, 20);
    if (r && !/^[A-Za-z0-9_]{3,20}$/.test(r)) return fail("That is not a valid Roblox username.");
    me.roblox = r;
    await env.STAFF.put("user:" + uid, JSON.stringify(me));
    return json({ roblox: r });
  }

  // ---- Team chat ----
  if (a === "msgs") {
    if (method === "GET") {
      const all = (await listAll(env, "msg:")).filter(visible).sort((x, y) => x.created - y.created);
      return json({ msgs: all.slice(-400) });
    }
    if (method === "POST") {
      if (!myGames.includes(body.game)) return fail("Pick one of your teams.");
      const text = clip(body.text, 2000);
      const fl = [];
      for (const fid of (Array.isArray(body.files) ? body.files : []).slice(0, 8)) {
        const m = JSON.parse((await env.STAFF.get("fmeta:" + fid)) || "null");
        if (m && m.game === body.game) fl.push({ id: m.id, name: m.name, size: m.size, type: m.type });
      }
      if (!text && !fl.length) return fail("Write something first.");
      const rec = { id: crypto.randomUUID(), game: body.game, text, files: fl, by: uid, created: Date.now() };
      await env.STAFF.put("msg:" + rec.id, JSON.stringify(rec));
      return json(rec);
    }
    if (method === "DELETE") {
      const rec = JSON.parse((await env.STAFF.get("msg:" + b)) || "null");
      if (!rec) return json({ ok: true });
      if (!owner && rec.by !== uid && !(lead && myGames.includes(rec.game))) return fail("Not allowed.", 403);
      await env.STAFF.delete("msg:" + b);
      return json({ ok: true });
    }
  }

  // ---- TikToks: any staff member can claim one they made ----
  if (a === "tiktoks") {
    if (method === "GET") {
      const all = (await listAll(env, "tt:")).sort((x, y) => y.added - x.added)
        .map(t => (t.claim && !owner && t.claim.by !== uid ? { ...t, claim: { ...t.claim, amount: undefined } } : t));
      return json({ tiktoks: all });
    }
    if (method === "POST" && !b) {
      if (!(owner || marketing || lead)) return fail("Only marketing staff, leads or the owner can add TikToks.", 403);
      const r = await addTikTok(env, body.url, "manual", uid);
      return r.rec ? json(r.rec) : fail(r.error, r.status);
    }
    // Best-effort backfill: read the public TikTok profile page and return the video links it exposes.
    // TikTok does not offer a free list of all videos, so this can miss older ones; the staff page then
    // adds each link one at a time (and anything missed can be pasted in by hand).
    if (b === "discover" && method === "POST") {
      if (!(owner || marketing || lead)) return fail("Only marketing staff, leads or the owner can sync TikToks.", 403);
      const user = TIKTOK_USER;
      let html = "";
      try {
        const r = await fetch("https://www.tiktok.com/@" + user, { headers: { "User-Agent": UA, "Accept-Language": "en-GB,en;q=0.9" } });
        html = await r.text();
      } catch { return fail("Could not reach TikTok.", 502); }
      const ids = new Set();
      for (const m of html.matchAll(/\/(?:video|photo)\/(\d{15,22})/g)) ids.add(m[1]);
      for (const m of html.matchAll(/"(?:itemId|awemeId)":"(\d{15,22})"/g)) ids.add(m[1]);
      const urls = [...ids].map(id => "https://www.tiktok.com/@" + user + "/video/" + id);
      return json({ urls, user });
    }
    if (b === "bulkgame" && method === "POST") {
      if (!(owner || marketing || lead)) return fail("Not allowed.", 403);
      let n = 0;
      for (const [id, g] of Object.entries(body.map || {}).slice(0, 300)) {
        if (g && !cfg.games.some(x => x.id === g)) continue;
        const r = JSON.parse((await env.STAFF.get("tt:" + id)) || "null");
        if (r) { r.game = g || ""; await env.STAFF.put("tt:" + id, JSON.stringify(r)); n++; }
      }
      return json({ ok: true, n });
    }
    // Owner: set the Robux amount on every claim that is still waiting for approval.
    if (b === "setamount" && method === "POST") {
      if (!owner) return fail("Owner only.", 403);
      const n = int(body.amount);
      if (n === null) return fail("Enter a number of Robux.");
      let count = 0;
      for (const x of await listAll(env, "tt:")) if (x.claim && x.claim.status === "pending") { x.claim.amount = n; await env.STAFF.put("tt:" + x.id, JSON.stringify(x)); count++; }
      return json({ ok: true, count });
    }
    const t = JSON.parse((await env.STAFF.get("tt:" + b)) || "null");
    if (!t) return fail("Not found.", 404);
    const save = async () => { await env.STAFF.put("tt:" + t.id, JSON.stringify(t)); return json(t); };
    if (c === "game" && method === "POST") {
      if (!(owner || marketing || lead)) return fail("Not allowed.", 403);
      if (body.game && !cfg.games.some(x => x.id === body.game)) return fail("Unknown team.");
      t.game = body.game || "";
      await env.STAFF.put("tt:" + t.id, JSON.stringify(t));
      return json(t);
    }
    if (c === "refresh" && method === "POST") {
      if (!(owner || marketing || lead)) return fail("Not allowed.", 403);
      const o = await fetchOembed(t.url);
      if (o) { if (o.title) t.title = clip(o.title, 200); if (o.author_name) t.author = clip(o.author_name, 60); if (/^https:\/\//.test(o.thumbnail_url || "")) t.thumb = o.thumbnail_url; }
      return save();
    }
    // Staff browsers can fetch TikTok's preview themselves and hand it back (TikTok often blocks the server).
    if (c === "details" && method === "POST") {
      if (!(owner || marketing || lead)) return fail("Not allowed.", 403);
      if (body.title) t.title = clip(body.title, 200);
      if (body.author) t.author = clip(body.author, 60);
      if (/^https:\/\/[^\s]{1,1500}$/.test(String(body.thumb || ""))) t.thumb = body.thumb;
      return save();
    }
    if (c === "claim" && method === "POST") {
      if (!marketing) return fail("Only marketing staff can claim TikToks.", 403);
      if (t.claim) return fail("Already claimed by " + t.claim.name + ".");
      t.claim = { by: uid, name: me.name, at: Date.now(), amount: rateFor(me, "tiktok"), status: "pending" };
      await notify(env, "🎵 **" + me.name + "** claimed a TikTok (R$" + t.claim.amount + "): " + t.url);
      return save();
    }
    if (c === "claim" && method === "DELETE") {
      if (!t.claim || t.claim.by !== uid || t.claim.status !== "pending") return fail("You can only withdraw your own pending claim.", 403);
      t.claim = null;
      return save();
    }
    if (!owner) return fail("Owner only.", 403);
    if (method === "DELETE") { await env.STAFF.delete("tt:" + t.id); return json({ ok: true }); }
    if (method === "PATCH" && body.action === "reset") { t.claim = null; return save(); }
    if (method === "PATCH") {
      if (!t.claim) return fail("Nobody has claimed this yet.");
      const r = decide(t.claim, body);
      if (r === "invalid") return fail("That action does not apply right now.");
      if (r === "reject") t.claim = null;
      return save();
    }
  }

  // ---- Marketing campaign claims with proof ----
  // ---- Applications (owner only) ----
  if (a === "applications") {
    if (!owner) return fail("Owner only.", 403);
    if (method === "GET") return json({ applications: (await listAll(env, "app:")).sort((x, y) => y.created - x.created) });
    const rec = JSON.parse((await env.STAFF.get("app:" + b)) || "null");
    if (!rec) return fail("Not found.", 404);
    if (method === "DELETE") { await env.STAFF.delete("app:" + rec.id); return json({ ok: true }); }
    if (method === "PATCH") {
      if (["new", "reviewing", "accepted", "declined"].includes(body.status)) rec.status = body.status;
      if ("note" in body) rec.note = clip(body.note, 500);
      await env.STAFF.put("app:" + rec.id, JSON.stringify(rec));
      return json(rec);
    }
  }

  if (a === "campaigns") {
    if (method === "GET") {
      const all = (await listAll(env, "camp:")).filter(x => owner || x.by === uid).sort((x, y) => y.created - x.created);
      return json({ campaigns: all });
    }
    // Staff can check whether a DM target or server has already been claimed before they spend time on it.
    if (b === "check" && method === "POST") {
      if (!marketing) return fail("Only marketing staff can claim campaigns.", 403);
      const t = campTarget(body);
      const d = await findDuplicate(env, t);
      return json({ duplicate: !!d, message: d ? dupMsg(d, t.type === "dm" ? "@" + t.target : t.target || "That server") : "" });
    }
    if (method === "POST") {
      if (!marketing) return fail("Only marketing staff can claim campaigns.", 403);
      const t = campTarget(body);
      if (t.type === "dm" && !t.userKey) return fail("Enter the username you sent the DM advert to.");
      if (t.type === "server" && !t.nameKey && !t.code) return fail("Enter the server name and/or its invite code or link.");
      if (t.invite && !t.code) return fail("That does not look like a Discord invite. Use the code (e.g. abc123) or a discord.gg link.");
      const dup = await findDuplicate(env, t);
      if (dup) return fail(dupMsg(dup, t.type === "dm" ? "@" + t.target : t.target), 409);
      const title = t.type === "dm" ? "DM advert: " + t.target : t.type === "server" ? "Server advert: " + t.target : clip(body.title, 120);
      if (!title) return fail("Add a title.");
      const links = (Array.isArray(body.links) ? body.links : []).map(l => clip(l, 500)).filter(l => /^https?:\/\//i.test(l)).slice(0, 5);
      const imgs = (Array.isArray(body.proofs) ? body.proofs : []).slice(0, 4);
      for (const d of imgs) {
        if (typeof d !== "string" || d.length > 900000 || !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(d)) return fail("Proof images must be JPG, PNG or WebP.");
      }
      if (!links.length && !imgs.length) return fail("Attach proof: at least one screenshot or link.");
      const proofs = [];
      for (const d of imgs) { const pid = crypto.randomUUID(); await env.STAFF.put("proof:" + pid, JSON.stringify({ by: uid, data: d })); proofs.push(pid); }
      const rec = { id: crypto.randomUUID(), by: uid, name: me.name, title, description: clip(body.description, 2000), links, proofs, amount: rateFor(me, "campaign"), status: "pending", note: "", created: Date.now(), ...t };
      await env.STAFF.put("camp:" + rec.id, JSON.stringify(rec));
      await notify(env, "📣 **" + me.name + "** claimed a campaign (R$" + rec.amount + "): " + rec.title);
      return json(rec);
    }
    const rec = JSON.parse((await env.STAFF.get("camp:" + b)) || "null");
    if (!rec || (!owner && rec.by !== uid)) return fail("Not found.", 404);
    if (method === "DELETE") {
      if (!owner && !["pending", "rejected"].includes(rec.status)) return fail("Approved claims cannot be deleted.", 403);
      for (const pid of rec.proofs) await env.STAFF.delete("proof:" + pid);
      await env.STAFF.delete("camp:" + rec.id);
      return json({ ok: true });
    }
    if (method === "PATCH") {
      if (!owner) return fail("Owner only.", 403);
      const r = decide(rec, body);
      if (r === "invalid") return fail("That action does not apply right now.");
      if (r === "reject") rec.status = "rejected";
      if ("note" in body) rec.note = clip(body.note, 300);
      await env.STAFF.put("camp:" + rec.id, JSON.stringify(rec));
      return json(rec);
    }
  }
  if (a === "proof" && method === "GET") {
    const p = JSON.parse((await env.STAFF.get("proof:" + b)) || "null");
    if (!p || (!owner && p.by !== uid)) return fail("Not found.", 404);
    const m = p.data.match(/^data:(image\/[a-z]+);base64,(.+)$/);
    return new Response(Uint8Array.from(atob(m[2]), ch => ch.charCodeAt(0)), { headers: { "Content-Type": m[1], "Cache-Control": "private, max-age=3600" } });
  }

  // ---- Payments (owner) ----
  if (a === "payouts") {
    if (!owner) return fail("Owner only.", 403);
    if (method === "POST" && body.action === "approve") {
      for (const t of await listAll(env, "tt:")) if (t.claim && t.claim.by === body.user && t.claim.status === "pending") { t.claim.status = "approved"; await env.STAFF.put("tt:" + t.id, JSON.stringify(t)); }
      for (const x of await listAll(env, "camp:")) if (x.by === body.user && x.status === "pending") { x.status = "approved"; await env.STAFF.put("camp:" + x.id, JSON.stringify(x)); }
    } else if (method === "POST") {
      for (const t of await listAll(env, "tt:")) if (t.claim && t.claim.by === body.user && t.claim.status === "approved") { t.claim.status = "paid"; t.claim.paidAt = Date.now(); await env.STAFF.put("tt:" + t.id, JSON.stringify(t)); }
      for (const x of await listAll(env, "camp:")) if (x.by === body.user && x.status === "approved") { x.status = "paid"; x.paidAt = Date.now(); await env.STAFF.put("camp:" + x.id, JSON.stringify(x)); }
    }
    return json({ people: await payouts(env) });
  }
  if (a === "rates" && method === "PUT") {
    if (!owner) return fail("Owner only.", 403);
    if (body.user) {
      const u = JSON.parse((await env.STAFF.get("user:" + body.user)) || "null");
      if (!u) return fail("No such user.", 404);
      u.rates = {};
      for (const k of ["tiktok", "campaign"]) { const n = int(body[k]); if (n !== null) u.rates[k] = n; }
      await env.STAFF.put("user:" + u.id, JSON.stringify(u));
      return json({ ok: true });
    }
    cfg.rates = { tiktok: int(body.tiktok) ?? 0, campaign: int(body.campaign) ?? 0 };
    await env.STAFF.put("config", JSON.stringify(cfg));
    return json(cfg);
  }

  // ---- Owner only from here ----
  if (!["announcements", "links", "games", "roles", "users"].includes(a)) return fail("Not found.", 404);
  if (!owner && !(lead && ["announcements", "links", "users"].includes(a))) return fail("Owner or game lead only.", 403);

  if (a === "announcements" || a === "links") {
    const pre = a === "announcements" ? "ann:" : "link:";
    if (method === "POST") {
      const game = body.game && cfg.games.some(g => g.id === body.game) ? body.game : "";
      if (!owner && !myGames.includes(game)) return fail("Pick one of your games.");
      const title = clip(body.title, 120);
      if (!title) return fail("Add a title.");
      const rec = { id: crypto.randomUUID(), title, game, created: Date.now() };
      if (a === "announcements") rec.text = clip(body.text, 2000);
      else {
        if (!/^https?:\/\//i.test(body.url || "")) return fail("Link must start with http:// or https://");
        rec.url = clip(body.url, 500);
      }
      await env.STAFF.put(pre + rec.id, JSON.stringify(rec));
      return json(rec);
    }
    if (method === "DELETE") {
      const rec = JSON.parse((await env.STAFF.get(pre + b)) || "null");
      if (rec && !owner && !myGames.includes(rec.game)) return fail("That belongs to another game.", 403);
      await env.STAFF.delete(pre + b);
      return json({ ok: true });
    }
  }

  if (a === "games" || a === "roles") {
    if (method === "POST") {
      const name = clip(body.name, 40), id = slug(name);
      if (!id) return fail("Add a name.");
      if (cfg[a].some(x => x.id === id)) return fail("That already exists.");
      const e = { id, name };
      if (a === "games") { e.kind = ["game", "project", "team"].includes(body.kind) ? body.kind : "game"; e.color = /^#[0-9a-f]{6}$/i.test(body.color || "") ? body.color : "#6264a7"; e.desc = clip(body.desc, 200); e.keywords = clip(body.keywords, 200); }
      cfg[a].push(e);
      await env.STAFF.put("config", JSON.stringify(cfg));
      return json(cfg);
    }
    if (method === "PUT" && a === "games") {
      const g = cfg.games.find(x => x.id === b);
      if (!g) return fail("Not found.", 404);
      if (body.name) g.name = clip(body.name, 40);
      if (["game", "project", "team"].includes(body.kind)) g.kind = body.kind;
      if (/^#[0-9a-f]{6}$/i.test(body.color || "")) g.color = body.color;
      if ("desc" in body) g.desc = clip(body.desc, 200);
      if ("keywords" in body) g.keywords = clip(body.keywords, 200);
      await env.STAFF.put("config", JSON.stringify(cfg));
      return json(cfg);
    }
    if (method === "DELETE") {
      cfg[a] = cfg[a].filter(x => x.id !== b);
      await env.STAFF.put("config", JSON.stringify(cfg));
      const field = a === "games" ? "games" : "roles";
      for (const u of await listAll(env, "user:")) {
        if (u[field].includes(b)) { u[field] = u[field].filter(x => x !== b); await env.STAFF.put("user:" + u.id, JSON.stringify(u)); }
      }
      if (a === "games") {
        for (const p of ["item:", "ann:", "link:", "msg:", "fmeta:"]) for (const r of await listAll(env, p)) if (r.game === b) { await env.STAFF.delete(p + r.id); if (p === "fmeta:") await env.STAFF.delete("fdata:" + r.id); }
      }
      return json(cfg);
    }
  }

  if (a === "users") {
    // Owner: full control. Game lead: can add/remove people from the games they lead, and set non-lead roles.
    const strip = u => ({ id: u.id, name: u.name, avatar: u.avatar, seen: u.seen, games: u.games, roles: u.roles });
    if (method === "GET") {
      const all = (await listAll(env, "user:")).filter(u => owner || (u.id !== env.OWNER_DISCORD_ID && !u.roles.includes("game-lead")));
      return json({ users: all.sort((x, y) => y.seen - x.seen).map(strip) });
    }
    if (method === "PUT") {
      const u = JSON.parse((await env.STAFF.get("user:" + b)) || "null");
      if (!u) return fail("No such user.", 404);
      const wantG = (body.games || []).filter(g => cfg.games.some(x => x.id === g));
      const wantR = (body.roles || []).filter(r => cfg.roles.some(x => x.id === r));
      if (owner) { u.games = wantG; u.roles = wantR; }
      else {
        if (b === env.OWNER_DISCORD_ID || u.roles.includes("game-lead")) return fail("Only the owner can change this person.", 403);
        u.games = [...u.games.filter(g => !myGames.includes(g)), ...wantG.filter(g => myGames.includes(g))];
        u.roles = wantR.filter(r => r !== "game-lead");
      }
      await env.STAFF.put("user:" + u.id, JSON.stringify(u));
      return json(strip(u));
    }
    if (method === "DELETE") {
      if (!owner) return fail("Owner only.", 403);
      if (b === uid) return fail("You cannot remove yourself.");
      await env.STAFF.delete("user:" + b);
      return json({ ok: true });
    }
  }
  return fail("Not found.", 404);
}

// Any unexpected failure comes back as readable JSON instead of a blank error page.
export async function onRequest(ctx) {
  try {
    return await handle(ctx);
  } catch (e) {
    return json({ error: "Server error: " + String((e && e.message) || e).slice(0, 300) }, 500);
  }
}
