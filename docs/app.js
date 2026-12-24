"use strict";
const API = "https://tgdvnlifhrzsntlrndnt.supabase.co";
// The publishable key only identifies the project. It gives no access: every table is locked to the owner's login.
const KEY = "sb_publishable_hz2H0b4qn6XJu-HCC4vCng_AFapjIPu";
const $ = (s, r = document) => r.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const store = { get: (k) => { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } }, set: (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* full */ } }, del: (k) => localStorage.removeItem(k) };
const TZ = "America/New_York";
const addDay = (d, n) => new Date(Date.parse(d + "T12:00Z") + n * 864e5).toISOString().slice(0, 10);
const nice = (d, o = { month: "short", day: "numeric" }) => new Date(d + "T12:00Z").toLocaleDateString("en-US", { ...o, timeZone: "UTC" });
const clock = (t) => new Date(t).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: TZ });
const when = (t) => new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: TZ }) + ", " + clock(t);
const ago = (t) => { const m = (Date.now() - new Date(t)) / 6e4; return m < 2 ? "just now" : m < 90 ? `${Math.round(m)} min ago` : m < 2880 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`; };

// Login ------------------------------------------------------------------------
let session = store.get("session"), data = store.get("dash"), tab = "today", range = 30;
class SignedOut extends Error {}
const keep = (j) => { session = { a: j.access_token, r: j.refresh_token, x: Date.now() + j.expires_in * 1000 }; store.set("session", session); };
async function auth(grant, body) {
  const r = await fetch(`${API}/auth/v1/token?grant_type=${grant}`, { method: "POST", headers: { apikey: KEY, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(j.msg || j.error_description || "Sign-in failed."); e.status = r.status; throw e; }
  keep(j);
}
async function bearer() {
  if (!session) throw new SignedOut();
  if (session.x < Date.now() + 6e4) {
    const go = async () => { session = store.get("session") || session; if (session.x >= Date.now() + 6e4) return; try { await auth("refresh_token", { refresh_token: session.r }); } catch (e) { if (e.status >= 400 && e.status < 500 && e.status !== 429) { signOut(); throw new SignedOut(); } throw e; } };
    await (navigator.locks ? navigator.locks.request("refresh", go) : go());
  }
  return session.a;
}
async function call(path, { method = "POST", body, headers } = {}) {
  const r = await fetch(API + path, { method, headers: { apikey: KEY, Authorization: "Bearer " + (await bearer()), "Content-Type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const t = await r.text(); let j = null; try { j = t ? JSON.parse(t) : null; } catch { /* not JSON */ }
  if (r.status === 401) { signOut(); throw new SignedOut(); }
  if (!r.ok) throw new Error(j?.error || j?.message || `The server said ${r.status}.`);
  return j;
}
function signOut() { session = data = null; store.del("session"); store.del("dash"); render(); }

// Numbers ------------------------------------------------------------------------
const M = {
  sleep: ["Sleep", (v) => `${Math.floor(Math.round(v * 60) / 60)}h ${String(Math.round(v * 60) % 60).padStart(2, "0")}m`, "", (v) => v, "h"],
  hrv: ["HRV", (v) => v.toFixed(0), "ms"], hrv_rmssd: ["HRV (RMSSD)", (v) => v.toFixed(0), "ms"], resting_hr: ["Resting heart rate", (v) => v.toFixed(0), "bpm"], sleep_hr: ["Sleeping heart rate", (v) => v.toFixed(0), "bpm"],
  steps: ["Steps", (v) => Math.round(v).toLocaleString("en-US"), ""], distance: ["Distance", (v) => (v / 1.609344).toFixed(2), "mi", (v) => v / 1.609344], active_kcal: ["Active calories", (v) => Math.round(v).toLocaleString("en-US"), "kcal"],
  resp_rate: ["Breathing rate", (v) => v.toFixed(1), "/min"], spo2: ["Blood oxygen", (v) => v.toFixed(1), "%"], body_temp: ["Temperature", (v) => (v * 1.8 + 32).toFixed(1), "°F", (v) => v * 1.8 + 32],
  weight: ["Weight", (v) => (v / 0.45359237).toFixed(1), "lb", (v) => v / 0.45359237], vo2max: ["VO2 max", (v) => v.toFixed(1), ""], body_fat: ["Body fat", (v) => v.toFixed(1), "%"], lean_mass: ["Lean mass", (v) => (v / 0.45359237).toFixed(1), "lb", (v) => v / 0.45359237],
};
const MAIN = ["sleep", "hrv", "resting_hr", "steps", "distance", "active_kcal", "resp_rate", "spo2", "body_temp", "weight", "vo2max"];
const spec = (m) => M[m] || [m.replace(/^x_/, "").replace(/([a-z])([A-Z])/g, "$1 $2"), (v) => String(Math.round(v * 100) / 100), ""];
const on = (m, d) => data.daily[m]?.find((r) => r[0] === d);
const show = (m, v) => { const s = spec(m); return s[1](v) + (s[2] ? " " + s[2] : ""); };
const band = (s) => (s >= 80 ? ["Go hard", "--good"] : s >= 60 ? ["Train moderately", "--blue"] : s >= 40 ? ["Keep it easy", "--warn"] : ["Rest or very light", "--bad"]);

// Today --------------------------------------------------------------------------
const sigVal = (s, v) => (v === null || v === undefined ? "no data" : s.key === "sleep" ? M.sleep[1](v) : s.key === "load" ? `${v.toFixed(2)}x` : `${Math.round(v)} ${s.unit}`);
function hero(s, forecast) {
  const d = s?.detail;
  if (!s) return `<div class="hero"><div class="word">No data</div><p class="why">${data.first_day ? "Nothing has arrived for today yet." : "Nothing has arrived yet. Open Sync, then Phone setup."}</p></div>`;
  if (s.status === "ok") { const [w, c] = band(s.score); return `<div class="hero"><div class="big">${s.score}</div><div class="band"><span class="dot" style="background:var(${c})"></span>${w}</div>${d.cap_why ? `<p class="why">Held at ${d.cap} because ${esc(d.cap_why.replace(/^(?!HRV)./, (x) => x.toLowerCase()))}. Without the cap it would be ${d.raw}.</p>` : ""}</div>`; }
  const t = { learning: ["Still learning", `${d.learn_days ?? 0} of 14 days collected. Your score starts once two recovery signals have 14 days each.`], no_sleep: ["No data", "Last night's sleep has not arrived, so there is no score yet."], no_data: ["No data", "Sleep arrived, but HRV and heart rate have not."] }[s.status];
  return `<div class="hero"><div class="word">${t[0]}</div><p class="why">${t[1]}</p></div>`;
}
function signals(d) {
  return d.signals.map((s) => { const e = s.effect, w = Math.min(50, Math.abs(e ?? 0) * 2.5);
    const sub = s.key === "load" ? (s.value === null ? "Needs 14 days with at least one workout" : `Last 7 days against last ${s.days}: ${s.acute} vs ${s.chronic} a day`) : s.days < 14 ? `Learning your normal: ${s.days} of 14 days` : `Your normal: ${sigVal(s, s.normal)}`;
    return `<div class="row"><div>${esc(s.label)} ${sigVal(s, s.value)}${s.bad ? ' <span class="err">clearly bad</span>' : ""}</div><div class="v">${e === undefined || e === null ? '<span class="dim">not counted</span>' : Math.abs(e) < 0.05 ? "0" : (e > 0 ? "+" : "−") + Math.abs(e).toFixed(1)}</div><div class="small dim">${sub}</div>${e ? `<div class="eff"><i class="${e < 0 ? "neg" : ""}" style="width:${w}%;${e < 0 ? "right" : "left"}:50%;border-radius:${e < 0 ? "4px 0 0 4px" : "0 4px 4px 0"}"></i></div>` : ""}</div>`; }).join("");
}
const FORMULA = `<details class="card"><summary>How the score is worked out</summary>
<p>Each signal gets 0 to 100 points by how far it sits from your own previous 30 days. Being at your normal is worth 75.</p>
<ul><li>Better than normal: 75 + 15 for each usual-sized swing (one standard deviation).</li><li>Worse than normal: 75 − 20 for each usual-sized swing.</li><li>The smallest swing used is 30 minutes of sleep, 8% of your HRV (at least 2 ms), or 2 bpm.</li><li>Training load compares your average day over the last 7 days with the last 28. Up to 0.8x is 90 points, 1.3x is 75, 1.5x is 50, 2x or more is 20.</li></ul>
<p>Score = sleep 30% + HRV 30% + resting heart rate 20% + training load 20%. A signal with no data is left out and the others share its weight.</p>
<p>Caps: one clearly bad signal holds the score at 45, two or more hold it at 30. Clearly bad means 1.5 swings worse than normal, under 5 hours of sleep, or load at 1.5x or more. If a signal that normally arrives is missing, the score stops at 75.</p>
<p>Workout load = minutes × effort (1 to 10). Effort comes from your average heart rate between resting and maximum (185, or your highest seen if greater). Without heart rate it is set by type: run 7, hike 5, lift 5, walk 3.</p>
<p>If resting heart rate never arrives, your measured average heart rate during sleep stands in, and the label says so.</p>
<p class="dim">80 and up: go hard. 60 to 79: moderate. 40 to 59: easy. Under 40: rest. These are trends, not medical advice.</p></details>`;
function today() {
  const t = data.today, s = data.score, f = data.forecast;
  const own = Object.keys(data.daily).filter((m) => /score|recovery|readiness|strain/i.test(m) && m.startsWith("x_") && on(m, t));
  const extra = Object.keys(data.daily).filter((m) => !MAIN.includes(m) && m !== "hr" && !own.includes(m));
  const tile = (m) => { const r = on(m, t), sp = spec(m), hist = (data.daily[m] || []).filter((x) => x[0] < t).slice(-30), last = hist[hist.length - 1], avg = hist.length >= 3 ? hist.reduce((a, x) => a + x[1], 0) / hist.length : null, st = m === "sleep" && data.detail.sleep;
    return `<div class="card"><h3 class="dim">${esc(sp[0])}</h3><div class="num">${r ? `${sp[1](r[1])}<span>${sp[2]}</span>` : '<span class="none">no data</span>'}</div><div class="small dim">${r ? (avg !== null ? `30-day average ${show(m, avg)}` : "") : last ? `Last: ${show(m, last[1])}, ${nice(last[0])}` : ""}${st?.start ? `<br>${clock(st.start)} to ${clock(st.end)}` : ""}${r ? `<br>From ${esc(r[2])}` : ""}</div></div>`; };
  return `<div class="top"><h1>${nice(t, { weekday: "long", month: "long", day: "numeric" })}</h1><span class="small dim" id="fresh"></span></div>${hero(s)}
  ${own.length ? `<div class="card"><h3>From Hume</h3>${own.map((m) => `<div class="row"><div>${esc(spec(m)[0])}</div><div class="v">${show(m, on(m, t)[1])}</div></div>`).join("")}</div>` : ""}
  ${s ? `<div class="card">${signals(s.detail)}</div>` : ""}
  ${f?.status === "ok" ? `<div class="card"><div class="row"><div>Tomorrow, expected</div><div class="v">about ${f.score}</div><div class="small dim">${band(f.score)[0]}. Assumes a usual night.</div></div></div>` : ""}
  ${FORMULA}<h2>Today's numbers</h2><div class="grid">${[...MAIN, ...extra].map(tile).join("")}</div>`;
}

