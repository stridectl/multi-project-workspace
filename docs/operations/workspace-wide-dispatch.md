# Workspace-wide dispatch policy

## Dispatch root

The unattended queue dispatcher discovers Git repositories beneath `~/Code` rather than assuming one tick-wide repository. Every discovered item carries its originating repository and project identity. A queued work item must carry `repository` directly or through `provenance.repository`; unpinned work is held with `repository_pin_required`. The dispatcher never falls back to `stridectl` or `multi-project-workspace` in workspace mode.

Discovery scans direct child Git repositories, skips hidden directories and non-repositories, and retains the existing discovery/case/task promotion boundaries. Discovery is not blanket execution authority. Active MPW board tasks (`todo` / `in_progress`) are imported idempotently as `board-<id>` queue items only when their project maps to a direct-child Git repository and they have no existing worker, worktree, or blocker. The SQLite board is opened read-only; only the queue is written. Unknown project mappings, assigned tasks, and blocked tasks are skipped. A completed plan is sufficient to start reversible worktree implementation; operator ACCEPT is not required before build.

The daily quota-burn fallback also discovers all direct-child Git repositories. It uses the same project/repository/work-item policy, and it is suppressed whenever a policy-eligible priority queue item is pending or running. `--execute` records the seven-day lane cooldown to prevent repeated five-minute dispatches.

Unattended overnight dispatch disables OpenCode observation refresh by default. The headless OpenCode CLI may still be selected as a worker when its readiness checks pass; it runs with `--standalone`, not by attaching to the user's desktop/background instance. If the CLI creates a short-lived local service, verify that its listeners exit after the run. Observation refresh is an explicit `--obs-refresh` opt-in.

## Policy file

Live policy path:

`~/.local/state/curl-ai-bridge/workspace-dispatch-policy.json`

The file is bound to its `workspaceRoot`. Missing, malformed, or mismatched policy fails closed before workspace dispatch.

```json
{
  "schemaVersion": "workspace-dispatch-policy/v1",
  "workspaceRoot": "/home/sunilkr/Code",
  "defaultMode": "active",
  "rules": [
    {
      "id": "hold-example-repository",
      "match": { "repository": "example-repository" },
      "mode": "hold",
      "reason": "Operator requested a temporary hold."
    },
    {
      "id": "defer-large-project",
      "match": { "project": "example-project" },
      "priority": "P2",
      "notBefore": "2027-01-01T00:00:00Z"
    },
    {
      "id": "weekday-window",
      "match": { "repository": "example-project" },
      "schedule": {
        "timezone": "Asia/Kolkata",
        "daysOfWeek": [1, 2, 3, 4, 5],
        "startTime": "09:00",
        "endTime": "18:00"
      }
    }
  ]
}
```

## Rule matching

A rule can match one or more of:

- `project` / `projectPrefix`
- `repository` / `repositoryPrefix` (repository basename or canonical path)
- `workItem` / `workItemPrefix` (exact task ID or prefix)

A rule with multiple match fields requires all of them to match. Any matching `mode: "hold"` is absolute; no priority or schedule rule can override it. Remove or explicitly revise the HOLD rule to release that scope.

Priority overrides use `P0` through `P3`. The most-specific matching rule wins: work item, repository, then project. Without an override, the work item's existing priority is preserved.

Schedules can use `notBefore`, `notAfter`, or a recurring `schedule` window. Recurring `daysOfWeek` uses ISO numbering (Monday=1 through Sunday=7); `startTime` and `endTime` are local `HH:MM` values in the specified IANA timezone. All matching time constraints must be satisfied.

The default mode is active, but this does not bypass repository pinning, queue eligibility, runtime readiness, operator identity, kill-switch checks, resource gates, writer leases, or the verified task-worktree boundary.

## Mutation boundary

The workspace root is a discovery and scheduling boundary, not a shared writable checkout. Every build gets a persistent task-specific Git branch and linked worktree under ~/Code/.worktrees/<repository>/. Its path and branch are recorded in the queue using revision CAS. Retries reuse that same worktree. The queue runner and wrapper verify that the build cwd is exactly the linked worktree and that its Git common directory belongs to the pinned repository. The primary checkout is never used as a build cwd. Workers may edit and test in their assigned worktree and may create local commits on that task branch. Merge, remote push, release, publication, deployment, production operations, and live-state/registry application remain outside worker authority and require a separate integration/side-effect gate. The worktree check enforces Git/cwd identity; it is not an OS-level filesystem sandbox, so task prompts also explicitly prohibit writes outside the worktree. A discovery record still requires the existing promotion/queue lifecycle before execution.

Broad StrideNet and board-477 dispatch HOLD rules have been removed: ordinary repository code work can proceed in task worktrees. This does not authorize StrideNet production operations or gate changes. For board-477, workers may implement and test migration code in a worktree only; applying the migration to live registries/state remains prohibited and separately governed. Board-474 can proceed from its completed plan without operator ACCEPT; its proposed live-state migration remains excluded from worker scope. After a build, the queue marks the task ready_to_publish; merge/push/release remain separate integration decisions.\n