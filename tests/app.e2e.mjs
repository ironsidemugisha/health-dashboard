// Drives the real web app against the real database code, with a small local stand-in for Supabase's web layer.
import http from "node:http"; import fs from "node:fs"; import path from "node:path"; import assert from "node:assert"; import { execSync } from "node:child_process"; import { createRequire } from "node:module";
import { q, as, rpc, pool } from "./db.js"; import { handle } from "../supabase/functions/app/handler.js"; import { handle as ingest, sha256 } from "../supabase/functions/ingest/handler.js";
const { chromium, devices } = createRequire(import.meta.url)(execSync("npm root -g").toString().trim() + "/playwright");
const OUT = process.env.SHOTS || "/tmp/shots"; fs.mkdirSync(OUT, { recursive: true });
const OWNER = "11111111-1111-4111-8111-111111111111", API = "https://tgdvnlifhrzsntlrndnt.supabase.co", DOCS = new URL("../docs/", import.meta.url).pathname;
await q("insert into private.config values ('setup_code_hash',$1) on conflict (k) do update set v=excluded.v", [await sha256("code1-23456")]);
let user = null; const errors = [];
const env = { rpc, createUser: async (email, password) => { user = { email, password }; await q("insert into auth.users(id) values ($1) on conflict do nothing", [OWNER]).catch(() => {}); return { id: OWNER }; }, whoami: async (j) => (j === "jwt" ? OWNER : null) };
async function api(m, url, h, body) {
  const u = new URL(url), p = u.pathname, me = h.authorization === "Bearer jwt" ? OWNER : null, j = (b, s = 200) => ({ status: s, body: JSON.stringify(b) });
  if (p.startsWith("/functions/v1/app")) { const r = await handle(new Request(url, { method: m, headers: h, body: m === "POST" ? body : undefined }), env); return { status: r.status, body: await r.text() }; }
  if (p === "/auth/v1/token") { const b = JSON.parse(body); return user && (b.refresh_token || (b.email === user.email && b.password === user.password)) ? j({ access_token: "jwt", refresh_token: "r", expires_in: 3600 }) : j({ msg: "Invalid login credentials" }, 400); }
  if (!me) return j({ message: "no" }, 401);
  if (p.startsWith("/rest/v1/rpc/")) { const a = JSON.parse(body), f = p.split("/").pop(), k = Object.keys(a); const r = await as("authenticated", me, `select public.${f}(${k.map((x, i) => `${x} := $${i + 1}`)}) v`, k.map((x) => JSON.stringify(a[x]))); return j(r[0].v); }
  const t = p.split("/").pop(), b = JSON.parse(body);
  if (m === "PATCH") { await as("authenticated", me, `update public.${t} set revoked_at=$1 where label=$2 and revoked_at is null`, [b.revoked_at, u.searchParams.get("label").slice(3)]); return { status: 204, body: "" }; }
  const k = Object.keys(b); await as("authenticated", me, `insert into public.${t}(${k}) values (${k.map((_, i) => "$" + (i + 1))})`, Object.values(b)); return { status: 201, body: "" };
}
const TYPES = { html: "text/html", js: "text/javascript", png: "image/png", webmanifest: "application/manifest+json" };
const srv = http.createServer((req, res) => { const f = path.join(DOCS, new URL(req.url, "http://x").pathname.replace(/\/$/, "/index.html")); if (!fs.existsSync(f)) { res.writeHead(404); return res.end(); } res.writeHead(200, { "Content-Type": TYPES[f.split(".").pop()] || "application/octet-stream" }); res.end(fs.readFileSync(f)); });
await new Promise((r) => srv.listen(5490, r));
const br = await chromium.launch(), ctx = await br.newContext({ ...devices["iPhone 15"], serviceWorkers: "block" });
await ctx.route(API + "/**", async (r) => { const q = r.request(), cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*", "Access-Control-Allow-Methods": "*", "Content-Type": "application/json" };
  if (q.method() === "OPTIONS") return r.fulfill({ status: 204, headers: cors }); try { const x = await api(q.method(), q.url(), await q.allHeaders(), q.postData()); await r.fulfill({ ...x, headers: cors }); } catch (e) { errors.push("api " + e.message); await r.fulfill({ status: 500, headers: cors, body: '{"message":"boom"}' }); } });
const pg = await ctx.newPage(); pg.on("pageerror", (e) => errors.push(e.message)); pg.on("console", (m) => m.type() === "error" && !/status of 40[03]/.test(m.text()) && errors.push(m.text()));
const shot = (n) => pg.screenshot({ path: `${OUT}/${n}.png`, fullPage: true }), noOverflow = async (n) => assert.ok(await pg.evaluate(() => document.documentElement.scrollWidth <= innerWidth), n + " scrolls sideways");
const step = (s) => console.log("ok  " + s);

