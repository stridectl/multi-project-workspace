"""Deterministic mock/simulation harness for the T1 unified-workspace prototype.

This is a prototype, not the production control plane. It uses synthetic git
repositories/worktrees and a fake provider; it never calls a real provider,
spends quota, or touches production state.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

from . import l2b_gates, l2b_live_gates

MANIFEST_SCHEMA = "unified-workspace-manifest/v1"
WORKFLOW_SCHEMA = "unified-workflow/v1"
REPORT_SCHEMA = "unified-workspace-run-report/v1"
REPORT_SCHEMA_REAL = "unified-workspace-run-report/v2-real"
REPORT_SCHEMA_V2 = "unified-workspace-run-report/v2"
STEP_TYPES = {"discover", "plan", "implement", "review", "integrate", "measure", "handoff"}
BLOCKED_CODES = {"kill_switch_active", "lease_conflict", "plan_blocked", "dependency_not_ready"}


class ContractError(Exception):
    """Invalid manifest/workflow/schema/contract input."""


class LeaseConflict(Exception):
    """A run-scope lease is held by another run."""


class WorkflowFailure(Exception):
    def __init__(self, code: str, message: str, partial: dict[str, Any] | None = None) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.partial = partial or {}


def _load_json(path: Path | str) -> Any:
    p = Path(path)
    try:
        return json.loads(p.read_text())
    except FileNotFoundError as exc:
        raise ContractError(f"missing input: {p}") from exc
    except json.JSONDecodeError as exc:
        raise ContractError(f"invalid JSON in {p}: {exc}") from exc


def _sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _sha256_file(path: Path | str) -> str:
    p = Path(path)
    return hashlib.sha256(p.read_bytes()).hexdigest()


def _canonical(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def _is_relative_hint(hint: str) -> bool:
    return not Path(hint).is_absolute() and ".." not in Path(hint).parts


def _require_mapping(value: Any, label: str) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise ContractError(f"{label} must be an object")
    return value


def validate_manifest(manifest: Any) -> None:
    manifest = _require_mapping(manifest, "manifest")
    if manifest.get("schema") != MANIFEST_SCHEMA:
        raise ContractError(f"manifest.schema must be {MANIFEST_SCHEMA}")

    workspace = _require_mapping(manifest.get("workspace"), "manifest.workspace")
    if not isinstance(workspace.get("id"), str) or not workspace["id"]:
        raise ContractError("manifest.workspace.id is required")
    portability = _require_mapping(workspace.get("portability"), "manifest.workspace.portability")
    for key in ("baseline", "macos", "windows"):
        if key not in portability:
            raise ContractError(f"manifest.workspace.portability.{key} is required")

    repositories = manifest.get("repositories")
    if not isinstance(repositories, list) or not repositories:
        raise ContractError("manifest.repositories must be a non-empty array")
    ids: set[str] = set()
    for index, repo in enumerate(repositories):
        repo = _require_mapping(repo, f"manifest.repositories[{index}]")
        for key in ("id", "layer", "role", "path_hint", "owner"):
            if not isinstance(repo.get(key), str) or not repo[key]:
                raise ContractError(f"manifest.repositories[{index}].{key} is required")
        if repo["id"] in ids:
            raise ContractError(f"duplicate repository id: {repo['id']}")
        if not _is_relative_hint(repo["path_hint"]):
            raise ContractError(f"repository path_hint must be relative: {repo['id']}")
        ids.add(repo["id"])

    providers = _require_mapping(manifest.get("providers"), "manifest.providers")
    mock = _require_mapping(providers.get("mock"), "manifest.providers.mock")
    if mock.get("real") is not False:
        raise ContractError("the mock provider must be non-real")

    simulation = _require_mapping(manifest.get("simulation"), "manifest.simulation")
    sim_repos = _require_mapping(simulation.get("repos"), "manifest.simulation.repos")
    if not sim_repos:
        raise ContractError("manifest.simulation.repos must be non-empty")
    for rid, repo in sim_repos.items():
        repo = _require_mapping(repo, f"manifest.simulation.repos.{rid}")
        if not isinstance(repo.get("initial_files"), dict):
            raise ContractError(f"manifest.simulation.repos.{rid}.initial_files must be an object")

    evaluation = _require_mapping(manifest.get("evaluation"), "manifest.evaluation")
    levels = evaluation.get("levels")
    if not isinstance(levels, list) or "L0-contract-mock" not in levels:
        raise ContractError("manifest.evaluation.levels must include L0-contract-mock")
    if evaluation.get("live_provider") is not False:
        raise ContractError("manifest.evaluation.live_provider must be false")


def validate_workflow(workflow: Any) -> None:
    workflow = _require_mapping(workflow, "workflow")
    if workflow.get("schema") != WORKFLOW_SCHEMA:
        raise ContractError(f"workflow.schema must be {WORKFLOW_SCHEMA}")
    if not isinstance(workflow.get("id"), str) or not workflow["id"]:
        raise ContractError("workflow.id is required")
    if not isinstance(workflow.get("version"), int) or workflow["version"] < 1:
        raise ContractError("workflow.version must be a positive integer")
    steps = workflow.get("steps")
    if not isinstance(steps, list) or not steps:
        raise ContractError("workflow.steps must be a non-empty array")

    by_id: dict[str, dict[str, Any]] = {}
    for index, step in enumerate(steps):
        step = _require_mapping(step, f"workflow.steps[{index}]")
        for key in ("id", "type", "repo"):
            if not isinstance(step.get(key), str) or not step[key]:
                raise ContractError(f"workflow.steps[{index}].{key} is required")
        if step["type"] not in STEP_TYPES:
            raise ContractError(f"unknown workflow step type: {step['type']}")
        if step["id"] in by_id:
            raise ContractError(f"duplicate workflow step id: {step['id']}")
        if step["type"] == "implement":
            if not isinstance(step.get("idempotency_key"), str) or not step["idempotency_key"]:
                raise ContractError("implement step requires idempotency_key")
            change = _require_mapping(step.get("change"), "implement.change")
            if not isinstance(change.get("path"), str) or not change["path"]:
                raise ContractError("implement.change.path is required")
            if not isinstance(change.get("content"), str):
                raise ContractError("implement.change.content is required")
        if step["type"] == "measure":
            if not isinstance(step.get("test_command"), str) or not step["test_command"]:
                raise ContractError("measure step requires test_command")
        deps = step.get("depends_on", [])
        if not isinstance(deps, list) or not all(isinstance(dep, str) for dep in deps):
            raise ContractError(f"workflow.steps[{index}].depends_on must be an array of strings")
        by_id[step["id"]] = step

    for step in steps:
        for dep in step.get("depends_on", []):
            if dep not in by_id:
                raise ContractError(f"unknown dependency {dep!r} for step {step['id']!r}")

    state: dict[str, int] = {}

    def visit(node: str) -> None:
        if state.get(node) == 1:
            raise ContractError(f"workflow dependency cycle at {node!r}")
        if state.get(node) == 2:
            return
        state[node] = 1
        for dep in by_id[node].get("depends_on", []):
            visit(dep)
        state[node] = 2

    for step_id in by_id:
        visit(step_id)


class FakeRepo:
    def __init__(self, root: Path, name: str, files: dict[str, str]) -> None:
        self.name = name
        self.root = root / name
        self.root.mkdir(parents=True, exist_ok=True)
        self._git("init", "-q")
        self._git("config", "user.email", "prototype@example.invalid")
        self._git("config", "user.name", "Prototype")
        for rel, content in files.items():
            p = self.root / rel
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(content)
        self._git("add", ".")
        self._git("commit", "-q", "-m", "initial")
        self.branch = self._git("symbolic-ref", "--short", "HEAD").stdout.strip()

    @classmethod
    def open(cls, root: Path, name: str) -> "FakeRepo":
        repo = object.__new__(cls)
        repo.name = name
        repo.root = root / name
        branch = repo._git("symbolic-ref", "--short", "HEAD", check=False).stdout.strip()
        repo.branch = branch or repo._git("rev-parse", "--short", "HEAD").stdout.strip()
        return repo

    def _git(self, *args: str, check: bool = True, cwd: Path | None = None) -> subprocess.CompletedProcess[str]:
        p = subprocess.run(
            ["git", "-C", str(cwd or self.root), *args],
            capture_output=True,
            text=True,
        )
        if check and p.returncode != 0:
            raise RuntimeError(p.stderr.strip() or p.stdout.strip())
        return p

    def head(self) -> str:
        return self._git("rev-parse", "--short", "HEAD").stdout.strip()

    def commit_count(self) -> int:
        return int(self._git("rev-list", "--count", "HEAD").stdout.strip())

    def worktree(self, branch: str) -> "FakeWorktree":
        wt = self.root.parent / f"{self.root.name}-{branch}"
        self._git("worktree", "add", "-q", "-b", branch, str(wt))
        return FakeWorktree(self, wt, branch)

    def merge(self, branch: str, message: str = "integrate prototype") -> None:
        p = self._git("merge", "--no-ff", "-m", message, branch, check=False)
        if p.returncode != 0:
            raise WorkflowFailure("merge_conflict", p.stderr.strip())

    def diff(self, branch: str) -> str:
        return self._git("diff", "--stat", self.branch, branch).stdout

    def run(self, command: str, cwd: Path | None = None) -> subprocess.CompletedProcess[str]:
        return subprocess.run(command, shell=True, cwd=str(cwd or self.root), capture_output=True, text=True)


class FakeWorktree:
    def __init__(self, repo: FakeRepo, path: Path, branch: str) -> None:
        self.repo = repo
        self.path = path
        self.branch = branch

    def write(self, rel: str, content: str) -> None:
        p = self.path / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(content)

    def commit(self, message: str) -> None:
        self.repo._git("add", ".", cwd=self.path)
        self.repo._git("commit", "-q", "-m", message, cwd=self.path)

    def head(self) -> str:
        return self.repo._git("rev-parse", "--short", "HEAD", cwd=self.path).stdout.strip()

    def status(self) -> str:
        return self.repo._git("status", "--porcelain", cwd=self.path).stdout


class LeaseStore:
    def __init__(self, run_dir: Path, manifest: dict[str, Any] | None = None) -> None:
        self.dir = run_dir / ".leases"
        self.dir.mkdir(parents=True, exist_ok=True)
        self.manifest = manifest or {}

    def acquire(self, repo_id: str, run_id: str, spec: dict[str, Any] | None = None, base_head: str | None = None) -> None:
        p = self.dir / f"{repo_id}.lease"
        if spec is None:
            if p.exists():
                holder = p.read_text().strip()
                if holder != run_id:
                    raise LeaseConflict(f"lease for {repo_id} held by {holder}")
                return
            p.write_text(run_id)
            return
        if p.exists():
            raw = p.read_text().strip()
            if raw.startswith("{"):
                try:
                    existing = json.loads(raw)
                    if existing.get("run_id") == run_id:
                        return
                except json.JSONDecodeError:
                    pass
            raise LeaseConflict(f"lease for {repo_id} is held by another run")
        policy = self.manifest.get("policy", {}) if isinstance(self.manifest, dict) else {}
        task = policy.get("task", {}) if isinstance(policy, dict) else {}
        workspace = self.manifest.get("workspace", {}) if isinstance(self.manifest, dict) else {}
        now = time.time()
        lease = {
            "lease_id": f"{run_id}:{repo_id}",
            "project_id": workspace.get("id", run_id),
            "task_id": task.get("id", run_id),
            "run_id": run_id,
            "worker_id": "prototype",
            "owner_id": run_id,
            "repositories": [repo_id],
            "allowlist": spec.get("allowlist", [repo_id]),
            "allowlist_sha256": spec.get("allowlist_sha256"),
            "binding_sha256": spec.get("binding_sha256"),
            "authorization_ref": spec.get("authorization_ref"),
            "fencing_generation": spec.get("fencing_generation", 1),
            "acquired_at": now,
            "heartbeat_at": now,
            "expires_at": now + float(spec.get("expires_s", 300)),
            "status": "active",
            "permitted_write_roots": spec.get("permitted_write_roots", []),
            "pin_base_HEAD": bool(spec.get("pin_base_HEAD", False)),
            "base_head": base_head,
            "heartbeat_s": float(spec.get("heartbeat_s", 30)),
            "expires_s": float(spec.get("expires_s", 300)),
            "ai_guard": bool(spec.get("ai_guard", False)),
            "ask_first": bool(spec.get("ask_first", False)),
        }
        p.write_text(json.dumps(lease, indent=2) + "\n")

    def read(self, repo_id: str) -> dict[str, Any]:
        p = self.dir / f"{repo_id}.lease"
        raw = p.read_text().strip()
        if raw.startswith("{"):
            return json.loads(raw)
        return {"run_id": raw, "status": "active"}

    def release(self, repo_id: str, run_id: str) -> None:
        p = self.dir / f"{repo_id}.lease"
        if not p.exists():
            return
        raw = p.read_text().strip()
        if raw.startswith("{"):
            try:
                data = json.loads(raw)
                if data.get("run_id") == run_id:
                    p.unlink()
            except json.JSONDecodeError:
                pass
        elif raw == run_id:
            p.unlink()


class IdempotencyStore:
    def __init__(self, run_dir: Path) -> None:
        self.dir = run_dir / ".idempotency"
        self.dir.mkdir(parents=True, exist_ok=True)

    def _path(self, key: str) -> Path:
        return self.dir / f"{hashlib.sha256(key.encode()).hexdigest()}.json"

    def get(self, key: str, request_hash: str) -> dict[str, Any] | None:
        p = self._path(key)
        if not p.exists():
            return None
        data = json.loads(p.read_text())
        if data.get("request_hash") != request_hash:
            raise WorkflowFailure("idempotency_conflict", f"idempotency key reused with a different request: {key}")
        return data.get("result")

    def put(self, key: str, request_hash: str, result: dict[str, Any]) -> None:
        p = self._path(key)
        tmp = p.with_suffix(".tmp")
        tmp.write_text(json.dumps({"key": key, "request_hash": request_hash, "result": result}, indent=2) + "\n")
        tmp.replace(p)


class FakeProvider:
    def __init__(self, fault: str = "none") -> None:
        self.fault = fault

    def plan(self, repo_id: str, step: dict[str, Any]) -> dict[str, Any]:
        if self.fault == "missing_dependency":
            return {"status": "blocked", "reason": "missing_dependency"}
        return {"status": "ok", "acceptance": ["docs/marker.txt contains unified-workspace"]}

    def review(self, repo_id: str, step: dict[str, Any]) -> dict[str, Any]:
        if self.fault == "review_reject":
            return {"status": "changes_requested", "notes": "synthetic review rejection"}
        return {"status": "approved"}


class Context:
    def __init__(
        self,
        manifest: dict[str, Any],
        workflow: dict[str, Any],
        manifest_path: Path,
        workflow_path: Path,
        run_dir: Path,
        run_id: str,
        fault: str,
    ) -> None:
        self.manifest = manifest
        self.workflow = workflow
        self.manifest_path = manifest_path
        self.workflow_path = workflow_path
        self.run_dir = run_dir
        self.run_id = run_id
        self.fault = fault
        self.l2b_prep = "L2b-prep-schema-gates" in manifest.get("evaluation", {}).get("levels", [])
        self.l2b_live = "L2b-live-dry-run" in manifest.get("evaluation", {}).get("levels", []) or "L2c-isolated-writes" in manifest.get("evaluation", {}).get("levels", [])
        self.l2c = "L2c-isolated-writes" in manifest.get("evaluation", {}).get("levels", [])
        self.report_schema = manifest.get("report_schema", REPORT_SCHEMA)
        self.dry_run = bool(workflow.get("dry_run") or manifest.get("policy", {}).get("dry_run", False))
        self.telemetry: dict[str, Any] = {"tokens": 0, "usd": 0.0, "calls": 0}
        self.audit_events: list[dict[str, Any]] = []
        self.audit_path: Path | None = None
        self.preflight: dict[str, Any] | None = None
        self.implemented_results: dict[str, dict[str, Any]] = {}
        self.approvals: list[dict[str, Any]] = []
        self.local_merge = False
        self.worktree_evidence: dict[str, Any] | None = None
        if self.l2b_prep:
            self.audit_path = run_dir / ".audit" / "events.jsonl"
            self.preflight = l2b_gates.preflight_l2b_prep(manifest, workflow)
        elif self.l2b_live:
            self.audit_path = run_dir / ".audit" / "events.jsonl"
            self.preflight = l2b_live_gates.preflight_l2b_live(manifest, workflow)
        self.repos: dict[str, FakeRepo] = {}
        self.leases = LeaseStore(run_dir, manifest)
        self.idempotency = IdempotencyStore(run_dir)
        if self.l2b_live:
            self.provider = l2b_live_gates.OpenRouterProvider(self.preflight, self, fault)
        else:
            self.provider = FakeProvider(fault)
        self.implemented_branches: dict[str, str] = {}
        self.started = time.time()

    def audit_event(self, event_type: str, **data: Any) -> None:
        if not self.audit_path:
            return
        event = {
            "ts": time.time(),
            "event": event_type,
            "run_id": self.run_id,
            "policy_version": self.preflight.get("policy_version") if self.preflight else None,
            **data,
        }
        self.audit_events.append(event)
        self.audit_path.parent.mkdir(parents=True, exist_ok=True)
        with self.audit_path.open("a", encoding="utf-8") as handle:
            handle.write(json.dumps(event, sort_keys=True) + "\n")


def _branch_exists(repo: FakeRepo, branch: str) -> bool:
    return repo._git("show-ref", "--verify", "--quiet", f"refs/heads/{branch}", check=False).returncode == 0


def _implement(ctx: Context, step: dict[str, Any]) -> dict[str, Any]:
    repo_id = step["repo"]
    repo = ctx.repos[repo_id]
    key = step["idempotency_key"]
    change = step["change"]
    request_hash = _sha256_text(_canonical({"repo": repo_id, "change": change}))

    existing = ctx.idempotency.get(key, request_hash)
    if existing is not None:
        branch = existing.get("branch")
        if branch:
            ctx.implemented_branches[repo_id] = branch
        return {**existing, "idempotent_replay": True}

    if (ctx.run_dir / ".kill-switch").exists():
        raise WorkflowFailure("kill_switch_active", "kill-switch active; refusing implement", {"step": step["id"]})

    lease_repos = step.get("lease_repos") or [repo_id]
    branch = step.get("branch") or f"prototype-implement-{hashlib.sha256(key.encode()).hexdigest()[:12]}"
    wt_path = repo.root.parent / f"{repo.name}-{branch}"

    # Retry after a partial worktree: clean the uncommitted branch before re-execution.
    if not ctx.idempotency.get(key, request_hash) and (wt_path.exists() or _branch_exists(repo, branch)):
        repo._git("worktree", "remove", "-f", str(wt_path), check=False)
        repo._git("branch", "-D", branch, check=False)

    if ctx.l2b_prep or ctx.l2b_live:
        return _implement_l2b_prep(ctx, step, repo_id, key, change, request_hash, branch, wt_path)

    acquired: list[str] = []
    try:
        for lease_repo in lease_repos:
            ctx.leases.acquire(lease_repo, ctx.run_id)
            acquired.append(lease_repo)

        if ctx.fault == "partial_failure":
            wt = repo.worktree(branch)
            wt.write(change["path"], change["content"])
            raise WorkflowFailure(
                "partial_failure",
                "worktree changed before commit",
                {
                    "step": step["id"],
                    "worktree": str(wt.path),
                    "branch": wt.branch,
                    "uncommitted": True,
                },
            )

        wt = repo.worktree(branch)
        wt.write(change["path"], change["content"])
        wt.commit("implement pilot marker")
        result = {
            "status": "ok",
            "repo": repo_id,
            "branch": wt.branch,
            "worktree": str(wt.path),
            "commit": wt.head(),
        }
        ctx.idempotency.put(key, request_hash, result)
        ctx.implemented_branches[repo_id] = branch
        return result
    finally:
        for lease_repo in acquired:
            ctx.leases.release(lease_repo, ctx.run_id)


def _implement_l2b_prep(
    ctx: Context,
    step: dict[str, Any],
    repo_id: str,
    key: str,
    change: dict[str, Any],
    request_hash: str,
    branch: str,
    wt_path: Path,
) -> dict[str, Any]:
    repo = ctx.repos[repo_id]
    change_path = change["path"]
    l2b_gates.check_console(ctx, step, "implement", change_path)
    lease_repos = step.get("lease_repos") or [repo_id]
    leases: dict[str, dict[str, Any]] = {}
    acquired: list[str] = []
    try:
        for lease_repo in lease_repos:
            lease = l2b_gates.acquire_and_check_lease(ctx, lease_repo, step, change_path, ctx.repos[lease_repo])
            leases[lease_repo] = lease
            acquired.append(lease_repo)

        if ctx.dry_run:
            base_head = leases.get(repo_id, {}).get("base_head")
            result = {
                "status": "dry_run",
                "repo": repo_id,
                "branch": branch,
                "worktree": None,
                "commit": None,
                "base_head": base_head,
                "before_status": "clean",
                "after_status": "clean",
                "changed_paths": [change_path],
                "lease": leases.get(repo_id),
                "leases": leases,
                "dry_run": True,
                "writes_disabled": True,
                "policy_version": ctx.preflight["policy_version"],
            }
            ctx.implemented_branches[repo_id] = branch
            ctx.implemented_results[repo_id] = result
            if step.get("approval"):
                ctx.approvals.append({"step": step["id"], "grant_id": step["approval"].get("grant_id"), "policy_version": step["approval"].get("policy_version")})
            ctx.audit_event("dry_run_implement", repo=repo_id, branch=branch, leases=list(leases))
            return result

        before_status = repo._git("status", "--porcelain").stdout.strip()
        wt = repo.worktree(branch)
        wt.write(change["path"], change["content"])
        wt.commit("implement l2b-prep marker")
        after_status = repo._git("status", "--porcelain", cwd=wt.path).stdout.strip()
        changed = [line for line in repo._git("diff", "--name-only", f"{repo.branch}...{branch}", check=False).stdout.splitlines() if line]
        result = {
            "status": "ok",
            "repo": repo_id,
            "branch": branch,
            "worktree": str(wt.path),
            "commit": wt.head(),
            "base_head": leases.get(repo_id, {}).get("base_head"),
            "before_status": before_status,
            "after_status": after_status,
            "changed_paths": changed,
            "lease": leases.get(repo_id),
            "leases": leases,
            "policy_version": ctx.preflight["policy_version"],
        }
        ctx.idempotency.put(key, request_hash, result)
        ctx.implemented_branches[repo_id] = branch
        ctx.implemented_results[repo_id] = result
        if step.get("approval"):
            ctx.approvals.append({"step": step["id"], "grant_id": step["approval"].get("grant_id"), "policy_version": step["approval"].get("policy_version")})
        ctx.audit_event("implement_committed", repo=repo_id, branch=branch, commit=result["commit"], changed_paths=changed, lease_id=(leases.get(repo_id) or {}).get("lease_id"))
        return result
    finally:
        for lease_repo in acquired:
            ctx.leases.release(lease_repo, ctx.run_id)


def _execute_step(ctx: Context, step: dict[str, Any]) -> dict[str, Any]:
    started = time.time()
    step_type = step["type"]
    repo_id = step["repo"]
    repo = ctx.repos[repo_id]

    if step_type == "discover":
        files = sorted(
            p.relative_to(repo.root).as_posix()
            for p in repo.root.rglob("*")
            if p.is_file() and ".git" not in p.parts
        )
        return {"status": "ok", "files": files[:50]}
    if step_type == "plan":
        if ctx.l2b_prep:
            l2b_gates.assert_provider_budget(ctx, "plan")
        if ctx.l2b_live:
            l2b_live_gates.assert_live_budget(ctx, "plan")
        result = ctx.provider.plan(repo_id, step)
        if ctx.l2b_prep:
            l2b_gates.record_provider_call(ctx, "plan", result)
        if ctx.l2b_live:
            l2b_live_gates.record_live_provider_call(ctx, "plan", result)
        if result.get("status") != "ok":
            raise WorkflowFailure("plan_blocked", str(result.get("reason", "plan blocked")), {"step": step["id"]})
        return result
    if step_type == "implement":
        return _implement(ctx, step)
    if step_type == "review":
        if (ctx.l2b_prep or ctx.l2b_live) and ctx.dry_run:
            if ctx.l2b_prep:
                l2b_gates.assert_provider_budget(ctx, "review")
            if ctx.l2b_live:
                l2b_live_gates.assert_live_budget(ctx, "review")
            result = ctx.provider.review(repo_id, step)
            if ctx.l2b_prep:
                l2b_gates.record_provider_call(ctx, "review", result)
            if ctx.l2b_live:
                l2b_live_gates.record_live_provider_call(ctx, "review", result)
            return {"status": "dry_run", "repo": repo_id, "review": result, "dry_run": True, "writes_disabled": True}
        branch = ctx.implemented_branches.get(repo_id)
        if not branch:
            raise WorkflowFailure("missing_implementation", f"no implemented branch for {repo_id}", {"step": step["id"]})
        diff = repo.diff(branch)
        if ctx.l2b_prep:
            l2b_gates.assert_provider_budget(ctx, "review")
        if ctx.l2b_live:
            l2b_live_gates.assert_live_budget(ctx, "review")
        result = ctx.provider.review(repo_id, step)
        if ctx.l2b_prep:
            l2b_gates.record_provider_call(ctx, "review", result)
        if ctx.l2b_live:
            l2b_live_gates.record_live_provider_call(ctx, "review", result)
        if result.get("status") != "approved":
            raise WorkflowFailure(
                "review_rejected",
                str(result.get("notes", "review rejected")),
                {"step": step["id"], "branch": branch, "diff": diff[:2000]},
            )
        return {**result, "diff_bytes": len(diff), "branch": branch}
    if step_type == "integrate":
        branch = ctx.implemented_branches.get(repo_id)
        if not branch:
            raise WorkflowFailure("missing_implementation", f"no implemented branch for {repo_id}", {"step": step["id"]})
        if ctx.l2b_prep or ctx.l2b_live:
            implement_result = ctx.implemented_results.get(repo_id)
            if not implement_result:
                raise WorkflowFailure("missing_implementation", f"no implement result for {repo_id}", {"step": step["id"]})
            l2b_gates.check_console(ctx, step, "integrate", None)
            evidence = l2b_gates.check_worktree_integration(ctx, repo_id, step, branch, repo, implement_result)
            if ctx.dry_run:
                ctx.audit_event("dry_run_integrate", repo=repo_id, branch=branch, changed_paths=evidence.get("changed_paths"))
                return {"status": "dry_run", "repo": repo_id, "merged_branch": None, "dry_run": True, "writes_disabled": True, "worktree": evidence}
            repo.merge(branch)
            ctx.local_merge = True
            ctx.worktree_evidence = evidence
            return {
                "status": "ok",
                "repo": repo_id,
                "merged_branch": branch,
                "head": repo.head(),
                "worktree": evidence,
                "commit": True,
                "push": False,
                "remote_merge": False,
                "local_merge": True,
            }
        repo.merge(branch)
        return {"status": "ok", "merged_branch": branch, "head": repo.head()}
    if step_type == "measure":
        if (ctx.l2b_prep or ctx.l2b_live) and ctx.dry_run:
            ctx.audit_event("dry_run_measure_skipped", step=step["id"])
            return {"status": "dry_run", "dry_run": True, "writes_disabled": True, "skipped": True}
        if ctx.fault == "test_fail":
            raise WorkflowFailure("test_failed", "synthetic test failure", {"step": step["id"]})
        p = repo.run(step["test_command"])
        if p.returncode != 0:
            raise WorkflowFailure(
                "test_failed",
                p.stderr.strip() or p.stdout.strip() or "test command failed",
                {"step": step["id"], "stdout": p.stdout[-2000:], "stderr": p.stderr[-2000:]},
            )
        return {"status": "ok", "returncode": 0}
    if step_type == "handoff":
        return {"status": "ok", "artifact": "run-report.json"}

    raise ContractError(f"unhandled step type: {step_type}")


def _write_report(report: dict[str, Any], run_dir: Path) -> None:
    p = run_dir / "run-report.json"
    tmp = p.with_suffix(".tmp")
    tmp.write_text(json.dumps(report, indent=2) + "\n")
    tmp.replace(p)


def run_workflow(
    manifest_path: Path | str,
    workflow_path: Path | str,
    run_dir: Path | str,
    fault: str = "none",
    run_id: str | None = None,
) -> dict[str, Any]:
    manifest_path = Path(manifest_path)
    workflow_path = Path(workflow_path)
    manifest = _load_json(manifest_path)
    workflow = _load_json(workflow_path)
    is_live = "L2b-live-dry-run" in manifest.get("evaluation", {}).get("levels", []) or "L2c-isolated-writes" in manifest.get("evaluation", {}).get("levels", [])
    if not is_live:
        validate_manifest(manifest)
        validate_workflow(workflow)

    run_dir = Path(run_dir)
    run_dir.mkdir(parents=True, exist_ok=True)
    run_id = run_id or time.strftime("run-%Y%m%dT%H%M%SZ", time.gmtime())
    ctx = Context(manifest, workflow, manifest_path, workflow_path, run_dir, run_id, fault)

    for rid, spec in manifest["simulation"]["repos"].items():
        repo_path = run_dir / "repos" / rid
        if (repo_path / ".git").exists():
            ctx.repos[rid] = FakeRepo.open(run_dir / "repos", rid)
        else:
            ctx.repos[rid] = FakeRepo(run_dir / "repos", rid, spec["initial_files"])

    if fault == "lease_conflict":
        conflict_repo = manifest.get("simulation", {}).get("lease_conflict_repo") or "alpha"
        (ctx.leases.dir / f"{conflict_repo}.lease").write_text("other-run")
    if fault == "kill_switch":
        (run_dir / ".kill-switch").write_text("active")

    report: dict[str, Any] = {
        "schema": REPORT_SCHEMA,
        "run_id": run_id,
        "manifest_sha256": _sha256_file(manifest_path),
        "workflow_sha256": _sha256_file(workflow_path),
        "fault": fault,
        "synthetic": True,
        "real_provider": False,
        "level": "L2a-mock-multi-repo" if "L2a-mock-multi-repo" in manifest.get("evaluation", {}).get("levels", []) else "L0/L1",
        "scope": {
            "target_pair": manifest.get("simulation", {}).get("target_pair", []),
            "live_provider": False,
            "production_writes": False,
            "lease_scope": "run-scope simulation",
        },
        "execution": "not_started",
        "verification": "pending",
        "disposition": "open",
        "steps": [],
        "partial": None,
        "limitations": [
            "Mock/simulation only; no real provider, quota, spend, or overnight execution.",
            "Deterministic L0/L1/L2a mock scope; L2 live/multi-repo production and L3 live/overnight are not evaluated.",
            "The portability smoke test covers copied-tree/cwd/HOME for the prototype, not full cross-OS production portability.",
            "The run lease is a run-scope execution guard, not a production role-lock or authorization grant.",
        ],
        "next_steps": [
            "L2: two or more repositories/worktrees with cross-repo contracts and an explicit budget.",
            "L3: live/overnight only with explicit authorization, quota/spend guards, and rollback/demotion.",
            "Formal role-lock for direct burn/relay paths remains a separate design.",
        ],
    }
    if is_live:
        report["schema"] = REPORT_SCHEMA_REAL
        report["synthetic"] = False
        report["real_provider"] = True
        report["level"] = "L2b-live-dry-run"
        report["scope"]["live_provider"] = True
        report["limitations"] = [
            "L2b live dry-run uses the real OpenRouter adapter and read-only keystore lookup.",
            "No target-repo writes, commits, pushes, merges, or L3; dry_run/writes_disabled are true.",
            "Actual usage/cost/latency/HTTP telemetry is recorded when provider calls succeed; a blocked preflight has zero tokens/spend and no call.",
            "The run lease is a run-scope execution guard, not a production role-lock or authorization grant.",
        ]
        report["next_steps"] = [
            "L3 live/overnight only with separate explicit authorization, quota/spend guards, rollback/demotion, and worktree writes.",
            "Formal role-lock for direct burn/relay paths remains a separate design.",
        ]

    failure: tuple[str, str, str, dict[str, Any] | None] | None = None
    try:
        for step in workflow["steps"]:
            statuses = {entry["id"]: entry["status"] for entry in report["steps"]}
            missing = [dep for dep in step.get("depends_on", []) if statuses.get(dep) != "ok"]
            if missing:
                failure = ("blocked", "dependency_not_ready", f"dependencies not ok: {missing}", None)
                report["steps"].append(
                    {
                        "id": step["id"],
                        "type": step["type"],
                        "status": "blocked",
                        "error": {"code": "dependency_not_ready", "message": f"dependencies not ok: {missing}"},
                    }
                )
                break

            started = time.time()
            try:
                result = _execute_step(ctx, step)
                report["steps"].append(
                    {
                        "id": step["id"],
                        "type": step["type"],
                        "status": "ok",
                        "duration_s": round(time.time() - started, 6),
                        "result": result,
                    }
                )
            except LeaseConflict as exc:
                failure = ("blocked", "lease_conflict", str(exc), None)
                report["steps"].append(
                    {
                        "id": step["id"],
                        "type": step["type"],
                        "status": "blocked",
                        "duration_s": round(time.time() - started, 6),
                        "error": {"code": "lease_conflict", "message": str(exc)},
                    }
                )
                break
            except l2b_gates.GateError as exc:
                failure = ("blocked", exc.code, exc.message, exc.partial)
                report["steps"].append(
                    {
                        "id": step["id"],
                        "type": step["type"],
                        "status": "blocked",
                        "duration_s": round(time.time() - started, 6),
                        "error": {"code": exc.code, "message": exc.message},
                    }
                )
                break
            except WorkflowFailure as exc:
                code = "blocked" if exc.code in BLOCKED_CODES else "failed"
                failure = (code, exc.code, exc.message, exc.partial)
                report["steps"].append(
                    {
                        "id": step["id"],
                        "type": step["type"],
                        "status": code,
                        "duration_s": round(time.time() - started, 6),
                        "error": {"code": exc.code, "message": exc.message},
                    }
                )
                break
            except Exception as exc:  # noqa: BLE001 - prototype evidence should capture unexpected failures
                failure = ("failed", "unexpected", repr(exc), None)
                report["steps"].append(
                    {
                        "id": step["id"],
                        "type": step["type"],
                        "status": "failed",
                        "duration_s": round(time.time() - started, 6),
                        "error": {"code": "unexpected", "message": repr(exc)},
                    }
                )
                break

        if failure is None:
            report["execution"] = "succeeded"
            report["verification"] = "passed"
            report["disposition"] = "completed"
        else:
            execution, code, message, partial = failure
            report["execution"] = execution
            report["verification"] = "pending" if execution == "blocked" else "failed"
            report["disposition"] = "open"
            report["error"] = {"code": code, "message": message}
            if partial:
                report["partial"] = partial
        if ctx.l2b_live:
            report = l2b_live_gates.build_live_report(ctx, report)
        elif ctx.l2b_prep and ctx.report_schema == REPORT_SCHEMA_V2:
            report = l2b_gates.build_l2b_report(ctx, report)
    finally:
        for lease in ctx.leases.dir.glob("*.lease"):
            if lease.read_text().strip() == run_id:
                lease.unlink()
        _write_report(report, run_dir)

    return report


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run the T1 unified-workspace mock prototype.")
    parser.add_argument("--manifest", required=True)
    parser.add_argument("--workflow", required=True)
    parser.add_argument("--run-dir", required=True)
    parser.add_argument("--fault", default="none")
    parser.add_argument("--run-id", default=None)
    args = parser.parse_args(argv)

    try:
        report = run_workflow(
            args.manifest,
            args.workflow,
            args.run_dir,
            fault=args.fault,
            run_id=args.run_id,
        )
    except ContractError as exc:
        print(json.dumps({"contract_error": str(exc)}, indent=2))
        return 2
    except l2b_gates.GateError as exc:
        print(json.dumps({"contract_error": str(exc), "code": exc.code}, indent=2))
        return 2

    print(json.dumps(report, indent=2))
    return 0 if report["execution"] == "succeeded" else 1


if __name__ == "__main__":
    sys.exit(main())
