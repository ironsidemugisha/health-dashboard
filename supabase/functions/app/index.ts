import { handle } from "./handler.js";
import { baseUrl, rpc, serverHeaders } from "../ingest/rpc.js";

async function createUser(email: string, password: string) {
  const r = await fetch(`${baseUrl}/auth/v1/admin/users`, { method: "POST", headers: serverHeaders,
    body: JSON.stringify({ email, password, email_confirm: true, app_metadata: { claimed: "true" } }) });
  const j = await r.json().catch(() => ({}));
  return r.ok ? { id: j.id } : { error: j.msg || j.message || `Login service said ${r.status}` };
}
async function whoami(jwt: string) {
  const r = await fetch(`${baseUrl}/auth/v1/user`, { headers: { apikey: serverHeaders.apikey as string, Authorization: `Bearer ${jwt}` } });
  return r.ok ? (await r.json()).id : null;
}
Deno.serve((req: Request) => handle(req, { rpc, createUser, whoami }));
