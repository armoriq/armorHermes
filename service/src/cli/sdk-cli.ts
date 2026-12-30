// SDK 1.1 exports no path to its CLI, and `armoriq login` is the one device-login flow, so this
// reaches the file by its path; the build bundles it, so nothing is looked up at run time.
export async function runSdkCli(argv: string[]): Promise<number> {
  const { runCliMain } = (await import("../../node_modules/@armoriq/sdk/dist/cli/index.js")) as { runCliMain: (argv: string[]) => Promise<number> };
  return runCliMain(argv);
}
