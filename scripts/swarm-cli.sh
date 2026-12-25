#!/usr/bin/env bash
set -euo pipefail

# Resolve this script's own physical directory through symlinks (e.g. ~/.local/bin/swarm -> entry/swarm -> scripts/swarm-cli.sh).
SWARM_CLI_SOURCE="$(readlink -f -- "${BASH_SOURCE[0]}" 2>/dev/null || printf '%s' "${BASH_SOURCE[0]}")"
SWARM_CLI_DIR="$(CDPATH= cd -- "$(dirname -- "$SWARM_CLI_SOURCE")" && pwd -P)"
# Keep Kilo discoverable globally; OpenCode is resolved through the canonical
# four-tier binding on demand, so the legacy directory cannot shadow PATH order.
CLI_BIN_DIR="$HOME/.kilo/bin"
if [ -d "$CLI_BIN_DIR" ]; then
  PATH="$CLI_BIN_DIR${PATH:+:$PATH}"
fi
export PATH
MPW_DIR="${MPW_DIR:-$(dirname -- "$SWARM_CLI_DIR")}"
SWARM_WORKSPACE_ROOT="${SWARM_WORKSPACE_ROOT:-}"
if [ -z "$SWARM_WORKSPACE_ROOT" ]; then
  # A linked worktree's directory is not the workspace root. Resolve the
  # shared Git metadata directory so CLI paths and sibling-repository roots
  # remain anchored to the primary MPW checkout without touching it.
  MPW_GIT_COMMON_DIR=""
  if command -v git >/dev/null 2>&1; then
    MPW_GIT_COMMON_DIR="$(git -C "$MPW_DIR" rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"
  fi
  if [ -n "$MPW_GIT_COMMON_DIR" ] && [ -d "$MPW_GIT_COMMON_DIR" ]; then
    MPW_PRIMARY_DIR="$(dirname -- "$MPW_GIT_COMMON_DIR")"
    SWARM_WORKSPACE_ROOT="$(dirname -- "$MPW_PRIMARY_DIR")"
  else
    SWARM_WORKSPACE_ROOT="$(dirname -- "$MPW_DIR")"
  fi
fi
# SWARM-PORTABLE-001: one env contract for every state path. SWARM_STATE_DIR wins so a
# clone/container/CI runner never writes into the developer's real state tree.
if [ -n "${SWARM_STATE_DIR:-}" ]; then
  if [ -z "$(printf '%s' "$SWARM_STATE_DIR" | tr -d '[:space:]')" ]; then
    echo "swarm: state_root_invalid: SWARM_STATE_DIR is whitespace-only" >&2
    exit 78
  fi
  STATE_ROOT="$SWARM_STATE_DIR"
elif [ -n "${SWARM_STATE_ROOT:-}" ]; then
  STATE_ROOT="$SWARM_STATE_ROOT"
else
  STATE_ROOT="$HOME/.local/state/curl-ai-bridge"
fi
# Do not silently inherit the historical legacy/gen-1 defaults for an interactive
# CLI invocation. The migrated live root inherits the effective systemd contract;
# alternate roots must provide an explicit, validated mode.
if ! printenv SWARM_STATE_LAYOUT >/dev/null 2>&1 && ! printenv SWARM_MIGRATION_GENERATION >/dev/null 2>&1; then
  DEFAULT_LIVE_STATE_ROOT="$HOME/.local/state/curl-ai-bridge"
  if [ "$STATE_ROOT" = "$DEFAULT_LIVE_STATE_ROOT" ]; then
    SYSTEMD_STATE_ENV=""
    if command -v systemctl >/dev/null 2>&1; then
      SYSTEMD_STATE_ENV="$(systemctl --user show swarm-overnight.service --property=Environment --value 2>/dev/null || true)"
    fi
    if [ -n "$SYSTEMD_STATE_ENV" ]; then
      for STATE_ENV_PAIR in $SYSTEMD_STATE_ENV; do
        case "$STATE_ENV_PAIR" in
          SWARM_STATE_DIR=*|SWARM_STATE_LAYOUT=*|SWARM_MIGRATION_GENERATION=*|SWARM_MIGRATION_MANIFEST_ROOT=*|SWARM_MIGRATION_WITNESS_ROOT=*)
            STATE_ENV_NAME="$(printf '%s' "$STATE_ENV_PAIR" | cut -d= -f1)"
            if ! printenv "$STATE_ENV_NAME" >/dev/null 2>&1; then export "$STATE_ENV_PAIR"; fi
            ;;
        esac
      done
      if [ "$(printenv SWARM_STATE_DIR 2>/dev/null || true)" != "$STATE_ROOT" ]; then
        echo "swarm: state_contract_mismatch: systemd state root does not match CLI target" >&2
        exit 78
      fi
    else
      # User-space fallback is restricted to the default live state root and
      # only runs when systemd unit introspection is unavailable/empty. The
      # helper validates the V2 marker, then verifies the complete immutable
      # V1 -> V2 evidence chain before returning any environment values.
      FALLBACK_STATE_ENV="$(node "$SWARM_CLI_DIR/swarm-state-contract-fallback.mjs" "$STATE_ROOT" "$SWARM_WORKSPACE_ROOT" 2>&1)" || {
        FALLBACK_REASON="$(printf '%s
' "$FALLBACK_STATE_ENV" | head -n 1)"
        echo "swarm: state_contract_unavailable: systemd environment unavailable and user-space evidence rejected ($FALLBACK_REASON)" >&2
        exit 78
      }
      while IFS='=' read -r STATE_ENV_NAME STATE_ENV_VALUE; do
        [ -n "$STATE_ENV_NAME" ] || continue
        case "$STATE_ENV_NAME" in
          SWARM_STATE_DIR|SWARM_STATE_LAYOUT|SWARM_MIGRATION_GENERATION|SWARM_MIGRATION_MANIFEST_ROOT|SWARM_MIGRATION_WITNESS_ROOT) ;;
          *) echo "swarm: state_contract_fallback_invalid_output" >&2; exit 78 ;;
        esac
        STATE_ENV_VALUE="$(printf '%s' "$STATE_ENV_VALUE" | base64 --decode 2>/dev/null)" || {
          echo "swarm: state_contract_fallback_invalid_output" >&2
          exit 78
        }
        if ! printenv "$STATE_ENV_NAME" >/dev/null 2>&1; then
          export "$STATE_ENV_NAME=$STATE_ENV_VALUE"
        fi
      done <<< "$FALLBACK_STATE_ENV"
      if [ "$(printenv SWARM_STATE_DIR 2>/dev/null || true)" != "$STATE_ROOT" ]; then
        echo "swarm: state_contract_mismatch: user-space state root does not match CLI target" >&2
        exit 78
      fi
    fi
  else
    echo "swarm: state_mode_required: set SWARM_STATE_LAYOUT and SWARM_MIGRATION_GENERATION explicitly for a non-default state root" >&2
    exit 78
  fi
