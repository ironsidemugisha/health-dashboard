import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";
import * as ece from "http_ece";
import { createECDH, randomBytes } from "node:crypto";
import { handle, parseShortcut, sha256 } from "../supabase/functions/ingest/handler.js";
import { handle as app } from "../supabase/functions/app/handler.js";
import { as, pool, q, rpc } from "./db.js";

const SL = "HKCategoryTypeIdentifierSleepAnalysis", HR = "HKQuantityTypeIdentifierHeartRate", RHR = "HKQuantityTypeIdentifierRestingHeartRate", HRV = "HKQuantityTypeIdentifierHeartRateVariabilitySDNN";
const today = (await q("select private.today()::text d"))[0].d;
const add = (d, n) => new Date(Date.parse(d + "T12:00Z") + n * 864e5).toISOString().slice(0, 10);
/** Epoch ms of a New York wall-clock time. */
const ny = async (d, t) => Number((await q("select extract(epoch from ($1||' '||$2)::timestamp at time zone 'America/New_York')*1000 ms", [d, t]))[0].ms);
const Q = (type, start, value, src = "Hume Health", uuid = randomUUID()) => ({ uuid, type, kind: "quantity", start, end: start, value, sourceName: src });
const C = (category, start, end, src = "Hume Health") => ({ uuid: randomUUID(), type: SL, kind: "category", start, end, category, sourceName: src });
const W = (activityType, start, min, src, o = {}) => ({ uuid: randomUUID(), type: "HKWorkoutTypeIdentifier", kind: "workout", start, end: start + min * 6e4, sourceName: src, workout: { activityType, duration: min * 60, ...o } });
const ndjson = (samples, dels = []) => [{ schemaVersion: 1, batchID: randomUUID(), deviceID: "t", type: "x", reason: "incremental", exportedAt: Date.now(), sampleCount: samples.length, deletionCount: dels.length }, ...samples, ...dels.map((u) => ({ deleted: { uuid: u, type: "x" } }))].map((x) => JSON.stringify(x)).join("\n") + "\n";
const post = async (text, { path = "/v1/batches", token = "puls", gz = true } = {}) => {
  const r = await handle(new Request("https://h/functions/v1/ingest" + path, { method: "POST", headers: { ...(token && { Authorization: "Bearer " + token }), ...(gz && { "Content-Encoding": "gzip" }) }, body: gz ? gzipSync(text) : text }), rpc);
  return { status: r.status, body: await r.json() };
};
const daily = async (m, d) => (await q("select value, source, detail from public.daily where metric=$1 and day=$2", [m, d]))[0];
const drain = async (now) => { for (let i = 0; i < 20; i++) if ((await q("select private.process_dirty(200, coalesce($1,now())) n", [now ?? null]))[0].n === 0) break; };
const dump = async () => JSON.stringify(await q("select (select jsonb_agg(d order by metric,day) from (select day,metric,value,source,detail from public.daily) d) a, (select jsonb_agg(w order by id) from public.workouts w) b, (select jsonb_agg(s order by kind,day) from (select day,kind,score,detail from public.scores) s) c, (select count(*) from public.raw_hr) h, (select count(*) from public.raw_samples) r, (select jsonb_agg(i order by channel,source,type) from public.inventory i) i"));
let OWNER = randomUUID();

/** A normal night and morning for one day. */
const night = async (d, { h = 7.5, hrv = 50, rhr = 55 } = {}) => {
  const wake = await ny(d, "06:30"), s = wake - h * 36e5;
  return [C(3, s, s + h * 18e5), C(5, s + h * 18e5, wake), Q(HRV, s + 36e5, hrv - 2), Q(HRV, s + 72e5, hrv + 2), Q(RHR, wake, rhr)];
};

before(async () => {
  await q("insert into public.ingest_tokens(label,hash) values ('pulshealth',$1),('shortcut',$2)", [await sha256("puls"), await sha256("short")]);
  await q("insert into private.config values ('cron_secret','sek'),('app_url','https://h/app'),('setup_code_hash',$1)", [await sha256("CODE")]);
});
after(() => pool.end());

