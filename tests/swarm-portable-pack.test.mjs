import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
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

    test('redacts export-prefixed assignments', () => {
      assert.equal(redactSecrets(`export API_TOKEN=${SECRET}`), 'export API_TOKEN=[REDACTED]');
    });

    test('redacts JSON secret properties and remains idempotent', () => {
      const input = '{"client_secret":"prod-oauth-secret","apiKey":123,"token":true}';
      const output = redactSecrets(input, { json: true });
      assert.deepEqual(JSON.parse(output), {
        client_secret: '[REDACTED]',
        apiKey: '[REDACTED]',
        token: '[REDACTED]'
      });
      assert.ok(!output.includes('prod-oauth-secret'));
      assert.equal(redactSecrets(output, { json: true }), output);
    });

    test('redacts escaped and credential JSON keys recursively', () => {
      const input = String.raw`{"\u0074oken":"opaque-value","credentials":"user:opaque-password","authorization":"Bearer opaque","nested":{"client_secret":{"value":"prod-oauth-secret"}}}`;
      const output = redactSecrets(input, { json: true });
      assert.deepEqual(JSON.parse(output), {
        token: '[REDACTED]',
        credentials: '[REDACTED]',
        authorization: '[REDACTED]',
        nested: { client_secret: '[REDACTED]' }
      });
      assert.ok(!output.includes('opaque-value'));
      assert.ok(!output.includes('opaque-password'));
    });

    test('preserves source code and token-count metadata', () => {
      const source = '"L3_SIGNING_TOKEN": token,';
      assert.equal(redactSecrets(source), source);
      const metadata = '{"estimatedTokens":10,"maxTokens":20,"matchedTokens":3,"tokenCount":4,"tokens":4}';
      assert.equal(redactSecrets(metadata, { json: true }), metadata);
    });

    test('redacts JSON Lines without changing metadata', () => {
      const input = String.raw`{"\u0074oken":"opaque-value"}` + '\n{"estimatedTokens":2}\n';
      const output = redactSecrets(input, { json: true });
      const rows = output.trim().split('\n').map((line) => JSON.parse(line));
      assert.equal(rows[0].token, '[REDACTED]');
      assert.equal(rows[1].estimatedTokens, 2);
    });

    test('fails closed on malformed JSON containers', () => {
      assert.throws(
        () => redactSecrets(String.raw`{"\u0074oken":"opaque-value",}`, { json: true }),
        /malformed JSON/
      );
    });

    test('fails closed for mixed JSONL credentials and invalid lines', () => {
      const input = String.raw`{"token":"opaque-secret"}` + '\nnot-json\n';
      assert.throws(() => redactSecrets(input, { json: true }), /malformed JSON/);
    });

    test('redacts token-prefixed credential keys without exempting metadata', () => {
      const input = '{"tokenSecret":"opaque","token_value":"opaque","token_key":"opaque","tokenPassword":"opaque","maxApiKey":"opaque","totalToken":"opaque","estimatedPassword":"opaque"}';
      const parsed = JSON.parse(redactSecrets(input, { json: true }));
      for (const key of ['tokenSecret', 'token_value', 'token_key', 'tokenPassword', 'maxApiKey', 'totalToken', 'estimatedPassword']) {
        assert.equal(parsed[key], '[REDACTED]', key);
      }
      const metadata = '{"estimatedTokens":10,"maxTokens":20,"matchedTokens":3,"tokenCount":4,"tokens":4}';
      assert.equal(redactSecrets(metadata, { json: true }), metadata);
    });

    test('redacts compound credential JSON keys with opaque values', () => {
      const input = '{"access_token_value": "opaque-value-456","aws_access_key_id":"opaque-value-789","aws_secret_access_key":"opaque-value-321","nested":{"client_secret":"opaque-value-654"}}';
      const parsed = JSON.parse(redactSecrets(input, { json: true }));
      assert.equal(parsed.access_token_value, '[REDACTED]');
      assert.equal(parsed.aws_access_key_id, '[REDACTED]');
      assert.equal(parsed.aws_secret_access_key, '[REDACTED]');
      assert.equal(parsed.nested.client_secret, '[REDACTED]');
    });

    test('preserves numeric metadata and non-sensitive compound-looking keys', () => {
      const input = '{"tokenCount":4,"estimatedTokens":10,"matchedTokens":3,"tokens":4,"maxTokens":20,"tokenizer":"opaque-value","secretary":"opaque-value"}';
      assert.equal(redactSecrets(input, { json: true }), input);
    });

    test('redacts opaque token metadata values while preserving numeric counts', () => {
      const input = '{"tokens":"prod-oauth-secret","estimatedTokens":"opaque","tokenCount":4}';
      const parsed = JSON.parse(redactSecrets(input, { json: true }));
      assert.equal(parsed.tokens, '[REDACTED]');
      assert.equal(parsed.estimatedTokens, '[REDACTED]');
      assert.equal(parsed.tokenCount, 4);

      const nested = JSON.parse(redactSecrets('{"tokens":{"value":"opaque-secret"}}', { json: true }));
      assert.equal(nested.tokens, '[REDACTED]');
    });

    test('redacts decoded escaped JSON string values and preserves valid JSON', () => {
      const input = String.raw`{"notes":"setup\nGITHUB_TOKEN=abcd1234","description":"sk\u002dabcdefghijklmnopqrst","authorizationNote":"Bearer\u0020abcdef0123456789abcdef"}`;
      const output = redactSecrets(input, { json: true });
      const parsed = JSON.parse(output);
      assert.equal(parsed.notes, 'setup\nGITHUB_TOKEN=[REDACTED]');
      assert.equal(parsed.description, '[REDACTED]');
      assert.equal(parsed.authorizationNote, '[REDACTED]');
      assert.ok(!output.includes('abcd1234'));
      assert.ok(!output.includes('abcdefghijklmnopqrst'));
      assert.ok(!output.includes('abcdef0123456789abcdef'));

      const safe = '{"notes":"ordinary prose"}';
      assert.equal(redactSecrets(safe, { json: true }), safe);
    });

    test('recursively redacts bounded JSON-in-string values', () => {
      const inner = JSON.stringify({
        token: 'opaque-value',
        nested: { description: 'setup\nGITHUB_TOKEN=abcd1234' }
      });
      const input = JSON.stringify({ notes: inner, safe: 'visible' });
      const output = redactSecrets(input, { json: true });
      const outer = JSON.parse(output);
      const decoded = JSON.parse(outer.notes);
      assert.equal(decoded.token, '[REDACTED]');
      assert.equal(decoded.nested.description, 'setup\nGITHUB_TOKEN=[REDACTED]');
      assert.equal(outer.safe, 'visible');

      const doubleEncoded = JSON.stringify({ notes: JSON.stringify('sk-abcdefghijklmnopqrst') });
      const decodedDouble = JSON.parse(JSON.parse(redactSecrets(doubleEncoded, { json: true })).notes);
      assert.equal(decodedDouble, '[REDACTED]');
    });

    test('preserves __proto__ keys and rejects redacted-key collisions', () => {
      const output = redactSecrets('{"__proto__":{"polluted":true},"token":"opaque"}', { json: true });
      const parsed = JSON.parse(output);
      assert.ok(Object.hasOwn(parsed, '__proto__'));
      assert.equal({}.polluted, undefined);
      assert.throws(
        () => redactSecrets('{"sk-abcdefghijklmnopqrst":"one","[REDACTED]":"two"}', { json: true }),
        /duplicate redacted keys/
      );
    });

    test('preserves ordinary bracket text, deep JSON, and redacted strings', () => {
      for (const value of ['[WIP] fix', '[x] done', '[REDACTED]']) {
        const input = JSON.stringify({ title: value });
        assert.equal(redactSecrets(input, { json: true }), input);
      }
      let deep = { title: '[WIP] fix' };
      for (let index = 0; index < 10; index++) deep = { nested: deep };
      const deepInput = JSON.stringify(deep);
      assert.equal(redactSecrets(deepInput, { json: true }), deepInput);

      const redacted = redactSecrets(JSON.stringify({ token: 'sk-abcdefghijklmnopqrst' }), { json: true });
      assert.equal(redactSecrets(redacted, { json: true }), redacted);
    });

    test('fails closed on malformed escaped non-container JSON', () => {
      assert.throws(
        () => redactSecrets(String.raw`sk\u002dabcdefghijklmnopqrst`, { json: true }),
        /malformed JSON/
      );
      assert.throws(
        () => redactSecrets(JSON.stringify({ notes: '{"token":"opaque-value",}' }), { json: true }),
        /malformed JSON/
      );
      for (const fragment of ['"token": "opaque-value"', 'apiKey: opaque-value']) {
        assert.throws(() => redactSecrets(fragment, { json: true }), /malformed JSON/, fragment);
      }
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

    test('recognizes secret paths with Windows separators', () => {
      for (const p of ['workflows\\.env', 'docs\\governance\\.env.local', 'workflows\\credentials.json']) {
        assert.equal(isSecretPath(p), true, p)
      }
    })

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

    test('redacts JSON credentials in repository workflows and governance', () => {
      write(repoDir, 'workflows/config.json', String.raw`{"\u0074oken":"opaque-value","credentials":"user:opaque-password","client_secret":"prod-oauth-secret"}`);
      write(repoDir, 'docs/governance/settings.json', '{"apiKey":123}');
      write(repoDir, 'workflows/l3-signing-operator.py', '"L3_SIGNING_TOKEN": token,\n');

      const bundle = buildPortableBundle({ repoDir, stateDir });

      const workflow = bundle.files.get('workflows/config.json');
      const governance = bundle.files.get('docs/governance/settings.json');
      const operator = bundle.files.get('workflows/l3-signing-operator.py');
      assert.ok(workflow.includes('"client_secret":"[REDACTED]"'));
      assert.ok(workflow.includes('"token":"[REDACTED]"'));
      assert.ok(workflow.includes('"credentials":"[REDACTED]"'));
      assert.ok(!workflow.includes('opaque-value'));
      assert.ok(!workflow.includes('opaque-password'));
      assert.ok(!workflow.includes('prod-oauth-secret'));
      assert.ok(governance.includes('"apiKey":"[REDACTED]"'));
      assert.ok(operator.includes('"L3_SIGNING_TOKEN": token,'));
      assert.equal(bundle.manifest.redactedFiles, 2);
    });

    test('excludes YAML files with sensitive keys', () => {
      write(repoDir, 'workflows/config.yaml', 'apiKey: opaque-secret\n');
      write(repoDir, 'docs/governance/safe.yaml', 'title: visible\n');

      const bundle = buildPortableBundle({ repoDir, stateDir });

      assert.ok(!bundle.files.has('workflows/config.yaml'));
      assert.ok(bundle.files.has('docs/governance/safe.yaml'));
      assert.equal(bundle.manifest.excludedSecrets, 1);
    });

    test('excludes YAML flow and explicit sensitive mappings but keeps safe mappings', () => {
      write(repoDir, 'workflows/flow.yaml', '{token: opaque-secret}\n')
      write(repoDir, 'workflows/explicit.yaml', '? api_key\n: prod-oauth-secret\n')
      write(repoDir, 'workflows/nested-flow.yaml', '{nested: {api_key: "prod-oauth-secret"}}\n')
      write(repoDir, 'workflows/safe-flow.yaml', '{title: visible, estimatedTokens: 4}\n')
      write(repoDir, 'workflows/safe-explicit.yaml', '? title\n: visible\n')

      const bundle = buildPortableBundle({ repoDir, stateDir })

      assert.ok(!bundle.files.has('workflows/flow.yaml'))
      assert.ok(!bundle.files.has('workflows/explicit.yaml'))
      assert.ok(!bundle.files.has('workflows/nested-flow.yaml'))
      assert.ok(bundle.files.has('workflows/safe-flow.yaml'))
      assert.ok(bundle.files.has('workflows/safe-explicit.yaml'))
      assert.equal(bundle.manifest.excludedSecrets, 3)
    })

    test('decodes quoted YAML keys and preserves single-entry numeric metadata', () => {
      write(repoDir, 'workflows/quoted-colon.yaml', '"foo:api_key": opaque-value\n')
      write(repoDir, 'workflows/escaped-key.yaml', String.raw`"\u0074oken": opaque-value` + '\n')
      write(repoDir, 'workflows/explicit-escaped.yaml', String.raw`? "\u0074oken"` + '\n: prod-oauth-secret\n')
      write(repoDir, 'workflows/plain-colon.yaml', 'foo:api_key: opaque-value\n')
      write(repoDir, 'workflows/node-property.yaml', '? !!str credential\n: opaque-value\n')
      write(repoDir, 'workflows/escaped-scalar.yaml', String.raw`endpoint: "sk\u002dabcdefghijklmnopqrst"` + '\n')
      write(repoDir, 'workflows/safe-escape.yaml', String.raw`title: "hello\nworld"` + '\n')
      write(repoDir, 'workflows/safe-url.yaml', 'title: https://example.test\n')
      write(repoDir, 'workflows/safe-metadata.yaml', '{estimatedTokens: 4}\n')
      write(repoDir, 'workflows/safe-metadata-first.yaml', '{estimatedTokens: 4, title: visible}\n')

      const bundle = buildPortableBundle({ repoDir, stateDir })

      assert.ok(!bundle.files.has('workflows/quoted-colon.yaml'))
      assert.ok(!bundle.files.has('workflows/escaped-key.yaml'))
      assert.ok(!bundle.files.has('workflows/explicit-escaped.yaml'))
      assert.ok(!bundle.files.has('workflows/plain-colon.yaml'))
      assert.ok(!bundle.files.has('workflows/node-property.yaml'))
      assert.ok(!bundle.files.has('workflows/escaped-scalar.yaml'))
      assert.ok(bundle.files.has('workflows/safe-escape.yaml'))
      assert.ok(bundle.files.has('workflows/safe-url.yaml'))
      assert.ok(bundle.files.has('workflows/safe-metadata.yaml'))
      assert.ok(bundle.files.has('workflows/safe-metadata-first.yaml'))
      assert.equal(bundle.manifest.excludedSecrets, 6)
    })

    test('excludes double-quoted YAML scalars with a backslash-newline continuation', () => {
      write(repoDir, 'workflows/continuation-secret.yaml', 'note: "abc\\\nopaque-value-123"\n')
      write(repoDir, 'workflows/continuation-safe.yaml', 'note: "abc"\n')

      const bundle = buildPortableBundle({ repoDir, stateDir })

      assert.ok(!bundle.files.has('workflows/continuation-secret.yaml'))
      assert.ok(bundle.files.has('workflows/continuation-safe.yaml'))
      assert.equal(bundle.manifest.excludedSecrets, 1)
    })

    test('excludes malformed JSON files without aborting the safe bundle', () => {
      write(repoDir, 'workflows/bad.json', '{"token":"opaque-value",}')
      write(repoDir, 'workflows/good.json', '{"title":"[WIP] fix"}')
      write(stateDir, 'queue/active/truncated.jsonl', '{"id":"ok"}\n{"id":')

      const bundle = buildPortableBundle({ repoDir, stateDir })

      assert.ok(!bundle.files.has('workflows/bad.json'))
      assert.ok(bundle.files.has('workflows/good.json'))
      assert.ok(!bundle.files.has('state/queue/active/truncated.jsonl'))
      assert.equal(bundle.manifest.excludedSecrets, 2)
    })

    test('excludes Python bytecode caches from portable bundles', () => {
      write(repoDir, 'workflows/safe.py', 'print("ok")\n')
      write(repoDir, 'workflows/generated.pyc', 'bytecode')
      write(repoDir, 'workflows/__pycache__/safe.pyc', 'bytecode')

      const bundle = buildPortableBundle({ repoDir, stateDir })

      assert.deepEqual(pathsUnder(bundle, 'workflows/'), ['workflows/safe.py'])
    })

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

    test('bundles repository workflows and governance documents', () => {
      write(repoDir, 'workflows/l3-signing-api.mjs', 'api\n')
      write(repoDir, 'docs/governance/contract.md', 'contract\n')

      const bundle = buildPortableBundle({ repoDir, stateDir })

      assert.deepEqual(pathsUnder(bundle, 'workflows/'), ['workflows/l3-signing-api.mjs'])
      assert.deepEqual(pathsUnder(bundle, 'docs/governance/'), ['docs/governance/contract.md'])
    })

    test('rejects collisions between copied scripts and repository workflows', () => {
      write(repoDir, 'scripts/swarm-shared.mjs', 'script\\n')
      write(repoDir, 'workflows/swarm-shared.mjs', 'workflow\\n')

      assert.throws(() => buildPortableBundle({ repoDir, stateDir }), /duplicate portable bundle path/)
    })

    test('applies maxFileBytes to repository workflows and governance documents', () => {
      const maxFileBytes = 16;
      write(repoDir, 'workflows/exact.md', 'x'.repeat(maxFileBytes))
      write(repoDir, 'workflows/oversize.md', 'x'.repeat(maxFileBytes + 1))
      write(repoDir, 'docs/governance/exact.md', 'y'.repeat(maxFileBytes))
      write(repoDir, 'docs/governance/oversize.md', 'y'.repeat(maxFileBytes + 1))

      const bundle = buildPortableBundle({ repoDir, stateDir, maxFileBytes })

      assert.deepEqual(pathsUnder(bundle, 'workflows/'), ['workflows/exact.md'])
      assert.deepEqual(pathsUnder(bundle, 'docs/governance/'), ['docs/governance/exact.md'])
    })

    test('applies secret policies to repository workflows and governance documents', () => {
      write(repoDir, 'workflows/.env', `TOKEN=${SECRET}\n`)
      write(repoDir, 'workflows/note.md', `export API_TOKEN=${SECRET}\n`)
      write(repoDir, 'docs/governance/.env', `TOKEN=${SECRET}\n`)
      write(repoDir, 'docs/governance/note.md', `API_TOKEN=${SECRET}\n`)

      const bundle = buildPortableBundle({ repoDir, stateDir })

      assert.equal(bundle.manifest.excludedSecrets, 2)
      assert.equal(bundle.manifest.redactedFiles, 2)
      assert.deepEqual(pathsUnder(bundle, 'workflows/'), ['workflows/note.md'])
      assert.deepEqual(pathsUnder(bundle, 'docs/governance/'), ['docs/governance/note.md'])
      assert.ok(bundle.files.get('workflows/note.md').includes('export API_TOKEN=[REDACTED]'))
      for (const content of bundle.files.values()) assert.ok(!content.includes(SECRET))
    })

    test('refuses symlink files that could expose files outside the source root', () => {
      write(repoDir, 'workflows/safe.md', 'safe\n')
      const outside = join(root, 'outside.txt')
      writeFileSync(outside, 'private outside content\n')
      symlinkSync(outside, join(repoDir, 'workflows', 'escape.md'))

      assert.throws(() => buildPortableBundle({ repoDir, stateDir }), /refusing symlink/)
    })

    test('refuses symlinked directories during governance traversal', () => {
      write(repoDir, 'docs/governance/safe.md', 'safe\n')
      const outsideDir = join(root, 'outside-dir')
      mkdirSync(outsideDir, { recursive: true })
      writeFileSync(join(outsideDir, 'private.md'), 'private outside content\n')
      symlinkSync(outsideDir, join(repoDir, 'docs/governance/escape'), 'dir')

      assert.throws(() => buildPortableBundle({ repoDir, stateDir }), /refusing symlink/)
    })

    test('refuses a symlinked source root', () => {
      const actualRepo = join(root, 'actual-repo')
      write(actualRepo, 'workflows/safe.md', 'safe\n')
      const linkedRepo = join(root, 'linked-repo')
      symlinkSync(actualRepo, linkedRepo, 'dir')

      assert.throws(() => buildPortableBundle({ repoDir: linkedRepo, stateDir }), /source root/)
    })

    test('allows symlinked ancestors while keeping traversal inside the real root', () => {
      const realBase = join(root, 'real-base')
      const actualRepo = join(realBase, 'repo')
      write(actualRepo, 'workflows/safe.md', 'safe\\n')
      const linkedBase = join(root, 'linked-base')
      symlinkSync(realBase, linkedBase, 'dir')

      const bundle = buildPortableBundle({ repoDir: join(linkedBase, 'repo'), stateDir })

      assert.deepEqual(pathsUnder(bundle, 'workflows/'), ['workflows/safe.md'])
    })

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

    test('normalizes Windows output paths and rejects unsafe keys', () => {
      const outDir = join(root, 'windows-out')
      writePortableBundle(makeBundle({ 'workflows\\note.md': 'safe\\n' }), outDir)
      assert.equal(readFileSync(join(outDir, 'workflows', 'note.md'), 'utf8'), 'safe\\n')

      for (const rel of ['workflows\\.env', '../outside.txt', '/tmp/outside.txt', 'manifest.json']) {
        assert.throws(
          () => writePortableBundle(makeBundle({ [rel]: 'secret' }), join(root, `bad-${rel.replaceAll('/', '_')}`)),
          /unsafe portable bundle path/
        )
      }
    })

    test('refuses output directory symlink escapes', () => {
      const outDir = join(root, 'symlink-out')
      const outside = join(root, 'outside-output')
      mkdirSync(outDir, { recursive: true })
      mkdirSync(outside, { recursive: true })
      symlinkSync(outside, join(outDir, 'pivot'), 'dir')

      assert.throws(
        () => writePortableBundle(makeBundle({ 'pivot\\escaped.txt': 'bad' }), outDir),
        /symlink|outside/
      )
      assert.equal(existsSync(join(outside, 'escaped.txt')), false)
    })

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

    test('excludes workflow YAML containing inline credential assignment in scalar value', () => {
      const repoDir = join(root, 'repo-yaml-assign');
      const outDir = join(root, 'out-yaml-assign');
      const wfDir = join(repoDir, 'workflows');
      mkdirSync(wfDir, { recursive: true });
      writeFileSync(join(wfDir, 'inline-secret.yaml'), 'note: API_TOKEN=supersecretvalue\n');

      const result = runCli(['--repo', repoDir, '--state', join(root, 'empty-state'), '--out', outDir]);

      assert.equal(result.status, 0);
      const summary = JSON.parse(result.stdout);
      assert.equal(summary.excludedSecrets >= 1, true);
      assert.equal(existsSync(join(outDir, 'workflows/inline-secret.yaml')), false);
    });
  });
});