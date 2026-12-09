import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT_DIR = resolve(fileURLToPath(new URL("..", import.meta.url)));
const CLI = resolve(ROOT_DIR, "scripts/ai-doctor.mjs");

/**
 * Run the CLI in a fully offline mode. Every test passes DATABASE_PATH so the
 * doctor never touches (or creates) the real workspace database, and no test
 * allows probing, so nothing here opens a socket or spends quota.
 */
function runDoctor(args, { env = {}, cwd = ROOT_DIR } = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: "utf8",
    timeout: 30_000,
    env: { ...process.env, ...env }
  });
}

function withTempDatabase(run) {
  const directory = mkdtempSync(resolve(tmpdir(), "ai-doctor-test-"));
  try {
    return run(resolve(directory, "workspace.sqlite"), directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function runOfflineJson(databasePath, extraArgs = [], { cwd = ROOT_DIR } = {}) {
  const result = runDoctor(["--json", "--offline", ...extraArgs], {
    env: { DATABASE_PATH: databasePath },
    cwd
  });
  assert.equal(result.status, 0, `doctor exited ${result.status}\n${result.stderr}`);
  assert.equal(result.stderr, "", "offline JSON runs should not write to stderr");
  return JSON.parse(result.stdout);
}

function levelCounts(checks) {
  return {
    ok: checks.filter((check) => check.level === "ok").length,
    warnings: checks.filter((check) => check.level === "warn").length,
    errors: checks.filter((check) => check.level === "error").length
  };
}

describe("ai-doctor CLI (offline)", () => {
  test("prints a single JSON document whose summary matches its checks", () => {
    withTempDatabase((databasePath) => {
      const payload = runOfflineJson(databasePath);

      assert.deepEqual(Object.keys(payload).sort(), ["checks", "probing", "summary"]);
      assert.equal(payload.probing, "skipped");
      assert.ok(Array.isArray(payload.checks) && payload.checks.length > 0);

      for (const check of payload.checks) {
        assert.equal(typeof check.area, "string");
        assert.equal(typeof check.message, "string");
        assert.ok(["ok", "warn", "error", "info"].includes(check.level), `unexpected level: ${check.level}`);
      }

      // The doctor appends its own workspace-environment entry, which is not
      // part of the check module's output.
      assert.ok(payload.checks.some((check) => check.area === "workspace-env"));
      assert.deepEqual(payload.summary, levelCounts(payload.checks));
      assert.equal(
        payload.summary.ok + payload.summary.warnings + payload.summary.errors,
        payload.checks.filter((check) => check.level !== "info").length
      );
    });
  });

  test("skips probing offline instead of reporting any lane as reachable", () => {
    withTempDatabase((databasePath) => {
      const payload = runOfflineJson(databasePath);

      assert.ok(
        payload.checks.some(
          (check) =>
            check.area === "probing" &&
            check.level === "info" &&
            /skipped/.test(check.message)
        ),
        "offline runs should report probing as skipped"
      );
      assert.ok(!payload.checks.some((check) => check.area === "lanes"), "no lane summary without probes");
      assert.ok(
        !payload.checks.some((check) => /\bis reachable\b|was probed/.test(check.message)),
        "offline output must not claim a probe succeeded"
      );
    });
  });

  test("prints level-prefixed lines and a summary whose counts match the checks", () => {
    withTempDatabase((databasePath) => {
      const result = runDoctor(["--offline"], { env: { DATABASE_PATH: databasePath } });
      assert.equal(result.status, 0, result.stderr);

      const lines = result.stdout.trim().split("\n");
      const match = lines.at(-1).match(/^AI doctor: (\d+) ok, (\d+) warnings, (\d+) errors\.$/);
      assert.ok(match, `missing summary line, got: ${lines.at(-1)}`);

      const reported = { ok: Number(match[1]), warnings: Number(match[2]), errors: Number(match[3]) };
      const checkLines = lines.filter((line) => /^\[(ok|warn|error|info)\] /.test(line));
      const counts = { ok: 0, warn: 0, error: 0, info: 0 };
      for (const line of checkLines) counts[line.match(/^\[(\w+)\]/)[1]] += 1;

      assert.deepEqual(reported, { ok: counts.ok, warnings: counts.warn, errors: counts.error });
      assert.equal(checkLines.length, counts.ok + counts.warn + counts.error + counts.info);
      assert.ok(!result.stdout.includes('"checks"'), "text mode must not print JSON");
    });
  });

  test("treats --no-probe as --offline", () => {
    withTempDatabase((databasePath) => {
      const payload = runOfflineJson(databasePath, ["--no-probe"]);

      assert.equal(payload.probing, "skipped");
      assert.ok(
        payload.checks.some(
          (check) => check.area === "probing" && check.level === "info" && /skipped/.test(check.message)
        )
      );
    });
  });

  test("--strict exits 0 when the run only contains warnings", () => {
    withTempDatabase((databasePath) => {
      const payload = runOfflineJson(databasePath, ["--strict"]);
      assert.equal(payload.summary.errors, 0);
      assert.ok(payload.summary.warnings >= 0);
    });
  });

  test("--strict exits 1 when the run contains an error", () => {
    withTempDatabase((_databasePath, directory) => {
      // A regular file in place of a directory makes the database path unwritable.
      const blocker = resolve(directory, "blocker");
      writeFileSync(blocker, "not a directory");
      const result = runDoctor(["--offline", "--strict"], {
        env: { DATABASE_PATH: resolve(blocker, "nested", "workspace.sqlite") }
      });

      assert.equal(result.status, 1, `expected strict failure, got ${result.status}`);
    });
  });
});

describe("ai-doctor CLI database checks", () => {
  test("reports a missing database in a writable directory without creating it", () => {
    withTempDatabase((databasePath) => {
      const payload = runOfflineJson(databasePath);
      const database = payload.checks.find((check) => check.area === "database");

      assert.ok(database, "doctor should report on the database");
      assert.equal(database.level, "ok");
      assert.match(database.message, /will be created on first start/);
      assert.ok(database.message.includes(databasePath));
      assert.equal(existsSync(databasePath), false, "doctor must not create the database");
    });
  });

  test("reports an unwritable database directory as an error but still exits 0 without --strict", () => {
    withTempDatabase((_databasePath, directory) => {
      const blocker = resolve(directory, "blocker");
      writeFileSync(blocker, "not a directory");
      const databasePath = resolve(blocker, "nested", "workspace.sqlite");

      const payload = runOfflineJson(databasePath);
      const database = payload.checks.find((check) => check.area === "database");

      assert.equal(database.level, "error");
      assert.match(database.message, /Cannot write/);
      assert.match(database.message, /nested/);
      assert.equal(payload.summary.errors, 1);
    });
  });

  test("resolves a relative DATABASE_PATH against the workspace root, not the cwd", () => {
    const payload = runOfflineJson(
      "apps/api/data/doctor-probe.sqlite",
      [],
      { cwd: tmpdir() }
    );
    const database = payload.checks.find((check) => check.area === "database");

    assert.equal(database.level, "ok");
    assert.ok(
      database.message.includes(resolve(ROOT_DIR, "apps/api/data/doctor-probe.sqlite")),
      `expected the workspace-root path in: ${database.message}`
    );
  });

  test("produces the same check sequence across offline runs", () => {
    withTempDatabase((databasePath) => {
      const first = runOfflineJson(databasePath);
      const second = runOfflineJson(databasePath);
      const shape = (payload) => payload.checks.map((check) => [check.area, check.level]);

      assert.deepEqual(shape(second), shape(first));
    });
  });
});