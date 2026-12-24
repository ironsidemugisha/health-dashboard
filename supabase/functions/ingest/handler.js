// Receiver for the Puls Sync Protocol v1 (docs/protocol in PulsHealth/pulshealth) and for the Apple Shortcut.
const USER = "5ea4d000-0000-4000-8000-000000000001"; // PulsHealth's default user: this server has exactly one
const MAX_WIRE = 16 << 20, MAX_TEXT = 48 << 20, MAX_LINE = 4 << 20;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KINDS = { quantity: 0, category: 0, workout: "workout", heartbeatSeries: "heartbeats", ecg: "ecg", stateOfMind: "stateOfMind", medicationDose: "medicationDose" };
const HR = "HKQuantityTypeIdentifierHeartRate";

class Bad extends Error { constructor(msg, status = 400, body) { super(msg); this.status = status; this.body = body; } }
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const badVersion = () => new Bad("", 400, { error: "unsupported protocol version", supportedVersions: [1] });

export async function sha256(s) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function readBody(req) {
  const enc = (req.headers.get("content-encoding") || "identity").toLowerCase();
  if (enc !== "gzip" && enc !== "identity") throw new Bad(`unsupported Content-Encoding "${enc}"`);
  const raw = new Uint8Array(await req.arrayBuffer());
  if (raw.length > MAX_WIRE) throw new Bad("body too large", 413);
  let stream = new Blob([raw]).stream();
  // A proxy may already have decompressed the body, so look at the bytes too.
  if (raw[0] === 0x1f && raw[1] === 0x8b) stream = stream.pipeThrough(new DecompressionStream("gzip"));
  const parts = [], dec = new TextDecoder("utf-8", { fatal: true }), reader = stream.getReader();
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_TEXT) { reader.cancel().catch(() => {}); throw new Bad("decompressed body too large", 413); }
      parts.push(dec.decode(value, { stream: true }));
    }
    parts.push(dec.decode());
  } catch (e) { if (e instanceof Bad) throw e; throw new Bad("body is not valid gzip or UTF-8"); }
  return parts.join("");
}

const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
function time(v, name, required = true) {
  if (v === undefined || v === null || v === 0) { if (required) throw new Bad(`${name} is required`); return null; }
  if (typeof v !== "number" || !(v >= -62135596800000 && v <= 253402300799999)) throw new Bad(`${name} is out of range`);
  return v;
}
function uuid(v, name) { if (typeof v !== "string" || !UUID.test(v)) throw new Bad(`${name} is not a UUID`); return v.toLowerCase(); }
const str = (v, name) => { if (typeof v !== "string" || !v) throw new Bad(`${name} is required`); return v; };
const num = (v) => (typeof v === "number" && isFinite(v) ? v : null);

function sample(o, i) {
  const at = `sample ${i}`;
  const s = { u: uuid(o.uuid, `${at} uuid`), t: str(o.type, `${at} type`), k: o.kind, s: time(o.start, `${at} start`), src: o.sourceName || o.sourceBundleID || "" };
  if (!Object.hasOwn(KINDS, o.kind)) throw new Bad(`${at}: invalid kind "${o.kind}"`);
  s.e = time(o.end, `${at} end`, false) ?? s.s;
  if (KINDS[o.kind] && (o[KINDS[o.kind]] === undefined || o[KINDS[o.kind]] === null)) throw new Bad(`${at}: missing ${KINDS[o.kind]}`);
  if (o.kind === "quantity") s.v = num(o.value);
  if (o.kind === "category") { if (!Number.isInteger(o.category) || Math.abs(o.category) > 32767) throw new Bad(`${at}: missing category`); s.c = o.category; }
  if (o.kind === "workout") {
    const w = o.workout, hr = w.statisticsDetail?.[HR];
    if (typeof w.duration !== "number") throw new Bad(`${at}: workout duration is required`);
    s.w = { type: str(w.activityType, `${at} activityType`), dur: w.duration, kcal: num(w.totalEnergyKcal), dist: num(w.totalDistanceMeters), avg: num(hr?.avg) ?? num(w.statistics?.[HR]), max: num(hr?.max) };
  }
  return s;
}

