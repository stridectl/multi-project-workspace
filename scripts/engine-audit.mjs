#!/usr/bin/env node
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { ENGINE_CATALOG, validateEngineCatalog } from '../apps/api/src/engineCatalog.js'

const rootDir = resolve(fileURLToPath(new URL('..', import.meta.url)))
const report = validateEngineCatalog({ rootDir })
const json = process.argv.includes('--json')
if (json) {
  process.stdout.write(`${JSON.stringify({ ...report, engines: ENGINE_CATALOG }, null, 2)}\n`)
} else {
  process.stdout.write(`Engine catalog ${report.ok ? 'PASS' : 'FAIL'}: ${report.engineCount} engines, ${report.ownedModuleCount} owned modules\n`)
  for (const engine of ENGINE_CATALOG) process.stdout.write(`- ${engine.id}: ${engine.layer}/${engine.mode}; authority=${engine.authority}; modules=${engine.owns.length}\n`)
  for (const issue of report.issues) process.stdout.write(`! ${issue.code}: ${JSON.stringify(issue)}\n`)
}
if (!report.ok) process.exitCode = 1
