# Changelog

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
