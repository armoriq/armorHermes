import { AlreadyRunning } from "./daemon/server.ts";
import { realRun, runCli } from "./cli/main.ts";
import { startService } from "./service.ts";

const args = process.argv.slice(2);
if (args.length > 0) {
  process.exit(
    await runCli(args, {
      env: process.env,
      platform: process.platform,
      run: realRun,
      out: (line) => console.log(line),
      err: (line) => console.error(line),
      uid: process.getuid?.() ?? 0,
    }),
  );
}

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
