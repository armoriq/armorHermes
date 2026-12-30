import type { ClientIdentity } from "@armoriq/sdk/plugin";
import type { EdgeFor } from "../adapter/edge.ts";
import type { Log, Login } from "../core/types.ts";

export interface Uploads {
  readonly client: ClientIdentity;
  // The SDK's edge for a login; every upload goes through it.
  readonly edge: EdgeFor;
  // Null while logged out or after relogin_required; every pump stays idle then.
  login(): Login | null;
  // Every backend response goes here so one set of 401/403/402 rules applies. `sender` is the login
  // that made the request: a late answer must not apply to a newer one.
  report(status: number, body: unknown, sender: Login): void;
}

export interface EvidenceDeps {
  readonly dataDir: string;
  readonly uploads: Uploads;
  readonly log: Log;
}

export { PRODUCT } from "../daemon/auth.ts";
