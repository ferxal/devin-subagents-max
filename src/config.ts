import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

/**
 * Bridge configuration: one optional JSON file.
 *
 * Resolution order:
 *   1. `--config PATH` (explicit; missing file is an error)
 *   2. `DEVIN_SUBAGENTS_CONFIG` env var (missing file is an error)
 *   3. `<cwd>/devin-subagents.config.json` when it exists
 *   4. `~/.config/devin-subagents.config.json` when it exists
 *   5. built-in defaults
 *
 * The file schema is strict: unknown keys and wrong types are rejected.
 * Relative `statePath` (and a relative `command` that contains a path
 * separator) resolve against the config file's directory.
 */

export const DEFAULT_CONFIG_FILE = "devin-subagents.config.json";
export const PERMISSION_POLICIES = ["auto", "always", "operator"] as const;
export type PermissionPolicy = (typeof PERMISSION_POLICIES)[number];

const ID_RE = /^[^\s\\]{1,128}$/;
/** account names surface in tool args and logs — same shape as subagent names */
const ACCOUNT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * One Devin account: an isolated `devin acp` child process. Credentials
 * come from either `env` (e.g. WINDSURF_API_KEY) or a redirected data dir
 * (APPDATA on Windows, XDG_DATA_HOME elsewhere) holding a `devin auth
 * login` profile — both are just env overrides to the child.
 */
export interface AccountSpec {
  env?: Record<string, string>;
  /**
   * API key sent via the ACP `authenticate` handshake. Falls back to
   * WINDSURF_API_KEY/DEVIN_API_KEY in `env`, then the account's own
   * credentials.toml.
   */
  apiKey?: string;
  /** agent binary override (bare name via PATH; a path resolves vs config dir) */
  command?: string;
  args?: string[];
  /** session DB override for this account's data dir */
  sessionDbPath?: string;
  /** max sessions with an in-flight turn on this account (default: global) */
  maxConcurrent?: number;
  /** default permission mode for this account's new sessions */
  mode?: string;
  /** default model for this account's new sessions (must be advertised) */
  model?: string;
}

export interface BridgeConfig {
  /** agent binary (bare name resolves via PATH; a path resolves vs config dir) */
  command: string;
  /** argv for the agent (e.g. ["acp"]) */
  args: string[];
  /** where the name -> sessionId map is persisted */
  statePath: string;
  /** auto = pick allow_once; always = pick allow_always; operator = queue for permission */
  permission: PermissionPolicy;
  /** default mode applied at session/new (e.g. "smart") */
  mode: string;
  /** default model confirmed at session/new (e.g. "swe-2-max") */
  model: string;
  /** timeout for non-prompt agent RPCs (session/prompt is unbounded) */
  rpcTimeoutMs: number;
  /**
   * a turn with no session/update or permission activity for this long is
   * treated as stalled: session/cancel is sent, and if the turn still does
   * not settle within another timeout it is force-closed locally (default
   * 600000 = 10min; 0 disables)
   */
  turnIdleTimeoutMs: number;
  /** per-session event ring buffer size */
  bufferCap: number;
  /**
   * mark managed sessions hidden=1 in devin's session DB so they stay out
   * of user-facing lists (/resume, `devin list`, agent `session/list`)
   */
  hideFromSessionList: boolean;
  /** devin session DB override (default: platform data dir path) */
  sessionDbPath?: string;
  /**
   * inject a per-session MCP server exposing `report(message)` into every
   * subagent via session/new|load mcpServers (default: true)
   */
  reportTool: boolean;
  /**
   * bridge-side notices for turn completion and permission requests
   * (default: true)
   */
  autoNotify: boolean;
  /**
   * append a short "you have a report tool" hint to the spawn task so the
   * subagent knows it exists (default: true; requires reportTool)
   */
  reportHint: boolean;
  /**
   * named Devin accounts, each backed by its own `devin acp` process.
   * spawn() assigns sessions round-robin across accounts under each
   * account's concurrency cap. Absent = one implicit "default" account
   * built from the top-level command/args/sessionDbPath.
   */
  accounts?: Record<string, AccountSpec>;
  /** account for sessions persisted before `accounts` existed / unlabeled */
  defaultAccount?: string;
  /** per-account cap on sessions with a turn in flight (default 4) */
  maxConcurrentPerAccount: number;
  /**
   * API key for the implicit default account's ACP `authenticate`
   * handshake (newer devin acp ignores stored CLI credentials in ACP
   * mode). Falls back to env keys, then credentials.toml.
   */
  apiKey?: string;
}

