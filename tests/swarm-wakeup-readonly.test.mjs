import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

test("swarm wakeup falls back to writable wakeup-meta.json when notifications dir is read-only", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-wakeup-ro-"));
  const sessDir = path.join(tmpRoot, "sessions");
  const notifDir = path.join(tmpRoot, "notifications");
  const fallbackDir = path.join(tmpRoot, "writable-cache");
  const fallbackMeta = path.join(fallbackDir, "wakeup-meta.json");
  fs.mkdirSync(sessDir, { recursive: true });
  fs.writeFileSync(
    path.join(sessDir, "swarm-sessions.json"),
    JSON.stringify({ sessions: [], pools: {} })
  );
  fs.mkdirSync(notifDir, { recursive: true });
  fs.chmodSync(notifDir, 0o500);
  try {
    const cliPath = path.resolve(
      path.dirname(new URL(import.meta.url).pathname),
      "../scripts/swarm-cli.sh"
    );
    const env = {
      ...process.env,
      SWARM_STATE_DIR: tmpRoot,
      SWARM_WAKEUP_META_PATH: fallbackMeta
    };
    const out1 = execFileSync("bash", [cliPath, "wakeup"], { env, encoding: "utf8" });
    assert.match(out1, /cli_meta_changed:/);
    assert.equal(fs.existsSync(path.join(notifDir, "wakeup-meta.json")), false);
    assert.equal(fs.existsSync(fallbackMeta), true);

    const out2 = execFileSync("bash", [cliPath, "wakeup"], { env, encoding: "utf8" });
    assert.match(out2, /cli_meta_changed:\s*none/);
  } finally {
    fs.chmodSync(notifDir, 0o700);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
