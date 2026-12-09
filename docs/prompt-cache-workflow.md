# Prompt Cache Workflow (CACHE-C-314 + SESS-C-315 + #313)

The swarm relay treats prompt caching as a measurable, policy-governed workflow rather
than an implicit provider feature:

1. **Usage harvest** — when an `opencode` sibling runs its window, it does so with
   `--format json` so the CLI's `step_finish` events carry `tokens.cache.read` /
   `tokens.cache.write`. `parseOpencodeUsage` (scripts/swarm-relay.mjs) extracts
   provider-neutral `{ input_tokens, output_tokens, cached_input_tokens,
   cache_write_tokens }` and `recordAttempt` stores it on the window telemetry
   (`attemptsWithUsage`, `cachedInputTokens`).
2. **Session reuse** — a sibling slot keeps a per-window CLI session id (`ring-state`
   ledger). Mutating windows may resume the stored session (`-s <id>`) only when the
   slot's last successful session is no older than `RESUME_MAX_AGE_MS` (30 minutes),
   for opencode only; read-only windows (`discover`, `review`) always start a fresh
   session, and non-opencode siblings never resume (`SESS-C-315`). Recency is used
   instead of the pool TTL because resume is cheap: an expired session degrades to a
   fresh call, so pools with measured-but-unpublished caching still resume. Session
   ids also survive relay restarts: `inheritPersistedSessions` copies the previous
   run's `sessionId`/`sessionOkAt` into the new run-scoped ledger, but only when the
   persisted slot's CLI matches the roster at that positional slot key (roster drift
   never inherits a session).
3. **TTL policy** — `POOL_CACHE_PROFILES` (scripts/prompt-cache-policy.mjs) pins the
   cache contract per pool: `console-groq` and `opencode-console-groq` are cacheable
   with a **2h sliding TTL** and **50% discount** for `gpt-oss-20b/120b/safeguard-20b`
   only; `cloudflare-workers-ai` is explicitly **not** cacheable; every other pool is
   `cacheUnknown` and is never scheduled for cache savings. `cacheAdvisory()` reports
   `cacheEligible`, `cacheUnknown`, and `warmReturnWithinTtl` so scheduling never
   assumes an unverified benefit.
4. **Static-prefix prompts** — `buildSiblingPrompt` emits the invariant job
   instructions first, then the variable window header, role line, report path,
   deadline, and build brief. Same-job windows therefore share a byte-identical
   prefix up to the `swarm relay window N/M` line (the test asserts >100 shared
   chars), which is the part provider prefix caches can match.
5. **Cached-token telemetry** — `aggregateRelayTelemetry` sums
   `cachedInputTokens` / `inputTokens` per pool from attempt usage, so cached benefit
   is measured per window and per pool (`cacheUsage.byPool`).

## Prompt cache keys

Per `docs/ai-backends-and-quotas.md`, cache keys isolate
`(effectiveCliModel, agent, effort)`, so the model/agent/effort must be stable for a
window to hit the provider prefix cache.

## Verified evidence

- Probe 2026-11-28 (`opencode run --standalone --format json`): `step_finish` carried
  `input: 7510, output: 13, reasoning: 17, cache: {read: 7424, write: 0}`; `parseOpencodeUsage`
  returns `{ input_tokens: 7510, output_tokens: 13, cached_input_tokens: 7424, cache_write_tokens: 0 }`.
- Tests: `apps/api/test/prompt-cache.test.js` (13 tests, 0 fail) covers cache profiles,
  advisory, static-prefix prompt ordering, usage harvest, session reuse, and telemetry.

## Prompt and routing change canary

Before changing a reusable prompt prefix, model, effort, or routing rule, capture a
recent same-pool baseline and change one variable at a time. Compare like-for-like
work items from the existing scheduled workload; do not issue extra provider probes
just to manufacture a sample. Keep the invariant prefix, model, agent, effort, and
quota pool fixed while evaluating a prefix-only change.

Use existing evidence with explicit coverage:

- Cache reuse: `cachedInputTokens / inputTokens` from `swarm measure` per pool;
  report the attempts with usage and leave the rate unknown when usage is absent.
- Runtime and retries: `elapsedMs` and attempt count from relay reports / shadow
  segment telemetry. Treat the shadow scheduler output as observational only.
- Completion: use the reviewed artifact and acceptance criteria. Exit status or
  `ok_no_findings` alone is not a quality score.
- Quota: compare the same pool's recorded burn state before and after; do not spend
  extra quota solely to qualify a prompt change.

Retain a change only when the matched evidence shows acceptable completion quality
and no material regression in latency, retries, cache reuse, or quota burn. Record
sample size, time window, missing telemetry, and the decision in an append-only
lesson or finding. If the sample is sparse or incomparable, keep the result
inconclusive and do not promote the change as a production improvement.
