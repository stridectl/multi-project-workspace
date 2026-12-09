import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { renderPrompt } from '../scripts/swarm-prompt.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');
const SCRIPT = resolve(REPO_ROOT, 'scripts', 'swarm-prompt.mjs');
const PREFIX_FILE = join(REPO_ROOT, 'prompts', 'swarm-system-prefix-v1.md');

const HEX_SHA256 = /^[0-9a-f]{64}$/;
const sha256 = (value) => createHash('sha256').update(value).digest('hex');

// scripts/swarm-prompt.mjs feeds static_prefix.sha256 through the same canonical
// JSON serialisation as the cache key, so a bare string is hashed as
// JSON.stringify(prefix) -- with its quotes and escapes. Pin that behaviour
// explicitly so a change to the script is a deliberate test update.
const sha256Text = (value) => sha256(JSON.stringify(value));

// Fingerprint keys are canonicalised (sorted) before serialising, so the expected
// JSON string lists them alphabetically: model, prefix, provider, version.
const expectedFingerprint = ({ version, prefix, provider, model }) =>
  sha256(JSON.stringify({ model, prefix, provider, version }));

// Build a throwaway repository root containing a prompts/ prefix file.
function tempRoot(t, contents) {
  const root = mkdtempSync(join(tmpdir(), 'swarm-prompt-test-'));
  if (contents !== undefined) {
    mkdirSync(join(root, 'prompts'), { recursive: true });
    writeFileSync(join(root, 'prompts', 'swarm-system-prefix-v1.md'), contents);
  }
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function runCli(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
}

describe('renderPrompt: static prefix', () => {
  test('reads prompts/swarm-system-prefix-v1.md from the supplied root', (t) => {
    const root = tempRoot(t, 'Prefix-Version: 1.0.0\n\nHello\n');
    const { static_prefix: prefix } = renderPrompt({ root });

    assert.equal(prefix.content, 'Prefix-Version: 1.0.0\n\nHello\n');
    assert.equal(prefix.version, '1.0.0');
    assert.equal(prefix.sha256, sha256Text('Prefix-Version: 1.0.0\n\nHello\n'));
  });

  test('normalizes CRLF line endings and collapses trailing whitespace to one newline', (t) => {
    const root = tempRoot(t, 'Prefix-Version: 1.2.3\r\n\r\n# Body\r\nline two\r\n\r\n');
    const { static_prefix: prefix } = renderPrompt({ root });

    assert.equal(prefix.content, 'Prefix-Version: 1.2.3\n\n# Body\nline two\n');
    assert.ok(!prefix.content.includes('\r'));
    assert.equal(prefix.sha256, sha256Text('Prefix-Version: 1.2.3\n\n# Body\nline two\n'));
  });

  test('hashes the normalized prefix rather than the raw bytes', (t) => {
    const raw = 'Prefix-Version: 1.0.0\r\n\r\nHi\r\n\r\n';
    const normalized = 'Prefix-Version: 1.0.0\n\nHi\n';
    const root = tempRoot(t, raw);
    const { static_prefix: prefix } = renderPrompt({ root });

    assert.equal(prefix.sha256, sha256Text(normalized));
    assert.notEqual(prefix.sha256, sha256Text(raw));
  });

  test('hashes the JSON-encoded prefix, not its raw text', (t) => {
    const root = tempRoot(t, 'Prefix-Version: 1.0.0\n\nBody\n');
    const { static_prefix: prefix } = renderPrompt({ root });

    // The script hashes JSON.stringify(prefix), so the digest is over the quoted
    // string rather than the plain text. This is the observed contract today.
    assert.equal(prefix.sha256, sha256Text(prefix.content));
    assert.notEqual(prefix.sha256, sha256(prefix.content));
  });

  test('appends exactly one trailing newline when the file lacks one', (t) => {
    const root = tempRoot(t, 'Prefix-Version: 1.0.0\n\n# Title');
    const { static_prefix: prefix } = renderPrompt({ root });

    assert.equal(prefix.content, 'Prefix-Version: 1.0.0\n\n# Title\n');
    assert.equal(prefix.content.endsWith('\n'), true);
    assert.equal(prefix.content.endsWith('\n\n'), false);
  });

  test('trims trailing whitespace on the final line but keeps leading whitespace', (t) => {
    const root = tempRoot(t, 'Prefix-Version: 1.0.0\n\n  indented  \n\n\n');
    const { static_prefix: prefix } = renderPrompt({ root });

    assert.equal(prefix.content, 'Prefix-Version: 1.0.0\n\n  indented\n');
  });

  test('treats an empty prefix file as a single newline with an unknown version', (t) => {
    const root = tempRoot(t, '');
    const { static_prefix: prefix } = renderPrompt({ root });

    assert.equal(prefix.content, '\n');
    assert.equal(prefix.version, 'unknown');
    assert.equal(prefix.sha256, sha256Text('\n'));
  });

  test('extracts the version, including pre-release suffixes', (t) => {
    const root = tempRoot(t, 'Prefix-Version: 2.0.0-rc.1+build.7\n\nBody\n');
    assert.equal(renderPrompt({ root }).static_prefix.version, '2.0.0-rc.1+build.7');
  });

  test('falls back to unknown when the Prefix-Version line is absent', (t) => {
    const root = tempRoot(t, '# No version here\n\nBody\n');
    const { static_prefix: prefix } = renderPrompt({ root });

    assert.equal(prefix.version, 'unknown');
    assert.equal(prefix.content, '# No version here\n\nBody\n');
  });

  test('falls back to unknown when the Prefix-Version value is empty', (t) => {
    const root = tempRoot(t, 'Prefix-Version: \nBody\n');
    assert.equal(renderPrompt({ root }).static_prefix.version, 'unknown');
  });

  test('only recognises a Prefix-Version at the start of a line', (t) => {
    const indented = tempRoot(t, '  Prefix-Version: 3.0.0\nBody\n');
    const inline = tempRoot(t, 'note Prefix-Version: 4.0.0\nBody\n');

    assert.equal(renderPrompt({ root: indented }).static_prefix.version, 'unknown');
    assert.equal(renderPrompt({ root: inline }).static_prefix.version, 'unknown');
  });

  test('uses the first Prefix-Version line when several exist', (t) => {
    const root = tempRoot(t, 'Prefix-Version: 1.0.0\n\nBody\n\nPrefix-Version: 9.9.9\n');
    assert.equal(renderPrompt({ root }).static_prefix.version, '1.0.0');
  });

  test('throws the filesystem error when the prefix file is missing', (t) => {
    const root = tempRoot(t, undefined); // root exists, prompts/ does not
    assert.throws(() => renderPrompt({ root }), (err) => {
      assert.equal(err.code, 'ENOENT');
      assert.match(err.message, /swarm-system-prefix-v1\.md/);
      return true;
    });
  });

  test('throws when the root itself does not exist', (t) => {
    const root = join(tmpdir(), 'swarm-prompt-test-missing-root', String(process.pid));
    assert.throws(() => renderPrompt({ root }), (err) => err.code === 'ENOENT');
    t.after(() => rmSync(root, { recursive: true, force: true }));
  });
});

describe('renderPrompt: output shape and defaults', () => {
  test('returns the documented shape with full payloads', (t) => {
    const prefix = 'Prefix-Version: 1.0.0\n\nBody\n';
    const root = tempRoot(t, prefix);
    const task = { id: 'T1', priority: 2 };
    const context = { files: ['a.md'], nested: { ok: true } };
    const prompt = 'do the thing';

    assert.deepEqual(renderPrompt({ root, task, context, prompt, provider: 'openai', model: 'gpt-x' }), {
      static_prefix: {
        version: '1.0.0',
        sha256: sha256Text(prefix),
        content: prefix,
      },
      cache_boundary: {
        algorithm: 'sha256',
        fingerprint: expectedFingerprint({
          version: '1.0.0',
          prefix,
          provider: 'openai',
          model: 'gpt-x',
        }),
        provider: 'openai',
        model: 'gpt-x',
        provider_cache_hint: 'none_unverified',
        dynamic_payload_excluded: true,
      },
      dynamic_payload: { task, context, prompt },
    });
  });

  test('defaults task, context, prompt, provider and model', (t) => {
    const prefix = 'Prefix-Version: 1.0.0\n';
    const root = tempRoot(t, prefix);
    const result = renderPrompt({ root });

    assert.deepEqual(result.dynamic_payload, { task: {}, context: {}, prompt: '' });
    assert.equal(result.cache_boundary.provider, 'unknown');
    assert.equal(result.cache_boundary.model, 'unknown');
    assert.equal(
      result.cache_boundary.fingerprint,
      expectedFingerprint({ version: '1.0.0', prefix, provider: 'unknown', model: 'unknown' }),
    );
    assert.equal(result.static_prefix.sha256, sha256Text(prefix));
  });

  test('passes nested, array and unicode payloads through unchanged', (t) => {
    const root = tempRoot(t, 'Prefix-Version: 1.0.0\n');
    const task = { ids: [1, [2, 3]], meta: { labels: ['é', '😀'], note: null } };
    const context = { refs: [{ path: 'a b/c.md' }] };
    const prompt = 'Line one\n\nLine two — ünïcode';

    const result = renderPrompt({ root, task, context, prompt });

    assert.deepEqual(result.dynamic_payload.task, task);
    assert.deepEqual(result.dynamic_payload.context, context);
    assert.equal(result.dynamic_payload.prompt, prompt);
  });

  test('does not mutate the caller payloads', (t) => {
    const root = tempRoot(t, 'Prefix-Version: 1.0.0\n');
    const task = { id: 'T1', nested: { a: [1, 2] } };
    const context = { files: ['x'] };

    renderPrompt({ root, task, context, prompt: 'p' });

    assert.deepEqual(task, { id: 'T1', nested: { a: [1, 2] } });
    assert.deepEqual(context, { files: ['x'] });
  });

  test('is deterministic across repeated calls', (t) => {
    const root = tempRoot(t, 'Prefix-Version: 1.0.0\n\nBody\n');
    const first = renderPrompt({ root, task: { id: 'T1' }, prompt: 'p' });
    const second = renderPrompt({ root, task: { id: 'T1' }, prompt: 'p' });

    assert.deepEqual(first, second);
  });
});

describe('renderPrompt: cache boundary', () => {
  test('excludes the dynamic payload from the fingerprint', (t) => {
    const root = tempRoot(t, 'Prefix-Version: 1.0.0\n\nBody\n');
    const base = { root, provider: 'p', model: 'm' };

    const a = renderPrompt({ ...base, prompt: 'one', task: { id: 'T1' }, context: { a: 1 } });
    const b = renderPrompt({ ...base, prompt: 'two', task: { id: 'T2' }, context: { a: 2 } });

    assert.equal(a.cache_boundary.fingerprint, b.cache_boundary.fingerprint);
    assert.equal(a.static_prefix.sha256, b.static_prefix.sha256);
    assert.notEqual(a.dynamic_payload.prompt, b.dynamic_payload.prompt);
  });

  test('changes the fingerprint when the provider changes', (t) => {
    const root = tempRoot(t, 'Prefix-Version: 1.0.0\n');
    const base = { root, model: 'm' };

    assert.notEqual(
      renderPrompt({ ...base, provider: 'a' }).cache_boundary.fingerprint,
      renderPrompt({ ...base, provider: 'b' }).cache_boundary.fingerprint,
    );
  });

  test('changes the fingerprint when the model changes', (t) => {
    const root = tempRoot(t, 'Prefix-Version: 1.0.0\n');
    const base = { root, provider: 'p' };

    assert.notEqual(
      renderPrompt({ ...base, model: 'a' }).cache_boundary.fingerprint,
      renderPrompt({ ...base, model: 'b' }).cache_boundary.fingerprint,
    );
  });

  test('changes the fingerprint when the prefix changes', (t) => {
    const one = tempRoot(t, 'Prefix-Version: 1.0.0\n\nBody one\n');
    const two = tempRoot(t, 'Prefix-Version: 1.0.0\n\nBody two\n');

    assert.notEqual(
      renderPrompt({ root: one, provider: 'p', model: 'm' }).cache_boundary.fingerprint,
      renderPrompt({ root: two, provider: 'p', model: 'm' }).cache_boundary.fingerprint,
    );
  });

  test('hashes the canonically serialised boundary with sorted keys', (t) => {
    const prefix = 'Prefix-Version: 7.7.7\n\nP\n';
    const root = tempRoot(t, prefix);
    const sortedJson = JSON.stringify({ model: 'mod', prefix, provider: 'prov', version: '7.7.7' });
    const unsortedJson = JSON.stringify({ version: '7.7.7', prefix, provider: 'prov', model: 'mod' });

    assert.notEqual(sortedJson, unsortedJson); // key order is observable in the serialisation
    assert.equal(
      renderPrompt({ root, provider: 'prov', model: 'mod' }).cache_boundary.fingerprint,
      sha256(sortedJson),
    );
  });

  test('keeps the provider cache hint explicit about being unverified', (t) => {
    const root = tempRoot(t, 'Prefix-Version: 1.0.0\n');
    const { cache_boundary } = renderPrompt({ root, provider: 'p', model: 'm' });

    assert.equal(cache_boundary.algorithm, 'sha256');
    assert.equal(cache_boundary.provider_cache_hint, 'none_unverified');
    assert.equal(cache_boundary.dynamic_payload_excluded, true);
  });
});

describe('renderPrompt: default root', () => {
  test('uses the repository prompts directory when root is omitted', () => {
    const raw = readFileSync(PREFIX_FILE, 'utf8');
    const expectedContent = raw.replace(/\r\n/g, '\n').trimEnd() + '\n';
    const result = renderPrompt();

    assert.equal(result.static_prefix.content, expectedContent);
    assert.equal(result.static_prefix.version, '1.0.0');
    assert.equal(result.static_prefix.sha256, sha256Text(expectedContent));
    assert.deepEqual(result.dynamic_payload, { task: {}, context: {}, prompt: '' });
  });
});

describe('swarm-prompt CLI', () => {
  test('prints indented JSON for render and maps every flag', () => {
    const result = runCli([
      'render',
      '--task-json', '{"id":"T1","tags":["a"]}',
      '--context-json', '{"files":["f.md"]}',
      '--prompt', 'do it',
      '--provider', 'prov',
      '--model', 'mod',
    ]);

    assert.equal(result.status, 0);
    assert.equal(result.stderr, '');
    assert.equal(result.stdout.startsWith('{\n  "static_prefix"'), true);

    const parsed = JSON.parse(result.stdout);
    assert.deepEqual(parsed.dynamic_payload, {
      task: { id: 'T1', tags: ['a'] },
      context: { files: ['f.md'] },
      prompt: 'do it',
    });
    assert.equal(parsed.cache_boundary.provider, 'prov');
    assert.equal(parsed.cache_boundary.model, 'mod');
    assert.equal(parsed.static_prefix.version, '1.0.0');

    // CLI output must equal the library output for the same inputs.
    assert.deepEqual(parsed, renderPrompt({
      task: { id: 'T1', tags: ['a'] },
      context: { files: ['f.md'] },
      prompt: 'do it',
      provider: 'prov',
      model: 'mod',
    }));
  });

  test('defaults when only the subcommand is given', () => {
    const result = runCli(['render']);

    assert.equal(result.status, 0);
    const parsed = JSON.parse(result.stdout);
    assert.deepEqual(parsed.dynamic_payload, { task: {}, context: {}, prompt: '' });
    assert.equal(parsed.cache_boundary.provider, 'unknown');
    assert.equal(parsed.cache_boundary.model, 'unknown');
  });

  test('passes an empty JSON array task through instead of defaulting it', () => {
    const result = runCli(['render', '--task-json', '[]']);

    assert.equal(result.status, 0);
    assert.deepEqual(JSON.parse(result.stdout).dynamic_payload.task, []);
  });

  test('does not let a following flag become the value of the previous flag', () => {
    const result = runCli(['render', '--provider', '--model', 'm']);

    assert.equal(result.status, 0);
    // Current parser behaviour: a flag with no value becomes a boolean marker.
    assert.equal(JSON.parse(result.stdout).cache_boundary.provider, true);
    assert.equal(JSON.parse(result.stdout).cache_boundary.model, 'm');
  });

  test('exits 2 with a usage error when no subcommand is given', () => {
    const result = runCli([]);

    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, 'usage: prompt render\n');
  });

  test('exits 2 with a usage error for an unknown subcommand', () => {
    const result = runCli(['nope']);

    assert.equal(result.status, 2);
    assert.equal(result.stderr, 'usage: prompt render\n');
  });

  test('exits 2 when --task-json is not valid JSON', () => {
    const result = runCli(['render', '--task-json', '{oops']);

    assert.equal(result.status, 2);
    assert.match(result.stderr, /JSON/);
    assert.equal(result.stdout, '');
  });
});

describe('swarm-prompt module import', () => {
  test('exports renderPrompt without running the CLI or printing anything', () => {
    const result = spawnSync(
      process.execPath,
      ['--input-type=module', '-e',
        `const m = await import(${JSON.stringify(SCRIPT)}); process.stdout.write(Object.keys(m).sort().join('\\n'))`],
      { encoding: 'utf8' },
    );

    assert.equal(result.status, 0);
    assert.equal(result.stdout, 'renderPrompt');
    assert.equal(result.stderr, '');
  });
});