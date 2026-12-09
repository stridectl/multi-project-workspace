import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  applyPublishGate, deterministicRoundReview, isBackupArtifact, modifiedFilesSince,
  pendingFilesSinceHead, readReviewVerdict, rejectRoundCleanup, roundBaseSha
} from '../scripts/swarm-publish-gate.mjs';
import {
  createRecoveryBackup, protectedWriteFile
} from '../apps/api/src/toolchain/dispatch/mutation-guard.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function git(cwd, ...args) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${res.status}): ${res.stderr || res.stdout}`);
  }
  return (res.stdout || '').trim();
}

function makeRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'swarm-publish-gate-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function writeFile(repoDir, relPath, content) {
  const abs = join(repoDir, relPath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content);
  return abs;
}

/** A temp workspace holding an initialized repo (branch `master`, one commit). */
function makeWorkspace(t) {
  const root = makeRoot(t);
  const repoDir = join(root, 'repo');
  mkdirSync(repoDir, { recursive: true });
  git(repoDir, 'init', '-b', 'master');
  git(repoDir, 'config', 'user.name', 'Publish Gate Tests');
  git(repoDir, 'config', 'user.email', 'publish-gate@example.com');
  git(repoDir, 'config', 'commit.gpgsign', 'false');
  writeFile(repoDir, 'init.txt', 'initial\n');
  git(repoDir, 'add', 'init.txt');
  git(repoDir, 'commit', '-m', 'initial commit');
  return {
    root,
    repoDir,
    backupRoot: join(root, 'checkpoints'),
    reportDir: join(root, 'reports'),
    headSha: () => git(repoDir, 'rev-parse', 'HEAD')
  };
}

function commitFile(repoDir, relPath, content, message) {
  writeFile(repoDir, relPath, content);
  git(repoDir, 'add', '--', relPath);
  git(repoDir, 'commit', '-m', message);
}

function writeVerdict(dir, name, doc) {
  const verdictPath = join(dir, name);
  writeFileSync(verdictPath, typeof doc === 'string' ? doc : `${JSON.stringify(doc, null, 2)}\n`);
  return verdictPath;
}

/**
 * deterministicRoundReview spawns `node --test <testFile>` inheriting this
 * process's environment. Under an outer `node --test` run NODE_TEST_CONTEXT
 * is set, which makes the inner runner refuse to run files recursively
 * ("skipping running files", exit 0) — masking real test failures. Scrub it
 * for the duration of the call so the focused test genuinely executes.
 */
function withoutNodeTestContext(fn) {
  const saved = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env.NODE_TEST_CONTEXT;
    else process.env.NODE_TEST_CONTEXT = saved;
  }
}

// ---------------------------------------------------------------------------
// roundBaseSha
// ---------------------------------------------------------------------------

describe('roundBaseSha', () => {
  test('returns the full HEAD SHA of a repo with commits', (t) => {
    const { repoDir, headSha } = makeWorkspace(t);
    commitFile(repoDir, 'second.txt', 'second\n', 'second commit');
    assert.equal(roundBaseSha(repoDir), headSha());
    assert.match(roundBaseSha(repoDir), /^[0-9a-f]{40}$/);
  });

  test('returns null for a directory that is not a git repo', (t) => {
    const root = makeRoot(t);
    const plain = join(root, 'plain');
    mkdirSync(plain, { recursive: true });
    assert.equal(roundBaseSha(plain), null);
  });

  test('returns the literal HEAD for an empty repo (git echoes the rev)', (t) => {
    // `git rev-parse HEAD` on a repo without commits prints "HEAD" to stdout
    // (and the failure to stderr); roundBaseSha only inspects stdout.
    const root = makeRoot(t);
    const repoDir = join(root, 'empty');
    mkdirSync(repoDir, { recursive: true });
    git(repoDir, 'init', '-b', 'master');
    assert.equal(roundBaseSha(repoDir), 'HEAD');
  });

  test('throws TypeError for a missing or non-string repoDir', (t) => {
    makeRoot(t);
    for (const bad of ['', '   ', null, undefined, 42]) {
      assert.throws(
        () => roundBaseSha(bad),
        { name: 'TypeError', message: /git_repository_path_required/ },
        `repoDir=${String(bad)}`
      );
    }
  });
});

// ---------------------------------------------------------------------------
// modifiedFilesSince
// ---------------------------------------------------------------------------

