#!/usr/bin/env node
import { safeGitArgs } from '../apps/api/src/gitSafe.js'
/**
 * WFL-313 (Task #311): `swarm relocate <from> <to>` — mechanical rename/move workflow:
 *   1. scan refs
 *   2. fenced move (dry-run by default; requires --apply)
 *   3. ref rewrite
 *   4. live-probe verify
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.next', '.cache'])
const TEXT_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.json', '.md', '.yml', '.yaml',
  '.sh', '.bash', '.toml', '.txt', '.css', '.html', '.py',
])

function toPosix(p) {
  return p.split(path.sep).join('/')
}

function walkTextFiles(rootDir, out = []) {
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue
    const full = path.join(rootDir, entry.name)
    if (entry.isDirectory()) {
      walkTextFiles(full, out)
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase()
      if (TEXT_EXTS.has(ext) || entry.name === 'Dockerfile' || entry.name === 'Makefile') {
        out.push(full)
      }
    }
  }
  return out
}

export function scanReferences(rootDir, targetRelPosix) {
  const files = walkTextFiles(rootDir)
  const hits = []
  for (const file of files) {
    let content
    try {
      content = fs.readFileSync(file, 'utf8')
    } catch {
      continue
    }
    if (content.includes(targetRelPosix)) {
      const count = content.split(targetRelPosix).length - 1
      hits.push({ file: toPosix(path.relative(rootDir, file)), count })
    }
  }
  return hits
}

export function relocatePath({
  rootDir = process.cwd(),
  fromPath,
  toPath,
  apply = false,
} = {}) {
  if (!fromPath || !toPath) {
    throw new Error('Both <from> and <to> paths are required.')
  }

  const resolvedRoot = path.resolve(rootDir)
  const absFrom = path.resolve(resolvedRoot, fromPath)
  const absTo = path.resolve(resolvedRoot, toPath)
  const relFrom = toPosix(path.relative(resolvedRoot, absFrom))
  const relTo = toPosix(path.relative(resolvedRoot, absTo))

  if (!fs.existsSync(absFrom)) {
    throw new Error(`Source does not exist: ${relFrom}`)
  }
  if (fs.existsSync(absTo)) {
    throw new Error(`Destination already exists (refusing to overwrite): ${relTo}`)
  }

  // Stage 1: Scan references
  const refsBefore = scanReferences(resolvedRoot, relFrom)

  if (!apply) {
    return {
      ok: true,
      mode: 'dry-run',
      from: relFrom,
      to: relTo,
      refsFound: refsBefore,
      moved: false,
      rewrittenFiles: [],
      verified: false,
    }
  }

  // Stage 2: Fenced move (prefer git mv when inside a git repo)
  fs.mkdirSync(path.dirname(absTo), { recursive: true })
  let moveMethod = 'fs.rename'
  if (fs.existsSync(path.join(resolvedRoot, '.git'))) {
    try {
      execFileSync('git', safeGitArgs(resolvedRoot, ['mv', relFrom, relTo]), { stdio: 'pipe' })
      moveMethod = 'git mv'
    } catch {
      fs.renameSync(absFrom, absTo)
    }
  } else {
    fs.renameSync(absFrom, absTo)
  }

  // Stage 3: Ref rewrite
  const rewrittenFiles = []
  for (const hit of refsBefore) {
    const absFile = path.resolve(resolvedRoot, hit.file === relFrom ? relTo : hit.file)
    if (!fs.existsSync(absFile)) continue
    const before = fs.readFileSync(absFile, 'utf8')
    const after = before.split(relFrom).join(relTo)
    if (after !== before) {
      fs.writeFileSync(absFile, after, 'utf8')
      rewrittenFiles.push(toPosix(path.relative(resolvedRoot, absFile)))
    }
  }

  // Stage 4: Live-probe verify
  const destExists = fs.existsSync(absTo)
  const srcGone = !fs.existsSync(absFrom)
  const refsAfter = scanReferences(resolvedRoot, relFrom)
  const verified = destExists && srcGone && refsAfter.length === 0

  return {
    ok: verified,
    mode: 'apply',
    from: relFrom,
    to: relTo,
    moveMethod,
    refsFound: refsBefore,
    moved: destExists && srcGone,
    rewrittenFiles,
    remainingOldRefs: refsAfter,
    verified,
  }
}

function parseCliArgs(argv) {
  const pos = []
  const opts = { apply: false, json: false, root: process.cwd() }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--apply') opts.apply = true
    else if (a === '--json') opts.json = true
    else if (a === '--root' && argv[i + 1]) opts.root = argv[++i]
    else pos.push(a)
  }
  return { fromPath: pos[0], toPath: pos[1], opts }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const { fromPath, toPath, opts } = parseCliArgs(process.argv.slice(2))
  try {
    const res = relocatePath({
      rootDir: opts.root,
      fromPath,
      toPath,
      apply: opts.apply,
    })
    if (opts.json) {
      console.log(JSON.stringify(res, null, 2))
    } else {
      console.log(
        `swarm relocate (${res.mode}): ${res.from} -> ${res.to} | refs=${res.refsFound.length} rewritten=${res.rewrittenFiles.length} verified=${res.verified}`
      )
    }
    if (!res.ok) process.exitCode = 1
  } catch (err) {
    console.error(`swarm relocate failed: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  }
}