// Charts -------------------------------------------------------------------------
let charts = [];
function chart(title, unit, days, get, fmt, { bars = false, min0 = false } = {}) {
  const pts = days.map((d) => { const v = get(d); return v === null || v === undefined ? null : v; }), have = pts.filter((v) => v !== null), id = charts.length;
  if (!have.length) return `<div class="card"><h3>${esc(title)}</h3><p class="dim">no data</p></div>`;
  const W = 340, H = 150, L = 40, R = 10, T = 10, B = 22; let lo = bars || min0 ? 0 : Math.min(...have), hi = Math.max(...have); if (lo === hi) { hi += 1; if (!bars && !min0) lo -= 1; }
  const raw = (hi - lo) / 3, p = 10 ** Math.floor(Math.log10(raw)), step = [1, 2, 2.5, 5, 10].map((k) => k * p).find((k) => k >= raw); lo = Math.floor(lo / step) * step; hi = Math.ceil(hi / step) * step;
  const slot = (W - L - R) / days.length, x = (i) => L + slot * (i + 0.5), y = (v) => T + (H - T - B) * (1 - (v - lo) / (hi - lo));
  let g = ""; for (let v = lo; v <= hi + step / 1e6; v += step) g += `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" stroke="${v === lo ? "#474747" : "#303030"}"/><text x="${L - 6}" y="${y(v) + 4}" text-anchor="end">${v >= 1e4 ? v / 1e3 + "K" : +v.toFixed(2)}</text>`;
  let marks = "";
  if (bars) { const w = Math.min(24, Math.max(1.5, slot - 2)); pts.forEach((v, i) => { if (v) { const h = y(0) - y(v), r = Math.min(4, w / 2, h); marks += `<path d="M${x(i) - w / 2} ${y(0)}v${-(h - r)}q0 ${-r} ${r} ${-r}h${w - 2 * r}q${r} 0 ${r} ${r}v${h - r}z" fill="#338ced"/>`; } }); }
  else { // A missing day breaks the line.
    let seg = []; const flush = () => { if (seg.length > 1) marks += `<polyline points="${seg.map(([i, v]) => `${x(i)},${y(v)}`).join(" ")}" fill="none" stroke="#338ced" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`; else if (seg.length) marks += `<circle cx="${x(seg[0][0])}" cy="${y(seg[0][1])}" r="2.5" fill="#338ced"/>`; seg = []; };
    pts.forEach((v, i) => (v === null ? flush() : seg.push([i, v]))); flush(); const li = pts.findLastIndex((v) => v !== null); marks += `<circle cx="${x(li)}" cy="${y(pts[li])}" r="4.5" fill="#338ced" stroke="#191919" stroke-width="2"/>`; }
  const avg = have.reduce((a, b) => a + b, 0) / have.length, miss = pts.length - have.length;
  charts.push({ days, pts, fmt, x, y, slot, L, W });
  return `<div class="card"><h3>${esc(title)}${unit ? ` <span class="dim small">${unit}</span>` : ""}</h3><div class="read" data-r="${id}" data-d="Average ${fmt(avg)}${miss && !bars ? `, ${miss} ${miss > 1 ? "days" : "day"} with no data` : ""}"></div>
  <svg viewBox="0 0 ${W} ${H}" data-c="${id}" role="img" aria-label="${esc(title)}, ${days.length} days, average ${fmt(avg)}">${g}${marks}<g class="cur"></g><text x="${L}" y="${H - 6}">${nice(days[0])}</text><text x="${W - R}" y="${H - 6}" text-anchor="end">${nice(days[days.length - 1])}</text></svg>
  <details><summary class="small dim">Table</summary><div class="wrap"><table><tr><th>Day</th><th>${esc(title)}</th></tr>${days.map((d, i) => `<tr><td>${nice(d)}</td><td>${pts[i] === null ? "no data" : fmt(pts[i])}</td></tr>`).reverse().join("")}</table></div></details></div>`;
}
function wireCharts() {
  document.querySelectorAll("[data-r]").forEach((e) => (e.textContent = e.dataset.d));
  document.querySelectorAll("svg[data-c]").forEach((s) => { const c = charts[s.dataset.c], r = $(`[data-r="${s.dataset.c}"]`), g = $(".cur", s);
    const move = (e) => { const b = s.getBoundingClientRect(), i = Math.max(0, Math.min(c.days.length - 1, Math.floor((((e.clientX - b.left) / b.width) * c.W - c.L) / c.slot))), v = c.pts[i]; r.textContent = `${nice(c.days[i], { weekday: "short", month: "short", day: "numeric" })}: ${v === null ? "no data" : c.fmt(v)}`;
      g.innerHTML = `<line x1="${c.x(i)}" x2="${c.x(i)}" y1="10" y2="128" stroke="#9c9c9c"/>${v === null ? "" : `<circle cx="${c.x(i)}" cy="${c.y(v)}" r="4.5" fill="#efefef" stroke="#191919" stroke-width="2"/>`}`; };
    s.onpointermove = move; s.onpointerdown = move; s.onpointerleave = () => { g.innerHTML = ""; r.textContent = r.dataset.d; }; });
}
const lastDays = (n) => Array.from({ length: n }, (_, i) => addDay(data.today, i - n + 1));
const loads = () => { const m = {}; data.workouts.forEach((w) => (m[w.day] = (m[w.day] || 0) + w.load)); return (d) => (data.first_day && d >= data.first_day ? m[d] || 0 : null); };

