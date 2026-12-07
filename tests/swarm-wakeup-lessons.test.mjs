import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const CLI_PATH = fileURLToPath(new URL('../scripts/swarm-cli.sh', import.meta.url))

function runWakeup({ canonicalLessons, legacyLessons }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-wakeup-lessons-'))
  const home = path.join(root, 'home')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(root, 'sessions'), { recursive: true })
  fs.writeFileSync(path.join(root, 'sessions', 'swarm-sessions.json'), JSON.stringify({ sessions: [], pools: {} }))

  if (canonicalLessons !== undefined) {
    const dir = path.join(root, 'active', 'lessons')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'lesson-register.json'), JSON.stringify({ lessons: canonicalLessons }))
  }
  if (legacyLessons !== undefined) {
    const dir = path.join(root, 'lessons')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'lesson-register.json'), JSON.stringify({ lessons: legacyLessons }))
  }

  try {
    return execFileSync('bash', [CLI_PATH, 'wakeup'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: home,
        SWARM_STATE_DIR: root,
        SWARM_STATE_LAYOUT: 'legacy',
        SWARM_WORKSPACE_ROOT: root,
      },
    })
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

test('swarm wakeup prefers active lessons when the configured layout is legacy', () => {
  const out = runWakeup({
    canonicalLessons: { 'LES-CANONICAL-1': {}, 'LES-CANONICAL-2': {} },
    legacyLessons: { 'LES-LEGACY-ONLY': {} },
  })
  assert.match(out, /lessons_total: 2 latest: LES-CANONICAL-1, LES-CANONICAL-2/)
  assert.doesNotMatch(out, /LES-LEGACY-ONLY/)
})

test('swarm wakeup falls back to the configured lessons register when active is absent', () => {
  const out = runWakeup({ legacyLessons: { 'LES-LEGACY-ONLY': {} } })
  assert.match(out, /lessons_total: 1 latest: LES-LEGACY-ONLY/)
})
