import { AlreadyRunning } from "./daemon/server.ts";
import { startService } from "./service.ts";

try {
  const service = await startService({ env: process.env });
  const stop = () => void service.stop().then(() => process.exit(0));
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
} catch (error) {
  process.stderr.write(`armorhermes-service: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(error instanceof AlreadyRunning ? 0 : 1);
}