describe('modifiedFilesSince', () => {
  test('returns [] for any falsy baseSha, even with a dirty tree', (t) => {
    const { repoDir } = makeWorkspace(t);
    writeFile(repoDir, 'untracked.txt', 'u\n');
    writeFile(repoDir, 'init.txt', 'modified\n');
    for (const baseSha of [null, undefined, '']) {
      assert.deepEqual(modifiedFilesSince({ repoDir, baseSha }), [], `baseSha=${String(baseSha)}`);
    }
  });

  test('returns [] for a clean repo at its base SHA', (t) => {
    const { repoDir, headSha } = makeWorkspace(t);
    assert.deepEqual(modifiedFilesSince({ repoDir, baseSha: headSha() }), []);
  });

  test('covers committed, unstaged, staged, deleted and untracked files exactly once', (t) => {
    const { repoDir, headSha } = makeWorkspace(t);

    // Present at the base, so deleting it during the round shows up in the diff.
    // (A file both created and deleted since base nets out of `git diff <base>`.)
    commitFile(repoDir, 'deleted.txt', 'd\n', 'add deleted');
    const baseSha = headSha();

    // Committed since base, then modified again (must appear once).
    commitFile(repoDir, 'a.txt', 'a\n', 'add a');
    writeFile(repoDir, 'a.txt', 'a\nmore\n');

    // Deleted from the working tree after existing at the base.
    rmSync(join(repoDir, 'deleted.txt'));

    // Staged but uncommitted new file.
    writeFile(repoDir, 'staged.txt', 's\n');
    git(repoDir, 'add', '--', 'staged.txt');

    // Plain untracked files, including a nested one.
    writeFile(repoDir, 'untracked.txt', 'u\n');
    writeFile(repoDir, 'sub/nested.txt', 'n\n');

    // Backup artifacts are never round deliverables.
    writeFile(repoDir, '.backups/scratch.bak', 'b\n');
    writeFile(repoDir, 'scratch.bak', 'b\n');
    writeFile(repoDir, 'notes.txt.edit-deadbeef', 'b\n');

    const files = modifiedFilesSince({ repoDir, baseSha });
    assert.deepEqual([...files].sort(), [
      'a.txt', 'deleted.txt', 'staged.txt', 'sub/nested.txt', 'untracked.txt'
    ]);
    assert.equal(files.filter((f) => f === 'a.txt').length, 1);
  });

  test('an unresolvable baseSha still lists untracked files (git diff output is empty)', (t) => {
    const { repoDir } = makeWorkspace(t);
    writeFile(repoDir, 'init.txt', 'modified tracked\n');
    writeFile(repoDir, 'untracked.txt', 'u\n');
    assert.deepEqual(
      modifiedFilesSince({ repoDir, baseSha: 'f'.repeat(40) }),
      ['untracked.txt']
    );
  });

  test('returns [] for a repoDir that does not exist', (t) => {
    const root = makeRoot(t);
    assert.deepEqual(
      modifiedFilesSince({ repoDir: join(root, 'no-such-dir'), baseSha: 'HEAD' }),
      []
    );
  });
});

// ---------------------------------------------------------------------------
// isBackupArtifact
// ---------------------------------------------------------------------------

describe('isBackupArtifact', () => {
  test('flags .backups trees, .bak files and .edit-<hex> scratch files', () => {
    const positives = [
      '.backups/file.txt',
      '.backups/',
      'subdir/.backups/file.txt',
      'a/b/.backups/deep.txt',
      'file.bak',
      'x/y.bak',
      'file.bak.meta.json',
      'file.edit-1a2b3c',
      'file.edit-abcdef-123',
      'file.edit-a',
      // Windows separators are normalised before matching.
      'dir\\.backups\\file.txt',
      'dir\\file.bak'
    ];
    for (const p of positives) assert.equal(isBackupArtifact(p), true, p);
  });

  test('does not flag ordinary paths, near-misses or non-strings', () => {
    const negatives = [
      'normal/file.txt',
      'file.txt',
      '.git/file',
      '.backups', // no trailing slash: neither prefix nor infix matches
      'a/.backups',
      'file.BAK', // matching is case-sensitive
      'file.bak.json',
      'file.bak.meta.json.bak.json',
      'file.edit-',
      'file.edit-ABCDEF', // uppercase is outside [0-9a-f-]
      'file.edit-xyz',
      'backups/file.txt',
      '',
      null,
      undefined,
      123
    ];
    for (const p of negatives) assert.equal(isBackupArtifact(p), false, String(p));
  });
});

// ---------------------------------------------------------------------------
// readReviewVerdict
// ---------------------------------------------------------------------------

