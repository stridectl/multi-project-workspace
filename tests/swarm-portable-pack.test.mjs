import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  buildPortableBundle,
  isSecretPath,
  redactSecrets,
  writePortableBundle
} from '../scripts/swarm-portable-pack.mjs';

const SCRIPT_PATH = fileURLToPath(new URL('../scripts/swarm-portable-pack.mjs', import.meta.url));
const SECRET = 'supersecretvalue';
const GITHUB_TOKEN = 'ghp_' + 'a1b2c3d4e5f6a7b8c9d0e1f2';

const write = (base, rel, content) => {
  const abs = join(base, rel);
  mkdirSync(join(abs, '..'), { recursive: true });
  writeFileSync(abs, content);
};

const pathsUnder = (bundle, prefix) =>
  [...bundle.files.keys()].filter((p) => p.startsWith(prefix)).sort();

const walkFiles = (dir) => {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(abs));
    else out.push(abs);
  }
  return out;
};

const tree = (dir) => readdirSync(dir, { recursive: true }).sort();

const makeBundle = (files) => {
  const map = new Map(Object.entries(files));
  return {
    ok: true,
    manifest: {
      schema: 'portable-workspace/v1',
      createdAt: new Date(0).toISOString(),
      repoDir: '/repo',
      stateDir: '/state',
      fileCount: map.size,
      excludedSecrets: 0,
      redactedFiles: 0,
      contents: {
        workflows: [...map.keys()].filter((p) => p.startsWith('workflows/')),
        state: [...map.keys()].filter((p) => p.startsWith('state/')),
        docs: [...map.keys()].filter((p) => p.startsWith('docs/'))
      }
    },
    files: map,
    totalChars: [...map.values()].reduce((n, c) => n + c.length, 0)
  };
};

const runCli = (args) =>
  spawnSync(process.execPath, [SCRIPT_PATH, ...args], { encoding: 'utf8' });