await pg.goto("http://localhost:5490/"); await pg.click("#sw"); await shot("1-setup");
await pg.fill("#c", "wrong"); await pg.fill("#e", "a@example.com"); await pg.fill("#p", "long enough pass"); await pg.click("form button"); await pg.waitForFunction(() => /wrong/.test(document.querySelector(".msg").textContent)); step("wrong setup code refused");
await pg.goto("about:blank"); await pg.goto("http://localhost:5490/#setup=CODE1-23456"); assert.equal(await pg.inputValue("#c"), "CODE1-23456"); assert.equal(await pg.evaluate(() => location.hash), ""); step("setup link opens the form filled in, and the code leaves the address bar");
await pg.fill("#e", "a@example.com"); await pg.fill("#p", "long enough pass"); await pg.click("form button"); await pg.waitForSelector("nav:not([hidden])"); step("setup code creates the login and signs in");
assert.match(await pg.textContent(".hero"), /No data/); step("empty app says no data");
await pg.click("[data-tab=sync]"); await shot("2-empty-sync"); await pg.click("[data-act=tok-pulshealth]"); const href = await pg.getAttribute("#out-pulshealth a", "href"); await pg.click("[data-act=tok-shortcut]"); await pg.waitForSelector("#out-shortcut code");
const tok = new URLSearchParams(href.split("?")[1]).get("token"), sct = await pg.textContent("#out-shortcut code"); await shot("3-tokens");
assert.equal((await ingest(new Request("http://x/functions/v1/ingest/v1/capabilities", { headers: { authorization: "Bearer " + tok } }), rpc)).status, 200);
assert.equal((await ingest(new Request("http://x/functions/v1/ingest/v1/capabilities", { headers: { authorization: "Bearer nope" } }), rpc)).status, 401); step("token made in the app opens the receiver, a wrong one does not");

// 60 made-up days as an Apple Health export, zipped.
const NYOFF = "-0500", z = (n) => String(n).padStart(2, "0"), today = (await q("select private.today()::text d"))[0].d, D = (n) => new Date(Date.parse(today + "T12:00Z") - n * 864e5).toISOString().slice(0, 10);
let seed = 7; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5); let x = '<?xml version="1.0"?>\n<!DOCTYPE HealthData [\n<!ELEMENT HealthData (Record*)>\n]>\n<HealthData locale="en_US">\n';
const rec = (t, u, src, s, e, v) => (x += ` <Record type="${t}" sourceName="${src}" unit="${u}" creationDate="${s} ${NYOFF}" startDate="${s} ${NYOFF}" endDate="${e} ${NYOFF}" value="${v}"/>\n`), Q = "HKQuantityTypeIdentifier";
for (let n = 60; n >= 0; n--) { const d = D(n), y = D(n + 1), w = 6 + Math.round(rnd() * 40 + 20) / 100, m = z(Math.floor(30 + rnd() * 50) % 60);
  if (n !== 20) { x += ` <Record type="HKCategoryTypeIdentifierSleepAnalysis" sourceName="Hume &amp; Co" startDate="${y} 22:${m}:00 ${NYOFF}" endDate="${d} 02:00:00 ${NYOFF}" value="HKCategoryValueSleepAnalysisAsleepCore"/>\n <Record type="HKCategoryTypeIdentifierSleepAnalysis" sourceName="Hume &amp; Co" startDate="${d} 02:00:00 ${NYOFF}" endDate="${d} 05:${m}:00 ${NYOFF}" value="HKCategoryValueSleepAnalysisAsleepREM"/>\n`;
    for (let i = 0; i < 12; i++) rec(Q + "HeartRate", "count/min", "Hume &amp; Co", `${d} 0${i % 5}:${z(i * 4)}:00`, `${d} 0${i % 5}:${z(i * 4)}:00`, 52 + Math.round(rnd() * 6)); rec(Q + "HeartRateVariabilitySDNN", "ms", "Hume &amp; Co", `${d} 03:00:00`, `${d} 03:01:00`, (58 + rnd() * 16).toFixed(1)); }
  if (n > 0) { rec(Q + "RestingHeartRate", "count/min", "Hume &amp; Co", `${d} 06:00:00`, `${d} 06:00:00`, Math.round(54 + rnd() * 5)); for (const s of ["Hume &amp; Co", "My iPhone"]) rec(Q + "StepCount", "count", s, `${d} 12:00:00`, `${d} 13:00:00`, Math.round(8000 + rnd() * 5000)); rec(Q + "DistanceWalkingRunning", "mi", "iPhone", `${d} 12:00:00`, `${d} 13:00:00`, "4.0"); rec(Q + "ActiveEnergyBurned", "Cal", "Hume &amp; Co", `${d} 12:00:00`, `${d} 13:00:00`, Math.round(500 + rnd() * 300)); }
  if (n % 7 === 0) rec(Q + "BodyMass", "lb", "Scale", `${d} 05:50:00`, `${d} 05:50:00`, "180.0");
  if (n && n % 2) for (const s of ["Strava", "Hume &amp; Co"]) x += ` <Workout workoutActivityType="HKWorkoutActivityType${n % 4 === 1 ? "Running" : "TraditionalStrengthTraining"}" duration="45" durationUnit="min" sourceName="${s}" startDate="${d} 06:0${s === "Strava" ? 0 : 1}:00 ${NYOFF}" endDate="${d} 06:46:00 ${NYOFF}">\n  <MetadataEntry key="note" value="a > b"/>\n  <WorkoutStatistics type="${Q}HeartRate" startDate="${d} 06:00:00 ${NYOFF}" endDate="${d} 06:46:00 ${NYOFF}" average="138" minimum="90" maximum="165" unit="count/min"/>\n ${n % 4 === 1 ? `<WorkoutStatistics type="${Q}DistanceWalkingRunning" sum="4.5" unit="mi"/>` : ""}\n </Workout>\n`; }
