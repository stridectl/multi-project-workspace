import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, statSync, mkdirSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import {
  REMOTE_GPU_MODELS,
  loadRemoteGpuConfig,
  sanitizeSessionId,
  evaluateRemoteGpuTrigger,
  selectRemoteGpuLane,
  loadSessionHistory,
  appendSessionTurn,
  buildRemoteGpuCommand
} from '../scripts/remote-gpu-cli.mjs'

const SCRIPT = new URL('../scripts/remote-gpu-cli.mjs', import.meta.url).pathname

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'remote-gpu-cli-test-'))
  try { return fn(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}
function runCli(args, env = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env }
  })
}

describe('REMOTE_GPU_MODELS', () => {
  test('is frozen with all five lanes', () => {
    assert.equal(Object.isFrozen(REMOTE_GPU_MODELS), true)
    assert.deepEqual(Object.keys(REMOTE_GPU_MODELS).sort(),
      ['colab', 'kaggle', 'kaggle-ai-models', 'kaggle-tpu', 'lightning'])
  })
  test('lane metadata, quotas, transports, placeholders', () => {
    assert.deepEqual(REMOTE_GPU_MODELS.colab,
      { lane: 'colab', quotaPool: 'colab-gpu', transport: 'cli', modelId: 'colab-gpu-runtime' })
    assert.equal(REMOTE_GPU_MODELS.kaggle.quotaPool, 'kaggle-gpu')
    assert.equal(REMOTE_GPU_MODELS.kaggle.transport, 'kaggle-cli')
    assert.equal(REMOTE_GPU_MODELS.kaggle.modelId, 'Qwen/Qwen2.5-Coder-3B-Instruct')
    assert.equal(REMOTE_GPU_MODELS['kaggle-tpu'].placeholder, true)
    assert.equal(REMOTE_GPU_MODELS['kaggle-ai-models'].placeholder, true)
    assert.equal(REMOTE_GPU_MODELS['kaggle-ai-models'].transport, 'kaggle-api')
    assert.equal(REMOTE_GPU_MODELS.lightning.quotaPool, 'lightning-gpu')
    assert.equal(REMOTE_GPU_MODELS.colab.placeholder, undefined)
  })
  test('frozen: mutation does not stick (strict mode throws)', () => {
    assert.throws(() => { REMOTE_GPU_MODELS.colab = {} }, TypeError)
    assert.equal(REMOTE_GPU_MODELS.colab.lane, 'colab')
  })
})

describe('loadRemoteGpuConfig', () => {
  test('missing file, null, empty string => {}', () => withTempDir((dir) => {
    assert.deepEqual(loadRemoteGpuConfig(join(dir, 'nope.json')), {})
    assert.deepEqual(loadRemoteGpuConfig(null), {})
    assert.deepEqual(loadRemoteGpuConfig(''), {})
    // undefined uses the default path (env/homedir dependent) — only assert it returns an object
    assert.equal(typeof loadRemoteGpuConfig(undefined), 'object')
  }))
  test('valid object config returned verbatim incl. nesting', () => withTempDir((dir) => {
    const p = join(dir, 'config.json')
    const cfg = { defaultLane: 'kaggle', colabState: 'gpu', models: { colab: { transport: 'ssh' } }, n: 1 }
    writeFileSync(p, JSON.stringify(cfg))
    assert.deepEqual(loadRemoteGpuConfig(p), cfg)
  }))
  test('malformed JSON => {} (does not throw)', () => withTempDir((dir) => {
    const p = join(dir, 'bad.json')
    for (const body of ['{oops', '', '   ', '{', 'undefined']) {
      writeFileSync(p, body)
      assert.deepEqual(loadRemoteGpuConfig(p), {}, JSON.stringify(body))
    }
  }))
  test('non-object JSON scalars/null => {}; arrays pass through as objects', () => withTempDir((dir) => {
    const p = join(dir, 'c.json')
    for (const body of ['"str"', '42', 'true', 'null']) {
      writeFileSync(p, body)
      assert.deepEqual(loadRemoteGpuConfig(p), {}, body)
    }
    writeFileSync(p, '[1,2]')
    assert.deepEqual(loadRemoteGpuConfig(p), [1, 2]) // typeof [] === "object"
  }))
  test('directory-as-path and unreadable => {}', () => withTempDir((dir) => {
    mkdirSync(join(dir, 'd'))
    assert.deepEqual(loadRemoteGpuConfig(join(dir, 'd')), {})
  }))
})

