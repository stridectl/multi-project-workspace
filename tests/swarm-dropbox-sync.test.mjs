import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';

import {
  readDropboxState,
  writeDropboxSyncNote,
  updateDropboxStatusTick,
  acquireDropboxWriteLease,
  releaseDropboxWriteLease
} from '../apps/api/src/toolchain/dispatch/dropbox-sync.js';

const SCRIPT = resolve(new URL('../scripts/swarm-dropbox-sync.mjs', import.meta.url).pathname);

const run = (args, envOverrides = {}) => {
  try {
    const stdout = execFileSync('node', [SCRIPT, ...args], {
      env: { ...process.env, ...envOverrides },
      encoding: 'utf8'
    });
    return { code: 0, ok: true, stdout };
  } catch (err) {
    return { code: err.status ?? 1, ok: false, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
  }
};

const dir = () => mkdtempSync(join(tmpdir(), 'swarm-dbsync-'));
const seed = (target, over = {}) => {
  const status = { revision: 3, handoff_revision: 4, state: 'active', active_case: 'case-1', ...over.status };
  writeFileSync(join(target, 'status.json'), JSON.stringify(status, null, 2));
  writeFileSync(join(target, 'inbox-for-agent.md'), over.inbox ?? '**Based-On-Revision:** `2`\n**Status:** `open`\n');
  return target;
};
const cleanup = (target) => { try { rmSync(target, { recursive: true, force: true }); } catch {} };

describe('swarm-dropbox-sync CLI / unit', () => {
  test('readDropboxState: missing dir => dropbox_dir_missing', () => {
    const res = readDropboxState({ dropboxDir: join(tmpdir(), 'does-not-exist-12345') });
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'dropbox_dir_missing');
  });

  test('CLI --read on missing dir => blocked, exit 2', () => {
    const res = run(['--read', '--dir', join(tmpdir(), 'nope-dir')]);
    assert.equal(res.ok, false);
    assert.equal(res.code, 2);
    assert.match(res.stdout, /blocked/);
  });

  test('writeDropboxSyncNote: NO_UPDATE skips without mutating filesystem', () => {
    const missing = join(tmpdir(), 'nope-write');
    const res = writeDropboxSyncNote({ dropboxDir: missing, disposition: 'NO_UPDATE' });
    assert.equal(res.ok, true);
    assert.equal(res.skipped, true);
    assert.equal(res.reason, 'rule7_skip_empty_no_update');
    assert.ok(!existsSync(missing));
  });

  test('readDropboxState: seeded dir resolves revision and parses inbox', () => {
    const target = seed(dir());
    try {
      const res = readDropboxState({ dropboxDir: target });
      assert.equal(res.ok, true);
      assert.equal(res.revision, 4);
      assert.equal(res.statusSummary.resolvedRevision, 4);
      assert.equal(res.inbox.basedOnRevision, 2);
      assert.equal(res.inbox.status, 'open');
    } finally { cleanup(target); }
  });

  test('CLI --write creates sync note and exits 0 with Based-On-Revision', () => {
    const target = seed(dir());
    try {
      const res = run(['--write', '--dir', target, '--agent', 'tester', '--disposition', 'UPDATE', '--body', 'hello body']);
      assert.equal(res.code, 0, `stderr: ${res.stderr}`);
      const notes = readdirSync(target).filter(f => /-sync-.*\.md$/i.test(f));
      assert.ok(notes.length >= 1, `expected sync note file, found: ${notes.join(', ')}`);
      const content = readFileSync(join(target, notes[0]), 'utf8');
      assert.match(content, /Based-On-Revision:\*\* `4`/);
      assert.match(content, /hello body/);
    } finally { cleanup(target); }
  });

  test('updateDropboxStatusTick bumps handoff_revision and persists status.json', () => {
    const target = seed(dir());
    try {
      const res = updateDropboxStatusTick({
        dropboxDir: target, statusPath: join(target, 'status.json'),
        summary: { line: 'tick', title: 't', body: 'b' }, holder: 't'
      });
      assert.equal(res.ok, true);
      assert.equal(res.previousRevision, 4);
      assert.equal(res.revision, 5);
      const updated = JSON.parse(readFileSync(join(target, 'status.json'), 'utf8'));
      assert.equal(updated.handoff_revision, 5);
      assert.equal(updated.last_swarm_tick.title, 't');
    } finally { cleanup(target); }
  });

  test('CLI --update-status-tick requires --summary-json, exits 2', () => {
    const res = run(['--update-status-tick', '--dir', dir()]);
    assert.equal(res.ok, false);
    assert.equal(res.code, 2);
    assert.match(res.stdout, /summary_json_required/);
  });

  test('CLI --update-status-tick with valid summary bumps revision and exits 0', () => {
    const target = seed(dir());
    try {
      const res = run(['--update-status-tick', '--dir', target, '--status-file', join(target, 'status.json'), '--summary-json', '{"line":"x","title":"t","body":"b"}']);
      assert.equal(res.code, 0, `stderr: ${res.stderr}`);
      const updated = JSON.parse(readFileSync(join(target, 'status.json'), 'utf8'));
      assert.equal(updated.handoff_revision, 5, `expected rev bump from 4 to 5`);
    } finally { cleanup(target); }
  });

  test('write lease: exclusive acquisition; release allows re-acquire', () => {
    const target = dir();
    try {
      const first = acquireDropboxWriteLease({ dropboxDir: target, holder: 'a', runId: 'run-1' });
      assert.equal(first.ok, true);
      const second = acquireDropboxWriteLease({ dropboxDir: target, holder: 'b', runId: 'run-2' });
      assert.equal(second.ok, false);
      assert.equal(second.reason, 'lease_held_by_other');
      const rel = releaseDropboxWriteLease({ dropboxDir: target, runId: 'run-1' });
      assert.equal(rel.ok, true);
      assert.equal(rel.released, true);
      const third = acquireDropboxWriteLease({ dropboxDir: target, holder: 'c', runId: 'run-3' });
      assert.equal(third.ok, true);
    } finally { cleanup(target); }
  });

  test('CLI --read on seeded dir => ok, exit 0, revision in output', () => {
    const target = seed(dir());
    try {
      const res = run(['--read', '--dir', target]);
      assert.equal(res.code, 0, `stderr: ${res.stderr}`);
      assert.match(res.stdout, /ok/);
      assert.match(res.stdout, /rev=4/);
    } finally { cleanup(target); }
  });
});