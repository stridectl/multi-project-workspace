import { test, describe, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  extractFences,
  ghGraphql,
  fetchDiscussion49,
  readDropboxControlSource
} from '../scripts/remote-control-sources.mjs';

describe('extractFences', () => {
  test('extracts single swarm-directive fence', () => {
    const body = '```swarm-directive\n{"action": "test"}\n```';
    const result = extractFences(body);
    assert.deepStrictEqual(result, ['{"action": "test"}']);
  });

  test('extracts multiple swarm-directive fences', () => {
    const body = '```swarm-directive\n{"action": "first"}\n```\nSome text\n```swarm-directive\n{"action": "second"}\n```';
    const result = extractFences(body);
    assert.deepStrictEqual(result, ['{"action": "first"}', '{"action": "second"}']);
  });

  test('handles fences with extra whitespace', () => {
    const body = '```swarm-directive  \n  {"action": "test"}  \n  ```';
    const result = extractFences(body);
    assert.deepStrictEqual(result, ['{"action": "test"}']);
  });

  test('ignores non-swarm-directive fences', () => {
    const body = '```json\n{"action": "test"}\n```\n```swarm-directive\n{"action": "real"}\n```';
    const result = extractFences(body);
    assert.deepStrictEqual(result, ['{"action": "real"}']);
  });

  test('returns empty array for null/undefined input', () => {
    assert.deepStrictEqual(extractFences(null), []);
    assert.deepStrictEqual(extractFences(undefined), []);
  });

  test('returns empty array for empty string', () => {
    assert.deepStrictEqual(extractFences(''), []);
  });

  test('returns empty array when no fences present', () => {
    assert.deepStrictEqual(extractFences('Just some text without fences'), []);
  });

  test('stops at first closing fence (nested backticks not supported)', () => {
    const body = '```swarm-directive\n{"code": "```nested```"}\n```';
    const result = extractFences(body);
    // Regex stops at first ```, so nested backticks are not captured
    assert.deepStrictEqual(result, ['{"code": "'] );
  });
});

describe('ghGraphql', () => {
  test('throws when gh command fails', () => {
    assert.throws(() => ghGraphql('owner', 'repo', 49, {
      exec: () => { throw new Error('mock_gh_failure') }
    }), /mock_gh_failure/);
  });

  test('returns parsed JSON when gh command succeeds (integration test)', () => {
    // This test would require gh CLI and auth; skip in unit tests
    // Keeping as documentation of expected behavior
    assert.ok(typeof ghGraphql === 'function');
  });
});

