import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { mkdtempSync, mkdirSync } from 'node:fs';
import {
  resolveAllowlistEntry,
  parseTaskAllowlistLines,
} from '../scripts/project-writer-lease.mjs';
import {
  STATIC_PROTECTED_PATHS,
  TASK142_RESERVED_PATHS,
  TASK146_PET_INTEGRATION_PATHS,
} from '../apps/api/src/projectWriterLease.js';

const EMDASH = '\u2014';

// Temporary directories used as repository roots for absolute-path resolution.
// Matches repo test convention: module-scope mkdtempSync under the OS temp dir.
const tmpDir = mkdtempSync(join(tmpdir(), 'project-writer-lease-test-'));
const mpwRoot = resolve(tmpDir, 'repos', 'mpw');
const otherRoot = resolve(tmpDir, 'repos', 'other');
mkdirSync(mpwRoot, { recursive: true });
mkdirSync(otherRoot, { recursive: true });

function repositoriesFor(mpwRoot, otherRoot) {
  return [
    { repositoryId: 1, name: 'mpw', rootPath: mpwRoot },
    { repositoryId: 4, name: 'other', rootPath: otherRoot },
  ];
}

const repositories = repositoriesFor(mpwRoot, otherRoot);

function assertPathInvalid(call, rawPath) {
  assert.throws(call, {
    message: `task_allowlist_path_invalid:${rawPath}`,
  });
}

function assertProtected(call, relPath) {
  assert.throws(call, {
    message: `task_allowlist_protected_path_rejected:${relPath}`,
  });
}

function assertUnknownRepository(call, trimmed) {
  assert.throws(call, {
    message: `task_allowlist_repository_unknown:${trimmed}`,
  });
}

function assertAmbiguous(call, trimmed) {
  assert.throws(call, {
    message: `task_allowlist_repository_ambiguous:${trimmed}`,
  });
}

function assertLineInvalid(call, line) {
  assert.throws(call, {
    message: `task_allowlist_line_invalid:${line}`,
  });
}