describe('readReviewVerdict', () => {
  test('fails closed with missing_verdict_artifact for absent paths', (t) => {
    const root = makeRoot(t);
    const expected = { verdict: 'REJECT', reason: 'missing_verdict_artifact' };
    assert.deepEqual(readReviewVerdict(undefined), expected);
    assert.deepEqual(readReviewVerdict(null), expected);
    assert.deepEqual(readReviewVerdict(''), expected);
    assert.deepEqual(readReviewVerdict(join(root, 'no-such-verdict.json')), expected);
  });

  test('fails closed with malformed_verdict_artifact for unparsable JSON', (t) => {
    const root = makeRoot(t);
    const verdictPath = writeVerdict(root, 'bad.json', '{not json');
    assert.deepEqual(readReviewVerdict(verdictPath), {
      verdict: 'REJECT', reason: 'malformed_verdict_artifact'
    });
    const empty = writeVerdict(root, 'empty.json', '');
    assert.deepEqual(readReviewVerdict(empty), {
      verdict: 'REJECT', reason: 'malformed_verdict_artifact'
    });
  });

  test('accepts a top-level ACCEPT, trimming and upper-casing the verdict', (t) => {
    const root = makeRoot(t);
    const verdictPath = writeVerdict(root, 'accept.json', { verdict: ' accept ' });
    assert.deepEqual(readReviewVerdict(verdictPath), {
      verdict: 'ACCEPT', reason: 'w4_accept', source: verdictPath
    });
  });

  test('accepts a top-level REJECT with its explicit reason', (t) => {
    const root = makeRoot(t);
    const verdictPath = writeVerdict(root, 'reject.json', { verdict: 'reject', reason: 'tests_failed' });
    assert.deepEqual(readReviewVerdict(verdictPath), {
      verdict: 'REJECT', reason: 'tests_failed', source: verdictPath
    });
  });

  test('defaults a bare REJECT to w4_reject', (t) => {
    const root = makeRoot(t);
    const verdictPath = writeVerdict(root, 'bare.json', { verdict: 'REJECT' });
    assert.equal(readReviewVerdict(verdictPath).reason, 'w4_reject');
  });

  test('falls back to the nested review object when the top level is empty', (t) => {
    const root = makeRoot(t);
    const nestedOnly = writeVerdict(root, 'nested.json', {
      review: { verdict: 'ACCEPT', reason: 'lgtm' }
    });
    assert.deepEqual(readReviewVerdict(nestedOnly), {
      verdict: 'ACCEPT', reason: 'lgtm', source: nestedOnly
    });

    const emptyTop = writeVerdict(root, 'empty-top.json', {
      verdict: '', review: { verdict: 'REJECT', reason: 'inner-reason' }
    });
    assert.deepEqual(readReviewVerdict(emptyTop), {
      verdict: 'REJECT', reason: 'inner-reason', source: emptyTop
    });
  });

  test('top-level verdict and reason win over the nested review object', (t) => {
    const root = makeRoot(t);
    const verdictPath = writeVerdict(root, 'both.json', {
      verdict: 'REJECT', reason: 'top-reason',
      review: { verdict: 'ACCEPT', reason: 'inner-reason' }
    });
    assert.deepEqual(readReviewVerdict(verdictPath), {
      verdict: 'REJECT', reason: 'top-reason', source: verdictPath
    });
  });

  test('coerces a non-string reason to a string', (t) => {
    const root = makeRoot(t);
    const verdictPath = writeVerdict(root, 'numeric-reason.json', { verdict: 'ACCEPT', reason: 42 });
    assert.equal(readReviewVerdict(verdictPath).reason, '42');
  });

  test('treats any verdict other than ACCEPT/REJECT as missing (fails closed)', (t) => {
    const root = makeRoot(t);
    const docs = [
      {}, [], '"ACCEPT"', 42, true,
      { verdict: 'PENDING' },
      { verdict: 123 },
      { review: 'ACCEPT' }, // review must be an object, not a bare string
      { review: { verdict: 'MAYBE' } }
    ];
    docs.forEach((doc, i) => {
      const verdictPath = writeVerdict(root, `doc-${i}.json`, doc);
      assert.deepEqual(
        readReviewVerdict(verdictPath),
        { verdict: 'REJECT', reason: 'missing_verdict_artifact' },
        JSON.stringify(doc)
      );
    });
  });

  test('rejects a null JSON document instead of returning a verdict (current behaviour)', (t) => {
    // JSON.parse('null') succeeds, but the follow-up property reads throw.
    // Pinned here so a future hardening of this edge is a deliberate change.
    const root = makeRoot(t);
    const verdictPath = writeVerdict(root, 'null.json', 'null');
    assert.throws(() => readReviewVerdict(verdictPath), TypeError);
  });

  test('rejects {review: null} documents the same way (current behaviour)', (t) => {
    // typeof null === 'object', so `review` becomes null and reading
    // review.reason throws when no top-level reason short-circuits it.
    const root = makeRoot(t);
    const verdictPath = writeVerdict(root, 'null-review.json', { review: null });
    assert.throws(() => readReviewVerdict(verdictPath), TypeError);
  });

  test('rejects artifacts older than the window (minus the 2s grace) as stale', (t) => {
    const root = makeRoot(t);
    const verdictPath = writeVerdict(root, 'stale.json', { verdict: 'ACCEPT' });
    const mtime = new Date(1_700_000_000_000);
    utimesSync(verdictPath, mtime, mtime);
    const { mtimeMs } = statSync(verdictPath);
    const windowStartedAtMs = mtimeMs + 2001;
    assert.deepEqual(readReviewVerdict(verdictPath, { windowStartedAtMs }), {
      verdict: 'REJECT', reason: 'stale_verdict_artifact', mtimeMs, windowStartedAtMs
    });
  });

  test('accepts artifacts at exactly windowStart - 2000ms (boundary is not stale)', (t) => {
    const root = makeRoot(t);
    const verdictPath = writeVerdict(root, 'boundary.json', { verdict: 'ACCEPT' });
    const mtime = new Date(1_700_000_000_000);
    utimesSync(verdictPath, mtime, mtime);
    const { mtimeMs } = statSync(verdictPath);
    assert.equal(
      readReviewVerdict(verdictPath, { windowStartedAtMs: mtimeMs + 2000 }).verdict,
      'ACCEPT'
    );
    // One millisecond inside the grace window is likewise fine.
    assert.equal(
      readReviewVerdict(verdictPath, { windowStartedAtMs: mtimeMs + 1999 }).verdict,
      'ACCEPT'
    );
  });

  test('checks staleness before parsing, so a stale malformed file reports stale', (t) => {
    const root = makeRoot(t);
    const verdictPath = writeVerdict(root, 'stale-bad.json', '{oops');
    const mtime = new Date(1_700_000_000_000);
    utimesSync(verdictPath, mtime, mtime);
    const windowStartedAtMs = statSync(verdictPath).mtimeMs + 60_000;
    assert.equal(
      readReviewVerdict(verdictPath, { windowStartedAtMs }).reason,
      'stale_verdict_artifact'
    );
  });

  test('skips the staleness check for non-positive or non-number window starts', (t) => {
    const root = makeRoot(t);
    const verdictPath = writeVerdict(root, 'old.json', { verdict: 'ACCEPT' });
    const mtime = new Date(1_700_000_000_000);
    utimesSync(verdictPath, mtime, mtime);
    for (const windowStartedAtMs of [null, undefined, 0, -1, NaN, String(Date.now())]) {
      assert.equal(
        readReviewVerdict(verdictPath, { windowStartedAtMs }).verdict,
        'ACCEPT',
        `windowStartedAtMs=${String(windowStartedAtMs)}`
      );
    }
    // Omitting the options object entirely also skips the check.
    assert.equal(readReviewVerdict(verdictPath).verdict, 'ACCEPT');
  });
});

// ---------------------------------------------------------------------------
// deterministicRoundReview
// ---------------------------------------------------------------------------

