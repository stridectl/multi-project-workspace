// Objective: Cover the scan-mcp CLI's scan/list/check commands against a
// real temporary database, including discovery through a fake `opencode` on
// PATH (no network) and the exit codes for drift and unavailable discovery.
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createDatabase } from '../apps/api/src/database.js'

const ROOT_DIR = resolve(fileURLToPath(new URL('..', import.meta.url)))
const CLI = resolve(ROOT_DIR, 'scripts/scan-mcp.mjs')

// Stand-in for `opencode api get /api/mcp|...`: answers from a JSON file of
// route -> body, or exits non-zero to simulate an unavailable service. The
// cwd it is launched in is appended to FAKE_OPENCODE_CWD_LOG.
const FAKE_OPENCODE = `#!/usr/bin/env node
const fs = require('node:fs')
const responses = JSON.parse(fs.readFileSync(process.env.FAKE_OPENCODE_RESPONSES, 'utf8'))
const apiPath = process.argv[4]
const entry = responses[apiPath] ?? responses['*']
if (!entry) {
  console.error('fake opencode: no response for ' + apiPath)
  process.exit(9)
}
if (entry.exit) {
  if (entry.stderr) console.error(entry.stderr)
  process.exit(entry.exit)
}
const payload = entry.body !== undefined ? entry.body : entry
process.stdout.write(typeof payload === 'string' ? payload : JSON.stringify(payload))
if (process.env.FAKE_OPENCODE_CWD_LOG) {
  fs.appendFileSync(process.env.FAKE_OPENCODE_CWD_LOG, process.cwd() + String.fromCharCode(10))
}
`

const EMPTY = {
  '/api/mcp': { data: [] },
  '/api/mcp/resource': { data: { resources: [], templates: [] } }
}

const server = (name, overrides = {}) => ({
  name,
  title: name.toUpperCase(),
  integrationID: `io.${name}`,
  status: { status: 'connected' },
  ...overrides
})

const resource = (serverName, uri, overrides = {}) => ({
  server: serverName,
  uri,
  name: uri.split('/').pop(),
  description: '',
  mimeType: 'text/plain',
  ...overrides
})

const template = (serverName, uriTemplate, overrides = {}) => ({
  server: serverName,
  uriTemplate,
  name: uriTemplate,
  description: '',
  mimeType: 'application/json',
  ...overrides
})

const catalog = (servers, resources = [], templates = []) => ({
  '/api/mcp': { data: servers },
  '/api/mcp/resource': { data: { resources, templates } }
})

