import type { ClientIdentity } from "@armoriq/sdk/dist/client_identity.js";
import type { Log, Login } from "../core/types.ts";

export interface Uploads {
  readonly client: ClientIdentity;
  readonly headers: Readonly<Record<string, string>>;
  // Null while logged out or after relogin_required; every pump stays idle then.
  login(): Login | null;
  // Every backend response goes here so one set of 401/403/402 rules applies.
  report(status: number, body: unknown): void;
}

export interface EvidenceDeps {
  readonly dataDir: string;
  readonly uploads: Uploads;
  readonly log: Log;
}

export { PRODUCT } from "../daemon/auth.ts";
