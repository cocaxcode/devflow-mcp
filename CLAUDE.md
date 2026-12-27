# CLAUDE.md — @cocaxcode/devflow-mcp

## Project Overview

MCP server that connects Jira (Cloud + Server) with GitHub/GitLab to automate dev workflows. Branch creation, issue transitions, PR/MR generation, custom flow playbooks, and configurable rules. 50 tools.

## Stack

- TypeScript 5.x (strict mode, ESM)
- @modelcontextprotocol/sdk 1.32.x (unified package)
- Zod 4.x for schema validation
- yaml 2.9+ for YAML parsing
- Vitest for testing
- tsup for building (ESM output with shebang, `__PKG_VERSION__` define)

## Architecture

```
src/
├── index.ts          # Entry point (shebang + StdioServerTransport)
├── server.ts         # createServer(storageDir?) factory + INSTRUCTIONS
├── tools/            # MCP tool registration (one file per group)
│   ├── project.ts    # df_project_setup/update/list/switch/delete (5)
│   ├── jira.ts       # df_issues/issue/statuses/transition/assign/comment + get/edit/update_description (9)
│   ├── attachments.ts# df_attachments/read_attachment/upload_attachments/comment_attachments (4)
│   ├── checklist.ts  # df_checklist_fields/get_checklist/update_checklist (3)
│   ├── git.ts        # df_branch/find_branch/checkout/pull/merge/push/pr/pr_status (8)
│   ├── workflow.ts   # df_status/commit/worklog/finish (4)
│   ├── board.ts      # df_boards/board_guide/pr_comment (3)
│   ├── flow.ts       # df_flow_create/list/get/update/delete (5)
│   └── rule.ts       # df_rule_create/list/get/update/toggle/delete/project_override/project_add/project_remove (9)
├── lib/
│   ├── types.ts      # Shared TypeScript interfaces, default rules/flows, VALID_TOOL_NAMES
│   ├── storage.ts    # JSON/YAML storage in ~/.devflow-mcp/, canonicalPath, projectCwd
│   ├── git-exec.ts   # Shell git command execution (no upstream: unpushed = not on any remote)
│   ├── branch.ts     # Branch types/template/slug, issue key from branch, remote validation
│   ├── rules.ts      # Declarative rule matching, block/warn outcome
│   ├── secrets.ts    # env:VAR secret references
│   ├── boards.ts     # Jira boards/columns + column guides, evidence check
│   ├── pr-comment.ts # PR comment template, closing-directive guard, PR base (main/master)
│   ├── git/
│   │   ├── factory.ts   # createGitProvider() factory
│   │   ├── detect.ts    # Auto-detect Git provider from remote
│   │   ├── github.ts    # GitHub REST API client
│   │   └── gitlab.ts    # GitLab REST API client
│   └── jira/
│       └── client.ts    # Jira REST API client (Cloud + Server)
```

## Key Patterns

- **Factory function**: `createServer(storageDir?)` for testability
- **SDK imports**: Deep paths — `@modelcontextprotocol/sdk/server/mcp.js`
- **Tool API**: `.tool(name, description, schema, handler)` with raw Zod shapes (NOT z.object)
- **Error handling**: Return `{ isError: true }`, never throw from tool handlers
- **Logging**: ONLY `console.error()` — stdout is reserved for JSON-RPC
- **Storage**: JSON files in `~/.devflow-mcp/`, configurable via env
- **Confirm pattern**: Tools with side effects (df_transition, df_assign, df_comment, df_branch, df_push, df_merge, df_pr, df_commit, df_worklog, df_finish, descriptions, attachments) require `confirm: true`; without it they return a preview
- **No upstream**: never configure `branch.<name>.remote/merge`. Create with `--no-track`, push with explicit `<remote> refs/heads/X:refs/heads/X`, ignore any existing upstream
- **Behaviour as rules, procedures as flows**: guard behaviour (never close, evidence, PR target) lives in built-in rules (DEFAULT_RULES + BUILTIN_RULES, checked with applyBuiltinRules so block/warn/toggle/project override apply); step sequences live in default flows. New defaults bump DEFAULT_RULES_VERSION / DEFAULT_FLOWS_VERSION so existing installs get them once. Avoid hardcoding behaviour that a user might want to tune
- **Rules**: built-ins are checked by name in the tools and honour block/warn; custom rules are enforced only when they declare `match`
- **New tools**: add to `VALID_TOOL_NAMES` (flows validate against it) and to README/CLAUDE counts
- **Git provider factory**: Auto-detects GitHub vs GitLab from remote URL
- **Instructions field**: Server provides behavioral guidance to AI clients

## Storage Layout

```
~/.devflow-mcp/                     # Global (configurable via DEVFLOW_DIR)
├── projects/
│   └── {name}.json                 # Project configs (Jira + Git credentials)
├── flows/
│   └── {name}.yaml                 # Flow playbooks (start-task, pr-ready, finish-task seeded)
├── rules/
│   └── {name}.json                 # Global rules (4 built-ins seeded once)
└── config.json                     # defaultFlowsVersion, defaultRulesSeeded
```

The active project is per server instance (in memory), not a file. Per-project rules and overrides are
stored inside the project JSON (`projectRules`, `ruleOverrides`). `DEVFLOW_MCP_DIR` overrides the base dir.

## 50 MCP Tools

| Group | Tools | Count |
|-------|-------|-------|
| Project | df_project_setup/update/list/switch/delete | 5 |
| Jira | df_issues/issue/statuses/transition/assign/comment, descriptions (3), attachments (4), checklist (3) | 16 |
| Git | df_branch/find_branch/checkout/pull/merge/push/pr/pr_status | 8 |
| Boards | df_boards/board_guide/pr_comment | 3 |
| Workflow | df_status/commit/worklog/finish | 4 |
| Flow | df_flow_create/list/get/update/delete | 5 |
| Rule | df_rule_create/list/get/update/toggle/delete/project_override/project_add/project_remove | 9 |

## Commands

```bash
npm test          # Run all tests
npm run build     # Build with tsup
npm run typecheck # TypeScript check
npm run format    # Prettier
npm run inspector # Test with MCP Inspector
```

## Conventions

- Spanish for user-facing strings (tool descriptions, error messages)
- English for code (variable names, comments)
- No semi, single quotes, trailing commas (Prettier)
- All tool handlers follow try/catch → isError pattern