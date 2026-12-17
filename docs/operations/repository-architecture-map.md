# Repository Architecture and Ownership Map

Status: read-only assessment, 2026-12-17. No repository was merged, archived, or deleted.

Scope: the 17 repositories under the `stridectl` GitHub organization plus the
local-only repositories in `~/Code` that have no remote.

## 1. Evidence and method

- GitHub metadata via `gh repo list stridectl`: URL, visibility, default branch,
  language, fork and archive state, and last push date.
- Local Git inspection for every checkout under `~/Code`, including linked
  worktrees (`.git` file) and primary repositories (`.git` directory).
- Service topology and integration contracts from the
  `multi-project-workspace` README and the workspace `AGENTS.md`.
- Cross-repository name references in tracked files, used only as hints because
  common words such as `agents` and `entry` produce false positives.
- No repository contents were read outside the local checkouts. Repositories
  without a local checkout are classified from metadata only.

## 2. Remote inventory

All URLs are `https://github.com/stridectl/<name>`. Default branches are shown
as returned by GitHub.

| Repository | Visibility | Default | Language | Kind | State | Last push | Local checkout |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| agents | private | main | Python | own | active | 2026-12-16 | /home/sunilkr/Code/agents |
| co-cli | private | main | Python | own | active | 2026-12-16 | /home/sunilkr/Code/co-cli |
| colab-mcp-adapter | public | main | Python | own | active | 2026-12-01 | - |
| curl-ai-bridge | private | main | JavaScript | own | active | 2026-12-16 | /home/sunilkr/Code/curl-ai-bridge |
| curl-ai-bridge-ci | public | main | - | own | active | 2026-11-07 | - |
| delta-code | private | master | PowerShell | own | active | 2026-10-26 | - |
| gemini4-caching-starter | private | main | Shell | own | active | 2026-12-08 | - |
| home-devops | private | master | PowerShell | own | active | 2026-12-03 | - |
| multi-project-workspace | public | master | JavaScript | own | active | 2026-12-16 | /home/sunilkr/Code/multi-project-workspace |
| my-project | private | main | Shell | own | active | 2026-10-22 | - |
| opencode | public | dev | TypeScript | fork | active | 2026-08-11 | - |
| opencode-config | private | main | - | own | archived | 2026-07-13 | - |
| opencode-os | public | master | Python | own | active | 2026-12-01 | - |
| public-code | private | master | PowerShell | own | active | 2026-12-01 | - |
| stridectl | public | main | TypeScript | own | active | 2026-12-16 | /home/sunilkr/Code/stridectl |
| stridectl-cocli-entry | private | main | HTML | own | active | 2026-12-17 | /home/sunilkr/Code/entry |
| wfh-os | public | master | PowerShell | own | active | 2026-10-31 | - |

Metadata observations:

- 16 of 17 repositories have an empty GitHub description. Only
  `multi-project-workspace` has one.
- Default branches are inconsistent: `main`, `master`, and `dev` are all in use.
- `opencode` is the only fork, and its last push is 2026-08-11.
- `opencode-config` is already archived on GitHub.
- `public-code` is private while `wfh-os` and `opencode-os` are public.
  Confirm that visibility split is intentional.

## 3. Local-only repositories

| Path | Purpose | Remote | `.gitignore` |
| :--- | :--- | :--- | :--- |
| /home/sunilkr/Code/.swarm-policy | Guarded CLI launchers, worktree validation, and workspace policy | none | yes (added 2026-12-17) |
| /home/sunilkr/Code/p2p-folder-chat | Encrypted, file-backed P2P group conversation prototype | none | yes |

Both have no remote and no off-machine backup by Git. They should be backed up
somewhere governed.

## 4. Responsibility layers and disposition

Disposition vocabulary: `CORE`, `SUPPORTING`, `INDEPENDENT`, `FORK`,
`CANDIDATE-MERGE`, `ARCHIVE-CANDIDATE`.

