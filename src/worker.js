// Humblebee — a one-person, no-likes, no-comments brag feed.
// Static pages live in /public. This Worker handles /api/* and /photo/*.

const MAX_PHOTOS = 10;
const MAX_PHOTO_BYTES = 15 * 1024 * 1024;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const { pathname } = url;
    const method = request.method;

    try {
      if (pathname.startsWith("/photo/") && method === "GET") return getPhoto(pathname.slice(7), request, env);

      if (pathname === "/api/posts" && method === "GET") return listPosts(env);
      if (pathname === "/api/settings" && method === "GET") return getSettings(env);
      if (pathname === "/api/view" && method === "POST") return recordView(request, env);
      if (pathname === "/api/login" && method === "POST") return login(request, env);

      // Everything below needs the admin token.
      if (pathname.startsWith("/api/")) {
        const authErr = await requireAdmin(request, env);
        if (authErr) return authErr;

        if (pathname === "/api/photos" && method === "PUT") return putPhoto(request, env);
        if (pathname === "/api/posts" && method === "POST") return createPost(request, env);
        const m = pathname.match(/^\/api\/posts\/([\w-]+)$/);
        if (m && method === "PUT") return updatePost(m[1], request, env);
        if (m && method === "DELETE") return deletePost(m[1], env);
        if (pathname === "/api/settings" && method === "PUT") return putSettings(request, env);
        if (pathname === "/api/stats" && method === "GET") return getStats(env);
        if (pathname === "/api/check" && method === "GET") return json({ ok: true });
      }
      return json({ error: "Not found" }, 404);
    } catch (err) {
      console.error(err);
      return json({ error: "Something went wrong: " + (err && err.message) }, 500);
    }
  },
};

// ---------- helpers ----------
function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function adminToken(env) {
  return sha256Hex("humblebee-admin::" + env.ADMIN_PASSWORD);
}

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function requireAdmin(request, env) {
  if (!env.ADMIN_PASSWORD) {
    return json({ error: "Admin password isn't set yet. Add an ADMIN_PASSWORD secret to the humblebee Worker in Cloudflare." }, 503);
  }
  const auth = request.headers.get("authorization") || "";
  const token = auth.replace(/^Bearer\s+/i, "");
  if (!safeEqual(token, await adminToken(env))) return json({ error: "Not signed in" }, 401);
  return null;
}

function rowToPost(r) {
  return { id: r.id, caption: r.caption, location: r.location, post_date: r.post_date, photos: JSON.parse(r.photos || "[]"), created_at: r.created_at };
}

function cleanPostBody(body) {
  const photos = Array.isArray(body.photos) ? body.photos.filter((k) => typeof k === "string" && /^[\w-]+$/.test(k)) : [];
  if (photos.length < 1) throw new HttpError("Add at least one photo.");
  if (photos.length > MAX_PHOTOS) throw new HttpError(`A post can have at most ${MAX_PHOTOS} photos.`);
  const post_date = /^\d{4}-\d{2}-\d{2}$/.test(body.post_date || "") ? body.post_date : new Date().toISOString().slice(0, 10);
  return {
    caption: String(body.caption || "").slice(0, 5000),
    location: String(body.location || "").slice(0, 120),
    post_date,
    photos,
  };
}

class HttpError extends Error {}

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    throw new HttpError("Bad request");
  }
}

function wrap(fn) {
  return fn().catch((e) => (e instanceof HttpError ? json({ error: e.message }, 400) : Promise.reject(e)));
}

// ---------- public ----------
async function listPosts(env) {
  const { results } = await env.DB.prepare("SELECT * FROM posts ORDER BY post_date DESC, created_at DESC").all();
  return json({ posts: results.map(rowToPost) });
}

async function getSettings(env) {
  const { results } = await env.DB.prepare("SELECT key, value FROM settings").all();
  const s = {};
  for (const r of results) s[r.key] = r.value;
  return json(s);
}

// Photos only load inside the site itself. Opening a photo's address directly,
// "Open image in new tab", or embedding it on another website gets a 403.
function photoRequestAllowed(request) {
  const dest = request.headers.get("sec-fetch-dest");
  const site = request.headers.get("sec-fetch-site");
  if (dest && dest !== "image") return false;          // typed into the address bar, opened in a tab, fetched by a script
  if (site && site !== "same-origin") return false;     // hotlinked from another site
  if (!dest && !site) {
    // Older browsers without Sec-Fetch headers: fall back to the Referer.
    const ref = request.headers.get("referer");
    if (!ref) return false;
    try { if (new URL(ref).host !== new URL(request.url).host) return false; } catch { return false; }
  }
  return true;
}

async function getPhoto(key, request, env) {
  if (!/^[\w-]+$/.test(key)) return new Response("Not found", { status: 404 });
  if (!photoRequestAllowed(request)) {
    return new Response("Photos can only be viewed on the site.", { status: 403, headers: { "cache-control": "no-store", "vary": "Sec-Fetch-Dest, Sec-Fetch-Site, Referer" } });
  }
  const { value, metadata } = await env.PHOTOS.getWithMetadata(key, { type: "arrayBuffer", cacheTtl: 86400 });
  if (!value) return new Response("Not found", { status: 404 });
  return new Response(value, {
    headers: {
      "content-type": (metadata && metadata.type) || "image/jpeg",
      // Private browser cache only, and keyed on how it was requested so a direct visit can't reuse it.
      "cache-control": "private, max-age=86400",
      "vary": "Sec-Fetch-Dest, Sec-Fetch-Site, Referer",
      "content-disposition": "inline",
      "x-robots-tag": "noindex, noimageindex, noarchive, noai, noimageai",
      "x-content-type-options": "nosniff",
      "cross-origin-resource-policy": "same-origin",
    },
  });
}

