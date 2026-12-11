type Template = { readonly name: string; readonly description: string; readonly policy: unknown };

const statement = (id: string, effect: string, action: Record<string, unknown>, conditions: unknown[] = []) => ({
  id,
  effect,
  principal: { type: "agent", id: "hermes" },
  action,
  resource: { type: "workspace", scope: "current" },
  conditions,
});

const policy = (name: string, description: string, decision: string, statements: unknown[]) => ({
  schemaVersion: "armor.policy.v1",
  kind: "PolicyProfile",
  metadata: { name, description },
  defaults: { decision, conflictResolution: "deny_overrides" },
  statements,
});

const READ_TOOLS = ["read_file", "search_files"];

const ENV_FILE = "(^|[/\\\\])\\.[eE][nN][vV]($|\\.)";
const ENV_IN_COMMAND = "(^|[\\s/\\\\'\"=<>(:@,{;|&`])\\.[eE][nN][vV]($|[\\s'\".;|&)<>*?`},])";
const WRAP = "(sudo|doas|env|exec|eval|builtin|nohup|xargs|time|nice|timeout|stdbuf)";
const ASSIGN = "[A-Za-z_][A-Za-z0-9_]*=\\S*[ \\t]+";
const NETWORK_COMMAND =
  "(^|[;&|(`'\"\\n{!]|\\$\\(|\\b(then|do|else|elif|if|while|until)[ \\t])[ \\t]*(" + ASSIGN + ")*" +
  "((command[ \\t]+|" + WRAP + "[ \\t]+(-\\S*([ \\t]+[^-0-9\\s;&|()'\"`=][^\\s;&|()'\"`=]*)?[ \\t]+|" + ASSIGN + "|[0-9.]+[smhd]?[ \\t]+)*))*" +
  "\\\\?([^\\s;&|()'\"`]*/)?([cC][uU][rR][lL]|[wW][gG][eE][tT])(\\s|$)";

const forbidReadEnv = () => statement("forbid-read-env", "forbid", { type: "tool", in: READ_TOOLS }, [{ field: "file.path", op: "matches", value: ENV_FILE }]);
const forbidBashEnv = () => statement("forbid-bash-env", "forbid", { type: "tool", eq: "terminal" }, [{ field: "bash.raw", op: "matches", value: ENV_IN_COMMAND }]);
const forbidNetworkExfil = () => statement("forbid-network-exfil", "forbid", { type: "tool", eq: "terminal" }, [{ field: "bash.raw", op: "matches", value: NETWORK_COMMAND }]);