describe('sanitizeSessionId', () => {
  test('falsy/empty => null', () => {
    for (const v of [null, undefined, '', 0, false]) assert.equal(sanitizeSessionId(v), null, String(v))
  })
  test('preserves alphanumerics, dot, underscore, hyphen', () => {
    assert.equal(sanitizeSessionId('abc-DEF_123.v2'), 'abc-DEF_123.v2')
    assert.equal(sanitizeSessionId(123), '123')
  })
  test('replaces unsafe chars incl. traversal separators', () => {
    assert.equal(sanitizeSessionId('a/b c:d@e'), 'a_b_c_d_e')
    assert.equal(sanitizeSessionId('../../etc/passwd'), '.._.._etc_passwd')
    assert.equal(sanitizeSessionId('a\\b'), 'a_b')
    assert.equal(sanitizeSessionId('café ☃'), 'caf___')
    assert.equal(sanitizeSessionId('***'), '___') // non-empty after replace -> not null
  })
})

describe('evaluateRemoteGpuTrigger', () => {
  test('defaults: below threshold, recommends local/daily', () => {
    assert.deepEqual(evaluateRemoteGpuTrigger(), {
      trigger: false,
      reason: 'below_cost_trigger_threshold:tasks=1/3,tokens=0/1500',
      recommendTier: 'T0-local_or_T1-daily'
    })
    assert.equal(evaluateRemoteGpuTrigger({ queuedTasks: 2, promptTokens: 1499 }).trigger, false)
  })
  test('force overrides everything', () => {
    assert.deepEqual(evaluateRemoteGpuTrigger({ force: true }),
      { trigger: true, reason: 'explicit_force', recommendTier: 'T4-remote-gpu' })
  })
  test('batch threshold: exact boundary triggers, below does not', () => {
    assert.equal(evaluateRemoteGpuTrigger({ queuedTasks: 3 }).reason, 'batch_threshold_met')
    assert.equal(evaluateRemoteGpuTrigger({ queuedTasks: 99 }).trigger, true)
    assert.equal(evaluateRemoteGpuTrigger({ queuedTasks: 2 }).trigger, false)
  })
  test('prompt threshold: exact boundary triggers', () => {
    assert.equal(evaluateRemoteGpuTrigger({ promptTokens: 1500 }).reason, 'large_prompt_threshold_met')
    assert.equal(evaluateRemoteGpuTrigger({ promptTokens: 1501 }).trigger, true)
    assert.equal(evaluateRemoteGpuTrigger({ promptTokens: 1499 }).trigger, false)
  })
  test('batch checked before prompt when both met', () => {
    assert.equal(evaluateRemoteGpuTrigger({ queuedTasks: 5, promptTokens: 9999 }).reason, 'batch_threshold_met')
  })
  test('custom thresholds + string-number coercion', () => {
    assert.equal(evaluateRemoteGpuTrigger({ queuedTasks: 2, minBatchTasks: 2 }).trigger, true)
    assert.equal(evaluateRemoteGpuTrigger({ queuedTasks: '3', minBatchTasks: '3' }).trigger, true)
    assert.equal(evaluateRemoteGpuTrigger({ promptTokens: '2000' }).trigger, true)
    assert.equal(evaluateRemoteGpuTrigger({ queuedTasks: 0, promptTokens: 0, minBatchTasks: 0 }).trigger, true)
  })
  test('below-threshold reason embeds raw values; NaN never triggers', () => {
    const r = evaluateRemoteGpuTrigger({ queuedTasks: 1, minBatchTasks: 3, promptTokens: 10, minPromptTokens: 1500 })
    assert.equal(r.reason, 'below_cost_trigger_threshold:tasks=1/3,tokens=10/1500')
    assert.equal(evaluateRemoteGpuTrigger({ queuedTasks: NaN, promptTokens: NaN }).trigger, false)
  })
})

