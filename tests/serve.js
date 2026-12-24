// Local stand-in for the hosted function, used by PulsHealth's own smoke test.
import http from "node:http";
import { handle, sha256 } from "../supabase/functions/ingest/handler.js";
import { q, rpc } from "./db.js";
await q("update private.config set v='100000' where k='hr_keep_days'"); // the fixtures are from 2024
await q("insert into public.ingest_tokens(label,hash) values ('pulshealth',$1) on conflict do nothing", [await sha256("smoke-token")]);
http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = chunks.length ? Buffer.concat(chunks) : undefined;
  const r = await handle(new Request("http://x/functions/v1/ingest" + req.url, { method: req.method, headers: req.headers, body }), rpc);
  res.writeHead(r.status, { "Content-Type": "application/json" });
  res.end(await r.text());
}).listen(5480, () => console.log("up"));