const ALLOWED_KEYS = new Set([
  "command",
  "args",
  "statePath",
  "permission",
  "mode",
  "model",
  "rpcTimeoutMs",
  "turnIdleTimeoutMs",
  "bufferCap",
  "hideFromSessionList",
  "sessionDbPath",
  "reportTool",
  "autoNotify",
  "reportHint",
  "accounts",
  "defaultAccount",
  "maxConcurrentPerAccount",
  "apiKey",
]);

const DEFAULTS: Omit<BridgeConfig, "statePath" | "sessionDbPath"> = {
  command: "devin",
  args: ["acp"],
  permission: "operator",
  mode: "smart",
  model: "swe-2-max",
  rpcTimeoutMs: 30_000,
  turnIdleTimeoutMs: 600_000,
  bufferCap: 500,
  hideFromSessionList: true,
  reportTool: true,
  autoNotify: true,
  reportHint: true,
  maxConcurrentPerAccount: 4,
};

export interface LoadedConfig {
  config: BridgeConfig;
  /** absolute path of the file actually loaded (undefined = defaults) */
  file?: string;
  /** keys the file specified explicitly (they are deliberate, not ambient) */
  specified: ReadonlySet<keyof BridgeConfig>;
  /** --help was passed */
  help: boolean;
}

export const USAGE = `devin-subagents — Devin ACP sessions as MCP subagents

Usage: node dist/index.js [--config PATH] [--help]

  --config PATH   JSON config file (default resolution:
                  $DEVIN_SUBAGENTS_CONFIG, then
                  ./${DEFAULT_CONFIG_FILE}, then
                  ~/.config/${DEFAULT_CONFIG_FILE}, then built-in defaults)
  --help          show this text

Config keys (all optional): command, args, statePath, permission
("auto"|"always"|"operator"), mode, model, rpcTimeoutMs, turnIdleTimeoutMs,
bufferCap,
hideFromSessionList, sessionDbPath, reportTool, autoNotify, reportHint,
accounts, defaultAccount, maxConcurrentPerAccount, apiKey.
Only DEVIN_SUBAGENTS_CONFIG is read from the environment (config file
location); no other environment variables are used as bridge settings.
`;

function fail(where: string, msg: string): never {
  throw new Error(`config ${where}: ${msg}`);
}

