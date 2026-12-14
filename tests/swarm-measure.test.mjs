import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  measureLedgerPath,
  recordReopenLesson,
  loadDecisionLessons,
  decisionLessonPenalty,
  measureResolvedCases,
  aggregateRelayTelemetry,
  SIBLING_TOKENS,
  DEFAULT_RECENT_WINDOW_MS
} from '../scripts/swarm-measure.mjs';
import { readCase, readCases, writeCase } from '../apps/api/src/toolchain/dispatch/case-registry.js';

function tmpDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function writeJson(p, obj) { mkdirSync(join(p, '..'), { recursive: true }); writeFileSync(p, `${JSON.stringify(obj, null, 2)}\n`); return p; }
function readJson(p) { return JSON.parse(readFileSync(p, 'utf8')); }
function readLines(p) { return readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); }

function resolvedCase(overrides = {}) {
  return {
    id: 'case-1', state: 'resolved', selectedOption: 'safe-a',
    options: [{ id: 'safe-a', label: 'Use the managed cache layer' }],
    findings: { 'safe-a': { ok: true, score: 42, notes: 'all green' } },
    history: [{ event: 'auto_resolved_by_swarm', at: '2026-01-01T00:00:00.000Z' }],
    ...overrides
  };
}

describe('constants and measureLedgerPath', () => {
  test('SIBLING_TOKENS exact', () => {
    assert.deepEqual(SIBLING_TOKENS, ['gemini-api', 'hermes', 'opencode', 'agy', 'copilot', 'cline', 'codex', 'vibe', 'ai-ask-cloudflare', 'ai-ask-gemini', 'ai-ask-openrouter', 'ai-ask-groq', 'ai-ask-nvidia', 'direct-vercel', 'direct-graphn']);
  });
  test('DEFAULT_RECENT_WINDOW_MS is 7 days', () => {
    assert.equal(DEFAULT_RECENT_WINDOW_MS, 7 * 24 * 60 * 60 * 1000);
  });
  test('ledger path is parent/measurements/decision-outcomes.jsonl', (t) => {
    const root = tmpDir(t, 'swarm-measure-path-');
    const caseDir = join(root, 'queue', 'cases');
    assert.equal(measureLedgerPath(caseDir), join(root, 'queue', 'measurements', 'decision-outcomes.jsonl'));
  });
  test('relative caseDir is resolved against cwd', () => {
    const rel = 'some/rel/cases';
    assert.equal(measureLedgerPath(rel), join(resolve(rel, '..'), 'measurements', 'decision-outcomes.jsonl'));
  });
});

describe('recordReopenLesson', () => {
  const row = { caseId: 'case-1', selectedOption: 'safe-a', evidenceScore: 5, evidenceSource: 'boom' };
  const caseObj = { options: [{ id: 'safe-a', label: 'Use the managed cache layer' }] };

  test('null/empty lessonsDir returns null', () => {
    assert.equal(recordReopenLesson(null, row, caseObj), null);
    assert.equal(recordReopenLesson('', row, caseObj), null);
    assert.equal(recordReopenLesson(undefined, row, caseObj), null);
  });

  test('writes lesson with sanitized id, label, tags, fixed now; appends on second call', (t) => {
    const dir = join(tmpDir(t, 'swarm-measure-lesson-'), 'lessons');
    const now = () => '2026-03-01T00:00:00.000Z';
    const lesson = recordReopenLesson(dir, row, caseObj, { now });
    assert.equal(lesson.lessonId, 'LES-DECISION-CASE-1-SAFE-A');
    assert.equal(lesson.category, 'decision-reopen');
    assert.equal(lesson.caseId, 'case-1');
    assert.equal(lesson.failedOption, 'safe-a');
    assert.equal(lesson.failedLabel, 'Use the managed cache layer');
    assert.equal(lesson.evidenceScore, 5);
    assert.equal(lesson.evidenceSource, 'boom');
    assert.deepEqual(lesson.tags, ['managed', 'cache', 'layer']);
    assert.equal(lesson.recordedAt, '2026-03-01T00:00:00.000Z');
    const lines = readLines(join(dir, 'decision-lessons.jsonl'));
    assert.equal(lines.length, 1);
    assert.deepEqual(lines[0], lesson);
    recordReopenLesson(dir, row, caseObj, { now });
    assert.equal(readLines(join(dir, 'decision-lessons.jsonl')).length, 2);
  });

  test('sanitizes weird ids and defaults missing option to na', (t) => {
    const dir = tmpDir(t, 'swarm-measure-lesson2-');
    const lesson = recordReopenLesson(dir, { caseId: 'case 1/x', selectedOption: undefined, evidenceScore: null, evidenceSource: 'no_recorded_finding' }, { options: [] }, { now: () => 'T' });
    assert.equal(lesson.lessonId, 'LES-DECISION-CASE-1-X-NA');
    assert.equal(lesson.failedOption, undefined);
    assert.equal(lesson.failedLabel, null);
    assert.deepEqual(lesson.tags, []);
  });

  test('tags fall back to selectedOption, filter generics, dedupe, require 4+ chars', (t) => {
    const dir = tmpDir(t, 'swarm-measure-tags-');
    const a = recordReopenLesson(dir, { caseId: 'c1', selectedOption: 'codex-runner', evidenceScore: 1, evidenceSource: 'x' }, { options: [{ id: 'codex-runner', label: 'Retry with fallback via route codex' }] });
    assert.deepEqual(a.tags, ['codex']);
    const b = recordReopenLesson(dir, { caseId: 'c2', selectedOption: 'cache-layer', evidenceScore: 1, evidenceSource: 'x' }, { options: [] });
    assert.deepEqual(b.tags, ['cache-layer']);
    const c = recordReopenLesson(dir, { caseId: 'c3', selectedOption: 'opt', evidenceScore: 1, evidenceSource: 'x' }, { options: [{ id: 'opt', label: 'cache cache layer run go api' }] });
    assert.deepEqual(c.tags, ['cache', 'layer']);
    const d = recordReopenLesson(dir, { caseId: 'c4', selectedOption: 's1', evidenceScore: 1, evidenceSource: 'x' }, null);
    assert.equal(d.failedLabel, null);
    assert.deepEqual(d.tags, []);
  });
});

