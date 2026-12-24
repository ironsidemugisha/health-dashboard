// Calls a database function with the project's server key, which exists only inside the Edge runtime.
const url = Deno.env.get("SUPABASE_URL");
let key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
try { key = Object.values(JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? ""))[0] ?? key; } catch { /* older projects */ }
export const serverHeaders = { apikey: key, "Content-Type": "application/json", ...(key?.startsWith("ey") ? { Authorization: `Bearer ${key}` } : {}) };
export const baseUrl = url;
export async function rpc(fn, args) {
  const r = await fetch(`${url}/rest/v1/rpc/${fn}`, { method: "POST", headers: serverHeaders, body: JSON.stringify(args) });
  const text = await r.text();
  if (!r.ok) throw new Error(`${fn}: ${r.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}
