import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { Storage } from '../lib/storage.js'
import { DEFAULT_RULES } from '../lib/types.js'
import { createTestClient, callTool, type TestContext } from './helpers.js'
import type { ProjectConfig } from '../lib/types.js'

type Route = { method?: string; url: RegExp; status?: number; body?: unknown }
function mockFetch(routes: Route[]) {
  const calls: Array<{ method: string; url: string }> = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = (init.method ?? 'GET').toUpperCase()
      calls.push({ method, url })
      const route = routes.find((r) => (!r.method || r.method === method) && r.url.test(url))
      if (!route) throw new Error(`unmocked ${method} ${url}`)
      const status = route.status ?? 200
      const text = route.body === undefined ? '' : JSON.stringify(route.body)
      return { ok: status < 400, status, headers: new Headers(), text: async () => text, json: async () => JSON.parse(text || 'null') }
    }),
  )
  return calls
}

let ctx: TestContext
let repo: string
const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()

async function setup(overrides: Partial<ProjectConfig> = {}) {
  await new Storage(ctx.tempDir).saveProject({
    name: 'test',
    paths: [repo],
    baseBranch: 'main',
    jiraUrl: 'https://jira.example.test',
    jiraType: 'cloud',
    jiraApiVersion: '3',
    jiraProjectKey: 'TT',
    jiraAuth: { type: 'cloud', email: 'a@b.c', apiToken: 'tok' },
    gitProvider: 'github',
    gitAuth: { token: 'gh' },
    repoOwner: 'o',
    repoName: 'r',
    createdAt: '',
    updatedAt: '',
    ruleOverrides: { 'only-own-issues': false },
    ...overrides,
  })
  await callTool(ctx.client, 'df_project_switch', { name: 'test' })
}

beforeEach(async () => {
  ctx = await createTestClient()
  repo = join(ctx.tempDir, 'repo')
  mkdirSync(repo)
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 't@t.t')
  git('config', 'user.name', 'T')
  git('commit', '--allow-empty', '-m', 'init')
})
afterEach(async () => {
  vi.unstubAllGlobals()
  await ctx.cleanup()
})

const NEW = ['no-close-directives', 'pr-target-main', 'require-column-evidence']

describe('new behaviours are built-in rules', () => {
  it('are listed as builtin rules with their default action', async () => {
    const list = JSON.parse((await callTool(ctx.client, 'df_rule_list')).text) as Array<{
      name: string
      action: string
      enforcement: string
    }>
    for (const name of NEW) expect(list.find((r) => r.name === name)?.enforcement, name).toBe('builtin')
    expect(list.find((r) => r.name === 'pr-target-main')?.action).toBe('warn')
    expect(list).toHaveLength(DEFAULT_RULES.length)
  })

  it('existing installs receive the new rules once; a deleted one is not recreated', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'df-rules-'))
    try {
      mkdirSync(join(dir, 'rules'))
      for (const r of ['no-merge-to-base', 'only-own-issues'])
        writeFileSync(join(dir, 'rules', `${r}.json`), JSON.stringify(DEFAULT_RULES.find((x) => x.name === r)))
      writeFileSync(join(dir, 'config.json'), JSON.stringify({ defaultRulesSeeded: true }))
      const names = (await new Storage(dir).listRules()).map((r) => r.name).sort()
      // user-deleted v1 rules stay deleted, the 3 new ones arrive
      expect(names).toEqual(['no-close-directives', 'no-merge-to-base', 'only-own-issues', 'pr-target-main', 'require-column-evidence'])
      await new Storage(dir).deleteRule('pr-target-main')
      expect(readdirSync(join(dir, 'rules'))).not.toContain('pr-target-main.json')
      expect((await new Storage(dir).listRules()).map((r) => r.name)).not.toContain('pr-target-main')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('df_rule_list shows effective rules of the project', () => {
  it('includes project rules and applies project overrides', async () => {
    await setup()
    await callTool(ctx.client, 'df_rule_project_add', {
      name: 'solo-guia',
      description: 'Comentar en castellano',
      scope: 'jira',
      action: 'warn',
    })
    await callTool(ctx.client, 'df_rule_project_override', { ruleName: 'no-merge-to-base', enabled: false })
    const list = JSON.parse((await callTool(ctx.client, 'df_rule_list')).text) as Array<Record<string, unknown>>
    expect(list.find((r) => r.name === 'solo-guia')).toMatchObject({ level: 'project', enforcement: 'advisory', enabled: true })
    expect(list.find((r) => r.name === 'no-merge-to-base')).toMatchObject({
      level: 'global',
      enabled: false,
      globalEnabled: true,
      projectOverride: false,
    })
    expect(list.find((r) => r.name === 'no-close-issues')).toMatchObject({ level: 'global', enabled: true })
    expect(list.find((r) => r.name === 'no-close-issues')).not.toHaveProperty('projectOverride')
  })
})

describe('no-close-directives', () => {
  beforeEach(async () => {
    await setup()
    git('switch', '-q', '-c', 'feat/TT-1-x')
    writeFileSync(join(repo, 'a'), 'a')
  })
  it('blocks by default', async () => {
    const r = await callTool(ctx.client, 'df_commit', { message: 'listo #done', all: true, confirm: true })
    expect(r.isError).toBe(true)
    expect(r.text).toContain("regla 'no-close-directives'")
  })
  it('warn lets it through with a warning', async () => {
    await callTool(ctx.client, 'df_rule_update', { name: 'no-close-directives', action: 'warn' })
    const r = JSON.parse((await callTool(ctx.client, 'df_commit', { message: 'listo #done', all: true, confirm: true })).text)
    expect(r.success).toBe(true)
    expect(r.warnings[0]).toContain('no-close-directives')
  })
  it('can be disabled for one project only', async () => {
    await callTool(ctx.client, 'df_rule_project_override', { ruleName: 'no-close-directives', enabled: false })
    const r = JSON.parse((await callTool(ctx.client, 'df_commit', { message: 'Closes TT-1', all: true, confirm: true })).text)
    expect(r.success).toBe(true)
    expect(r.warnings).toBeUndefined()
  })
  it('applies to df_pr_comment too (scope all)', async () => {
    const r = await callTool(ctx.client, 'df_pr_comment', { url: 'https://gh/pr/1', template: '{url} closes TT-1' })
    expect(r.isError).toBe(true)
    expect(r.text).toContain('no-close-directives')
  })
})

describe('pr-target-main', () => {
  beforeEach(async () => {
    await setup()
    const bare = join(ctx.tempDir, 'remote.git')
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare])
    git('remote', 'add', 'origin', bare)
    git('push', '-q', 'origin', 'main', 'main:develop')
    git('switch', '-q', '--no-track', '-c', 'feat/TT-2-x')
    git('commit', '--allow-empty', '-m', 'w')
    git('push', '-q', 'origin', 'feat/TT-2-x')
    git('fetch', '-q', 'origin')
    mockFetch([{ method: 'GET', url: /pulls\?/, body: [] }])
  })
  it('warns (default) when the target is not main/master', async () => {
    const p = JSON.parse((await callTool(ctx.client, 'df_pr', { title: 'X', base: 'develop' })).text)
    expect(p.warnings[0]).toContain('pr-target-main')
    const m = JSON.parse((await callTool(ctx.client, 'df_pr', { title: 'X' })).text)
    expect(m.base).toBe('main')
    expect(m.warnings).toBeUndefined()
  })
  it('blocks when the user sets it to block', async () => {
    await callTool(ctx.client, 'df_rule_update', { name: 'pr-target-main', action: 'block' })
    const r = await callTool(ctx.client, 'df_pr', { title: 'X', base: 'develop' })
    expect(r.isError).toBe(true)
  })
})

