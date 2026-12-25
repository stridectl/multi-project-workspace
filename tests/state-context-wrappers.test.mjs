import assert from 'node:assert/strict'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const CLI = join(ROOT, 'scripts', 'swarm-cli.sh')
const HELPER = join(ROOT, 'scripts', 'swarm-state-context.sh')

function stubDir(body) {
  const dir = mkdtempSync(join(tmpdir(), 'state-context-shell-'))
  const stub = join(dir, 'swarm')
  writeFileSync(stub, '#!/bin/sh\n' + body + '\n')
  chmodSync(stub, 0o755)
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

function runShell(source, env = {}) {
  return spawnSync('sh', ['-c', source], {
    encoding: 'utf8',
    env: { ...process.env, ...env }
  })
}

const VALID = [
  "SWARM_CTX_SCHEMA='1'",
  "SWARM_CTX_LAYOUT='canonical'",
  "SWARM_CTX_GENERATION='2'",
  "SWARM_CTX_SOURCE='unit-env'",
  "SWARM_CTX_ALIAS_USED='0'",
  "SWARM_CTX_SYSTEMD='1'",
  "SWARM_CTX_AUTHORITY='identified'",
  "SWARM_CTX_CAN_PROCEED='1'",
  "SWARM_CTX_REQUIRED_ACTION=''",
  "SWARM_CTX_DIAGNOSTIC_CODES='state_shadow_present'"
].join('\n')

test('swarm CLI exposes state-context', () => {
  const result = spawnSync(CLI, ['state-context', '--json'], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  const payload = JSON.parse(result.stdout)
  assert.equal(typeof payload.root, 'string')
  assert.equal(typeof payload.paths, 'object')
})

test('shell wrapper assigns the allowlisted scalars', () => {
  const stub = stubDir(`cat <<'OUT'\n${VALID}\nOUT`)
  try {
    const result = runShell(
      `. "$HELPER"\nswarm_state_context_load || exit 1\nprintf '%s/%s/%s\\n' "$SWARM_CTX_SCHEMA" "$SWARM_CTX_LAYOUT" "$SWARM_CTX_AUTHORITY"`,
      { PATH: `${stub.dir}:${process.env.PATH}`, HELPER }
    )
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout.trim(), '1/canonical/identified')
  } finally { stub.cleanup() }
})

test('failed producer leaves no context and returns non-zero', () => {
  const stub = stubDir('exit 3')
  try {
    const result = runShell(
      `. "$HELPER"\nswarm_state_context_load && exit 0\n[ -z "\${SWARM_CTX_SCHEMA:-}" ] && exit 7\nexit 1`,
      { PATH: `${stub.dir}:${process.env.PATH}`, HELPER }
    )
    assert.equal(result.status, 7, result.stderr)
  } finally { stub.cleanup() }
})

test('empty output is rejected', () => {
  const stub = stubDir('exit 0')
  try {
    const result = runShell(
      `. "$HELPER"\nswarm_state_context_load && exit 0\nexit 9`,
      { PATH: `${stub.dir}:${process.env.PATH}`, HELPER }
    )
    assert.equal(result.status, 9, result.stderr)
  } finally { stub.cleanup() }
})

test('quote breakout never reaches eval', () => {
  const marker = join(tmpdir(), 'state-context-pwn-' + process.pid)
  const stub = stubDir(`printf "%s\\n" "SWARM_CTX_SCHEMA='1'" "SWARM_CTX_LAYOUT='x'; touch ${marker}; #'"`)
  try {
    const result = runShell(
      `. "$HELPER"\nswarm_state_context_load && exit 0\nexit 5`,
      { PATH: `${stub.dir}:${process.env.PATH}`, HELPER }
    )
    assert.equal(result.status, 5, result.stderr)
    assert.equal(existsSync(marker), false)
  } finally { stub.cleanup() }
})

test('unknown variable is rejected', () => {
  const stub = stubDir(`printf "%s\\n" "SWARM_CTX_SCHEMA='1'" "EVIL='1'"`)
  try {
    const result = runShell(
      `. "$HELPER"\nswarm_state_context_load && exit 0\nexit 6`,
      { PATH: `${stub.dir}:${process.env.PATH}`, HELPER }
    )
    assert.equal(result.status, 6, result.stderr)
  } finally { stub.cleanup() }
})

test('invalid enum is rejected', () => {
  const stub = stubDir(`printf "%s\\n" "SWARM_CTX_SCHEMA='1'" "SWARM_CTX_LAYOUT='bogus'"`)
  try {
    const result = runShell(
      `. "$HELPER"\nswarm_state_context_load && exit 0\nexit 4`,
      { PATH: `${stub.dir}:${process.env.PATH}`, HELPER }
    )
    assert.equal(result.status, 4, result.stderr)
  } finally { stub.cleanup() }
})

test('path getter returns a single validated value', () => {
  const stub = stubDir(`printf '%s\\n' '/state/active/queue'`)
  try {
    const result = runShell(
      `. "$HELPER"\nswarm_state_context_get queueActive`,
      { PATH: `${stub.dir}:${process.env.PATH}`, HELPER }
    )
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout.trim(), '/state/active/queue')
  } finally { stub.cleanup() }
})
