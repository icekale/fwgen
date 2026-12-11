import { createApp } from './app.ts';
import { loadConfig } from './config.ts';

const HOUSEKEEPING_INTERVAL_MS = 5 * 60_000;

const cfg = loadConfig();
const app = createApp(cfg);

await app.init();
await app.server.listen({ host: cfg.host, port: cfg.port });

const timer = setInterval(() => {
  app.housekeeping().catch((err) => app.server.log.error({ err }, 'housekeeping failed'));
}, HOUSEKEEPING_INTERVAL_MS);

// A rejection nobody handled is a bug, but not a reason to drop every build in progress:
// report it and keep serving.
process.on('unhandledRejection', (err) => {
  app.server.log.error({ err }, 'unhandled rejection');
});

let stopping = false;
const shutdown = (signal: string) => {
  if (stopping) return;
  stopping = true;
  app.server.log.info({ signal }, 'shutting down');
  clearInterval(timer);
  app.shutdown().finally(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
};
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