const ACCEPTED = { ok: true, verdict: 'ACCEPT', reason: 'deterministic_gates_passed' };

function repoWithTrackedFile(t) {
  const ws = makeWorkspace(t);
  commitFile(ws.repoDir, 'tracked.txt', 'base line\n', 'add tracked');
  ws.baseSha = ws.headSha();
  return ws;
}

describe('deterministicRoundReview', () => {
  test('accepts a clean working-tree change', (t) => {
    const { repoDir, baseSha } = repoWithTrackedFile(t);
    writeFile(repoDir, 'tracked.txt', 'base line\nclean addition\n');
    assert.deepEqual(deterministicRoundReview({ repoDir, baseSha }), ACCEPTED);
  });

  test('accepts a clean tree with a null baseSha (defaults to HEAD)', (t) => {
    const { repoDir } = repoWithTrackedFile(t);
    assert.deepEqual(deterministicRoundReview({ repoDir, baseSha: null }), ACCEPTED);
    assert.deepEqual(deterministicRoundReview({ repoDir }), ACCEPTED);
  });

  test('rejects trailing-whitespace errors reported by git diff --check', (t) => {
    const { repoDir, baseSha } = repoWithTrackedFile(t);
    writeFile(repoDir, 'tracked.txt', `base line\ntrailing${'   '}\n`);
    assert.deepEqual(deterministicRoundReview({ repoDir, baseSha }), {
      ok: false, verdict: 'REJECT', reason: 'git_diff_check_failed'
    });
  });

  test('rejects an unresolvable baseSha as a diff-check failure', (t) => {
    const { repoDir } = repoWithTrackedFile(t);
    writeFile(repoDir, 'tracked.txt', 'changed\n');
    assert.deepEqual(deterministicRoundReview({ repoDir, baseSha: 'f'.repeat(40) }), {
      ok: false, verdict: 'REJECT', reason: 'git_diff_check_failed'
    });
  });

  test('rejects a secret-looking token in the added diff lines', (t) => {
    const { repoDir, baseSha } = repoWithTrackedFile(t);
    // Built dynamically so this fixture does not itself embed a token literal.
    const token = `sk-${'a'.repeat(32)}`;
    writeFile(repoDir, 'tracked.txt', `base line\nconst key = "${token}";\n`);
    assert.deepEqual(deterministicRoundReview({ repoDir, baseSha }), {
      ok: false, verdict: 'REJECT', reason: 'secret_pattern_detected_in_diff'
    });
  });

  test('rejects an unrecoverable command in the added diff lines', (t) => {
    const { repoDir, baseSha } = repoWithTrackedFile(t);
    const command = ['git', 'push', '--force'].join(' ');
    writeFile(repoDir, 'tracked.txt', `base line\n${command}\n`);
    assert.deepEqual(deterministicRoundReview({ repoDir, baseSha }), {
      ok: false, verdict: 'REJECT', reason: 'unrecoverable_command_in_diff'
    });
  });

  test('scans commits since baseSha, but not commits already at HEAD when baseSha is null', (t) => {
    const { repoDir, baseSha } = repoWithTrackedFile(t);
    const token = `sk-${'b'.repeat(32)}`;
    commitFile(repoDir, 'secret.txt', `${token}\n`, 'commit secret');
    assert.deepEqual(deterministicRoundReview({ repoDir, baseSha }), {
      ok: false, verdict: 'REJECT', reason: 'secret_pattern_detected_in_diff'
    });
    assert.deepEqual(deterministicRoundReview({ repoDir, baseSha: null }), ACCEPTED);
  });

  test('runs a passing focused test file (cwd apps/api) and accepts', (t) => {
    const { repoDir, baseSha } = repoWithTrackedFile(t);
    mkdirSync(join(repoDir, 'apps/api'), { recursive: true });
    writeFile(
      repoDir, 'passing.test.mjs',
      "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('passes', () => assert.equal(2 + 2, 4));\n"
    );
    writeFile(repoDir, 'tracked.txt', 'base line\nchanged\n');
    assert.deepEqual(
      withoutNodeTestContext(() => deterministicRoundReview({ repoDir, baseSha, testFile: 'passing.test.mjs' })),
      ACCEPTED
    );
  });

  test('rejects when the focused test file fails', (t) => {
    const { repoDir, baseSha } = repoWithTrackedFile(t);
    mkdirSync(join(repoDir, 'apps/api'), { recursive: true });
    writeFile(
      repoDir, 'failing.test.mjs',
      "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('fails', () => assert.equal(2 + 2, 5));\n"
    );
    assert.deepEqual(
      withoutNodeTestContext(() => deterministicRoundReview({ repoDir, baseSha, testFile: 'failing.test.mjs' })),
      { ok: false, verdict: 'REJECT', reason: 'unit_tests_failed' }
    );
  });

  test('rejects when the focused test file does not exist', (t) => {
    const { repoDir, baseSha } = repoWithTrackedFile(t);
    mkdirSync(join(repoDir, 'apps/api'), { recursive: true });
    assert.deepEqual(
      withoutNodeTestContext(() => deterministicRoundReview({ repoDir, baseSha, testFile: 'absent.test.mjs' })),
      { ok: false, verdict: 'REJECT', reason: 'unit_tests_failed' }
    );
  });
});

// ---------------------------------------------------------------------------
// pendingFilesSinceHead
// ---------------------------------------------------------------------------