// Training, Trends -----------------------------------------------------------------
const kind = (t) => { const s = t.replace(/_/g, " "); return s[0].toUpperCase() + s.slice(1); };
function training() {
  const l = data.score?.detail.signals.find((s) => s.key === "load") || data.forecast?.detail.signals.find((s) => s.key === "load");
  return `<div class="top"><h1>Training</h1></div><div class="card" style="margin-top:12px"><h3 class="dim">Training load, last 7 days vs last 28</h3><div class="num">${l && l.value !== null ? `${l.value.toFixed(2)}<span>x</span>` : '<span class="none">no data</span>'}</div>
  <div class="small dim">${l && l.value !== null ? `${l.acute} a day this week, ${l.chronic} a day over ${l.days} days. ${l.value >= 1.5 ? "Much more than usual." : l.value >= 1.3 ? "More than usual." : l.value <= 0.8 ? "Lighter than usual." : "About usual."}` : "Needs 14 days with at least one workout."}</div></div>
  <div class="charts">${chart("Daily load", "minutes × effort", lastDays(28), loads(), (v) => String(Math.round(v)), { bars: true })}</div>
  <h2>Workouts</h2><div class="card">${data.workouts.length ? data.workouts.slice(0, 40).map((w) => `<div class="row"><div>${esc(kind(w.type))}</div><div class="v">${Math.round(w.duration_s / 60)} min</div><div class="small dim">${nice(w.day, { weekday: "short", month: "short", day: "numeric" })}, ${clock(w.start_at)}. ${w.distance_m ? (w.distance_m / 1609.344).toFixed(2) + " mi. " : ""}${w.avg_hr ? Math.round(w.avg_hr) + " bpm average. " : ""}${esc(w.sources.join(" + "))}${w.copies > 1 ? `, ${w.copies} copies merged` : ""}</div><div class="small dim" style="text-align:right">load ${Math.round(w.load)}</div></div>`).join("") : '<p class="dim">no data</p>'}</div>`;
}
function trends() {
  const days = lastDays(range), sc = Object.fromEntries(data.scores);
  const line = (m) => { const s = spec(m), conv = s[3] || ((v) => v), by = Object.fromEntries((data.daily[m] || []).map((r) => [r[0], r[1]]));
    const f = m === "sleep" ? s[1] : (v) => (Math.abs(v) >= 1000 ? Math.round(v).toLocaleString("en-US") : (+v.toFixed(1)).toString()) + (s[2] ? " " + s[2] : ""); return chart(s[0], s[4] || s[2], days, (d) => (by[d] === undefined ? null : conv(by[d])), f, { min0: ["steps", "distance", "active_kcal"].includes(m) }); };
  const more = Object.keys(data.daily).filter((m) => !MAIN.includes(m) && m !== "hr");
  return `<div class="top"><h1>Trends</h1><div class="seg">${[7, 30, 90].map((n) => `<button data-range="${n}" aria-pressed="${n === range}">${n} days</button>`).join("")}</div></div>
  <div class="charts" style="margin-top:14px">${chart("Score", "0 to 100", days, (d) => sc[d] ?? null, (v) => String(Math.round(v)))}${["sleep", "hrv", "resting_hr"].map(line).join("")}${chart("Training load", "minutes × effort", days, loads(), (v) => String(Math.round(v)), { bars: true })}${[...MAIN.slice(3), ...more].map(line).join("")}</div>`;
}

