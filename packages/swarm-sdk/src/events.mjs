/**
 * Bounded SSE stream core for swarm-api (SWARM-NEXT-WISH-001 Phase A).
 *
 * Invariants: monotonic ids, bounded ring buffer, replay from Last-Event-ID,
 * heartbeat comments, max concurrent clients, per-frame byte cap.
 * Degrades by evicting oldest events (explicit `gap` frame when a replaying
 * client missed evicted events) rather than growing memory.
 */

export const EVENT_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/

export function parseLastEventId(value) {
  if (value === null || value === undefined || value === '') return { ok: true, value: null }
  const text = String(value)
  if (!/^\d+$/.test(text)) return { ok: false, value: null }
  const n = Number(text)
  if (!Number.isSafeInteger(n) || n < 0) return { ok: false, value: null }
  return { ok: true, value: n }
}

export function formatFrame(id, event, data) {
  return `id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

function positiveInt(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

export function createEventStream({
  capacity = 200,
  maxClients = 20,
  maxFrameBytes = 16384,
  heartbeatMs = 15000
} = {}) {
  const cap = positiveInt(capacity, 200)
  const clientCap = positiveInt(maxClients, 20)
  const frameCap = positiveInt(maxFrameBytes, 16384)
  const beatMs = Number(heartbeatMs) > 0 ? Math.floor(Number(heartbeatMs)) : 0

  const clients = new Set()
  const buffer = []
  let lastId = 0
  let timer = null

  function writeTo(res, frame) {
    try {
      res.write(frame)
      return true
    } catch {
      clients.delete(res)
      return false
    }
  }

  function broadcast(frame) {
    for (const res of [...clients]) writeTo(res, frame)
  }

  function emit(event, data) {
    if (!EVENT_NAME_RE.test(String(event || ''))) return null
    const id = ++lastId
    let payload = data ?? {}
    let frame = formatFrame(id, event, payload)
    if (Buffer.byteLength(frame) > frameCap) {
      payload = { truncated: true, generatedAt: new Date().toISOString() }
      frame = formatFrame(id, event, payload)
    }
    const record = { id, event, data: payload, frame }
    buffer.push(record)
    while (buffer.length > cap) buffer.shift()
    broadcast(frame)
    return record
  }

  function canAccept() {
    return clients.size < clientCap
  }

  function subscribe(res, lastEventId = null) {
    if (!canAccept()) return { ok: false, reason: 'max_clients', replayed: 0, lastId }
    clients.add(res)
    let replayed = 0
    if (lastEventId !== null && lastEventId !== undefined) {
      const oldest = buffer.length ? buffer[0].id : null
      if (oldest !== null && lastEventId < oldest - 1) {
        writeTo(res, `event: gap\ndata: ${JSON.stringify({ oldestAvailable: oldest, requestedAfter: lastEventId })}\n\n`)
      }
      for (const record of buffer) {
        if (record.id > lastEventId) {
          if (writeTo(res, record.frame)) replayed += 1
        }
      }
    }
    return { ok: true, replayed, lastId }
  }

  function unsubscribe(res) {
    clients.delete(res)
  }

  function heartbeat() {
    const frame = `: heartbeat ${new Date().toISOString()}\n\n`
    broadcast(frame)
    return frame
  }

  function startHeartbeat() {
    if (beatMs > 0 && !timer) {
      timer = setInterval(() => heartbeat(), beatMs)
      timer.unref?.()
    }
    return timer
  }

  function stop() {
    if (timer) clearInterval(timer)
    timer = null
    clients.clear()
  }

  function stats() {
    return {
      clients: clients.size,
      buffered: buffer.length,
      lastId,
      capacity: cap,
      maxClients: clientCap,
      maxFrameBytes: frameCap,
      heartbeatMs: beatMs
    }
  }

  return { emit, subscribe, unsubscribe, heartbeat, startHeartbeat, stop, canAccept, stats }
}
