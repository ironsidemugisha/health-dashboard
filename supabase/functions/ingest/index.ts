import { handle } from "./handler.js";
import { rpc } from "./rpc.js";
Deno.serve((req: Request) => handle(req, rpc));