function withWorkspace(t, run) {
  const dir = mkdtempSync(join(tmpdir(), 'scan-mcp-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const binDir = join(dir, 'bin')
  const database = join(dir, 'nested', 'workspace.sqlite')
  const responsesPath = join(dir, 'responses.json')
  const cwdLog = join(dir, 'cwd.log')
  mkdirSync(binDir, { recursive: true })
  writeFileSync(join(binDir, 'opencode'), FAKE_OPENCODE, { mode: 0o755 })

  const workspace = {
    database,
    cwdLog,

    run(args, { responses = EMPTY, cwd = ROOT_DIR, withDatabase = true } = {}) {
      writeFileSync(responsesPath, JSON.stringify(responses))
      // The script reads the command from argv[0], so the database flag goes
      // after it.
      const [command, ...rest] = args
      const argv = withDatabase
        ? [command, '--database', database, ...rest]
        : args
      return spawnSync(process.execPath, [CLI, ...argv], {
        cwd,
        encoding: 'utf8',
        timeout: 30_000,
        env: {
          ...process.env,
          PATH: `${binDir}${delimiter}${process.env.PATH}`,
          FAKE_OPENCODE_RESPONSES: responsesPath,
          FAKE_OPENCODE_CWD_LOG: cwdLog
        }
      })
    },

    // The CLI closes its own connection, so assertions open a fresh one.
    withDatabase(fn) {
      const database_ = createDatabase(database)
      try {
        return fn(database_)
      } finally {
        database_.close()
      }
    }
  }

  return run(workspace)
}

describe('scan-mcp scan', () => {
  test('inserts discovered servers and resources and reports the tally', (t) => {
    withWorkspace(t, (w) => {
      const result = w.run(['scan'], {
        responses: catalog(
          [server('alpha'), server('zeta', { status: { status: 'needs_auth', error: 'token expired' } })],
          [resource('alpha', 'alpha://readme'), resource('zeta', 'zeta://docs', { mimeType: 'text/markdown' })],
          [template('alpha', 'alpha://files/{id}')]
        )
      })

      assert.equal(result.status, 0)
      assert.equal(
        result.stdout,
        'Scanned MCP: 2 servers, 3 resources (2 servers upserted, 3 resources upserted).\n'
      )
      assert.equal(result.stderr, '')

      w.withDatabase((db) => {
        assert.deepEqual(
          db.listMcpServers().map((entry) => [entry.name, entry.status, entry.title, entry.integrationId]),
          [
            ['alpha', 'connected', 'ALPHA', 'io.alpha'],
            ['zeta', 'needs_auth', 'ZETA', 'io.zeta']
          ]
        )
        assert.equal(db.listMcpServers()[1].statusError, 'token expired')

        assert.deepEqual(
          db.listMcpResources()
            .map((entry) => [entry.server, entry.uri, entry.mimeType, entry.isTemplate ? 'template' : 'resource'])
            .sort(),
          [
            ['alpha', 'alpha://files/{id}', 'application/json', 'template'],
            ['alpha', 'alpha://readme', 'text/plain', 'resource'],
            ['zeta', 'zeta://docs', 'text/markdown', 'resource']
          ]
        )
      })
    })
  })

  test('a repeat scan upserts nothing and keeps entries the scan no longer reports', (t) => {
    withWorkspace(t, (w) => {
      w.run(['scan'], {
        responses: catalog([server('alpha')], [resource('alpha', 'alpha://one'), resource('alpha', 'alpha://two')])
      })
      const two = w.withDatabase((db) => db.listMcpResources().find((entry) => entry.uri === 'alpha://two'))

      const second = w.run(['scan'], { responses: catalog([server('alpha')], [resource('alpha', 'alpha://one')]) })

      assert.equal(second.status, 0)
      assert.equal(
        second.stdout,
        'Scanned MCP: 1 servers, 1 resources (0 servers upserted, 0 resources upserted).\n'
      )

      const after = w.withDatabase((db) => db.listMcpResources())
      assert.equal(after.length, 2, 'a resource missing from the new scan must keep its row')
      assert.equal(after.find((entry) => entry.uri === 'alpha://two').lastSeenAt, two.lastSeenAt)
    })
  })

  test('a changed server is updated in place and new resources are added', (t) => {
    withWorkspace(t, (w) => {
      w.run(['scan'], {
        responses: catalog([server('alpha', { status: { status: 'needs_auth' } })], [resource('alpha', 'alpha://one')])
      })

      const second = w.run(['scan'], {
        responses: catalog(
          [server('alpha', { title: 'Alpha One', status: { status: 'connected' } })],
          [resource('alpha', 'alpha://one'), resource('alpha', 'alpha://two')]
        )
      })

      assert.equal(second.status, 0)
      assert.match(second.stdout, /1 servers upserted, 1 resources upserted/)

      w.withDatabase((db) => {
        const servers = db.listMcpServers()
        assert.equal(servers.length, 1)
        assert.equal(servers[0].title, 'Alpha One')
        assert.equal(servers[0].status, 'connected')
        assert.equal(db.listMcpResources().length, 2)
      })
    })
  })

  test('scan --quiet writes nothing but still records the catalog', (t) => {
    withWorkspace(t, (w) => {
      const result = w.run(['scan', '--quiet'], {
        responses: catalog([server('alpha')], [resource('alpha', 'alpha://one')])
      })

      assert.equal(result.status, 0)
      assert.equal(result.stdout, '')
      assert.equal(result.stderr, '')
      assert.equal(w.withDatabase((db) => db.listMcpServers().length), 1)
      assert.equal(w.withDatabase((db) => db.listMcpResources().length), 1)
    })
  })
})

describe('scan-mcp list', () => {
  test('prints server rows then resource rows, marking templates, with a Total on stderr', (t) => {
    withWorkspace(t, (w) => {
      w.run(['scan'], {
        responses: catalog(
          [server('zeta'), server('alpha', { status: { status: 'needs_auth' } })],
          [resource('alpha', 'alpha://readme')],
          [template('alpha', 'alpha://files/{id}')]
        )
      })
      const servers = w.withDatabase((db) => db.listMcpServers())
      const resources = w.withDatabase((db) => db.listMcpResources())

      const result = w.run(['list'])

      assert.equal(result.status, 0)
      assert.equal(
        result.stdout,
        [
          `alpha | needs_auth | ALPHA | io.alpha | ${servers[0].lastSeenAt}`,
          `zeta | connected | ZETA | io.zeta | ${servers[1].lastSeenAt}`,
          `alpha | template | alpha://files/{id} | alpha://files/{id} | application/json | ${resources[0].lastSeenAt}`,
          `alpha | resource | alpha://readme | readme | text/plain | ${resources[1].lastSeenAt}`
        ].join('\n') + '\n'
      )
      assert.equal(result.stderr, 'Total: 2 MCP servers, 2 MCP resources.\n')
    })
  })

  test('list --quiet drops only the Total', (t) => {
    withWorkspace(t, (w) => {
      w.run(['scan'], { responses: catalog([server('alpha')], [resource('alpha', 'alpha://one')]) })

      const listed = w.run(['list'])
      const quiet = w.run(['list', '--quiet'])

      assert.equal(listed.status, 0)
      assert.equal(quiet.status, 0)
      assert.equal(quiet.stdout, listed.stdout)
      assert.equal(quiet.stderr, '')
      assert.equal(listed.stderr, 'Total: 1 MCP servers, 1 MCP resources.\n')
    })
  })
})

describe('scan-mcp check', () => {
  test('reports success when every discovered entry is tracked', (t) => {
    withWorkspace(t, (w) => {
      const responses = catalog(
        [server('alpha'), server('zeta')],
        [resource('alpha', 'alpha://one')],
        [template('zeta', 'zeta://pages/{id}')]
      )
      w.run(['scan'], { responses })

      const checked = w.run(['check'], { responses })

      assert.equal(checked.status, 0)
      assert.equal(checked.stdout, 'MCP: all 2 servers and 2 resources are tracked.\n')
      assert.equal(checked.stderr, '')
    })
  })

  test('exits 1 and lists every discovered entry the database does not track', (t) => {
    withWorkspace(t, (w) => {
      w.run(['scan'], {
        responses: catalog([server('alpha')], [resource('alpha', 'alpha://one')])
      })

      const checked = w.run(['check'], {
        responses: catalog(
          [server('alpha'), server('zeta')],
          [resource('alpha', 'alpha://one'), resource('alpha', 'alpha://two'), resource('zeta', 'zeta://one')]
        )
      })

      assert.equal(checked.status, 1)
      assert.equal(
        checked.stdout,
        'Missing tracked MCP entries:\n' +
          '  server zeta\n' +
          '  resource alpha alpha://two\n' +
          '  resource zeta zeta://one\n'
      )
      assert.equal(checked.stderr, '')
    })
  })
})

describe('scan-mcp failures', () => {
  test('a failing discovery exits 1 and leaves the database untouched', (t) => {
    withWorkspace(t, (w) => {
      const result = w.run(['scan'], {
        responses: { '/api/mcp': { exit: 3, stderr: 'opencode service unavailable' } }
      })

      assert.equal(result.status, 1)
      assert.equal(result.stdout, '')
      assert.match(result.stderr, /MCP discovery failed:.*opencode service unavailable/s)
      assert.equal(w.withDatabase((db) => db.listMcpServers().length), 0)
      assert.equal(w.withDatabase((db) => db.listMcpResources().length), 0)
    })
  })

  test('discovery that is not JSON exits 1 with the parse error', (t) => {
    withWorkspace(t, (w) => {
      const result = w.run(['scan'], {
        responses: { '/api/mcp': { body: '<html>service down</html>' } }
      })

      assert.equal(result.status, 1)
      assert.equal(result.stdout, '')
      assert.match(result.stderr, /Could not parse \/api\/mcp output/)
    })
  })

  test('an unknown command and a valueless --database exit 2 with usage on stderr', (t) => {
    withWorkspace(t, (w) => {
      const unknown = w.run(['frobnicate'])
      assert.equal(unknown.status, 2)
      assert.equal(unknown.stdout, '')
      assert.equal(
        unknown.stderr,
        'Usage: scan-mcp.mjs [scan|list|check] [--database PATH] [--quiet]\n'
      )

      const missingValue = w.run(['scan', '--database'], { withDatabase: false })
      assert.equal(missingValue.status, 2)
      assert.equal(missingValue.stdout, '')
      assert.equal(missingValue.stderr, '--database requires a path.\n')
    })
  })

  test('discovery always runs from the repository root, whatever cwd the CLI was given', (t) => {
    withWorkspace(t, (w) => {
      const elsewhere = mkdtempSync(join(tmpdir(), 'scan-mcp-cwd-'))
      t.after(() => rmSync(elsewhere, { recursive: true, force: true }))

      const scanned = w.run(['scan'], { cwd: elsewhere, responses: catalog([server('alpha')]) })

      assert.equal(scanned.status, 0)
      assert.deepEqual(readFileSync(w.cwdLog, 'utf8').trim().split('\n'), [ROOT_DIR, ROOT_DIR])
    })
  })
})