async function recordView(request, env) {
  let body = {};
  try { body = await request.json(); } catch {}
  const ip = request.headers.get("cf-connecting-ip") || "";
  const ua = request.headers.get("user-agent") || "";
  if (/bot|crawl|spider|preview|facebookexternalhit|slurp/i.test(ua)) return json({ ok: true });
  const now = Date.now();
  const day = new Date(now - 7 * 3600 * 1000).toISOString().slice(0, 10); // Mountain-ish day
  // Visitors are counted with a one-way hash, never stored as IPs.
  const visitor = (await sha256Hex(ip + "|" + ua + "|humblebee")).slice(0, 16);
  const country = (request.cf && request.cf.country) || "";
  let referrer = "";
  try { referrer = body.referrer ? new URL(body.referrer).hostname : ""; } catch {}
  const path = String(body.path || "/").slice(0, 100);
  await env.DB.prepare("INSERT INTO views (ts, day, visitor, path, country, referrer) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(now, day, visitor, path, country, referrer).run();
  return json({ ok: true });
}

async function login(request, env) {
  return wrap(async () => {
    if (!env.ADMIN_PASSWORD) {
      return json({ error: "Admin password isn't set yet. Add an ADMIN_PASSWORD secret to the humblebee Worker in Cloudflare." }, 503);
    }
    const body = await readJson(request);
    await new Promise((r) => setTimeout(r, 400)); // slow down guessing
    if (!safeEqual(String(body.password || ""), env.ADMIN_PASSWORD)) return json({ error: "Wrong password" }, 401);
    return json({ token: await adminToken(env) });
  });
}

// ---------- admin ----------
async function putPhoto(request, env) {
  const type = request.headers.get("content-type") || "image/jpeg";
  if (!/^image\/(jpeg|png|webp|gif)$/.test(type)) return json({ error: "Photos must be JPEG, PNG, WebP or GIF." }, 400);
  const buf = await request.arrayBuffer();
  if (buf.byteLength === 0) return json({ error: "Empty photo" }, 400);
  if (buf.byteLength > MAX_PHOTO_BYTES) return json({ error: "That photo is too large." }, 400);
  const key = crypto.randomUUID().replace(/-/g, "");
  await env.PHOTOS.put(key, buf, { metadata: { type } });
  return json({ key });
}

async function createPost(request, env) {
  return wrap(async () => {
    const p = cleanPostBody(await readJson(request));
    const id = crypto.randomUUID();
    const now = Date.now();
    await env.DB.prepare("INSERT INTO posts (id, caption, location, post_date, photos, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(id, p.caption, p.location, p.post_date, JSON.stringify(p.photos), now).run();
    return json({ post: { id, ...p, created_at: now } });
  });
}

async function updatePost(id, request, env) {
  return wrap(async () => {
    const existing = await env.DB.prepare("SELECT * FROM posts WHERE id = ?").bind(id).first();
    if (!existing) return json({ error: "Post not found" }, 404);
    const p = cleanPostBody(await readJson(request));
    await env.DB.prepare("UPDATE posts SET caption = ?, location = ?, post_date = ?, photos = ? WHERE id = ?")
      .bind(p.caption, p.location, p.post_date, JSON.stringify(p.photos), id).run();
    const removed = JSON.parse(existing.photos || "[]").filter((k) => !p.photos.includes(k));
    await Promise.all(removed.map((k) => env.PHOTOS.delete(k)));
    return json({ post: { id, ...p, created_at: existing.created_at } });
  });
}

async function deletePost(id, env) {
  const existing = await env.DB.prepare("SELECT * FROM posts WHERE id = ?").bind(id).first();
  if (!existing) return json({ error: "Post not found" }, 404);
  await env.DB.prepare("DELETE FROM posts WHERE id = ?").bind(id).run();
  await Promise.all(JSON.parse(existing.photos || "[]").map((k) => env.PHOTOS.delete(k)));
  return json({ ok: true });
}

async function putSettings(request, env) {
  return wrap(async () => {
    const body = await readJson(request);
    const stmts = [];
    const limits = { name: 60, sayhi: 600 };
    for (const key of Object.keys(limits)) {
      if (typeof body[key] === "string") {
        stmts.push(env.DB.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(key, body[key].slice(0, limits[key])));
      }
    }
    if (stmts.length) await env.DB.batch(stmts);
    return getSettings(env);
  });
}

async function getStats(env) {
  const today = new Date(Date.now() - 7 * 3600 * 1000).toISOString().slice(0, 10);
  const since = new Date(Date.now() - 7 * 3600 * 1000 - 29 * 86400000).toISOString().slice(0, 10);
  const [totals, todayRow, byDay, countries, referrers] = await env.DB.batch([
    env.DB.prepare("SELECT COUNT(*) AS views, COUNT(DISTINCT visitor) AS visitors FROM views"),
    env.DB.prepare("SELECT COUNT(*) AS views, COUNT(DISTINCT visitor) AS visitors FROM views WHERE day = ?").bind(today),
    env.DB.prepare("SELECT day, COUNT(*) AS views, COUNT(DISTINCT visitor) AS visitors FROM views WHERE day >= ? GROUP BY day ORDER BY day").bind(since),
    env.DB.prepare("SELECT country, COUNT(DISTINCT visitor) AS visitors FROM views WHERE country != '' GROUP BY country ORDER BY visitors DESC LIMIT 6"),
    env.DB.prepare("SELECT referrer, COUNT(*) AS views FROM views WHERE referrer != '' GROUP BY referrer ORDER BY views DESC LIMIT 6"),
  ]);
  return json({
    total: totals.results[0],
    today: todayRow.results[0],
    byDay: byDay.results,
    since,
    countries: countries.results,
    referrers: referrers.results,
  });
}