describe('pendingFilesSinceHead', () => {
  test('returns [] for an empty or all-falsy file list', (t) => {
    const { repoDir } = makeWorkspace(t);
    assert.deepEqual(pendingFilesSinceHead({ repoDir, files: [] }), []);
    assert.deepEqual(pendingFilesSinceHead({ repoDir, files: ['', null, undefined] }), []);
  });

  test('includes unstaged, staged and untracked files; excludes clean and unknown ones', (t) => {
    const { repoDir } = makeWorkspace(t);
    commitFile(repoDir, 'modified.txt', 'before\n', 'add modified');
    commitFile(repoDir, 'clean.txt', 'clean\n', 'add clean');

    writeFile(repoDir, 'modified.txt', 'before\nafter\n'); // unstaged modification
    writeFile(repoDir, 'staged.txt', 'staged\n');
    git(repoDir, 'add', '--', 'staged.txt'); // staged new file
    writeFile(repoDir, 'untracked.txt', 'untracked\n'); // never added

    const pending = pendingFilesSinceHead({
      repoDir,
      files: ['modified.txt', 'staged.txt', 'untracked.txt', 'clean.txt', 'never-existed.txt']
    });
    assert.deepEqual([...pending].sort(), ['modified.txt', 'staged.txt', 'untracked.txt']);
  });

  test('returns [] when every listed file matches HEAD', (t) => {
    const { repoDir } = makeWorkspace(t);
    assert.deepEqual(pendingFilesSinceHead({ repoDir, files: ['init.txt'] }), []);
  });

  test('dedupes repeated entries in the input list', (t) => {
    const { repoDir } = makeWorkspace(t);
    writeFile(repoDir, 'init.txt', 'changed\n');
    assert.deepEqual(
      pendingFilesSinceHead({ repoDir, files: ['init.txt', 'init.txt', ''] }),
      ['init.txt']
    );
  });
});

// ---------------------------------------------------------------------------
// rejectRoundCleanup
// ---------------------------------------------------------------------------

describe('rejectRoundCleanup', () => {
  test('is a no-op success on a clean tree', (t) => {
    const { repoDir, headSha } = makeWorkspace(t);
    assert.deepEqual(rejectRoundCleanup({ repoDir, baseSha: headSha() }), {
      ok: true, undone: [], removed: [], left: [], failed: [], remaining: []
    });
  });

  test('without a baseSha nothing counts as dirty (untracked files are left alone)', (t) => {
    const { repoDir } = makeWorkspace(t);
    writeFile(repoDir, 'untracked.txt', 'u\n');
    const res = rejectRoundCleanup({ repoDir });
    assert.equal(res.ok, true);
    assert.deepEqual(res.removed, []);
    assert.equal(existsSync(join(repoDir, 'untracked.txt')), true);
    // Even the no-argument form fails open to an empty, successful cleanup.
    assert.deepEqual(rejectRoundCleanup(), {
      ok: true, undone: [], removed: [], left: [], failed: [], remaining: []
    });
  });

  test('removes newly created files, leaves pre-existing untracked files and backup artifacts', (t) => {
    const { repoDir, headSha } = makeWorkspace(t);
    const baseSha = headSha();
    writeFile(repoDir, 'created.txt', 'created during the round\n');
    writeFile(repoDir, 'pre-existing.txt', 'was already here\n');
    writeFile(repoDir, '.backups/scratch.bak', 'scratch\n');
    writeFile(repoDir, 'scratch.bak', 'scratch\n');

    const res = rejectRoundCleanup({ repoDir, baseSha, preExisting: ['pre-existing.txt'] });
    assert.deepEqual(res, {
      ok: true,
      undone: [],
      removed: ['created.txt'],
      left: ['pre-existing.txt'],
      failed: [],
      remaining: []
    });
    assert.equal(existsSync(join(repoDir, 'created.txt')), false);
    assert.equal(existsSync(join(repoDir, 'pre-existing.txt')), true);
    // Scratch artifacts are filtered out of the round diff, so they survive.
    assert.equal(existsSync(join(repoDir, '.backups/scratch.bak')), true);
    assert.equal(existsSync(join(repoDir, 'scratch.bak')), true);
  });

  test('restores a tracked file edited without any backup via git checkout of the base', (t) => {
    const { repoDir } = repoWithTrackedFile(t);
    const baseSha = roundBaseSha(repoDir);
    writeFile(repoDir, 'tracked.txt', 'round edit\n');

    const res = rejectRoundCleanup({ repoDir, baseSha });
    assert.equal(res.ok, true);
    assert.deepEqual(res.undone, ['tracked.txt']);
    assert.deepEqual(res.remaining, []);
    assert.equal(readFileSync(join(repoDir, 'tracked.txt'), 'utf8'), 'base line\n');
  });

  test('restores a tracked file via its repo-local mutation-guard snapshot', (t) => {
    const { repoDir } = repoWithTrackedFile(t);
    const baseSha = roundBaseSha(repoDir);
    const abs = join(repoDir, 'tracked.txt');
    protectedWriteFile(abs, 'protected round edit\n');

    const res = rejectRoundCleanup({ repoDir, baseSha });
    assert.equal(res.ok, true);
    assert.deepEqual(res.undone, ['tracked.txt']);
    assert.equal(readFileSync(abs, 'utf8'), 'base line\n');
  });

  test('restores a tracked file via an external backupRoot snapshot', (t) => {
    const { repoDir, backupRoot } = repoWithTrackedFile(t);
    const baseSha = roundBaseSha(repoDir);
    const abs = join(repoDir, 'tracked.txt');
    createRecoveryBackup(abs, { backupDir: join(backupRoot, '.backups') });
    writeFile(repoDir, 'tracked.txt', 'unprotected round edit\n');

    const res = rejectRoundCleanup({ repoDir, baseSha, backupRoot });
    assert.equal(res.ok, true);
    assert.deepEqual(res.undone, ['tracked.txt']);
    assert.equal(readFileSync(abs, 'utf8'), 'base line\n');
  });

  test('restores a tracked file deleted during the round', (t) => {
    const { repoDir } = repoWithTrackedFile(t);
    const baseSha = roundBaseSha(repoDir);
    rmSync(join(repoDir, 'tracked.txt'));

    const res = rejectRoundCleanup({ repoDir, baseSha });
    assert.equal(res.ok, true);
    assert.deepEqual(res.undone, ['tracked.txt']);
    assert.equal(readFileSync(join(repoDir, 'tracked.txt'), 'utf8'), 'base line\n');
  });

  test('a tracked file listed in preExisting is still restored, not left', (t) => {
    const { repoDir } = repoWithTrackedFile(t);
    const baseSha = roundBaseSha(repoDir);
    writeFile(repoDir, 'tracked.txt', 'round edit\n');

    const res = rejectRoundCleanup({ repoDir, baseSha, preExisting: ['tracked.txt'] });
    assert.equal(res.ok, true);
    assert.deepEqual(res.undone, ['tracked.txt']);
    assert.deepEqual(res.left, []);
    assert.equal(readFileSync(join(repoDir, 'tracked.txt'), 'utf8'), 'base line\n');
  });

  test('fails closed when an unprotected edit follows the protected snapshot', (t) => {
    const { repoDir } = repoWithTrackedFile(t);
    const baseSha = roundBaseSha(repoDir);
    const abs = join(repoDir, 'tracked.txt');
    protectedWriteFile(abs, 'protected round edit\n');
    writeFile(repoDir, 'tracked.txt', 'protected round edit\ndrift\n');

    const res = rejectRoundCleanup({ repoDir, baseSha });
    assert.equal(res.ok, false);
    assert.deepEqual(res.undone, []);
    assert.equal(res.failed.length, 1);
    assert.equal(res.failed[0].file, 'tracked.txt');
    assert.match(res.failed[0].error, /^unprotected_edit_detected:/);
    assert.deepEqual(res.remaining, ['tracked.txt']);
    // The drifted content is left untouched for the relay to halt on.
    assert.equal(readFileSync(abs, 'utf8'), 'protected round edit\ndrift\n');
  });

  test('fails closed for a file committed since base (no snapshot, nothing to checkout)', (t) => {
    const { repoDir, headSha } = makeWorkspace(t);
    const baseSha = headSha();
    commitFile(repoDir, 'committed.txt', 'committed during the round\n', 'round commit');

    const res = rejectRoundCleanup({ repoDir, baseSha });
    assert.equal(res.ok, false);
    assert.deepEqual(res.undone, []);
    assert.equal(res.failed.length, 1);
    assert.equal(res.failed[0].file, 'committed.txt');
    assert.match(res.failed[0].error, /^no_backup_history:/);
    assert.deepEqual(res.remaining, ['committed.txt']);
    assert.equal(existsSync(join(repoDir, 'committed.txt')), true);
  });
});