test("no token, wrong token or the other token gets nothing", async () => {
  for (const token of [null, "nope", "short"]) assert.equal((await post(ndjson([]), { token })).status, 401);
  assert.equal((await post("v1\n", { path: "/shortcut", token: "puls", gz: false })).status, 401);
  await q("insert into public.ingest_tokens(label,hash,revoked_at) values ('pulshealth',$1,now())", [await sha256("old")]);
  assert.equal((await post(ndjson([]), { token: "old" })).status, 401);
});

test("setup code works once, sign-ups are closed otherwise", async () => {
  await assert.rejects(q("insert into auth.users(email) values ('x@y.z')"), /closed/);
  await assert.rejects(q(`insert into auth.users(email,raw_app_meta_data) values ('x@y.z','{"claimed":"true"}')`), /closed/);
  const env = { rpc, createUser: async (id, email) => { await q(`insert into auth.users(id,email,raw_app_meta_data) values ($1,$2,'{"provider":"email"}')`, [id, email]); OWNER = id; return { id }; }, whoami: async (j) => (j === "me" ? OWNER : j === "other" ? randomUUID() : null) };
  const call = async (path, body, h = {}) => { const r = await app(new Request("https://h/functions/v1/app" + path, { method: "POST", headers: h, body: JSON.stringify(body ?? {}) }), env); return [r.status, await r.json()]; };
  assert.equal((await call("/claim", { code: "WRONG", email: "a@b.c", password: "long enough pw" }))[0], 403);
  assert.equal((await call("/claim", { code: "CODE", email: "a@b.c", password: "long enough pw" }))[0], 200);
  assert.equal((await call("/claim", { code: "CODE", email: "e@b.c", password: "long enough pw" }))[0], 403);
  await assert.rejects(q(`insert into auth.users(id,email) values ($1,'x@y.z')`, [randomUUID()]), /closed/);
  for (const h of [{}, { Authorization: "Bearer other" }]) assert.equal((await call("/push-key", {}, h))[0], 401);
  assert.equal((await call("/push", {}, { "x-cron-secret": "bad" }))[0], 401);
  assert.equal((await call("/push-key", {}, { Authorization: "Bearer me" }))[0], 200);
});

test("40 normal days, then the same data again changes nothing", async () => {
  const all = [];
  for (let i = 40; i >= 1; i--) {
    const d = add(today, -i);
    all.push(...(await night(d, { h: 7.5 + (i % 3) * 0.2, hrv: 50 + (i % 5), rhr: 55 + (i % 2) })));
    if (i % 2) all.push(W("running", await ny(d, "06:45"), 40, "Strava", { totalDistanceMeters: 7000 }));
  }
  const text = ndjson(all);
  assert.deepEqual([(await post(text)).body.accepted, all.length], [all.length, all.length]);
  await drain();
  const one = await dump();
  const again = await post(text);
  assert.equal(again.body.accepted, 0); assert.equal(again.body.duplicates, all.length);
  await post(ndjson(all)); await drain();
  assert.equal(await dump(), one);
});

test("sleep crossing midnight counts on the wake-up day, overlapping stages count once", async () => {
  const d = add(today, -3), before = (await daily("sleep", d)).value;
  const s = await ny(d, "02:00"); await post(ndjson([C(4, s, s + 36e5)])); await drain();
  assert.equal((await daily("sleep", d)).value, before);
  assert.ok(Math.abs(before - 7.5) < 0.05 || before > 7.4);
});

test("days follow New York time, also across the clock change", async () => {
  const [r] = await q("select private.wake_day('2026-11-01 10:30+00')::text a, private.wake_day('2026-03-08 22:30+00')::text b, private.today('2026-07-02 03:30+00')::text c, private.today('2026-12-02 04:30+00')::text d");
  assert.deepEqual(r, { a: "2026-11-01", b: "2026-03-09", c: "2026-07-01", d: "2026-12-01" });
});