describe('swarm-portable-pack.mjs', () => {
  let root;
  let repoDir;
  let stateDir;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'swarm-portable-pack-test-'));
    repoDir = join(root, 'repo');
    stateDir = join(root, 'state');
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  describe('redactSecrets', () => {
    test('returns an empty string for empty and nullish input', () => {
      assert.equal(redactSecrets(''), '');
      assert.equal(redactSecrets(null), '');
      assert.equal(redactSecrets(undefined), '');
    });

    test('redacts sk-, gn_, ghp_ and Slack key forms', () => {
      const cases = [
        ['sk-abcdefghijklmnopqrst', 'sk-'],
        ['gn_abcdefghijklmnopqrst', 'gn_'],
        [GITHUB_TOKEN, 'ghp_'],
        ['xoxb-abcdefghijklmnop', 'xoxb-'],
        ['xoxp-abcdefghijklmnop', 'xoxp-'],
        ['xoxa-abcdefghijklmnop', 'xoxa-']
      ];
      for (const [input, prefix] of cases) {
        assert.equal(redactSecrets(input), '[REDACTED]', prefix);
      }
    });

    test('enforces the minimum key length in both directions', () => {
      assert.equal(redactSecrets('sk-abcdef'), 'sk-abcdef');
      assert.equal(redactSecrets('sk-abcdefgh'), '[REDACTED]');
    });

    test('redacts Bearer tokens and keeps the rest of the line', () => {
      assert.equal(
        redactSecrets('Authorization: Bearer abcdef0123456789abcdef'),
        'Authorization: [REDACTED]'
      );
      assert.equal(redactSecrets('Bearer abcdef0123456789abcdef'), '[REDACTED]');
    });

    test('redacts uppercase KEY/TOKEN/SECRET/PASSWORD/PRIVATE_KEY assignments', () => {
      assert.equal(redactSecrets('API_TOKEN=supersecret'), 'API_TOKEN=[REDACTED]');
      assert.equal(redactSecrets('GITHUB_SECRET=supersecret'), 'GITHUB_SECRET=[REDACTED]');
      assert.equal(redactSecrets('AWS_SECRET_ACCESS_KEY=supersecret'), 'AWS_SECRET_ACCESS_KEY=[REDACTED]');
      assert.equal(redactSecrets('DB_PASSWORD=hunter2'), 'DB_PASSWORD=[REDACTED]');
      assert.equal(redactSecrets('OPENAI_PRIVATE_KEY=supersecret'), 'OPENAI_PRIVATE_KEY=[REDACTED]');
    });

    test('redacts every assignment line in a multi-line string', () => {
      const input = `first line\nAPI_TOKEN=supersecret\nsecond line\nCLIENT_SECRET=other\nthird line\n`;
      assert.equal(
        redactSecrets(input),
        `first line\nAPI_TOKEN=[REDACTED]\nsecond line\nCLIENT_SECRET=[REDACTED]\nthird line\n`
      );
    });

    test('splits an assignment at the first equals sign', () => {
      assert.equal(redactSecrets('TOKEN=abc=def'), 'TOKEN=[REDACTED]');
    });

    test('trims leading whitespace from the preserved assignment name', () => {
      assert.equal(redactSecrets('   API_TOKEN=supersecret'), 'API_TOKEN=[REDACTED]');
    });

    test('is idempotent', () => {
      const once = redactSecrets(`API_TOKEN=${SECRET}\nBearer abcdef0123456789abcdef\n`);
      assert.equal(redactSecrets(once), once);
    });

    test('leaves ordinary prose and lowercase assignments untouched', () => {
      assert.equal(redactSecrets('nothing to see here'), 'nothing to see here');
      assert.equal(redactSecrets('api_key=supersecret'), 'api_key=supersecret');
      assert.equal(redactSecrets(`note: token=${SECRET} inline`), `note: token=${SECRET} inline`);
    });

    // Known gaps: these are the observed behavior today. If the patterns change,
    // these assertions should be flipped to expect redaction.
    test('does not redact export-prefixed assignments (current behavior)', () => {
      assert.equal(redactSecrets(`export API_TOKEN=${SECRET}`), `export API_TOKEN=${SECRET}`);
    });

    test('does not redact assignments without a value (current behavior)', () => {
      assert.equal(redactSecrets('API_TOKEN=\n'), 'API_TOKEN=\n');
    });
  });

  describe('isSecretPath', () => {
    test('flags dotenv files including variants and backups', () => {
      for (const p of ['.env', '.env.local', '.envrc', '.env.example', 'dir/.env.bak']) {
        assert.equal(isSecretPath(p), true, p);
      }
    });

    test('flags key material and credentials files, case-insensitively', () => {
      for (const p of [
        'id_rsa.pem',
        'nested/dir/server.pem',
        'credentials.json',
        'graphn.env',
        'GRAPHN.ENV'
      ]) {
        assert.equal(isSecretPath(p), true, p);
      }
    });

    test('treats any path segment containing credentials as secret (fail closed)', () => {
      assert.equal(isSecretPath('mycredentials.txt'), true);
    });

    test('allows ordinary files and non-secret backups', () => {
      for (const p of [
        'README.md',
        'scripts/swarm-portable-pack.mjs',
        'docs/ideas/idea.md',
        'x.pem.bak',
        'mykey.pem.txt'
      ]) {
        assert.equal(isSecretPath(p), false, p);
      }
    });

    test('returns false for empty and non-string input', () => {
      assert.equal(isSecretPath(''), false);
      assert.equal(isSecretPath(undefined), false);
      assert.equal(isSecretPath(null), false);
    });
  });

  describe('buildPortableBundle', () => {
    test('gathers workflows, lessons, queue/cases and ideas docs, ignoring unrelated files', () => {
      write(repoDir, 'README.md', 'repo readme\n');
      write(repoDir, 'docs/README.md', 'docs readme\n');
      write(repoDir, 'scripts/helper.mjs', 'not swarm prefixed\n');
      write(repoDir, 'scripts/swarm-notes.txt', 'not mjs\n');
      write(repoDir, 'scripts/swarm-orchestrator.mjs', 'const x = 1;\n');
      write(repoDir, 'scripts/swarm-runner.mjs', 'export const y = 2;\n');
      write(repoDir, 'docs/ideas/idea-1.md', 'Idea one\n');
      write(repoDir, 'docs/ideas/sub/idea-2.md', 'Idea two\n');
      write(stateDir, 'lessons/lesson-1.md', 'Lesson one\n');
      write(stateDir, 'queue/active/task-1.json', '{"id":"t1"}\n');
      write(stateDir, 'queue/cases/case-1.json', '{"id":"c1"}\n');

      const bundle = buildPortableBundle({ repoDir, stateDir });

      assert.equal(bundle.ok, true);
      assert.ok(bundle.files instanceof Map);
      assert.deepEqual(pathsUnder(bundle, 'workflows/'), [
        'workflows/swarm-orchestrator.mjs',
        'workflows/swarm-runner.mjs'
      ]);
      assert.deepEqual(pathsUnder(bundle, 'state/lessons/'), ['state/lessons/lesson-1.md']);
      assert.deepEqual(pathsUnder(bundle, 'state/queue/'), [
        'state/queue/active/task-1.json',
        'state/queue/cases/case-1.json'
      ]);
      assert.deepEqual(pathsUnder(bundle, 'docs/'), [
        'docs/ideas/idea-1.md',
        'docs/ideas/sub/idea-2.md'
      ]);
      assert.ok(!bundle.files.has('README.md'));
      assert.ok(!bundle.files.has('docs/README.md'));
      assert.equal(bundle.manifest.excludedSecrets, 0);
      assert.equal(bundle.manifest.redactedFiles, 0);
    });

    test('excludes secret-named files and counts them', () => {
      write(repoDir, 'scripts/swarm-ok.mjs', 'ok\n');
      write(stateDir, 'lessons/.env', `TOKEN=${SECRET}\n`);
      write(stateDir, 'lessons/good.md', 'fine\n');
      write(stateDir, 'queue/active/keys.pem', 'PRIVATE KEY\n');
      write(repoDir, 'docs/ideas/.env', `TOKEN=${SECRET}\n`);

      const bundle = buildPortableBundle({ repoDir, stateDir });

      assert.equal(bundle.manifest.excludedSecrets, 3);
      assert.deepEqual(pathsUnder(bundle, 'workflows/'), ['workflows/swarm-ok.mjs']);
      assert.deepEqual(pathsUnder(bundle, 'state/lessons/'), ['state/lessons/good.md']);
      assert.deepEqual(pathsUnder(bundle, 'state/queue/'), []);
      assert.deepEqual(pathsUnder(bundle, 'docs/'), []);
    });

    test('redacts secrets in lessons, queue and docs and counts each file', () => {
      write(repoDir, 'docs/ideas/idea.md', `Authorization: Bearer abcdef0123456789abcdef\n`);
      write(stateDir, 'lessons/lesson.md', `API_TOKEN=${SECRET}\n`);
      write(stateDir, 'queue/active/task.json', `${GITHUB_TOKEN}\n`);

      const bundle = buildPortableBundle({ repoDir, stateDir });

      assert.equal(bundle.manifest.redactedFiles, 3);
      assert.ok(!bundle.files.get('state/lessons/lesson.md').includes(SECRET));
      assert.ok(bundle.files.get('state/lessons/lesson.md').includes('[REDACTED]'));
      assert.ok(!bundle.files.get('state/queue/active/task.json').includes('ghp_'));
      assert.ok(bundle.files.get('state/queue/active/task.json').includes('[REDACTED]'));
      assert.ok(!bundle.files.get('docs/ideas/idea.md').includes('Bearer abcdef0123456789abcdef'));
    });

    test('records manifest counts, contents buckets and totalChars', () => {
      write(repoDir, 'scripts/swarm-a.mjs', 'a\n');
      write(stateDir, 'lessons/l.md', 'l\n');
      write(stateDir, 'queue/cases/c.json', 'c\n');
      write(repoDir, 'docs/ideas/i.md', 'i\n');

      const before = Date.now();
      const bundle = buildPortableBundle({ repoDir, stateDir });
      const after = Date.now();

      const { manifest } = bundle;
      assert.equal(manifest.schema, 'portable-workspace/v1');
      assert.equal(manifest.repoDir, repoDir);
      assert.equal(manifest.stateDir, stateDir);
      assert.equal(manifest.fileCount, bundle.files.size);
      assert.equal(manifest.excludedSecrets, 0);
      assert.equal(manifest.redactedFiles, 0);

      const createdAt = Date.parse(manifest.createdAt);
      assert.ok(!Number.isNaN(createdAt));
      assert.ok(createdAt >= before - 1000 && createdAt <= after + 1000);
      assert.ok(manifest.createdAt.endsWith('Z'));

      assert.deepEqual(manifest.contents.workflows, pathsUnder(bundle, 'workflows/'));
      assert.deepEqual(manifest.contents.state, pathsUnder(bundle, 'state/'));
      assert.deepEqual(manifest.contents.docs, pathsUnder(bundle, 'docs/'));

      const all = [...manifest.contents.workflows, ...manifest.contents.state, ...manifest.contents.docs];
      assert.equal(new Set(all).size, all.length);
      assert.deepEqual([...all].sort(), [...bundle.files.keys()].sort());
      assert.equal(bundle.totalChars, [...bundle.files.values()].reduce((n, c) => n + c.length, 0));
    });

    test('returns an empty bundle for missing repo and state directories', () => {
      const bundle = buildPortableBundle({
        repoDir: join(root, 'missing-repo'),
        stateDir: join(root, 'missing-state')
      });

      assert.equal(bundle.ok, true);
      assert.equal(bundle.files.size, 0);
      assert.equal(bundle.manifest.fileCount, 0);
      assert.equal(bundle.totalChars, 0);
      assert.deepEqual(bundle.manifest.contents, { workflows: [], state: [], docs: [] });
    });

    test('still bundles state when the repo directory is missing', () => {
      write(stateDir, 'lessons/l.md', 'lesson\n');
      const bundle = buildPortableBundle({ repoDir: join(root, 'missing-repo'), stateDir });

      assert.equal(bundle.ok, true);
      assert.deepEqual(pathsUnder(bundle, 'state/'), ['state/lessons/l.md']);
    });

    test('defaults the state directory to $HOME/.local/state/curl-ai-bridge', () => {
      const home = join(root, 'fake-home');
      const state = join(home, '.local', 'state', 'curl-ai-bridge');
      write(state, 'lessons/home-lesson.md', 'from home\n');

      const previousHome = process.env.HOME;
      process.env.HOME = home;
      try {
        const bundle = buildPortableBundle({ repoDir });
        assert.equal(bundle.manifest.stateDir, state);
        assert.deepEqual(pathsUnder(bundle, 'state/lessons/'), ['state/lessons/home-lesson.md']);
      } finally {
        process.env.HOME = previousHome;
      }
    });

    test('maxFileBytes gates workflow scripts only, inclusive at the boundary', () => {
      const maxFileBytes = 1024;
      write(repoDir, 'scripts/swarm-oversize.mjs', 'x'.repeat(maxFileBytes + 1));
      write(repoDir, 'scripts/swarm-exact.mjs', 'x'.repeat(maxFileBytes));
      write(stateDir, 'queue/active/keep.json', 'y'.repeat(2000));

      const bundle = buildPortableBundle({ repoDir, stateDir, maxFileBytes });

      assert.deepEqual(pathsUnder(bundle, 'workflows/'), ['workflows/swarm-exact.mjs']);
      assert.deepEqual(pathsUnder(bundle, 'state/queue/'), ['state/queue/active/keep.json']);
    });

    test('caps the lessons snapshot at 50 files', () => {
      for (let i = 0; i < 55; i++) {
        write(stateDir, `lessons/lesson-${String(i).padStart(2, '0')}.md`, `lesson ${i}\n`);
      }
      const bundle = buildPortableBundle({ repoDir, stateDir });
      assert.equal(pathsUnder(bundle, 'state/lessons/').length, 50);
      assert.equal(bundle.manifest.fileCount, 50);
    });

    test('is read-only: does not add or modify files in repo or state', () => {
      write(repoDir, 'scripts/swarm-a.mjs', 'a\n');
      write(stateDir, 'lessons/l.md', 'l\n');

      const repoBefore = tree(repoDir);
      const stateBefore = tree(stateDir);
      buildPortableBundle({ repoDir, stateDir });

      assert.deepEqual(tree(repoDir), repoBefore);
      assert.deepEqual(tree(stateDir), stateBefore);
    });
  });

  describe('writePortableBundle', () => {
    test('writes every bundled file plus manifest.json and returns a summary', () => {
      const outDir = join(root, 'nested', 'deeper', 'out');
      const bundle = makeBundle({
        'workflows/swarm-a.mjs': 'A\n',
        'state/lessons/l.md': 'L\n'
      });

      const result = writePortableBundle(bundle, outDir);

      assert.deepEqual(result, {
        ok: true,
        outDir,
        manifestPath: join(outDir, 'manifest.json'),
        fileCount: 2
      });
      assert.equal(readFileSync(join(outDir, 'workflows/swarm-a.mjs'), 'utf8'), 'A\n');
      assert.equal(readFileSync(join(outDir, 'state/lessons/l.md'), 'utf8'), 'L\n');

      const manifestText = readFileSync(join(outDir, 'manifest.json'), 'utf8');
      assert.ok(manifestText.endsWith('\n'));
      assert.deepEqual(JSON.parse(manifestText), bundle.manifest);
      assert.equal(existsSync(join(outDir, 'manifest.json')), true);
    });

    test('throws when outDir is missing or empty', () => {
      assert.throws(() => writePortableBundle(makeBundle({}), undefined), /outDir required/);
      assert.throws(() => writePortableBundle(makeBundle({}), ''), /outDir required/);
    });

    test('writes only manifest.json for an empty bundle', () => {
      const outDir = join(root, 'empty-out');
      const result = writePortableBundle(makeBundle({}), outDir);

      assert.equal(result.fileCount, 0);
      assert.deepEqual(readdirSync(outDir), ['manifest.json']);
      assert.equal(JSON.parse(readFileSync(join(outDir, 'manifest.json'), 'utf8')).fileCount, 0);
    });

    test('persists redacted content and never writes secret-named source files', () => {
      write(repoDir, 'scripts/swarm-secret.mjs', `API_TOKEN=${SECRET}\n`);
      write(repoDir, 'scripts/.env', `TOKEN=${SECRET}\n`);
      const bundle = buildPortableBundle({ repoDir, stateDir });

      const outDir = join(root, 'secret-out');
      writePortableBundle(bundle, outDir);

      const written = walkFiles(outDir);
      const contents = written.map((p) => readFileSync(p, 'utf8')).join('\n');
      assert.ok(!contents.includes(SECRET));
      assert.match(contents, /API_TOKEN=\[REDACTED\]/);
      assert.ok(!written.some((p) => p.endsWith('/.env') || p.endsWith('credentials.json')));
    });
  });

  describe('CLI', () => {
    test('--help and -h exit 0 and print usage', () => {
      for (const flag of ['--help', '-h']) {
        const result = runCli([flag]);
        assert.equal(result.status, 0, flag);
        assert.match(result.stdout, /Usage: node scripts\/swarm-portable-pack\.mjs/);
        assert.match(result.stdout, /--repo <dir>/);
      }
    });

    test('prints a JSON summary when --out is omitted', () => {
      write(repoDir, 'scripts/swarm-cli.mjs', "const key = 'sk-abcdefghijklmnopqrst';\n");
      write(repoDir, 'docs/ideas/idea.md', 'idea\n');
      write(stateDir, 'lessons/l.md', 'lesson\n');
      write(stateDir, 'queue/active/q.json', '{}\n');

      const result = runCli(['--repo', repoDir, '--state', stateDir]);

      assert.equal(result.status, 0);
      const summary = JSON.parse(result.stdout);
      assert.equal(summary.ok, true);
      assert.equal(summary.fileCount, 4);
      assert.equal(summary.workflows, 1);
      assert.equal(summary.state, 2);
      assert.equal(summary.docs, 1);
      assert.equal(summary.redactedFiles, 1);
      assert.ok(summary.totalChars > 0);
    });

    test('--out writes the bundle and manifest', () => {
      write(repoDir, 'scripts/swarm-cli.mjs', 'console.log(1);\n');
      write(stateDir, 'lessons/l.md', 'lesson\n');
      const outDir = join(root, 'cli-out');

      const result = runCli(['--repo', repoDir, '--state', stateDir, '--out', outDir]);

      assert.equal(result.status, 0);
      const summary = JSON.parse(result.stdout);
      assert.equal(summary.ok, true);
      assert.equal(summary.outDir, outDir);
      assert.equal(summary.manifestPath, join(outDir, 'manifest.json'));
      assert.equal(summary.fileCount, 2);
      assert.ok(existsSync(join(outDir, 'manifest.json')));
      assert.equal(
        readFileSync(join(outDir, 'workflows/swarm-cli.mjs'), 'utf8'),
        'console.log(1);\n'
      );
      assert.equal(readFileSync(join(outDir, 'state/lessons/l.md'), 'utf8'), 'lesson\n');
    });

    test('tolerates missing repo and state directories', () => {
      const result = runCli(['--repo', join(root, 'nope-repo'), '--state', join(root, 'nope-state')]);

      assert.equal(result.status, 0);
      const summary = JSON.parse(result.stdout);
      assert.equal(summary.ok, true);
      assert.equal(summary.fileCount, 0);
      assert.equal(summary.excludedSecrets, 0);
    });
  });
});