// ---------------------------------------------------------------------------
// applyPublishGate — ACCEPT path
// ---------------------------------------------------------------------------

describe('applyPublishGate (ACCEPT)', () => {
  test('clean tree is a noop_no_changes success', (t) => {
    const { repoDir, headSha, reportDir } = makeWorkspace(t);
    const res = applyPublishGate({
      verdict: { verdict: 'ACCEPT' },
      repoDir, baseSha: headSha(), reportDir, push: false
    });
    assert.deepEqual(res, { ok: true, action: 'noop_no_changes', files: [] });
  });

  test('changes already committed since base report already_committed without a new commit', (t) => {
    const { repoDir, headSha, reportDir, backupRoot } = makeWorkspace(t);
    const baseSha = headSha();
    commitFile(repoDir, 'already.txt', 'already committed\n', 'round commit');
    const headBefore = headSha();

    const res = applyPublishGate({
      verdict: { verdict: 'ACCEPT' },
      repoDir, baseSha, reportDir, push: false, backupRoot
    });
    assert.deepEqual(res, { ok: true, action: 'already_committed', files: ['already.txt'] });
    assert.equal(headSha(), headBefore);
  });

  test('checkpoints pending changes with telemetry and leaves a clean tree', (t) => {
    const { repoDir, reportDir, backupRoot } = repoWithTrackedFile(t);
    const baseSha = roundBaseSha(repoDir);
    writeFile(repoDir, 'tracked.txt', 'base line\naccepted edit\n');

    const res = applyPublishGate({
      verdict: { verdict: 'ACCEPT', reason: 'w4_accept' },
      repoDir, baseSha, reportDir,
      sibling: 'builder-sib', taskId: 'task-42', quotaPool: 'pool-x',
      push: false, backupRoot
    });

    assert.equal(res.ok, true);
    assert.equal(res.action, 'checkpoint_pushed');
    assert.deepEqual(res.files, ['tracked.txt']);
    assert.equal(res.gate, null);
    assert.equal(res.commitSha, git(repoDir, 'rev-parse', '--short', 'HEAD'));
    assert.equal(git(repoDir, 'status', '--porcelain'), '');
    assert.equal(
      git(repoDir, 'log', '-1', '--pretty=%s'),
      'swarm relay: auto-checkpoint accepted round (builder-sib)'
    );

    const ledger = readFileSync(join(backupRoot, 'checkpoint-ledger.jsonl'), 'utf8')
      .trim().split(/\r?\n/).map((line) => JSON.parse(line));
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0].schema, 'checkpoint-telemetry/v1');
    assert.equal(ledger[0].commitSha, res.commitSha);
    assert.equal(ledger[0].pushed, false);
    assert.equal(ledger[0].sibling, 'builder-sib');
    assert.equal(ledger[0].taskId, 'task-42');
    assert.equal(ledger[0].quotaPool, 'pool-x');
    assert.equal(ledger[0].category, 'self-improvement');
    assert.deepEqual(ledger[0].files, ['tracked.txt']);
  });

  test('commits a brand-new untracked file on ACCEPT (sibling defaults to unknown)', (t) => {
    const { repoDir, headSha, reportDir, backupRoot } = makeWorkspace(t);
    const baseSha = headSha();
    writeFile(repoDir, 'new.txt', 'new file\n');

    const res = applyPublishGate({
      verdict: { verdict: 'ACCEPT' },
      repoDir, baseSha, reportDir, push: false, backupRoot
    });
    assert.equal(res.ok, true);
    assert.equal(res.action, 'checkpoint_pushed');
    assert.deepEqual(res.files, ['new.txt']);
    assert.equal(git(repoDir, 'status', '--porcelain'), '');
    assert.equal(
      git(repoDir, 'log', '-1', '--pretty=%s'),
      'swarm relay: auto-checkpoint accepted round (unknown)'
    );
  });

  test('passes an ACCEPT verdict artifact through as checkpoint gate provenance', (t) => {
    const { root, repoDir, reportDir, backupRoot } = repoWithTrackedFile(t);
    const baseSha = roundBaseSha(repoDir);
    writeFile(repoDir, 'tracked.txt', 'base line\naccepted edit\n');

    const artifact = writeVerdict(root, 'verdict.json', {
      verdict: 'ACCEPT', windowStartedAtMs: Date.now()
    });
    const res = applyPublishGate({
      verdict: { verdict: 'ACCEPT', reason: 'w4_accept', source: join(root, 'stale-source.json') },
      repoDir, baseSha, reportDir,
      push: false, backupRoot,
      verdictArtifactPath: artifact, windowId: 'window-1'
    });

    assert.equal(res.ok, true);
    assert.equal(res.action, 'checkpoint_pushed');
    // The explicit verdictArtifactPath wins over verdict.source.
    assert.equal(res.gate.verdictArtifactPath, artifact);
    assert.equal(res.gate.windowId, 'window-1');
    assert.equal(res.gate.verdict, 'ACCEPT');
    // gateSource falls back to the verdict reason passed to the gate.
    assert.equal(res.gate.gateSource, 'w4_accept');
    assert.equal(typeof res.gate.windowStartedAtMs, 'number');
  });

  test('gate provenance falls back to verdict.source when no artifact path is given', (t) => {
    const { root, repoDir, reportDir, backupRoot } = repoWithTrackedFile(t);
    const baseSha = roundBaseSha(repoDir);
    writeFile(repoDir, 'tracked.txt', 'base line\naccepted edit\n');

    const artifact = writeVerdict(root, 'source-verdict.json', {
      verdict: 'ACCEPT', windowStartedAtMs: Date.now()
    });
    const res = applyPublishGate({
      verdict: { verdict: 'ACCEPT', reason: 'from-source', source: artifact },
      repoDir, baseSha, reportDir, push: false, backupRoot, gateSource: 'explicit-source'
    });
    assert.equal(res.gate.verdictArtifactPath, artifact);
    assert.equal(res.gate.gateSource, 'explicit-source');
  });

  test('a non-ACCEPT or stale gate artifact blocks the checkpoint and commits nothing', (t) => {
    const { root, repoDir, reportDir, backupRoot } = repoWithTrackedFile(t);
    const baseSha = roundBaseSha(repoDir);
    writeFile(repoDir, 'tracked.txt', 'base line\naccepted edit\n');
    const headBefore = git(repoDir, 'rev-parse', 'HEAD');

    const rejectArtifact = writeVerdict(root, 'reject-verdict.json', {
      verdict: 'REJECT', windowStartedAtMs: Date.now()
    });
    assert.throws(
      () => applyPublishGate({
        verdict: { verdict: 'ACCEPT', source: rejectArtifact },
        repoDir, baseSha, reportDir, push: false, backupRoot
      }),
      /checkpoint_blocked_gate_verdict:not_accept:/
    );

    const staleArtifact = writeVerdict(root, 'stale-verdict.json', {
      verdict: 'ACCEPT', windowStartedAtMs: Date.now() - 3_600_000
    });
    assert.throws(
      () => applyPublishGate({
        verdict: { verdict: 'ACCEPT', source: staleArtifact },
        repoDir, baseSha, reportDir, push: false, backupRoot
      }),
      /checkpoint_blocked_gate_verdict:stale:/
    );

    assert.equal(git(repoDir, 'rev-parse', 'HEAD'), headBefore);
    // git() trims stdout, so the porcelain XY leading space is gone.
    assert.equal(git(repoDir, 'status', '--porcelain'), 'M tracked.txt');
  });

  test('pushes the checkpoint to origin when push is true', (t) => {
    const { root, repoDir, headSha, reportDir, backupRoot } = makeWorkspace(t);
    const bareRemote = join(root, 'remote.git');
    git(root, 'init', '--bare', '-b', 'master', bareRemote);
    git(repoDir, 'remote', 'add', 'origin', bareRemote);
    git(repoDir, 'push', 'origin', 'master');

    const baseSha = headSha();
    writeFile(repoDir, 'pushed.txt', 'pushed\n');
    const res = applyPublishGate({
      verdict: { verdict: 'ACCEPT' },
      repoDir, baseSha, reportDir, push: true, backupRoot
    });

    assert.equal(res.ok, true);
    assert.equal(res.action, 'checkpoint_pushed');
    assert.equal(git(bareRemote, 'rev-parse', 'HEAD'), headSha());
  });
});