x += "</HealthData>\n"; const dir = fs.mkdtempSync("/tmp/hexp-"); fs.mkdirSync(dir + "/apple_health_export"); fs.writeFileSync(dir + "/apple_health_export/export.xml", x); fs.writeFileSync(dir + "/apple_health_export/export_cda.xml", "<x/>".repeat(1e6)); execSync("python3 -c \"import shutil;shutil.make_archive('export','zip','.','apple_health_export')\"", { cwd: dir });
const imp = async () => { await pg.setInputFiles("#file", dir + "/export.zip"); await pg.waitForFunction(() => /^(Done|Import stopped)/.test(document.querySelector("#imp").textContent), null, { timeout: 60000 }); return pg.textContent("#imp"); };
const msg = await imp(); assert.match(msg, /^Done\. 61 days and 60 workouts/, msg); while ((await rpc("srv_process", { lim: 120 })) > 0); step(msg);
const snap = async () => JSON.stringify(await q("select day,metric,value,source from public.daily order by 1,2")) + JSON.stringify(await q("select * from public.workouts order by id")); const before = await snap(); await imp(); while ((await rpc("srv_process", { lim: 120 })) > 0); assert.equal(await snap(), before); step("importing the same file twice changes nothing");
const y1 = (await q("select metric,value,source,detail from public.daily where day=$1", [D(1)])).reduce((o, r) => ({ ...o, [r.metric]: r }), {}); assert.equal(y1.steps.source, "Hume"); assert.ok(Math.abs(y1.distance.value - 6.437) < 0.01); assert.equal(+(await q("select count(*) n from public.workouts"))[0].n, 30); step("one source per metric, miles converted, 60 logged workouts shown as 30");
const now = new Date(); await rpc("srv_shortcut", { p: { rows: [{ day: today, metric: "spo2", v: 97, type: "x" }, { day: today, metric: "steps", v: 4321, type: "x" }] } }).catch((e) => errors.push(e.message)); while ((await rpc("srv_process", { lim: 120 })) > 0);
assert.ok(sct.length > 30);

const t0 = Date.now(); await pg.reload(); await pg.waitForSelector(".big"); const cached = Date.now() - t0; await pg.waitForTimeout(400); await shot("4-today"); await noOverflow("today");
const hero = await pg.textContent(".hero"), dbs = (await q("select score,detail from public.scores where kind='final' and day=$1", [today]))[0]; assert.ok(hero.startsWith(String(dbs.score))); step(`today shows ${dbs.score}, the same as the database. Drawn in ${cached} ms here`);
assert.match(await pg.textContent("#app"), /Resting heart rateno data|Resting heart rate<\/h3>|no data/); step("missing readings say no data");
await pg.click("[data-tab=training]"); await shot("5-training"); await noOverflow("training"); await pg.click("[data-tab=trends]"); await shot("6-trends-30"); await noOverflow("trends"); await pg.click("[data-range='90']"); await shot("7-trends-90"); await pg.click("[data-range='7']"); await shot("8-trends-7");
await pg.hover("svg[data-c='1']"); assert.match(await pg.textContent("[data-r='1']"), /:/); step("touching a chart reads out the day"); await pg.click("[data-tab=sync]"); await pg.evaluate(() => document.querySelectorAll("#app>details").forEach((d) => (d.open = true))); await shot("9-sync"); await noOverflow("sync");
await pg.click("[data-act=out]"); assert.equal(await pg.evaluate(() => Object.keys(localStorage).join()), "known"); assert.match(await pg.textContent("#app"), /Sign in/); step("signing out clears the login and all health data from the device");
const big = await br.newContext({ viewport: { width: 1200, height: 900 } }); await big.close();
assert.deepEqual(errors, []); step("no errors in the browser"); await br.close(); srv.close(); await pool.end();
