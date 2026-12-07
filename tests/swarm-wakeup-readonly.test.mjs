import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

test("swarm wakeup succeeds when state notifications dir is read-only (EACCES)", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-wakeup-ro-"));
  const sessDir = path.join(tmpRoot, "sessions");
  const notifDir = path.join(tmpRoot, "notifications");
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
    const out = execFileSync("bash", [cliPath, "wakeup"], {
      env: { ...process.env, SWARM_STATE_DIR: tmpRoot },
      encoding: "utf8"
    });
    assert.match(out, /cli_meta_changed:/);
    assert.equal(fs.existsSync(path.join(notifDir, "wakeup-meta.json")), false);
  } finally {
    fs.chmodSync(notifDir, 0o700);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