// The ArmorIQ policy templates, in Hermes tool names.
export const POLICY_TEMPLATES: Readonly<Record<string, Template>> = {
  "all-allow": {
    name: "All Allow",
    description: "Everything permitted — intent planning still enforced",
    policy: policy("all-allow", "Everything permitted — intent planning still enforced", "allow", [statement("allow-all", "permit", { type: "tool", eq: "*" })]),
  },
  "strict-read-only": {
    name: "Strict Read-Only",
    description: "Only read_file and search_files allowed. terminal and writes denied.",
    policy: policy("strict-read-only", "Only read_file and search_files allowed. terminal and writes denied.", "deny", [
      statement("allow-read-tools", "permit", { type: "tool", in: READ_TOOLS }),
    ]),
  },
  balanced: {
    name: "Balanced",
    description: "Read allowed. terminal and writes require approval.",
    policy: policy("balanced", "Read allowed. terminal and writes require approval.", "allow", [
      statement("allow-read-tools", "permit", { type: "tool", in: READ_TOOLS }),
      statement("hold-terminal-write", "require_approval", { type: "tool", in: ["terminal", "write_file", "patch"] }),
    ]),
  },
  lockdown: {
    name: "Lockdown",
    description: "All tools require approval. Nothing auto-allowed.",
    policy: policy("lockdown", "All tools require approval. Nothing auto-allowed.", "deny", [
      statement("hold-all", "require_approval", { type: "tool", eq: "*" }),
    ]),
  },
  architect: {
    name: "Architect",
    description: "Explore wide, write inside workspace, never destroy",
    policy: policy("architect", "Explore wide, write inside workspace, never destroy", "hold", [
      statement("forbid-destructive-terminal", "forbid", { type: "tool", eq: "terminal" }, [{ field: "bash.program", op: "in", value: ["rm", "sudo", "chmod"] }]),
      statement("forbid-force-push", "forbid", { type: "tool", eq: "terminal" }, [{ field: "bash.raw", op: "matches", value: "git push.*--force" }]),
      forbidReadEnv(),
      forbidBashEnv(),
      forbidNetworkExfil(),
      statement("hold-deploy", "require_approval", { type: "tool", eq: "terminal" }, [{ field: "bash.raw", op: "matches", value: "deploy" }]),
      statement("allow-read-tools", "permit", { type: "tool", in: [...READ_TOOLS, "web_search"] }),
      statement("hold-write-outside-workspace", "require_approval", { type: "tool", in: ["write_file", "patch"] }, [{ field: "file.path", op: "within_workspace", value: false }]),
      statement("allow-write-inside-workspace", "permit", { type: "tool", in: ["write_file", "patch"] }, [{ field: "file.path", op: "within_workspace", value: true }]),
    ]),
  },
  "quality-guardian": {
    name: "Quality Guardian",
    description: "Read and test freely, gate CI and secrets, cautious default",
    policy: policy("quality-guardian", "Read and test freely, gate CI and secrets, cautious default", "hold", [
      forbidReadEnv(),
      forbidBashEnv(),
      forbidNetworkExfil(),
      statement("hold-write-github", "require_approval", { type: "tool", in: ["write_file", "patch"] }, [{ field: "file.path", op: "matches", value: "\\.github" }]),
      statement("allow-read-tools", "permit", { type: "tool", in: [...READ_TOOLS, "web_search"] }),
      statement("allow-test-runners", "permit", { type: "tool", eq: "terminal" }, [
        { field: "bash.program", op: "in", value: ["pytest", "npm", "jest", "eslint", "go", "cargo", "make"] },
      ]),
      statement("allow-write-inside-workspace", "permit", { type: "tool", in: ["write_file", "patch"] }, [{ field: "file.path", op: "within_workspace", value: true }]),
    ]),
  },
  "velocity-machine": {
    name: "Velocity Machine",
    description: "Fast and low friction, hard stops on destroy, exfil and publish",
    policy: policy("velocity-machine", "Fast and low friction, hard stops on destroy, exfil and publish", "allow", [
      statement("forbid-destructive-terminal", "forbid", { type: "tool", eq: "terminal" }, [{ field: "bash.program", op: "in", value: ["rm", "sudo", "chmod"] }]),
      statement("forbid-force-push", "forbid", { type: "tool", eq: "terminal" }, [{ field: "bash.raw", op: "matches", value: "git push.*--force" }]),
      statement("forbid-publish", "forbid", { type: "tool", eq: "terminal" }, [{ field: "bash.raw", op: "matches", value: "publish" }]),
      forbidReadEnv(),
      forbidBashEnv(),
      forbidNetworkExfil(),
      statement("allow-read-tools", "permit", { type: "tool", in: [...READ_TOOLS, "web_search"] }),
      statement("allow-write-inside-workspace", "permit", { type: "tool", in: ["write_file", "patch"] }, [{ field: "file.path", op: "within_workspace", value: true }]),
      statement("forbid-write-outside-workspace", "forbid", { type: "tool", in: ["write_file", "patch"] }, [{ field: "file.path", op: "within_workspace", value: false }]),
    ]),
  },
  "night-owl": {
    name: "Night Owl",
    description: "Solo off-hours, confirm writes and terminal, deny by default",
    policy: policy("night-owl", "Solo off-hours, confirm writes and terminal, deny by default", "deny", [
      statement("forbid-destructive-terminal", "forbid", { type: "tool", eq: "terminal" }, [{ field: "bash.program", op: "in", value: ["rm", "sudo", "chmod"] }]),
      statement("forbid-force-push", "forbid", { type: "tool", eq: "terminal" }, [{ field: "bash.raw", op: "matches", value: "git push.*--force" }]),
      statement("hold-all-terminal", "require_approval", { type: "tool", eq: "terminal" }),
      statement("hold-all-writes", "require_approval", { type: "tool", in: ["write_file", "patch"] }),
      statement("allow-read-tools", "permit", { type: "tool", in: [...READ_TOOLS, "web_search"] }),
      forbidReadEnv(),
      forbidBashEnv(),
      forbidNetworkExfil(),
    ]),
  },
};

export function getTemplateNames(): string[] {
  return Object.keys(POLICY_TEMPLATES);
}

export function getTemplate(name: string): Template | null {
  return Object.hasOwn(POLICY_TEMPLATES, name) ? (POLICY_TEMPLATES[name] ?? null) : null;
}
