# Native Action Items in description replacement

`df_update_description` accepts optional `format: "plain" | "markdown"`.
The default remains `plain`, preserving the existing behavior (paragraph ADF on
configured API v3, exact string on API v2). Replacement still requires
`confirm: true` and a verifiable current assignee. Preview performs no writes;
confirmation checks ownership again.

Example MCP arguments:

```json
{
  "issueKey": "PROJ-123",
  "description": "# Plan\n\n[] Investigate\n[ ] Implement\n[x] Verify\n- [X] Document",
  "format": "markdown"
}
```

Preview includes `tasks: { total, done }`, the proposed ADF for API v3 and a
support warning. Repeat with `confirm: true` to replace the entire description.
This is not a partial edit or conflict-safe merge. List/item UUIDs are generated
fresh on each call, so compare preview and confirmed content semantically rather
than comparing `localId` values.

## Limited Markdown, not a general Markdown renderer

- At column zero: `[] `, `[ ] `, `[x] ` and `[X] `, optionally prefixed by `- `,
  become native ADF `taskList`/`taskItem` nodes. A space/tab after the closing
  bracket is required. Consecutive task lines share a list; every list and item
  gets its own UUID. Item content is inline text; TODO/DONE are native states.
- `# ` through `###### ` create headings.
- Flat `- `, `* ` and `+ ` bullets and `N. ` ordered lists are supported.
  Explicit ordered starts/discontinuities are preserved using separate lists.
- Every blank line, including a final empty line, becomes an empty paragraph.
  CRLF/CR normalize to line boundaries in ADF, as in plain mode.
- Inline formatting, Markdown links, nested indentation and all other syntax
  remain literal text, rather than being silently dropped. Bare URLs remain
  text. Backtick/tilde fenced sections (including their delimiters) remain
  literal paragraphs and do not create tasks inside the fence. This does not
  implement code blocks, tables, nested lists, mentions or full Markdown.
- On configured API v2, Markdown containing native tasks is rejected, both on
  preview and confirmation, with an API v3 requirement; no PUT is sent. Without
  tasks, API v2 preserves the original exact string, not converted ADF. No API
  capability is inferred from the instance hostname.

`df_issue` / `df_get_description` readable output retains task states as `[ ]`
and `[x]`, heading levels, list numbering and link-mark/card URL targets.

## Support boundary

These are native editor Action Items, not a Smart Checklist plugin field.
Community reports provide empirical Cloud evidence for writing `taskList` and
`taskItem` through the API. This is not a documented guarantee that every Jira
Cloud rollout accepts them, nor a Server/Data Center support guarantee. Jira
validation errors are surfaced, without falling back to fake textual checks.
No live Jira instance was used to verify this implementation.

Community evidence supplied for this work:
- https://community.atlassian.com/forums/discussion/2915606/trying-to-add-a-checkbox-item-in-description-via-the-api
- https://community.atlassian.com/forums/Jira-articles/Introducing-Action-items-in-Jira/ba-p/2876018
