import { AlreadyRunning } from "./daemon/server.ts";
import { startService } from "./service.ts";

try {
  process.on("unhandledRejection", (reason) => process.stderr.write(`armorhermes-service: unhandled rejection: ${String(reason)}\n`));
  const service = await startService({ env: process.env });
  const stop = () =>
    void service
      .stop()
      .catch((error) => process.stderr.write(`armorhermes-service: stop failed: ${String(error)}\n`))
      .finally(() => process.exit(0));
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
} catch (error) {
  process.stderr.write(`armorhermes-service: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(error instanceof AlreadyRunning ? 0 : 1);
}