describe('loadDecisionLessons', () => {
  test('null, missing dir, missing file all return []', (t) => {
    assert.deepEqual(loadDecisionLessons(null), []);
    assert.deepEqual(loadDecisionLessons(''), []);
    const root = tmpDir(t, 'swarm-measure-load-');
    assert.deepEqual(loadDecisionLessons(join(root, 'nope')), []);
    assert.deepEqual(loadDecisionLessons(root), []);
  });
  test('parses decision-reopen only, skips corrupt/blank/other lines', (t) => {
    const dir = tmpDir(t, 'swarm-measure-load2-');
    writeFileSync(join(dir, 'decision-lessons.jsonl'), [
      JSON.stringify({ category: 'decision-reopen', lessonId: 'L1' }),
      '',
      '   ',
      'not json {',
      JSON.stringify({ category: 'other', lessonId: 'L2' }),
      JSON.stringify({ category: 'decision-reopen', lessonId: 'L3' }),
      'null',
      ''
    ].join('\n'));
    const out = loadDecisionLessons(dir);
    assert.deepEqual(out.map((l) => l.lessonId), ['L1', 'L3']);
  });
  test('round-trip with recordReopenLesson', (t) => {
    const dir = tmpDir(t, 'swarm-measure-load3-');
    recordReopenLesson(dir, { caseId: 'c9', selectedOption: 'safe-a', evidenceScore: 0, evidenceSource: 'x' }, { options: [{ id: 'safe-a', label: 'managed cache' }] });
    const out = loadDecisionLessons(dir);
    assert.equal(out.length, 1);
    assert.equal(out[0].caseId, 'c9');
  });
});

describe('decisionLessonPenalty', () => {
  const lessons = [{ tags: ['gemini', 'cache'] }, { tags: ['codex'] }, { tags: ['hermes'] }];
  test('no lessons / no overlap / null text => 0', () => {
    assert.equal(decisionLessonPenalty([], 'gemini cache'), 0);
    assert.equal(decisionLessonPenalty(lessons, 'unrelated text'), 0);
    assert.equal(decisionLessonPenalty(lessons, null), 0);
    assert.equal(decisionLessonPenalty(lessons, undefined), 0);
    assert.equal(decisionLessonPenalty([{ tags: [] }, {}], 'gemini'), 0);
  });
  test('15 per matching lesson, break after first tag per lesson', () => {
    assert.equal(decisionLessonPenalty(lessons, 'gemini and cache both'), 15);
    assert.equal(decisionLessonPenalty(lessons, 'gemini codex'), 30);
  });
  test('case-insensitive text matching', () => {
    assert.equal(decisionLessonPenalty(lessons, 'GEMINI rocks'), 15);
  });
  test('default cap 30 and custom maxPenalty', () => {
    assert.equal(decisionLessonPenalty(lessons, 'gemini codex hermes'), 30);
    assert.equal(decisionLessonPenalty(lessons, 'gemini codex hermes', { maxPenalty: 10 }), 10);
    assert.equal(decisionLessonPenalty(lessons, 'gemini codex', { maxPenalty: 100 }), 30);
    assert.equal(decisionLessonPenalty(lessons, 'gemini', { maxPenalty: 0 }), 0);
  });
});

