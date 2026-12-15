/**
 * OpenAPI 3.1 contract for swarm-api (OpenCode-style server + thin clients/SDKs).
 * Single source of truth for cURL docs, Node/Python SDKs, TUI, and GUI.
 */
export function buildOpenApiSpec({ serverUrl = 'http://127.0.0.1:4100/api/swarm' } = {}) {
  const envelopeRef = { $ref: '#/components/schemas/Envelope' }
  const jsonOk = (description) => ({
    200: { description, content: { 'application/json': { schema: envelopeRef } } }
  })
  return {
    openapi: '3.1.0',
    info: {
      title: 'Swarm API',
      version: '0.3.0',
      description: 'Unified HTTP/JSON + SSE API for swarm-cli, swarm-tui, swarm-gui, cURL, and Node/Python SDKs.'
    },
    servers: [{ url: serverUrl }],
    paths: {
      '/openapi.json': { get: { operationId: 'getOpenApi', summary: 'OpenAPI 3.1 specification', responses: jsonOk('OpenAPI spec') } },
      '/env': { get: { operationId: 'getEnv', summary: 'Resolved SWARM_* environment contract', responses: jsonOk('Environment contract') } },
      '/status': { get: { operationId: 'getStatus', summary: 'Swarm registry, queue, cases, and kill-switch status', responses: jsonOk('Swarm status') } },
      '/worktrees': { get: { operationId: 'getWorktrees', summary: 'Live git worktrees across workspace repos and active swarm sessions/locks', responses: jsonOk('Worktrees and sessions snapshot') } },
      '/merge-readiness': { get: { operationId: 'getMergeReadiness', summary: 'Bounded merge readiness across feature and ready_to_publish branches', responses: jsonOk('Merge readiness snapshot') } },
      '/dashboard/state': { get: { operationId: 'getDashboardState', summary: 'Observatory aggregation: overnight run, pools (with legacy marking), queue, registries, peers, alerts (#455)', responses: jsonOk('Dashboard state snapshot') } },
      '/logs/tick': { get: { operationId: 'getTickLog', summary: 'Redacted overnight tick cron.log tail (lines param, max 500) (#460)', parameters: [{ name: 'lines', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 500, default: 100 } }], responses: jsonOk('Tick log tail') } },
      '/preflight': { post: { operationId: 'runPreflight', summary: 'Zero-token ($0) redundancy preflight scan for a query (#461)', requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { query: { type: 'string', maxLength: 500 } }, required: ['query'] } } } }, responses: { ...jsonOk('Preflight report'), 400: { description: 'Invalid query', content: { 'application/json': { schema: envelopeRef } } } } } },
      '/logs/journal': { get: { operationId: 'getJournalLog', summary: 'Redacted user-journal tail for allowlisted units (swarm-api, swarm-overnight, mpw-api, mpw-python-satellite) (#460)', parameters: [{ name: 'unit', in: 'query', required: true, schema: { type: 'string' } }, { name: 'lines', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 500, default: 100 } }], responses: jsonOk('Journal log tail') } },
      '/env-files': { get: { operationId: 'listEnvFiles', summary: 'Governed .env scopes with key counts (no values) (#459)', responses: jsonOk('Env file list') } },
      '/env-files/{scope}': { get: { operationId: 'getEnvFile', summary: 'Masked key inventory for a scope: names, lengths, fingerprints — never values (#459)', parameters: [{ name: 'scope', in: 'path', required: true, schema: { type: 'string' } }], responses: jsonOk('Env file masked inventory') } },
      '/env-files/{scope}/import': { post: { operationId: 'importEnvFile', summary: 'Atomic merge-import of KEY=VALUE lines (backup + audit, values never echoed) (#459)', parameters: [{ name: 'scope', in: 'path', required: true, schema: { type: 'string' } }], requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { content: { type: 'string' } }, required: ['content'] } } } }, responses: { ...jsonOk('Import result'), 400: { description: 'Invalid import content', content: { 'application/json': { schema: envelopeRef } } } } } },
      '/schedule': {
        get: {
          operationId: 'getSchedule',
          summary: 'SP-009 priority schedule projection (--simulate)',
          parameters: [{ name: 'simulate', in: 'query', schema: { type: 'boolean', default: true } }],
          responses: jsonOk('Projected schedule')
        }
      },
      '/quota/headroom': {
        get: {
          operationId: 'getQuotaHeadroom',
          summary: 'Per-pool quota headroom probe derived read-only from quota-snapshot + ledger/overnight (SWARM-NEXT-WISH-002)',
          responses: jsonOk('Quota headroom snapshot')
        }
      },
      '/quota/burn-rate': {
        get: {
          operationId: 'getQuotaBurnRate',
          summary: 'Nightly burn-rate trend (per-pool call buckets) derived read-only from ledger/overnight (SWARM-NEXT-WISH-002)',
          parameters: [
            { name: 'nights', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 14, default: 7 }, description: 'Lookback nights (daily cap 14, hourly cap 7; out-of-range clamped)' },
            { name: 'bucket', in: 'query', schema: { type: 'string', enum: ['daily', 'hourly'], default: 'daily' } }
          ],
          responses: {
            ...jsonOk('Quota burn-rate trend'),
            400: { description: 'Invalid query parameters', content: { 'application/json': { schema: envelopeRef } } }
          }
        }
      },
      '/quota/cooldowns': {
        get: {
          operationId: 'getQuotaCooldowns',
          summary: 'Per-pool lane cooldown countdowns (pool-state) + failure history by status (ledger, last 5h), derived read-only (SWARM-DASH-WISH-005)',
          responses: jsonOk('Pool cooldowns and failure history')
        }
      },
      '/status/last-tick': { get: { operationId: 'getLastTickStatus', summary: 'Last overnight tick status line (last-tick-status.txt) (#342)', responses: jsonOk('Last tick status') } },
      '/schedule/timer': { get: { operationId: 'getTimerInfo', summary: 'swarm-overnight.timer state and next run (ISO nextRun) (#342)', responses: jsonOk('Timer info') } },
      '/health/dropbox': { get: { operationId: 'getDropboxHealth', summary: 'dropbox.service health (#342)', responses: jsonOk('Dropbox health') } },
      '/queue/active': { get: { operationId: 'getQueueActive', summary: 'Active queue tasks with job badges and plan SHA-256 (#342)', responses: jsonOk('Active queue') } },
      '/queue/{taskId}/verdict': {
        post: {
          operationId: 'postQueueVerdict',
          summary: 'Governed plan-review verdict (ACCEPT/REJECT/PARK) with CAS expectedRevision (#342)',
          parameters: [{ name: 'taskId', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    verdict: { type: 'string', enum: ['ACCEPT', 'REJECT', 'PARK'] },
                    reason: { type: 'string' },
                    expectedRevision: { type: 'integer', minimum: 1 },
                    apply: { type: 'boolean', default: true, description: 'false for dry-run preview' }
                  }
                }
              }
            }
          },
          responses: {
            ...jsonOk('Verdict result'),
            400: { description: 'Invalid verdict, missing task, or revision conflict', content: { 'application/json': { schema: envelopeRef } } }
          }
        }
      },
      '/workflows': { get: { operationId: 'listWorkflows', summary: 'List registered portable workflows', responses: jsonOk('Workflow list') } },
      '/workflows/{id}/run': {
        post: {
          operationId: 'runWorkflow',
          summary: 'Dry-run or execute a portable workflow (operator-gated on non-recoverable mutations)',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            content: {
              'application/json': {
                schema: { type: 'object', properties: { execute: { type: 'boolean', default: false } } }
              }
            }
          },
          responses: jsonOk('Workflow run result')
        }
      },
      '/stop': { post: { operationId: 'armKillSwitch', summary: 'Arm graceful kill-switch (STOP_SWARM)', responses: jsonOk('Kill-switch armed') } },
      '/resume': { post: { operationId: 'clearKillSwitch', summary: 'Clear kill-switch (STOP_SWARM)', responses: jsonOk('Kill-switch cleared') } },
      '/events': {
        get: {
          operationId: 'streamEvents',
          summary: 'Bounded Server-Sent Events (SSE) stream for live swarm status/task/case updates (SWARM-NEXT-WISH-001)',
          description: 'Event names: connected (per-client handshake), status, task, case, killSwitch, workflow.run; heartbeat is an SSE comment line. Frames carry monotonic id/event/data. Send Last-Event-ID to replay buffered events (ring buffer, default 200); a gap frame is sent when requested events were evicted. Client and frame-size caps apply.',
          parameters: [{ name: 'Last-Event-ID', in: 'header', required: false, schema: { type: 'integer', minimum: 0 }, description: 'Replay buffered events with id greater than this value; invalid values are rejected' }],
          responses: {
            200: { description: 'SSE event stream', content: { 'text/event-stream': { schema: { type: 'string' } } } },
            400: { description: 'Invalid Last-Event-ID', content: { 'application/json': { schema: envelopeRef } } },
            503: { description: 'SSE client limit reached', content: { 'application/json': { schema: envelopeRef } } }
          }
        }
      }
    },
    components: {
      schemas: {
        Envelope: {
          type: 'object',
          required: ['ok', 'schema'],
          properties: {
            ok: { type: 'boolean' },
            schema: { type: 'string', example: 'swarm.status/v1' },
            data: {},
            error: {
              type: 'object',
              properties: {
                code: { type: 'string' },
                message: { type: 'string' },
                recoverable: { type: 'boolean' }
              }
            }
          }
        }
      }
    }
  }
}