| Layer | Repositories | Disposition | Rationale |
| :--- | :--- | :--- | :--- |
| Orchestration control plane | multi-project-workspace | CORE | Owns SQLite task/file/worktree state, the API, scheduler, and swarm front door |
| Agent execution | agents | CORE | Owns roles, jobs, pools, worktrees, guard, and scheduler |
| Steering console | co-cli | CORE | Backend at :4097, desktop UI at :5174 |
| Runtime CLI layer | stridectl | CORE | Compiles CLI profiles, stores BYOK keys, launches OpenCode/Codex/Goose |
| Unified entry point | stridectl-cocli-entry | SUPPORTING | `swarm` entrypoint and design assets, no README |
| Worktree policy | .swarm-policy (local-only) | SUPPORTING | Launch and isolation policy for worker sessions |
| AI bridge product | curl-ai-bridge | SUPPORTING | Independent Parent/provider routing product, keep its boundary |
| Bridge validation | curl-ai-bridge-ci | CANDIDATE-MERGE | Evaluate folding into the product repository after workflow review |
| AI tooling | opencode | FORK | Upstream fork, default branch `dev`, stale since August |
| AI tooling config | opencode-config | ARCHIVE-CANDIDATE | Already archived on GitHub |
| AI tooling OS layer | opencode-os | INDEPENDENT | Standalone integration scripts |
| Compute adapters | gemini4-caching-starter, colab-mcp-adapter, my-project | INDEPENDENT | Reusable execution and adapter utilities |
| Infrastructure | home-devops, wfh-os, delta-code, public-code | INDEPENDENT | Shared utilities must be identified before consolidation |
| Standalone prototype | p2p-folder-chat (local-only) | INDEPENDENT | No remote, unrelated to the swarm stack |

## 5. Integration contracts

### Service topology (documented in multi-project-workspace)

| Service | Port | Owner |
| :--- | :--- | :--- |
| Web board | 5173 | multi-project-workspace |
| Node API and control plane | 3001 | multi-project-workspace |
| Python satellite | 3002 | multi-project-workspace |
| Swarm API front door | 4100 | multi-project-workspace (`packages/swarm-sdk`) |
| Co-CLI backend | 4097 | co-cli |
| Co-CLI desktop dev | 5174 | co-cli |
| Curl AI Bridge | 8090 | curl-ai-bridge |
| llama-server | 8080 | local model server |

### Shared state and naming

- State root: `~/.local/state/curl-ai-bridge`, canonical layout generation 2.
- Env contract: `multi-project-workspace/scripts/env-name-aliases.v4.json`.
- Queue, cases, sessions, registries, handoffs, and quarantine live under the
  state root. Worktrees live under each repository's `.worktrees/`.
- Provider credentials now live in `~/.config/swarm/secrets/`. Workspace
  repositories hold no provider values.
- Stridectl key store: `~/.stridectl/keys.json` (0600) and compiled profiles
  under `~/.stridectl/profiles/`.
- Worker launch policy: `.swarm-policy/bin/codex-worktree` and
  `.swarm-policy/bin/opencode-worktree`.

## 6. Control and data flow

```text
operator
  |
  +--> entry (swarm CLI) ---> co-cli backend :4097 ---> swarm API :4100 --> Node API :3001
  |                                                                     --> Python :3002
  |                                                                     --> SQLite workspace.sqlite
  |
  +--> agents scheduler --> per-repo linked worktrees --> .swarm-policy launchers --> Codex / OpenCode
  |
  +--> stridectl --> profiles + key store --> OpenCode / Codex / Goose
  |
  +--> curl-ai-bridge :8090 --> provider endpoints

state root ~/.local/state/curl-ai-bridge <--> multi-project-workspace, agents, co-cli, entry
secrets ~/.config/swarm/secrets <--> provider consumers
```

The orchestration layer coordinates work. `curl-ai-bridge` routes model
requests and stays a separately maintained product. `stridectl` configures and
launches CLI runtimes. `entry` provides the operator-facing entrypoint.

## 7. Ownership

- GitHub organization: `stridectl`.
- Active account: `suniltnngl-gm`.
- Ownership is currently single-owner across the inventory. No team-level
  ownership metadata was observed in the repository listings.
- Local-only repositories are owned by the local workspace and have no remote
  owner record.

## 8. Gaps and risks

1. Eleven of the 17 remote repositories have no local checkout, so their
   dependency graphs, interfaces, and contents are unverified.
2. Sixteen repositories have no description, which weakens discovery and
   ownership transfer.
3. Default-branch drift (`main`, `master`, `dev`) complicates tooling and CI.
4. `opencode` is a stale fork on `dev`. Decide whether to track upstream or
   archive it.
5. `opencode-config` is archived. Confirm nothing still consumes it.
6. `curl-ai-bridge-ci` is public while the product repository is private.
   Review that split before any merge.
7. `.swarm-policy` and `p2p-folder-chat` are local-only and need a backup plan.
8. Visibility of the PowerShell repositories is inconsistent and should be
   confirmed against their contents before anything is published.

## 9. Next steps

1. Confirm the intended visibility for every repository.
2. Fill in descriptions and topics from this map.
3. Review `curl-ai-bridge-ci` workflows before proposing a merge.
4. Decide the disposition of `opencode` and `opencode-config`.
5. Establish a backup for the local-only repositories.
6. Only then draft consolidation or archival proposals with per-repository
   evidence.