describe('measureResolvedCases - loose-file cases', () => {
  test('null/undefined/missing caseDir returns zero shape', async (t) => {
    for (const d of [null, undefined, '', join(tmpDir(t, 'swarm-measure-missing-'), 'nope')]) {
      const r = await measureResolvedCases(d);
      assert.equal(r.ok, true);
      assert.equal(r.scannedCases, 0);
      assert.equal(r.measuredCount, 0);
      assert.deepEqual(r.measured, []);
      assert.equal(r.ledgerPath, null);
    }
  });

  test('empty dir scans zero', async (t) => {
    const caseDir = tmpDir(t, 'swarm-measure-empty-');
    const r = await measureResolvedCases(caseDir, { apply: true });
    assert.equal(r.scannedCases, 0);
    assert.equal(r.measuredCount, 0);
    assert.equal(r.openCases, 0);
    assert.equal(r.pausedCases, 0);
  });

  test('dry-run measures resolved case without persisting', async (t) => {
    const root = tmpDir(t, 'swarm-measure-dry-');
    const caseDir = join(root, 'cases'); mkdirSync(caseDir, { recursive: true });
    const fp = writeJson(join(caseDir, 'case-1.json'), resolvedCase());
    const before = readJson(fp);
    const r = await measureResolvedCases(caseDir);
    assert.equal(r.ok, true); assert.equal(r.apply, false);
    assert.equal(r.scannedCases, 1); assert.equal(r.measuredCount, 1);
    assert.equal(r.ledgerPath, null);
    const m = r.measured[0];
    assert.equal(m.caseId, 'case-1');
    assert.equal(m.decision, 'resolved');
    assert.equal(m.selectedOption, 'safe-a');
    assert.equal(m.evidenceScore, 42);
    assert.equal(m.evidenceOk, true);
    assert.equal(m.evidenceSource, 'all green');
    assert.equal(m.decisionAt, '2026-01-01T00:00:00.000Z');
    assert.equal(typeof m.measuredAt, 'string');
    assert.ok(!Number.isNaN(Date.parse(m.measuredAt)));
    assert.equal(existsSync(measureLedgerPath(caseDir)), false);
    assert.deepEqual(readJson(fp), before);
  });

  test('apply appends ledger, adds measured_by_swarm history, idempotent', async (t) => {
    const root = tmpDir(t, 'swarm-measure-apply-');
    const caseDir = join(root, 'cases'); mkdirSync(caseDir, { recursive: true });
    const fp = writeJson(join(caseDir, 'case-1.json'), resolvedCase());
    const lessonsDir = join(root, 'lessons');
    const r1 = await measureResolvedCases(caseDir, { apply: true, lessonsDir });
    assert.equal(r1.measuredCount, 1);
    assert.equal(r1.ledgerPath, measureLedgerPath(caseDir));
    const rows = readLines(r1.ledgerPath);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].caseId, 'case-1');
    assert.equal(rows[0].decision, 'resolved');
    const saved = readJson(fp);
    assert.equal(saved.history.length, 2);
    assert.equal(saved.history[1].event, 'measured_by_swarm');
    assert.equal(saved.history[1].evidenceScore, 42);
    assert.equal(saved.history[1].evidenceOk, true);
    assert.equal(saved.history[1].at, rows[0].measuredAt);
    const r2 = await measureResolvedCases(caseDir, { apply: true, lessonsDir });
    assert.equal(r2.scannedCases, 1);
    assert.equal(r2.measuredCount, 0);
    assert.equal(readLines(r1.ledgerPath).length, 1);
  });

  test('reopen on failing finding: dry-run reports, apply reopens case + lesson', async (t) => {
    const root = tmpDir(t, 'swarm-measure-reopen-');
    const caseDir = join(root, 'cases'); mkdirSync(caseDir, { recursive: true });
    const lessonsDir = join(root, 'lessons');
    const fp = writeJson(join(caseDir, 'case-1.json'), resolvedCase({
      findings: { 'safe-a': { ok: false, score: 5, notes: 'boom' } }
    }));
    const dry = await measureResolvedCases(caseDir, { lessonsDir });
    assert.equal(dry.measured[0].decision, 'reopen');
    assert.equal(dry.measured[0].evidenceOk, false);
    assert.equal(existsSync(join(lessonsDir, 'decision-lessons.jsonl')), false);
    const applied = await measureResolvedCases(caseDir, { apply: true, lessonsDir });
    assert.equal(applied.measuredCount, 1);
    assert.equal(applied.measured[0].decision, 'reopen');
    const saved = readJson(fp);
    assert.equal(saved.state, 'open_case');
    assert.equal(saved.selectedOption, null);
    const last = saved.history[saved.history.length - 1];
    assert.equal(last.event, 'reopened_by_measurement');
    assert.equal(last.evidenceScore, 5);
    assert.equal(last.evidenceOk, false);
    assert.equal(last.failedOption, 'safe-a');
    const lessons = loadDecisionLessons(lessonsDir);
    assert.equal(lessons.length, 1);
    assert.equal(lessons[0].failedOption, 'safe-a');
    assert.equal(lessons[0].failedLabel, 'Use the managed cache layer');
    assert.deepEqual(lessons[0].tags, ['managed', 'cache', 'layer']);
    assert.equal(lessons[0].evidenceSource, 'boom');
  });

  test('re-resolved case with new decisionAt is measured again (ledger key is caseId|decisionAt)', async (t) => {
    const root = tmpDir(t, 'swarm-measure-remeasure-');
    const caseDir = join(root, 'cases'); mkdirSync(caseDir, { recursive: true });
    const fp = writeJson(join(caseDir, 'case-1.json'), resolvedCase());
    const lessonsDir = join(root, 'lessons');
    await measureResolvedCases(caseDir, { apply: true, lessonsDir });
    const c = readJson(fp);
    c.state = 'resolved'; c.selectedOption = 'safe-a';
    c.history.push({ event: 'auto_resolved_by_swarm', at: '2026-02-01T00:00:00.000Z' });
    writeJson(fp, c);
    const r = await measureResolvedCases(caseDir, { apply: true, lessonsDir });
    assert.equal(r.measuredCount, 1);
    assert.equal(r.measured[0].decisionAt, '2026-02-01T00:00:00.000Z');
    assert.equal(readLines(r.ledgerPath).length, 2);
  });

  test('pre-existing ledger row skips; corrupt ledger lines tolerated', async (t) => {
    const root = tmpDir(t, 'swarm-measure-ledger-');
    const caseDir = join(root, 'cases'); mkdirSync(caseDir, { recursive: true });
    const lessonsDir = join(root, 'lessons');
    writeJson(join(caseDir, 'case-1.json'), resolvedCase());
    const ledgerPath = measureLedgerPath(caseDir);
    mkdirSync(join(ledgerPath, '..'), { recursive: true });
    writeFileSync(ledgerPath, 'corrupt line\n' + JSON.stringify({ caseId: 'case-1', decisionAt: '2026-01-01T00:00:00.000Z', decision: 'resolved' }) + '\n\n');
    const r = await measureResolvedCases(caseDir, { apply: true, lessonsDir });
    assert.equal(r.measuredCount, 0);
    const validRows = readFileSync(ledgerPath, 'utf8').split('\n').filter(Boolean).filter((l) => { try { JSON.parse(l); return true; } catch { return false; } });
    assert.equal(validRows.length, 1);
  });

  test('counts open/paused; open not measured; pause_operator history counts paused but still measurable', async (t) => {
    const root = tmpDir(t, 'swarm-measure-counts-');
    const caseDir = join(root, 'cases'); mkdirSync(caseDir, { recursive: true });
    writeJson(join(caseDir, 'a.json'), resolvedCase({ id: 'open-1', state: 'open_case' }));
    writeJson(join(caseDir, 'b.json'), resolvedCase({ id: 'paused-1', state: 'paused_case' }));
    writeJson(join(caseDir, 'c.json'), resolvedCase({
      id: 'resumed-1',
      history: [
        { event: 'pause_operator', at: '2025-12-01T00:00:00.000Z' },
        { event: 'auto_resolved_by_swarm', at: '2026-01-02T00:00:00.000Z' }
      ]
    }));
    const r = await measureResolvedCases(caseDir);
    assert.equal(r.scannedCases, 3);
    assert.equal(r.openCases, 1);
    assert.equal(r.pausedCases, 2);
    assert.equal(r.measuredCount, 1);
    assert.equal(r.measured[0].caseId, 'resumed-1');
    assert.equal(r.measured[0].decisionAt, '2026-01-02T00:00:00.000Z');
  });

  test('decisionAt uses LAST auto_resolved_by_swarm history event', async (t) => {
    const root = tmpDir(t, 'swarm-measure-lastat-');
    const caseDir = join(root, 'cases'); mkdirSync(caseDir, { recursive: true });
    writeJson(join(caseDir, 'case-1.json'), resolvedCase({
      history: [
        { event: 'auto_resolved_by_swarm', at: '2026-01-01T00:00:00.000Z' },
        { event: 'something_else', at: '2026-01-05T00:00:00.000Z' },
        { event: 'auto_resolved_by_swarm', at: '2026-01-09T00:00:00.000Z' }
      ]
    }));
    const r = await measureResolvedCases(caseDir);
    assert.equal(r.measured[0].decisionAt, '2026-01-09T00:00:00.000Z');
  });

  test('no-finding case: evidence nulls + no_recorded_finding, decision resolved', async (t) => {
    const root = tmpDir(t, 'swarm-measure-nofinding-');
    const caseDir = join(root, 'cases'); mkdirSync(caseDir, { recursive: true });
    writeJson(join(caseDir, 'case-1.json'), resolvedCase({ findings: {}, history: [] }));
    const r = await measureResolvedCases(caseDir);
    const m = r.measured[0];
    assert.equal(m.decision, 'resolved');
    assert.equal(m.evidenceScore, null);
    assert.equal(m.evidenceOk, null);
    assert.equal(m.evidenceSource, 'no_recorded_finding');
    assert.equal(m.decisionAt, null);
  });

  test('underscore finding key fallback; non-number score null; missing ok counts ok', async (t) => {
    const root = tmpDir(t, 'swarm-measure-finding-');
    const caseDir = join(root, 'cases'); mkdirSync(caseDir, { recursive: true });
    writeJson(join(caseDir, 'a.json'), resolvedCase({ id: 'u1', selectedOption: 'safe-a', findings: { safe_a: { ok: true, score: 7, notes: 'underscored' } } }));
    writeJson(join(caseDir, 'b.json'), resolvedCase({ id: 'u2', findings: { 'safe-a': { ok: true, score: 'high', notes: 'n2' } } }));
    writeJson(join(caseDir, 'c.json'), resolvedCase({ id: 'u3', findings: { 'safe-a': { score: 9, notes: 'n3' } } }));
    const r = await measureResolvedCases(caseDir);
    const byId = Object.fromEntries(r.measured.map((m) => [m.caseId, m]));
    assert.equal(byId.u1.evidenceScore, 7);
    assert.equal(byId.u1.evidenceSource, 'underscored');
    assert.equal(byId.u2.evidenceScore, null);
    assert.equal(byId.u2.evidenceOk, true);
    assert.equal(byId.u3.evidenceOk, true);
    assert.equal(byId.u3.decision, 'resolved');
  });

  test('corrupt json, seed.json, and non-json files ignored', async (t) => {
    const root = tmpDir(t, 'swarm-measure-skip-');
    const caseDir = join(root, 'cases'); mkdirSync(caseDir, { recursive: true });
    writeFileSync(join(caseDir, 'bad.json'), 'not json {');
    writeJson(join(caseDir, 'seed.json'), resolvedCase({ id: 'seeded' }));
    writeFileSync(join(caseDir, 'notes.txt'), 'hello');
    writeJson(join(caseDir, 'good.json'), resolvedCase({ id: 'good-1' }));
    const r = await measureResolvedCases(caseDir);
    assert.equal(r.scannedCases, 1);
    assert.equal(r.measuredCount, 1);
    assert.equal(r.measured[0].caseId, 'good-1');
  });

  test('history not an array does not crash; apply creates measured history', async (t) => {
    const root = tmpDir(t, 'swarm-measure-nohist-');
    const caseDir = join(root, 'cases'); mkdirSync(caseDir, { recursive: true });
    const c = resolvedCase(); delete c.history;
    const fp = writeJson(join(caseDir, 'case-1.json'), c);
    const r = await measureResolvedCases(caseDir, { apply: true, lessonsDir: join(root, 'lessons') });
    assert.equal(r.measuredCount, 1);
    assert.equal(r.measured[0].decisionAt, null);
    const saved = readJson(fp);
    assert.equal(saved.history.length, 1);
    assert.equal(saved.history[0].event, 'measured_by_swarm');
  });
});