export function parseBatch(text) {
  const lines = text.split("\n").filter((l) => l.trim());
  const parse = (l, i) => { if (l.length > MAX_LINE) throw new Bad("line too long", 413); let o; try { o = JSON.parse(l); } catch { throw new Bad(`line ${i + 1} is not JSON`); } if (!isObj(o)) throw new Bad(`line ${i + 1} is not an object`); return o; };
  if (!lines.length) throw new Bad("empty body");
  const h = parse(lines[0], 0);
  if (h.schemaVersion !== undefined && h.schemaVersion !== null && h.schemaVersion !== 1) throw badVersion();
  uuid(h.batchID, "batchID"); str(h.deviceID, "deviceID"); str(h.type, "type");
  if (!["backfill", "incremental", "manual", "reconciliation"].includes(h.reason)) throw new Bad("invalid reason");
  time(h.exportedAt, "exportedAt");
  const count = (k, req) => { const v = h[k] ?? (req ? undefined : 0); if (!Number.isInteger(v) || v < 0) throw new Bad(`${k} is invalid`); if (v > 100000) throw new Bad(`${k} is too large`, 413); return v; };
  const plan = [["sample", count("sampleCount", true)], ["deleted", count("deletionCount", true)], ["route", count("routeCount")], ["series", count("seriesCount")],
    ["aggregate", count("aggregateCount")], ["activitySummary", count("activitySummaryCount")], ["profile", count("profileCount")]];
  if (plan[6][1] > 1) throw new Bad("profileCount is invalid");
  const want = plan.reduce((a, [, c]) => a + c, 0);
  if (lines.length - 1 !== want) throw new Bad(`header declares ${want} lines, body has ${lines.length - 1}`);
  const out = { samples: [], deletions: [], aggregates: [], summaries: 0, probe: want === 0 };
  const days = new Set(), wrappers = plan.slice(1).map(([k]) => k);
  let n = 1, routePoints = 0, seriesPoints = 0;
  for (const [kind, c] of plan) for (let i = 0; i < c; i++, n++) {
    const o = parse(lines[n], n);
    if (kind === "sample") {
      if (wrappers.some((w) => w in o)) throw new Bad(`line ${n + 1}: expected a sample`);
      out.samples.push(sample(o, i + 1)); continue;
    }
    const p = o[kind];
    if (!isObj(p)) throw new Bad(`line ${n + 1}: expected ${kind}`);
    if (kind === "deleted") { str(p.type, "deleted type"); out.deletions.push(uuid(p.uuid, "deleted uuid")); }
    else if (kind === "route" || kind === "series") {
      // Checked, then discarded: this dashboard has no maps or in-workout curves.
      uuid(p.workoutUUID, `${kind} workoutUUID`); if (!Array.isArray(p.points)) throw new Bad(`${kind} points are required`);
      if (p.points.length > 4000) throw new Bad(`too many ${kind} points`, 413);
      for (const q of p.points) time(q?.t, `${kind} point t`);
      if (kind === "route") routePoints += p.points.length; else { str(p.type, "series type"); seriesPoints += p.points.length; }
    } else if (kind === "aggregate") {
      str(p.type, "aggregate type");
      if (!["sum", "average", "min", "max", "mostRecent", "duration"].includes(p.func)) throw new Bad("aggregate func is invalid");
      if (!["minute", "hour", "day", "week", "month"].includes(p.intervalUnit) || !Number.isInteger(p.intervalValue) || p.intervalValue < 1) throw new Bad("aggregate interval is invalid");
      if (!["all", "watch", "iphone"].includes(p.deviceFilter)) throw new Bad("aggregate deviceFilter is invalid");
      const s = time(p.bucketStart, "bucketStart"); if (time(p.bucketEnd, "bucketEnd") <= s) throw new Bad("bucketEnd must be after bucketStart");
      out.aggregates.push({ type: p.type, func: p.func, n: p.intervalValue, unit: p.intervalUnit, dev: p.deviceFilter, s, v: num(p.value) });
    } else if (kind === "activitySummary") {
      const d = time(p.date, "activitySummary date");
      if (p.moveMode != null && p.moveMode !== 0 && p.moveMode !== 1) throw new Bad("moveMode is invalid");
      days.add(p.localDate || new Date(d + (p.temporalContext?.utcOffsetSeconds || 0) * 1000).toISOString().slice(0, 10));
    }
  }
  out.summaries = days.size;
  return { batch: out, routePoints, seriesPoints };
}

