import fs from "node:fs";
import pg from "pg";
pg.types.setTypeParser(1082, (v) => v);
const database = fs.readFileSync(new URL("./.dbname", import.meta.url), "utf8").trim();
export const pool = new pg.Pool({ host: "/tmp", port: 5499, user: "postgres", database, max: 8 });
export const q = async (s, a) => (await pool.query(s, a)).rows;
export async function as(role, sub, s, a) {
  const c = await pool.connect();
  try {
    await c.query("begin");
    await c.query(`set local role ${role}`);
    if (sub) await c.query("select set_config('request.jwt.claim.sub',$1,true)", [sub]);
    const r = await c.query(s, a);
    await c.query("commit");
    return r.rows;
  } catch (e) { await c.query("rollback"); throw e; } finally { c.release(); }
}
/** Same calls the Edge Function makes, as the same database role. */
export async function rpc(fn, args) {
  const k = Object.keys(args);
  const val = (v) => (v !== null && typeof v === "object" && !Array.isArray(v) ? JSON.stringify(v) : v);
  const r = await as("service_role", null, `select public.${fn}(${k.map((n, i) => `${n} := $${i + 1}`).join(",")}) v`, k.map((n) => val(args[n])));
  return r[0].v;
}