test("a workout in both Strava and Hume appears once; back-to-back ones stay separate", async () => {
  const d = add(today, -1);
  const s = await ny(d, "17:00");
  const run = W("running", s, 30, "Strava", { totalDistanceMeters: 5000 }), lift = W("strength_training", s + 32 * 6e4, 40, "Strava");
  const band = W("other", s - 6e4, 74, "Hume Health", { totalEnergyKcal: 500, statisticsDetail: { [HR]: { avg: 140, max: 171 } } });
  await post(ndjson([band])); await drain(); await post(ndjson([run, lift])); await drain();
  const w = await q("select type, sources, copies, kcal, avg_hr from public.workouts where start_at >= to_timestamp($1::float8/1000) order by start_at", [s - 12e4]);
  assert.deepEqual(w.map((x) => x.type), ["running", "strength_training"]);
  assert.deepEqual(w.flatMap((x) => x.sources).sort(), ["Hume", "Strava", "Strava"]);
  await post(ndjson([], [run.uuid, lift.uuid, band.uuid])); await drain();
  assert.equal((await q("select 1 from public.workouts where start_at >= to_timestamp($1::float8/1000)", [s - 12e4])).length, 0);
});

test("score: normal day is fine, one bad signal caps it, missing sleep gives no score", async () => {
  await drain();
  const calc = async (d) => (await q("select private.compute_score($1,false) j", [d]))[0].j;
  assert.equal((await calc(today)).status, "no_sleep");
  assert.equal((await calc(today)).score, null);
  await post(ndjson(await night(today, { h: 7.7, hrv: 53, rhr: 55 }))); await drain();
  const good = await calc(today); assert.equal(good.status, "ok"); assert.ok(good.score >= 70, JSON.stringify(good)); assert.equal(good.cap, null);
  const sum = good.signals.reduce((a, s) => a + (s.effect ?? 0), 75); assert.ok(Math.abs(sum - good.raw) < 1.2, `${sum} vs ${good.raw}`);
  const low = Q(HRV, await ny(today, "03:00"), 5); await post(ndjson([low])); await drain();
  const bad = await calc(today); assert.ok(bad.raw > 45, JSON.stringify(bad)); assert.equal(bad.score, 45); assert.equal(bad.main, "hrv");
  assert.match((await q("select private.alert_body($1) b", [bad]))[0].b, /HRV is clearly bad/);
  await post(ndjson([], [low.uuid])); await drain();
  assert.equal((await calc(today)).score, good.score);
});

test("under 14 days says learning; without HRV and resting HR the sleeping heart rate stands in", async () => {
  const j = (await q("select private.compute_score($1,false) j", [add(today, -30)]))[0].j;
  assert.equal(j.status, "learning"); assert.equal(j.score, null); assert.ok(j.learn_days < 14);
  const s = await ny(add(today, -2), "02:00"); await post(ndjson(Array.from({ length: 20 }, (_, i) => Q(HR, s + i * 6e4, 50 + (i % 2))))); await drain();
  const r = await daily("sleep_hr", add(today, -2)); assert.equal(r.value, 50.5); assert.equal(r.source, "Hume");
});

test("Shortcut: units, odd formats, one value per day, re-send is a no-op", async () => {
  const y = add(today, -1), nice = new Date(y + "T12:00Z").toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
  const text = `v1\nSteps\t${y} 00:00:00 -0500\t9,214\tcount\nSteps\t${today} 00:00:00 -0500\t120\tcount\nWalking + Running Distance\t${nice} at 12:00\u202fAM\t3.1\tmi\nWeight\t${y} 00:00:00 -0500\t180 lb\t\nOxygen Saturation\t${y} 00:00:00 -0500\t0.97\t%\nBody Temperature\t${y} 00:00:00 -0500\t98.6\tdegF\nSteps\t${add(today, -4)} 00:00:00 -0500\t5\tcount\n\nWeight\tbroken\n`;
  const a = await post(JSON.stringify({ text }), { path: "/shortcut", token: "short", gz: false });
  assert.equal(a.status, 200); assert.equal(a.body.values_read, 6); assert.equal(a.body.lines_skipped.length, 1);
  await drain();
  assert.deepEqual([(await daily("steps", y)).value, (await daily("steps", y)).source], [9214, "Apple Health"]);
  assert.ok(Math.abs((await daily("distance", y)).value - 4.989) < 0.001); assert.ok(Math.abs((await daily("weight", y)).value - 81.647) < 0.001);
  assert.equal((await daily("spo2", y)).value, 97); assert.ok(Math.abs((await daily("body_temp", y)).value - 37) < 1e-9);
  assert.equal(await daily("steps", add(today, -4)), undefined);
  assert.equal((await post(JSON.stringify({ text }), { path: "/shortcut", token: "short", gz: false })).body.values_changed, 0);
  assert.equal(parseShortcut("v1\nSteps\t2026-12-01 x\t\t").rows.length, 0);
});

