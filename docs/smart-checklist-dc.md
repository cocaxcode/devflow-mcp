# Smart Checklist DC — explicit opt-in adapter

This adapter is **not a diagnosis of the plugin installed in your Jira**. Nothing selects it automatically. All three tools require `provider: "smart-checklist-dc"`; issue operations also require an explicit `fieldId` on every call. Project configuration is not changed.

## Different from editor-generated action items

Atlassian documents `[]` followed by Space as an action-item shortcut in the native Jira **Cloud** editor.[2] Seeing that transformation while typing in a description is **not evidence of Smart Checklist**. It does not establish which editor, deployment, plugin, API representation, or persistence format a particular self-hosted Jira uses. No real ADF/description payload from the target Jira was available for validation. This adapter does not claim to solve that description-editor case, and never writes `description`.

## Prerequisites and documented contract

An administrator must install/enable Smart Checklist for Jira Server/Data Center for the company instance and configure the relevant Checklists custom field using the vendor's Custom Fields Setup instructions. This is server-wide administration, not something every individual user installs. Ask the administrator to confirm the installed app, field ID, field context, synchronization, and edit permissions before opting in.

The vendor documents reading/writing a Checklists custom field through Jira REST API and lists its raw Markdown format.[1] This adapter uses the **custom-field route**, not a guessed plugin endpoint:

```http
GET /rest/api/2/field
GET /rest/api/2/issue/TEST-1?fields=customfield_10001
PUT /rest/api/2/issue/TEST-1
Content-Type: application/json

{"fields":{"customfield_10001":"- ToDo\n+ Checked\nx Skipped\n~ In Progress\n# Header\n> details"}}
```

The company instance must expose these authenticated Jira endpoints and have the plugin/field integration configured; without it, storing a string alone cannot supply the plugin UI. The vendor also has a dedicated Smart Checklist REST API for other use cases, but this adapter does not call it.[1]

## Tools

- `df_checklist_fields({provider})`: read-only `GET /field`. Returns **all custom string-schema candidates**, including renamed/unrelated fields, preserving schema metadata. `pluginDetected` is always false: neither a name nor a string schema identifies a plugin. An administrator must identify the correct field.
- `df_get_checklist({provider, issueKey, fieldId})`: returns exact `raw` string and content-hash `revision`. Field IDs must match `^customfield_\d+$`. Missing, null, object, array, and numeric values are errors, never silently treated as an empty list. An actual empty string is valid.
- `df_update_checklist({provider, issueKey, fieldId, change, ...confirmation})`: preview by default. `change` is either `{op: "replaceRaw", raw: "- New item"}` to create/replace the list, or `{op: "setState", text: "New item", state: "DONE"}` (`TODO` also supported). Raw replacement is intentionally a complete replacement; inspect `before` and `after` carefully.

Example opt-in preview:

```json
{
  "provider": "smart-checklist-dc",
  "issueKey": "TEST-1",
  "fieldId": "customfield_10001",
  "change": { "op": "setState", "text": "New item", "state": "DONE" }
}
```

Inspect the returned `before`, `after`, `revision`, and `confirmationToken`. Call the same tool with the **same target and change**, adding `confirm: true` and those exact revision/token values. No PUT occurs during preview. Tokens bind instance URL, provider, issue, field, content revision, change, and proposed result. They are integrity bindings, not secret authorization credentials or proof that a human approved.

`setState` matches exact full item text after the status/separator, not substrings or trimmed text. Exactly one item must match. Only its initial marker becomes `-` (TODO) or `+` (DONE). Other lines, CRLF/LF/CR separators, whitespace, headers (`#`), details (`>`), and unrelated `x`/`~` states remain byte-for-byte unchanged. Selected `x`/`~` items can explicitly become TODO/DONE. Blank/multiline selectors and ambiguous/missing matches are errors. Unknown syntax is retained, not reinterpreted.

## Safety and limits

- Server/Data Center API 2 only; Cloud is rejected. Preview and confirmation both re-read `/myself` and the issue's selected field plus assignee. Only a verifiable Server username exactly matching the assignee may write; display-name fallback is prohibited. Jira remains responsible for authorization and field editability.
- A stale revision or mismatched token prevents PUT. After PUT the exact selected field is read back: success requires exact string equality. Failed/mismatching readback reports an unverified/conflicting outcome, not success; read again before retrying. There is no automatic retry.
- Revision checking is **optimistic, not atomic compare-and-swap**: the documented PUT has no conditional revision parameter here. An intervening edit/reassignment between the final read and PUT can still race. Readback cannot detect every lost update, nor prove checkbox rendering in the browser. Strict atomicity would require a supported server-side mechanism.
- The adapter does not configure plugin synchronization, install software, alter project config, use issue properties, or fall back to description text. A string field cannot prove the plugin is installed or working.
- Tested over simulated HTTP through a real in-memory MCP client/server; no company Jira, credentials, or live plugin was accessed. UI rendering and actual instance compatibility remain unverified.

## Sources

[1] https://railsware.atlassian.net/wiki/spaces/CHKSDC/pages/2352873485/Jira+REST+API.+Read+Write+checklists
[2] https://support.atlassian.com/jira-software-cloud/docs/markdown-and-keyboard-shortcuts