fi
if ! printenv SWARM_STATE_LAYOUT >/dev/null 2>&1 || ! printenv SWARM_MIGRATION_GENERATION >/dev/null 2>&1; then
  echo "swarm: state_mode_incomplete: SWARM_STATE_LAYOUT and SWARM_MIGRATION_GENERATION must be supplied together" >&2
  exit 78
fi
if { [ "$SWARM_STATE_LAYOUT" = "canonical" ] && [ "$SWARM_MIGRATION_GENERATION" != "2" ]; } || { [ "$SWARM_STATE_LAYOUT" = "legacy" ] && [ "$SWARM_MIGRATION_GENERATION" != "1" ]; }; then
  echo "swarm: state_layout_generation_mismatch: canonical requires generation 2; legacy requires generation 1" >&2
  exit 78
fi
if [ "$SWARM_STATE_LAYOUT" = "legacy" ]; then
  if ! printenv SWARM_STATE_DIR >/dev/null 2>&1 && ! printenv SWARM_STATE_ROOT >/dev/null 2>&1; then
    echo "swarm: legacy_state_root_required: explicit SWARM_STATE_DIR or SWARM_STATE_ROOT is required for Gen-1 opt-in" >&2
    exit 78
  fi
  case "$STATE_ROOT" in
    /*) ;;
    *) echo "swarm: legacy_state_root_invalid: state root must be absolute" >&2; exit 78 ;;
  esac
fi
if [ "$SWARM_STATE_LAYOUT" = "canonical" ]; then
  for REQUIRED_STATE_VAR in SWARM_STATE_DIR SWARM_MIGRATION_MANIFEST_ROOT SWARM_MIGRATION_WITNESS_ROOT; do
    REQUIRED_STATE_VALUE="$(printenv "$REQUIRED_STATE_VAR" 2>/dev/null || true)"
    case "$REQUIRED_STATE_VALUE" in
      /*) ;;
      *) echo "swarm: canonical_migration_context_invalid: $REQUIRED_STATE_VAR must be an absolute path" >&2; exit 78 ;;
    esac
  done
fi
SWARM_BOARD_DB="${SWARM_BOARD_DB:-$MPW_DIR/apps/api/data/workspace.sqlite}"
SWARM_WINDOW_SEC="${SWARM_WINDOW_SEC:-300}"
SWARM_HORIZON_MS="${SWARM_HORIZON_MS:-18000000}"
export MPW_DIR SWARM_WORKSPACE_ROOT SWARM_BOARD_DB SWARM_WINDOW_SEC SWARM_HORIZON_MS SWARM_CLI_DIR
export SWARM_STATE_DIR="$STATE_ROOT"
# Validate the shared environment contract before stateful CLI code runs.
# Gen-2 additionally verifies the complete immutable V1 -> V2 evidence chain.
if [ "$#" -gt 0 ] && [ "$1" != "help" ] && [ "$1" != "-h" ] && [ "$1" != "--help" ]; then
  if ! node --input-type=module -e '
    import { pathToFileURL } from "node:url";
    const sourceDir = process.env.SWARM_CLI_DIR;
    const envModule = await import(pathToFileURL(sourceDir + "/env.mjs"));
    const resolved = envModule.resolveSwarmStateEnv(process.env);
    const blocking = resolved.diagnostics.filter((item) =>
      ["alias_conflict", "invalid_state_dir", "invalid_layout", "invalid_migration_generation",
       "state_layout_generation_mismatch", "canonical_migration_context_missing"].includes(item.type)
    );
    if (blocking.length) {
      process.stderr.write("swarm: state_environment_invalid: " + blocking.map((item) => item.type).join(",") + "\n");
      process.exit(78);
    }
    if (resolved.layout === "canonical") {
      const migration = await import(pathToFileURL(sourceDir + "/swarm-state-dual-resolver.mjs"));
      try {
        const verified = migration.resolveVerifiedCanonicalContext({ stateRoot: resolved.stateDir, env: process.env });
        if (verified.generation !== 2 || verified.authority?.authority !== "canonical") throw new Error("canonical_generation2_authority_required");
      } catch (error) {
        process.stderr.write("swarm: canonical_migration_evidence_invalid: " + (error.code || error.message) + "\n");
        process.exit(78);
      }
    }
  '; then
    exit 78
  fi
fi
# Keep CLI stdout/stderr clean and JSON-safe (suppress Node 22 SQLite ExperimentalWarning).
case " ${NODE_OPTIONS:-} " in
  *" --no-warnings=ExperimentalWarning "*) ;;
  *) export NODE_OPTIONS="${NODE_OPTIONS:+${NODE_OPTIONS} }--no-warnings=ExperimentalWarning" ;;
esac
if [ "${SWARM_STATE_LAYOUT:-legacy}" = "canonical" ]; then
  OVERNIGHT_DIR="$STATE_ROOT/active/overnight"
  STOP_FILE="$STATE_ROOT/ledger/STOP_SWARM"
else
  OVERNIGHT_DIR="$STATE_ROOT/overnight"
  STOP_FILE="$OVERNIGHT_DIR/STOP_SWARM"
fi

usage() {
  cat <<'EOF'
Usage: swarm <command> [args...]

Commands:
  local [args...]      Local llama.cpp CLI (0.5b / 1.5b GGUF)
  remote [args...]     Remote GPU/TPU/AI-Models CLI (Colab / Kaggle 4 pools)
  direct [args...]     Lightweight tool-calling CLI (<30MB RAM: cloudflare|vercel)
  pack [args...]       Zero-LLM local context packer
  brief [args...]      One-call <=4KB executive brief (status + handoff + history grep)
  discover [args...]   Discover/Create prioritized tasks & multi-option cases
  trio [args...]       Inspect/promote/demote across Discovery <-> Case <-> Task ($0, dry-run default)
  case-solve [args...] Auto-resolve open cases (pauses on unrecoverable options)
  schedule [args...]   Project SP-009 priority schedule (--simulate dry-run)
  review [args...]     Deterministic + $0 sibling diff review & test gate
  queue [args...]      Run 1 bounded queue tick (workspace-wide, policy gated)
  run [args...]        Run Plan -> Build -> Review -> Publish cycle
  overnight [args...]  Workspace-wide unattended supervisor (policy + kill-switch + circuit breaker)
  relay [args...]      Graceful multi-sibling relay (discover|fix, no hard close)
  lessons [args...]    Sync advisory lesson register (protected single-file backup)
  compact [args...]    Compact JSONL session history (protected single-file backup)
  improve [--apply]    Progressive improvement loop: usage ok-rates + telemetry -> lessons (dry-run default)
  backup [--keep n]    Atomic snapshot of cases.sqlite + board sqlite into backups/sqlite/ (rotate keep-N)
  handoff [args...]    Save/read <=30-line Session Handoff Card (zero-LLM)
  retire [args...]     Retire a session (save handoff card + record in retired-sessions.json)
  core <subcmd> [...]  Unified agents core CLI (scale-gate, self-check, pools, trust, calibrate, bridge, sync-dropbox)
  scale-gate [args...] Shortcut for 'swarm core scale-gate' ($0 CPU/RAM/disk concurrency gate)
  ask [args...]        Query an old session (default: $0 grep; optional READ-ONLY llm)
  undo <file>          Undo ONLY the last edit to <file> via protectedWriteFile backup
  prune-backups        Prune old .backups after git stage/commit/push (keeps 1 passing backup)
  checkpoint [args...] Protect passing diff across all 3 layers (per-file backup + git commit + GitHub push)
  notify [args...]     Send Ubuntu desktop/log alert or --check-remote (Kaggle/Colab/GitHub)
  stop                 Arm graceful kill-switch (STOP_SWARM)
  resume               Clear kill-switch (STOP_SWARM)
  measure [args]       Measure phase: decision-outcome ledger + relay telemetry aggregation
  workflow [args]      Reusable workflow registry: list / run declarative workflows
  status               Show registry, queue, cases, and kill-switch status (--json supported)
  env [--json]         Show canonical resolved swarm environment contract
  state-context [opts] Shared state resolution (--json|--shell|--print FIELD|--null; --operation diagnostic|read-state|read-sensitive|mutate)
  serve [--port 4100]  Start swarm-api HTTP/JSON + SSE server (OpenAPI 3.1)
  tui [--url <url>]    Attach thin terminal dashboard to swarm-api (HTTP+SSE)
  scan-workflows       Zero-token scripted scan of SWARM_WORKSPACE_ROOT for portable workflows
  scan [args...]       Alias for scan-workflows ($0-token workspace workflow scan)
  preflight "<query>"  Zero-token pre-implementation redundancy scan + canonical translation layer
  study [args...]      Zero-token study: telemetry/lessons (or context pack with --query)
  plan [--json]        SP-009 dry-run execution plan over live board tasks + open cases
  next [--json]        Show top 3 actionable next steps from live SP-009 queue ($0 tokens)
  build [--execute]    Run governed-cycle workflow (dry-run default; --execute to apply)
  doctor               Check guardrails: kill-switch, 5h ledger, overnight report, git cleanliness
  wakeup [since_sha]   Emit portable zero-LLM wakeup brief after a short/long break
  capabilities         Emit canonical D5 capability-manifest/v1.0 JSON
  help, -h, --help     Show this help
EOF
}

cmd="${1:-help}"
shift || true

case "$cmd" in
  version|--version|-V)
    _sha="$(git -C "$MPW_DIR" rev-parse --short HEAD 2>/dev/null || echo unknown)"
    echo "swarm (swarm-cli.sh) contract=workspace-env-name-aliases/v4 mpw=$_sha"
    exit 0 ;;
  local)        exec node "$MPW_DIR/scripts/local-llama-cli.mjs" "$@" ;;
  remote)       exec node "$MPW_DIR/scripts/remote-gpu-cli.mjs" "$@" ;;
  direct)       exec node "$MPW_DIR/scripts/swarm-direct.mjs" "$@" ;;
  pack)         exec node "$MPW_DIR/scripts/swarm-context-pack.mjs" "$@" ;;
  brief)        exec node "$MPW_DIR/scripts/swarm-brief.mjs" "$@" ;;
  discover)     exec node "$MPW_DIR/scripts/swarm-discover.mjs" "$@" ;;
  trio)         exec node "$MPW_DIR/scripts/swarm-trio.mjs" "$@" ;;
  case-solve)   exec node "$MPW_DIR/scripts/swarm-case-solve.mjs" "$@" ;;
  schedule)     exec node "$MPW_DIR/scripts/swarm-schedule.mjs" "$@" ;;
  review)       exec node "$MPW_DIR/scripts/swarm-review.mjs" "$@" ;;
  queue)
    case " $* " in *" --workspace-root "*) ;; *) set -- "$@" --workspace-root "$SWARM_WORKSPACE_ROOT" ;; esac
    exec node "$MPW_DIR/scripts/swarm-queue-run.mjs" "$@" ;;
  run)       exec node "$MPW_DIR/scripts/swarm-run.mjs" "$@" ;;
  overnight)
    case " $* " in *" --workspace-root "*) ;; *) set -- "$@" --workspace-root "$SWARM_WORKSPACE_ROOT" ;; esac
    case " $* " in *" --obs-refresh "*|*" --no-obs-refresh "*) ;; *) set -- "$@" --no-obs-refresh ;; esac
    exec node "$MPW_DIR/scripts/swarm-overnight.mjs" "$@" ;;
  relay)
    # Resolve OpenCode only when the selected relay roster actually contains it.
    # This keeps every other subcommand and non-OpenCode relay free of legacy PATH changes.
    relay_args=("$@")
    relay_needs_opencode=0
    for ((i=0; i<${#relay_args[@]}; i++)); do
      case "${relay_args[$i]}" in
        --siblings)
          if [ $((i + 1)) -lt ${#relay_args[@]} ]; then
            IFS=',' read -r -a relay_siblings <<< "${relay_args[$((i + 1))]}"
            for relay_sibling in "${relay_siblings[@]}"; do
              [[ "$relay_sibling" =~ ^[[:space:]]*opencode[[:space:]]*$ ]] && relay_needs_opencode=1
            done
          fi
          ;;
        --preset)
          if [ "${relay_args[$((i + 1))]:-}" = "tier1-ring" ]; then
            relay_needs_opencode=1
          fi
          ;;
      esac
    done
    if [ "$relay_needs_opencode" -eq 1 ]; then
      if resolved_opencode=$(OPENCODE_CALLER_PATH="$0" "$SWARM_CLI_DIR/opencode-resolver.sh"); then
        export OPENCODE_BIN="$resolved_opencode"
      else
        resolver_status=$?
        # A roster that explicitly requires OpenCode cannot proceed unresolved.
        printf 'swarm: OpenCode resolution failed (resolver exit %s)\n' "$resolver_status" >&2
        exit "$resolver_status"
      fi
    fi
    exec node "$MPW_DIR/scripts/swarm-relay.mjs" "${relay_args[@]}"
    ;;
  lessons)      exec node "$MPW_DIR/scripts/swarm-lesson-sync.mjs" "$@" ;;
  workflow)     exec node "$MPW_DIR/scripts/swarm-workflow.mjs" "$@" ;;
  compact)      exec node "$MPW_DIR/scripts/swarm-compact.mjs" "$@" ;;
  improve)      exec node "$MPW_DIR/scripts/swarm-improve.mjs" "$@" ;;
  backup)       exec node "$MPW_DIR/scripts/swarm-backup.mjs" "$@" ;;
  handoff)      exec node "$MPW_DIR/scripts/swarm-handoff.mjs" "$@" ;;
  tui)          exec node "$MPW_DIR/scripts/swarm-tui.mjs" "$@" ;;
  scan-workflows) exec node "$MPW_DIR/scripts/swarm-scan-workflows.mjs" "$@" ;;
  scan)           exec node "$MPW_DIR/scripts/swarm-scan-workflows.mjs" "$@" ;;
  preflight)      exec node "$MPW_DIR/scripts/swarm-preflight.mjs" "$@" ;;
  study)
    case " $* " in
      *" --query "*) exec node "$MPW_DIR/scripts/swarm-context-pack.mjs" "$@" ;;
      *)             exec node "$MPW_DIR/scripts/swarm-improve.mjs" "$@" ;;
    esac
    ;;
  plan)           exec node "$MPW_DIR/scripts/swarm-schedule.mjs" --simulate "$@" ;;
  next|--next)
    exec node --input-type=module -e '
      import { gatherLiveWork, projectSchedule } from "'"$MPW_DIR"'/scripts/swarm-schedule.mjs";
      const asJson = process.argv.includes("--json");
      const { tasks, cases } = await gatherLiveWork();
      const plan = projectSchedule({ tasks, cases });
      const top = plan.projected.slice(0, 3);
      if (asJson) {
        console.log(JSON.stringify({ ok: true, schema: "swarm.next/v1", counts: plan.counts, next: top }, null, 2));
      } else {
        console.log(`swarm next (${plan.counts.tasks} tasks, ${plan.counts.cases} cases):`);
        for (const p of top) {
          console.log(`  ${p.rank}. [${p.kind}] ${p.id} (${p.status}, score ${p.score}) — ${p.title}`);
        }
      }
    ' -- "$@"
    ;;
  build)          exec node "$MPW_DIR/scripts/swarm-workflow.mjs" run governed-cycle "$@" ;;
  retire)       exec node "$MPW_DIR/scripts/swarm-handoff.mjs" --retire "$@" ;;
  ask)          exec node "$MPW_DIR/scripts/swarm-ask.mjs" "$@" ;;
  undo)
    TARGET="${1:-}"
    if [ -z "$TARGET" ]; then echo "Usage: swarm undo <file>" >&2; exit 1; fi
    exec node --input-type=module -e '
      import { resolve } from "node:path";
      import { undoLastEdit } from "'"$MPW_DIR"'/apps/api/src/toolchain/dispatch/mutation-guard.js";
      const res = undoLastEdit(resolve(process.argv[1]));
      console.log(JSON.stringify(res, null, 2));
    ' "$TARGET"
    ;;
  prune-backups)
    exec node --input-type=module -e '
      import { execFileSync } from "node:child_process";
      import { existsSync, readdirSync } from "node:fs";
      import { join, resolve } from "node:path";
      import { pruneBackupsAfterGitCheckpoint } from "'"$MPW_DIR"'/apps/api/src/toolchain/dispatch/mutation-guard.js";
      import { statePaths } from "'"$MPW_DIR"'/scripts/swarm-state-paths.mjs";
      const mpw = "'"$MPW_DIR"'";
      const stateRoot = "'"$STATE_ROOT"'";
      const layoutPaths = statePaths({ ...process.env, SWARM_STATE_DIR: stateRoot });
      let committed = [];
      try {
        const out = execFileSync("git", ["-C", mpw, "diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"], { encoding: "utf8" }).trim();
        committed = out.split(/\r?\n/).filter(Boolean).map(p => resolve(mpw, p));
      } catch {}
      const stateDirs = [layoutPaths.sessionsDir, layoutPaths.lessonsDir, layoutPaths.handoffsDir, layoutPaths.reportsDir, layoutPaths.relayDir, layoutPaths.casesDir, layoutPaths.queueActiveDir]
        .map(dir => join(dir, ".backups"))
        .filter(d => existsSync(d));
      const res = pruneBackupsAfterGitCheckpoint({ committedPaths: committed, stateBackupDirs: stateDirs, keepRepoBackups: 1, keepStateBackups: 1 });
      console.log(JSON.stringify(res, null, 2));
    '
    ;;
  checkpoint)
    exec node --input-type=module -e '
      import { existsSync } from "node:fs";
      import { join } from "node:path";
      import { checkpointPassingDiff } from "'"$MPW_DIR"'/apps/api/src/toolchain/dispatch/mutation-guard.js";
      import { checkpointAllowed } from "'"$MPW_DIR"'/scripts/swarm-window-policy.mjs";
      import { statePaths } from "'"$MPW_DIR"'/scripts/swarm-state-paths.mjs";
      const __policy = checkpointAllowed(process.env);
      if (!__policy.ok) {
        const __job = process.env.SWARM_WINDOW_JOB || "(unset)";
        process.stderr.write(`swarm: ${__policy.reason} (SWARM_WINDOW_JOB=${__job})\n`);
        process.exit(2);
      }
      const argv = process.argv.slice(1);
      const flag = (n, fb) => { const i = argv.indexOf(n); return i >= 0 && i + 1 < argv.length ? argv[i + 1] : fb; };
      const msg = flag("-m", flag("--message", "chore(checkpoint): passing diff checkpoint"));
      const taskId = flag("--task", null);
      const category = flag("--category", "self-improvement");
      const sibling = flag("--sibling", null);
      // Canonical spelling is --quota-pool; --pool is legacy dual-read (quota-pool wins).
      const quotaPool = flag("--quota-pool", flag("--pool", null));
      if (quotaPool !== null && argv.includes("--pool") && !argv.includes("--quota-pool")) {
        process.stderr.write("swarm checkpoint: --pool is deprecated; use --quota-pool\n");
      }
      // Gate provenance (generic checkpoint path): --gate-verdict <ACCEPT artifact>
      // records verdictArtifactPath/gateSource in the checkpoint ledger, like the
      // publish-gate path. Env SWARM_GATE_VERDICT_PATH/SWARM_GATE_SOURCE remain honored.
      const gateVerdict = flag("--gate-verdict", process.env.SWARM_GATE_VERDICT_PATH || null);
      const gateSource = flag("--gate-source", process.env.SWARM_GATE_SOURCE || null);
      const gateWindow = flag("--window-id", process.env.SWARM_WINDOW_ID || null);
      const push = argv.includes("--push");
      const valueFlags = new Set(["-m", "--message", "--task", "--category", "--sibling", "--pool", "--quota-pool", "--gate-verdict", "--gate-source", "--window-id"]);
      const files = [];
      for (let i = 0; i < argv.length; i++) {
        if (valueFlags.has(argv[i])) { i++; continue; }
        if (argv[i].startsWith("--")) continue;
        files.push(argv[i]);
      }
      const stateRoot = "'"$STATE_ROOT"'";
      const layoutPaths = statePaths({ ...process.env, SWARM_STATE_DIR: stateRoot });
      const stateDirs = [layoutPaths.sessionsDir, layoutPaths.lessonsDir, layoutPaths.handoffsDir, layoutPaths.reportsDir, layoutPaths.relayDir, layoutPaths.casesDir, layoutPaths.queueActiveDir]
        .map(dir => join(dir, ".backups"))
        .filter(d => existsSync(d));
      const res = checkpointPassingDiff({
        repoDir: "'"$MPW_DIR"'",
        files,
        message: msg,
        taskId,
        category,
        sibling,
        quotaPool,
        backupRoot: layoutPaths.repoCheckpointsDir,
        stateBackupDirs: stateDirs,
        push,
        gate: gateVerdict
          ? { verdictPath: gateVerdict, gateSource, windowId: gateWindow }
          : null
      });
      console.log(JSON.stringify(res, null, 2));
    ' -- "$@"
    ;;
  notify)       exec node "$MPW_DIR/scripts/swarm-notify.mjs" "$@" ;;
  capabilities) exec node "$MPW_DIR/scripts/swarm-capabilities.mjs" "$@" ;;
  stop)
    exec node "$MPW_DIR/scripts/swarm-lifecycle.mjs" stop "$@"
    ;;
  resume)
    exec node "$MPW_DIR/scripts/swarm-lifecycle.mjs" resume "$@"
    ;;
  relocate)
    exec node "$MPW_DIR/scripts/swarm-relocate.mjs" "$@"
    ;;
  health)
    exec node "$MPW_DIR/scripts/swarm-health.mjs" "$@" ;;
  measure)      exec node "$MPW_DIR/scripts/swarm-measure.mjs" "$@" ;;
  status)
    if [ "${1:-}" = "--json" ]; then
      # SWARM-HEALTH-001: machine-readable rollup (read-only).
      exec node "$MPW_DIR/scripts/swarm-health.mjs" --json
    fi
    node --input-type=module -e '
      import fs from "node:fs";
      import path from "node:path";
      import { execFileSync } from "node:child_process";
      import { statePaths } from "'"$SWARM_CLI_DIR"'/swarm-state-paths.mjs";
      const paths = statePaths();
      const root = paths.root;
      const reg = JSON.parse(fs.readFileSync(paths.sessionsRegistryPath, "utf8"));
      const _aliasMap = new Map(); const _canon = new Set();
      try {
        const doc = JSON.parse(fs.readFileSync("'$MPW_DIR'/scripts/env-name-aliases.v4.json", "utf8"));
        for (const [c, ns] of Object.entries(doc.poolAliases || {})) { _canon.add(c); for (const a of ns || []) _aliasMap.set(a, c); }
      } catch {}
      const canonPool = (n) => {
        if (!n) return n;
        if (_aliasMap.has(n)) return _aliasMap.get(n);
        if (n.startsWith("opencode-console-")) { const cand = n.slice("opencode-console-".length) + "-opencode"; if (_canon.has(cand)) return cand; }
        return n;
      };
      const pools = new Set(reg.sessions.map(s => canonPool(s.quotaPool))).size;
      const idle = reg.sessions.filter(s => s.status === "idle" || s.status === "active").length;
      const qDir = paths.queueActiveDir;
      const cDir = paths.casesDir;
      const qCount = fs.existsSync(qDir) ? fs.readdirSync(qDir).filter(f => f.endsWith(".json")).length : 0;
      // Cases live in the sqlite registry; fall back to the legacy loose-file count.
      let cCount = fs.existsSync(cDir) ? fs.readdirSync(cDir).filter(f => f.endsWith(".json")).length : 0;
      const casesDb = path.join(cDir, "cases.sqlite");
      if (fs.existsSync(casesDb)) {
        try {
          const { DatabaseSync } = await import("node:sqlite");
          const db = new DatabaseSync(casesDb, { readOnly: true });
          const dbCount = db.prepare("select count(*) n from case_registry_records where json_extract(payload_json, ?) = ? or json_extract(payload_json, ?) in (?, ?, ?, ?)").get("$.state", "open_case", "$.status", "open", "investigating", "discussing", "decision_ready").n;
          cCount = Math.max(cCount, dbCount);
          db.close();
        } catch { /* keep legacy count */ }
      }
      let boardCases = 0;
      const boardDb = process.env.SWARM_BOARD_DB;
      if (boardDb && fs.existsSync(boardDb)) {
        try {
          const { DatabaseSync } = await import("node:sqlite");
          const bdb = new DatabaseSync(boardDb, { readOnly: true });
          boardCases = bdb.prepare("select count(*) n from cases where status in (?, ?, ?, ?)").get("open", "investigating", "discussing", "decision_ready").n;
          bdb.close();
        } catch { /* board cases optional */ }
      }
      let dCount = 0;
      const discDb = path.join(paths.discoveriesDir, "discoveries.sqlite");
      if (fs.existsSync(discDb)) {
        try {
          const { DatabaseSync } = await import("node:sqlite");
          const ddb = new DatabaseSync(discDb, { readOnly: true });
          dCount = ddb.prepare("select count(*) n from discoveries where state = ?").get("open_discovery").n;
          ddb.close();
        } catch { /* discoveries optional */ }
      }
      const stop = fs.existsSync(paths.stopSwitchPath);
      console.log(`swarm: sessions=${reg.sessions.length} pools=${pools} live=${idle} queue=${qCount} cases=${cCount + boardCases} (state=${cCount}, board=${boardCases}) discoveries=${dCount} killSwitch=${stop ? "ARMED" : "clear"}`);
    '
    # Per-pool lanes/limits/outcomes from burn telemetry (read-only, best-effort).
    if [ -f "$SWARM_WORKSPACE_ROOT/agents/src/swarm_pool_status.py" ]; then
      echo "=== POOL LANES & OUTCOMES ==="
      (cd "$SWARM_WORKSPACE_ROOT/agents/src" && timeout 10 uv run --no-project python swarm_pool_status.py) \
        || echo "pool_status: unavailable (telemetry reader failed)"
    fi
    ;;
  state-context) exec node "$MPW_DIR/scripts/swarm-state-context.mjs" "$@" ;;
  env)
    node --input-type=module -e '
      import fs from "node:fs";
      const out = {
        MPW_DIR: process.env.MPW_DIR,
        SWARM_WORKSPACE_ROOT: process.env.SWARM_WORKSPACE_ROOT,
        SWARM_STATE_DIR: process.env.SWARM_STATE_DIR,
        SWARM_STATE_LAYOUT: process.env.SWARM_STATE_LAYOUT,
        SWARM_MIGRATION_GENERATION: process.env.SWARM_MIGRATION_GENERATION,
        SWARM_MIGRATION_MANIFEST_ROOT: process.env.SWARM_MIGRATION_MANIFEST_ROOT || null,
        SWARM_MIGRATION_WITNESS_ROOT: process.env.SWARM_MIGRATION_WITNESS_ROOT || null,
        SWARM_BOARD_DB: process.env.SWARM_BOARD_DB,
        SWARM_CLI_DIR: process.argv[1],
        SWARM_WINDOW_SEC: Number(process.env.SWARM_WINDOW_SEC),
        SWARM_HORIZON_MS: Number(process.env.SWARM_HORIZON_MS),
        NODE_VERSION: process.version,
        NODE_OPTIONS: process.env.NODE_OPTIONS || "",
        killSwitch: fs.existsSync(process.argv[2]) ? "ARMED" : "clear"
      };
      if (process.argv[3] === "--json") console.log(JSON.stringify(out, null, 2));
      else for (const [k, v] of Object.entries(out)) console.log(`${k}=${v}`);
    ' "$SWARM_CLI_DIR" "$STOP_FILE" "${1:-}"
    ;;
  serve)
    PORT="${SWARM_API_PORT:-4100}"
    HOST="${SWARM_API_HOST:-127.0.0.1}"
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --port) PORT="$2"; shift 2 ;;
        --host) HOST="$2"; shift 2 ;;
        *) shift ;;
      esac
    done
    exec node --input-type=module -e '
      import { createSwarmServer } from "'"$MPW_DIR"'/packages/swarm-sdk/src/server.mjs";
      const port = Number(process.argv[1]);
      const host = process.argv[2];
      const { server } = createSwarmServer();
      server.listen(port, host, () => {
        console.log(`swarm-api listening on http://${host}:${port}/api/swarm (openapi: /api/swarm/openapi.json)`);
      });
    ' "$PORT" "$HOST"
    ;;
  doctor)
    "$0" status
    # entry/swarm is unversioned and must stay byte-identical to the repo copy.
    node "$MPW_DIR/scripts/swarm-entry-drift.mjs" || true
    # Resolve the script path before any cd: callers may invoke `swarm` from any cwd.
    SWARM_CLI_SOURCE="$(readlink -f -- "${BASH_SOURCE[0]}" 2>/dev/null || printf '%s' "${BASH_SOURCE[0]}")"
    SWARM_CLI_DIR=$(CDPATH= cd -- "$(dirname -- "$SWARM_CLI_SOURCE")" && pwd -P)
    node --input-type=module -e '
      import fs from "node:fs";
      import path from "node:path";
      import { execFileSync } from "node:child_process";
      import { statePaths } from "'"$SWARM_CLI_DIR"'/swarm-state-paths.mjs";
      const paths = statePaths();
      const root = paths.root;
      const ov = paths.overnightDir;
      const stop = fs.existsSync(paths.stopSwitchPath);
      const lp = paths.poolCallsPath;
      const cutoff = Date.now() - 5 * 3600 * 1000;
      const counts = {};
      const _aliasMap2 = new Map(); const _canon2 = new Set();
      try {
        const doc2 = JSON.parse(fs.readFileSync("'$MPW_DIR'/scripts/env-name-aliases.v4.json", "utf8"));
        for (const [c, ns] of Object.entries(doc2.poolAliases || {})) { _canon2.add(c); for (const a of ns || []) _aliasMap2.set(a, c); }
      } catch {}
      const canonPool2 = (n) => {
        if (!n) return n;
        if (_aliasMap2.has(n)) return _aliasMap2.get(n);
        if (n.startsWith("opencode-console-")) { const cand = n.slice("opencode-console-".length) + "-opencode"; if (_canon2.has(cand)) return cand; }
        return n;
      };
      if (fs.existsSync(lp)) {
        for (const l of fs.readFileSync(lp, "utf8").trim().split(/\r?\n/).filter(Boolean)) {
          try { const r = JSON.parse(l); if (r.atMs >= cutoff) { const p = canonPool2(r.quotaPool); counts[p] = (counts[p] || 0) + 1; } } catch {}
        }
      }
      const rp = path.join(ov, "overnight-report.json");
      const rep = fs.existsSync(rp) ? JSON.parse(fs.readFileSync(rp, "utf8")) : null;
      console.log(`guardrails: killSwitch=${stop ? "ARMED" : "clear"} calls5h=${JSON.stringify(counts)} lastOvernight=${rep ? `${rep.stopReason}(ticks=${rep.ticksExecuted},fail=${rep.consecutiveFailures})` : "none"}`);
      const cpLedger = paths.checkpointLedgerPath;
      if (fs.existsSync(cpLedger)) {
        const lines = fs.readFileSync(cpLedger, "utf8").trim().split(/\r?\n/).filter(Boolean);
        let files = 0, saved = 0, pushed = 0;
        for (const l of lines) { try { const r = JSON.parse(l); files += (r.filesCount||0); saved += (r.estimatedQuotaTurnsSaved||0); if (r.pushed) pushed++; } catch {} }
        console.log(`checkpoints: total=${lines.length} pushed=${pushed} filesProtected=${files} quotaTurnsSaved=${saved}`);
      }
    '
    # Relay quota admission ($0): same budget math as `swarm relay quota-status`,
    # so the doctor cannot drift from what the relay will actually admit.
    (cd "$SWARM_CLI_DIR/.." && node scripts/swarm-doctor-quota.mjs) || echo "relay_quota: unavailable (quota store unreadable)"
    timeout 5 git -C "$MPW_DIR" fetch --quiet origin 2>/dev/null || true
    AHEAD_BEHIND=$(git -C "$MPW_DIR" rev-list --left-right --count HEAD...@{u} 2>/dev/null || echo "0 0")
    AHEAD=$(echo "$AHEAD_BEHIND" | awk '{print $1}')
    BEHIND=$(echo "$AHEAD_BEHIND" | awk '{print $2}')
    echo "mpw_head=$(git -C "$MPW_DIR" rev-parse --short HEAD) dirty=$(git -C "$MPW_DIR" diff --name-only | wc -l) ahead=$AHEAD behind=$BEHIND"
    ;;
  wakeup)
    SINCE_SHA="${1:-HEAD~5}"
    echo "=== SWARM WAKEUP BRIEF ($(date -u +%Y-%m-%dT%H:%M:%SZ)) ==="
    "$0" status
    # Refresh materialized session-context views (warmup.md, handoff-digest,
    # prompt-cache) so the brief below is always fresh. Best-effort, timeout-
    # bounded; only content-hashed cache files under active/context/ are written.
    if [ -f "$SWARM_WORKSPACE_ROOT/agents/src/session_context.py" ]; then
      (cd "$SWARM_WORKSPACE_ROOT/agents/src" && timeout 10 uv run --no-project python session_context.py refresh >/dev/null 2>&1) \
        || echo "session_context: refresh skipped (unavailable)"
    fi
    echo "=== GIT DELTA ($SINCE_SHA..HEAD) ==="
    git -C "$MPW_DIR" log --oneline -n 10 "$SINCE_SHA..HEAD" 2>/dev/null || git -C "$MPW_DIR" log --oneline -n 5
    echo "=== TOP QUEUE & CASES ==="
    node --input-type=module -e '
      import fs from "node:fs";
      import path from "node:path";
      import { execFileSync } from "node:child_process";
      import { statePaths } from "'"$SWARM_CLI_DIR"'/swarm-state-paths.mjs";
      import { resolveVerifiedCanonicalContext, updateBaselineAtomic } from "'"$SWARM_CLI_DIR"'/swarm-state-dual-resolver.mjs";
      const paths = statePaths();
      const root = paths.root;
      const list = (dir) => {
        const d = dir;
        if (!fs.existsSync(d)) return [];
        return fs.readdirSync(d).filter(f => f.endsWith(".json")).map(f => JSON.parse(fs.readFileSync(path.join(d, f), "utf8")));
      };
      const q = list(paths.queueActiveDir).filter(t => t.state !== "done").slice(0, 5);
      let c = list(paths.casesDir).filter(x => x.state === "open_case").slice(0, 5);
      // SOLVE-005: cases live in the sqlite registry — read open cases + measure summary from it.
      const casesDb = path.join(paths.casesDir, "cases.sqlite");
      if (fs.existsSync(casesDb)) {
        try {
          const { DatabaseSync } = await import("node:sqlite");
          const db = new DatabaseSync(casesDb, { readOnly: true });
          const rows = db.prepare("select case_id, payload_json from case_registry_records order by updated_at desc").all();
          const open = rows.map(r => JSON.parse(r.payload_json)).filter(x => x.state === "open_case");
          c = open.slice(0, 5);
          console.log("open_cases_total:", open.length);
          db.close();
        } catch { /* fall back to legacy loose files */ }
      }
      // #320: the board sqlite (workspace.sqlite) is the canonical task store —
      // queue/active JSONs under-report, so surface live board rows here too.
      const boardDb = process.env.SWARM_BOARD_DB || path.join(process.env.MPW_DIR, "apps/api/data/workspace.sqlite");
      if (fs.existsSync(boardDb)) {
        try {
          const { DatabaseSync } = await import("node:sqlite");
          const db = new DatabaseSync(boardDb, { readOnly: true });
          const rows = db.prepare("select id, status, priority, title from tasks where status in (?, ?) order by id desc limit 10").all("todo", "in_progress");
          console.log("board_tasks_total:", db.prepare("select count(*) as n from tasks where status in (?, ?)").get("todo", "in_progress").n);
          console.log("board_tasks:", rows.map(r => `#${r.id}(${r.priority || "none"},${r.status})`).join(", ") || "none");
          db.close();
        } catch { /* board db unreadable — keep going */ }
      }
      let openDiscoveries = [];
      const discDb = path.join(paths.discoveriesDir, "discoveries.sqlite");
      if (fs.existsSync(discDb)) {
        try {
          const { DatabaseSync } = await import("node:sqlite");
          const ddb = new DatabaseSync(discDb, { readOnly: true });
          const rows = ddb.prepare("select payload from discoveries where state = ? order by updated_at desc limit 5").all("open_discovery");
          const total = ddb.prepare("select count(*) n from discoveries where state = ?").get("open_discovery").n;
          openDiscoveries = rows.map(r => JSON.parse(r.payload));
          console.log("open_discoveries_total:", total);
          ddb.close();
        } catch { /* discoveries optional */ }
      }
      console.log("active_tasks:", q.map(t => `${t.taskId || t.id}(${t.priority || "P2"},${t.state})`).join(", ") || "none");
      console.log("open_cases:", c.map(x => `${x.id}(${(x.options||[]).length} opts)`).join(", ") || "none");
      if (openDiscoveries.length > 0) {
        console.log("open_discoveries:", openDiscoveries.map(d => `${d.id}(${d.priority || "P2"})`).join(", "));
      }
      // SOLVE-005: measure-phase summary (decision outcomes + failed-evidence reopens).
      const ledger = path.join(root, "queue/measurements/decision-outcomes.jsonl");
      if (fs.existsSync(ledger)) {
        const rows = fs.readFileSync(ledger, "utf8").split("\n").filter(Boolean).map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean);
        const reopens = rows.filter(r => r.decision === "reopen").length;
        const withEvidence = rows.filter(r => typeof r.evidenceScore === "number");
        const avg = withEvidence.length ? Math.round(withEvidence.reduce((s, r) => s + r.evidenceScore, 0) / withEvidence.length) : null;
        console.log("measure: decisions=" + rows.length, "reopens=" + reopens, avg !== null ? "avg_evidence=" + avg : "");
      }
      // The canonical lesson register may be active before the wider state layout
      // switches over; prefer it when present and retain the configured fallback.
      const canonicalLessonsPath = path.join(root, "active", "lessons", "lesson-register.json");
      const configuredLessonsPath = path.join(paths.lessonsDir, "lesson-register.json");
      const lp = fs.existsSync(canonicalLessonsPath) ? canonicalLessonsPath : configuredLessonsPath;
      if (fs.existsSync(lp)) {
        const l = JSON.parse(fs.readFileSync(lp, "utf8")).lessons || {};
        const keys = Array.isArray(l) ? l.map(x => x.id) : Object.keys(l);
        console.log("lessons_total:", keys.length, "latest:", keys.slice(-3).join(", "));
      }
      // Compact read-only summary of unresolved special errors. Corrupt JSONL
      // records are ignored so diagnostics never prevent the wakeup brief.
      const specialErrorsPath = path.join(root, "active", "errors", "special-errors.jsonl");
      const specialErrorGroups = new Map();
      if (fs.existsSync(specialErrorsPath)) {
        for (const line of fs.readFileSync(specialErrorsPath, "utf8").split(/\r?\n/)) {
          if (!line.trim()) continue;
          let entry;
          try { entry = JSON.parse(line); } catch { continue; }
          if (!entry || typeof entry !== "object" || entry.resolved) continue;
          const code = entry.code ?? null;
          const cli = entry.cli ?? null;
          const model = entry.model ?? null;
          const key = JSON.stringify([code, cli, model]);
          let group = specialErrorGroups.get(key);
          if (!group) {
            group = { code, cli, model, count: 0, last_seen: null };
            specialErrorGroups.set(key, group);
          }
          group.count++;
          const lastSeen = entry.last_seen ?? entry.lastSeen ?? null;
          if (lastSeen != null && (group.last_seen == null || String(lastSeen) > String(group.last_seen))) {
            group.last_seen = lastSeen;
          }
        }
      }
      const groupedSpecialErrors = [...specialErrorGroups.values()];
      console.log("specialErrors:", JSON.stringify({
        total: groupedSpecialErrors.reduce((sum, group) => sum + group.count, 0),
        grouped: groupedSpecialErrors
      }));
      // Metadata-only freshness check across sibling CLI locations (read-only, no secrets, mergeNativeArtifacts=false)
      const home = process.env.HOME;
      const dirs = {
        // Dual-watch: ~/.hermes/findings has no producer today (silent-skip);
        // the real workspace findings live in Code/.hermes/findings (D2).
        hermes: path.join(home, ".hermes/findings"),
        "hermes[Code]": path.join(home, "Code/.hermes/findings"),
        opencode: path.join(home, ".config/opencode"),
        colab: path.join(home, ".config/colab-cli"),
        local_llama: path.join(home, ".local/state/local-llama-cli/sessions"),
        remote_gpu: path.join(home, ".local/state/remote-gpu-cli/output"),
        ai_catalog: path.join(home, "Code/entry/AI/opencode-consol"),
        reports: path.join(root, "reports")
      };
      const metaPath = path.join(paths.notificationsDir, "wakeup-meta.json");
      const fallbackMetaPath = process.env.SWARM_WAKEUP_META_PATH || path.join(home, "Code/.cache/swarm/wakeup-meta.json");
      let readMetaPath = null;
      for (const cand of [metaPath, fallbackMetaPath]) {
        if (!cand || !fs.existsSync(cand)) continue;
        if (!readMetaPath || fs.statSync(cand).mtimeMs > fs.statSync(readMetaPath).mtimeMs) {
          readMetaPath = cand;
        }
      }
      const prev = readMetaPath ? JSON.parse(fs.readFileSync(readMetaPath, "utf8")) : {};
      const curr = {}, changed = [];
      for (const [k, d] of Object.entries(dirs)) {
        if (!fs.existsSync(d)) continue;
        const mtimeMs = Math.round(fs.statSync(d).mtimeMs);
        curr[k] = mtimeMs;
        if (prev[k] !== mtimeMs) changed.push(`${k}(${new Date(mtimeMs).toISOString().slice(11,19)}Z)`);
      }
      const metaPayload = JSON.stringify(curr, null, 2) + "\n";
      try {
        if (paths.layout === "canonical") {
          const verified = resolveVerifiedCanonicalContext({ stateRoot: root });
          updateBaselineAtomic({
            stateRoot: root,
            witnessRoot: verified.witnessRoot,
            verifiedManifest: verified.verifiedManifest,
            canonicalRel: "active/notifications/wakeup-meta.json",
            legacyRel: "notifications/wakeup-meta.json",
            content: metaPayload
          });
        } else {
          fs.mkdirSync(path.dirname(metaPath), { recursive: true, mode: 0o700 });
          fs.writeFileSync(metaPath, metaPayload, { mode: 0o600 });
        }
      } catch (e) {
        if (!e || (e.code !== "EACCES" && e.code !== "EROFS" && e.code !== "EPERM")) throw e;
        try {
          fs.mkdirSync(path.dirname(fallbackMetaPath), { recursive: true, mode: 0o700 });
          fs.writeFileSync(fallbackMetaPath, metaPayload, { mode: 0o600 });
        } catch (e2) {
          if (!e2 || (e2.code !== "EACCES" && e2.code !== "EROFS" && e2.code !== "EPERM")) throw e2;
        }
      }
      console.log("cli_meta_changed:", changed.length ? changed.join(", ") : "none");
      // Latest Session Handoff Card (zero-LLM cross-session continuity)
      const hDir = paths.handoffsDir;
      if (fs.existsSync(hDir)) {
        let latestH = null;
        for (const f of fs.readdirSync(hDir).filter(x => x.endsWith(".md"))) {
          const st = fs.statSync(path.join(hDir, f));
          if (!latestH || st.mtimeMs > latestH.mtimeMs) latestH = { f, mtimeMs: st.mtimeMs };
        }
        if (latestH) {
          const hText = fs.readFileSync(path.join(hDir, latestH.f), "utf8");
          const shaMatch = hText.match(/^- head_sha:\s*(\S+)/m);
          const hSha = shaMatch ? shaMatch[1] : null;
          let headSha = null;
          try { headSha = execFileSync("git", ["-C", process.env.MPW_DIR, "rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim(); } catch {}
          const staleDays = Number(process.env.SWARM_HANDOFF_STALE_DAYS || 3);
          const ageDays = Math.floor((Date.now() - latestH.mtimeMs) / 86400000);
          const staleReasons = [];
          if (hSha && headSha && hSha !== headSha) staleReasons.push(`${hSha}!=${headSha}`);
          if (ageDays > staleDays) staleReasons.push(`age=${ageDays}d>${staleDays}d`);
          const staleNote = staleReasons.length ? ` [handoff_stale: ${staleReasons.join(", ")}]` : "";
          console.log(`latest_handoff: ${latestH.f} (${new Date(latestH.mtimeMs).toISOString().slice(0,19)}Z)${staleNote} -> run "swarm handoff --read"`);
        }
      }
      // Read-only dirty-tree anomaly check across core workspace repos
      const wsRoot = process.env.SWARM_WORKSPACE_ROOT || path.dirname(process.env.MPW_DIR);
      const dirtyRepos = [];
      for (const repo of ["multi-project-workspace", "curl-ai-bridge", "stridectl"]) {
        const repoDir = path.join(wsRoot, repo);
        if (!fs.existsSync(path.join(repoDir, ".git"))) continue;
        try {
          const out = execFileSync("git", ["-C", repoDir, "status", "--porcelain"], { encoding: "utf8" });
          const n = out.split(/\r?\n/).filter(Boolean).length;
          if (n > 0) dirtyRepos.push(`${repo}(${n})`);
        } catch {}
      }
      console.log("dirty_trees:", dirtyRepos.length ? dirtyRepos.join(", ") : "clean");
      // Active AGY session bloat check (protects weekly quota: warn at >=60KB or >=20 lines)
      const brainDir = path.join(home, ".gemini/antigravity-cli/brain");
      if (fs.existsSync(brainDir)) {
        let newest = null;
        for (const id of fs.readdirSync(brainDir)) {
          const tp = path.join(brainDir, id, ".system_generated/logs/transcript.jsonl");
          if (!fs.existsSync(tp)) continue;
          const st = fs.statSync(tp);
          if (!newest || st.mtimeMs > newest.mtimeMs) newest = { id, tp, bytes: st.size, mtimeMs: st.mtimeMs };
        }
        if (newest) {
          const lines = fs.readFileSync(newest.tp, "utf8").split(/\r?\n/).filter(Boolean).length;
          const kb = Math.round(newest.bytes / 1024);
          if (newest.bytes >= 60000 || lines >= 20) {
            console.log(`agy_session_warn: ${newest.id.slice(0, 8)} (${kb}KB, ${lines} lines) -> run /compact or /new to protect weekly quota`);
          } else {
            console.log(`agy_session_ok: ${newest.id.slice(0, 8)} (${kb}KB, ${lines} lines)`);
          }
        }
      }
    '
    ;;
  core)
    AGENTS_DIR="${AGENTS_DIR:-$SWARM_WORKSPACE_ROOT/agents}"
    export UV_CACHE_DIR="${UV_CACHE_DIR:-$SWARM_WORKSPACE_ROOT/.cache/uv}"
    exec uv run --no-project python "$AGENTS_DIR/src/core.py" "$@"
    ;;
  scale-gate)
    AGENTS_DIR="${AGENTS_DIR:-$SWARM_WORKSPACE_ROOT/agents}"
    export UV_CACHE_DIR="${UV_CACHE_DIR:-$SWARM_WORKSPACE_ROOT/.cache/uv}"
    exec uv run --no-project python "$AGENTS_DIR/src/core.py" scale-gate "$@"
    ;;
  help|-h|--help)
    usage
    ;;
  *)
    echo "swarm: unknown command '$cmd' (run 'swarm --help')" >&2
    exit 1
    ;;
esac
