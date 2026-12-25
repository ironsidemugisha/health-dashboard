// One-time login setup, push key, scheduled pushes and a test push.
import { newVapid, send } from "./webpush.js";
const SITE = "https://ironsidemugisha.github.io";
const cors = { "Access-Control-Allow-Origin": SITE, "Access-Control-Allow-Headers": "authorization, content-type, apikey", "Access-Control-Allow-Methods": "GET, POST, OPTIONS", Vary: "Origin" };
const json = (b, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...cors, "Content-Type": "application/json" } });
const hex = async (s) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, "0")).join("");

async function deliver(subs, note, vapid) {
  const dead = [], live = [], errs = [];
  for (const s of subs) {
    try {
      const r = await send(s, note, vapid, SITE); await r.body?.cancel();
      if (r.ok) live.push(s.endpoint); else { errs.push(r.status); if (r.status === 404 || r.status === 410) dead.push(s.endpoint); }
    } catch (e) { errs.push(String(e?.message).slice(0, 80)); }
  }
  return { dead, live, err: errs.length ? errs.join(", ") : null };
}

/** env: { rpc, createUser(id, email, password) -> {id}|{error}, whoami(jwt) -> user id | null } */
export async function handle(req, env) {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  const path = new URL(req.url).pathname.replace(/^.*?\/app(?=\/|$)/, "");
  const { rpc } = env;
  try {
    if (req.method !== "POST") return json({ error: "use POST" }, 405);
    if (path === "/claim") {
      const { code, email, password } = await req.json().catch(() => ({}));
      if (typeof code !== "string" || typeof email !== "string" || typeof password !== "string") return json({ error: "Fill in every field." }, 400);
      if (password.length < 12) return json({ error: "Use a password of at least 12 characters." }, 400);
      const id = await rpc("srv_reserve_owner", { p_hash: await hex(code.trim()) });
      if (!id) return json({ error: "That setup code is wrong or already used." }, 403);
      const u = await env.createUser(id, email.trim(), password);
      if (!u.id) return json({ error: u.error || "Could not create the login." }, 400);
      await rpc("srv_set_owner", { p_id: u.id });
      return json({ ok: true });
    }
    if (path === "/push") {
      const q = await rpc("srv_push_queue", { p_secret: req.headers.get("x-cron-secret") || "" });
      if (!q) return json({ error: "not allowed" }, 401);
      const vapid = await rpc("srv_vapid", {});
      for (const a of q.alerts) {
        const r = await deliver(q.subs, { title: a.title, body: a.body, tag: a.kind }, vapid);
        await rpc("srv_push_done", { p_id: a.id, p_ok: r.live.length, p_err: r.err, p_dead: r.dead, p_live: r.live });
      }
      return json({ handled: q.alerts.length });
    }
    // Everything below needs the owner's login.
    const jwt = /^Bearer\s+(\S+)$/i.exec(req.headers.get("authorization") || "")?.[1];
    const id = jwt && (await env.whoami(jwt));
    if (!id || !(await rpc("srv_is_owner", { p_id: id }))) return json({ error: "sign in first" }, 401);
    if (path === "/push-key") {
      let v = await rpc("srv_vapid", {});
      if (!v) { const n = await newVapid(); v = await rpc("srv_vapid", { p_pub: n.pub, p_priv: n.priv }); }
      return json({ key: v.pub });
    }
    if (path === "/test-push") {
      const subs = await rpc("srv_subs", {}), r = await deliver(subs, { title: "Test alert", body: "Alerts work on this device.", tag: "test" }, await rpc("srv_vapid", {}));
      return json({ devices: subs.length, delivered: r.live.length, error: r.err });
    }
    return json({ error: "not found" }, 404);
  } catch (e) { console.error("app failed:", e?.message); return json({ error: "Something failed on the server. Try again." }, 500); }
}