describe('measureResolvedCases - sqlite registry cases', () => {
  test('decided case with JSON rationale measured from decision_rationale; apply persists + idempotent', async (t) => {
    const root = tmpDir(t, 'swarm-measure-sqlite-');
    const caseDir = join(root, 'queue', 'cases'); mkdirSync(caseDir, { recursive: true });
    const lessonsDir = join(root, 'lessons');
    writeCase(caseDir, {
      id: 'gov-1', state: 'decided',
      options: [{ id: 'opt-a', label: 'Managed cache probe' }],
      findings: {}, history: [],
      decision: { selected_option: 'opt-a', decided_at: '2026-02-01T00:00:00.000Z', decision_rationale: JSON.stringify({ rationale: 'highest sandbox score' }) }
    });
    const dry = await measureResolvedCases(caseDir, { lessonsDir });
    assert.equal(dry.scannedCases, 1);
    assert.equal(dry.measuredCount, 1);
    assert.equal(dry.measured[0].decision, 'resolved');
    assert.equal(dry.measured[0].selectedOption, 'opt-a');
    assert.equal(dry.measured[0].evidenceSource, 'decision_rationale:highest sandbox score');
    assert.equal(dry.measured[0].decisionAt, '2026-02-01T00:00:00.000Z');
    assert.equal(dry.measured[0].evidenceOk, null);
    assert.equal(dry.ledgerPath, null);
    assert.equal(readCase(caseDir, 'gov-1').history.length, 0);

    const applied = await measureResolvedCases(caseDir, { apply: true, lessonsDir });
    assert.equal(applied.measuredCount, 1);
    const saved = readCase(caseDir, 'gov-1');
    assert.equal(saved.history[saved.history.length - 1].event, 'measured_by_swarm');
    const again = await measureResolvedCases(caseDir, { apply: true, lessonsDir });
    assert.equal(again.measuredCount, 0);
  });

  test('closed without decision not measurable; closed with decision measurable', async (t) => {
    const root = tmpDir(t, 'swarm-measure-closed-');
    const caseDir = join(root, 'cases'); mkdirSync(caseDir, { recursive: true });
    writeCase(caseDir, { id: 'closed-nodec', state: 'closed', options: [{ id: 'o1', label: 'x' }], findings: {}, history: [] });
    writeCase(caseDir, {
      id: 'closed-dec', state: 'closed', options: [{ id: 'o1', label: 'x' }], findings: {}, history: [],
      decision: { selected_option: 'o1', decided_at: '2026-02-02T00:00:00.000Z', decision_rationale: 'plain reason' }
    });
    const r = await measureResolvedCases(caseDir);
    assert.equal(r.scannedCases, 2);
    assert.equal(r.measuredCount, 1);
    assert.equal(r.measured[0].caseId, 'closed-dec');
    assert.equal(r.measured[0].evidenceSource, 'decision_rationale:plain reason');
  });

  test('plain-text rationale trimmed and truncated at 300 chars', async (t) => {
    const root = tmpDir(t, 'swarm-measure-trunc-');
    const caseDir = join(root, 'cases'); mkdirSync(caseDir, { recursive: true });
    writeCase(caseDir, {
      id: 'long-1', state: 'decided', options: [{ id: 'o1', label: 'x' }], findings: {}, history: [],
      decision: { selected_option: 'o1', decided_at: '2026-02-03T00:00:00.000Z', decision_rationale: '  ' + 'a'.repeat(400) + '  ' }
    });
    const r = await measureResolvedCases(caseDir);
    assert.equal(r.measured[0].evidenceSource, 'decision_rationale:' + 'a'.repeat(300));
  });

  test('empty/whitespace rationale and rationale-option mismatch fall back to no_recorded_finding', async (t) => {
    const root = tmpDir(t, 'swarm-measure-rationale-');
    const caseDir = join(root, 'cases'); mkdirSync(caseDir, { recursive: true });
    writeCase(caseDir, {
      id: 'empty-rat', state: 'decided', options: [{ id: 'o1', label: 'x' }], findings: {}, history: [],
      decision: { selected_option: 'o1', decided_at: '2026-02-01T00:00:00.000Z', decision_rationale: '   ' }
    });
    writeCase(caseDir, {
      id: 'mismatch', state: 'decided', selectedOption: 'o1', options: [{ id: 'o1', label: 'x' }, { id: 'o2', label: 'y' }], findings: {}, history: [],
      decision: { selected_option: 'o2', decided_at: '2026-02-01T00:00:00.000Z', decision_rationale: 'chose o2' }
    });
    writeCase(caseDir, {
      id: 'json-norat', state: 'decided', options: [{ id: 'o1', label: 'x' }], findings: {}, history: [],
      decision: { selected_option: 'o1', decided_at: '2026-02-01T00:00:00.000Z', decision_rationale: JSON.stringify({ other: 1 }) }
    });
    const r = await measureResolvedCases(caseDir);
    const byId = Object.fromEntries(r.measured.map((m) => [m.caseId, m]));
    assert.equal(byId['empty-rat'].evidenceSource, 'no_recorded_finding');
    assert.equal(byId.mismatch.evidenceSource, 'no_recorded_finding');
    assert.equal(byId.mismatch.selectedOption, 'o1');
    // JSON without string rationale: JSON.parse succeeds but rationale stays the raw string.
    assert.equal(byId['json-norat'].evidenceSource, 'decision_rationale:{"other":1}');
  });

  test('finding notes take precedence; empty notes fall through to rationale', async (t) => {
    const root = tmpDir(t, 'swarm-measure-notes-');
    const caseDir = join(root, 'cases'); mkdirSync(caseDir, { recursive: true });
    const base = {
      state: 'decided', selectedOption: 'o1', options: [{ id: 'o1', label: 'x' }], history: [],
      decision: { selected_option: 'o1', decided_at: '2026-02-01T00:00:00.000Z', decision_rationale: 'rat text' }
    };
    writeCase(caseDir, { ...base, id: 'with-notes', findings: { o1: { ok: true, score: 3, notes: 'finding notes' } } });
    writeCase(caseDir, { ...base, id: 'empty-notes', findings: { o1: { ok: true, score: 3, notes: '' } } });
    const r = await measureResolvedCases(caseDir);
    const byId = Object.fromEntries(r.measured.map((m) => [m.caseId, m]));
    assert.equal(byId['with-notes'].evidenceSource, 'finding notes');
    assert.equal(byId['empty-notes'].evidenceSource, 'decision_rationale:rat text');
  });

  test('sqlite reopen: failing finding reopens case and writes lesson', async (t) => {
    const root = tmpDir(t, 'swarm-measure-sql-reopen-');
    const caseDir = join(root, 'cases'); mkdirSync(caseDir, { recursive: true });
    const lessonsDir = join(root, 'lessons');
    writeCase(caseDir, {
      id: 'gov-reopen', state: 'decided', selectedOption: 'opt-a',
      options: [{ id: 'opt-a', label: 'Managed cache probe' }],
      findings: { 'opt-a': { ok: false, score: 3, notes: 'bad result' } }, history: [],
      decision: { selected_option: 'opt-a', decided_at: '2026-02-04T00:00:00.000Z', decision_rationale: 'looked best' }
    });
    const r = await measureResolvedCases(caseDir, { apply: true, lessonsDir });
    assert.equal(r.measuredCount, 1);
    assert.equal(r.measured[0].decision, 'reopen');
    assert.equal(r.measured[0].evidenceSource, 'bad result');
    const saved = readCase(caseDir, 'gov-reopen');
    assert.equal(saved.state, 'open_case');
    assert.equal(saved.selectedOption, null);
    assert.equal(saved.history[saved.history.length - 1].event, 'reopened_by_measurement');
    const lessons = loadDecisionLessons(lessonsDir);
    assert.equal(lessons.length, 1);
    assert.equal(lessons[0].failedLabel, 'Managed cache probe');
    assert.deepEqual(lessons[0].tags, ['managed', 'cache', 'probe']);
  });

  test('readCases integration: multiple sqlite cases scanned in order', async (t) => {
    const root = tmpDir(t, 'swarm-measure-sqlite-multi-');
    const caseDir = join(root, 'cases'); mkdirSync(caseDir, { recursive: true });
    writeCase(caseDir, { id: 'b-open', state: 'open_case', options: [], findings: {}, history: [] });
    writeCase(caseDir, {
      id: 'a-decided', state: 'decided', options: [{ id: 'o1', label: 'x' }], findings: {}, history: [],
      decision: { selected_option: 'o1', decided_at: '2026-02-01T00:00:00.000Z', decision_rationale: 'r' }
    });
    assert.equal(readCases(caseDir).length, 2);
    const r = await measureResolvedCases(caseDir);
    assert.equal(r.scannedCases, 2);
    assert.equal(r.openCases, 1);
    assert.equal(r.measuredCount, 1);
  });
});