describe('require-column-evidence', () => {
  const statuses = [
    { id: '10', name: 'Demo' },
    { id: '11', name: 'Review' },
  ]
  const routes: Route[] = [
    { url: /agile\/1\.0\/board\?projectKeyOrId=TT/, body: { values: [{ id: 7, name: 'Dev', type: 'kanban' }] } },
    {
      url: /board\/7\/configuration/,
      body: {
        columnConfig: {
          columns: [
            { name: 'Demo', statuses: [{ id: '10' }] },
            { name: 'Review', statuses: [{ id: '11' }] },
          ],
        },
      },
    },
    { url: /\/rest\/api\/3\/status$/, body: statuses },
    {
      url: /expand=changelog/,
      body: {
        fields: { status: { id: '10', name: 'Demo' }, attachment: [] },
        changelog: { histories: [{ created: '2026-02-01T10:00:00.000+0100', items: [{ field: 'status', to: '10' }] }] },
      },
    },
    {
      method: 'GET',
      url: /transitions$/,
      body: { transitions: [{ id: '5', name: 'A review', to: { id: '11', name: 'Review', statusCategory: { key: 'indeterminate' } } }] },
    },
    { method: 'POST', url: /transitions$/ },
  ]
  const boards = [{ boardId: 7, name: 'Dev', columns: [{ column: 'Demo', requiresEvidence: true }] }]

  it('blocks by default, warns when set to warn, and is ignored when disabled for the project', async () => {
    await setup({ boards })
    mockFetch(routes)
    const blocked = await callTool(ctx.client, 'df_transition', { issueKey: 'TT-1', transitionId: '5', confirm: true })
    expect(blocked.isError).toBe(true)
    expect(blocked.text).toContain("regla 'require-column-evidence'")

    await callTool(ctx.client, 'df_rule_update', { name: 'require-column-evidence', action: 'warn' })
    const warned = JSON.parse((await callTool(ctx.client, 'df_transition', { issueKey: 'TT-1', transitionId: '5', confirm: true })).text)
    expect(warned.success).toBe(true)
    expect(warned.warnings[0]).toContain('require-column-evidence')

    await callTool(ctx.client, 'df_rule_update', { name: 'require-column-evidence', action: 'block' })
    await callTool(ctx.client, 'df_rule_project_override', { ruleName: 'require-column-evidence', enabled: false })
    const off = JSON.parse((await callTool(ctx.client, 'df_transition', { issueKey: 'TT-1', transitionId: '5', confirm: true })).text)
    expect(off.success).toBe(true)
    expect(off.warnings).toBeUndefined()
  })
})
