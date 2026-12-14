# Repository Review Guidance

## Review priorities

Review for correctness, security, data integrity, lifecycle safety, and regressions before style. Treat changes to authentication, agent identity, task authority, quota admission, provider dispatch, remote execution, SQLite persistence, filesystem boundaries, and process cancellation as high risk.

## Security and trust boundaries

- Never expose, persist, or log API keys, bearer tokens, agent run tokens, passwords, or other credentials. Preserve the existing redaction and keyring-only credential-resolution boundaries.
- Agent identity must come from authenticated request context, not caller-controlled message fields. Keep worker-to-worker and worker-to-reviewer routing prohibited; workers report to the parent, and only the parent may write tasks.
- Preserve loopback-only service binding by default. Any new network listener, remote endpoint, or broadened filesystem/process access needs an explicit security rationale in the PR description—what surface is added, who can reach it, and why it is necessary—and tests. Tests for these changes must use loopback or mock transport and introduce no external side effects.
- Do not introduce implicit provider calls, paid usage, remote notebook submissions, unattended polling, or external side effects into tests or ordinary diagnostics. Keep remote work finite and explicitly invoked.
- Keep `.env`, credentials, SQLite database files, downloaded models, notebook outputs, and generated runtime artifacts out of version control.

## State, persistence, and lifecycle invariants

- Treat SQLite as durable shared workspace state. Review schema changes, migrations, transaction boundaries, rollback behavior, concurrency, and restart/recovery paths together.
- Read-only inspection and dry-run paths must remain genuinely read-only: no hidden schema initialization, writes, lock mutations, or repair side effects.
- Preserve idempotency, optimistic concurrency checks, compare-and-swap behavior, and append-only audit/event history where used. Never silently overwrite newer human or worker state.
- Queue, lease, verdict, cancellation, and retry transitions must be explicit and terminal states must reject or safely expire late work. Do not report successful termination unless process-tree termination was verified; otherwise represent it as unconfirmed.
- Preserve deterministic serialization, evidence provenance, freshness/version checks, and supersession semantics. Stale or mismatched evidence must not silently authorize work.

## Agent, quota, and resource controls

- Preserve the single-parent star topology: one parent, at most one reviewer, at most six workers; workers cannot address other workers or the reviewer, and task writes remain parent-only.
- Model dispatch must pass run-budget, provider quota, cooldown, billing, and concurrency admission before an assignment is queued or a provider is called. A billing category or fallback label is not permission to spend.
- Keep provider-pool rotation distinct from generic API fallback and from per-provider concurrency controls. Do not bypass `429`/`503` cooldowns, `402` billing circuit breakers, or explicit paid-lane opt-ins.
- Respect local CPU, memory, disk, GPU, and swap gates. Resource-gated local inference being idle is not itself a defect; do not add background daemons or automatic starts that bypass the gates.
- Preserve explicit dry-run previews and fail-closed behavior when required capability, permission, quota, or provenance information is absent.

## API, CLI, and compatibility

- Validate untrusted API and CLI input at boundaries. Keep bounded payloads, timeouts, retries, subprocess arguments, and output sizes; avoid shell interpolation of user-controlled values.
- Preserve documented HTTP status/error contracts, CLI flags, environment variable behavior, workspace relocation, and supported platform behavior unless the change intentionally updates the contract and its documentation/tests.
- Keep Node.js and Python behavior aligned where they share SQLite state or cross-language contracts. Treat migrations and serialized formats as compatibility surfaces.
- Keep service defaults local-first and safe. Changes to bind addresses, authentication, CORS, allowed paths, process execution, or environment inheritance require focused scrutiny.

## Severity calibration

- **Critical:** credential or token exposure; agent-identity or task-authority bypass; unauthorized provider spend; destructive data loss; corruption of durable state; remote execution or process control without authorization.
- **High:** broken task/agent authority; quota or billing guard bypass; unsafe queue/lease/cancellation behavior; non-deterministic or stale evidence accepted as current; migration/restart failure that can strand or corrupt work.
- **Medium:** incorrect API/CLI behavior, portability regressions, missing validation, resource-gate bypass, or an untested lifecycle edge case with bounded impact.
- **Low:** maintainability or clarity issue with concrete future risk. Do not report speculative concerns without a reachable code path and evidence.
- Do not flag formatting-only or import-order differences when existing tooling enforces them. Avoid duplicate findings and distinguish confirmed defects from assumptions.

## Verification expectations

- Add or update tests for each changed behavior, especially observable outcomes, failure paths, race conditions, retries, cancellation, restart recovery, and permission denials.
- Persistence changes need migration, transaction, read-only, and rehydration coverage as applicable. Queue and agent changes need lifecycle and late/duplicate-message coverage.
- Provider/backend changes must be testable with mocks or local fixtures. Tests must not contact real providers, consume quotas, submit remote jobs, or depend on user credentials.
- Run the relevant focused tests, then the repository checks when practical: `npm ci`, `npm run lint`, `npm test`, `npm run build`, and `CI=true ./workspace self-check` (or the equivalent CI workflow steps). Report checks that were not run; do not infer success.
- Update `README.md`, `AGENTS.md`, or the relevant `docs/` page when a user-visible command, API contract, environment variable, security boundary, or operational invariant changes.

## Review output

- Report actionable findings first, ordered by severity, with file/line references and a concise explanation of impact and triggering conditions.
- State material verification gaps and relevant assumptions. If no actionable findings are found, say so and summarize the areas examined.
