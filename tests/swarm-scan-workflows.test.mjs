// Focused unit/CLI coverage for scripts/swarm-scan-workflows.mjs: candidate
// inventory, portability scoring, duplicate grouping, the AI-review threshold,
// depth/size guards, and the --json/--out/human CLI surfaces. All scans run
// against temp dirs; no network and no real ~/Code access.
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { scanWorkspaceWorkflows } from '../scripts/swarm-scan-workflows.mjs'

const ROOT_DIR = resolve(fileURLToPath(new URL('..', import.meta.url)))
const CLI = resolve(ROOT_DIR, 'scripts/swarm-scan-workflows.mjs')

const tempWorkspace = (t, build) => {
  const root = mkdtempSync(join(tmpdir(), 'swarm-scan-workflows-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  build(root)
  return root
}

const write = (root, relPath, content = '') => {
  const full = join(root, relPath)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, content)
  return full
}

// The scanner's public result carries per-file detail only for items that are
// flagged for AI review or listed as portable, so lookups go through those lists.
const entryAt = (report, relPath, repo) =>
  report.criticalForAi.find((i) => i.repo === repo && i.relPath === relPath)
  ?? report.topPortable.find((i) => i.repo === repo && i.relPath === relPath)

const runCli = (root, args = []) => spawnSync(
  process.execPath,
  [CLI, '--root', root, ...args],
  { encoding: 'utf8', timeout: 30_000 }
)

const fixture = (root) => {
  // repo-a: a portable script, a plain script, and paths that must not be inventoried.
  write(root, 'repo-a/Makefile', 'all:\n\techo hi\n')
  write(root, 'repo-a/scripts/hello.sh', '#!/usr/bin/env bash\necho hello\n')
  write(root, 'repo-a/scripts/report.mjs', '#!/usr/bin/env node\nprocess.env.CI\nnode --json\nconsole.log(1)\n')
  write(root, 'repo-a/node_modules/dep.sh', '#!/bin/sh\necho dep\n')
  write(root, 'repo-a/dist/built.sh', '#!/bin/sh\necho built\n')
  write(root, 'repo-a/.hidden/secret.sh', '#!/bin/sh\necho secret\n')
  // repo-b: a GitHub CI workflow and a Python script with a hardcoded path.
  write(root, 'repo-b/.github/workflows/build.yml', 'name: ci\non: push\njobs: {}\n')
  write(root, 'repo-b/scripts/tool.py', 'import os\nprint(os.environ.get("X"))\np = "/home/sunilkr/Code/workspace"\n')
  // repo-c: nothing that looks like a workflow, script or CI file.
  write(root, 'repo-c/tools/ignored.mjs', 'console.log("not a candidate")\n')
  write(root, 'repo-c/package.json', '{"name":"ignored"}\n')
}

describe('scanWorkspaceWorkflows', () => {
  test('inventories candidates, skips noisy/hidden paths and reports a zero-token summary', (t) => {
    const root = tempWorkspace(t, fixture)
    const report = scanWorkspaceWorkflows({ rootDir: root })

    assert.equal(report.ok, true)
    assert.equal(report.schema, 'swarm.workflow-scan/v1')
    assert.equal(report.rootDir, root)

    assert.deepEqual(report.summary, {
      reposScanned: 3,
      totalCandidates: 5,
      portableReady: 1,
      withHardcodedPaths: 1,
      crossRepoDuplicateGroups: 0,
      flaggedForAiReview: 1,
      llmTokensUsed: 0
    })

    // Portable script: env + shebang + --json and no hardcoded path is the max score.
    const portable = entryAt(report, 'scripts/report.mjs', 'repo-a')
    assert.ok(portable)
    assert.equal(portable.kind, 'script')
    assert.equal(portable.portabilityScore, 100)
    assert.equal(portable.usesEnv, true)
    assert.equal(portable.hasShebang, true)
    assert.equal(portable.hasJsonFlag, true)
    assert.equal(portable.hardcodedPaths, 0)

    // Hardcoded Python script: 60 + env - 10 = 65, priority 30 from hardcoded paths.
    const tool = entryAt(report, 'scripts/tool.py', 'repo-b')
    assert.ok(tool)
    assert.equal(tool.kind, 'script')
    assert.equal(tool.portabilityScore, 65)
    assert.equal(tool.hardcodedPaths, 1)
    assert.deepEqual(tool.reasons, ['hardcoded_paths(1)'])
    assert.equal(tool.priority, 30)

    // A lone CI workflow (priority 15) is below the 25 cut-off, so it is not flagged.
    assert.ok(!report.criticalForAi.some((i) => i.relPath === '.github/workflows/build.yml'))
    assert.deepEqual(report.duplicates, [])
    assert.deepEqual(report.topPortable.map((i) => `${i.repo}/${i.relPath}`), ['repo-a/scripts/report.mjs'])
  })

  test('groups cross-repo duplicates by stem and ignores generic index/main/test stems', (t) => {
    const root = tempWorkspace(t, (r) => {
      write(r, 'repo-x/scripts/build.sh', '#!/bin/sh\necho x\n')
      write(r, 'repo-y/scripts/build.sh', '#!/bin/sh\necho y\n')
      for (const repo of ['repo-w', 'repo-v']) {
        write(r, `${repo}/main.mjs`, 'export {}\n')
        write(r, `${repo}/index.js`, 'module.exports = {}\n')
        write(r, `${repo}/test.sh`, '#!/bin/sh\ntrue\n')
      }
    })
    const report = scanWorkspaceWorkflows({ rootDir: root })

    assert.equal(report.duplicates.length, 1)
    assert.deepEqual(report.duplicates[0], {
      stem: 'build',
      repos: ['repo-x', 'repo-y'],
      count: 2,
      paths: ['repo-x/scripts/build.sh', 'repo-y/scripts/build.sh']
    })

    assert.ok(!report.duplicates.some((d) => ['main', 'index', 'test'].includes(d.stem)))

    const builds = report.criticalForAi.filter((i) => i.stem === 'build')
    assert.equal(builds.length, 2)
    for (const build of builds) {
      assert.deepEqual(build.reasons, ['cross_repo_duplicate'])
      assert.equal(build.priority, 25)
      assert.equal(build.portabilityScore, 75)
    }
  })

  test('flags large workflows but not a small workflow-def, and slices to maxCritical', (t) => {
    const root = tempWorkspace(t, (r) => {
      const steps = Array.from({ length: 159 }, (_, i) => `# step ${i}`).join('\n')
      write(r, 'repo-big/.github/workflows/release.yml', `name: release\n${steps}\n`)
      write(r, 'repo-small/scripts/deploy.workflow.yml', 'name: small\non: push\n')
      write(r, 'repo-a/scripts/build.sh', '#!/bin/sh\necho a\n')
      write(r, 'repo-b/scripts/build.sh', '#!/bin/sh\necho b\n')
      write(r, 'repo-c/scripts/build.sh', '#!/bin/sh\necho c\n')
    })
    const report = scanWorkspaceWorkflows({ rootDir: root })

    const release = entryAt(report, '.github/workflows/release.yml', 'repo-big')
    assert.ok(release, 'workflow at/above 150 lines must be flagged')
    assert.ok(release.lines >= 150)
    assert.deepEqual(release.reasons, ['ci-workflow', `large(${release.lines}L)`])
    assert.equal(release.priority, 25)

    // workflow-def on its own scores 20, below the priority-25 cut-off.
    assert.ok(!report.criticalForAi.some((i) => i.relPath === 'scripts/deploy.workflow.yml'))
    assert.equal(report.summary.crossRepoDuplicateGroups, 1)
    assert.equal(report.summary.flaggedForAiReview, 4)

    const capped = scanWorkspaceWorkflows({ rootDir: root, maxCritical: 2 })
    assert.equal(capped.criticalForAi.length, 2)
    assert.equal(capped.summary.flaggedForAiReview, 2)
  })

  test('scores portability from env/shebang/json/hardcoded signals', (t) => {
    const root = tempWorkspace(t, (r) => {
      write(r, 'repo-a/scripts/env-only.sh', '#!/bin/sh\necho "$SOME_VALUE"\n')
      write(r, 'repo-a/scripts/hardcoded.sh', 'cd /home/sunilkr/Code/project\n')
      write(r, 'repo-a/scripts/full.mjs', '#!/usr/bin/env node\nprocess.env.CI\nnode --json\nconsole.log(1)\n')
      write(r, 'repo-a/scripts/many-hardcoded.sh', 'a /home/x/a/ b /home/y/b/ c /home/z/c/\n')
    })
    const report = scanWorkspaceWorkflows({ rootDir: root })

    const score = (relPath) => entryAt(report, relPath, 'repo-a').portabilityScore
    assert.equal(score('scripts/hardcoded.sh'), 50) // 60 - 10 for one hardcoded path
    assert.equal(score('scripts/many-hardcoded.sh'), 30) // 60 - 30 for three
    assert.equal(score('scripts/env-only.sh'), 90) // 60 + env + shebang + clean
    assert.equal(score('scripts/full.mjs'), 100) // 60 + env + shebang + json + clean

    assert.equal(report.summary.portableReady, 2) // env-only (90) and full (100)
    assert.equal(report.summary.withHardcodedPaths, 2)

    assert.deepEqual(report.topPortable.map((i) => `${i.relPath}:${i.portabilityScore}`), [
      'scripts/full.mjs:100',
      'scripts/env-only.sh:90'
    ])
    assert.deepEqual(report.criticalForAi.map((i) => i.portabilityScore), [30, 50])

    const full = entryAt(report, 'scripts/full.mjs', 'repo-a')
    assert.equal(full.usesEnv, true)
    assert.equal(full.hasShebang, true)
    assert.equal(full.hasJsonFlag, true)
    assert.equal(full.hardcodedPaths, 0)
    assert.equal(entryAt(report, 'scripts/many-hardcoded.sh', 'repo-a').hardcodedPaths, 3)
  })

  test('reports ok:false with empty collections when the root does not exist', (t) => {
    const root = tempWorkspace(t, () => {})
    const missing = join(root, 'does-not-exist')
    const report = scanWorkspaceWorkflows({ rootDir: missing })

    assert.equal(report.ok, false)
    assert.equal(report.rootDir, missing)
    assert.equal(typeof report.error, 'string')
    assert.ok(report.error.length > 0)
    assert.deepEqual([report.repos, report.items, report.duplicates, report.criticalForAi], [[], [], [], []])
  })

  test('stops walking past the depth limit and marks oversized files as skipped', (t) => {
    const root = tempWorkspace(t, (r) => {
      write(r, 'repo-a/scripts/keep/a/b/c/keep.sh', '#!/bin/sh\necho keep\n')
      write(r, 'repo-b/scripts/keep.sh', '#!/bin/sh\necho keep\n')
      write(r, 'repo-a/scripts/big/large.sh', `#!/bin/sh\n${'x\n'.repeat(200_000)}`)
      write(r, 'repo-b/scripts/big/large.sh', `#!/bin/sh\n${'x\n'.repeat(200_000)}`)
      write(r, 'repo-a/scripts/deep/a/b/c/d/e/f/g/h/skip.sh', '#!/bin/sh\necho skip\n')
    })
    const report = scanWorkspaceWorkflows({ rootDir: root })

    // 4 candidates: both in-range keep.sh files and both oversized large.sh files.
    assert.equal(report.summary.totalCandidates, 4)
    assert.equal(report.summary.reposScanned, 2)
    assert.deepEqual(report.duplicates.map((d) => d.stem), ['keep'], 'skipped files have no stem, so they are not grouped')
    assert.ok(!report.criticalForAi.some((i) => i.relPath.endsWith('/skip.sh')))

    const deepKeep = entryAt(report, 'scripts/keep/a/b/c/keep.sh', 'repo-a')
    assert.ok(deepKeep, 'in-range nested file should be scanned')
    assert.equal(deepKeep.portabilityScore, 75)
    assert.deepEqual(
      report.criticalForAi.map((i) => `${i.repo}/${i.relPath}`).sort(),
      ['repo-a/scripts/keep/a/b/c/keep.sh', 'repo-b/scripts/keep.sh']
    )
  })
})

describe('swarm-scan-workflows CLI', () => {
  test('--json emits a parseable report and --out writes the same document', (t) => {
    const root = tempWorkspace(t, fixture)
    const outPath = join(root, 'nested', 'scan.json')
    const result = runCli(root, ['--json', '--out', outPath])

    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stderr, '')
    const fromStdout = JSON.parse(result.stdout)
    const fromFile = JSON.parse(readFileSync(outPath, 'utf8'))
    assert.deepEqual(fromFile, fromStdout)
    assert.equal(fromStdout.schema, 'swarm.workflow-scan/v1')
    assert.equal(fromStdout.summary.totalCandidates, 5)
    assert.equal(fromStdout.summary.llmTokensUsed, 0)
  })

  test('human output reports totals, critical candidates and duplicate stems', (t) => {
    const root = tempWorkspace(t, (r) => {
      write(r, 'repo-x/scripts/build.sh', '#!/bin/sh\necho x\n')
      write(r, 'repo-y/scripts/build.sh', '#!/bin/sh\necho y\n')
      write(r, 'repo-z/scripts/tool.py', 'p = "/home/sunilkr/Code/project"\n')
    })
    const result = runCli(root)

    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stderr, '')
    assert.match(result.stdout, /^=== SWARM WORKFLOW SCAN \(\$0 tokens\) === /m)
    assert.match(result.stdout, /Repos: 3 \| Candidates: 3 \| Portable\(>=80\): 0 \| Hardcoded: 1 \| Dup Groups: 1/)
    assert.match(result.stdout, /Flagged for AI Review: 3 \(filtered from 3\)/)
    assert.match(result.stdout, /repo-z\/scripts\/tool.py \(hardcoded_paths\(1\)\)/)
    assert.match(result.stdout, /Cross-Repo Duplicate Stems \(Consolidation Candidates\):\n  - build \(2x across repo-x, repo-y\)/)
    assert.equal(result.stdout.split('\n').filter((l) => l.startsWith('  - [score=')).length, 3)
  })

  test('--max-critical caps the AI-review list on both stdout and the JSON report', (t) => {
    const root = tempWorkspace(t, (r) => {
      for (const repo of ['repo-a', 'repo-b', 'repo-c', 'repo-d']) {
        write(r, `${repo}/scripts/build.sh`, '#!/bin/sh\necho build\n')
      }
    })
    const full = runCli(root, ['--json'])
    assert.equal(full.status, 0, full.stderr)
    assert.equal(JSON.parse(full.stdout).summary.flaggedForAiReview, 4)

    const capped = runCli(root, ['--json', '--max-critical', '2'])
    assert.equal(capped.status, 0, capped.stderr)
    const cappedReport = JSON.parse(capped.stdout)
    assert.equal(cappedReport.summary.flaggedForAiReview, 2)
    assert.equal(cappedReport.criticalForAi.length, 2)
    assert.equal(cappedReport.duplicates[0].count, 4, 'capping must not shrink the duplicate group')
  })
})