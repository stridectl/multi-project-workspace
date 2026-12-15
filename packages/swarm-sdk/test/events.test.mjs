import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import http from 'node:http'
import { createEventStream, parseLastEventId } from '../src/events.mjs'
import { createSwarmServer, summarizeSnapshot, diffSnapshots } from '../src/server.mjs'

function fakeRes() {
  return { writes: [], write(chunk) { this.writes.push(String(chunk)); return true } }
}

async function waitFor(predicate, timeoutMs = 3000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error('waitFor timed out')
}

function connectEvents(port, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(
      { host: '127.0.0.1', port, path: '/api/swarm/events', headers: { accept: 'text/event-stream', ...headers } },
      (res) => {
        let text = ''
        res.setEncoding('utf8')
        res.on('data', (chunk) => { text += chunk })
        resolve({ req, res, text: () => text })
      }
    )
    req.on('error', reject)
  })
}

test('event stream: bounded ring, monotonic ids, invalid names dropped', () => {
  const stream = createEventStream({ capacity: 3, maxClients: 2, heartbeatMs: 0 })
  const res = fakeRes()
  assert.equal(stream.subscribe(res).ok, true)
  assert.equal(stream.emit('bad\nname', { x: 1 }), null)
  const r1 = stream.emit('status', { n: 1 })
  const r2 = stream.emit('status', { n: 2 })
  assert.equal(r1.id, 1)
  assert.equal(r2.id, 2)
  assert.match(res.writes.join(''), /^id: 1\nevent: status\ndata: \{"n":1\}\n\nid: 2\n/)
  stream.emit('status', { n: 3 })
  stream.emit('status', { n: 4 })
  stream.emit('status', { n: 5 })
  assert.deepEqual(stream.stats(), {
    clients: 1, buffered: 3, lastId: 5, capacity: 3, maxClients: 2, maxFrameBytes: 16384, heartbeatMs: 0
  })
})

test('event stream: replay from Last-Event-ID with gap for evicted events', () => {
  const stream = createEventStream({ capacity: 2, heartbeatMs: 0 })
  for (let n = 1; n <= 5; n += 1) stream.emit('task', { n })
  const res = fakeRes()
  const sub = stream.subscribe(res, parseLastEventId('1').value)
  assert.equal(sub.ok, true)
  const out = res.writes.join('')
  assert.match(out, /event: gap/)
  assert.match(out, /"oldestAvailable":4/)
  assert.match(out, /id: 4\nevent: task/)
  assert.match(out, /id: 5\nevent: task/)
  assert.equal(out.includes('"n":1'), false)
})

test('event stream: frame cap truncates and client cap rejects', () => {
  const stream = createEventStream({ capacity: 10, maxClients: 1, maxFrameBytes: 120, heartbeatMs: 0 })
  const big = stream.emit('status', { blob: 'x'.repeat(1000) })
  assert.ok(Buffer.byteLength(big.frame) <= 120)
  assert.match(big.frame, /"truncated":true/)
  assert.equal(stream.subscribe(fakeRes()).ok, true)
  assert.deepEqual(stream.subscribe(fakeRes()), { ok: false, reason: 'max_clients', replayed: 0, lastId: 1 })
})

test('parseLastEventId validates strictly', () => {
  assert.deepEqual(parseLastEventId(undefined), { ok: true, value: null })
  assert.deepEqual(parseLastEventId(''), { ok: true, value: null })
  assert.deepEqual(parseLastEventId('42'), { ok: true, value: 42 })
  assert.deepEqual(parseLastEventId('-1'), { ok: false, value: null })
  assert.deepEqual(parseLastEventId('1.5'), { ok: false, value: null })
  assert.deepEqual(parseLastEventId('abc'), { ok: false, value: null })
})

test('summarizeSnapshot + diffSnapshots are bounded and stable', () => {
  const a = summarizeSnapshot({
    killSwitch: 'clear',
    tasks: [{ id: 2, status: 'todo', priority: 'P2' }, { taskId: '1', state: 'in_progress', priority: 'P1' }],
    cases: [{ case_id: 'C-1', status: 'open' }]
  })
  assert.deepEqual(a.tasks.map((t) => t.taskId), ['1', '2'])
  const b = summarizeSnapshot({
    killSwitch: 'clear',
    tasks: [{ id: 2, status: 'in_progress', priority: 'P2' }, { taskId: '1', state: 'in_progress', priority: 'P1' }],
    cases: [{ case_id: 'C-1', status: 'open' }]
  })
  const diff = diffSnapshots(a, b)
  assert.deepEqual(diff.taskChanges, [{ taskId: '2', state: 'in_progress', priority: 'P2', previousState: 'todo' }])
  assert.deepEqual(diff.caseChanges, [])
})

test('swarm-api SSE: bounded stream, digest poll, replay, spec parity (no /wakeup)', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'swarm-sse-test-'))
  let snapshot = { killSwitch: 'clear', tasks: [{ id: 'T-1', status: 'todo', priority: 'P2' }], cases: [] }
  const { server, emitEvent, pollStatusNow } = createSwarmServer({
    env: { ...process.env, SWARM_STATE_DIR: stateDir },
    ssePollMs: 0,
    sseHeartbeatMs: 0,
    statusPoller: async () => snapshot
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const base = `http://127.0.0.1:${port}/api/swarm`
  let client = null
  try {
    const spec = await (await fetch(`${base}/openapi.json`)).json()
    assert.equal(spec.paths['/wakeup'], undefined)
    assert.ok(spec.paths['/events'].get.parameters.some((p) => p.name === 'Last-Event-ID'))

    const wakeup = await fetch(`${base}/wakeup`)
    assert.equal(wakeup.status, 404)

    const bad = await fetch(`${base}/events`, { headers: { 'last-event-id': 'not-a-number' } })
    assert.equal(bad.status, 400)

    client = await connectEvents(port)
    await waitFor(() => client.text().includes('event: connected'))
    assert.match(client.text(), /"streamVersion":1/)

    const first = await pollStatusNow()
    assert.equal(first.changed, true)
    await waitFor(() => client.text().includes('event: status'))
    assert.match(client.text(), /event: task/)
    assert.match(client.text(), /"taskId":"T-1"/)

    // Unchanged poll emits nothing new.
    const lenBefore = client.text().length
    assert.equal((await pollStatusNow()).changed, false)
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(client.text().length, lenBefore)

    snapshot = { killSwitch: 'clear', tasks: [{ id: 'T-1', status: 'in_progress', priority: 'P2' }], cases: [] }
    assert.equal((await pollStatusNow()).changed, true)
    await waitFor(() => client.text().includes('"state":"in_progress"'))
    const lastId = emitEvent('workflow.run', { id: 'governed-cycle', ok: true }).id
    await waitFor(() => client.text().includes('workflow.run'))

    client.res.destroy()
    client.req.destroy()
    client = null

    const replay = await connectEvents(port, { 'last-event-id': String(lastId - 1) })
    client = replay
    await waitFor(() => client.text().includes('workflow.run'))
    assert.match(client.text(), new RegExp(`id: ${lastId}\\nevent: workflow\\.run`))
  } finally {
    if (client) { client.res.destroy(); client.req.destroy() }
    await new Promise((resolve) => server.close(resolve))
    rmSync(stateDir, { recursive: true, force: true })
  }
})
