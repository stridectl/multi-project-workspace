// Pure parser/validator: no fs, network, child_process, or state access.
import { createPublicKey, verify } from 'node:crypto';

const TYPES = ['pause', 'resume', 'verdict', 'authorize_j3'];
const MAX_BYTES = 16 * 1024;
const MAX_TTL_MS = 24 * 3600 * 1000;
const FUTURE_SKEW_MS = 5 * 60 * 1000;
const SHA256_RE = /^[0-9a-f]{64}$/;
const SIG_RE = /^[0-9a-f]{128}$/;
const ENVELOPE = ['v', 'id', 'type', 'issuedAt', 'expiresAt', 'issuer', 'sig', 'payload'];

export function canonicalize(v) {
  if (Array.isArray(v)) return `[${v.map(canonicalize).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalize(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v);
}

export function signingInput(directive) {
  const { sig: _sig, ...rest } = directive;
  return Buffer.from(canonicalize(rest), 'utf8');
}

const keysOnly = (o, allowed) => Object.keys(o).every((k) => allowed.includes(k));
const isStr = (s, max) => typeof s === 'string' && s.length <= max;

function validatePayload(type, p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return false;
  switch (type) {
    case 'pause':
    case 'resume':
      return keysOnly(p, ['reason']) && isStr(p.reason, 200);
    case 'verdict':
      return keysOnly(p, ['caseId', 'decision', 'note']) && typeof p.caseId === 'string' &&
        /^[A-Z0-9-]+$/.test(p.caseId) && ['approve', 'reject', 'defer'].includes(p.decision) &&
        (p.note === undefined || isStr(p.note, 500));
    case 'authorize_j3':
      return keysOnly(p, ['target', 'sha256', 'scope']) && isStr(p.target, 500) && p.target.length > 0 &&
        typeof p.sha256 === 'string' && SHA256_RE.test(p.sha256) && isStr(p.scope, 100) && p.scope.length > 0;
    default:
      return false;
  }
}

function checkOne(raw, ctx) {
  if (typeof raw !== 'string') return 'not_string';
  if (Buffer.byteLength(raw, 'utf8') > MAX_BYTES) return 'oversize';
  let d;
  try { d = JSON.parse(raw); } catch { return 'invalid_json'; }
  if (!d || typeof d !== 'object' || Array.isArray(d)) return 'schema';
  if (!keysOnly(d, ENVELOPE) || !ENVELOPE.every((k) => k in d)) return 'schema';
  if (d.v !== 1 || !isStr(d.id, 100) || !d.id || !TYPES.includes(d.type)) return 'schema';
  if (!isStr(d.issuer, 100) || !isStr(d.issuedAt, 40) || !isStr(d.expiresAt, 40)) return 'schema';
  if (typeof d.sig !== 'string' || !SIG_RE.test(d.sig)) return 'schema';
  if (!validatePayload(d.type, d.payload)) return 'schema';
  const entry = ctx.allowlist?.[d.issuer];
  if (!entry || !entry.publicKey) return 'unknown_issuer';
  let ok = false;
  try {
    const key = createPublicKey(entry.publicKey);
    ok = key.asymmetricKeyType === 'ed25519' &&
      verify(null, signingInput(d), key, Buffer.from(d.sig, 'hex'));
  } catch { ok = false; }
  if (!ok) return 'bad_signature';
  const iss = Date.parse(d.issuedAt);
  const exp = Date.parse(d.expiresAt);
  if (Number.isNaN(iss) || Number.isNaN(exp)) return 'bad_time';
  if (exp <= iss || exp - iss > MAX_TTL_MS) return 'bad_ttl';
  if (exp <= ctx.now) return 'expired';
  if (iss > ctx.now + FUTURE_SKEW_MS) return 'future_dated';
  if (ctx.seen.has(d.id)) return 'duplicate';
  ctx.seen.add(d.id);
  ctx.directive = d;
  return null;
}

export function parseDirectives(rawItems, { now = Date.now(), allowlist, seenIds = [] } = {}) {
  const accepted = [];
  const rejected = [];
  if (!allowlist || !Object.keys(allowlist).length) {
    return { accepted, rejected: [{ reason: 'missing_allowlist', source: null }], degraded: true };
  }
  const seen = new Set(seenIds);
  for (const item of rawItems ?? []) {
    const ctx = { now, allowlist, seen };
    let reason;
    try { reason = checkOne(item?.raw, ctx); } catch { reason = 'exception'; }
    if (reason) rejected.push({ reason, source: item?.source ?? null });
    else accepted.push({ ...ctx.directive, source: item.source });
  }
  accepted.sort((a, b) => Date.parse(a.issuedAt) - Date.parse(b.issuedAt));
  return { accepted, rejected, degraded: false };
}