// Sync ---------------------------------------------------------------------------
const FIX = { PulsHealth: "Open PulsHealth and tap Sync now.", Shortcut: "Open Shortcuts and run Health Dashboard Sync once.", Hume: "Open the Hume app with the band nearby, then open PulsHealth." };
const typeName = (t) => t.replace(/^HK(Quantity|Category|Data)?TypeIdentifier/, "").replace(/^HKWorkoutTypeIdentifier$/, "Workouts").replace(/([a-z])([A-Z])/g, "$1 $2") || "Workouts";
function sync() {
  const src = Object.fromEntries(data.sources.map((s) => [s.key, s])), row = (k, sub, seen, watch = true) => { const st = !seen ? ["--dim", "Waiting for first data"] : !watch ? ["--good", "Seen"] : Date.now() - new Date(seen) > 864e5 ? ["--bad", "Silent"] : ["--good", "Working"];
    return `<div class="row"><div><span class="dot" style="background:var(${st[0]})"></span>${esc(k)}</div><div class="v">${st[1]}</div><div class="small dim" style="grid-column:1/-1">${sub}${seen ? `. Last: ${ago(seen)}` : ""}${st[1] === "Silent" ? `. ${FIX[k] || ""}` : ""}</div></div>`; };
  const others = data.sources.filter((s) => s.kind === "device" && !["Hume", "Strava"].includes(s.key)), mb = data.db_bytes / 1048576, seven = lastDays(8).slice(0, 7).reverse(), cell = (m, d) => { const r = on(m, d); return r ? show(m, r[1]) : "no data"; };
  return `<div class="top"><h1>Sync Status</h1><button class="quiet" data-act="reload">Refresh</button></div>
  <div class="card" style="margin-top:12px">${row("PulsHealth", "Sleep, HRV, heart rate, workouts", src.PulsHealth?.last_received_at)}${row("Shortcut", "Steps, distance, calories and the rest", src.Shortcut?.last_received_at)}${row("Hume", "Newest reading from the band", src.Hume?.last_data_at)}${row("Strava", "Newest workout. Rest days are quiet, so no alert is sent for Strava", src.Strava?.last_data_at, false)}${others.map((s) => row(s.key, "Also seen in Apple Health", s.last_data_at, false)).join("")}</div>
  ${data.pending ? `<p class="dim small">${data.pending} days are still being worked out.</p>` : ""}
  <details class="card" ${data.sources.length ? "" : "open"}><summary>Phone setup</summary><div id="setup">${setup()}</div></details>
  <details class="card"><summary>What each source sends</summary><div class="wrap">${data.inventory.length ? `<table><tr><th>Route</th><th>Source</th><th>Type</th><th>Readings</th><th>First</th><th>Newest</th></tr>${data.inventory.map((i) => `<tr><td>${esc(i.channel)}</td><td>${esc(i.source)}</td><td>${esc(typeName(i.type))}</td><td>${Number(i.n).toLocaleString("en-US")}</td><td>${nice(i.first_at.slice(0, 10), { month: "short", day: "numeric", year: "numeric" })}</td><td>${nice(i.last_at.slice(0, 10))}</td></tr>`).join("")}</table>` : '<p class="dim">no data</p>'}</div></details>
  <details class="card"><summary>Check against Apple Health</summary><div class="wrap"><table><tr><th>Day</th><th>Sleep</th><th>Steps</th><th>Resting HR</th></tr>${seven.map((d) => `<tr><td>${nice(d)}</td><td>${cell("sleep", d)}</td><td>${cell("steps", d)}</td><td>${cell("resting_hr", d)}</td></tr>`).join("")}</table></div></details>
  <details class="card"><summary>Alerts sent</summary>${data.alerts.length ? data.alerts.map((a) => `<div class="row"><div>${esc(a.title)}</div><div class="v small">${a.sent_at ? "Delivered" : "Not delivered"}</div><div class="small dim">${esc(a.body)} ${when(a.created_at)}</div></div>`).join("") : '<p class="dim">None yet.</p>'}</details>
  <p class="small dim">Storage: ${mb.toFixed(0)} of 500 MB used${mb > 400 ? ". Getting full" : ""}. Raw heart rate is kept 90 days, daily summaries forever.</p><div class="acts"><button class="quiet" data-act="out">Sign out</button></div>`;
}
const has = (l) => data.tokens.find((t) => t.label === l);
function setup() {
  const push = "Notification" in window && "PushManager" in window;
  return `<h3>1. Alerts</h3>${push ? `<p class="small dim">${data.pushes} ${data.pushes === 1 ? "device gets" : "devices get"} alerts.</p><div class="acts"><button data-act="push">Turn on alerts here</button><button class="quiet" data-act="testpush">Send a test alert</button></div>` : '<p>Alerts work once this is on your Home Screen. In Safari tap Share, then Add to Home Screen, and open it from there.</p>'}
  <h3>2. PulsHealth</h3><p class="small dim">${has("pulshealth") ? `Connected ${when(has("pulshealth").created_at)}. A new connection stops the old one.` : "Makes a private connection for the PulsHealth app."}</p><div class="acts"><button data-act="tok-pulshealth">${has("pulshealth") ? "Make a new connection" : "Connect PulsHealth"}</button></div><div id="out-pulshealth"></div>
  <h3>3. Apple Shortcut</h3><p class="small dim">${has("shortcut") ? `Token made ${when(has("shortcut").created_at)}. A new token stops the old one.` : "Makes the token the Shortcut asks for."}</p><div class="acts"><button data-act="tok-shortcut">${has("shortcut") ? "Make a new token" : "Make the Shortcut token"}</button><a class="btn quiet" href="health-dashboard-sync.shortcut" download>Get the Shortcut</a></div><div id="out-shortcut"></div>
  <h3>4. Your history</h3><p class="small dim">In Health, tap your picture, then Export All Health Data, and save the zip to Files. The file is read on this device. Only daily totals and workouts are uploaded.</p><div class="acts"><button class="quiet" data-act="pick">Choose export.zip</button><input type="file" id="file" accept=".zip,.xml,application/zip,text/xml" hidden></div><div class="msg small" id="imp" role="status"></div><div class="msg small" id="smsg" role="status"></div>`;
}
const hex = async (s) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, "0")).join("");
async function newToken(label) {
  const t = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");
  await call(`/rest/v1/ingest_tokens?label=eq.${label}&revoked_at=is.null`, { method: "PATCH", body: { revoked_at: new Date().toISOString() } });
  await call("/rest/v1/ingest_tokens", { body: { label, hash: await hex(t) } });
  const copy = (v, n) => `<p>${n}<br><code>${esc(v)}</code> <button class="quiet" data-copy="${esc(v)}">Copy</button></p>`;
  if (label === "pulshealth") {
    const url = `${API}/functions/v1/ingest`, types = ["HKCategoryTypeIdentifierSleepAnalysis", "HKQuantityTypeIdentifierHeartRateVariabilitySDNN", "HKQuantityTypeIdentifierRestingHeartRate", "HKQuantityTypeIdentifierHeartRate", "HKWorkoutTypeIdentifier"];
    const q = `url=${encodeURIComponent(url)}&token=${encodeURIComponent(t)}&user=5ea4d000-0000-4000-8000-000000000001&types=${types.join(",")}&name=${encodeURIComponent("Your own dashboard")}`;
    $("#out-pulshealth").innerHTML = `<div class="acts"><a class="btn" href="puls://pair?${esc(q)}">Open in PulsHealth</a></div><p class="small dim">If the app asks for types, choose Sleep, Heart Rate Variability, Resting Heart Rate, Heart Rate and Workouts. To type it in yourself, use these. The token is shown only now.</p>${copy(url, "Server address")}${copy(t, "Token")}`;
  } else $("#out-shortcut").innerHTML = `<p class="small dim">Copy this, then add the Shortcut and paste it when asked. It is shown only now.</p>${copy(t, "Shortcut token")}`;
}
async function subscribe(ask) {
  if (!("Notification" in window)) throw new Error("Open this from your Home Screen first.");
  if (Notification.permission !== "granted" && (!ask || (await Notification.requestPermission()) !== "granted")) { if (ask) throw new Error("Notifications are off. Turn them on in Settings, Notifications, Readiness."); return; }
  const reg = await navigator.serviceWorker.ready, { key } = await call("/functions/v1/app/push-key", { body: {} }), raw = Uint8Array.from(atob(key.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  let sub = await reg.pushManager.getSubscription(); const cur = sub?.options.applicationServerKey;
  if (sub && cur && String(new Uint8Array(cur)) !== String(raw)) { await sub.unsubscribe(); sub = null; }
  sub ||= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: raw }); const j = sub.toJSON();
  await call("/rest/v1/push_subs?on_conflict=endpoint", { headers: { Prefer: "resolution=merge-duplicates,return=minimal" }, body: { endpoint: j.endpoint, p256dh: j.keys.p256dh, auth: j.keys.auth } });
}

