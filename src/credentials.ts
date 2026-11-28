import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

/**
 * Resolve a Devin API key for ACP `authenticate`.
 *
 * Newer `devin acp` builds intentionally ignore local CLI credentials
 * (credentials.toml / WINDSURF_API_KEY env) in ACP mode — the host must
 * call the ACP `authenticate` method with `meta.api_key`. This module
 * finds that key: explicit config first (handled by the caller), then
 * the usual env vars, then the `windsurf_api_key` field inside the
 * account's own credentials.toml (profile-dir accounts resolve their
 * own file via the redirected data dir).
 */

/** devin's per-user data dir for the given (possibly account-scoped) env. */
export function devinDataDir(env: NodeJS.ProcessEnv): string {
  const home = homedir();
  if (process.platform === "win32") {
    return path.join(
      env.APPDATA ?? path.join(home, "AppData", "Roaming"),
      "devin",
    );
  }
  // XDG layout on Linux and macOS (per devin's on-disk format docs)
  return path.join(
    env.XDG_DATA_HOME ?? path.join(home, ".local", "share"),
    "devin",
  );
}

/** windsurf_api_key out of `<data-dir>/credentials.toml`, if present. */
export function readApiKeyFromCredentials(
  env: NodeJS.ProcessEnv,
): string | undefined {
  const file = path.join(devinDataDir(env), "credentials.toml");
  if (!existsSync(file)) return undefined;
  try {
    const m = readFileSync(file, "utf8").match(
      /windsurf_api_key\s*=\s*["']([^"']+)["']/,
    );
    return m?.[1];
  } catch {
    return undefined;
  }
}

/** API key from the conventional env vars, if any. */
export function apiKeyFromEnv(
  env: NodeJS.ProcessEnv | undefined,
): string | undefined {
  const v = env?.WINDSURF_API_KEY ?? env?.DEVIN_API_KEY;
  return typeof v === "string" && v.trim() ? v : undefined;
}
