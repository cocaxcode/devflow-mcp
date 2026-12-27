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

describe('df_update_description MCP', () => {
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

  it('previews replacement for an issue assigned to the current Cloud account without writing', async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (init?.method !== 'GET') throw new Error('unexpected write')
      if (url.endsWith('/myself')) return Response.json({ accountId: 'owner', displayName: 'Owner' })
      if (url.endsWith('/issue/TEST-1'))
        return Response.json({ key: 'TEST-1', fields: { assignee: { accountId: 'owner', displayName: 'Owner' } } })
      throw new Error(`unexpected URL ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)
    const result = await callTool(ctx.client, 'df_update_description', { issueKey: 'TEST-1', description: 'First\nSecond' })
    expect(result.isError).toBeFalsy()
    expect(JSON.parse(result.text)).toMatchObject({ preview: true, issueKey: 'TEST-1', description: 'First\nSecond' })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('writes a multiline Cloud description as ADF only when confirmed', async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/myself')) return Response.json({ accountId: 'owner', displayName: 'Owner' })
      if (url.endsWith('/issue/TEST-1') && init?.method === 'GET')
        return Response.json({ key: 'TEST-1', fields: { assignee: { accountId: 'owner', displayName: 'Owner' } } })
      if (url.endsWith('/issue/TEST-1') && init?.method === 'PUT') return new Response(null, { status: 204 })
      throw new Error(`unexpected request ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)
    const result = await callTool(ctx.client, 'df_update_description', {
      issueKey: 'TEST-1',
      description: 'First\n\nSecond\n',
      confirm: true,
    })
    expect(result.isError).toBeFalsy()
    expect(JSON.parse(result.text)).toMatchObject({ success: true, issueKey: 'TEST-1' })
    const put = fetchMock.mock.calls.find(([, init]) => init?.method === 'PUT')
    expect(put).toBeDefined()
    expect(JSON.parse(String(put![1]?.body))).toEqual({
      fields: {
        description: {
          type: 'doc',
          version: 1,
          content: [
            { type: 'paragraph', content: [{ type: 'text', text: 'First' }] },
            { type: 'paragraph', content: [] },
            { type: 'paragraph', content: [{ type: 'text', text: 'Second' }] },
            { type: 'paragraph', content: [] },
          ],
        },
      },
    })
  })

  it('uses the Server username for ownership and writes exact multiline text to v2', async () => {
    vi.spyOn(Storage.prototype, 'resolveProject').mockRestore()
    vi.spyOn(Storage.prototype, 'resolveProject').mockResolvedValue({
      ...config,
      jiraType: 'server',
      jiraApiVersion: '2',
      jiraAuth: { type: 'server', pat: 'test' },
    })
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/rest/api/2/myself')) return Response.json({ name: 'owner', displayName: 'Owner' })
      if (url.endsWith('/rest/api/2/issue/TEST-1') && init?.method === 'GET')
        return Response.json({ key: 'TEST-1', fields: { assignee: { name: 'owner', displayName: 'Owner' } } })
      if (url.endsWith('/rest/api/2/issue/TEST-1') && init?.method === 'PUT') return new Response(null, { status: 204 })
      throw new Error(`unexpected request ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)
    const description = 'First\r\n\r\nSecond\n'
    const result = await callTool(ctx.client, 'df_update_description', { issueKey: 'TEST-1', description, confirm: true })
    expect(result.isError).toBeFalsy()
    expect(JSON.parse(result.text)).toMatchObject({ success: true })
    const put = fetchMock.mock.calls.find(([, init]) => init?.method === 'PUT')
    expect(JSON.parse(String(put?.[1]?.body))).toEqual({ fields: { description } })
  })

  it.each([
    { label: 'other user', assignee: { accountId: 'other', displayName: 'Owner' }, current: { accountId: 'owner', displayName: 'Owner' } },
    { label: 'unassigned', assignee: null, current: { accountId: 'owner', displayName: 'Owner' } },
    { label: 'missing assignee identity', assignee: { displayName: 'Owner' }, current: { accountId: 'owner', displayName: 'Owner' } },
    { label: 'missing current identity', assignee: { accountId: 'owner', displayName: 'Owner' }, current: { displayName: 'Owner' } },
    { label: 'both identities missing', assignee: { displayName: 'Owner' }, current: { displayName: 'Owner' } },
    { label: 'empty identities', assignee: { accountId: ' ', displayName: 'Owner' }, current: { accountId: ' ', displayName: 'Owner' } },
    {
      label: 'Cloud must not use Server name',
      assignee: { name: 'owner', displayName: 'Owner' },
      current: { name: 'owner', displayName: 'Owner' },
    },
  ])('blocks $label even if the configurable ownership rule is disabled', async ({ assignee, current }) => {
    const rules = vi.spyOn(Storage.prototype, 'getActiveRules').mockResolvedValue([])
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (init?.method !== 'GET') throw new Error('unexpected write')
      if (url.endsWith('/myself')) return Response.json(current)
      if (url.endsWith('/issue/TEST-1')) return Response.json({ key: 'TEST-1', fields: { assignee } })
      throw new Error(`unexpected URL ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)
    for (const confirm of [false, true]) {
      const result = await callTool(ctx.client, 'df_update_description', { issueKey: 'TEST-1', description: 'text', confirm })
      expect(result.isError).toBe(true)
      expect(result.text).toContain('identidad verificable')
    }
    expect(fetchMock.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true)
    expect(rules).not.toHaveBeenCalled()
  })

  it('blocks Server ownership if only accountId or displayName is present', async () => {
    vi.spyOn(Storage.prototype, 'resolveProject').mockResolvedValue({
      ...config,
      jiraType: 'server',
      jiraApiVersion: '2',
      jiraAuth: { type: 'server', pat: 'test' },
    })
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (init?.method !== 'GET') throw new Error('unexpected write')
      if (String(input).endsWith('/myself')) return Response.json({ accountId: 'owner', displayName: 'Owner' })
      return Response.json({ key: 'TEST-1', fields: { assignee: { accountId: 'owner', displayName: 'Owner' } } })
    })
    vi.stubGlobal('fetch', fetchMock)
    const result = await callTool(ctx.client, 'df_update_description', { issueKey: 'TEST-1', description: 'text', confirm: true })
    expect(result.isError).toBe(true)
    expect(fetchMock.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true)
  })

  it('rejects invalid keys before contacting Jira', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const result = await callTool(ctx.client, 'df_update_description', { issueKey: '../BAD', description: 'text', confirm: true })
    expect(result.isError).toBe(true)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('can be used in a flow playbook', async () => {
    const result = await callTool(ctx.client, 'df_flow_create', {
      name: 'edit-description',
      trigger: 'edit description',
      steps: [{ tool: 'df_update_description' }],
    })
    expect(result.isError).toBeFalsy()
  })

  it('checks ownership again on confirmation after a successful preview', async () => {
    let owner = 'owner'
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (init?.method !== 'GET') throw new Error('unexpected write')
      if (String(input).endsWith('/myself')) return Response.json({ accountId: 'owner', displayName: 'Owner' })
      return Response.json({ key: 'TEST-1', fields: { assignee: { accountId: owner, displayName: 'Owner' } } })
    })
    vi.stubGlobal('fetch', fetchMock)
    const args = { issueKey: 'TEST-1', description: 'text' }
    expect((await callTool(ctx.client, 'df_update_description', args)).isError).toBeFalsy()
    owner = 'someone-else'
    expect((await callTool(ctx.client, 'df_update_description', { ...args, confirm: true })).isError).toBe(true)
    expect(fetchMock.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true)
  })

  it('blocks when Jira cannot provide the current user', async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (init?.method !== 'GET') throw new Error('unexpected write')
      if (String(input).endsWith('/myself')) return new Response(null, { status: 403 })
      return Response.json({ key: 'TEST-1', fields: { assignee: { accountId: 'owner', displayName: 'Owner' } } })
    })
    vi.stubGlobal('fetch', fetchMock)
    const result = await callTool(ctx.client, 'df_update_description', { issueKey: 'TEST-1', description: 'text', confirm: true })
    expect(result.isError).toBe(true)
    expect(fetchMock.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true)
  })

  it('reports an error if Jira rejects the update', async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith('/myself')) return Response.json({ accountId: 'owner', displayName: 'Owner' })
      if (init?.method === 'PUT') return new Response(null, { status: 403 })
      return Response.json({ key: 'TEST-1', fields: { assignee: { accountId: 'owner', displayName: 'Owner' } } })
    })
    vi.stubGlobal('fetch', fetchMock)
    const result = await callTool(ctx.client, 'df_update_description', { issueKey: 'TEST-1', description: 'text', confirm: true })
    expect(result.isError).toBe(true)
  })
})