describe('scripts/project-writer-lease.mjs', () => {
  describe('resolveAllowlistEntry', () => {
    describe('invalid input', () => {
      test('throws task_allowlist_path_invalid for null', () => {
        assertPathInvalid(() => resolveAllowlistEntry(null, repositories), 'null');
      });

      test('throws task_allowlist_path_invalid for undefined', () => {
        assertPathInvalid(() => resolveAllowlistEntry(undefined, repositories), 'undefined');
      });

      test('throws task_allowlist_path_invalid for empty string', () => {
        assertPathInvalid(() => resolveAllowlistEntry('', repositories), '');
      });

      test('throws task_allowlist_path_invalid for whitespace-only string', () => {
        assertPathInvalid(() => resolveAllowlistEntry('   ', repositories), '   ');
      });

      test('throws task_allowlist_path_invalid for a number', () => {
        assertPathInvalid(() => resolveAllowlistEntry(42, repositories), '42');
      });
    });

    describe('colon-qualified prefix "<repoName>:<relPath>"', () => {
      test('resolves mpw-qualified path', () => {
        const result = resolveAllowlistEntry('mpw:apps/api/src/gitSafe.js', repositories);
        assert.deepStrictEqual(result, { repositoryId: 1, path: 'apps/api/src/gitSafe.js' });
      });

      test('resolves other-qualified path', () => {
        const result = resolveAllowlistEntry('other:scripts/lease-writer.mjs', repositories);
        assert.deepStrictEqual(result, { repositoryId: 4, path: 'scripts/lease-writer.mjs' });
      });

      test('rejects empty relative path after colon', () => {
        assertPathInvalid(() => resolveAllowlistEntry('mpw:', repositories), 'mpw:');
      });

      test('rejects absolute relative path after colon', () => {
        assertPathInvalid(() => resolveAllowlistEntry('mpw:/etc/passwd', repositories), 'mpw:/etc/passwd');
      });

      test('rejects backslash in relative path after colon', () => {
        assertPathInvalid(() => resolveAllowlistEntry('mpw:apps\\api', repositories), 'mpw:apps\\api');
      });

      test('rejects dot segments in relative path after colon', () => {
        assertPathInvalid(() => resolveAllowlistEntry('mpw:apps/./api', repositories), 'mpw:apps/./api');
        assertPathInvalid(() => resolveAllowlistEntry('mpw:apps/../api', repositories), 'mpw:apps/../api');
      });

      test('rejects empty segments in relative path after colon', () => {
        assertPathInvalid(() => resolveAllowlistEntry('mpw:apps//api', repositories), 'mpw:apps//api');
      });
    });

    describe('slash-qualified prefix "<repoName>/<relPath>"', () => {
      test('resolves mpw-slash-qualified path', () => {
        const result = resolveAllowlistEntry('mpw/apps/api/src/gitSafe.js', repositories);
        assert.deepStrictEqual(result, { repositoryId: 1, path: 'apps/api/src/gitSafe.js' });
      });

      test('resolves other-slash-qualified path', () => {
        const result = resolveAllowlistEntry('other/scripts/lease-writer.mjs', repositories);
        assert.deepStrictEqual(result, { repositoryId: 4, path: 'scripts/lease-writer.mjs' });
      });

      test('does not match a bare repository name without a separator', () => {
        assertAmbiguous(() => resolveAllowlistEntry('mpw', repositories), 'mpw');
      });
    });

    describe('unknown repository qualifier (fail-closed)', () => {
      test('rejects unregistered colon qualifier', () => {
        assertUnknownRepository(() => resolveAllowlistEntry('evil:apps/x.js', repositories), 'evil:apps/x.js');
      });

      test('rejects qualified name with dots and dashes', () => {
        assertUnknownRepository(() => resolveAllowlistEntry('weird.repo-name:apps/x.js', repositories), 'weird.repo-name:apps/x.js');
      });
    });

    describe('absolute paths matched against registered repository roots', () => {
      test('resolves absolute path under the mpw repository root', () => {
        const result = resolveAllowlistEntry(`${mpwRoot}/apps/api/src/gitSafe.js`, repositories);
        assert.deepStrictEqual(result, { repositoryId: 1, path: 'apps/api/src/gitSafe.js' });
      });

      test('resolves absolute path under the other repository root', () => {
        const result = resolveAllowlistEntry(`${otherRoot}/scripts/lease-writer.mjs`, repositories);
        assert.deepStrictEqual(result, { repositoryId: 4, path: 'scripts/lease-writer.mjs' });
      });

      test('rejects absolute path under no registered root', () => {
        assertUnknownRepository(() => resolveAllowlistEntry('/completely/unregistered/root/apps/x.js', repositories), '/completely/unregistered/root/apps/x.js');
      });

      test('rejects absolute path with traversal under a registered root', () => {
        assertPathInvalid(() => resolveAllowlistEntry(`${mpwRoot}/apps/api/../outside.js`, repositories), `${mpwRoot}/apps/api/../outside.js`);
      });

      test('rejects protected static path via absolute root', () => {
        const protectedPath = STATIC_PROTECTED_PATHS[0];
        assertProtected(() => resolveAllowlistEntry(`${mpwRoot}/${protectedPath}`, repositories), protectedPath);
      });
    });

    describe('unqualified relative paths (MPW roots only, repositoryId 1)', () => {
      const MPW_PREFIXES = ['apps/', 'scripts/', 'docs/', 'schemas/', 'prompts/'];

      for (const prefix of MPW_PREFIXES) {
        test(`resolves unqualified "${prefix}..." path`, () => {
          const rel = `${prefix}swarm.md`;
          const result = resolveAllowlistEntry(rel, repositories);
          assert.deepStrictEqual(result, { repositoryId: 1, path: rel });
        });
      }

      test('rejects unqualified path with no matching MPW prefix or repo prefix', () => {
        assertAmbiguous(() => resolveAllowlistEntry('src/x.js', repositories), 'src/x.js');
        assertAmbiguous(() => resolveAllowlistEntry('lib/lease-writer.mjs', repositories), 'lib/lease-writer.mjs');
      });

      test('rejects unqualified path when repositoryId 1 is not registered', () => {
        const otherOnly = [{ repositoryId: 4, name: 'other', rootPath: otherRoot }];
        assertAmbiguous(() => resolveAllowlistEntry('apps/api/src/gitSafe.js', otherOnly), 'apps/api/src/gitSafe.js');
      });

      test('rejects protected static path under an MPW prefix', () => {
        const protectedPath = STATIC_PROTECTED_PATHS[1]; // 'docs/swarm-execution-mandate.md'
        assertProtected(() => resolveAllowlistEntry(protectedPath, repositories), protectedPath);
      });
    });

    describe('protected path gating', () => {
      const reserved = TASK142_RESERVED_PATHS[0]; // 'scripts/swarm-entry.sh'
      const pet = TASK146_PET_INTEGRATION_PATHS[0]; // 'scripts/swarm-entry.sh'
      const nonPetReserved = TASK142_RESERVED_PATHS.find((p) => !TASK146_PET_INTEGRATION_PATHS.includes(p)); // e.g. 'scripts/swarm-context.mjs'

      test('rejects TASK142 reserved path by default (taskId null)', () => {
        assertProtected(() => resolveAllowlistEntry(`mpw:${reserved}`, repositories), reserved);
      });

      test('allows TASK142 reserved path for taskId 142', () => {
        const result = resolveAllowlistEntry(`mpw:${reserved}`, repositories, { taskId: 142 });
        assert.deepStrictEqual(result, { repositoryId: 1, path: reserved });
      });

      test('allows TASK142 reserved path for taskId 146 via pet exception', () => {
        const result = resolveAllowlistEntry(`mpw:${pet}`, repositories, { taskId: 146 });
        assert.deepStrictEqual(result, { repositoryId: 1, path: pet });
      });

      test('allows second pet integration path for taskId 146', () => {
        const result = resolveAllowlistEntry('mpw:scripts/swarm-session.mjs', repositories, { taskId: 146 });
        assert.deepStrictEqual(result, { repositoryId: 1, path: 'scripts/swarm-session.mjs' });
      });

      test('rejects non-pet TASK142 reserved path for taskId 146', () => {
        assertProtected(() => resolveAllowlistEntry(`mpw:${nonPetReserved}`, repositories, { taskId: 146 }), nonPetReserved);
      });

      test('rejects TASK142 reserved path for an unrelated taskId', () => {
        assertProtected(() => resolveAllowlistEntry(`mpw:${reserved}`, repositories, { taskId: 999 }), reserved);
      });

      test('rejects static protected path regardless of taskId', () => {
        const protectedPath = STATIC_PROTECTED_PATHS[0];
        assertProtected(() => resolveAllowlistEntry(`mpw:${protectedPath}`, repositories, { taskId: 142 }), protectedPath);
        assertProtected(() => resolveAllowlistEntry(`mpw:${protectedPath}`, repositories, { taskId: 146 }), protectedPath);
      });
    });
  });

  describe('parseTaskAllowlistLines', () => {
    describe('plain newline-separated lines', () => {
      test('parses CREATE, MODIFY and DELETE lines into entries', () => {
        const input = [
          'CREATE apps/api/src/gitSafe.js',
          'MODIFY other/scripts/lease-writer.mjs',
          'DELETE docs/old.md',
        ].join('\n');
        const result = parseTaskAllowlistLines(input, repositories);
        assert.deepStrictEqual(result, [
          { repositoryId: 1, path: 'apps/api/src/gitSafe.js', operations: ['CREATE'] },
          { repositoryId: 4, path: 'scripts/lease-writer.mjs', operations: ['MODIFY'] },
          { repositoryId: 1, path: 'docs/old.md', operations: ['DELETE'] },
        ]);
      });

      test('strips blank lines and surrounding whitespace', () => {
        const input = '\n  CREATE apps/a.js  \n\n\nMODIFY other/scripts/b.mjs \n';
        const result = parseTaskAllowlistLines(input, repositories);
        assert.deepStrictEqual(result, [
          { repositoryId: 1, path: 'apps/a.js', operations: ['CREATE'] },
          { repositoryId: 4, path: 'scripts/b.mjs', operations: ['MODIFY'] },
        ]);
      });

      test('parses an em-dash annotated line', () => {
        const input = `CREATE apps/x.js ${EMDASH} operator note here`;
        const result = parseTaskAllowlistLines(input, repositories);
        assert.deepStrictEqual(result, [
          { repositoryId: 1, path: 'apps/x.js', operations: ['CREATE'] },
        ]);
      });

      test('treats an em-dash without preceding whitespace as part of the path', () => {
        const input = `CREATE apps/x.js${EMDASH}note`;
        const result = parseTaskAllowlistLines(input, repositories);
        assert.deepStrictEqual(result, [
          { repositoryId: 1, path: `apps/x.js${EMDASH}note`, operations: ['CREATE'] },
        ]);
      });

      test('produces a separate entry per line even when paths repeat', () => {
        const input = 'CREATE apps/x.js\nMODIFY apps/x.js';
        const result = parseTaskAllowlistLines(input, repositories);
        assert.deepStrictEqual(result, [
          { repositoryId: 1, path: 'apps/x.js', operations: ['CREATE'] },
          { repositoryId: 1, path: 'apps/x.js', operations: ['MODIFY'] },
        ]);
      });
    });

    describe('JSON object normalization (AUTH-C-308)', () => {
      test('normalizes a full planning-gate scope object', () => {
        const input = JSON.stringify({
          CREATE: ['apps/a.js', 'other/scripts/b.mjs'],
          MODIFY: ['docs/c.md'],
          DELETE: [],
        });
        const result = parseTaskAllowlistLines(input, repositories);
        assert.deepStrictEqual(result, [
          { repositoryId: 1, path: 'apps/a.js', operations: ['CREATE'] },
          { repositoryId: 4, path: 'scripts/b.mjs', operations: ['CREATE'] },
          { repositoryId: 1, path: 'docs/c.md', operations: ['MODIFY'] },
        ]);
      });

      test('normalizes an object with only some operations present', () => {
        const input = JSON.stringify({ CREATE: ['apps/a.js'] });
        const result = parseTaskAllowlistLines(input, repositories);
        assert.deepStrictEqual(result, [
          { repositoryId: 1, path: 'apps/a.js', operations: ['CREATE'] },
        ]);
      });

      test('ignores unknown top-level keys in the object', () => {
        const input = JSON.stringify({ CREATE: ['apps/a.js'], EXTRA: ['ignored.js'] });
        const result = parseTaskAllowlistLines(input, repositories);
        assert.deepStrictEqual(result, [
          { repositoryId: 1, path: 'apps/a.js', operations: ['CREATE'] },
        ]);
      });

      test('skips non-array operation values', () => {
        const input = JSON.stringify({ CREATE: 'apps/a.js', MODIFY: ['other/scripts/b.mjs'] });
        const result = parseTaskAllowlistLines(input, repositories);
        assert.deepStrictEqual(result, [
          { repositoryId: 4, path: 'scripts/b.mjs', operations: ['MODIFY'] },
        ]);
      });

      test('throws task_allowlist_empty for an empty object', () => {
        assert.throws(() => parseTaskAllowlistLines('{}', repositories), {
          message: 'task_allowlist_empty',
        });
      });

      test('throws task_allowlist_line_invalid:{json} for malformed JSON', () => {
        assert.throws(() => parseTaskAllowlistLines('{not valid json', repositories), {
          message: 'task_allowlist_line_invalid:{json}',
        });
      });

      test('throws task_allowlist_line_invalid for a non-object JSON start', () => {
        assertLineInvalid(() => parseTaskAllowlistLines('[1,2,3]', repositories), '[1,2,3]');
      });
    });

    describe('empty input', () => {
      test('throws task_allowlist_empty for empty string', () => {
        assert.throws(() => parseTaskAllowlistLines('', repositories), {
          message: 'task_allowlist_empty',
        });
      });

      test('throws task_allowlist_empty for whitespace-only input', () => {
        assert.throws(() => parseTaskAllowlistLines('   \n  \n', repositories), {
          message: 'task_allowlist_empty',
        });
      });

      test('throws task_allowlist_empty for null and undefined', () => {
        assert.throws(() => parseTaskAllowlistLines(null, repositories), {
          message: 'task_allowlist_empty',
        });
        assert.throws(() => parseTaskAllowlistLines(undefined, repositories), {
          message: 'task_allowlist_empty',
        });
      });

      test('throws task_allowlist_line_invalid for a non-string scalar', () => {
        assertLineInvalid(() => parseTaskAllowlistLines(42, repositories), '42');
      });
    });

    describe('invalid line formats', () => {
      test('rejects a line with no operation', () => {
        assertLineInvalid(() => parseTaskAllowlistLines('apps/a.js', repositories), 'apps/a.js');
      });

      test('rejects a line with no path', () => {
        assertLineInvalid(() => parseTaskAllowlistLines('CREATE', repositories), 'CREATE');
      });

      test('rejects a line with only whitespace after the operation', () => {
        assertLineInvalid(() => parseTaskAllowlistLines('CREATE ', repositories), 'CREATE');
      });

      test('rejects a lowercase operation', () => {
        assertLineInvalid(() => parseTaskAllowlistLines('create apps/a.js', repositories), 'create apps/a.js');
      });

      test('rejects an unknown operation', () => {
        assertLineInvalid(() => parseTaskAllowlistLines('INVALID apps/a.js', repositories), 'INVALID apps/a.js');
      });

      test('rejects an ambiguous unqualified path', () => {
        assertAmbiguous(() => parseTaskAllowlistLines('CREATE src/x.js', repositories), 'src/x.js');
      });

      test('propagates path traversal errors from resolved entries', () => {
        assertPathInvalid(() => parseTaskAllowlistLines('CREATE apps/../x.js', repositories), 'apps/../x.js');
      });
    });

    describe('taskId gating through resolved entries', () => {
      const reserved = TASK142_RESERVED_PATHS[0];

      test('rejects a TASK142 reserved path by default', () => {
        assertProtected(() => parseTaskAllowlistLines(`CREATE ${reserved}`, repositories), reserved);
      });

      test('allows a TASK142 reserved path for taskId 142', () => {
        const result = parseTaskAllowlistLines(`CREATE ${reserved}`, repositories, { taskId: 142 });
        assert.deepStrictEqual(result, [
          { repositoryId: 1, path: reserved, operations: ['CREATE'] },
        ]);
      });

      test('allows a pet integration path for taskId 146', () => {
        const pet = TASK146_PET_INTEGRATION_PATHS[0];
        const result = parseTaskAllowlistLines(`CREATE ${pet}`, repositories, { taskId: 146 });
        assert.deepStrictEqual(result, [
          { repositoryId: 1, path: pet, operations: ['CREATE'] },
        ]);
      });

      test('rejects a static protected path via absolute root regardless of taskId', () => {
        const protectedPath = STATIC_PROTECTED_PATHS[0];
        assertProtected(() => parseTaskAllowlistLines(`CREATE ${mpwRoot}/${protectedPath}`, repositories), protectedPath);
        assertProtected(() => parseTaskAllowlistLines(`CREATE ${mpwRoot}/${protectedPath}`, repositories, { taskId: 142 }), protectedPath);
      });

      test('resolves an absolute path under a registered root in a line', () => {
        const result = parseTaskAllowlistLines(`CREATE ${mpwRoot}/apps/api/src/gitSafe.js`, repositories);
        assert.deepStrictEqual(result, [
          { repositoryId: 1, path: 'apps/api/src/gitSafe.js', operations: ['CREATE'] },
        ]);
      });
    });
  });
});
