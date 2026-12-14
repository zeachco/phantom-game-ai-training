// Bootstrap only: wires the request handler (http.ts) to Bun.serve and logs
// the startup state. All route logic lives in http.ts, so tests can import
// and exercise `handle` without starting a server.
import { PORT } from './config.ts';
import { mongoState } from './db.ts';
import { handle } from './http.ts';

const server = Bun.serve({
  port: PORT,
  fetch: handle,
});

console.log(
  `phantom-ai-training server listening on :${server.port} (mongo: ${mongoState()})`,
);