describe('selectRemoteGpuLane — explicit lanes', () => {
  test('colab eligible / each refusal reason', () => {
    assert.deepEqual(selectRemoteGpuLane({ preferred: 'colab' }),
      { ok: true, lane: 'colab', quotaPool: 'colab-gpu', fallbackUsed: false, reason: 'colab_gpu_primary' })
    assert.equal(selectRemoteGpuLane({ preferred: 'colab', colabFreeTierBlocked: true }).reason, 'colab_free_tier_restricted')
    assert.equal(selectRemoteGpuLane({ preferred: 'colab', colabHasGpu: false }).reason, 'colab_cpu_only_refused')
    assert.equal(selectRemoteGpuLane({ preferred: 'colab', colabAvailable: false }).reason, 'colab_unavailable')
    const r = selectRemoteGpuLane({ preferred: 'colab', colabAvailable: false })
    assert.deepEqual([r.ok, r.lane, r.quotaPool, r.fallbackUsed], [false, null, 'colab-gpu', false])
    // free-tier reason wins over cpu-only when both set
    assert.equal(selectRemoteGpuLane({ preferred: 'colab', colabFreeTierBlocked: true, colabHasGpu: false }).reason, 'colab_free_tier_restricted')
    // explicit colab never falls back to kaggle
    assert.equal(selectRemoteGpuLane({ preferred: 'colab', colabAvailable: false, kaggleAvailable: true }).ok, false)
  })
  test('kaggle eligible / cpu / unavailable', () => {
    assert.deepEqual(selectRemoteGpuLane({ preferred: 'kaggle' }),
      { ok: true, lane: 'kaggle', quotaPool: 'kaggle-gpu', fallbackUsed: false, reason: 'kaggle_gpu_explicit' })
    assert.equal(selectRemoteGpuLane({ preferred: 'kaggle', kaggleHasGpu: false }).reason, 'kaggle_cpu_only_refused')
    assert.equal(selectRemoteGpuLane({ preferred: 'kaggle', kaggleAvailable: false }).reason, 'kaggle_unavailable')
    assert.equal(selectRemoteGpuLane({ preferred: 'kaggle', kaggleAvailable: false }).quotaPool, 'kaggle-gpu')
  })
  test('kaggle-tpu / kaggle-ai-models always ok, ignoring availability flags', () => {
    const dead = { colabAvailable: false, colabHasGpu: false, kaggleAvailable: false, kaggleHasGpu: false }
    assert.deepEqual(selectRemoteGpuLane({ preferred: 'kaggle-tpu', ...dead }),
      { ok: true, lane: 'kaggle-tpu', quotaPool: 'kaggle-tpu', fallbackUsed: false, reason: 'kaggle_tpu_explicit' })
    assert.deepEqual(selectRemoteGpuLane({ preferred: 'kaggle-ai-models', ...dead }),
      { ok: true, lane: 'kaggle-ai-models', quotaPool: 'kaggle-ai-models', fallbackUsed: false, reason: 'kaggle_ai_models_explicit' })
  })
  test('lightning explicit: eligible only when available+gpu', () => {
    const ok = selectRemoteGpuLane({ preferred: 'lightning', lightningAvailable: true })
    assert.deepEqual(ok, { ok: true, lane: 'lightning', quotaPool: 'lightning-gpu', fallbackUsed: false, reason: 'lightning_gpu_explicit' })
    for (const args of [{}, { lightningHasGpu: false }, { lightningAvailable: true, lightningHasGpu: false }]) {
      const r = selectRemoteGpuLane({ preferred: 'lightning', ...args })
      assert.deepEqual([r.ok, r.lane, r.reason], [false, null, 'lightning_unavailable'], JSON.stringify(args))
    }
  })
})

