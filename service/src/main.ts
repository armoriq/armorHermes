import { AlreadyRunning } from "./daemon/server.ts";
import { RESTART_EXIT_CODE } from "./daemon/update.ts";
import { realRun, runCli } from "./cli/main.ts";
import { startService, type RunningService } from "./service.ts";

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

let service: RunningService | undefined;
// The updater has already put the new bundle in bin/. Exiting 75 makes launchd (KeepAlive) and
// systemd (Restart=on-failure) start it; a zero exit would leave nothing running.
const restart = (version: string) => {
  process.stderr.write(`armorhermes-service: updated to ${version}; restarting\n`);
  const stop = service?.stop() ?? Promise.resolve();
  void stop.finally(() => process.exit(RESTART_EXIT_CODE));
};

try {
  process.on("unhandledRejection", (reason) => process.stderr.write(`armorhermes-service: unhandled rejection: ${String(reason)}\n`));
  service = await startService({ env: process.env, onRestart: restart });
  const stop = () =>
    void service
      ?.stop()
      .catch((error) => process.stderr.write(`armorhermes-service: stop failed: ${String(error)}\n`))
      .finally(() => process.exit(0));
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
} catch (error) {
  process.stderr.write(`armorhermes-service: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(error instanceof AlreadyRunning ? 0 : 1);
}
