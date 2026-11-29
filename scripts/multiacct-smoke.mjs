// One-off multi-account smoke: spawn N sessions across the configured
// account pool, each creating a file, then report distribution/results.
import { mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Controller } from "../dist/controller.js";
import { loadBridgeConfig } from "../dist/config.js";

const N = 24;
// config resolves via --config arg, $DEVIN_SUBAGENTS_CONFIG, ./config,
// then ~/.config/devin-subagents.config.json
const { config } = loadBridgeConfig(process.argv.slice(2));
// test-only: auto-approve permissions so turns don't stall on operator mode,
// and "none" model = each account's agent default (token accounts advertise
// a different catalog than the main login)
config.permission = "auto";
config.model = "none";
// test-only: shrink the stall watchdog so a hung turn is cancelled within
// the wait deadline instead of the production 10min default
config.turnIdleTimeoutMs = 120_000;
config.cwd = mkdtempSync(path.join(tmpdir(), "multiacct-"));
// keep the smoke's name->session map out of the user's real state file
config.statePath = path.join(config.cwd, ".smoke-state.json");
config.onLog = (l) => console.log("[devin]", l);

const ctl = new Controller(config);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

console.log("cwd:", config.cwd);
console.log("accounts:", Object.keys(config.accounts));

// fire all spawns without awaiting — pickAccount+claim are synchronous,
// so all N claims land before any turn settles
const pending = [];
for (let i = 1; i <= N; i++) {
  const name = `t${String(i).padStart(2, "0")}`;
  pending.push(
    ctl
      .spawn(
        name,
        `Create an empty file named "${name}.txt" in the current working directory using your file tools, then reply with just DONE.`,
      )
      .then((r) => ({ name, ok: true, account: r.account }))
      .catch((e) => ({ name, ok: false, error: String(e?.message ?? e) })),
  );
}
const spawned = await Promise.all(pending);
const dist = {};
for (const s of spawned) {
  if (s.ok) dist[s.account] = (dist[s.account] ?? 0) + 1;
  else console.log("SPAWN FAIL", s.name, s.error);
}
console.log("spawned:", spawned.filter((s) => s.ok).length, "distribution:", dist);

// wait for every session to settle (idle/stopped/dead), generous deadline
const deadline = Date.now() + 10 * 60_000;
const statuses = {};
for (;;) {
  let pendingCount = 0;
  for (const name of spawned.map((s) => s.name)) {
    const s = ctl.registry.get(name);
    if (!s) continue;
    statuses[name] = s.status;
    if (s.status === "running" || s.status === "starting") pendingCount++;
  }
  if (pendingCount === 0 || Date.now() > deadline) break;
  await sleep(3000);
}
console.log("final statuses:", statuses);

// verify the files actually landed
let files = 0;
for (let i = 1; i <= N; i++) {
  const f = path.join(config.cwd, `t${String(i).padStart(2, "0")}.txt`);
  if (existsSync(f)) files++;
}
console.log(`files created: ${files}/${N} in ${config.cwd}`);

const list = await ctl.list();
console.log(
  "accounts alive:",
  list.accounts.map((a) => `${a.account}:${a.alive ? "up" : "down"}`).join(" "),
);
ctl.close();
process.exit(0);
