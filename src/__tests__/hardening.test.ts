import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Storage } from '../lib/storage.js'
import { JiraClient } from '../lib/jira/client.js'
import { createTestClient, callTool, type TestContext } from './helpers.js'
import type { ProjectConfig } from '../lib/types.js'

const posix = process.platform !== 'win32'

function project(dir: string): ProjectConfig {
  return {
    name: 'p',
    paths: [dir],
    baseBranch: 'main',
    jiraUrl: 'https://jira.example.test',
    jiraType: 'cloud',
    jiraApiVersion: '3',
    jiraProjectKey: 'TT',
    jiraAuth: { type: 'cloud', email: 'a@b.c', apiToken: 'secret' },
    gitProvider: 'github',
    gitAuth: { token: 'gh' },
    repoOwner: 'o',
    repoName: 'r',
    createdAt: '',
    updatedAt: '',
  }
}

type Route = { url: RegExp; body?: unknown; status?: number; delayMs?: number }
function mockFetch(routes: Route[]) {
  const calls: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      calls.push(url)
      const r = routes.find((x) => x.url.test(url))
      if (!r) throw new Error(`unmocked ${url}`)
      if (r.delayMs) {
        if (init.signal?.aborted) throw new DOMException('timed out', 'TimeoutError')
        await new Promise((resolve) => setTimeout(resolve, r.delayMs))
      }
      const text = r.body === undefined ? '' : JSON.stringify(r.body)
      const status = r.status ?? 200
      return { ok: status < 400, status, headers: new Headers(), text: async () => text, json: async () => JSON.parse(text || 'null') }
    }),
  )
  return calls
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('storage hardening', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'df-hard-'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it.runIf(posix)('data dir is owner-only and credential files are 0600', async () => {
    const base = join(dir, 'store')
    const storage = new Storage(base)
    await storage.saveProject(project(dir))
    await storage.setConfig('x', 1)
    expect(statSync(base).mode & 0o777).toBe(0o700)
    expect(statSync(join(base, 'projects', 'p.json')).mode & 0o777).toBe(0o600)
    expect(statSync(join(base, 'config.json')).mode & 0o777).toBe(0o600)
  })

  it.runIf(posix)('tightens existing project files copied with open permissions', async () => {
    const { mkdirSync, writeFileSync, chmodSync } = await import('node:fs')
    mkdirSync(join(dir, 'projects'), { recursive: true })
    writeFileSync(join(dir, 'projects', 'old.json'), JSON.stringify(project(dir)))
    chmodSync(join(dir, 'projects', 'old.json'), 0o644)
    await new Storage(dir).listFlows()
    expect(statSync(join(dir, 'projects', 'old.json')).mode & 0o777).toBe(0o600)
  })

  it('flows are written atomically (no temp leftovers, valid content)', async () => {
    const storage = new Storage(dir)
    await Promise.all(
      Array.from({ length: 20 }, (_, i) => storage.saveFlow({ name: 'concurrent', trigger: `t${i}`, steps: [{ tool: 'df_status' }] })),
    )
    expect(readdirSync(join(dir, 'flows')).filter((f) => f.startsWith('.tmp-'))).toEqual([])
    const flow = await storage.getFlow('concurrent')
    expect(flow?.trigger).toMatch(/^t\d+$/)
  })
})

describe('df_issues truncation', () => {
  let ctx: TestContext
  beforeEach(async () => {
    ctx = await createTestClient()
    await new Storage(ctx.tempDir).saveProject(project(ctx.tempDir))
    await callTool(ctx.client, 'df_project_switch', { name: 'p' })
  })
  afterEach(() => ctx.cleanup())

  const issues = (n: number) => ({
    issues: Array.from({ length: n }, (_, i) => ({
      key: `TT-${i + 1}`,
      fields: { summary: 's', status: { name: 'To Do', id: '1' }, priority: { name: 'M', id: '3' }, updated: '', created: '' },
    })),
  })

  it('says when there are more issues than shown', async () => {
    const calls = mockFetch([{ url: /search\/jql/, body: issues(4) }])
    const r = await ctx.client.callTool({ name: 'df_issues', arguments: { limit: 3 } })
    const content = r.content as Array<{ text: string }>
    expect(JSON.parse(content[0].text)).toHaveLength(3)
    expect(content[1].text).toContain('mas de 3')
    expect(new URL(calls[0]).searchParams.get('maxResults')).toBe('4')
  })

  it('no notice when everything fits', async () => {
    mockFetch([{ url: /search\/jql/, body: issues(2) }])
    const r = await ctx.client.callTool({ name: 'df_issues', arguments: {} })
    expect(r.content as unknown[]).toHaveLength(1)
  })
})

describe('Jira client', () => {
  it('regular calls time out at 30 s with an accurate message', async () => {
    const spy = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => AbortSignal.abort())
    mockFetch([{ url: /myself/, delayMs: 60_000 }])
    await expect(new JiraClient(project('/x')).getCurrentUser()).rejects.toThrow('timeout 30s')
    expect(spy).toHaveBeenCalledWith(30_000)
    spy.mockRestore()
  })

  it('finds when the issue entered its status even beyond the first 100 changelog entries', async () => {
    const histories = (from: number, n: number, statusAt?: number) =>
      Array.from({ length: n }, (_, i) => ({
        created: new Date(Date.UTC(2026, 0, 1) + (from + i) * 60_000).toISOString(),
        items: [{ field: from + i === statusAt ? 'status' : 'labels', to: from + i === statusAt ? '10' : 'x' }],
      }))
    const calls = mockFetch([
      // embedded changelog only has the first (oldest) 100 entries, without the status change
      {
        url: /expand=changelog/,
        body: { fields: { status: { id: '10', name: 'Demo' }, attachment: [] }, changelog: { histories: histories(0, 100) } },
      },
      { url: /changelog\?startAt=0&maxResults=1$/, body: { total: 250, values: [] } },
      { url: /changelog\?startAt=150&maxResults=100$/, body: { values: histories(150, 100) } },
      { url: /changelog\?startAt=50&maxResults=100$/, body: { values: histories(50, 100, 120) } },
    ])
    const state = await new JiraClient(project('/x')).getStatusAndAttachments('TT-1')
    expect(state.enteredStatusAt).toBe(new Date(Date.UTC(2026, 0, 1) + 120 * 60_000).toISOString())
    expect(calls.filter((c) => /changelog\?/.test(c))).toHaveLength(3)
  })
})
