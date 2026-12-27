import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTestClient, callTool, type TestContext } from './helpers.js'
import { Storage } from '../lib/storage.js'
import type { ProjectConfig } from '../lib/types.js'

const config: ProjectConfig = {
  name: 'test',
  jiraUrl: 'https://jira.invalid',
  jiraType: 'cloud',
  jiraApiVersion: '3',
  jiraProjectKey: 'TEST',
  jiraAuth: { type: 'cloud', email: 'test@example.invalid', apiToken: 'test' },
  gitProvider: 'github',
  gitAuth: { token: 'test' },
  baseBranch: 'main',
  paths: [],
  repoOwner: 'test',
  repoName: 'test',
  createdAt: '',
  updatedAt: '',
}

const original = {
  type: 'doc',
  version: 1,
  content: [
    { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Title', marks: [{ type: 'strong' }] }] },
    { type: 'paragraph', content: [{ type: 'text', text: 'Link', marks: [{ type: 'link', attrs: { href: 'https://example.test' } }] }] },
    {
      type: 'table',
      attrs: { layout: 'default' },
      content: [
        { type: 'tableRow', content: [{ type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Cell' }] }] }] },
      ],
    },
    {
      type: 'taskList',
      attrs: { localId: 'list-1' },
      content: [{ type: 'taskItem', attrs: { localId: 'task-1', state: 'TODO' }, content: [{ type: 'text', text: 'Task' }] }],
    },
    { type: 'extension', attrs: { arbitrary: { untouched: true } } },
  ],
}

describe('structured Jira descriptions over MCP', () => {
  let ctx: TestContext
  beforeEach(async () => {
    ctx = await createTestClient()
    vi.spyOn(Storage.prototype, 'resolveProject').mockResolvedValue(config)
  })
  afterEach(async () => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    await ctx.cleanup()
  })

  it('distinguishes an unknown checkbox state from TODO in the readable view', async () => {
    const description = {
      type: 'doc',
      version: 1,
      content: [
        { type: 'taskList', content: [{ type: 'taskItem', attrs: { state: 'UNKNOWN' }, content: [{ type: 'text', text: 'Task' }] }] },
      ],
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ fields: { description } })),
    )
    const text = JSON.parse((await callTool(ctx.client, 'df_get_description', { issueKey: 'TEST-1' })).text).text
    expect(text).toContain('[?] Task')
  })

  it('renders distinct list items and table cells as readable text', async () => {
    const description = {
      type: 'doc',
      version: 1,
      content: [
        {
          type: 'bulletList',
          content: [
            { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'one' }] }] },
            { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'two' }] }] },
          ],
        },
        {
          type: 'table',
          content: [
            {
              type: 'tableRow',
              content: [
                { type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'A' }] }] },
                { type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'B' }] }] },
              ],
            },
          ],
        },
      ],
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ fields: { description } })),
    )
    const result = await callTool(ctx.client, 'df_get_description', { issueKey: 'TEST-1' })
    const text = JSON.parse(result.text).text
    expect(text).toContain('- one')
    expect(text).toContain('- two')
    expect(text).toContain('A | B')
  })

  it('refuses non-ADF data returned by Cloud when reading a description', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ fields: { description: 123 } })),
    )
    const result = await callTool(ctx.client, 'df_get_description', { issueKey: 'TEST-1' })
    expect(result.isError).toBe(true)
  })

  it('permits insertion into an ADF paragraph with no content field', async () => {
    const doc = { type: 'doc', version: 1, content: [{ type: 'paragraph' }] }
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) =>
        String(input).endsWith('/myself')
          ? Response.json({ accountId: 'owner' })
          : Response.json({ fields: { description: doc, assignee: { accountId: 'owner' } } }),
      ),
    )
    const result = await callTool(ctx.client, 'df_edit_description', {
      issueKey: 'TEST-1',
      operations: [{ op: 'insertNode', path: [0], index: 0, node: { type: 'text', text: 'New' } }],
    })
    expect(result.isError).toBeFalsy()
    expect(JSON.parse(result.text).after.content[0]).toEqual({ type: 'paragraph', content: [{ type: 'text', text: 'New' }] })
  })

  it('creates a structured edit flow and publishes an MCP input schema', async () => {
    const tools = await ctx.client.listTools()
    const edit = tools.tools.find((tool) => tool.name === 'df_edit_description')
    expect(edit?.inputSchema.properties).toHaveProperty('operations')
    const result = await callTool(ctx.client, 'df_flow_create', {
      name: 'structured-edit',
      trigger: 'edit',
      steps: [{ tool: 'df_edit_description' }, { tool: 'df_get_description' }],
    })
    expect(result.isError).toBeFalsy()
  })

  it('rejects unknown operation fields rather than silently dropping intended changes', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) =>
        String(input).endsWith('/myself')
          ? Response.json({ accountId: 'owner' })
          : Response.json({ fields: { description: original, assignee: { accountId: 'owner' } } }),
      ),
    )
    const result = await callTool(ctx.client, 'df_edit_description', {
      issueKey: 'TEST-1',
      operations: [{ op: 'replaceText', path: [0, 0], text: 'New', marks: [{ type: 'em' }] }],
    })
    expect(result.isError).toBe(true)
  })

  it('rejects duplicate Server fragments and reports Jira permission errors', async () => {
    vi.spyOn(Storage.prototype, 'resolveProject').mockResolvedValue({
      ...config,
      jiraType: 'server',
      jiraApiVersion: '2',
      jiraAuth: { type: 'server', pat: 'test' },
    })
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith('/myself')) return Response.json({ name: 'owner' })
      if (init?.method === 'PUT') return new Response(null, { status: 403 })
      return Response.json({ fields: { description: 'same same', assignee: { name: 'owner' } } })
    })
    vi.stubGlobal('fetch', fetchMock)
    const duplicate = await callTool(ctx.client, 'df_edit_description', {
      issueKey: 'TEST-1',
      operations: [{ op: 'replaceFragment', find: 'same', replacement: 'other' }],
    })
    expect(duplicate.isError).toBe(true)
    expect(duplicate.text).toContain('exactamente una vez')
    const edit = { issueKey: 'TEST-1', operations: [{ op: 'replaceFragment', find: 'same same', replacement: 'other' }] }
    const proposal = JSON.parse((await callTool(ctx.client, 'df_edit_description', edit)).text)
    const denied = await callTool(ctx.client, 'df_edit_description', {
      ...edit,
      revision: proposal.revision,
      confirmationToken: proposal.confirmationToken,
      confirm: true,
    })
    expect(denied.isError).toBe(true)
    expect(denied.text).toContain('sin permisos')
  })

  it('rejects invalid paths and unexpected ADF node kinds', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) =>
        String(input).endsWith('/myself')
          ? Response.json({ accountId: 'owner' })
          : Response.json({ fields: { description: original, assignee: { accountId: 'owner' } } }),
      ),
    )
    for (const operation of [
      { op: 'replaceText', path: [99], text: 'wrong' },
      { op: 'setTaskState', path: [0], state: 'DONE' },
      { op: 'removeNode', path: [99] },
      { op: 'insertNode', path: [0], index: 99, node: { type: 'text', text: 'x' } },
    ]) {
      const result = await callTool(ctx.client, 'df_edit_description', { issueKey: 'TEST-1', operations: [operation] })
      expect(result.isError).toBe(true)
    }
  })

  it('can remove a selected ADF node without changing sibling nodes', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) =>
        String(input).endsWith('/myself')
          ? Response.json({ accountId: 'owner' })
          : Response.json({ fields: { description: original, assignee: { accountId: 'owner' } } }),
      ),
    )
    const result = await callTool(ctx.client, 'df_edit_description', { issueKey: 'TEST-1', operations: [{ op: 'removeNode', path: [1] }] })
    expect(result.isError).toBeFalsy()
    expect(JSON.parse(result.text).after.content).toEqual([original.content[0], ...original.content.slice(2)])
  })

  it('refuses to edit Cloud strings even if they look like Server wiki text', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) =>
        String(input).endsWith('/myself')
          ? Response.json({ accountId: 'owner' })
          : Response.json({ fields: { description: '*bold*', assignee: { accountId: 'owner' } } }),
      ),
    )
    const result = await callTool(ctx.client, 'df_edit_description', {
      issueKey: 'TEST-1',
      operations: [{ op: 'replaceFragment', find: '*bold*', replacement: 'x' }],
    })
    expect(result.isError).toBe(true)
  })

  it.each([null, ''])('reads a null or empty Server description without conflating them', async (description) => {
    vi.spyOn(Storage.prototype, 'resolveProject').mockResolvedValue({
      ...config,
      jiraType: 'server',
      jiraApiVersion: '2',
      jiraAuth: { type: 'server', pat: 'test' },
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ fields: { description } })),
    )
    const result = await callTool(ctx.client, 'df_get_description', { issueKey: 'TEST-1' })
    expect(result.isError).toBeFalsy()
    expect(JSON.parse(result.text)).toMatchObject({ raw: description, text: description })
  })

  it('renders checkboxes and table cells distinctly in the readable view', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ fields: { description: original } })),
    )
    const result = await callTool(ctx.client, 'df_get_description', { issueKey: 'TEST-1' })
    const text = JSON.parse(result.text).text
    expect(text).toContain('[ ] Task')
    expect(text).toContain('Cell')
  })

  it('refuses writes when the issue is reassigned in the final description read', async () => {
    let issueReads = 0
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === 'PUT') throw new Error('unexpected write')
      if (String(input).endsWith('/myself')) return Response.json({ accountId: 'owner' })
      issueReads++
      return Response.json({ fields: { description: original, assignee: { accountId: issueReads < 2 ? 'owner' : 'other' } } })
    })
    vi.stubGlobal('fetch', fetchMock)
    const edit = { issueKey: 'TEST-1', operations: [{ op: 'replaceText', path: [0, 0], text: 'New' }] }
    const proposal = JSON.parse((await callTool(ctx.client, 'df_edit_description', edit)).text)
    const result = await callTool(ctx.client, 'df_edit_description', {
      ...edit,
      revision: proposal.revision,
      confirmationToken: proposal.confirmationToken,
      confirm: true,
    })
    expect(result.isError).toBe(true)
    expect(result.text).toContain('identidad verificable')
    expect(fetchMock.mock.calls.every(([, init]) => init?.method !== 'PUT')).toBe(true)
  })

  it('rejects a stale revision without writing after the description changes', async () => {
    let description: unknown = structuredClone(original)
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === 'PUT') throw new Error('unexpected write')
      if (String(input).endsWith('/myself')) return Response.json({ accountId: 'owner' })
      return Response.json({ fields: { description, assignee: { accountId: 'owner' } } })
    })
    vi.stubGlobal('fetch', fetchMock)
    const edit = { issueKey: 'TEST-1', operations: [{ op: 'replaceText', path: [0, 0], text: 'New' }] }
    const proposal = JSON.parse((await callTool(ctx.client, 'df_edit_description', edit)).text)
    description = { type: 'doc', version: 1, content: [] }
    const result = await callTool(ctx.client, 'df_edit_description', {
      ...edit,
      revision: proposal.revision,
      confirmationToken: proposal.confirmationToken,
      confirm: true,
    })
    expect(result.isError).toBe(true)
    expect(result.text).toContain('Conflicto')
    expect(fetchMock.mock.calls.every(([, init]) => init?.method !== 'PUT')).toBe(true)
  })

  it('rejects edits after assignment changes between preview and confirmation', async () => {
    let owner = 'owner'
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === 'PUT') throw new Error('unexpected write')
      if (String(input).endsWith('/myself')) return Response.json({ accountId: 'owner' })
      return Response.json({ fields: { description: original, assignee: { accountId: owner } } })
    })
    vi.stubGlobal('fetch', fetchMock)
    const edit = { issueKey: 'TEST-1', operations: [{ op: 'replaceText', path: [0, 0], text: 'New' }] }
    const proposal = JSON.parse((await callTool(ctx.client, 'df_edit_description', edit)).text)
    owner = 'other'
    const result = await callTool(ctx.client, 'df_edit_description', {
      ...edit,
      revision: proposal.revision,
      confirmationToken: proposal.confirmationToken,
      confirm: true,
    })
    expect(result.isError).toBe(true)
    expect(result.text).toContain('identidad verificable')
    expect(fetchMock.mock.calls.every(([, init]) => init?.method !== 'PUT')).toBe(true)
  })

  it('rejects malformed or missing descriptions instead of editing them', async () => {
    for (const fields of [
      { assignee: { accountId: 'owner' } },
      { description: null, assignee: { accountId: 'owner' } },
      { description: { type: 'unknown', content: [{ type: 'text', text: 'No' }] }, assignee: { accountId: 'owner' } },
    ]) {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string | URL | Request) =>
          String(input).endsWith('/myself') ? Response.json({ accountId: 'owner' }) : Response.json({ fields }),
        ),
      )
      const result = await callTool(ctx.client, 'df_edit_description', {
        issueKey: 'TEST-1',
        operations: [{ op: 'replaceText', path: [0], text: 'New' }],
      })
      expect(result.isError).toBe(true)
    }
  })

  it('inserts a rich formatted block into an ADF list without replacing siblings', async () => {
    const doc = {
      type: 'doc',
      version: 1,
      content: [
        {
          type: 'bulletList',
          content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'First' }] }] }],
        },
      ],
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) =>
        String(input).endsWith('/myself')
          ? Response.json({ accountId: 'owner' })
          : Response.json({ fields: { description: doc, assignee: { accountId: 'owner' } } }),
      ),
    )
    const node = {
      type: 'listItem',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Second', marks: [{ type: 'em' }] }] }],
    }
    const result = await callTool(ctx.client, 'df_edit_description', {
      issueKey: 'TEST-1',
      operations: [{ op: 'insertNode', path: [0], index: 1, node }],
    })
    expect(result.isError).toBeFalsy()
    expect(JSON.parse(result.text).after.content[0].content).toEqual([doc.content[0].content[0], node])
  })

  it('can change rich text marks without changing the surrounding ADF', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        if (String(input).endsWith('/myself')) return Response.json({ accountId: 'owner' })
        return Response.json({ key: 'TEST-1', fields: { description: original, assignee: { accountId: 'owner' } } })
      }),
    )
    const result = await callTool(ctx.client, 'df_edit_description', {
      issueKey: 'TEST-1',
      operations: [
        { op: 'setMarks', path: [1, 0], marks: [{ type: 'strong' }, { type: 'link', attrs: { href: 'https://other.example.test' } }] },
      ],
    })
    expect(result.isError).toBeFalsy()
    const after = JSON.parse(result.text).after
    expect(after.content[1].content[0].marks).toEqual([{ type: 'strong' }, { type: 'link', attrs: { href: 'https://other.example.test' } }])
    expect(after.content[2]).toEqual(original.content[2])
  })

  it('binds confirmation to the precise previewed change, not only the document revision', async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === 'PUT') throw new Error('unexpected write')
      if (String(input).endsWith('/myself')) return Response.json({ accountId: 'owner' })
      return Response.json({ key: 'TEST-1', fields: { description: original, assignee: { accountId: 'owner' } } })
    })
    vi.stubGlobal('fetch', fetchMock)
    const edit = { issueKey: 'TEST-1', operations: [{ op: 'replaceText', path: [0, 0], text: 'Approved' }] }
    const preview = JSON.parse((await callTool(ctx.client, 'df_edit_description', edit)).text)
    const result = await callTool(ctx.client, 'df_edit_description', {
      ...edit,
      operations: [{ op: 'replaceText', path: [0, 0], text: 'Different' }],
      revision: preview.revision,
      confirmationToken: preview.confirmationToken,
      confirm: true,
    })
    expect(result.isError).toBe(true)
    expect(fetchMock.mock.calls.every(([, init]) => init?.method !== 'PUT')).toBe(true)
  })

  it('rejects missing and ambiguous checklist text and preserves uppercase markers', async () => {
    vi.spyOn(Storage.prototype, 'resolveProject').mockResolvedValue({
      ...config,
      jiraType: 'server',
      jiraApiVersion: '2',
      jiraAuth: { type: 'server', pat: 'test' },
    })
    const description = '[ ] Same\n* [X] Same\n** [X] Unique\n'
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === 'PUT') throw new Error('unexpected write')
      if (String(input).endsWith('/myself')) return Response.json({ name: 'owner' })
      return Response.json({ fields: { description, assignee: { name: 'owner' } } })
    })
    vi.stubGlobal('fetch', fetchMock)
    for (const text of ['Same', 'Missing', ' ', 'Unique\nOther']) {
      const result = await callTool(ctx.client, 'df_edit_description', {
        issueKey: 'TEST-1',
        operations: [{ op: 'setChecklistState', text, state: 'DONE' }],
      })
      expect(result.isError).toBe(true)
    }
    const edit = { issueKey: 'TEST-1', operations: [{ op: 'setChecklistState', text: 'Unique', state: 'DONE' }] }
    expect(JSON.parse((await callTool(ctx.client, 'df_edit_description', edit)).text).after).toBe(description)
    const undone = await callTool(ctx.client, 'df_edit_description', {
      ...edit,
      operations: [{ op: 'setChecklistState', text: 'Unique', state: 'TODO' }],
    })
    expect(JSON.parse(undone.text).after).toBe('[ ] Same\n* [X] Same\n** [ ] Unique\n')
    expect(fetchMock.mock.calls.every(([, init]) => init?.method !== 'PUT')).toBe(true)
  })

  it('blocks checklist confirmation on stale revision or changed assignee and rejects Cloud ADF', async () => {
    vi.spyOn(Storage.prototype, 'resolveProject').mockResolvedValue({
      ...config,
      jiraType: 'server',
      jiraApiVersion: '2',
      jiraAuth: { type: 'server', pat: 'test' },
    })
    let description: unknown = '[ ] Task'
    let assignee = 'owner'
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === 'PUT') throw new Error('unexpected write')
      if (String(input).endsWith('/myself')) return Response.json({ name: 'owner' })
      return Response.json({ fields: { description, assignee: { name: assignee } } })
    })
    vi.stubGlobal('fetch', fetchMock)
    const edit = { issueKey: 'TEST-1', operations: [{ op: 'setChecklistState', text: 'Task', state: 'DONE' }] }
    const proposal = JSON.parse((await callTool(ctx.client, 'df_edit_description', edit)).text)
    description = '[ ] Task\nextra'
    expect(
      (
        await callTool(ctx.client, 'df_edit_description', {
          ...edit,
          revision: proposal.revision,
          confirmationToken: proposal.confirmationToken,
          confirm: true,
        })
      ).isError,
    ).toBe(true)
    description = '[ ] Task'
    assignee = 'other'
    expect(
      (
        await callTool(ctx.client, 'df_edit_description', {
          ...edit,
          revision: proposal.revision,
          confirmationToken: proposal.confirmationToken,
          confirm: true,
        })
      ).isError,
    ).toBe(true)
    vi.spyOn(Storage.prototype, 'resolveProject').mockResolvedValue(config)
    description = original
    assignee = 'owner'
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) =>
        String(input).endsWith('/myself')
          ? Response.json({ accountId: 'owner' })
          : Response.json({ fields: { description, assignee: { accountId: 'owner' } } }),
      ),
    )
    const cloud = await callTool(ctx.client, 'df_edit_description', edit)
    expect(cloud.isError).toBe(true)
    expect(cloud.text).toContain('requiere descripcion Server')
    expect(fetchMock.mock.calls.every(([, init]) => init?.method !== 'PUT')).toBe(true)
  })

  it('previews and confirms a textual Server checklist state without altering wiki syntax', async () => {
    vi.spyOn(Storage.prototype, 'resolveProject').mockResolvedValue({
      ...config,
      jiraType: 'server',
      jiraApiVersion: '2',
      jiraAuth: { type: 'server', pat: 'test' },
    })
    let description = 'h2. Heading\r\n* [ ] Review [link|https://example.test]  \r\n||A||B||\r\n'
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith('/myself')) return Response.json({ name: 'owner' })
      if (init?.method === 'PUT') {
        description = JSON.parse(String(init.body)).fields.description
        return new Response(null, { status: 204 })
      }
      return Response.json({ fields: { description, assignee: { name: 'owner' } } })
    })
    vi.stubGlobal('fetch', fetchMock)
    const edit = {
      issueKey: 'TEST-1',
      operations: [{ op: 'setChecklistState', text: 'Review [link|https://example.test]', state: 'DONE' }],
    }
    const preview = await callTool(ctx.client, 'df_edit_description', edit)
    expect(preview.isError).toBeFalsy()
    const proposal = JSON.parse(preview.text)
    expect(proposal.after).toBe('h2. Heading\r\n* [x] Review [link|https://example.test]  \r\n||A||B||\r\n')
    expect(fetchMock.mock.calls.every(([, init]) => init?.method !== 'PUT')).toBe(true)
    expect(
      (
        await callTool(ctx.client, 'df_edit_description', {
          ...edit,
          revision: proposal.revision,
          confirmationToken: proposal.confirmationToken,
          confirm: true,
        })
      ).isError,
    ).toBeFalsy()
    expect(description).toEqual(proposal.after)
  })

  it('replaces an exact unique fragment of Server wiki markup and preserves everything else', async () => {
    vi.spyOn(Storage.prototype, 'resolveProject').mockResolvedValue({
      ...config,
      jiraType: 'server',
      jiraApiVersion: '2',
      jiraAuth: { type: 'server', pat: 'test' },
    })
    let description: unknown = 'h2. Heading\r\n*bold* [link|https://example.test]\r\n* item\r\n'
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input).endsWith('/myself')) return Response.json({ name: 'owner' })
        if (init?.method === 'PUT') {
          description = JSON.parse(String(init.body)).fields.description
          return new Response(null, { status: 204 })
        }
        return Response.json({ key: 'TEST-1', fields: { description, assignee: { name: 'owner' } } })
      }),
    )
    const edit = { issueKey: 'TEST-1', operations: [{ op: 'replaceFragment', find: '*bold*', replacement: '*new bold*' }] }
    const preview = await callTool(ctx.client, 'df_edit_description', edit)
    expect(preview.isError).toBeFalsy()
    const proposal = JSON.parse(preview.text)
    expect(proposal.after).toBe('h2. Heading\r\n*new bold* [link|https://example.test]\r\n* item\r\n')
    expect(
      (
        await callTool(ctx.client, 'df_edit_description', {
          ...edit,
          revision: proposal.revision,
          confirmationToken: proposal.confirmationToken,
          confirm: true,
        })
      ).isError,
    ).toBeFalsy()
    expect(description).toEqual(proposal.after)
  })

  it('previews and confirms a checkbox state change while preserving local IDs', async () => {
    let description: unknown = structuredClone(original)
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input).endsWith('/myself')) return Response.json({ accountId: 'owner' })
        if (init?.method === 'PUT') {
          description = JSON.parse(String(init.body)).fields.description
          return new Response(null, { status: 204 })
        }
        return Response.json({ key: 'TEST-1', fields: { description, assignee: { accountId: 'owner' } } })
      }),
    )
    const edit = { issueKey: 'TEST-1', operations: [{ op: 'setTaskState', path: [3, 0], state: 'DONE' }] }
    const preview = await callTool(ctx.client, 'df_edit_description', edit)
    expect(preview.isError).toBeFalsy()
    const proposal = JSON.parse(preview.text)
    expect(proposal.after.content[3].content[0].attrs).toEqual({ localId: 'task-1', state: 'DONE' })
    expect(
      (
        await callTool(ctx.client, 'df_edit_description', {
          ...edit,
          revision: proposal.revision,
          confirmationToken: proposal.confirmationToken,
          confirm: true,
        })
      ).isError,
    ).toBeFalsy()
    expect(description).toEqual(proposal.after)
  })

  it('previews and confirms a targeted text change without losing unrelated ADF', async () => {
    let description: unknown = structuredClone(original)
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith('/myself')) return Response.json({ accountId: 'owner' })
      if (init?.method === 'PUT') {
        description = JSON.parse(String(init.body)).fields.description
        return new Response(null, { status: 204 })
      }
      return Response.json({ key: 'TEST-1', fields: { description, assignee: { accountId: 'owner' } } })
    })
    vi.stubGlobal('fetch', fetchMock)
    const edit = { issueKey: 'TEST-1', operations: [{ op: 'replaceText', path: [0, 0], text: 'New title' }] }
    const preview = await callTool(ctx.client, 'df_edit_description', edit)
    expect(preview.isError).toBeFalsy()
    const proposed = JSON.parse(preview.text)
    expect(proposed.preview).toBe(true)
    const expected = structuredClone(original)
    ;(expected.content[0].content![0] as { text: string }).text = 'New title'
    expect(proposed.after).toEqual(expected)
    expect(fetchMock.mock.calls.every(([, init]) => init?.method !== 'PUT')).toBe(true)
    const saved = await callTool(ctx.client, 'df_edit_description', {
      ...edit,
      confirm: true,
      revision: proposed.revision,
      confirmationToken: proposed.confirmationToken,
    })
    expect(saved.isError).toBeFalsy()
    expect(description).toEqual(expected)
  })

  it('reads the complete ADF and a readable view without modifying Jira', async () => {
    const fetchMock = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      if (init?.method !== 'GET') throw new Error('unexpected write')
      return Response.json({ key: 'TEST-1', fields: { description: original } })
    })
    vi.stubGlobal('fetch', fetchMock)
    const result = await callTool(ctx.client, 'df_get_description', { issueKey: 'TEST-1' })
    expect(result.isError).toBeFalsy()
    const value = JSON.parse(result.text)
    expect(value.raw).toEqual(original)
    expect(value.text).toContain('Title')
    expect(value.text).toContain('Task')
    expect(value.revision).toMatch(/^[a-f0-9]{64}$/)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
