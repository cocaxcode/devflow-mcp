![Devflow MCP — Your developer workflow, one conversation away](https://raw.githubusercontent.com/cocaxcode/devflow-mcp/master/assets/social-preview.png)

<p align="center">
  <h1 align="center">@cocaxcode/devflow-mcp</h1>
  <p align="center">
    <strong>Your Jira + GitHub/GitLab workflow, handled by your AI assistant.</strong><br/>
    One MCP server. 50 tools. Say what you need, it gets done.
  </p>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@cocaxcode/devflow-mcp">
    <img src="https://img.shields.io/npm/v/@cocaxcode/devflow-mcp.svg?style=flat-square&color=cb3837" alt="npm version" />
  </a>
  <a href="https://www.npmjs.com/package/@cocaxcode/devflow-mcp">
    <img src="https://img.shields.io/npm/dm/@cocaxcode/devflow-mcp.svg?style=flat-square" alt="downloads" />
  </a>
  <img src="https://img.shields.io/badge/tools-50-blueviolet?style=flat-square" alt="tools" />
  <img src="https://img.shields.io/badge/tests-97-brightgreen?style=flat-square" alt="tests" />
  <img src="https://img.shields.io/badge/node-%3E%3D20-339933?style=flat-square&logo=node.js&logoColor=white" alt="node" />
  <a href="https://github.com/cocaxcode/devflow-mcp/blob/master/LICENSE">
    <img src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" alt="license" />
  </a>
</p>

<p align="center">
  <a href="#overview">Overview</a> &middot;
  <a href="#just-talk-to-it">Just Talk to It</a> &middot;
  <a href="#installation">Installation</a> &middot;
  <a href="#project-scopes">Project Scopes</a> &middot;
  <a href="#tools">Tools</a> &middot;
  <a href="#flows">Flows</a> &middot;
  <a href="#rules">Rules</a> &middot;
  <a href="#storage">Storage</a> &middot;
  <a href="#compatibility">Compatibility</a> &middot;
  <a href="#architecture">Architecture</a>
</p>

---

## Overview

The most complete MCP server for developer workflow automation. 50 tools that connect Jira (Cloud + Server) with GitHub/GitLab (cloud + self-hosted) — so your AI assistant can manage issues, branches, PRs, and deployments without you ever opening a browser tab.

It auto-detects your Jira version and git provider, enforces configurable safety rules, and lets you define custom YAML flow playbooks for repeatable workflows. Projects are configured once and remembered — each with its own Jira instance, git provider, branch conventions, credentials, and directory scopes. The project that matches your current directory activates automatically (default), or you can switch to another for the session (active). **All credentials stay local in `~/.devflow-mcp/` — nothing is synced, nothing is tracked, nothing leaves your machine.**

---

## Just Talk to It

You don't memorize tool names. You talk naturally and the assistant picks the right tools.

**"Set up a project for my Jira + GitHub"**

```
> df_project_setup with:
    name: "my-backend"
    jiraUrl: "https://myteam.atlassian.net"
    jiraEmail: "dev@myteam.com"
    jiraToken: "ATATT3x..."
    jiraProjectKey: "PROJ"
    gitToken: "ghp_..."

Auto-detects:
  - Jira Cloud (API v3)
  - GitHub (org/my-backend)
  - Base branch: main
  - Scope: C:/repos/my-backend (your CWD, auto-added)
```

**"List my projects"**

```
Projects:
  my-backend    [default] [active]   scopes: C:/repos/my-backend
  my-frontend                        scopes: C:/repos/my-frontend
```

**"Switch to my-frontend for this session"**

```
Active project switched to: my-frontend (session only)
Default remains: my-backend (based on your current directory)
```

**"Let's work on PROJ-123"**

```
> Reading PROJ-123...
  Title: Add OAuth login
  Status: To Do | Priority: High

> Branch feat/PROJ-123 not found. Creating...
  branch: feat/PROJ-123-add-oauth-login
  base: main
  Confirm? (confirm: true to execute)

> Moved PROJ-123 → In Progress
> Assigned to you
```

**"Show me my tasks for the ACME project"**

```
ACME-45  Fix OAuth login             In Progress  High
ACME-52  Dashboard refactor          To Do        Medium
ACME-61  Update dependencies         To Do        Low
```

**"Push my changes"**

```
Preview:
  branch: feat/PROJ-123-add-oauth-login
  pending commits:
    - a1b2c3d feat: add login component
    - d4e5f6g feat: add auth service

Confirm? (confirm: true to execute)
```

**"Merge main into my current branch"**

```
Conflict detected:
  - src/auth/login.ts
  - src/config/routes.ts

Resolve the files and commit to complete the merge.
```

**"Create a PR titled 'feat: add OAuth login'"**

```
PR created:
  url: https://github.com/org/repo/pull/42
  title: feat: add OAuth login
  provider: github
```

**"Comment on PROJ-123 that the PR is ready for review"**

```
Preview:
  issue: PROJ-123
  comment: "PR ready for review: https://github.com/org/repo/pull/42"

Confirm? (confirm: true to publish)
```

**"Create a fix branch for PROJ-456 with description fix-oauth-redirect"**

```
Preview:
  branch: fix/PROJ-456-fix-oauth-redirect
  base: main
  actions: checkout main → pull → create branch

Confirm? (confirm: true to execute)
```

---

## Installation

The server requires Node.js 20.0.0 or later at runtime. Developing and running the test suite requires Node.js **20.19+ within 20.x, 22.12+ within 22.x, or 24+**: the Vite and Vitest versions used by the development toolchain do not support Node 21 or 23. These development requirements are separate from the server runtime requirement.

### Claude Code (recommended)

```bash
# Global — available across all your projects
claude mcp add --scope user devflow -- npx -y @cocaxcode/devflow-mcp@latest

# Per-project
claude mcp add devflow -- npx -y @cocaxcode/devflow-mcp@latest
```

### Claude Desktop

<details>
<summary>macOS: ~/Library/Application Support/Claude/claude_desktop_config.json</summary>

```json
{
  "mcpServers": {
    "devflow": {
      "command": "npx",
      "args": ["-y", "@cocaxcode/devflow-mcp@latest"]
    }
  }
}
```
</details>

<details>
<summary>Windows: %APPDATA%\Claude\claude_desktop_config.json</summary>

```json
{
  "mcpServers": {
    "devflow": {
      "command": "npx",
      "args": ["-y", "@cocaxcode/devflow-mcp@latest"]
    }
  }
}
```
</details>

### Cursor / Windsurf

```json
// .cursor/mcp.json or .windsurf/mcp.json
{
  "mcpServers": {
    "devflow": {
      "command": "npx",
      "args": ["-y", "@cocaxcode/devflow-mcp@latest"]
    }
  }
}
```

### VS Code / Codex / Gemini CLI

```json
{
  "mcpServers": {
    "devflow": {
      "command": "npx",
      "args": ["-y", "@cocaxcode/devflow-mcp@latest"]
    }
  }
}
```

---

## Project Scopes

Each project has **paths** (scopes) — the directories that belong to it. A directory can only be the scope of one project.

This gives you two concepts:

- **Default project**: The project whose scope matches your current working directory. This is automatic and persistent — if you are inside `C:/repos/my-backend` and that directory is a scope of `my-backend`, then `my-backend` is the default. No action needed.

- **Active project**: The project you are currently working with. By default it equals the default project, but you can switch it manually with `df_project_switch` for the current session. The selection lives in memory for that server instance: other clients do not change it, and restarting resets it to the default.

`df_project_list` shows both the **default** and **active** indicators so you always know where you stand.

### Practical example

```
"Set up a project called my-backend"
  → CWD (C:/repos/my-backend) is auto-added as scope

"Set up another called my-frontend"
  → Run from C:/repos/my-frontend, that directory becomes its scope

"List projects"
  → my-backend   [default] [active]    scopes: C:/repos/my-backend
     my-frontend                        scopes: C:/repos/my-frontend

"Switch to my-frontend"
  → Session switches. Now my-frontend is active for checking issues, etc.

"List projects"
  → my-backend   [default]             scopes: C:/repos/my-backend
     my-frontend  [active]              scopes: C:/repos/my-frontend

Close and reopen → my-backend is active again (matches CWD = default)
```

This means you can work across multiple projects with different Jira instances and git providers — the right credentials are always selected based on where you are, and you can always override for the session when needed.

---

## Tools

50 tools organized in 7 categories: projects (5), Jira (16), Git (8), boards (3), workflow (4), flows (5) and rules (9).

### Projects (5)

| Tool | Description |
|------|-------------|
| `df_project_setup` | Configure a new project (Jira + Git, auto-detects everything). Optional `path`, `gitProvider`, `gitRemote`, `branchTemplate` |
| `df_project_update` | Modify project configuration (incl. `gitRemote`, `branchTemplate`, `addPath`) |
| `df_project_list` | List all configured projects (shows default + active) |
| `df_project_switch` | Switch the active project for the current session |
| `df_project_delete` | Delete a project |

<details>
<summary>Example: setting up a project</summary>

```
df_project_setup with:
  name: "my-project"
  jiraUrl: "https://myteam.atlassian.net"
  jiraEmail: "dev@myteam.com"
  jiraToken: "ATATT3x..."
  jiraProjectKey: "PROJ"
  gitToken: "ghp_..."

Auto-detects:
  - Jira Cloud (API v3)
  - GitHub / GitHub Enterprise / GitLab (from the remote URL)
  - Base branch: main
  - Scope: `path` or your CWD (stored with symlinks resolved)
```

Optional settings:

| Field | Default | Purpose |
|-------|---------|---------|
| `path` | CWD | Absolute path of the repository to configure |
| `gitProvider` | auto | Force `github`/`gitlab` when the host name is ambiguous |
| `gitRemote` | `origin` | Remote used by fetch/pull/push/branch |
| `branchTemplate` | `{type}/{key}-{desc}` | Branch naming; must contain `{key}` |
</details>

#### Secrets as environment references

Any secret (`jiraToken`, `jiraPat`, `gitToken`, even `jiraEmail`) can be given as `env:VARIABLE_NAME`.
The project file then stores only the reference and the value is read from the environment of the
MCP server process at runtime, so tokens are not kept in plain text on disk:

```json
"env": { "DEVFLOW_JIRA_TOKEN": "...", "DEVFLOW_GH_TOKEN": "..." }
```

```
df_project_setup: jiraToken="env:DEVFLOW_JIRA_TOKEN", gitToken="env:DEVFLOW_GH_TOKEN", ...
```

Plain values keep working. A missing variable fails with an explicit error naming it.

### Jira

Attachment capabilities are documented separately in [Jira attachments](docs/jira-attachments.md):
Cloud uses API 3 / ADF links or explicit native embedded PNG/file nodes; Server/DC uses
API 2 / wiki links or embedded image/document references. Embedded live rendering is
not yet verified; unsupported image formats fail explicitly. Image reads return
actual MCP image content; PDF/Office documents are file-only (no OCR/parser).

| Tool | Description | Confirmation |
|------|-------------|:---:|
| `df_issues` | List my open assigned issues (`statusCategory != Done`, any language) | -- |
| `df_issue` | Full issue detail | -- |
| `df_statuses` | Available transitions for an issue | -- |
| `df_transition` | Move issue to another status | Yes |
| `df_assign` | Assign an unassigned issue to the current user | Yes |
| `df_attachments` | List verified ticket attachment metadata; read-only | -- |
| `df_read_attachment` | Read by ticket attachment ID: MCP raster image, UTF-8 TXT/CSV/JSON text, or private local file | -- |
| `df_upload_attachments` | Upload explicit user-selected paths to own ticket; bound one-use metadata preview | Preview + token |
| `df_comment_attachments` | Reference same-ticket attachments: explicit links/embedded presentation (Cloud PNG + file cards; Server wiki image/document references); own ticket | Preview + token |
| `df_comment` | Comment on an issue | Yes |
| `df_update_description` | Replace the complete description of an issue assigned to the current user | Yes |
| `df_get_description` | Read the original description and a lossy readable view | -- |
| `df_edit_description` | Edit selected description content while preserving other content | Yes |

`df_update_description` takes `issueKey`, `description` (the complete replacement text),
and optional `confirm`. Without `confirm: true` it previews the replacement and makes
no write. Ownership is checked independently of configurable rules, including again
on the confirmed call: Cloud v3 compares nonempty `accountId` values, Server v2
compares nonempty `name` values, and missing identities or unassigned issues are
blocked. Display names are never used as identity.

**This replaces the entire description and its existing formatting**, not just part
of it. Cloud v3 sends plain text as ADF paragraphs (line endings become paragraph
breaks, including blank lines); Server v2 sends the supplied string as-is, which Jira
may interpret using its configured renderer. Formatting, links, and other rich content
from the previous description are not preserved. Authorization is checked immediately
before the write, but Jira does not provide an atomic assignee-and-edit operation here:
a concurrent reassignment between the check and the update remains a race.

### Editing descriptions without flattening formatting

Use `df_get_description({"issueKey":"PROJ-123"})` to retrieve `raw` (the complete
Cloud ADF document, Server text, or `null`), a **lossy** `text` view, and its
`revision`. Do not reconstruct a document from `text`: it omits information.

Call `df_edit_description` with `issueKey` and `operations` to preview. It returns
`before`, `after`, `revision`, and `confirmationToken`; inspect the proposed change.
To execute, repeat the exact same operations with that revision, token, and
`confirm: true`. The current account must be the assignee on both calls. A changed
description or operations invalidate the confirmation. The token is a deterministic
integrity check, not an authorization credential or proof of human approval.

For Cloud, ADF `path` is an array of zero-based indexes, one for each nested
`content` array: `[0, 0]` selects the first child of the first top-level node.
Operations are applied in order, so later paths refer to the modified tree:

```json
{"issueKey":"PROJ-123","operations":[
  {"op":"replaceText","path":[0,0],"text":"New heading"},
  {"op":"setMarks","path":[1,0],"marks":[{"type":"strong"},{"type":"link","attrs":{"href":"https://example.com"}}]},
  {"op":"setTaskState","path":[2,0],"state":"DONE"}
]}
```

Other Cloud operations: `insertNode` takes the parent `path`, a zero-based `index`,
and a complete ADF `node`; `removeNode` takes the target `path`. These preserve
unaffected nodes, including unknown extensions, attributes, tables, lists and marks.
`setMarks` replaces all marks of the targeted text node; `[]` removes them. New
nodes and marks are not fully schema-validated: Jira can reject unsupported ADF.
`setTaskState` changes an existing ADF `taskItem` between `TODO` and `DONE`,
preserving its other attributes. **This is experimental ADF handling, not a claim
that Jira descriptions support these checklist nodes**; no live Jira compatibility
has been tested.

For Server/DC, `replaceFragment` replaces one exact, nonempty occurrence in the
original text, preserving all other characters and line endings, for example:
`{"op":"replaceFragment","find":"*old*","replacement":"*new*"}`. Missing or
multiple occurrences are rejected. Partial edits of `null` descriptions are blocked;
the explicit full-replacement tool remains available. The readable view and edit
operations do not automatically convert between Markdown, ADF, or Jira wiki markup.

Server/DC descriptions may contain Jira wiki text such as:

```text
h2. Release checklist
* [ ] Review [documentation|https://example.com]
* [x] Run tests
|| Component || Status ||
| API | Ready |
```

For literal checks on their own line, optionally prefixed by wiki list markers (`*`,
`**`, etc.), use for example:

```json
{"issueKey":"PROJ-123","operations":[{"op":"setChecklistState","text":"Review [documentation|https://example.com]","state":"DONE"}]}
```

`TODO` sets `[ ]`; `DONE` sets `[x]` (an existing `[X]` stays uppercase if already
checked). The complete text after the marker must match exactly, case-sensitively,
excluding surrounding whitespace, and match exactly one check. Missing or duplicate
matches are rejected. Only the marker character changes; line endings and all other
wiki text remain intact. These are **textual markers**, not verified interactive
checkboxes: rendering and interactivity depend on the Jira configuration or plugins.
This does not operate on plugin-managed checklists or create Cloud ADF task lists.
No live Server/DC compatibility has been verified.

The revision and assignee are rechecked on confirmation but Jira's update is not an
atomic compare-and-swap: concurrent changes or reassignment after the last read and
before the PUT can still be overwritten. These protections do not apply to the legacy
full-replacement tool. Verify Jira's response and reread the issue when appropriate.

### Git (8)

| Tool | Description | Confirmation |
|------|-------------|:---:|
| `df_branch` | Create branch from the freshly fetched remote base, without upstream. Types: `feat`, `fix`, `chore`, `refactor`, `hotfix`, `docs`, `test`, `perf`; description is slugified (`"Añadir login"` → `anadir-login`); name follows the project `branchTemplate` | Yes |
| `df_find_branch` | Search local/remote branches by issue key (any remote) | -- |
| `df_checkout` | Switch branch (with safety guard); remote branches become plain local branches | -- |
| `df_pull` | Fast-forward only pull of the same-name branch; reports divergence instead of merging | -- |
| `df_push` | Push current branch to the same-name branch on the project remote (never sets upstream) | Yes |
| `df_merge` | Merge a branch into the current one | Yes |
| `df_pr` | Create PR/MR **from the developed branch to `main`/`master`** (or `prBaseBranch`; `base` only when you ask for another); `draft`, `reviewers`, `labels`; prefixes the issue key; requires the branch to be pushed; refuses closing text (`Closes PROJ-1`, `#done`) unless `allowClose` | Yes |
| `df_pr_status` | PR/MR state, draft, mergeability, checks/pipeline and reviews | -- |

> **Important:** `df_branch` and `df_checkout` verify the working directory before executing. They **block if there are uncommitted files or commits not present on any remote**, listing exactly what needs attention. This prevents accidental work loss.
>
> **No upstream tracking:** devflow never configures `branch.<name>.remote/merge`. Branches are created with `--no-track`, remote branches are checked out as plain local branches, and pushes use an explicit `<remote> refs/heads/<branch>:refs/heads/<branch>` refspec. A manually configured upstream is ignored, so a branch tracking `main` can never push into `main`. This holds even with `branch.autoSetupMerge=always` or `push.autoSetupRemote=true`.

### Boards (3)

A project can have several Jira boards (e.g. **Inbox**, **Development**), each with its own columns. devflow reads them from Jira and lets you attach a guide to each column, so the AI knows what a column means and what is needed to move on.

| Tool | Description | Confirmation |
|------|-------------|:---:|
| `df_boards` | Boards of the project (plus configured boards of other projects) with columns, statuses and guides. With an issue: which column it is in, its exit criteria and the next column | -- |
| `df_board_guide` | Save what a column means (`purpose`), what is needed to leave it (`exitCriteria`) and whether it needs evidence (`requiresEvidence`) | Yes |
| `df_pr_comment` | Comment the PR/MR link on the issue with the project format, e.g. `MR FRONT PRO -> https://…` (clickable). Never moves or closes the issue | Yes |

```
df_board_guide: board="Development", column="Demo",
  purpose="Validar con negocio",
  exitCriteria="Captura(s) en un comentario breve titulado 'Captura'",
  requiresEvidence=true
```

With `requiresEvidence` (and the default rule `require-column-evidence` active), `df_transition` refuses to move the issue **forward** out of that column until an attachment was added after the issue entered it (moving back is always allowed). The transition preview shows the exit criteria of the column being left and the purpose of the one being entered.

PR comment format per project (`df_project_update`): `prCommentTemplate` (default `{kind} {label} -> {url}`; variables `{kind}` PR/MR, `{label}`, `{url}`, `{title}`, `{number}`, `{branch}`, `{base}`, `{key}`) and `prCommentLabel` (e.g. `FRONT PRO` in the front repo, `BACK PRO` in the back one). An empty label collapses: `MR -> https://…`.

**Never closes:** devflow never closes, resolves or merges anything on its own. This is enforced through default rules, so it can be tuned like any other rule: `no-close-directives` (closing text in `df_commit`, `df_pr`, `df_pr_comment`; per-call `allowClose` when you explicitly ask), `no-close-issues` (transitions to done), `require-column-evidence` (evidence columns) and `pr-target-main` (PR/MR target).

### Workflow (4)

| Tool | Description | Confirmation |
|------|-------------|:---:|
| `df_status` | One-call summary: branch, issue (from branch name) with Jira status, uncommitted files, commits to push, ahead/behind base, PR/MR with checks. Optional `fetch` | -- |
| `df_commit` | Commit with `PROJ-123: message` (key from branch), `files` or `all`; runs repo hooks | Yes |
| `df_worklog` | Log time (`1h 30m`, `45m`, `1.5h`) on the branch issue or an explicit one | Yes |
| `df_finish` | After merge: verifies the branch is in the remote base (ancestry, or merged PR for squash), switches to the updated base (fast-forward) and deletes the local branch. Does not touch the remote branch or Jira | Yes |

### Flows (5)

| Tool | Description |
|------|-------------|
| `df_flow_create` | Create a custom flow |
| `df_flow_list` | List all flows |
| `df_flow_get` | View flow details |
| `df_flow_update` | Modify an existing flow |
| `df_flow_delete` | Delete a flow (protects `start-task`) |

Default flows: `start-task`, `pr-ready`, `finish-task` (see [Flows](#flows)).

### Rules (9)

| Tool | Description | Level |
|------|-------------|-------|
| `df_rule_create` | Create a global rule (optional enforceable `match`) | Global |
| `df_rule_list` | List all rules | Global |
| `df_rule_get` | View rule details | Global |
| `df_rule_update` | Modify a rule | Global |
| `df_rule_toggle` | Enable/disable a rule | Global |
| `df_rule_delete` | Delete a rule | Global |
| `df_rule_project_override` | Enable/disable a global rule for a project | Project |
| `df_rule_project_add` | Create a project-only rule | Project |
| `df_rule_project_remove` | Remove a project rule or override | Project |

---

## Flows

Flows are YAML playbooks that define step sequences. They don't run automatically -- you tell the assistant when to use them.

### Default: `start-task`

Triggered when you say something like _"let's work on PROJ-123"_:

```yaml
name: start-task
trigger: "when the user says 'let's work on', 'start task', 'new task' + issue ID"
steps:
  - tool: df_issue
    note: "Summarize the task and say who it is assigned to"
  - tool: df_find_branch
    note: "If a branch exists, df_checkout it and skip df_branch"
  - tool: df_branch
    confirm: true
    note: "Only if no branch was found (fetch base, --no-track)"
  - tool: df_assign
    confirm: true
    note: "NEVER auto-assign: if unassigned, ASK the user first; if assigned to someone else, warn and don't reassign"
  - tool: df_statuses
    note: "Find the 'In Progress' transition"
  - tool: df_transition
    target: "In Progress"
    confirm: true
    note: "Blocked by only-own-issues if the issue isn't yours: warn and skip"
```

Since 0.2.1 the issue is never assigned without asking. Untouched `start-task` flows from older versions are migrated automatically; customised ones are left as they are.

### Default: `pr-ready`

Triggered by _"PR ready"_ / _"MR listo"_: `df_status` → `df_push` → `df_issue` (to write a short description) → `df_pr` against `main`/`master` (preview, then confirm) → `df_pr_comment` (e.g. `MR FRONT PRO -> url`) → `df_boards` to show the current column, its exit criteria and the next one. **It does not move or close the issue**: it asks.

### Default: `finish-task`

Triggered by _"it was merged"_ / _"finish task"_: `df_pr_status` → `df_finish` → optional `df_worklog`. The issue is not closed (see `no-close-issues`).

Existing installations receive new default flows once; a default flow you delete is not recreated.

### Custom flows

Create your own by asking naturally:

> _"Create a flow called 'hotfix' that branches as hotfix, commits, pushes and opens a draft PR against release"_

```yaml
name: hotfix
trigger: "when the user says 'hotfix' + issue ID"
steps:
  - tool: df_branch
    confirm: true
    note: "type hotfix"
  - tool: df_commit
    confirm: true
  - tool: df_push
    confirm: true
  - tool: df_pr
    confirm: true
    note: "base: release, draft: true"
```

The `start-task` flow can be modified but deleting it requires `confirm: true`. Use `df_flow_update` to change any flow's steps, trigger, or name.

---

## Rules

Rules are configurable guards that block or warn about actions. Two levels: global and per-project.

### Default rules

| Rule | Scope | Action | What it does |
|------|-------|--------|-------------|
| `no-merge-to-base` | git | block | Prevent direct push/merge to main/master |
| `no-merge-from-dev` | git | block | Prevent merging dev/develop/int branches out |
| `no-close-issues` | jira | block | Prevent closing issues (Done, Closed, Resolved...) |
| `only-own-issues` | jira | block | Prevent modifying issues assigned to others |
| `no-close-directives` | all | block | Refuse closing text in commits, PR/MR and comments (`Closes PROJ-1`, `#done`...) unless `allowClose` |
| `require-column-evidence` | jira | block | Moving forward out of a column with `requiresEvidence` needs a new attachment |
| `pr-target-main` | git | warn | Warn when a PR/MR does not target main/master |

Every default rule can be switched to `warn` (`df_rule_update`), disabled globally (`df_rule_toggle`) or per project (`df_rule_project_override`). Installations from older versions receive new default rules once; a default rule you delete is not recreated.

### Project overrides

Each project can override global rules or define its own:

```
# Disable a global rule for one project
df_rule_project_override: ruleName="no-close-issues", enabled=false

# Add a project-only rule
df_rule_project_add: name="no-push-friday", scope="git", action="warn"

# Remove an override or project rule
df_rule_project_remove: name="no-close-issues"
```

Default rules honour their `action`: switch one to `warn` (`df_rule_update`) and the action proceeds with a `warnings` entry instead of being blocked.

### Custom rules

A rule with a `match` is **enforced by the server**; without `match` it is **advisory** text that the AI reads with `df_rule_list` (each rule is listed with `enforcement: builtin | enforced | advisory`).

```
df_rule_create:
  name: "branch-prefix"
  description: "Branches must start with feat/, fix/ or chore/"
  scope: "git"                 # git | jira | all
  action: "block"              # block | warn
  match:
    tools: ["df_branch", "df_push"]          # optional
    branch: "^(?!(feat|fix|chore)/)"          # regex on the branch involved

df_rule_project_add:
  name: "qa-by-qa-team"
  description: "Only QA moves issues to QA"
  scope: "jira"
  action: "block"
  match:
    targetStatus: "^qa$"                      # case-insensitive regex on the target status
```

All declared `match` fields must hold. `branch` is evaluated by `df_branch`, `df_push`, `df_merge` (source branch), `df_pr` and `df_commit`; `targetStatus` by `df_transition`.

> **Note:** **Rule resolution order:** Global rules load first, then project overrides are applied (project wins), then project-specific rules are added. Rules are filtered by scope and enabled state before evaluation.

---

## Storage

Everything lives in `~/.devflow-mcp/` (override with `DEVFLOW_MCP_DIR`) — your home directory, never inside any git repository. The directory is owner-only (`700`) and every file is created `600` from the start, written atomically. Tokens can be stored as `env:VARIABLE` references instead of plain values (recommended: put the secrets in your MCP client's `env` block). Nothing gets committed, nothing gets pushed, nothing leaves your machine.

```
~/.devflow-mcp/
├── projects/              # Project configs (.json) — credentials included
│   ├── my-project.json    # Jira URL, token, GitHub PAT, branch rules, scopes
│   └── other-project.json
├── flows/                 # Flow definitions (.yaml)
│   ├── start-task.yaml
│   ├── pr-ready.yaml
│   └── finish-task.yaml
├── rules/                 # Global rules (.json)
│   ├── no-merge-to-base.json
│   ├── no-merge-from-dev.json
│   ├── no-close-issues.json
│   ├── only-own-issues.json
│   ├── no-close-directives.json
│   ├── require-column-evidence.json
│   └── pr-target-main.json
└── config.json            # Seeding markers (default flows/rules)
```

Project rules and rule overrides live inside each project file (`projectRules`, `ruleOverrides`).

**Project resolution works automatically:** devflow-mcp matches your current working directory against each project's `paths` (scopes). The matching project becomes the **default**. You can override it for the session with `df_project_switch`, which sets the **active** project. On restart, the active project resets to whatever the default is for your CWD. If no match is found and no active project is set, it prompts you to configure with `df_project_setup`.

---

## Compatibility

### Jira

| Type | API | Authentication |
|------|-----|----------------|
| Jira Cloud | REST API v3 | Email + API Token (Basic) |
| Jira Server / Data Center | REST API v2 | Personal Access Token (Bearer) |

Auto-detection via `/rest/api/2/serverInfo` -- no manual configuration needed.

### Smart Checklist Server / Data Center (explicit opt-in)

`df_checklist_fields`, `df_get_checklist`, and `df_update_checklist` use Smart Checklist's documented **custom field**, never `description`. Every call requires `provider: "smart-checklist-dc"`; issue calls also require `fieldId: "customfield_<digits>"`. Discovery lists string-schema candidates, not detected plugins. Updates require preview + matching revision/confirmation token, verified assignment, and exact post-PUT readback.

This independent adapter is **not** evidence that the company's Jira uses Smart Checklist. Typing `[]` + Space in a description can be an editor transformation, not a plugin identifier. No target Jira ADF payload or live plugin was available for validation. No automatic adapter selection or project-config change is performed.

See [setup, examples, source documentation, and concurrency limits](docs/smart-checklist-dc.md). Smart Checklist installation/field setup is an administrator-level company-instance prerequisite, not a per-user installation.

### Git providers

| Provider | API |
|----------|-----|
| GitHub (cloud) | REST API v3 |
| GitHub Enterprise | REST API v3 (`https://host/api/v3`, detected from `github.*` / `*.ghe.com` hosts or `gitProvider: github`) |
| GitLab (cloud) | REST API v4 |
| GitLab self-hosted | REST API v4 (custom URL) |

Auto-detection by parsing the repository's remote URL.

### Git and network behaviour

devflow runs your local `git` and never waits for input: credential prompts are disabled and every call has a timeout (local 30 s, network 90 s, commit 5 min so hooks can run; override with `DEVFLOW_GIT_TIMEOUT_MS`). Make sure `git fetch` works non-interactively in that repo (credential helper, `gh auth setup-git` or ssh-agent); otherwise devflow reports the problem instead of hanging. Jira calls time out at 30 s (attachment uploads 180 s).

Tested in CI on Linux, macOS and Windows with Node 20, 22 and 24.

---

## Architecture

```
src/
├── index.ts              # Entry point (stdio transport)
├── server.ts             # Factory: createServer() + instructions
├── lib/
│   ├── types.ts          # Interfaces, defaults, valid tool names
│   ├── storage.ts        # CRUD: projects, flows, rules, config
│   ├── git-exec.ts       # Git CLI wrapper (execFile)
│   ├── branch.ts         # Branch types, templates, slugs, issue key parsing, remote
│   ├── rules.ts          # Declarative rule matching and block/warn outcome
│   ├── secrets.ts        # env:VAR secret references
│   ├── jira/
│   │   ├── client.ts     # JiraClient (Cloud v3 + Server v2)
│   │   └── types.ts      # Raw Jira API response shapes
│   └── git/
│       ├── detect.ts     # parseRemoteUrl (SSH/HTTPS, GitHub/GitLab)
│       ├── github.ts     # GitHubClient (REST API v3)
│       ├── gitlab.ts     # GitLabClient (REST API v4)
│       ├── factory.ts    # createGitProviderClient()
│       └── types.ts      # Git provider interfaces
└── tools/
    ├── project.ts        # 5 tools: setup, update, list, switch, delete
    ├── jira.ts           # 9 tools: issues, issue, statuses, transition, assign, comment, descriptions
    ├── attachments.ts    # 4 tools: list, read, upload, comment attachments
    ├── checklist.ts      # 3 tools: Smart Checklist DC (opt-in)
    ├── git.ts            # 8 tools: branch, find_branch, checkout, pull, push, merge, pr, pr_status
    ├── workflow.ts       # 4 tools: status, commit, worklog, finish
    ├── flow.ts           # 5 tools: create, list, get, update, delete
    └── rule.ts           # 9 tools: CRUD global + 3 project-level
```

**Stack:** TypeScript &middot; MCP SDK &middot; Zod &middot; YAML &middot; tsup

**Tests:** 15 suites &middot; 272 tests (Vitest + InMemoryTransport, real git repos with local bare remotes)

---

[MIT](./LICENSE) &middot; Built by [cocaxcode](https://github.com/cocaxcode)