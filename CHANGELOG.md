# Changelog

## 0.5.0

Hardening release after a full audit (functionality, security, scalability, practices).

**Reliability**
- Git never hangs the MCP server: every git call has a timeout (local 30 s, network 90 s, commit 5 min for hooks; override with `DEVFLOW_GIT_TIMEOUT_MS`) and interactive credential prompts are disabled (`GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never`), so a missing credential fails fast with a clear message instead of waiting forever.
- Jira API calls time out at 30 s (uploads 180 s) and the error says the real value.
- Column evidence: the moment an issue entered its column is now found even on issues with more than 100 history entries (Cloud changelog paging).

**Safety**
- `df_project_setup` no longer silently overwrites an existing project. `overwrite: true` reconfigures it while keeping rules, overrides, boards, paths and PR comment settings.
- `df_project_delete` previews first and needs `confirm: true`.
- Data dir `~/.devflow-mcp` is owner-only (0700) and every file is created 0600 from the start (no window where credentials are world-readable). Flows are written atomically.

**Scale / UX**
- `df_issues` accepts `limit` (max 100) and says when there are more issues than shown.
- Boards are loaded in parallel.
- GitLab errors include GitLab's own message (403 explains the needed scope/role, 422 shows the invalid field).

**Engineering**
- CI on GitHub Actions: Linux, macOS and Windows x Node 20/22/24, with typecheck, ESLint, Prettier, tests, build and a stdio smoke test of the built server.
- ESLint (typescript-eslint) with `no-console` to protect the stdio protocol; `npm run check`; `prepublishOnly` runs the full check.
- Package no longer ships the sourcemap (66 kB instead of ~160 kB).
- New tests for GitLab, project setup/update/delete, timeouts, permissions and changelog paging (343 tests).

## 0.4.1

- Fix: `df_rule_list` now shows the effective rules of the current project: project-only rules (`level: project`) and global rules with project overrides applied (`enabled`, `globalEnabled`, `projectOverride`). Before, project rules were enforced but invisible to the AI, so advisory project rules were never followed.

## 0.4.0

- The 0.3.0 guards are now default rules instead of hardcoded behaviour, so they can be set to warn, disabled globally or per project like the others: `no-close-directives` (block), `require-column-evidence` (block), `pr-target-main` (warn).
- Existing installs receive new default rules once (versioned seeding, like default flows); deleted default rules are not recreated.
- `df_pr_comment` also evaluates custom declarative rules (`match.tools: [df_pr_comment]`).

## 0.3.0

- Boards: `df_boards` reads every Jira board of the project (and configured boards of other projects, e.g. an Inbox) with columns and statuses, and locates an issue (column, exit criteria, next column).
- `df_board_guide` stores per-column `purpose`, `exitCriteria` and `requiresEvidence`; `df_transition` shows them and blocks moving forward out of an evidence column until a new attachment exists. `df_status` shows the column.
- `df_pr_comment`: comments the PR/MR link with a per-project format (`prCommentTemplate`, `prCommentLabel`), e.g. `MR FRONT PRO -> url`, as a clickable link. Never transitions the issue.
- PR/MR target defaults to `main`/`master` on the remote (or `prBaseBranch`), not `baseBranch`.
- Never close implicitly: `df_commit`, `df_pr` and `df_pr_comment` refuse `Closes/Fixes/Resolves PROJ-1` and closing smart commits (`#done`, `#close`, ...) unless `allowClose`.
- `pr-ready` flow: comments with `df_pr_comment` and no longer moves the issue by itself (asks, using `df_boards`). Untouched 0.2.x copies are migrated.

## 0.2.1

- `start-task` no longer assigns the issue automatically: it says who the issue is assigned to and asks before calling `df_assign`; issues assigned to someone else are never reassigned. The question comes before the transition, so `only-own-issues` doesn't block it unexpectedly.
- Untouched `start-task` flows from 0.1.x/0.2.0 are migrated automatically; customised ones are kept.
- Fix: `df_flow_get` (and other flow reads) on a fresh install no longer fail before `df_flow_list` has been called.

## 0.2.0

### Breaking / behaviour changes
- Git tools never configure or depend on upstream tracking. `df_branch` fetches the base and creates the branch with `--no-track`; remote checkouts create plain local branches; `df_push` always pushes `<remote> refs/heads/X:refs/heads/X` and ignores any configured upstream.
- `df_pr` and `df_assign` now return a preview and need `confirm: true`.
- `df_pull` is fast-forward only.
- `df_branch` validates the issue key and slugifies the description.

### Fixes
- `df_issues` uses `statusCategory != Done` (works with translated/custom workflows).
- Project scopes resolve symlinks (e.g. `/var` → `/private/var` on macOS), including not-yet-existing subdirectories; the most specific scope wins.
- Git commands run in the project path that contains the CWD, not always the first path.
- GitHub Enterprise detection and API base; GitHub client refuses redirects; PRs from forks are found.
- Built-in rules are seeded even if the first rule operation is a create/update.

### New
- Tools: `df_status`, `df_commit`, `df_pr_status`, `df_worklog`, `df_finish`.
- `df_pr`: `base`, `draft`, `reviewers`, `labels`, issue key prefix, requires a pushed branch.
- Per-project `gitRemote`, `branchTemplate`; branch types `chore`, `refactor`, `hotfix`, `docs`, `test`, `perf`.
- `df_project_setup`: `path`, `gitProvider`, `gitRemote`, `branchTemplate`; `df_project_update`: `addPath`.
- Secrets as `env:VARIABLE` references.
- Enforceable custom rules via `match` (`tools`, `branch`, `targetStatus`); `warn` honoured, including built-ins.
- Default flows `pr-ready` and `finish-task` (delivered once to existing installs).

### Maintenance
- MCP SDK 1.32.3, hono advisory fixed, Prettier/@types/node patches.