// Shell --------------------------------------------------------------------------
const VIEWS = { today: ["Today", today], training: ["Training", training], trends: ["Trends", trends], sync: ["Sync", sync] };
const SETUP = /^#setup=([a-z0-9-]+)$/i.exec(location.hash)?.[1];
if (SETUP) history.replaceState(null, "", location.pathname);
const tidyCode = (c) => c.toLowerCase().replace(/[^a-z0-9]/g, "").replace(/(.{5})(?=.)/g, "$1-"); // forgives capitals, spaces and missing dashes
function login(mode = SETUP && !store.get("known") ? "new" : "in", msg = "") {
  $("#nav").hidden = true;
  $("#app").innerHTML = `<form class="login" novalidate><h2>${mode === "in" ? "Sign in" : "Set up your login"}</h2>${mode === "new" ? '<label for="c">Setup code</label><input id="c" value="' + esc(SETUP) + '" autocomplete="off" autocapitalize="off" spellcheck="false">' : ""}<label for="e">Email</label><input id="e" type="email" autocomplete="username" autocapitalize="off"><label for="p">Password${mode === "new" ? " (12 characters or more)" : ""}</label><input id="p" type="password" autocomplete="${mode === "in" ? "current" : "new"}-password">
  <div class="acts" style="margin-top:18px"><button>${mode === "in" ? "Sign in" : "Create login"}</button><button type="button" class="quiet" id="sw">${mode === "in" ? "First time here" : "Back to sign in"}</button></div><div class="msg err" role="alert">${esc(msg)}</div></form>`;
  $("#sw").onclick = () => login(mode === "in" ? "new" : "in");
  $("form").onsubmit = async (ev) => { ev.preventDefault(); const b = $("form button"), m = $(".msg"), email = $("#e").value.trim(), password = $("#p").value; b.disabled = true; m.textContent = "";
    try {
      if (mode === "new") { const r = await fetch(API + "/functions/v1/app/claim", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: tidyCode($("#c").value), email, password }) }); const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || "Setup failed. Try again."); }
      await auth("password", { email, password }).catch((e) => { throw e.status === 400 && mode === "in" ? new Error("Wrong email or password. If you have not created your login yet, tap First time here.") : e; }); store.set("known", 1); $("#app").innerHTML = '<p class="dim">Loading</p>'; await load();
    } catch (e) { b.disabled = false; m.textContent = e.message; } };
}
function render() {
  if (!session) return login();
  if (!data) { $("#app").innerHTML = '<p class="dim">Loading</p>'; return; }
  charts = []; $("#nav").hidden = false;
  $("#nav").innerHTML = Object.entries(VIEWS).map(([k, [n]]) => `<button data-tab="${k}" ${k === tab ? "aria-current=page" : ""}>${n}</button>`).join("");
  $("#app").innerHTML = VIEWS[tab][1](); wireCharts(); const f = $("#fresh"); if (f) f.textContent = "Updated " + ago(data.now);
}
async function load() {
  try {
    const j = await call("/rest/v1/rpc/dashboard", { body: {} });
    if (!j) { signOut(); return login("in", "This login has no access."); }
    data = j; store.set("dash", j); if (!$("#setup details[open], #out-pulshealth:not(:empty), #out-shortcut:not(:empty), #imp:not(:empty)")) render();
  } catch (e) { if (e instanceof SignedOut) return; if (data) { const f = $("#fresh"); if (f) f.textContent = "Offline. Saved " + ago(data.now); } else $("#app").innerHTML = `<p>Could not load your data. ${esc(e.message)}</p><button data-act="reload">Try again</button>`; }
}
document.addEventListener("click", async (ev) => {
  const b = ev.target.closest("button"); if (!b) return; const d = b.dataset, say = (t, err) => { const m = $("#smsg"); if (m) { m.textContent = t; m.className = "msg small" + (err ? " err" : ""); } };
  if (d.tab) { tab = d.tab; render(); scrollTo(0, 0); return; }
  if (d.range) { range = +d.range; render(); return; }
  if (d.copy) { try { await navigator.clipboard.writeText(d.copy); b.textContent = "Copied"; } catch { b.textContent = "Select it by hand"; } return; }
  if (!d.act) return; b.disabled = true;
  try {
    if (d.act === "out") return signOut();
    if (d.act === "reload") await load();
    if (d.act === "push") { await subscribe(true); say("Alerts are on for this device."); }
    if (d.act === "testpush") { const r = await call("/functions/v1/app/test-push", { body: {} }); say(r.devices ? `Sent to ${r.delivered} of ${r.devices} devices.` : "No device has alerts turned on yet.", r.delivered < 1); }
    if (d.act.startsWith("tok-")) await newToken(d.act.slice(4));
    if (d.act === "pick") $("#file").click();
  } catch (e) { say(e.message, true); } finally { b.disabled = false; }
});
document.addEventListener("change", async (ev) => {
  if (ev.target.id !== "file" || !ev.target.files[0]) return; const m = $("#imp");
  try { m.className = "msg small"; const { importExport } = await import("./import.js"); const r = await importExport(ev.target.files[0], (t) => (m.textContent = t), (p) => call("/rest/v1/rpc/import_history", { body: { p } })); m.textContent = `Done. ${r.days.toLocaleString("en-US")} days and ${r.workouts.toLocaleString("en-US")} workouts loaded, back to ${nice(r.first, { month: "long", day: "numeric", year: "numeric" })}. Scores fill in over the next few minutes.`; }
  catch (e) { m.className = "msg small err"; m.textContent = "Import stopped: " + e.message; }
});
document.addEventListener("visibilitychange", () => { if (!document.hidden && session) load(); });
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
render();
if (session) load().then(() => { if ("Notification" in window && Notification.permission === "granted") subscribe(false).catch(() => {}); });
