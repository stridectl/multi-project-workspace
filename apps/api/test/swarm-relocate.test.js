import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { relocatePath } from '../../../scripts/swarm-relocate.mjs'

test('WFL-313 (#311): swarm relocate dry-run scans refs and --apply moves, rewrites, and verifies', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-relocate-'))
  try {
    fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true })
    fs.writeFileSync(path.join(tmpDir, 'src/old-mod.js'), 'export const x = 1\n', 'utf8')
    fs.writeFileSync(
      path.join(tmpDir, 'README.md'),
      'See src/old-mod.js for details.\n',
      'utf8'
    )

    // Dry-run does not mutate
    const dry = relocatePath({
      rootDir: tmpDir,
      fromPath: 'src/old-mod.js',
      toPath: 'lib/new-mod.js',
      apply: false,
    })
    assert.equal(dry.ok, true)
    assert.equal(dry.mode, 'dry-run')
    assert.equal(dry.refsFound.length, 1)
    assert.equal(fs.existsSync(path.join(tmpDir, 'src/old-mod.js')), true)

    // Apply moves, rewrites, and verifies 0 remaining old refs
    const applied = relocatePath({
      rootDir: tmpDir,
      fromPath: 'src/old-mod.js',
      toPath: 'lib/new-mod.js',
      apply: true,
    })
    assert.equal(applied.ok, true)
    assert.equal(applied.moved, true)
    assert.equal(applied.verified, true)
    assert.deepEqual(applied.rewrittenFiles, ['README.md'])
    assert.equal(applied.remainingOldRefs.length, 0)
    assert.match(fs.readFileSync(path.join(tmpDir, 'README.md'), 'utf8'), /lib\/new-mod\.js/)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
