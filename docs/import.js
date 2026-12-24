// Reads Apple Health's export.zip on this device and uploads only daily values and workouts.
const LIVE = { // type: [metric, how, factor by unit]
  StepCount: ["steps", "sum"], DistanceWalkingRunning: ["distance", "sum", { km: 1, mi: 1.609344, m: 0.001 }], ActiveEnergyBurned: ["active_kcal", "sum", { kcal: 1, Cal: 1, kJ: 0.239006 }],
  RestingHeartRate: ["resting_hr", "avg"], HeartRateVariabilitySDNN: ["hrv", "night"], HeartRateVariabilityRMSSD: ["hrv_rmssd", "night"], RespiratoryRate: ["resp_rate", "avg"], OxygenSaturation: ["spo2", "avg"],
  BodyTemperature: ["body_temp", "avg"], BodyMass: ["weight", "avg", { kg: 1, lb: 0.45359237, st: 6.35029318 }], VO2Max: ["vo2max", "avg"], BodyFatPercentage: ["body_fat", "avg"], LeanBodyMass: ["lean_mass", "avg", { kg: 1, lb: 0.45359237, st: 6.35029318 }], HeartRate: ["hr", "hr"],
};
const SLEEP = { AsleepUnspecified: 1, Asleep: 1, AsleepCore: 3, AsleepDeep: 4, AsleepREM: 5 }, STAGE = { 1: "asleep", 3: "core", 4: "deep", 5: "rem" };
export const cleanSource = (s) => (/hume/i.test(s) ? "Hume" : /strava/i.test(s) ? "Strava" : /iphone/i.test(s) ? "iPhone" : s ? s.slice(0, 60) : "Unknown");
const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" });
const hours = new Map();
/** New York calendar day, wake-up day (6 PM to 6 PM) and hour of an instant, remembered per hour. */
export function local(ms) {
  const k = Math.floor(ms / 36e5); let v = hours.get(k);
  if (!v) { const p = Object.fromEntries(fmt.formatToParts(k * 36e5).map((x) => [x.type, x.value])), day = `${p.year}-${p.month}-${p.day}`, h = +p.hour; v = { day, h, wake: h >= 18 ? new Date(Date.parse(day + "T12:00Z") + 864e5).toISOString().slice(0, 10) : day }; hours.set(k, v); }
  return v;
}
/** "2024-06-01 07:30:00 -0400" to epoch ms. */
export const stamp = (s) => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10), +s.slice(11, 13), +s.slice(14, 16), +s.slice(17, 19)) - (s[20] === "-" ? -1 : 1) * (+s.slice(21, 23) * 60 + +s.slice(23, 25)) * 6e4;
const unesc = (s) => s.replace(/&(amp|lt|gt|quot|apos|#\d+);/g, (_, e) => ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" })[e] ?? String.fromCharCode(+e.slice(1)));
const attr = (tag, name) => { const i = tag.indexOf(` ${name}="`); if (i < 0) return null; const a = i + name.length + 3; return unesc(tag.slice(a, tag.indexOf('"', a))); };

export async function xmlStream(file) {
  if (/\.xml$/i.test(file.name)) return { stream: file.stream(), size: file.size };
  const tail = new DataView(await file.slice(Math.max(0, file.size - 70000)).arrayBuffer()), base = Math.max(0, file.size - 70000);
  let e = tail.byteLength - 22; while (e >= 0 && tail.getUint32(e, true) !== 0x06054b50) e--;
  if (e < 0) throw new Error("this is not a zip file. Pick the export.zip that Health made.");
  let n = tail.getUint16(e + 10, true), size = tail.getUint32(e + 12, true), off = tail.getUint32(e + 16, true);
  if (off === 0xffffffff || n === 0xffff || size === 0xffffffff) { // zip64
    const at = Number(tail.getBigUint64(e - 20 + 8, true)), z = new DataView(await file.slice(at, at + 56).arrayBuffer());
    n = Number(z.getBigUint64(32, true)); size = Number(z.getBigUint64(40, true)); off = Number(z.getBigUint64(48, true)); }
  const cd = new DataView(await file.slice(off, off + size).arrayBuffer()), dec = new TextDecoder(); let p = 0, best = null;
  for (let i = 0; i < n && p + 46 <= cd.byteLength; i++) {
    const nl = cd.getUint16(p + 28, true), xl = cd.getUint16(p + 30, true), cl = cd.getUint16(p + 32, true), name = dec.decode(new Uint8Array(cd.buffer, p + 46, nl));
    const f = { name, method: cd.getUint16(p + 10, true), c: cd.getUint32(p + 20, true), u: cd.getUint32(p + 24, true), at: cd.getUint32(p + 42, true) };
    for (let x = p + 46 + nl; x + 4 <= p + 46 + nl + xl; x += 4 + cd.getUint16(x + 2, true)) if (cd.getUint16(x, true) === 1) { let q = x + 4; for (const k of ["u", "c", "at"]) if (f[k] === 0xffffffff) { f[k] = Number(cd.getBigUint64(q, true)); q += 8; } }
    if (/\.xml$/i.test(name) && !/cda/i.test(name) && (!best || f.u > best.u)) best = f;
    p += 46 + nl + xl + cl;
  }
  if (!best) throw new Error("there is no export.xml inside this zip.");
  const h = new DataView(await file.slice(best.at, best.at + 30).arrayBuffer()), start = best.at + 30 + h.getUint16(26, true) + h.getUint16(28, true), body = file.slice(start, start + best.c).stream();
  return { stream: best.method === 0 ? body : body.pipeThrough(new DecompressionStream("deflate-raw")), size: best.u };
}

export async function parseExport(stream, progress = () => {}) {
  const agg = new Map(), sleep = new Map(), inv = new Map(), workouts = []; let hrT = new Float64Array(1 << 16), hrB = new Uint8Array(1 << 16), hrS = new Uint8Array(1 << 16), hrN = 0, w = null, done = 0; const srcs = [];
  const add = (day, metric, src, v) => { const k = `${day}|${metric}|${src}`, a = agg.get(k); if (a) { a.s += v; a.n++; if (v < a.lo) a.lo = v; if (v > a.hi) a.hi = v; } else agg.set(k, { s: v, n: 1, lo: v, hi: v }); };
  const count = (src, type, a, b) => { const k = src + "|" + type, i = inv.get(k); if (i) { i.n++; if (a < i.a) i.a = a; if (b > i.b) i.b = b; } else inv.set(k, { n: 1, a, b }); };
  const record = (tag) => {
    const t = attr(tag, "type"); if (!t) return; const short = t.replace(/^HK(Quantity|Category|Data)TypeIdentifier/, ""), src = cleanSource(attr(tag, "sourceName")), a = stamp(attr(tag, "startDate")), b = stamp(attr(tag, "endDate"));
    count(src, t, a, b);
    if (short === "SleepAnalysis") { const c = SLEEP[(attr(tag, "value") || "").replace("HKCategoryValueSleepAnalysis", "")]; if (c && b > a) { const k = `${local(b).wake}|${src}`; (sleep.get(k) || sleep.set(k, []).get(k)).push([a, b, c]); } return; }
    const L = LIVE[short]; if (!L) return; let v = Number(attr(tag, "value")); if (!isFinite(v)) return; const unit = attr(tag, "unit") || "", d = local(a);
    if (L[2]) { if (!(unit in L[2])) return; v *= L[2][unit]; }
    if (L[0] === "spo2" || L[0] === "body_fat") { if (v <= 1.5) v *= 100; } if (L[0] === "body_temp" && unit === "degF") v = (v - 32) / 1.8;
    if (L[1] === "hr") { if (hrN === hrT.length) { const g = (o, T) => { const x = new T(o.length * 2); x.set(o); return x; }; hrT = g(hrT, Float64Array); hrB = g(hrB, Uint8Array); hrS = g(hrS, Uint8Array); } let s = srcs.indexOf(src); if (s < 0) s = srcs.push(src) - 1; hrT[hrN] = a; hrB[hrN] = Math.min(255, Math.round(v)); hrS[hrN++] = s; add(d.day, "hr", src, v); }
    else if (L[1] === "night") { if (d.h >= 18 || d.h < 12) add(d.wake, L[0], src, v); else add(d.day, L[0] + "~day", src, v); }
    else add(d.day, L[0], src, v);
  };
  const stat = (tag) => { const t = attr(tag, "type"), u = attr(tag, "unit"), n = (k) => { const v = attr(tag, k); return v === null ? null : Number(v); };
    if (/HeartRate$/.test(t)) { w.avg = n("average"); w.max = n("maximum"); } if (/ActiveEnergyBurned$/.test(t)) w.kcal = n("sum") * (u === "kJ" ? 0.239006 : 1); if (/Distance/.test(t)) w.dist = n("sum") * ({ km: 1000, mi: 1609.344, m: 1, yd: 0.9144 }[u] ?? NaN) || null; };
  const open = (tag, closed) => { const src = cleanSource(attr(tag, "sourceName")), a = stamp(attr(tag, "startDate")), b = stamp(attr(tag, "endDate")), n = (k) => { const v = attr(tag, k); return v === null ? null : Number(v); };
    w = { type: attr(tag, "workoutActivityType").replace("HKWorkoutActivityType", "").replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase().replace("traditional_", ""), a, b, src, dur: (n("duration") ?? (b - a) / 6e4) * ({ min: 60, s: 1, sec: 1, hr: 3600 }[attr(tag, "durationUnit") || "min"] ?? 60), kcal: n("totalEnergyBurned"), dist: n("totalDistance") === null ? null : n("totalDistance") * ({ km: 1000, mi: 1609.344, m: 1 }[attr(tag, "totalDistanceUnit")] ?? NaN) || null, avg: null, max: null };
    count(src, "HKWorkoutTypeIdentifier", a, b); if (closed) { workouts.push(w); w = null; } };

  const rd = stream.pipeThrough(new TextDecoderStream()).getReader(); let buf = "";
  for (;;) {
    const { done: end, value } = await rd.read(); if (end) break; buf += value; done += value.length; let i = 0;
    for (;;) {
      const s = buf.indexOf("<", i); if (s < 0) { i = buf.length; break; }
      let e = s + 1, q = false; // ">" may appear inside a quoted attribute
      for (; e < buf.length; e++) { const c = buf.charCodeAt(e); if (c === 34) q = !q; else if (c === 62 && !q) break; }
      if (e >= buf.length) { if (buf.length - s > 1e6) { i = s + 1; continue; } i = s; break; }
      if (buf.startsWith("<Record ", s)) record(buf.slice(s, e)); else if (buf.startsWith("<Workout ", s)) open(buf.slice(s, e), buf[e - 1] === "/"); else if (w && buf.startsWith("<WorkoutStatistics ", s)) stat(buf.slice(s, e)); else if (w && buf.startsWith("</Workout>", s)) { workouts.push(w); w = null; }
      i = e + 1;
    }
    buf = buf.slice(i); progress(done);
  }

  const daily = [], r3 = (v) => Math.round(v * 1000) / 1000, union = (l) => { l.sort((x, y) => x[0] - y[0]); const o = []; for (const [a, b] of l) { const z = o[o.length - 1]; if (z && a <= z[1]) z[1] = Math.max(z[1], b); else o.push([a, b]); } return o; }, len = (l) => l.reduce((x, [a, b]) => x + b - a, 0);
  const SUM = new Set(["steps", "distance", "active_kcal"]);
  for (const [k, a] of agg) { let [day, m, src] = k.split("|"), detail = m === "hr" ? { min: a.lo, max: a.hi } : null; if (m.endsWith("~day")) { m = m.slice(0, -4); if (agg.has(`${day}|${m}|${src}`)) continue; detail = { daytime: true }; } daily.push([day, m, src, r3(SUM.has(m) ? a.s : a.s / a.n), a.n, detail]); }
  // Heart rate sorted by time, for sleeping heart rate and workouts without their own average.
  const order = new Uint32Array(hrN).map((_, i) => i); order.sort((x, y) => hrT[x] - hrT[y]); const find = (t) => { let lo = 0, hi = hrN; while (lo < hi) { const m = (lo + hi) >> 1; if (hrT[order[m]] < t) lo = m + 1; else hi = m; } return lo; };
  const mean = (a, b, s) => { let n = 0, t = 0, mx = 0; for (let i = find(a); i < hrN && hrT[order[i]] <= b; i++) if (s === undefined || hrS[order[i]] === s) { n++; t += hrB[order[i]]; mx = Math.max(mx, hrB[order[i]]); } return { n, avg: t / n, mx }; };
  for (const [k, l] of sleep) { const [day, src] = k.split("|"), u = union(l.map((x) => [x[0], x[1]])), stages = {}; for (const c of [1, 3, 4, 5]) { const s = l.filter((x) => x[2] === c); if (s.length) stages[STAGE[c]] = Math.round(len(union(s.map((x) => [x[0], x[1]]))) / 6e4); }
    const a = u[0][0], b = u[u.length - 1][1]; daily.push([day, "sleep", src, r3(len(u) / 36e5), l.length, { start: new Date(a).toISOString(), end: new Date(b).toISOString(), stages }]); const si = srcs.indexOf(src); if (si >= 0) { const h = mean(a, b, si); if (h.n >= 10) daily.push([day, "sleep_hr", src, r3(h.avg), h.n, null]); } }
  for (const x of workouts) { if (x.avg === null) { const h = mean(x.a, x.b); if (h.n >= 3) { x.avg = h.avg; x.max = h.mx; } } const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode([x.src, x.a, x.b, x.type].join("|")))), s = [...d.slice(0, 16)].map((v) => v.toString(16).padStart(2, "0")).join(""); x.id = `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`; }
  daily.sort((x, y) => (x[0] < y[0] ? 1 : -1));
  return { daily, workouts: workouts.filter((x) => x.b > x.a).map((x) => ({ id: x.id, type: x.type, s: new Date(x.a).toISOString(), e: new Date(x.b).toISOString(), dur: x.dur, kcal: x.kcal, dist: x.dist, avg: x.avg, max: x.max, src: x.src })), inventory: [...inv].map(([k, v]) => [...k.split("|"), v.n, new Date(v.a).toISOString(), new Date(v.b).toISOString()]) };
}

export async function importExport(file, say, upload) {
  say("Opening the file"); const { stream, size } = await xmlStream(file); let last = 0;
  const r = await parseExport(stream, (n) => { const p = Math.min(99, Math.floor((n / size) * 100)); if (p !== last) say(`Reading on this device: ${(last = p)}%. Keep this screen open.`); });
  if (!r.daily.length) throw new Error("no usable readings were found in it.");
  for (let i = 0; i < r.daily.length; i += 2000) { say(`Saving ${Math.floor((i / r.daily.length) * 100)}%`); await upload({ daily: r.daily.slice(i, i + 2000) }); }
  for (let i = 0; i < r.workouts.length; i += 500) await upload({ workouts: r.workouts.slice(i, i + 500) });
  await upload({ inventory: r.inventory.slice(0, 2000) });
  return { days: new Set(r.daily.map((x) => x[0])).size, workouts: r.workouts.length, first: r.daily[r.daily.length - 1][0] };
}
