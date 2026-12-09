// Read-only sources. Discussion #49 comments require an allowlisted PRIVATE repo + allowlisted author.
import { execFileSync } from 'node:child_process';

const FENCE = /```swarm-directive\s*\n([\s\S]*?)```/g;

export function extractFences(body) {
  return [...String(body ?? '').matchAll(FENCE)].map((m) => m[1].trim());
}

const QUERY = `query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){isPrivate discussion(number:$n){comments(first:100){nodes{author{login} body}}}}}`;

export function ghGraphql(owner, repo, number, { exec = execFileSync } = {}) {
  const out = exec('gh', ['api', 'graphql', '-f', `query=${QUERY}`, '-F', `o=${owner}`,
    '-F', `r=${repo}`, '-F', `n=${number}`], { encoding: 'utf8' });
  return JSON.parse(out);
}

export function fetchDiscussion49(config, { gql = ghGraphql } = {}) {
  const d = config?.discussion;
  const allowRepos = config?.allowedRepos ?? [];
  const allowAuthors = config?.allowedAuthors ?? [];
  if (!d?.owner || !d?.repo || !allowRepos.includes(`${d.owner}/${d.repo}`) || !allowAuthors.length) {
    return { source: 'github', items: [], error: 'repo_not_allowlisted' };
  }
  let res;
  try { res = gql(d.owner, d.repo, d.number ?? 49); } catch { return { source: 'github', items: [], error: 'fetch_failed' }; }
  const repo = res?.data?.repository;
  if (repo?.isPrivate !== true) return { source: 'github', items: [], error: 'repo_not_private' };
  const nodes = repo.discussion?.comments?.nodes ?? [];
  const items = [];
  for (const n of nodes) {
    if (!allowAuthors.includes(n?.author?.login)) continue;
    for (const raw of extractFences(n.body)) items.push({ source: 'github', raw });
  }
  return { source: 'github', items, error: null };
}

/**
 * Read-only Dropbox control.json source reader.
 * Fails closed (returns empty/error) if missing or invalid JSON.
 */
export function readDropboxControlSource(controlPath, { readFileSync: readFn } = {}) {
  if (!controlPath || typeof controlPath !== 'string') return { ok: false, error: 'invalid_control_path', directives: [] }
  try {
    const raw = readFn(controlPath, 'utf8')
    const parsed = JSON.parse(raw)
    const directives = Array.isArray(parsed?.directives) ? parsed.directives : (parsed?.directive ? [parsed.directive] : [])
    return { ok: true, directives }
  } catch (err) {
    return { ok: false, error: err?.code === 'ENOENT' ? 'control_file_missing' : 'control_file_invalid', directives: [] }
  }
}