describe('selectRemoteGpuLane — auto', () => {
  test('colab primary, no fallback, beats kaggle/lightning', () => {
    const r = selectRemoteGpuLane({ lightningAvailable: true })
    assert.deepEqual([r.ok, r.lane, r.fallbackUsed, r.reason], [true, 'colab', false, 'colab_gpu_primary'])
    assert.equal(selectRemoteGpuLane().lane, 'colab') // all defaults
  })
  test('fallback to kaggle with each colab-skip reason', () => {
    const cases = [
      [{ colabAvailable: false }, 'fallback_to_kaggle:colab_unavailable'],
      [{ colabHasGpu: false }, 'fallback_to_kaggle:colab_cpu_only'],
      [{ colabFreeTierBlocked: true }, 'fallback_to_kaggle:colab_free_tier_restricted']
    ]
    for (const [args, reason] of cases) {
      assert.deepEqual(selectRemoteGpuLane(args),
        { ok: true, lane: 'kaggle', quotaPool: 'kaggle-gpu', fallbackUsed: true, reason }, reason)
    }
  })
  test('fallback to lightning only when colab+kaggle ineligible and lightning gpu', () => {
    const r = selectRemoteGpuLane({ colabHasGpu: false, kaggleAvailable: false, lightningAvailable: true })
    assert.deepEqual([r.ok, r.lane, r.fallbackUsed, r.reason],
      [true, 'lightning', true, 'fallback_to_lightning:colab_cpu_only'])
    const r2 = selectRemoteGpuLane({ colabFreeTierBlocked: true, kaggleHasGpu: false, lightningAvailable: true })
    assert.equal(r2.reason, 'fallback_to_lightning:colab_free_tier_restricted')
    // kaggle still preferred over lightning in auto
    assert.equal(selectRemoteGpuLane({ colabAvailable: false, lightningAvailable: true }).lane, 'kaggle')
  })
  test('no lane available', () => {
    assert.deepEqual(
      selectRemoteGpuLane({ colabAvailable: false, kaggleAvailable: false }),
      { ok: false, lane: null, quotaPool: null, fallbackUsed: false, reason: 'no_remote_gpu_lane_available' })
    // lightning unavailable by default -> same outcome
    assert.equal(selectRemoteGpuLane({ colabHasGpu: false, kaggleHasGpu: false, lightningAvailable: true, lightningHasGpu: false }).ok, false)
  })
  test('unknown/empty preferred behaves as auto', () => {
    assert.equal(selectRemoteGpuLane({ preferred: 'bogus' }).lane, 'colab')
    assert.equal(selectRemoteGpuLane({ preferred: '' }).lane, 'colab')
    assert.equal(selectRemoteGpuLane({ preferred: undefined }).lane, 'colab')
    assert.equal(selectRemoteGpuLane({}).lane, 'colab')
  })
})