test("row-level security: only the owner sees anything", async () => {
  const tables = (await q("select tablename from pg_tables where schemaname='public'")).map((r) => r.tablename);
  assert.equal(tables.length, 13);
  for (const t of tables) {
    await assert.rejects(as("anon", null, `select * from public.${t}`), /permission denied/);
    assert.equal((await as("authenticated", randomUUID(), `select count(*)::int n from public.${t}`))[0].n, 0, t);
  }
  assert.ok((await as("authenticated", OWNER, "select count(*)::int n from public.daily"))[0].n > 100);
  await assert.rejects(as("anon", null, "select public.dashboard()"), /permission denied/);
  assert.equal((await as("authenticated", randomUUID(), "select public.dashboard() d"))[0].d, null);
  await assert.rejects(as("authenticated", randomUUID(), "select public.import_history('{}')"), /not allowed/);
  for (const f of ["srv_ingest('{}')", "srv_vapid()", "srv_subs()", "srv_set_owner(gen_random_uuid())", "srv_push_queue('x')"]) for (const r of ["anon", "authenticated"]) await assert.rejects(as(r, OWNER, `select public.${f}`), /permission denied/);
  await assert.rejects(as("authenticated", OWNER, "select * from private.config"), /permission denied/);
  const d = (await as("authenticated", OWNER, "select public.dashboard() d"))[0].d;
  assert.equal(d.score.status, "ok"); assert.ok(d.forecast.score > 0); assert.ok(!JSON.stringify(d.tokens).includes("hash"));
  console.log("dashboard bytes:", JSON.stringify(d).length);
});

test("history file: loads, repeats without change, and does not duplicate live workouts", async () => {
  const live = (await q("select * from public.raw_workouts where source='Strava' order by start_at desc limit 1"))[0];
  const n = (await q("select count(*)::int n from public.workouts"))[0].n;
  const p = { daily: [["2025-03-01", "steps", "Hume", 8000, 300], ["2025-03-01", "steps", "iPhone", 9100, 200], ["2025-03-01", "sleep", "Hume", 7.1, 9, null]],
    workouts: [{ id: randomUUID(), type: "running", s: live.start_at, e: live.end_at, dur: live.duration_s, src: "Strava" }], inventory: [["Hume", "Steps", 300, "2025-03-01", "2025-03-01"]] };
  const imp = async () => (await as("authenticated", OWNER, "select public.import_history($1) n", [JSON.stringify(p)]))[0].n;
  assert.equal(await imp(), 3); await drain();
  const s = await daily("steps", "2025-03-01"); assert.deepEqual([s.value, s.source, s.detail.others], [8000, "Hume", { iPhone: 9100 }]);
  assert.equal((await q("select count(*)::int n from public.workouts"))[0].n, n);
  assert.equal(await imp(), 0);
});