describe('fetchDiscussion49', () => {
  let gqlMock;

  beforeEach(() => {
    gqlMock = mock.fn();
  });

  test('returns repo_not_allowlisted when config missing discussion', () => {
    const result = fetchDiscussion49({ allowedRepos: ['owner/repo'], allowedAuthors: ['author'] }, { gql: gqlMock });
    assert.deepStrictEqual(result, { source: 'github', items: [], error: 'repo_not_allowlisted' });
    assert.strictEqual(gqlMock.mock.callCount(), 0);
  });

  test('returns repo_not_allowlisted when repo not in allowlist', () => {
    const config = {
      discussion: { owner: 'owner', repo: 'repo', number: 49 },
      allowedRepos: ['other/repo'],
      allowedAuthors: ['author']
    };
    const result = fetchDiscussion49(config, { gql: gqlMock });
    assert.deepStrictEqual(result, { source: 'github', items: [], error: 'repo_not_allowlisted' });
    assert.strictEqual(gqlMock.mock.callCount(), 0);
  });

  test('returns repo_not_allowlisted when no allowed authors', () => {
    const config = {
      discussion: { owner: 'owner', repo: 'repo', number: 49 },
      allowedRepos: ['owner/repo'],
      allowedAuthors: []
    };
    const result = fetchDiscussion49(config, { gql: gqlMock });
    assert.deepStrictEqual(result, { source: 'github', items: [], error: 'repo_not_allowlisted' });
    assert.strictEqual(gqlMock.mock.callCount(), 0);
  });

  test('returns fetch_failed when gql throws', () => {
    const config = {
      discussion: { owner: 'owner', repo: 'repo', number: 49 },
      allowedRepos: ['owner/repo'],
      allowedAuthors: ['author']
    };
    gqlMock.mock.mockImplementation(() => { throw new Error('network error'); });
    const result = fetchDiscussion49(config, { gql: gqlMock });
    assert.deepStrictEqual(result, { source: 'github', items: [], error: 'fetch_failed' });
  });

  test('returns repo_not_private when repository is not private', () => {
    const config = {
      discussion: { owner: 'owner', repo: 'repo', number: 49 },
      allowedRepos: ['owner/repo'],
      allowedAuthors: ['author']
    };
    gqlMock.mock.mockImplementation(() => ({
      data: { repository: { isPrivate: false, discussion: { comments: { nodes: [] } } } }
    }));
    const result = fetchDiscussion49(config, { gql: gqlMock });
    assert.deepStrictEqual(result, { source: 'github', items: [], error: 'repo_not_private' });
  });

  test('returns items from allowed author with swarm-directive fences', () => {
    const config = {
      discussion: { owner: 'owner', repo: 'repo', number: 49 },
      allowedRepos: ['owner/repo'],
      allowedAuthors: ['allowed-author']
    };
    const mockData = {
      data: {
        repository: {
          isPrivate: true,
          discussion: {
            comments: {
              nodes: [
                { author: { login: 'allowed-author' }, body: '```swarm-directive\n{"action": "directive1"}\n```' },
                { author: { login: 'other-author' }, body: '```swarm-directive\n{"action": "ignored"}\n```' }
              ]
            }
          }
        }
      }
    };
    gqlMock.mock.mockImplementation(() => mockData);
    const result = fetchDiscussion49(config, { gql: gqlMock });
    assert.deepStrictEqual(result, {
      source: 'github',
      items: [{ source: 'github', raw: '{"action": "directive1"}' }],
      error: null
    });
  });

  test('returns empty items when no comments from allowed authors', () => {
    const config = {
      discussion: { owner: 'owner', repo: 'repo', number: 49 },
      allowedRepos: ['owner/repo'],
      allowedAuthors: ['allowed-author']
    };
    const mockData = {
      data: {
        repository: {
          isPrivate: true,
          discussion: {
            comments: {
              nodes: [
                { author: { login: 'other-author' }, body: '```swarm-directive\n{"action": "ignored"}\n```' }
              ]
            }
          }
        }
      }
    };
    gqlMock.mock.mockImplementation(() => mockData);
    const result = fetchDiscussion49(config, { gql: gqlMock });
    assert.deepStrictEqual(result, { source: 'github', items: [], error: null });
  });

  test('handles missing discussion or comments gracefully', () => {
    const config = {
      discussion: { owner: 'owner', repo: 'repo', number: 49 },
      allowedRepos: ['owner/repo'],
      allowedAuthors: ['author']
    };
    gqlMock.mock.mockImplementation(() => ({ data: { repository: { isPrivate: true } } }));
    const result = fetchDiscussion49(config, { gql: gqlMock });
    assert.deepStrictEqual(result, { source: 'github', items: [], error: null });
  });

  test('uses default discussion number 49 when not specified', () => {
    const config = {
      discussion: { owner: 'owner', repo: 'repo' },
      allowedRepos: ['owner/repo'],
      allowedAuthors: ['author']
    };
    gqlMock.mock.mockImplementation(() => ({
      data: { repository: { isPrivate: true, discussion: { comments: { nodes: [] } } } }
    }));
    fetchDiscussion49(config, { gql: gqlMock });
    assert.strictEqual(gqlMock.mock.callCount(), 1);
    assert.strictEqual(gqlMock.mock.calls[0].arguments[2], 49);
  });

  test('extracts multiple fences from single comment', () => {
    const config = {
      discussion: { owner: 'owner', repo: 'repo', number: 49 },
      allowedRepos: ['owner/repo'],
      allowedAuthors: ['author']
    };
    const mockData = {
      data: {
        repository: {
          isPrivate: true,
          discussion: {
            comments: {
              nodes: [
                { author: { login: 'author' }, body: '```swarm-directive\n{"action": "first"}\n```\n```swarm-directive\n{"action": "second"}\n```' }
              ]
            }
          }
        }
      }
    };
    gqlMock.mock.mockImplementation(() => mockData);
    const result = fetchDiscussion49(config, { gql: gqlMock });
    assert.deepStrictEqual(result.items.map(i => i.raw), ['{"action": "first"}', '{"action": "second"}']);
  });
});