// ---------------------------------------------------------------------------
// applyPublishGate — REJECT path
// ---------------------------------------------------------------------------

describe('applyPublishGate (REJECT)', () => {
  test('restores tracked edits, removes created files and writes a replan artifact', (t) => {
    const { repoDir, root } = repoWithTrackedFile(t);
    const baseSha = roundBaseSha(repoDir);
    writeFile(repoDir, 'tracked.txt', 'base line\nrejected edit\n');
    writeFile(repoDir, 'created.txt', 'created during the round\n');
    // A nested report dir exercises protectedWriteFile's mkdir behaviour.
    const reportDir = join(root, 'deep', 'reports');

    const res = applyPublishGate({
      verdict: { verdict: 'REJECT', reason: 'review_failed' },
      repoDir, baseSha, reportDir, push: false
    });

    assert.equal(res.ok, true);
    assert.equal(res.action, 'undone_single_file');
    assert.deepEqual(res.files, {
      undone: ['tracked.txt'], removed: ['created.txt'], failed: []
    });
    assert.deepEqual(res.remaining, []);
    assert.equal(readFileSync(join(repoDir, 'tracked.txt'), 'utf8'), 'base line\n');
    assert.equal(existsSync(join(repoDir, 'created.txt')), false);

    assert.equal(existsSync(res.replanPath), true);
    const replan = JSON.parse(readFileSync(res.replanPath, 'utf8'));
    assert.equal(replan.schema, 'relay-replan/v1');
    assert.equal(replan.verdict, 'REJECT');
    assert.equal(replan.reason, 'review_failed');
    assert.equal(replan.baseSha, baseSha);
    assert.deepEqual(replan.files, {
      undone: ['tracked.txt'], removed: ['created.txt'], failed: []
    });
    assert.equal(Number.isNaN(Date.parse(replan.generatedAt)), false);
  });

  test('leaves pre-existing untracked files in place and reports success', (t) => {
    const { repoDir, headSha, reportDir } = makeWorkspace(t);
    writeFile(repoDir, 'pre-existing.txt', 'was already here\n');

    const res = applyPublishGate({
      verdict: { verdict: 'REJECT', reason: 'review_failed' },
      repoDir, baseSha: headSha(), reportDir, push: false,
      preExisting: ['pre-existing.txt']
    });

    assert.equal(res.ok, true);
    assert.equal(res.action, 'undone_single_file');
    assert.deepEqual(res.files, { undone: [], removed: [], failed: [] });
    assert.deepEqual(res.remaining, []);
    assert.equal(existsSync(join(repoDir, 'pre-existing.txt')), true);
  });

  test('a clean tree still writes a replan artifact and reports undone_single_file', (t) => {
    const { repoDir, headSha, reportDir } = makeWorkspace(t);
    const res = applyPublishGate({
      verdict: { verdict: 'REJECT', reason: 'nothing_changed' },
      repoDir, baseSha: headSha(), reportDir, push: false
    });
    assert.equal(res.ok, true);
    assert.equal(res.action, 'undone_single_file');
    assert.deepEqual(res.files, { undone: [], removed: [], failed: [] });
    const replan = JSON.parse(readFileSync(res.replanPath, 'utf8'));
    assert.deepEqual(replan.files, { undone: [], removed: [], failed: [] });
    assert.equal(replan.reason, 'nothing_changed');
  });

  test('any non-ACCEPT verdict takes the REJECT branch', (t) => {
    const { repoDir, reportDir } = repoWithTrackedFile(t);
    const baseSha = roundBaseSha(repoDir);
    writeFile(repoDir, 'tracked.txt', 'rejected edit\n');

    const res = applyPublishGate({
      verdict: { verdict: 'WHATEVER', reason: 'odd_verdict' },
      repoDir, baseSha, reportDir,
      push: false
    });
    assert.equal(res.ok, true);
    assert.equal(res.action, 'undone_single_file');
    assert.deepEqual(res.files.undone, ['tracked.txt']);
    assert.equal(readFileSync(join(repoDir, 'tracked.txt'), 'utf8'), 'base line\n');
    const replan = JSON.parse(readFileSync(res.replanPath, 'utf8'));
    assert.equal(replan.verdict, 'WHATEVER');
  });

  test('incomplete cleanup fails closed and the replan artifact records the failure', (t) => {
    const { repoDir, reportDir } = repoWithTrackedFile(t);
    const baseSha = roundBaseSha(repoDir);
    const abs = join(repoDir, 'tracked.txt');
    protectedWriteFile(abs, 'protected round edit\n');
    writeFile(repoDir, 'tracked.txt', 'protected round edit\ndrift\n');

    const res = applyPublishGate({
      verdict: { verdict: 'REJECT', reason: 'review_failed' },
      repoDir, baseSha, reportDir, push: false
    });

    assert.equal(res.ok, false);
    assert.equal(res.action, 'reject_cleanup_incomplete');
    assert.deepEqual(res.files.undone, []);
    assert.deepEqual(res.files.removed, []);
    assert.equal(res.files.failed.length, 1);
    assert.equal(res.files.failed[0].file, 'tracked.txt');
    assert.match(res.files.failed[0].error, /^unprotected_edit_detected:/);
    assert.deepEqual(res.remaining, ['tracked.txt']);

    const replan = JSON.parse(readFileSync(res.replanPath, 'utf8'));
    assert.equal(replan.schema, 'relay-replan/v1');
    assert.equal(replan.baseSha, baseSha);
    assert.deepEqual(replan.files.failed, res.files.failed);
  });
});






