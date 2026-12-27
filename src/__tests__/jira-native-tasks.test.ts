import { afterEach, describe, expect, it, vi } from 'vitest'
import { markdownDescription } from '../lib/jira/markdown-description.js'
import { JiraClient } from '../lib/jira/client.js'
import { createTestClient, callTool } from './helpers.js'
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
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})
describe('native action items MCP', () => {
  it('previews counts, confirms native ADF and reads back task semantics', async () => {
    const ctx = await createTestClient()
    vi.spyOn(Storage.prototype, 'resolveProject').mockResolvedValue(config)
    let raw: unknown = null
    let owner = 'owner'
    const writes: unknown[] = []
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      if (String(input).endsWith('/myself')) return Response.json({ accountId: 'owner' })
      if (init?.method === 'PUT') {
        raw = JSON.parse(String(init.body)).fields.description
        writes.push(raw)
        return new Response(null, { status: 204 })
      }
      return Response.json({ key: 'TEST-1', fields: { assignee: { accountId: owner }, description: raw } })
    })
    vi.stubGlobal('fetch', fetchMock)
    try {
      const args = { issueKey: 'TEST-1', description: '# Plan\n[] Visit https://example.invalid\n[x] Done', format: 'markdown' }
      const preview = await callTool(ctx.client, 'df_update_description', args)
      expect(preview.isError).toBeFalsy()
      expect(JSON.parse(preview.text)).toMatchObject({ tasks: { total: 2, done: 1 } })
      expect(preview.text).toContain('empirico')
      expect(writes).toHaveLength(0)
      expect((await callTool(ctx.client, 'df_update_description', { ...args, confirm: true })).isError).toBeFalsy()
      expect(writes).toHaveLength(1)
      expect(raw).toMatchObject({
        type: 'doc',
        content: [
          { type: 'heading' },
          {
            type: 'taskList',
            content: [
              { type: 'taskItem', attrs: { state: 'TODO' } },
              { type: 'taskItem', attrs: { state: 'DONE' } },
            ],
          },
        ],
      })
      const issue = await callTool(ctx.client, 'df_issue', { issueKey: 'TEST-1' })
      expect(JSON.parse(issue.text).description).toContain('[ ] Visit https://example.invalid')
      expect(JSON.parse(issue.text).description).toContain('[x] Done')
      const semantic = (value: unknown) => JSON.parse(JSON.stringify(value, (key, entry) => (key === 'localId' ? undefined : entry)))
      expect(semantic(raw)).toEqual(semantic(JSON.parse(preview.text).adf))
      expect(raw).not.toEqual(JSON.parse(preview.text).adf)
      owner = 'another-user'
      expect((await callTool(ctx.client, 'df_update_description', { ...args, confirm: true })).isError).toBe(true)
      expect(writes).toHaveLength(1)
    } finally {
      await ctx.cleanup()
    }
  })
  it('rejects markdown tasks on configured API v2 without PUT, regardless of URL', async () => {
    const ctx = await createTestClient()
    vi.spyOn(Storage.prototype, 'resolveProject').mockResolvedValue({
      ...config,
      jiraUrl: 'https://custom.atlassian.net',
      jiraApiVersion: '2',
      jiraType: 'server',
    })
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      if (init?.method === 'PUT') throw new Error('must not PUT')
      return String(input).endsWith('/myself')
        ? Response.json({ name: 'owner' })
        : Response.json({ fields: { assignee: { name: 'owner' } } })
    })
    vi.stubGlobal('fetch', fetchMock)
    try {
      for (const confirm of [false, true]) {
        const result = await callTool(ctx.client, 'df_update_description', {
          issueKey: 'TEST-1',
          description: '[] Task',
          format: 'markdown',
          confirm,
        })
        expect(result.isError).toBe(true)
        expect(result.text).toContain('API v3')
      }
      expect(fetchMock.mock.calls.every(([, init]) => init?.method !== 'PUT')).toBe(true)
    } finally {
      await ctx.cleanup()
    }
  })
})
describe('native action items parser', () => {
  it('renders headings, ordered starts and link/card URLs without dropping targets', () => {
    const client = new JiraClient(config)
    expect(
      client.readableDescription({
        type: 'doc',
        content: [
          { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Plan' }] },
          {
            type: 'orderedList',
            attrs: { order: 3 },
            content: [
              {
                type: 'listItem',
                content: [
                  {
                    type: 'paragraph',
                    content: [
                      { type: 'text', text: 'Docs', marks: [{ type: 'link', attrs: { href: 'https://docs.invalid' } }] },
                      { type: 'inlineCard', attrs: { url: 'https://card.invalid' } },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      }),
    ).toBe('## Plan\n3. Docs (https://docs.invalid)https://card.invalid\n')
  })
  it('does not interpret task shortcuts inside fenced code or nested indentation', () => {
    const parsed = markdownDescription('```md\n[] literal\n```\n  [] nested\n[] real')
    expect(parsed.tasks).toEqual({ total: 1, done: 0 })
    expect(parsed.adf.content.slice(0, 4).map((n) => n.content![0].text)).toEqual(['```md', '[] literal', '```', '  [] nested'])
  })
  it('groups task shortcuts with inline content, states, unique UUIDs and preserves blank lines', () => {
    const parsed = markdownDescription(
      '# Heading\n\n[] First\n[ ] Second\n[x] Third\n- [X] Fourth\n\n- bullet\n3. ordered\nunsupported **literal**\n',
    )
    expect(parsed.tasks).toEqual({ total: 4, done: 2 })
    expect(parsed.adf.content.map((n) => n.type)).toEqual([
      'heading',
      'paragraph',
      'taskList',
      'paragraph',
      'bulletList',
      'orderedList',
      'paragraph',
      'paragraph',
    ])
    const list = parsed.adf.content[2]
    expect(list.content!.map((n) => n.attrs!.state)).toEqual(['TODO', 'TODO', 'DONE', 'DONE'])
    expect(list.content![0].content).toEqual([{ type: 'text', text: 'First' }])
    const ids = [list.attrs!.localId, ...list.content!.map((n) => n.attrs!.localId)]
    expect(new Set(ids).size).toBe(5)
    for (const id of ids) expect(id).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/)
    expect(markdownDescription('[] First').adf.content[0].attrs!.localId).not.toBe(list.attrs!.localId)
    expect(parsed.adf.content[6].content![0].text).toBe('unsupported **literal**')
  })
})
