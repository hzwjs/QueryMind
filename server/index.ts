import { createApp } from "./app.ts";
import { assertDbxServerFiles, dbxRuntimeConfig } from "./dbxRuntime.ts";
import { homedir } from "node:os";
import { join } from "node:path";

const port = Number(process.env.PORT ?? 3000);
const stateDir = process.env.QUERYMIND_STATE_DIR?.trim() || join(homedir(), ".local", "state", "querymind");
assertDbxServerFiles(dbxRuntimeConfig(process.env, ["--import", "tsx", new URL("../scripts/fixture-mcp.ts", import.meta.url).pathname]));
const app = createApp(Date.now, undefined, stateDir);
const server = app.listen(port, process.env.HOST ?? "", () => console.log(`QueryMind MVP listening on http://localhost:${port}`));

function shutdown() {
  // Disconnect readers. Do not turn a service restart into a user stop,
  // or wake in-flight Pi tasks to close an SSE subscription.
  app.locals.observer?.close();
  app.locals.learning?.close();
  server.close(() => process.exit(0));
  server.closeAllConnections();
}

process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