describe('session history (load/append)', () => {
  test('load: missing session/dir, empty id => []', () => withTempDir((dir) => {
    assert.deepEqual(loadSessionHistory('nope', dir), [])
    assert.deepEqual(loadSessionHistory(null, dir), [])
    assert.deepEqual(loadSessionHistory('', dir), [])
    assert.deepEqual(loadSessionHistory(undefined, dir), [])
    assert.deepEqual(loadSessionHistory('x', join(dir, 'missing')), [])
  }))
  test('append: creates dir+file, returns path, stamps ISO `at`, keeps turn fields', () => withTempDir((dir) => {
    const sess = join(dir, 'nested', 'sessions')
    const file = appendSessionTurn('s1', { lane: 'colab', prompt: 'hi', exitCode: 0 }, sess)
    assert.equal(file, join(sess, 's1.jsonl'))
    assert.equal(existsSync(file), true)
    const [rec] = loadSessionHistory('s1', sess)
    assert.equal(rec.lane, 'colab'); assert.equal(rec.prompt, 'hi'); assert.equal(rec.exitCode, 0)
    assert.match(rec.at, /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/)
    assert.equal((statSync(sess).mode & 0o777), 0o700)
    assert.equal((statSync(file).mode & 0o777), 0o600)
  }))
  test('append: caller-supplied `at` is overwritten; rows accumulate', () => withTempDir((dir) => {
    appendSessionTurn('s', { n: 1, at: '1970-01-01' }, dir)
    appendSessionTurn('s', { n: 2 }, dir)
    const recs = loadSessionHistory('s', dir)
    assert.deepEqual(recs.map(r => r.n), [1, 2])
    assert.notEqual(recs[0].at, '1970-01-01')
  }))
  test('append: empty id => null and no file created', () => withTempDir((dir) => {
    assert.equal(appendSessionTurn('', { a: 1 }, dir), null)
    assert.equal(appendSessionTurn(null, { a: 1 }, dir), null)
    assert.deepEqual(loadSessionHistory('', dir), [])
  }))
  test('append/load sanitize id (no path traversal)', () => withTempDir((dir) => {
    const file = appendSessionTurn('../../evil', { x: 1 }, dir)
    assert.equal(file, join(dir, '.._.._evil.jsonl'))
    assert.equal(existsSync(join(dir, '..', '.._evil.jsonl')), false)
    assert.equal(loadSessionHistory('../../evil', dir)[0].x, 1)
  }))
  test('load: rolling window defaults to last 4, custom maxTurns, oversize', () => withTempDir((dir) => {
    for (let i = 1; i <= 6; i++) appendSessionTurn('s', { n: i }, dir)
    assert.deepEqual(loadSessionHistory('s', dir).map(r => r.n), [3, 4, 5, 6])
    assert.deepEqual(loadSessionHistory('s', dir, 2).map(r => r.n), [5, 6])
    assert.deepEqual(loadSessionHistory('s', dir, 99).map(r => r.n), [1, 2, 3, 4, 5, 6])
    assert.deepEqual(loadSessionHistory('s', dir, 1).map(r => r.n), [6])
  }))
  test('load: maxTurns=0 returns all (slice(-0) semantics)', () => withTempDir((dir) => {
    appendSessionTurn('s', { n: 1 }, dir); appendSessionTurn('s', { n: 2 }, dir)
    assert.deepEqual(loadSessionHistory('s', dir, 0).map(r => r.n), [1, 2])
  }))
  test('load: skips malformed/blank lines, handles CRLF + trailing newline', () => withTempDir((dir) => {
    const file = join(dir, 's.jsonl')
    writeFileSync(file, '{"n":1}\r\nnot json\n\n{"n":2}\n{broken\n{"n":3}\n')
    assert.deepEqual(loadSessionHistory('s', dir).map(r => r.n), [1, 2, 3])
    writeFileSync(file, '')
    assert.deepEqual(loadSessionHistory('s', dir), [])
    writeFileSync(file, '\n\n')
    assert.deepEqual(loadSessionHistory('s', dir), [])
  }))
  test('sessions are isolated per id', () => withTempDir((dir) => {
    appendSessionTurn('a', { who: 'a' }, dir)
    appendSessionTurn('b', { who: 'b' }, dir)
    assert.equal(loadSessionHistory('a', dir)[0].who, 'a')
    assert.equal(loadSessionHistory('b', dir).length, 1)
  }))
})