// Shortcut ----------------------------------------------------------------------
const LABELS = {
  steps: ["steps"], "walking + running distance": ["distance", { mi: 1.609344, km: 1, m: 0.001, ft: 0.0003048 }], "active calories": ["active_kcal", { kcal: 1, cal: 1, kj: 0.239006 }],
  "respiratory rate": ["resp_rate"], "oxygen saturation": ["spo2"], "blood oxygen": ["spo2"], "body temperature": ["body_temp"], weight: ["weight", { lb: 0.45359237, lbs: 0.45359237, kg: 1, st: 6.35029318 }],
  "vo2 max": ["vo2max"], "body fat percentage": ["body_fat"], "lean body mass": ["lean_mass", { lb: 0.45359237, lbs: 0.45359237, kg: 1, st: 6.35029318 }],
};
const MONTHS = "jan feb mar apr may jun jul aug sep oct nov dec".split(" ");
/** The calendar day of a date the Shortcut wrote, as shown on the phone. */
export function shortcutDay(s) {
  let m = /^\s*(\d{4})-(\d\d)-(\d\d)/.exec(s); if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /([a-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})/i.exec(s);
  if (m && MONTHS.includes(m[1].toLowerCase())) return `${m[3]}-${String(MONTHS.indexOf(m[1].toLowerCase()) + 1).padStart(2, "0")}-${m[2].padStart(2, "0")}`;
  return null;
}
export function parseShortcut(text) {
  const rows = [], skipped = [];
  if (!/^\s*v1\b/.test(text)) throw new Bad("expected a body that starts with v1");
  for (const line of text.split(/\r?\n/).slice(1)) {
    if (!line.trim()) continue;
    const [label, when, value, unit = ""] = line.split("\t"), L = LABELS[(label || "").trim().toLowerCase()], day = shortcutDay(when || "");
    const lead = /^\s*(-?\d[\d,]*(?:\.\d+)?|\.\d+)\s*(.*)$/.exec((value || "").replace(/[\u00a0\u202f]/g, " "));
    if (!day || !lead) { skipped.push(line.slice(0, 80)); continue; }
    let v = Number(lead[1].replace(/,/g, "")), u = (unit.trim() || lead[2].trim()).toLowerCase();
    let metric = L?.[0] ?? "x_" + label.trim().replace(/[^A-Za-z0-9]+/g, "");
    if (L?.[1]) { const f = L[1][u]; if (f === undefined) { skipped.push(line.slice(0, 80)); continue; } v *= f; }
    if (metric === "spo2" || metric === "body_fat") { if (v <= 1.5) v *= 100; }
    if (metric === "body_temp" && (u.includes("f") || v > 60)) v = (v - 32) / 1.8;
    rows.push({ day, metric, v, type: label.trim() });
  }
  return { rows, skipped };
}

// Routes -------------------------------------------------------------------------
export async function handle(req, rpc) {
  const path = new URL(req.url).pathname.replace(/^.*?\/ingest(?=\/|$)/, "").replace(/\/+$/, "") || "/";
  try {
    if (path === "/healthz") return json({ ok: true });
    const isShortcut = path === "/shortcut";
    if (!isShortcut && !path.startsWith("/v1/")) return json({ error: "not found" }, 404);
    const token = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.get("authorization") || "")?.[1];
    if (!token || !(await rpc("srv_auth", { p_hash: await sha256(token), p_label: isShortcut ? "shortcut" : "pulshealth" }))) {
      await req.arrayBuffer().catch(() => {}); // leave nothing unread on a reused connection
      return json({ error: "wrong or missing token" }, 401);
    }
    if (isShortcut) {
      if (req.method !== "POST") return json({ error: "use POST" }, 405);
      const body = await readBody(req); let text = body;
      try { text = JSON.parse(body).text ?? body; } catch { /* plain text is fine */ }
      const { rows, skipped } = parseShortcut(String(text));
      const r = await rpc("srv_shortcut", { p: { rows } });
      await rpc("srv_process", { lim: 6 }).catch(() => {});
      return json(skipped.length ? { ...r, lines_skipped: skipped } : r);
    }
    const ver = req.headers.get("x-puls-protocol");
    if (ver !== null && ver.trim() !== "1") throw badVersion();
    const user = req.headers.get("x-user-id");
    if (user !== null && !UUID.test(user)) throw new Bad("X-User-ID is not a UUID");
    if (user !== null && user.toLowerCase() !== USER) return json({ error: "this token belongs to another user ID" }, 403);
    if (path === "/v1/capabilities" && req.method === "GET") return json({ protocolVersions: [1], features: ["batches"], server: "health-dashboard", version: "1" });
    if (path !== "/v1/batches") return json({ error: "not found" }, 404);
    if (req.method !== "POST") return json({ error: "use POST" }, 405);
    const { batch, routePoints, seriesPoints } = parseBatch(await readBody(req));
    const r = await rpc("srv_ingest", { p: batch });
    // Stored. Rebuilding the affected days is a bonus here: the two-minute job finishes whatever is left.
    if (!batch.probe) await rpc("srv_process", { lim: 4 }).catch(() => {});
    return json({ ...r, routePoints, seriesPoints });
  } catch (e) {
    if (e instanceof Bad) return json(e.body ?? { error: e.message }, e.status);
    console.error("ingest failed:", e?.message);
    return json({ error: "temporary storage problem" }, 503);
  }
}