describe('aggregateRelayTelemetry', () => {
  const NOW = 1_750_000_000_000;
  const DAY = 24 * 60 * 60 * 1000;
  function writeReport(dir, name, doc, mtimeMs) {
    const p = join(dir, name);
    writeFileSync(p, typeof doc === 'string' ? doc : JSON.stringify(doc));
    if (mtimeMs !== undefined) utimesSync(p, new Date(mtimeMs), new Date(mtimeMs));
    return p;
  }
  function emptyAgg() {
    return {
      attemptsTotal: 0, ok: 0, failureClasses: {}, failureClassesByToken: {}, missingTelemetryReports: 0,
      cacheUsage: { attemptsWithUsage: 0, cachedInputTokens: 0, inputTokens: 0, byPool: {} },
      failureClassesRecent: {}, failureClassesHistorical: {}, failureClassesBackfilled: {}
    };
  }

  test('null/missing/empty dir returns zero aggregate with full shape', (t) => {
    assert.deepEqual(aggregateRelayTelemetry(null, { nowMs: NOW }), emptyAgg());
    assert.deepEqual(aggregateRelayTelemetry(undefined, { nowMs: NOW }), emptyAgg());
    const dir = tmpDir(t, 'swarm-measure-agg-empty-');
    assert.deepEqual(aggregateRelayTelemetry(dir, { nowMs: NOW }), emptyAgg());
    assert.deepEqual(aggregateRelayTelemetry(join(dir, 'nope'), { nowMs: NOW }), emptyAgg());
  });

  test('windows + top-level attemptedModels, ok counts, explicit failures, token attribution', (t) => {
    const dir = tmpDir(t, 'swarm-measure-agg1-');
    writeReport(dir, 'relay-pipeline-recent.json', {
      windows: [{ attemptedModels: [
        { status: 'ok', model: 'gemini-api-x', usage: { input_tokens: 100, cached_input_tokens: 40 } },
        { status: 'ok_no_findings', model: 'agy-y' },
        { status: 'failed', failureClass: 'rpm_throttled', model: 'gemini-3.8-flash' },
        { status: 'failed', failureClass: 'auth_failure', model: 'opencode-cli-1', pool: 'pool-a', usage: { prompt_tokens: 50, prompt_tokens_details: { cached_tokens: 5 } } },
        { status: 'failed', failureClass: 'transient' }
      ] }]
    }, NOW);
    writeReport(dir, 'relay-pipeline-old.json', {
      attemptedModels: [
        { status: 'failed', stderrTail: 'Error 429: too many requests', model: 'agy-claude-1' },
        { status: 'exit_null', model: 'codex-mini' },
        { status: 'exit_2', model: 'hermes-2' },
        { status: 'failed', stderrTail: 'something odd happened', model: 'weird-1' }
      ]
    }, NOW - 8 * DAY);
    writeReport(dir, 'relay-pipeline-empty.json', { windows: [{ attemptedModels: [] }] }, NOW);
    writeReport(dir, 'relay-pipeline-corrupt.json', 'not json {', NOW);
    writeReport(dir, 'other.json', { windows: [{ attemptedModels: [{ status: 'ok', model: 'agy-z' }] }] }, NOW);

    const agg = aggregateRelayTelemetry(dir, { nowMs: NOW });
    assert.equal(agg.attemptsTotal, 9);
    assert.equal(agg.ok, 2);
    assert.equal(agg.missingTelemetryReports, 1);
    assert.deepEqual(agg.failureClasses, {
      rpm_throttled: 2, auth_failure: 1, transient: 1, stall_killed: 1, legacy_exit_failure: 1, unclassified: 1
    });
    assert.deepEqual(agg.failureClassesRecent, { rpm_throttled: 1, auth_failure: 1, transient: 1 });
    assert.deepEqual(agg.failureClassesHistorical, { rpm_throttled: 1, stall_killed: 1, legacy_exit_failure: 1, unclassified: 1 });
    assert.deepEqual(agg.failureClassesBackfilled, { stall_killed: 1, legacy_exit_failure: 1 });
    assert.deepEqual(agg.failureClassesByToken, { 'gemini-api': 1, opencode: 1, agy: 1, codex: 1, hermes: 1 });
    assert.deepEqual(agg.cacheUsage, {
      attemptsWithUsage: 2, cachedInputTokens: 45, inputTokens: 150,
      byPool: {
        unknown: { attemptsWithUsage: 1, cachedInputTokens: 40, inputTokens: 100 },
        'pool-a': { attemptsWithUsage: 1, cachedInputTokens: 5, inputTokens: 50 }
      }
    });
  });

  test('derived artifacts and mirrored attempts do not duplicate or inflate telemetry gaps', (t) => {
    const dir = tmpDir(t, 'swarm-measure-derived-');
    const attempts = [{ status: 'ok', model: 'hermes-test' }, { status: 'exit_null', model: 'cline-test' }];
    writeReport(dir, 'relay-pipeline-run-r1-w1-hermes.json', { attemptedModels: attempts }, NOW);
    writeReport(dir, 'relay-pipeline-run-summary.json', { windows: [{ attemptedModels: attempts }] }, NOW);
    writeReport(dir, 'relay-pipeline-run-findings.json', { findings: ['reviewed'] }, NOW);

    const agg = aggregateRelayTelemetry(dir, { nowMs: NOW });
    assert.equal(agg.attemptsTotal, 2);
    assert.equal(agg.ok, 1);
    assert.equal(agg.missingTelemetryReports, 0);
    assert.deepEqual(agg.failureClasses, { stall_killed: 1 });
  });

  test('recent vs historical boundary and custom recentWindowMs', (t) => {
    const dir = tmpDir(t, 'swarm-measure-agg-window-');
    const mk = (name, mtime) => writeReport(dir, name, { attemptedModels: [{ status: 'failed', failureClass: 'transient', model: 'agy-1' }] }, mtime);
    mk('relay-pipeline-any.json', NOW - 2 * DAY);
    let agg = aggregateRelayTelemetry(dir, { nowMs: NOW });
    assert.deepEqual(agg.failureClassesRecent, { transient: 1 });
    assert.deepEqual(agg.failureClassesHistorical, {});
    agg = aggregateRelayTelemetry(dir, { nowMs: NOW, recentWindowMs: DAY });
    assert.deepEqual(agg.failureClassesRecent, {});
    assert.deepEqual(agg.failureClassesHistorical, { transient: 1 });
    // boundary: exactly window old is still recent (<=)
    const dir2 = tmpDir(t, 'swarm-measure-agg-boundary-');
    writeReport(dir2, 'relay-pipeline-edge.json', { attemptedModels: [{ status: 'failed', failureClass: 'transient', model: 'agy-1' }] }, NOW - DEFAULT_RECENT_WINDOW_MS);
    agg = aggregateRelayTelemetry(dir2, { nowMs: NOW });
    assert.deepEqual(agg.failureClassesRecent, { transient: 1 });
    const dir3 = tmpDir(t, 'swarm-measure-agg-boundary2-');
    writeReport(dir3, 'relay-pipeline-edge.json', { attemptedModels: [{ status: 'failed', failureClass: 'transient', model: 'agy-1' }] }, NOW - DEFAULT_RECENT_WINDOW_MS - 1);
    agg = aggregateRelayTelemetry(dir3, { nowMs: NOW });
    assert.deepEqual(agg.failureClassesHistorical, { transient: 1 });
  });

  test('backfill classification: auth, transient, signal stall, cli_outcome_failed; patterns from error field', (t) => {
    const dir = tmpDir(t, 'swarm-measure-agg-backfill-');
    writeReport(dir, 'relay-pipeline-b.json', { attemptedModels: [
      { status: 'failed', stderrTail: '401 Unauthorized: invalid api key', model: 'copilot-1' },
      { status: 'failed', error: '503 service unavailable, timeout', model: 'cline-1' },
      { status: 'failed', signal: 'SIGKILL', model: 'vibe-1' },
      { status: 'cli_outcome_failed', model: 'direct-vercel-1' },
      { status: 'cli_outcome_failed', model: 'direct-graphn-1' },
      { status: 'cli_outcome_failed', model: 'ai-ask-cloudflare-1' },
      { status: 'cli_outcome_failed', model: 'ai-ask-groq-1' },
      { status: 'failed', stderrTail: 'Forbidden 403', model: 'unknownthing' }
    ] }, NOW);
    const agg = aggregateRelayTelemetry(dir, { nowMs: NOW });
    assert.equal(agg.attemptsTotal, 8);
    assert.deepEqual(agg.failureClasses, { auth_failure: 2, transient: 1, stall_killed: 1, legacy_cli_outcome_failed: 4 });
    assert.deepEqual(agg.failureClassesBackfilled, { stall_killed: 1, legacy_cli_outcome_failed: 4 });
    assert.deepEqual(agg.failureClassesByToken, { copilot: 1, cline: 1, vibe: 1, 'direct-vercel': 1, 'direct-graphn': 1, 'ai-ask-cloudflare': 1, 'ai-ask-groq': 1 });
    assert.deepEqual(agg.failureClassesRecent, agg.failureClasses);
  });

  test('cache usage variants: empty usage object, prompt_tokens only, unknown pool', (t) => {
    const dir = tmpDir(t, 'swarm-measure-agg-cache-');
    writeReport(dir, 'relay-pipeline-c.json', { attemptedModels: [
      { status: 'ok', model: 'agy-1', usage: {} },
      { status: 'ok', model: 'agy-1', usage: { prompt_tokens: 20 } },
      { status: 'ok', model: 'agy-1' },
      { status: 'failed', failureClass: 'transient', model: 'agy-1', usage: { input_tokens: 'NaN-ish', cached_input_tokens: 3 }, pool: 'p1' }
    ] }, NOW);
    const agg = aggregateRelayTelemetry(dir, { nowMs: NOW });
    assert.equal(agg.cacheUsage.attemptsWithUsage, 3);
    assert.equal(agg.cacheUsage.inputTokens, 20);
    assert.equal(agg.cacheUsage.cachedInputTokens, 3);
    assert.deepEqual(agg.cacheUsage.byPool, {
      unknown: { attemptsWithUsage: 2, cachedInputTokens: 0, inputTokens: 20 },
      p1: { attemptsWithUsage: 1, cachedInputTokens: 3, inputTokens: 0 }
    });
  });

  test('reports with windows lacking attemptedModels, malformed docs never throw', (t) => {
    const dir = tmpDir(t, 'swarm-measure-agg-malformed-');
    writeReport(dir, 'relay-pipeline-m1.json', { windows: [null, {}, { attemptedModels: 'nope' }] }, NOW);
    writeReport(dir, 'relay-pipeline-m2.json', { unrelated: true }, NOW);
    writeReport(dir, 'relay-pipeline-m3.json', 'null', NOW);
    writeReport(dir, 'relay-pipeline-m4.json', '[1,2]', NOW);
    const agg = aggregateRelayTelemetry(dir, { nowMs: NOW });
    assert.equal(agg.attemptsTotal, 0);
    assert.equal(agg.missingTelemetryReports, 4);
    assert.deepEqual(agg.failureClasses, {});
  });

  test('defaults: nowMs defaults to Date.now (fresh file is recent)', (t) => {
    const dir = tmpDir(t, 'swarm-measure-agg-default-');
    writeReport(dir, 'relay-pipeline-fresh.json', { attemptedModels: [{ status: 'failed', failureClass: 'rpm_throttled', model: 'gemini-x' }] });
    const agg = aggregateRelayTelemetry(dir);
    assert.deepEqual(agg.failureClassesRecent, { rpm_throttled: 1 });
    assert.deepEqual(agg.failureClassesByToken, { 'gemini-api': 1 });
  });
});