describe('buildRemoteGpuCommand', () => {
  test('colab cli transport: status without notebook, run with', () => {
    assert.deepEqual(buildRemoteGpuCommand({ lane: 'colab' }), { bin: 'colab', argv: ['status'] })
    assert.deepEqual(buildRemoteGpuCommand({ lane: 'colab', notebook: 'nb.ipynb' }),
      { bin: 'colab', argv: ['run', 'nb.ipynb'] })
    assert.deepEqual(buildRemoteGpuCommand({ lane: 'colab', colabTransport: 'bogus', notebook: 'n.ipynb' }),
      { bin: 'colab', argv: ['run', 'n.ipynb'] })
  })
  test('colab ssh transport: default nvidia-smi, custom remote cmd', () => {
    assert.deepEqual(buildRemoteGpuCommand({ lane: 'colab', colabTransport: 'ssh', sshTarget: 'u@h' }),
      { bin: 'ssh', argv: ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', 'u@h', 'nvidia-smi'] })
    assert.deepEqual(
      buildRemoteGpuCommand({ lane: 'colab', colabTransport: 'ssh', sshTarget: 'u@h', remoteCommand: 'ls -la' }).argv.slice(-1),
      ['ls -la'])
    // ssh without target falls through to cli behaviour
    assert.deepEqual(buildRemoteGpuCommand({ lane: 'colab', colabTransport: 'ssh' }), { bin: 'colab', argv: ['status'] })
    assert.deepEqual(buildRemoteGpuCommand({ lane: 'colab', colabTransport: 'ssh', notebook: 'n.ipynb' }),
      { bin: 'colab', argv: ['run', 'n.ipynb'] })
  })
  test('colab papermill transport: derived output notebook', () => {
    assert.deepEqual(buildRemoteGpuCommand({ lane: 'colab', colabTransport: 'papermill', notebook: 'a/b.ipynb' }),
      { bin: 'papermill', argv: ['a/b.ipynb', 'a/b.out.ipynb'] })
    // endsWith('.ipynb') is case-sensitive, so uppercase extension falls to the append branch
    assert.deepEqual(buildRemoteGpuCommand({ lane: 'colab', colabTransport: 'papermill', notebook: 'NB.IPYNB' }).argv,
      ['NB.IPYNB', 'NB.IPYNB.out.ipynb'])
    assert.deepEqual(buildRemoteGpuCommand({ lane: 'colab', colabTransport: 'papermill', notebook: 'nb.py' }).argv,
      ['nb.py', 'nb.py.out.ipynb'])
    assert.deepEqual(buildRemoteGpuCommand({ lane: 'colab', colabTransport: 'papermill', notebook: 'x.ipynb', outputNotebook: 'y.ipynb' }).argv,
      ['x.ipynb', 'y.ipynb'])
    // papermill without notebook falls through to cli status
    assert.deepEqual(buildRemoteGpuCommand({ lane: 'colab', colabTransport: 'papermill' }), { bin: 'colab', argv: ['status'] })
  })
  test('kaggle / kaggle-tpu: push with kernel, list --mine without', () => {
    for (const lane of ['kaggle', 'kaggle-tpu']) {
      assert.deepEqual(buildRemoteGpuCommand({ lane, kernel: 'kern/' }),
        { bin: 'kaggle', argv: ['kernels', 'push', '-p', 'kern/'] }, lane)
      assert.deepEqual(buildRemoteGpuCommand({ lane }),
        { bin: 'kaggle', argv: ['kernels', 'list', '--mine'] }, lane)
    }
  })
  test('kaggle-ai-models always lists models', () => {
    assert.deepEqual(buildRemoteGpuCommand({ lane: 'kaggle-ai-models', kernel: 'k', notebook: 'n.ipynb' }),
      { bin: 'kaggle', argv: ['models', 'list'] })
  })
  test('lightning: env override honoured, else venv default under homedir', () => {
    const prev = process.env.LIGHTNING_BIN
    try {
      process.env.LIGHTNING_BIN = '/tmp/fake-lightning'
      assert.deepEqual(buildRemoteGpuCommand({ lane: 'lightning' }), { bin: '/tmp/fake-lightning', argv: ['run', 'status'] })
      delete process.env.LIGHTNING_BIN
      assert.deepEqual(buildRemoteGpuCommand({ lane: 'lightning' }),
        { bin: join(homedir(), '.venvs/lightning/bin/lightning'), argv: ['run', 'status'] })
    } finally {
      if (prev === undefined) delete process.env.LIGHTNING_BIN; else process.env.LIGHTNING_BIN = prev
    }
  })
  test('unknown/missing lane => null', () => {
    for (const lane of ['bogus', '', null, undefined]) assert.equal(buildRemoteGpuCommand({ lane }), null, String(lane))
    assert.equal(buildRemoteGpuCommand({}), null)
  })
})

describe('CLI (spawned, dry-run only — no live network)', () => {
  test('--help exits 0 and prints usage', () => withTempDir((dir) => {
    const r = runCli(['--help'], { REMOTE_GPU_CONFIG: join(dir, 'c.json'), REMOTE_GPU_SESSIONS_DIR: dir })
    assert.equal(r.status, 0)
    assert.match(r.stdout, /Usage:.*remote-gpu-cli/)
    assert.match(r.stdout, /--lightning-state/)
  }))
  test('dry-run json (default): colab primary, wouldSpawn, boundary flag', () => withTempDir((dir) => {
    const cfg = join(dir, 'c.json'); writeFileSync(cfg, '{}')
    const r = runCli(['--json', '--config', cfg], { REMOTE_GPU_SESSIONS_DIR: join(dir, 'sess') })
    assert.equal(r.status, 0, r.stderr)
    const p = JSON.parse(r.stdout)
    assert.equal(p.ok, true); assert.equal(p.mode, 'dry-run')
    assert.equal(p.selection.lane, 'colab'); assert.equal(p.model.lane, 'colab')
    assert.deepEqual(p.wouldSpawn, { bin: 'colab', argv: ['status'] })
    assert.equal(p.cliArtifactBoundary.mergeNativeArtifacts, false)
    assert.equal(p.historyTurnsLoaded, 0); assert.equal(p.skillLoaded, false)
  }))
  test('dry-run auto fallback to kaggle when colab unavailable', () => withTempDir((dir) => {
    const r = runCli(['--json', '--colab-state', 'unavailable', '--kernel', 'k/'],
      { REMOTE_GPU_CONFIG: join(dir, 'c.json'), REMOTE_GPU_SESSIONS_DIR: dir })
    assert.equal(r.status, 0, r.stderr)
    const p = JSON.parse(r.stdout)
    assert.equal(p.selection.lane, 'kaggle')
    // --colab-state unavailable also sets colabHasGpu=false, and the cpu_only skip reason wins
    assert.equal(p.selection.reason, 'fallback_to_kaggle:colab_cpu_only')
    assert.deepEqual(p.wouldSpawn, { bin: 'kaggle', argv: ['kernels', 'push', '-p', 'k/'] })
  }))
  test('dry-run --session counts pre-seeded history (last 4)', () => withTempDir((dir) => {
    const sess = join(dir, 'sess'); mkdirSync(sess, { recursive: true })
    writeFileSync(join(sess, 's1.jsonl'),
      [1, 2, 3, 4, 5].map(n => JSON.stringify({ n })).join('\n') + '\n')
    const r = runCli(['--json', '--session', 's1'],
      { REMOTE_GPU_CONFIG: join(dir, 'c.json'), REMOTE_GPU_SESSIONS_DIR: sess })
    assert.equal(r.status, 0, r.stderr)
    const p = JSON.parse(r.stdout)
    assert.equal(p.session, 's1'); assert.equal(p.historyTurnsLoaded, 4)
  }))
  test('missing skill / prompt-file fail (exit 1); no lane available exits 2', () => withTempDir((dir) => {
    const env = { REMOTE_GPU_CONFIG: join(dir, 'c.json'), REMOTE_GPU_SESSIONS_DIR: dir }
    const skill = runCli(['--json', '--skill', join(dir, 'gone.md')], env)
    assert.equal(skill.status, 1)
    assert.match(JSON.parse(skill.stdout).reason, /^skill_not_found:/)
    const pf = runCli(['--json', '--prompt-file', join(dir, 'gone.txt')], env)
    assert.equal(pf.status, 1)
    assert.match(JSON.parse(pf.stdout).reason, /^prompt_file_not_found:/)
    const noLane = runCli(['--json', '--colab-state', 'unavailable', '--kaggle-state', 'unavailable'], env)
    assert.equal(noLane.status, 2)
    assert.equal(JSON.parse(noLane.stdout).reason, 'no_remote_gpu_lane_available')
  }))
  test('existing skill + prompt-file load; prompt content redacted in output', () => withTempDir((dir) => {
    const skill = join(dir, 'skill.md'); writeFileSync(skill, '# skill')
    const pf = join(dir, 'p.txt'); writeFileSync(pf, 'secret prompt')
    const r = runCli(['--json', '--skill', skill, '--prompt-file', pf, '-p', 'ignored?'],
      { REMOTE_GPU_CONFIG: join(dir, 'c.json'), REMOTE_GPU_SESSIONS_DIR: dir })
    assert.equal(r.status, 0, r.stderr)
    const p = JSON.parse(r.stdout)
    assert.equal(p.skillLoaded, true)
    assert.equal(p.promptRedacted, true)
    assert.equal(r.stdout.includes('secret prompt'), false)
  }))
})