export function loadBridgeConfig(
  argv: string[],
  cwd = process.cwd(),
): LoadedConfig {
  let explicit: string | undefined;
  let help = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") {
      help = true;
    } else if (a === "--config") {
      const v = argv[++i];
      if (!v) throw new Error("--config requires a path");
      explicit = v;
    } else if (a.startsWith("--config=")) {
      explicit = a.slice("--config=".length);
      if (!explicit) throw new Error("--config requires a path");
    } else {
      throw new Error(
        `unknown argument "${a}" (only --config PATH and --help are supported)`,
      );
    }
  }
  if (help) {
    return {
      config: { ...DEFAULTS, statePath: path.join(cwd, ".devin-subagents.json") },
      specified: new Set(),
      help: true,
    };
  }

  let file: string | undefined;
  if (explicit !== undefined) {
    file = path.resolve(cwd, explicit);
    if (!existsSync(file)) fail(file, "file not found");
  } else {
    const fromEnv = process.env.DEVIN_SUBAGENTS_CONFIG;
    if (fromEnv) {
      file = path.resolve(cwd, fromEnv);
      if (!existsSync(file)) fail(file, "file not found");
    } else {
      const candidate = path.join(cwd, DEFAULT_CONFIG_FILE);
      if (existsSync(candidate)) {
        file = candidate;
      } else {
        const userConfig = path.join(
          homedir(),
          ".config",
          DEFAULT_CONFIG_FILE,
        );
        if (existsSync(userConfig)) file = userConfig;
      }
    }
  }

  const baseDir = file ? path.dirname(file) : cwd;
  const cfg = {
    ...DEFAULTS,
    statePath: path.join(baseDir, ".devin-subagents.json"),
  } as BridgeConfig;
  const specified = new Set<keyof BridgeConfig>();
  if (!file) return { config: cfg, specified, help: false };

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    fail(file, `invalid JSON: ${e instanceof Error ? e.message : e}`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    fail(file, "top level must be an object");
  }
  const o = raw as Record<string, unknown>;
  for (const k of Object.keys(o)) {
    if (!ALLOWED_KEYS.has(k)) {
      fail(
        file,
        `unknown key "${k}" (allowed: ${[...ALLOWED_KEYS].join(", ")})`,
      );
    }
  }

  const rel = (v: string) =>
    path.isAbsolute(v) ? v : path.resolve(baseDir, v);

  if (o.command !== undefined) {
    if (typeof o.command !== "string" || !o.command.trim()) {
      fail(file, `command must be a non-empty string`);
    }
    cfg.command = /[/\\]/.test(o.command) ? rel(o.command) : o.command;
    specified.add("command");
  }
  if (o.args !== undefined) {
    if (
      !Array.isArray(o.args) ||
      !o.args.every((a) => typeof a === "string")
    ) {
      fail(file, `args must be an array of strings`);
    }
    cfg.args = o.args as string[];
    specified.add("args");
  }
  if (o.statePath !== undefined) {
    if (typeof o.statePath !== "string" || !o.statePath.trim()) {
      fail(file, `statePath must be a non-empty string`);
    }
    cfg.statePath = rel(o.statePath);
    specified.add("statePath");
  }
  if (o.permission !== undefined) {
    if (
      typeof o.permission !== "string" ||
      !(PERMISSION_POLICIES as readonly string[]).includes(o.permission)
    ) {
      fail(
        file,
        `permission must be one of ${PERMISSION_POLICIES.join("|")}`,
      );
    }
    cfg.permission = o.permission as PermissionPolicy;
    specified.add("permission");
  }
  for (const k of ["mode", "model"] as const) {
    if (o[k] !== undefined) {
      if (typeof o[k] !== "string" || !ID_RE.test(o[k] as string)) {
        fail(file, `${k} must be 1-128 chars without whitespace`);
      }
      cfg[k] = o[k] as string;
      specified.add(k);
    }
  }
  for (const k of ["rpcTimeoutMs", "bufferCap"] as const) {
    if (o[k] !== undefined) {
      if (!Number.isInteger(o[k]) || (o[k] as number) < 1) {
        fail(file, `${k} must be an integer >= 1`);
      }
      cfg[k] = o[k] as number;
      specified.add(k);
    }
  }
  if (o.turnIdleTimeoutMs !== undefined) {
    if (
      !Number.isInteger(o.turnIdleTimeoutMs) ||
      (o.turnIdleTimeoutMs as number) < 0
    ) {
      fail(file, `turnIdleTimeoutMs must be an integer >= 0 (0 disables)`);
    }
    cfg.turnIdleTimeoutMs = o.turnIdleTimeoutMs as number;
    specified.add("turnIdleTimeoutMs");
  }
  if (o.hideFromSessionList !== undefined) {
    if (typeof o.hideFromSessionList !== "boolean") {
      fail(file, `hideFromSessionList must be a boolean`);
    }
    cfg.hideFromSessionList = o.hideFromSessionList;
    specified.add("hideFromSessionList");
  }
  if (o.sessionDbPath !== undefined) {
    if (typeof o.sessionDbPath !== "string" || !o.sessionDbPath.trim()) {
      fail(file, `sessionDbPath must be a non-empty string`);
    }
    cfg.sessionDbPath = rel(o.sessionDbPath);
    specified.add("sessionDbPath");
  }
  for (const k of ["reportTool", "autoNotify", "reportHint"] as const) {
    if (o[k] !== undefined) {
      if (typeof o[k] !== "boolean") {
        fail(file, `${k} must be a boolean`);
      }
      cfg[k] = o[k] as boolean;
      specified.add(k);
    }
  }
  if (o.maxConcurrentPerAccount !== undefined) {
    if (
      !Number.isInteger(o.maxConcurrentPerAccount) ||
      (o.maxConcurrentPerAccount as number) < 1
    ) {
      fail(file, `maxConcurrentPerAccount must be an integer >= 1`);
    }
    cfg.maxConcurrentPerAccount = o.maxConcurrentPerAccount as number;
    specified.add("maxConcurrentPerAccount");
  }
  if (o.apiKey !== undefined) {
    if (typeof o.apiKey !== "string" || !o.apiKey.trim()) {
      fail(file, `apiKey must be a non-empty string`);
    }
    cfg.apiKey = o.apiKey;
    specified.add("apiKey");
  }
  if (o.accounts !== undefined) {
    cfg.accounts = parseAccounts(o.accounts, file, baseDir, rel);
    specified.add("accounts");
  }
  if (o.defaultAccount !== undefined) {
    if (typeof o.defaultAccount !== "string" || !o.defaultAccount.trim()) {
      fail(file, `defaultAccount must be a non-empty string`);
    }
    cfg.defaultAccount = o.defaultAccount;
    specified.add("defaultAccount");
  }
  if (
    cfg.defaultAccount !== undefined &&
    cfg.accounts !== undefined &&
    !(cfg.defaultAccount in cfg.accounts)
  ) {
    fail(
      file,
      `defaultAccount "${cfg.defaultAccount}" is not a key of accounts`,
    );
  }
  return { config: cfg, file, specified, help: false };
}

