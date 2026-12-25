import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import {
  createSelfCheckPlan,
  resolveSelfCheckStep,
  SELF_CHECK_AI_DOCTOR,
  SELF_CHECK_SYSTEMD,
  SELF_CHECK_REVIEW_AGENTS
} from '../scripts/self-check-routing.mjs'

test('offline AI Doctor receives --strict and --offline', () => {
  assert.deepEqual(
    resolveSelfCheckStep([SELF_CHECK_AI_DOCTOR, '--strict'], { offline: true }),
    {
      script: SELF_CHECK_AI_DOCTOR,
      args: ['--strict', '--offline'],
      providerProbes: false
    }
  )
})

test('non-offline AI Doctor receives --strict without --offline', () => {
  assert.deepEqual(
    resolveSelfCheckStep([SELF_CHECK_AI_DOCTOR, '--strict'], { offline: false }),
    {
      script: SELF_CHECK_AI_DOCTOR,
      args: ['--strict'],
      providerProbes: true
    }
  )
})

test('systemd checker resolves to itself with no arguments', () => {
  assert.deepEqual(
    resolveSelfCheckStep([SELF_CHECK_SYSTEMD], { offline: true }),
    {
      script: SELF_CHECK_SYSTEMD,
      args: [],
      providerProbes: false
    }
  )
})

test('systemd checker never resolves to AI Doctor', () => {
  const resolved = resolveSelfCheckStep([SELF_CHECK_SYSTEMD])
  assert.notEqual(resolved.script, SELF_CHECK_AI_DOCTOR)
  assert.equal(resolved.script, SELF_CHECK_SYSTEMD)
})

test('review-agent checker resolves with no args and no provider probes', () => {
  assert.deepEqual(
    resolveSelfCheckStep([SELF_CHECK_REVIEW_AGENTS], { offline: true }),
    {
      script: SELF_CHECK_REVIEW_AGENTS,
      args: [],
      providerProbes: false
    }
  )
})

test('no resolved self-check step can perform provider probes in offline mode', () => {
  const resolvedSteps = createSelfCheckPlan().map((step) =>
    resolveSelfCheckStep(step, { offline: true })
  )
  assert.ok(resolvedSteps.length > 0)
  assert.ok(resolvedSteps.every((step) => step.providerProbes === false))
  const doctor = resolvedSteps.filter((step) => step.script === SELF_CHECK_AI_DOCTOR)
  assert.equal(doctor.length, 1)
  assert.ok(doctor[0].args.includes('--offline'))
})

test('self-check plan contains exactly one AI Doctor and one systemd checker', () => {
  const plan = createSelfCheckPlan()
  assert.equal(plan.filter(([name]) => name === SELF_CHECK_AI_DOCTOR).length, 1)
  assert.equal(plan.filter(([name]) => name === SELF_CHECK_SYSTEMD).length, 1)
  assert.equal(plan.filter(([name]) => name === SELF_CHECK_REVIEW_AGENTS).length, 1)
})

test('systemd drift checker fails when an installed unit differs from repository source', () => {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const commonGitDir = spawnSync('git', [
    '-C', repoRoot, 'rev-parse', '--path-format=absolute', '--git-common-dir'
  ], { encoding: 'utf8' }).stdout.trim()
  const workspaceRoot = commonGitDir ? resolve(dirname(commonGitDir), '..') : resolve(repoRoot, '..')
  const repoSystemdDir = resolve(workspaceRoot, 'entry', 'systemd')
  const unitNames = readdirSync(repoSystemdDir).filter((name) => name.endsWith('.service') || name.endsWith('.timer'))
  assert.ok(unitNames.length > 0, 'repository must contain at least one service or timer unit')

  const home = mkdtempSync(join(tmpdir(), 'self-check-systemd-drift-'))
  const installedDir = join(home, '.config', 'systemd', 'user')
  mkdirSync(installedDir, { recursive: true })

  for (const name of unitNames) {
    writeFileSync(join(installedDir, name), readFileSync(join(repoSystemdDir, name)))
  }
  const driftedName = unitNames[0]
  writeFileSync(join(installedDir, driftedName), readFileSync(join(installedDir, driftedName), 'utf8') + '\n# intentional test drift\n')

  const result = spawnSync(process.execPath, ['scripts/check-systemd-units.mjs'], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: { ...process.env, HOME: home }
  })

  try {
    assert.equal(result.status, 1, result.stdout + result.stderr)
    assert.match(result.stdout, /systemd unit drift/)
    assert.ok(result.stdout.includes('drifted/missing unit(s)'))
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
