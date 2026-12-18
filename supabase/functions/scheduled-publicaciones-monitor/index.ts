import { runEstadosMonitor } from "../_shared/estadosMonitor.ts";

Deno.serve(async (req) => {
  const response = await runEstadosMonitor(req, "publicaciones");
  response.headers.set("Cache-Control", "no-store");
  return response;
});