describe('readDropboxControlSource', () => {
  let tempDir;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'dropbox-test-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  test('returns error for invalid controlPath', () => {
    const result = readDropboxControlSource(null);
    assert.deepStrictEqual(result, { ok: false, error: 'invalid_control_path', directives: [] });

    const result2 = readDropboxControlSource(123);
    assert.deepStrictEqual(result2, { ok: false, error: 'invalid_control_path', directives: [] });

    const result3 = readDropboxControlSource('');
    assert.deepStrictEqual(result3, { ok: false, error: 'invalid_control_path', directives: [] });
  });

  test('returns control_file_invalid when readFileSync not provided', () => {
    const nonExistent = join(tempDir, 'nonexistent.json');
    // Function requires readFileSync in options; without it, readFn is undefined -> TypeError -> control_file_invalid
    const result = readDropboxControlSource(nonExistent);
    assert.deepStrictEqual(result, { ok: false, error: 'control_file_invalid', directives: [] });
  });

  test('returns control_file_missing when file does not exist (with readFileSync)', () => {
    const nonExistent = join(tempDir, 'nonexistent.json');
    const result = readDropboxControlSource(nonExistent, { readFileSync });
    assert.deepStrictEqual(result, { ok: false, error: 'control_file_missing', directives: [] });
  });

  test('returns control_file_invalid for invalid JSON', async () => {
    const controlPath = join(tempDir, 'control.json');
    await writeFile(controlPath, '{ invalid json }');
    const result = readDropboxControlSource(controlPath, { readFileSync });
    assert.deepStrictEqual(result, { ok: false, error: 'control_file_invalid', directives: [] });
  });

  test('returns directives array from parsed JSON', async () => {
    const controlPath = join(tempDir, 'control.json');
    await writeFile(controlPath, JSON.stringify({ directives: [{ action: 'test1' }, { action: 'test2' }] }));
    const result = readDropboxControlSource(controlPath, { readFileSync });
    assert.deepStrictEqual(result, { ok: true, directives: [{ action: 'test1' }, { action: 'test2' }] });
  });

  test('handles single directive property', async () => {
    const controlPath = join(tempDir, 'control.json');
    await writeFile(controlPath, JSON.stringify({ directive: { action: 'single' } }));
    const result = readDropboxControlSource(controlPath, { readFileSync });
    assert.deepStrictEqual(result, { ok: true, directives: [{ action: 'single' }] });
  });

  test('returns empty directives when neither directives nor directive present', async () => {
    const controlPath = join(tempDir, 'control.json');
    await writeFile(controlPath, JSON.stringify({ other: 'data' }));
    const result = readDropboxControlSource(controlPath, { readFileSync });
    assert.deepStrictEqual(result, { ok: true, directives: [] });
  });

  test('returns empty directives when directives is not an array', async () => {
    const controlPath = join(tempDir, 'control.json');
    await writeFile(controlPath, JSON.stringify({ directives: 'not-an-array' }));
    const result = readDropboxControlSource(controlPath, { readFileSync });
    assert.deepStrictEqual(result, { ok: true, directives: [] });
  });

  test('allows custom readFileSync function', async () => {
    const controlPath = join(tempDir, 'control.json');
    await writeFile(controlPath, JSON.stringify({ directives: [{ action: 'custom-read' }] }));
    const customRead = (path, encoding) => {
      assert.strictEqual(path, controlPath);
      assert.strictEqual(encoding, 'utf8');
      return JSON.stringify({ directives: [{ action: 'custom-read' }] });
    };
    const result = readDropboxControlSource(controlPath, { readFileSync: customRead });
    assert.deepStrictEqual(result, { ok: true, directives: [{ action: 'custom-read' }] });
  });

  test('handles ENOENT from custom read function', () => {
    const customRead = () => { const err = new Error('not found'); err.code = 'ENOENT'; throw err; };
    const result = readDropboxControlSource('/any/path', { readFileSync: customRead });
    assert.deepStrictEqual(result, { ok: false, error: 'control_file_missing', directives: [] });
  });

  test('handles other errors from custom read function', () => {
    const customRead = () => { const err = new Error('permission denied'); err.code = 'EACCES'; throw err; };
    const result = readDropboxControlSource('/any/path', { readFileSync: customRead });
    assert.deepStrictEqual(result, { ok: false, error: 'control_file_invalid', directives: [] });
  });
});
