import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const CLI_PATH = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  "../scripts/swarm-cli.sh"
);

// Ensure minimal state dir structure exists for wakeup command
function ensureStateDir(stateDir) {
  const sessionsDir = path.join(stateDir, "sessions");
  if (!fs.existsSync(sessionsDir)) fs.mkdirSync(sessionsDir, { recursive: true });
  const sessionsFile = path.join(sessionsDir, "swarm-sessions.json");
  if (!fs.existsSync(sessionsFile)) {
    fs.writeFileSync(sessionsFile, JSON.stringify({ sessions: [], pools: {} }));
  }
}

// Helper: run swarm-cli.sh wakeup with custom env
function runWakeup(env = {}) {
  const tmpRoot = env.SWARM_STATE_DIR || fs.mkdtempSync(path.join(os.tmpdir(), "swarm-wakeup-"));
  ensureStateDir(tmpRoot);
  const baseEnv = {
    SWARM_STATE_DIR: tmpRoot,
    SWARM_WORKSPACE_ROOT: env.SWARM_WORKSPACE_ROOT || "",
    HOME: env.HOME || os.homedir(),
    ...env,
  };
  return execFileSync("bash", [CLI_PATH, "wakeup"], {
    env: { ...process.env, ...baseEnv },
    encoding: "utf8",
  });
}

test("dirty_trees: clean when SWARM_WORKSPACE_ROOT has clean git repos", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-wakeup-clean-"));
  // Create the expected repo structure under SWARM_WORKSPACE_ROOT
  const wsRoot = tmpRoot;
  const mpwDir = path.join(wsRoot, "multi-project-workspace");
  const cabDir = path.join(wsRoot, "curl-ai-bridge");
  const strDir = path.join(wsRoot, "stridectl");

  fs.mkdirSync(mpwDir, { recursive: true });
  fs.mkdirSync(cabDir, { recursive: true });
  fs.mkdirSync(strDir, { recursive: true });

  // Init git repos
  execFileSync("bash", ["-c", "cd " + mpwDir + " && git init && git config user.email 't@t' && git config user.name 'T'"], { encoding: "utf8" });
  execFileSync("bash", ["-c", "cd " + cabDir + " && git init && git config user.email 't@t' && git config user.name 'T'"], { encoding: "utf8" });
  execFileSync("bash", ["-c", "cd " + strDir + " && git init && git config user.email 't@t' && git config user.name 'T'"], { encoding: "utf8" });

  const env = {
    SWARM_STATE_DIR: tmpRoot,
    SWARM_WORKSPACE_ROOT: wsRoot,
  };
  const out = runWakeup(env);
  assert.match(out, /dirty_trees: clean/);
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test("dirty_trees: reports dirty_trees: curl-ai-bridge(N) when untracked file added", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-wakeup-dirty-"));
  const wsRoot = tmpRoot;
  const cabDir = path.join(wsRoot, "curl-ai-bridge");
  fs.mkdirSync(cabDir, { recursive: true });

  execFileSync("bash", ["-c", "cd " + cabDir + " && git init && git config user.email 't@t' && git config user.name 'T'"], { encoding: "utf8" });

  // Add an untracked file
  const untrackedFile = path.join(cabDir, "NEW_FILE.txt");
  fs.writeFileSync(untrackedFile, "hello");

  const env = {
    SWARM_STATE_DIR: tmpRoot,
    SWARM_WORKSPACE_ROOT: wsRoot,
  };
  const out = runWakeup(env);
  assert.match(out, /dirty_trees: curl-ai-bridge\(1\)/);
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test("agy_session_ok: <20 lines and <60000 bytes outputs agy_session_ok", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-wakeup-ok-"));
  const fakeHome = path.join(tmpRoot, "home");
  const brainDir = path.join(fakeHome, ".gemini", "antigravity-cli", "brain");
  const id = "12345678-aaaa-bbbb";
  const logDir = path.join(brainDir, id, ".system_generated", "logs");
  const transcriptPath = path.join(logDir, "transcript.jsonl");

  fs.mkdirSync(logDir, { recursive: true });
  // Write a short transcript with 10 lines
  fs.writeFileSync(transcriptPath, "line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\nline9\nline10\n");

  const env = {
    HOME: fakeHome,
    SWARM_STATE_DIR: tmpRoot,
  };
  const out = runWakeup(env);
  assert.match(out, /agy_session_ok: 12345678/);
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test("agy_session_warn: >=20 lines (22 lines) outputs agy_session_warn", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-wakeup-warnlines-"));
  const fakeHome = path.join(tmpRoot, "home");
  const brainDir = path.join(fakeHome, ".gemini", "antigravity-cli", "brain");
  const id = "12345678-aaaa-bbbb";
  const logDir = path.join(brainDir, id, ".system_generated", "logs");
  const transcriptPath = path.join(logDir, "transcript.jsonl");

  fs.mkdirSync(logDir, { recursive: true });
  // Write a transcript with 22 lines
  const lines = [];
  for (let i = 1; i <= 22; i++) lines.push(`line${i}`);
  fs.writeFileSync(transcriptPath, lines.join("\n") + "\n");

  const env = {
    HOME: fakeHome,
    SWARM_STATE_DIR: tmpRoot,
  };
  const out = runWakeup(env);
  assert.match(out, /agy_session_warn: 12345678/);
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test("agy_session_warn: >=60000 bytes (65000 chars) outputs agy_session_warn", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-wakeup-warnbytes-"));
  const fakeHome = path.join(tmpRoot, "home");
  const brainDir = path.join(fakeHome, ".gemini", "antigravity-cli", "brain");
  const id = "12345678-aaaa-bbbb";
  const logDir = path.join(brainDir, id, ".system_generated", "logs");
  const transcriptPath = path.join(logDir, "transcript.jsonl");

  fs.mkdirSync(logDir, { recursive: true });
  // Write a single line of 65000 chars (exceeds 60000 bytes threshold)
  const longContent = "x".repeat(65000);
  fs.writeFileSync(transcriptPath, longContent + "\n");

  const env = {
    HOME: fakeHome,
    SWARM_STATE_DIR: tmpRoot,
  };
  const out = runWakeup(env);
  assert.match(out, /agy_session_warn: 12345678/);
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});