const ACCOUNT_KEYS = new Set([
  "env",
  "apiKey",
  "command",
  "args",
  "sessionDbPath",
  "maxConcurrent",
  "mode",
  "model",
]);

function parseAccounts(
  raw: unknown,
  file: string,
  baseDir: string,
  rel: (v: string) => string,
): Record<string, AccountSpec> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    fail(file, `accounts must be an object mapping names to specs`);
  }
  const out: Record<string, AccountSpec> = {};
  for (const [name, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!ACCOUNT_RE.test(name)) {
      fail(
        file,
        `accounts key "${name}" is invalid (1-64 chars from [A-Za-z0-9._-], starting with a letter or digit)`,
      );
    }
    if (!v || typeof v !== "object" || Array.isArray(v)) {
      fail(file, `accounts.${name} must be an object`);
    }
    const a = v as Record<string, unknown>;
    for (const k of Object.keys(a)) {
      if (!ACCOUNT_KEYS.has(k)) {
        fail(
          file,
          `accounts.${name}: unknown key "${k}" (allowed: ${[...ACCOUNT_KEYS].join(", ")})`,
        );
      }
    }
    const spec: AccountSpec = {};
    if (a.env !== undefined) {
      if (!a.env || typeof a.env !== "object" || Array.isArray(a.env)) {
        fail(file, `accounts.${name}.env must be an object of strings`);
      }
      const env: Record<string, string> = {};
      for (const [k, val] of Object.entries(a.env as Record<string, unknown>)) {
        if (!ENV_KEY_RE.test(k) || typeof val !== "string") {
          fail(
            file,
            `accounts.${name}.env: "${k}" must be an env-var name mapped to a string`,
          );
        }
        env[k] = val;
      }
      spec.env = env;
    }
    if (a.apiKey !== undefined) {
      if (typeof a.apiKey !== "string" || !a.apiKey.trim()) {
        fail(file, `accounts.${name}.apiKey must be a non-empty string`);
      }
      spec.apiKey = a.apiKey;
    }
    if (a.command !== undefined) {
      if (typeof a.command !== "string" || !a.command.trim()) {
        fail(file, `accounts.${name}.command must be a non-empty string`);
      }
      spec.command = /[/\\]/.test(a.command) ? rel(a.command) : a.command;
    }
    if (a.args !== undefined) {
      if (
        !Array.isArray(a.args) ||
        !a.args.every((x) => typeof x === "string")
      ) {
        fail(file, `accounts.${name}.args must be an array of strings`);
      }
      spec.args = a.args as string[];
    }
    if (a.sessionDbPath !== undefined) {
      if (typeof a.sessionDbPath !== "string" || !a.sessionDbPath.trim()) {
        fail(file, `accounts.${name}.sessionDbPath must be a non-empty string`);
      }
      spec.sessionDbPath = rel(a.sessionDbPath);
    }
    if (a.maxConcurrent !== undefined) {
      if (!Number.isInteger(a.maxConcurrent) || (a.maxConcurrent as number) < 1) {
        fail(file, `accounts.${name}.maxConcurrent must be an integer >= 1`);
      }
      spec.maxConcurrent = a.maxConcurrent as number;
    }
    for (const k of ["mode", "model"] as const) {
      if (a[k] !== undefined) {
        if (typeof a[k] !== "string" || !ID_RE.test(a[k] as string)) {
          fail(file, `accounts.${name}.${k} must be 1-128 chars without whitespace`);
        }
        spec[k] = a[k] as string;
      }
    }
    out[name] = spec;
  }
  return out;
}