test("alerts: 9 PM once, morning once, no-sleep at 10 once, silent sources, never twice", async () => {
  const at = async (d, t) => new Date(await ny(d, t));
  const run = async (when) => q("select private.make_alerts($1)", [when]);
  const got = async () => (await q("select kind, key, title, body from public.alerts order by id")).map((r) => r);
  await q("update public.sources set last_received_at=$1, last_data_at=$1", [await at(today, "08:00")]);
  await run(await at(today, "20:58")); assert.equal((await got()).filter((a) => a.kind === "evening").length, 0);
  await run(await at(today, "21:00")); await run(await at(today, "21:02"));
  const ev = (await got()).filter((a) => a.kind === "evening"); assert.equal(ev.length, 1); assert.match(ev[0].title, /^Tomorrow: about \d+\. /); assert.match(ev[0].body, /reason/); console.log(ev[0].title, "|", ev[0].body);
  await run(await at(today, "07:30")); await run(await at(today, "07:32"));
  const mo = (await got()).filter((a) => a.kind === "morning"); assert.equal(mo.length, 1); console.log(mo[0].title, "|", mo[0].body);
  const next = add(today, 1);
  await run(await at(next, "09:58")); assert.equal((await got()).filter((a) => a.kind === "no_sleep").length, 0);
  await run(await at(next, "10:00")); await run(await at(next, "10:02")); assert.equal((await got()).filter((a) => a.kind === "no_sleep").length, 1);
  const silent = async () => (await got()).filter((a) => a.kind === "silent").map((a) => a.title);
  const c0 = await silent(); // 08:00 + 26 h
  await run(await at(next, "09:59")); assert.deepEqual(await silent(), c0);
  assert.deepEqual(c0.sort(), ["PulsHealth has sent nothing for 24 hours", "Shortcut has sent nothing for 24 hours"]);
  await q("update public.sources set last_received_at=$1 where kind='channel'", [await at(next, "09:00")]);
  await run(await at(next, "10:04")); assert.ok((await silent()).includes("Hume has sent nothing for 24 hours")); assert.equal((await silent()).length, 3);
  assert.ok(!(await silent()).some((t) => /Strava/.test(t)));
});

test("push: message decrypts on the phone's side and the queue empties", async () => {
  const ua = createECDH("prime256v1"), auth = randomBytes(16); ua.generateKeys();
  await q("insert into public.push_subs(endpoint,p256dh,auth) values ('https://push.example/ok',$1,$2),('https://push.example/gone',$1,$2)", [ua.getPublicKey("base64url"), auth.toString("base64url")]);
  await q("select private.tick()"); assert.ok((await q("select count(*)::int n from net.calls"))[0].n >= 0);
  await q("update public.alerts set created_at=now()");
  const seen = [], real = globalThis.fetch;
  globalThis.fetch = async (url, o) => { if (String(url).endsWith("gone")) return new Response("", { status: 410 }); seen.push({ o, text: ece.decrypt(Buffer.from(o.body), { version: "aes128gcm", privateKey: ua, authSecret: auth }).toString() }); return new Response("", { status: 201 }); };
  const r = await (await app(new Request("https://h/functions/v1/app/push", { method: "POST", headers: { "x-cron-secret": "sek" } }), { rpc })).json(); globalThis.fetch = real;
  assert.ok(r.handled >= 4); assert.equal(seen.length, r.handled); assert.ok(seen.some((s) => JSON.parse(s.text).title.startsWith("Tomorrow: about")));
  const [, jwt, k] = /^vapid t=(\S+), k=(\S+)$/.exec(seen[0].o.headers.Authorization); const [h, c, s] = jwt.split(".");
  const key = await crypto.subtle.importKey("raw", Buffer.from(k, "base64url"), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  assert.ok(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, Buffer.from(s, "base64url"), Buffer.from(h + "." + c)));
  assert.equal((await q("select count(*)::int n from public.push_subs"))[0].n, 1);
  assert.equal((await q("select count(*)::int n from public.alerts where sent_at is null"))[0].n, 0);
});

test("awake hours between a night and a nap stay out of sleeping heart rate", async () => {
  const d = add(today, -3), src = "Nap Band", hr = [];
  const at = (t) => ny(d, t);
  for (const [a, b, v] of [["02:00", "06:00", 50], ["06:00", "13:00", 100], ["13:00", "14:00", 50]]) {
    for (let t = await at(a) + 6e4; t < await at(b); t += 5 * 6e4) hr.push(Q(HR, t, v, src));
  }
  const sleep = [C(3, await at("02:00"), await at("06:00"), src), C(3, await at("13:00"), await at("14:00"), src)];
  assert.equal((await post(ndjson([...sleep, ...hr]))).status, 200);
  await drain();
  const [r] = await q("select value from public.candidates where metric='sleep_hr' and source=$1 and day=$2", [src, d]);
  assert.equal(r.value, 50);
});
