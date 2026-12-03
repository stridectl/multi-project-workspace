// Objective: Create the workspace database schema and upgrade legacy shapes in place.
// Requirements: Stay idempotent so an interrupted upgrade can be retried; preserve row ids and event trails; register a primary repository before any association backfill; link activity events to tool runs without rebuilding their tables.
// Decisions: One cohesive sequence rather than per-domain migrations, because the association rebuilds must land after the repositories registry exists; foreign keys toggle outside transactions per the documented SQLite rebuild procedure; a legacy database opened without a root falls back to the process working directory so backfilled rows never dangle; run_id lands as a nullable ALTER because SQLite allows a nullable REFERENCES column and the trails survive untouched.
// Relevant Files: apps/api/src/db/migrations.js, apps/api/src/database.js, apps/api/src/db/tasks.js, apps/api/src/db/toolRuns.js
// Important Context: User file. Runs on every createDatabase call before any store builds its statements.
// Work State: Completed: Extracted from database.js as task #45; Active: None; Blocked: None; Next Move: Maintain as needed.
import { existsSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { TASK_COLUMNS } from './tasks.js'

export function runMigrations(connection, { rootDir, databasePath, defaultDatabasePath } = {}) {
  // Bootstrap registrations are retired control-plane generations, not writer leases.
  connection.exec("CREATE TABLE IF NOT EXISTS project_writer_bootstrap_events (event_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id INTEGER NOT NULL REFERENCES tasks(id), fencing_generation INTEGER NOT NULL CHECK(fencing_generation >= 1), authorization_ref TEXT NOT NULL, idempotency_key TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL); CREATE INDEX IF NOT EXISTS idx_project_writer_bootstrap_events_project ON project_writer_bootstrap_events(project_id, fencing_generation, created_at); CREATE TRIGGER IF NOT EXISTS trg_project_writer_bootstrap_events_no_update BEFORE UPDATE ON project_writer_bootstrap_events BEGIN SELECT RAISE(ABORT, 'project writer bootstrap events are append-only'); END; CREATE TRIGGER IF NOT EXISTS trg_project_writer_bootstrap_events_no_delete BEFORE DELETE ON project_writer_bootstrap_events BEGIN SELECT RAISE(ABORT, 'project writer bootstrap events are append-only'); END;")

  // Project-wide writer fencing is additive. No existing tables are rebuilt or dropped.
  connection.exec(`
    CREATE TABLE IF NOT EXISTS project_writer_lease_state (
      project_id TEXT PRIMARY KEY,
      fencing_generation INTEGER NOT NULL CHECK(fencing_generation >= 0),
      current_lease_id TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS project_writer_leases (
      lease_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      task_id INTEGER NOT NULL,
      run_id TEXT NOT NULL,
      worker_id TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      repositories_json TEXT NOT NULL,
      allowlist_json TEXT NOT NULL,
      allowlist_sha256 TEXT NOT NULL CHECK(length(allowlist_sha256) = 64),
      binding_sha256 TEXT NOT NULL CHECK(length(binding_sha256) = 64),
      authorization_ref TEXT NOT NULL,
      fencing_generation INTEGER NOT NULL CHECK(fencing_generation >= 1),
      acquired_at TEXT NOT NULL,
      heartbeat_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('active','expired','revoked','superseded')),
      idempotency_key TEXT NOT NULL UNIQUE
    );
    CREATE INDEX IF NOT EXISTS idx_project_writer_leases_current
      ON project_writer_leases(project_id,status,expires_at);
    CREATE TABLE IF NOT EXISTS project_writer_lease_events (
      event_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      lease_id TEXT NOT NULL,
      fencing_generation INTEGER NOT NULL,
      event_type TEXT NOT NULL CHECK(event_type IN ('acquired','renewed','released','expired')),
      idempotency_key TEXT NOT NULL UNIQUE,
      occurred_at TEXT NOT NULL,
      details_json TEXT NOT NULL DEFAULT '{}'
    );
    CREATE INDEX IF NOT EXISTS idx_project_writer_lease_events_project
      ON project_writer_lease_events(project_id,occurred_at,event_id);
    CREATE TRIGGER IF NOT EXISTS trg_project_writer_lease_events_no_update
      BEFORE UPDATE ON project_writer_lease_events
      BEGIN SELECT RAISE(ABORT, 'project writer lease events are append-only'); END;
    CREATE TRIGGER IF NOT EXISTS trg_project_writer_lease_events_no_delete
      BEFORE DELETE ON project_writer_lease_events
      BEGIN SELECT RAISE(ABORT, 'project writer lease events are append-only'); END;
  `)
  const writerLeaseColumns = new Set(connection.prepare('PRAGMA table_info(project_writer_leases)').all().map((column) => column.name))
  if (!writerLeaseColumns.has('binding_sha256')) {
    connection.exec("ALTER TABLE project_writer_leases ADD COLUMN binding_sha256 TEXT NOT NULL DEFAULT ''")
  }
  connection.exec(`
    CREATE TABLE IF NOT EXISTS repositories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE CHECK(length(trim(name)) BETWEEN 1 AND 100),
      root_path TEXT NOT NULL UNIQUE CHECK(length(trim(root_path)) BETWEEN 1 AND 500),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `)
  connection.exec(`
    CREATE TABLE IF NOT EXISTS git_worktrees (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      repository_id INTEGER NOT NULL DEFAULT 1 REFERENCES repositories(id),
      repository_root TEXT NOT NULL,
      worktree_path TEXT NOT NULL UNIQUE,
      branch TEXT NOT NULL DEFAULT '',
      head_commit TEXT NOT NULL DEFAULT '',
      remote_url TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `)
  connection.exec(`
    CREATE TABLE IF NOT EXISTS ai_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
      title TEXT NOT NULL DEFAULT '',
      summary TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `)
  connection.exec(`
    CREATE TABLE IF NOT EXISTS ai_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id INTEGER NOT NULL REFERENCES ai_sessions(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `)
  connection.exec(`
    CREATE TABLE IF NOT EXISTS prompt_templates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      description TEXT NOT NULL DEFAULT '',
      system_prompt TEXT NOT NULL DEFAULT '',
      user_template TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `)
  connection.exec(`
    CREATE TABLE IF NOT EXISTS environments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      value TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT '',
      checked_at TEXT NOT NULL
    );
  `)
  connection.exec(`
    CREATE TABLE IF NOT EXISTS tools (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      command TEXT NOT NULL,
      version TEXT NOT NULL DEFAULT '',
      available INTEGER NOT NULL DEFAULT 0,
      success_count INTEGER NOT NULL DEFAULT 0,
      failure_count INTEGER NOT NULL DEFAULT 0,
      checked_at TEXT NOT NULL
    );
  `)
  connection.exec(`
    CREATE TABLE IF NOT EXISTS mcp_servers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL DEFAULT '',
      integration_id TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT '',
      status_error TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS mcp_resources (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      server_id INTEGER NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE,
      uri TEXT NOT NULL CHECK(length(trim(uri)) BETWEEN 1 AND 500),
      name TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      mime_type TEXT NOT NULL DEFAULT '',
      is_template INTEGER NOT NULL DEFAULT 0 CHECK(is_template IN (0, 1)),
      first_seen_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      UNIQUE(server_id, uri)
    );

    CREATE INDEX IF NOT EXISTS idx_mcp_resources_server
      ON mcp_resources(server_id, last_seen_at DESC, id DESC);
  `)
  connection.exec(`
    CREATE TABLE IF NOT EXISTS folders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      repository_id INTEGER NOT NULL DEFAULT 1 REFERENCES repositories(id),
      path TEXT NOT NULL CHECK(length(trim(path)) BETWEEN 1 AND 500),
      objective TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(repository_id, path)
    );
  `)
  connection.exec(`
    CREATE TABLE IF NOT EXISTS user_files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      repository_id INTEGER NOT NULL DEFAULT 1 REFERENCES repositories(id),
      path TEXT NOT NULL CHECK(length(trim(path)) BETWEEN 1 AND 500),
      objective TEXT NOT NULL DEFAULT '',
      requirements TEXT NOT NULL DEFAULT '',
      decisions TEXT NOT NULL DEFAULT '',
      relevant_files TEXT NOT NULL DEFAULT '',
      important_context TEXT NOT NULL DEFAULT '',
      content_hash TEXT,
      missing_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(repository_id, path)
    );

    CREATE TABLE IF NOT EXISTS user_file_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_file_id INTEGER NOT NULL REFERENCES user_files(id) ON DELETE CASCADE,
      action TEXT NOT NULL,
      field TEXT,
      old_value TEXT,
      new_value TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_user_file_events_file
      ON user_file_events(user_file_id, created_at DESC, id DESC);
  `)
  connection.exec(`
    CREATE TABLE IF NOT EXISTS tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL CHECK(length(trim(title)) BETWEEN 1 AND 200),
      description TEXT NOT NULL DEFAULT '',
      completed INTEGER NOT NULL DEFAULT 0 CHECK(completed IN (0, 1)),
      project TEXT NOT NULL DEFAULT 'workspace',
      status TEXT NOT NULL DEFAULT 'todo',
      priority TEXT NOT NULL DEFAULT 'medium',
      task_type TEXT NOT NULL DEFAULT 'feature',
      acceptance_criteria TEXT NOT NULL DEFAULT '',
      objectives TEXT NOT NULL DEFAULT '',
      requirements TEXT NOT NULL DEFAULT '',
      decisions TEXT NOT NULL DEFAULT '',
      relevant_files TEXT NOT NULL DEFAULT '',
      important_context TEXT NOT NULL DEFAULT '',
      work_completed TEXT NOT NULL DEFAULT '',
      work_active TEXT NOT NULL DEFAULT '',
      work_blocked TEXT NOT NULL DEFAULT '',
      next_move TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS task_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      action TEXT NOT NULL,
      field TEXT,
      old_value TEXT,
      new_value TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_task_events_task
      ON task_events(task_id, created_at DESC, id DESC);

    CREATE TABLE IF NOT EXISTS ai_jobs (
      id TEXT PRIMARY KEY,
      state TEXT NOT NULL,
      phase TEXT NOT NULL DEFAULT 'queued',
      model TEXT NOT NULL,
      backend TEXT,
      task_id INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
      title TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      started_at INTEGER,
      finished_at INTEGER,
      result TEXT,
      error TEXT,
      status INTEGER,
      retry_after INTEGER
    );

    CREATE TABLE IF NOT EXISTS ai_budget (
      model TEXT NOT NULL,
      day TEXT NOT NULL,
      used INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (model, day)
    );

    CREATE TABLE IF NOT EXISTS ai_quota (
      model TEXT NOT NULL,
      policy TEXT NOT NULL,
      bucket INTEGER NOT NULL,
      used REAL NOT NULL DEFAULT 0,
      PRIMARY KEY (model, policy, bucket)
    );

    CREATE TABLE IF NOT EXISTS tool_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL CHECK (kind IN ('api', 'scan')),
      label TEXT NOT NULL CHECK(length(trim(label)) BETWEEN 1 AND 500),
      created_at TEXT NOT NULL,
      finished_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_tool_runs_created
      ON tool_runs(created_at DESC, id DESC);

    CREATE TABLE IF NOT EXISTS task_proposals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL CHECK(length(trim(title)) BETWEEN 1 AND 200),
      description TEXT NOT NULL DEFAULT '',
      priority TEXT NOT NULL DEFAULT 'medium',
      task_type TEXT NOT NULL DEFAULT 'chore',
      project TEXT NOT NULL DEFAULT 'workspace',
      rationale TEXT NOT NULL DEFAULT '',
      origin_job_id TEXT NOT NULL DEFAULT '',
      origin_agent_run_id TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'proposed'
        CHECK(status IN ('proposed', 'approved', 'rejected', 'rolled_back')),
      created_task_id INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      decided_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_task_proposals_status
      ON task_proposals(status, created_at DESC, id DESC);

    CREATE TABLE IF NOT EXISTS agent_runs (
      id TEXT PRIMARY KEY,
      task_id INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
      state TEXT NOT NULL DEFAULT 'draft'
        CHECK(state IN ('draft', 'planning', 'dispatching', 'running', 'reviewing', 'completed', 'failed', 'cancelled')),
      primary_agent_id TEXT,
      reviewer_agent_id TEXT,
      model_plan TEXT NOT NULL DEFAULT '{}',
      budget TEXT NOT NULL DEFAULT '{}',
      plan TEXT NOT NULL DEFAULT '{}',
      result TEXT,
      error TEXT,
      checkpoint TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      started_at INTEGER,
      finished_at INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_agent_runs_task
      ON agent_runs(task_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_agent_runs_state
      ON agent_runs(state, updated_at DESC);

    CREATE TABLE IF NOT EXISTS agent_run_usage (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
      agent_id TEXT REFERENCES agent_agents(id) ON DELETE SET NULL,
      model TEXT NOT NULL DEFAULT '',
      provider TEXT NOT NULL DEFAULT '',
      calls INTEGER NOT NULL DEFAULT 0,
      prompt_tokens INTEGER NOT NULL DEFAULT 0,
      completion_tokens INTEGER NOT NULL DEFAULT 0,
      total_tokens INTEGER NOT NULL DEFAULT 0,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_agent_run_usage_run
      ON agent_run_usage(run_id, created_at ASC);
    CREATE INDEX IF NOT EXISTS idx_agent_run_usage_agent
      ON agent_run_usage(run_id, agent_id, created_at ASC);

    CREATE TABLE IF NOT EXISTS agent_agents (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK(role IN ('parent', 'reviewer', 'worker')),
      name TEXT NOT NULL,
      model TEXT NOT NULL DEFAULT '',
      backend TEXT NOT NULL DEFAULT '',
      state TEXT NOT NULL DEFAULT 'idle'
        CHECK(state IN ('idle', 'ready', 'running', 'waiting', 'done', 'failed', 'cancelled')),
      token_hash TEXT NOT NULL,
      lease_until INTEGER,
      heartbeat_at INTEGER,
      prompt_cache_key TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      finished_at INTEGER,
      UNIQUE(run_id, name),
      UNIQUE(token_hash)
    );

    CREATE INDEX IF NOT EXISTS idx_agent_agents_run
      ON agent_agents(run_id, role, name);

    CREATE TABLE IF NOT EXISTS agent_messages (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
      from_agent_id TEXT NOT NULL REFERENCES agent_agents(id) ON DELETE CASCADE,
      to_agent_id TEXT NOT NULL REFERENCES agent_agents(id) ON DELETE CASCADE,
      kind TEXT NOT NULL
        CHECK(kind IN ('assign', 'progress', 'question', 'result', 'error', 'cancel', 'verdict', 'handoff')),
      correlation_id TEXT NOT NULL DEFAULT '',
      seq INTEGER NOT NULL,
      state TEXT NOT NULL DEFAULT 'queued'
        CHECK(state IN ('queued', 'leased', 'delivered', 'acked', 'completed', 'failed', 'expired', 'dead_letter')),
      payload TEXT NOT NULL DEFAULT '{}',
      artifact_refs TEXT NOT NULL DEFAULT '[]',
      idempotency_key TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 3,
      result TEXT,
      error TEXT,
      lease_owner TEXT,
      lease_until INTEGER,
      created_at INTEGER NOT NULL,
      delivered_at INTEGER,
      acked_at INTEGER,
      expires_at INTEGER,
      UNIQUE(run_id, idempotency_key),
      UNIQUE(run_id, seq)
    );

    CREATE INDEX IF NOT EXISTS idx_agent_messages_run
      ON agent_messages(run_id, seq);
    CREATE INDEX IF NOT EXISTS idx_agent_messages_inbox
      ON agent_messages(to_agent_id, state, seq);
    CREATE INDEX IF NOT EXISTS idx_agent_messages_lease
      ON agent_messages(state, lease_until);
    CREATE INDEX IF NOT EXISTS idx_agent_messages_expiry
      ON agent_messages(run_id, state, expires_at);
    CREATE INDEX IF NOT EXISTS idx_agent_messages_requeue
      ON agent_messages(run_id, state, lease_until);

    CREATE TABLE IF NOT EXISTS agent_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
      agent_id TEXT REFERENCES agent_agents(id) ON DELETE SET NULL,
      type TEXT NOT NULL,
      data TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_agent_events_run
      ON agent_events(run_id, created_at ASC, id ASC);

    CREATE TABLE IF NOT EXISTS agent_task_ops (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
      agent_id TEXT REFERENCES agent_agents(id) ON DELETE SET NULL,
      op_id TEXT NOT NULL,
      op TEXT NOT NULL,
      task_id INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
      status TEXT NOT NULL,
      result TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL,
      UNIQUE(run_id, op_id)
    );

    CREATE INDEX IF NOT EXISTS idx_agent_task_ops_run
      ON agent_task_ops(run_id, created_at ASC);
    CREATE INDEX IF NOT EXISTS idx_agent_task_ops_creates
      ON agent_task_ops(run_id, op, status);

    CREATE TABLE IF NOT EXISTS agent_model_evals (
      id TEXT PRIMARY KEY,
      model TEXT NOT NULL,
      config_key TEXT NOT NULL,
      eval_version TEXT NOT NULL,
      score REAL NOT NULL,
      passed INTEGER NOT NULL DEFAULT 0 CHECK(passed IN (0, 1)),
      details TEXT NOT NULL DEFAULT '{}',
      evaluated_at INTEGER NOT NULL,
      UNIQUE(model, config_key, eval_version)
    );

    CREATE TABLE IF NOT EXISTS agent_scripts (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      intent TEXT NOT NULL,
      input_schema TEXT NOT NULL DEFAULT '{}',
      output_schema TEXT NOT NULL DEFAULT '{}',
      command TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      timeout_ms INTEGER NOT NULL DEFAULT 60000,
      cost_class TEXT NOT NULL DEFAULT 'free',
      verified_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_agent_scripts_intent
      ON agent_scripts(intent, version DESC);

    CREATE TABLE IF NOT EXISTS agent_artifacts (
      content_hash TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      path TEXT NOT NULL DEFAULT '',
      producer TEXT NOT NULL DEFAULT '',
      bytes INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      expires_at INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_agent_artifacts_expiry
      ON agent_artifacts(expires_at) WHERE expires_at IS NOT NULL;

    CREATE TABLE IF NOT EXISTS sensor_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      status TEXT NOT NULL DEFAULT 'running'
        CHECK(status IN ('running', 'completed', 'failed')),
      trigger_kind TEXT NOT NULL DEFAULT 'manual'
        CHECK(trigger_kind IN ('manual', 'api', 'cli', 'scheduled')),
      sensors INTEGER NOT NULL DEFAULT 0,
      detected INTEGER NOT NULL DEFAULT 0,
      created INTEGER NOT NULL DEFAULT 0,
      updated INTEGER NOT NULL DEFAULT 0,
      resolved INTEGER NOT NULL DEFAULT 0,
      reopened INTEGER NOT NULL DEFAULT 0,
      unchanged INTEGER NOT NULL DEFAULT 0,
      promoted INTEGER NOT NULL DEFAULT 0,
      error TEXT,
      started_at INTEGER NOT NULL,
      finished_at INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_sensor_runs_started
      ON sensor_runs(started_at DESC, id DESC);

    CREATE TABLE IF NOT EXISTS sensor_findings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      key TEXT NOT NULL UNIQUE,
      sensor_id TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'open'
        CHECK(state IN ('open', 'acknowledged', 'dismissed', 'resolved')),
      severity TEXT NOT NULL DEFAULT 'medium'
        CHECK(severity IN ('low', 'medium', 'high')),
      title TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      entity_type TEXT NOT NULL DEFAULT '',
      entity_id TEXT NOT NULL DEFAULT '',
      details TEXT NOT NULL DEFAULT '{}',
      first_seen_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      last_scan_id INTEGER REFERENCES sensor_runs(id) ON DELETE SET NULL,
      occurrences INTEGER NOT NULL DEFAULT 1,
      ack_at INTEGER,
      dismissed_at INTEGER,
      resolved_at INTEGER,
      note TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_sensor_findings_state
      ON sensor_findings(state, severity, last_seen_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_sensor_findings_sensor
      ON sensor_findings(sensor_id, state, last_seen_at DESC);

    CREATE TABLE IF NOT EXISTS sensor_finding_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      finding_id INTEGER NOT NULL REFERENCES sensor_findings(id) ON DELETE CASCADE,
      action TEXT NOT NULL,
      field TEXT,
      old_value TEXT,
      new_value TEXT,
      note TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_sensor_finding_events_finding
      ON sensor_finding_events(finding_id, created_at DESC, id DESC);
  `)

  // Sensor runs gained a trigger and promotion counter after the first sensor
  // schema shipped. Add them in place so existing audit rows keep their ids.
  const sensorRunColumns = new Set(
    connection.prepare('PRAGMA table_info(sensor_runs)').all().map((column) => column.name)
  )
  if (!sensorRunColumns.has('trigger_kind')) {
    connection.exec(
      "ALTER TABLE sensor_runs ADD COLUMN trigger_kind TEXT NOT NULL DEFAULT 'manual'"
    )
  }
  if (!sensorRunColumns.has('promoted')) {
    connection.exec(
      'ALTER TABLE sensor_runs ADD COLUMN promoted INTEGER NOT NULL DEFAULT 0'
    )
  }

  // Carry the legacy daily counters into the generalized quota table. The old
  // table is kept so an interrupted upgrade can be retried, and the copy is
  // idempotent.
  connection.exec(`
    INSERT OR IGNORE INTO ai_quota (model, policy, bucket, used)
    SELECT model, '0:requests:day:fixed',
           CAST(strftime('%s', day || 'T00:00:00Z') AS INTEGER) * 1000,
           used
    FROM ai_budget;
  `)

  for (const [tableName, columnsToDrop] of [
    ['user_files', ['work_completed', 'work_active', 'work_blocked', 'next_move']],
    ['folders', ['important_context']]
  ]) {
    const columns = new Set(
      connection.prepare(`PRAGMA table_info(${tableName})`).all().map((column) => column.name)
    )
    for (const column of columnsToDrop) {
      if (columns.has(column)) {
        try {
          connection.exec(`ALTER TABLE ${tableName} DROP COLUMN ${column}`)
        } catch (error) {
          // Older SQLite builds cannot drop columns; leave them unused.
        }
      }
    }
  }

  // Add outcome-tracking columns to tables that predate them.
  for (const [tableName, columnsToAdd] of [
    ['tools', ['success_count', 'failure_count']]
  ]) {
    const columns = new Set(
      connection.prepare(`PRAGMA table_info(${tableName})`).all().map((column) => column.name)
    )
    for (const column of columnsToAdd) {
      if (!columns.has(column)) {
        try {
          connection.exec(
            `ALTER TABLE ${tableName} ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 0`
          )
        } catch (error) {
          // Ignore if the column already exists or cannot be added.
        }
      }
    }
  }

  // Older user_files tables predate content-hash tracking for header syncs.
  const userFileColumns = new Set(
    connection.prepare('PRAGMA table_info(user_files)').all().map((column) => column.name)
  )
  if (!userFileColumns.has('content_hash')) {
    connection.exec('ALTER TABLE user_files ADD COLUMN content_hash TEXT')
  }
  // A tracked file that disappears from disk keeps its row and event trail;
  // missing_at records when the scan noticed, and a later scan clears it.
  if (!userFileColumns.has('missing_at')) {
    connection.exec('ALTER TABLE user_files ADD COLUMN missing_at TEXT')
  }

  // Provenance: link every activity event to the tool run that produced it.
  // The column is nullable so the ALTER preserves ids and trails; events that
  // predate run tracking keep run_id NULL.
  for (const tableName of ['task_events', 'user_file_events']) {
    const columns = new Set(
      connection.prepare(`PRAGMA table_info(${tableName})`).all().map((column) => column.name)
    )
    if (!columns.has('run_id')) {
      connection.exec(
        `ALTER TABLE ${tableName} ADD COLUMN run_id INTEGER REFERENCES tool_runs(id)`
      )
    }
  }

  // Multi-repository registry. user_files and folders predate repository
  // scoping and key their path globally; the multi-repository shape keys
  // (repository_id, path). The rebuild preserves ids so the
  // user_file_events trail survives. Foreign keys are disabled around it so
  // dropping the old table cannot cascade into the event rows, per the
  // documented SQLite migration procedure.
  const folderColumns = new Set(
    connection.prepare('PRAGMA table_info(folders)').all().map((column) => column.name)
  )
  const worktreeColumns = new Set(
    connection.prepare('PRAGMA table_info(git_worktrees)').all().map((column) => column.name)
  )
  const repositoryBackfillNeeded =
    !userFileColumns.has('repository_id') ||
    !folderColumns.has('repository_id') ||
    !worktreeColumns.has('repository_id')

  // The primary repository is registered before any association column is
  // backfilled, so rows that predate scoping point at a real repository row
  // (id 1). Callers pass their workspace root via rootDir; when a legacy
  // database needs a backfill target and no root was given, the process
  // working directory stands in so backfilled rows never dangle.
  let relocatedRoot = null
  const hasAnyRepository =
    connection.prepare('SELECT 1 FROM repositories LIMIT 1').get() !== undefined
  if (!hasAnyRepository && (rootDir !== undefined || repositoryBackfillNeeded)) {
    const primaryRoot = resolve(String(rootDir !== undefined ? rootDir : process.cwd()))
    const now = new Date().toISOString()
    const baseName = basename(primaryRoot) || 'repository'
    let name = baseName
    let suffix = 2
    while (connection.prepare('SELECT 1 FROM repositories WHERE name = ?').get(name)) {
      name = `${baseName}-${suffix}`
      suffix += 1
    }
    connection.prepare(
      'INSERT INTO repositories (id, name, root_path, created_at, updated_at) VALUES (1, ?, ?, ?, ?)'
    ).run(name, primaryRoot, now, now)
  } else if (rootDir !== undefined) {
    const primaryRoot = resolve(String(rootDir))
    const registered = connection.prepare(
      'SELECT id FROM repositories WHERE root_path = ?'
    ).get(primaryRoot)
    if (!registered) {
      const now = new Date().toISOString()
      const primary = connection.prepare(
        'SELECT id, name, root_path FROM repositories WHERE id = 1'
      ).get()
      // A workspace-local database that travels with the checkout is
      // evidence the workspace moved rather than a second repository being
      // added. Adopt the primary row when its old root no longer exists so
      // tracked files, folders, and worktrees keep pointing at real paths.
      const workspaceLocal =
        databasePath === undefined ||
        defaultDatabasePath === undefined ||
        resolve(String(databasePath)) === resolve(String(defaultDatabasePath))
      const relocate =
        primary !== undefined &&
        workspaceLocal &&
        primary.root_path !== primaryRoot &&
        !existsSync(primary.root_path)
      if (relocate) {
        relocatedRoot = { from: primary.root_path, to: primaryRoot, now }
        connection.transaction(() => {
          connection.prepare(
            'UPDATE repositories SET root_path = ?, updated_at = ? WHERE id = ?'
          ).run(primaryRoot, now, primary.id)
          if (primary.name === basename(primary.root_path)) {
            connection.prepare('UPDATE repositories SET name = ? WHERE id = ?').run(
              basename(primaryRoot) || 'repository',
              primary.id
            )
          }
          connection.prepare(
            `UPDATE git_worktrees
             SET repository_root = ?,
                 worktree_path = CASE WHEN worktree_path = ? THEN ? ELSE worktree_path END,
                 updated_at = ?
             WHERE repository_root = ?`
          ).run(primaryRoot, primary.root_path, primaryRoot, now, primary.root_path)
          connection.prepare(
            `UPDATE environments SET value = ?, checked_at = ?
             WHERE name = 'cwd' AND value = ?`
          ).run(primaryRoot, now, primary.root_path)
        })()
      } else {
        const baseName = basename(primaryRoot) || 'repository'
        let name = baseName
        let suffix = 2
        while (connection.prepare('SELECT 1 FROM repositories WHERE name = ?').get(name)) {
          name = `${baseName}-${suffix}`
          suffix += 1
        }
        connection.prepare(
          'INSERT INTO repositories (name, root_path, created_at, updated_at) VALUES (?, ?, ?, ?)'
        ).run(name, primaryRoot, now, now)
      }
    }
  }

  if (!userFileColumns.has('repository_id')) {
    connection.pragma('foreign_keys = OFF')
    try {
      connection.transaction(() => {
        connection.exec(`
          CREATE TABLE user_files_scoped (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            repository_id INTEGER NOT NULL DEFAULT 1 REFERENCES repositories(id),
            path TEXT NOT NULL CHECK(length(trim(path)) BETWEEN 1 AND 500),
            objective TEXT NOT NULL DEFAULT '',
            requirements TEXT NOT NULL DEFAULT '',
            decisions TEXT NOT NULL DEFAULT '',
            relevant_files TEXT NOT NULL DEFAULT '',
            important_context TEXT NOT NULL DEFAULT '',
            content_hash TEXT,
            missing_at TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            UNIQUE(repository_id, path)
          );
        `)
        connection.exec(`
          INSERT INTO user_files_scoped (
            id, repository_id, path, objective, requirements, decisions,
            relevant_files, important_context, content_hash, missing_at, created_at, updated_at
          )
          SELECT id, 1, path, objective, requirements, decisions,
                 relevant_files, important_context, content_hash, missing_at, created_at, updated_at
          FROM user_files
        `)
        connection.exec('DROP TABLE user_files')
        connection.exec('ALTER TABLE user_files_scoped RENAME TO user_files')
      })()
    } finally {
      connection.pragma('foreign_keys = ON')
    }
  }

  if (!folderColumns.has('repository_id')) {
    connection.pragma('foreign_keys = OFF')
    try {
      connection.transaction(() => {
        connection.exec(`
          CREATE TABLE folders_scoped (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            repository_id INTEGER NOT NULL DEFAULT 1 REFERENCES repositories(id),
            path TEXT NOT NULL CHECK(length(trim(path)) BETWEEN 1 AND 500),
            objective TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            UNIQUE(repository_id, path)
          );
        `)
        connection.exec(`
          INSERT INTO folders_scoped (id, repository_id, path, objective, created_at, updated_at)
          SELECT id, 1, path, objective, created_at, updated_at
          FROM folders
        `)
        connection.exec('DROP TABLE folders')
        connection.exec('ALTER TABLE folders_scoped RENAME TO folders')
      })()
    } finally {
      connection.pragma('foreign_keys = ON')
    }
  }

  // Worktrees keep their globally unique absolute path; they gain the
  // repository link through a rebuild (ALTER cannot add a REFERENCES column
  // with a non-NULL default), backfilling the link by matching the recorded
  // repository root against registered repositories. Nothing references
  // git_worktrees, so the rebuild only preserves its own rows and ids.
  if (!worktreeColumns.has('repository_id')) {
    connection.pragma('foreign_keys = OFF')
    try {
      connection.transaction(() => {
        connection.exec(`
          CREATE TABLE git_worktrees_scoped (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            repository_id INTEGER NOT NULL DEFAULT 1 REFERENCES repositories(id),
            repository_root TEXT NOT NULL,
            worktree_path TEXT NOT NULL UNIQUE,
            branch TEXT NOT NULL DEFAULT '',
            head_commit TEXT NOT NULL DEFAULT '',
            remote_url TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
        `)
        connection.exec(`
          INSERT INTO git_worktrees_scoped (
            id, repository_id, repository_root, worktree_path, branch,
            head_commit, remote_url, created_at, updated_at
          )
          SELECT id,
                 COALESCE(
                   (SELECT repositories.id FROM repositories
                    WHERE repositories.root_path = git_worktrees.repository_root),
                   1
                 ),
                 repository_root, worktree_path, branch, head_commit, remote_url,
                 created_at, updated_at
          FROM git_worktrees
        `)
        connection.exec('DROP TABLE git_worktrees')
        connection.exec('ALTER TABLE git_worktrees_scoped RENAME TO git_worktrees')
      })()
    } finally {
      connection.pragma('foreign_keys = ON')
    }
  }

  const existingColumns = new Set(
    connection.prepare('PRAGMA table_info(tasks)').all().map((column) => column.name)
  )
  for (const [column, definition] of Object.entries(TASK_COLUMNS)) {
    if (!existingColumns.has(column)) {
      connection.exec(`ALTER TABLE tasks ADD COLUMN ${column} ${definition}`)
    }
  }
  if (relocatedRoot) {
    connection.prepare(
      `UPDATE tasks
       SET worktree_path = ?, updated_at = ?
       WHERE worktree_path = ?`
    ).run(relocatedRoot.to, relocatedRoot.now, relocatedRoot.from)
  }
  connection.exec(`
    CREATE INDEX IF NOT EXISTS idx_tasks_parent
      ON tasks(parent_task_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_tasks_agent_run
      ON tasks(agent_run_id, created_at DESC);
  `)
  const jobColumns = new Set(
    connection.prepare('PRAGMA table_info(ai_jobs)').all().map((column) => column.name)
  )
  if (!jobColumns.has('retry_after')) {
    connection.exec('ALTER TABLE ai_jobs ADD COLUMN retry_after INTEGER')
  }
  if (!jobColumns.has('backend')) {
    connection.exec('ALTER TABLE ai_jobs ADD COLUMN backend TEXT')
  }
  if (!jobColumns.has('task_id')) {
    connection.exec(
      'ALTER TABLE ai_jobs ADD COLUMN task_id INTEGER REFERENCES tasks(id) ON DELETE SET NULL'
    )
  }
  if (!jobColumns.has('agent_run_id')) {
    connection.exec('ALTER TABLE ai_jobs ADD COLUMN agent_run_id TEXT')
  }
  if (!jobColumns.has('agent_id')) {
    connection.exec('ALTER TABLE ai_jobs ADD COLUMN agent_id TEXT')
  }
  if (!jobColumns.has('fallback_from')) {
    connection.exec('ALTER TABLE ai_jobs ADD COLUMN fallback_from TEXT')
  }
  if (!jobColumns.has('fallback_reason')) {
    connection.exec('ALTER TABLE ai_jobs ADD COLUMN fallback_reason TEXT')
  }
  const proposalColumns = new Set(
    connection.prepare('PRAGMA table_info(task_proposals)').all().map((column) => column.name)
  )
  if (!proposalColumns.has('origin_agent_run_id')) {
    connection.exec(
      "ALTER TABLE task_proposals ADD COLUMN origin_agent_run_id TEXT NOT NULL DEFAULT ''"
    )
  }
  connection.exec(`
    CREATE INDEX IF NOT EXISTS idx_ai_jobs_task
      ON ai_jobs(task_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_ai_jobs_agent_run
      ON ai_jobs(agent_run_id, created_at DESC);
  `)
  connection.exec(`
    UPDATE tasks SET status = 'done' WHERE completed = 1 AND status = 'todo';
    UPDATE tasks SET completed = CASE WHEN status = 'done' THEN 1 ELSE 0 END;
  `)

  // Existing tasks get a synthetic creation event so their history is never
  // blank after an upgrade. The NOT EXISTS guard makes startup idempotent.
  connection.exec(`
    INSERT INTO task_events (task_id, action, created_at)
    SELECT tasks.id, 'created', tasks.created_at
    FROM tasks
    WHERE NOT EXISTS (
      SELECT 1 FROM task_events
      WHERE task_events.task_id = tasks.id AND task_events.action = 'created'
    );
  `)

  // Tracked files predating the event trail get the same synthesized creation
  // event, with the same idempotent guard.
  connection.exec(`
    INSERT INTO user_file_events (user_file_id, action, created_at)
    SELECT user_files.id, 'created', user_files.created_at
    FROM user_files
    WHERE NOT EXISTS (
      SELECT 1 FROM user_file_events
      WHERE user_file_events.user_file_id = user_files.id
        AND user_file_events.action = 'created'
    );
  `)

  // #235: single-store registry records for compact multi-option work items.
  // This lives inside the governed cases store, not a second JSON case home.
  connection.exec(`
    CREATE TABLE IF NOT EXISTS case_registry_records (
      case_id TEXT PRIMARY KEY,
      payload_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `)

  // Case Registry (v1.0): decision-only governance layer ahead of the Task Board.
  // Additive only; existing tables are neither rebuilt nor modified.
  connection.exec(`
    CREATE TABLE IF NOT EXISTS cases (
      case_id TEXT PRIMARY KEY CHECK(
        length(case_id) BETWEEN 8 AND 32
        AND instr(case_id, '-C-') BETWEEN 3 AND 9
        AND substr(case_id, 1, 1) GLOB '[A-Z]'
        AND NOT (substr(case_id, 1, instr(case_id, '-C-') - 1) GLOB '*[^A-Z0-9]*')
        AND length(substr(case_id, instr(case_id, '-C-') + 3)) >= 3
        AND NOT (substr(case_id, instr(case_id, '-C-') + 3) GLOB '*[^0-9]*')
      ),
      project_id TEXT NOT NULL CHECK(length(trim(project_id)) BETWEEN 1 AND 100),
      title TEXT NOT NULL CHECK(length(trim(title)) BETWEEN 1 AND 200),
      problem_statement TEXT NOT NULL CHECK(length(trim(problem_statement)) BETWEEN 1 AND 8000),
      status TEXT NOT NULL CHECK(status IN (
        'open','investigating','discussing','decision_ready',
        'decided','promoted','deferred','rejected','closed'
      )),
      recommendation_option_key TEXT,
      recommendation_rationale TEXT,
      recommended_by TEXT,
      recommended_at TEXT,
      selected_option_key TEXT,
      decision_rationale TEXT,
      decided_by TEXT,
      decided_at TEXT,
      decision_authorization_ref TEXT,
      decision_idempotency_key TEXT UNIQUE,
      version INTEGER NOT NULL DEFAULT 1 CHECK(version >= 1),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_cases_project_status
      ON cases(project_id, status, updated_at);

    CREATE TABLE IF NOT EXISTS case_options (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      case_id TEXT NOT NULL REFERENCES cases(case_id),
      option_key TEXT NOT NULL CHECK(length(trim(option_key)) BETWEEN 1 AND 32),
      title TEXT NOT NULL CHECK(length(trim(title)) BETWEEN 1 AND 200),
      summary TEXT NOT NULL CHECK(length(trim(summary)) BETWEEN 1 AND 4000),
      consequences_json TEXT NOT NULL DEFAULT '[]',
      risks_json TEXT NOT NULL DEFAULT '[]',
      prerequisites_json TEXT NOT NULL DEFAULT '[]',
      expected_task_count TEXT NOT NULL DEFAULT 'one'
        CHECK(expected_task_count IN ('none','one','multiple')),
      governance_mode TEXT NOT NULL DEFAULT 'standard_task_promotion'
        CHECK(governance_mode IN (
          'standard_task_promotion',
          'no_task_required',
          'requires_separate_governance_mechanism'
        )),
      created_at TEXT NOT NULL,
      deprecated_at TEXT,
      UNIQUE(case_id, option_key),
      CHECK(
        (governance_mode = 'no_task_required' AND expected_task_count = 'none')
        OR (governance_mode = 'standard_task_promotion' AND expected_task_count IN ('one','multiple'))
        OR (governance_mode = 'requires_separate_governance_mechanism')
      )
    );

    CREATE TABLE IF NOT EXISTS case_evidence (
      evidence_id TEXT PRIMARY KEY,
      case_id TEXT NOT NULL REFERENCES cases(case_id),
      source_type TEXT NOT NULL CHECK(source_type IN (
        'git_commit','workspace_file','test_run','command_output',
        'sqlite_query','audit_report','external_reference'
      )),
      source_repo TEXT NOT NULL DEFAULT '',
      source_ref TEXT NOT NULL CHECK(length(trim(source_ref)) BETWEEN 1 AND 500),
      summary TEXT NOT NULL CHECK(length(trim(summary)) BETWEEN 1 AND 4000),
      artifact_sha256 TEXT CHECK(
        artifact_sha256 IS NULL
        OR (length(artifact_sha256) = 64 AND NOT (artifact_sha256 GLOB '*[^0-9a-f]*'))
      ),
      hash_status TEXT NOT NULL CHECK(
        (hash_status IN ('verified','unverified_claimed') AND artifact_sha256 IS NOT NULL)
        OR (hash_status IN ('unhashed','not_applicable') AND artifact_sha256 IS NULL)
      ),
      authority_level TEXT NOT NULL DEFAULT 'informational' CHECK(authority_level = 'informational'),
      trust_note TEXT NOT NULL DEFAULT 'Byte identity is distinct from trustworthiness and does not grant execution or requirement authority.',
      observed_at TEXT NOT NULL,
      recorded_by TEXT NOT NULL CHECK(length(trim(recorded_by)) BETWEEN 1 AND 100),
      recorded_at TEXT NOT NULL,
      metadata_json TEXT NOT NULL DEFAULT '{}'
    );
    CREATE INDEX IF NOT EXISTS idx_case_evidence_case
      ON case_evidence(case_id, observed_at, evidence_id);

    CREATE TABLE IF NOT EXISTS case_discussion (
      entry_id TEXT PRIMARY KEY,
      case_id TEXT NOT NULL REFERENCES cases(case_id),
      author_id TEXT NOT NULL CHECK(length(trim(author_id)) BETWEEN 1 AND 100),
      author_role TEXT NOT NULL CHECK(author_role IN ('operator','assistant','reviewer','auditor','system')),
      entry_type TEXT NOT NULL CHECK(entry_type IN (
        'comment','finding','question','objection','recommendation','disposition_note'
      )),
      body TEXT NOT NULL CHECK(length(trim(body)) BETWEEN 1 AND 8000),
      evidence_refs_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_case_discussion_case
      ON case_discussion(case_id, created_at, entry_id);

    CREATE TABLE IF NOT EXISTS case_promotions (
      promotion_id TEXT PRIMARY KEY,
      batch_id TEXT NOT NULL,
      case_id TEXT NOT NULL REFERENCES cases(case_id),
      selected_option_key TEXT NOT NULL,
      task_index INTEGER NOT NULL CHECK(task_index >= 0),
      task_id INTEGER NOT NULL REFERENCES tasks(id),
      project_id TEXT NOT NULL,
      registration_mode TEXT NOT NULL CHECK(registration_mode IN (
        'current_generation_bootstrap','direct_unmanaged_task'
      )),
      fencing_generation INTEGER,
      bootstrap_event_id TEXT,
      authorization_ref TEXT NOT NULL CHECK(length(trim(authorization_ref)) >= 1),
      batch_idempotency_key TEXT NOT NULL CHECK(length(trim(batch_idempotency_key)) BETWEEN 1 AND 128),
      item_idempotency_key TEXT NOT NULL UNIQUE,
      request_sha256 TEXT NOT NULL CHECK(
        length(request_sha256) = 64 AND NOT (request_sha256 GLOB '*[^0-9a-f]*')
      ),
      promoted_by TEXT NOT NULL CHECK(length(trim(promoted_by)) >= 1),
      promoted_at TEXT NOT NULL,
      UNIQUE(batch_idempotency_key, task_index),
      UNIQUE(case_id, task_id)
    );
    CREATE INDEX IF NOT EXISTS idx_case_promotions_case
      ON case_promotions(case_id, task_index);
    CREATE INDEX IF NOT EXISTS idx_case_promotions_batch
      ON case_promotions(batch_idempotency_key, task_index);

    CREATE TABLE IF NOT EXISTS case_events (
      event_id TEXT PRIMARY KEY,
      case_id TEXT NOT NULL REFERENCES cases(case_id),
      event_type TEXT NOT NULL CHECK(event_type IN (
        'created','option_added','option_deprecated','evidence_added',
        'discussion_added','recommendation_set','status_changed',
        'decided','reopened','promotion_recorded','deferred','rejected','closed'
      )),
      from_status TEXT,
      to_status TEXT,
      actor_id TEXT NOT NULL,
      actor_role TEXT NOT NULL,
      authorization_ref TEXT,
      idempotency_key TEXT UNIQUE,
      payload_json TEXT NOT NULL DEFAULT '{}',
      occurred_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_case_events_case
      ON case_events(case_id, occurred_at, event_id);

    CREATE TRIGGER IF NOT EXISTS trg_case_options_no_delete
      BEFORE DELETE ON case_options
      BEGIN
        SELECT RAISE(ABORT, 'case options cannot be deleted');
      END;
    CREATE TRIGGER IF NOT EXISTS trg_case_options_freeze_insert
      BEFORE INSERT ON case_options
      WHEN (SELECT status FROM cases WHERE case_id = NEW.case_id) IN ('decided','promoted','closed')
        OR EXISTS(SELECT 1 FROM case_promotions WHERE case_id = NEW.case_id)
      BEGIN
        SELECT RAISE(ABORT, 'case options are frozen in current lifecycle state');
      END;
    CREATE TRIGGER IF NOT EXISTS trg_case_options_freeze_update
      BEFORE UPDATE ON case_options
      WHEN (SELECT status FROM cases WHERE case_id = NEW.case_id) IN ('decided','promoted','closed')
        OR (SELECT status FROM cases WHERE case_id = OLD.case_id) IN ('decided','promoted','closed')
        OR EXISTS(SELECT 1 FROM case_promotions WHERE case_id = NEW.case_id OR case_id = OLD.case_id)
      BEGIN
        SELECT RAISE(ABORT, 'case options are frozen in current lifecycle state');
      END;

    CREATE TRIGGER IF NOT EXISTS trg_cases_promoted_decision_immutable
      BEFORE UPDATE ON cases
      WHEN EXISTS(SELECT 1 FROM case_promotions WHERE case_id = OLD.case_id)
        AND (
          NEW.case_id IS NOT OLD.case_id
          OR NEW.project_id IS NOT OLD.project_id
          OR NEW.selected_option_key IS NOT OLD.selected_option_key
          OR NEW.decision_rationale IS NOT OLD.decision_rationale
          OR NEW.decided_by IS NOT OLD.decided_by
          OR NEW.decided_at IS NOT OLD.decided_at
          OR NEW.decision_authorization_ref IS NOT OLD.decision_authorization_ref
          OR NEW.decision_idempotency_key IS NOT OLD.decision_idempotency_key
        )
      BEGIN
        SELECT RAISE(ABORT, 'promoted case decision is permanently immutable');
      END;
    CREATE TRIGGER IF NOT EXISTS trg_cases_promoted_no_delete
      BEFORE DELETE ON cases
      WHEN EXISTS(SELECT 1 FROM case_promotions WHERE case_id = OLD.case_id)
      BEGIN
        SELECT RAISE(ABORT, 'promoted cases cannot be deleted');
      END;

    CREATE TRIGGER IF NOT EXISTS trg_case_evidence_no_update
      BEFORE UPDATE ON case_evidence
      BEGIN SELECT RAISE(ABORT, 'case evidence records are append-only'); END;
    CREATE TRIGGER IF NOT EXISTS trg_case_evidence_no_delete
      BEFORE DELETE ON case_evidence
      BEGIN SELECT RAISE(ABORT, 'case evidence records are append-only'); END;

    CREATE TRIGGER IF NOT EXISTS trg_case_discussion_no_update
      BEFORE UPDATE ON case_discussion
      BEGIN SELECT RAISE(ABORT, 'case discussion records are append-only'); END;
    CREATE TRIGGER IF NOT EXISTS trg_case_discussion_no_delete
      BEFORE DELETE ON case_discussion
      BEGIN SELECT RAISE(ABORT, 'case discussion records are append-only'); END;

    CREATE TRIGGER IF NOT EXISTS trg_case_promotions_no_update
      BEFORE UPDATE ON case_promotions
      BEGIN SELECT RAISE(ABORT, 'case promotion records are append-only'); END;
    CREATE TRIGGER IF NOT EXISTS trg_case_promotions_no_delete
      BEFORE DELETE ON case_promotions
      BEGIN SELECT RAISE(ABORT, 'case promotion records are append-only'); END;

    CREATE TRIGGER IF NOT EXISTS trg_case_events_no_update
      BEFORE UPDATE ON case_events
      BEGIN SELECT RAISE(ABORT, 'case events are append-only'); END;
    CREATE TRIGGER IF NOT EXISTS trg_case_events_no_delete
      BEFORE DELETE ON case_events
      BEGIN SELECT RAISE(ABORT, 'case events are append-only'); END;
  `)

  // Bidirectional case/task lifecycle provenance. These records describe
  // relationships and conversions; they never grant execution authority and
  // never replace the governed case_promotions ledger.
  connection.exec(`
    CREATE TABLE IF NOT EXISTS case_task_links (
      link_id TEXT PRIMARY KEY,
      case_id TEXT NOT NULL REFERENCES cases(case_id) ON DELETE RESTRICT,
      task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
      direction TEXT NOT NULL CHECK(direction IN ('case_to_task','task_to_case')),
      relation_type TEXT NOT NULL CHECK(relation_type IN (
        'implementation','prerequisite','follow_up','planning','supporting',
        'parent_task','child_task','context_only','task_demoted_to_case'
      )),
      provenance_kind TEXT NOT NULL CHECK(provenance_kind IN ('contemporaneous','retrospective')),
      case_project_id TEXT NOT NULL,
      task_project TEXT NOT NULL,
      case_version INTEGER NOT NULL CHECK(case_version >= 1),
      selected_option_key TEXT,
      decision_authorization_ref TEXT,
      recording_authorization_ref TEXT NOT NULL CHECK(length(trim(recording_authorization_ref)) BETWEEN 1 AND 500),
      evidence_refs_json TEXT NOT NULL CHECK(json_valid(evidence_refs_json)),
      evidence_sha256 TEXT NOT NULL CHECK(length(evidence_sha256) = 64 AND NOT (evidence_sha256 GLOB '*[^0-9a-f]*')),
      request_sha256 TEXT NOT NULL CHECK(length(request_sha256) = 64 AND NOT (request_sha256 GLOB '*[^0-9a-f]*')),
      recorded_by TEXT NOT NULL CHECK(length(trim(recorded_by)) BETWEEN 1 AND 100),
      recorded_at TEXT NOT NULL,
      idempotency_key TEXT NOT NULL UNIQUE CHECK(length(trim(idempotency_key)) BETWEEN 1 AND 128),
      CHECK(case_project_id = task_project),
      UNIQUE(case_id, task_id, direction, relation_type)
    );
    CREATE INDEX IF NOT EXISTS idx_case_task_links_case
      ON case_task_links(case_id, recorded_at, link_id);
    CREATE INDEX IF NOT EXISTS idx_case_task_links_task
      ON case_task_links(task_id, recorded_at, link_id);

    CREATE TABLE IF NOT EXISTS case_task_link_events (
      event_id TEXT PRIMARY KEY,
      link_id TEXT NOT NULL REFERENCES case_task_links(link_id) ON DELETE RESTRICT,
      event_type TEXT NOT NULL CHECK(event_type IN ('asserted','confirmed','disputed','revoked','superseded')),
      actor_id TEXT NOT NULL CHECK(length(trim(actor_id)) BETWEEN 1 AND 100),
      actor_role TEXT NOT NULL CHECK(actor_role IN ('operator','assistant','reviewer','auditor','system')),
      authorization_ref TEXT NOT NULL CHECK(length(trim(authorization_ref)) BETWEEN 1 AND 500),
      idempotency_key TEXT NOT NULL UNIQUE CHECK(length(trim(idempotency_key)) BETWEEN 1 AND 128),
      payload_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(payload_json)),
      previous_event_sha256 TEXT CHECK(previous_event_sha256 IS NULL OR (length(previous_event_sha256) = 64 AND NOT (previous_event_sha256 GLOB '*[^0-9a-f]*'))),
      event_sha256 TEXT NOT NULL CHECK(length(event_sha256) = 64 AND NOT (event_sha256 GLOB '*[^0-9a-f]*')),
      occurred_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_case_task_link_events_link
      ON case_task_link_events(link_id, occurred_at, event_id);
    CREATE TRIGGER IF NOT EXISTS trg_case_task_links_no_update
      BEFORE UPDATE ON case_task_links
      BEGIN SELECT RAISE(ABORT, 'case task links are append-only'); END;
    CREATE TRIGGER IF NOT EXISTS trg_case_task_links_no_delete
      BEFORE DELETE ON case_task_links
      BEGIN SELECT RAISE(ABORT, 'case task links are append-only'); END;
    CREATE TRIGGER IF NOT EXISTS trg_case_task_link_events_no_update
      BEFORE UPDATE ON case_task_link_events
      BEGIN SELECT RAISE(ABORT, 'case task link events are append-only'); END;
    CREATE TRIGGER IF NOT EXISTS trg_case_task_link_events_no_delete
      BEFORE DELETE ON case_task_link_events
      BEGIN SELECT RAISE(ABORT, 'case task link events are append-only'); END;
  `)
}
