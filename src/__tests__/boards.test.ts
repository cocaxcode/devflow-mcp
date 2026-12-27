import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { stringify } from 'yaml'
import { Storage } from '../lib/storage.js'
import { findClosingDirective, prCommentAdf, prCommentPlain, prCommentWiki, renderPrComment } from '../lib/pr-comment.js'
import { hasEvidence, upsertColumnGuide } from '../lib/boards.js'
import { LEGACY_PR_READY_STEPS } from '../lib/types.js'
import { createTestClient, callTool, type TestContext } from './helpers.js'
import type { ProjectConfig } from '../lib/types.js'

type Route = { method?: string; url: RegExp; status?: number; body?: unknown }
function mockFetch(routes: Route[]) {
  const calls: Array<{ method: string; url: string; init: RequestInit }> = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = (init.method ?? 'GET').toUpperCase()
      calls.push({ method, url, init })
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

function project(overrides: Partial<ProjectConfig> = {}): ProjectConfig {
  return {
    name: 'test',
    paths: [repo],
    baseBranch: 'develop',
    jiraUrl: 'https://jira.example.test',
    jiraType: 'cloud',
    jiraApiVersion: '3',
    jiraProjectKey: 'TT',
    jiraAuth: { type: 'cloud', email: 'a@b.c', apiToken: 'tok' },
    gitProvider: 'gitlab',
    gitProviderUrl: 'https://gitlab.example.test',
    repoId: 1,
    gitAuth: { token: 'gl' },
    repoOwner: 'g',
    repoName: 'app',
    createdAt: '',
    updatedAt: '',
    ruleOverrides: { 'only-own-issues': false },
    ...overrides,
  }
}
async function setup(overrides: Partial<ProjectConfig> = {}) {
  await new Storage(ctx.tempDir).saveProject(project(overrides))
  await callTool(ctx.client, 'df_project_switch', { name: 'test' })
}

// Development board: To Do(1) | En curso(3) | Demo(10) | Review(11) | Done(4). Inbox board (other project): Nuevo(20) | Triage(21)
const statuses = [
  ['1', 'Por hacer'],
  ['3', 'En curso'],
  ['10', 'Demo'],
  ['11', 'En revision'],
  ['4', 'Finalizada'],
  ['20', 'Nuevo'],
  ['21', 'Triage'],
].map(([id, name]) => ({ id, name }))
const col = (name: string, ...ids: string[]) => ({ name, statuses: ids.map((id) => ({ id })) })
const boardRoutes: Route[] = [
  {
    url: /agile\/1\.0\/board\?projectKeyOrId=TT/,
    body: { values: [{ id: 7, name: 'Development', type: 'kanban', location: { projectKey: 'TT' } }] },
  },
  {
    url: /agile\/1\.0\/board\/7\/configuration/,
    body: {
      columnConfig: { columns: [col('To Do', '1'), col('En curso', '3'), col('Demo', '10'), col('Review', '11'), col('Done', '4')] },
    },
  },
  { url: /agile\/1\.0\/board\/9\/configuration/, body: { columnConfig: { columns: [col('Nuevo', '20'), col('Triage', '21')] } } },
  { url: /agile\/1\.0\/board\/9$/, body: { id: 9, name: 'Inbox', type: 'kanban', location: { projectKey: 'INB' } } },
  { url: /agile\/1\.0\/board\/7$/, body: { id: 7, name: 'Development', type: 'kanban', location: { projectKey: 'TT' } } },
  { url: /\/rest\/api\/3\/status$/, body: statuses },
]
function issueState(statusId: string, entered: string | null, attachments: Array<{ created: string }> = []) {
  return {
    url: /issue\/TT-1\?fields=status,attachment&expand=changelog/,
    body: {
      fields: {
        status: { id: statusId, name: statuses.find((s) => s.id === statusId)!.name },
        attachment: attachments.map((a, i) => ({
          id: String(100 + i),
          filename: `captura${i}.png`,
          mimeType: 'image/png',
          created: a.created,
        })),
      },
      changelog: {
        histories: entered
          ? [
              { created: '2026-01-01T09:00:00.000+0100', items: [{ field: 'status', to: '3' }] },
              { created: entered, items: [{ field: 'status', to: statusId }] },
            ]
          : [],
      },
    },
  }
}
const transitions = {
  url: /issue\/TT-1\/transitions$/,
  method: 'GET',
  body: {
    transitions: [
      { id: '31', name: 'A review', to: { id: '11', name: 'En revision', statusCategory: { key: 'indeterminate' } } },
      { id: '21', name: 'Volver a curso', to: { id: '3', name: 'En curso', statusCategory: { key: 'indeterminate' } } },
    ],
  },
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

describe('board guides', () => {
  it('df_board_guide validates the column against Jira and stores the guide (preview first)', async () => {
    await setup()
    mockFetch(boardRoutes)
    const bad = await callTool(ctx.client, 'df_board_guide', { board: 'Development', column: 'QA', purpose: 'x', confirm: true })
    expect(bad.isError).toBe(true)
    expect(bad.text).toContain('To Do, En curso, Demo, Review, Done')
    const preview = JSON.parse(
      (await callTool(ctx.client, 'df_board_guide', { board: 'Development', column: 'demo', purpose: 'Validar con negocio' })).text,
    )
    expect(preview.preview).toBe(true)
    expect((await new Storage(ctx.tempDir).getProject('test'))!.boards).toBeUndefined()
    await callTool(ctx.client, 'df_board_guide', {
      board: 'development',
      column: 'demo',
      purpose: 'Validar con negocio',
      exitCriteria: 'Captura(s) en un comentario breve titulado "Captura"',
      requiresEvidence: true,
      confirm: true,
    })
    await callTool(ctx.client, 'df_board_guide', {
      board: 9,
      column: 'Triage',
      purpose: 'Decidir si entra',
      boardDescription: 'Inbox: entrada de peticiones',
      confirm: true,
    })
    const saved = (await new Storage(ctx.tempDir).getProject('test'))!.boards!
    expect(saved).toEqual([
      {
        boardId: 7,
        name: 'Development',
        columns: [
          {
            column: 'Demo',
            purpose: 'Validar con negocio',
            exitCriteria: 'Captura(s) en un comentario breve titulado "Captura"',
            requiresEvidence: true,
          },
        ],
      },
      {
        boardId: 9,
        name: 'Inbox',
        description: 'Inbox: entrada de peticiones',
        columns: [{ column: 'Triage', purpose: 'Decidir si entra' }],
      },
    ])
  })

  it('df_boards lists every board (incl. configured boards of other projects) and locates the issue', async () => {
    await setup({
      boards: [
        {
          boardId: 7,
          name: 'Development',
          columns: [
            { column: 'Demo', purpose: 'Validar', exitCriteria: 'Captura', requiresEvidence: true },
            { column: 'Review', purpose: 'Code review' },
          ],
        },
        { boardId: 9, name: 'Inbox', description: 'Entrada', columns: [{ column: 'Triage', purpose: 'Decidir' }] },
      ],
    })
    mockFetch([...boardRoutes, issueState('10', '2026-02-01T10:00:00.000+0100')])
    const r = JSON.parse((await callTool(ctx.client, 'df_boards', { issueKey: 'TT-1' })).text)
    expect(r.boards.map((b: { name: string }) => b.name)).toEqual(['Development', 'Inbox'])
    expect(r.boards[0].columns[2]).toEqual({
      name: 'Demo',
      statuses: ['Demo'],
      purpose: 'Validar',
      exitCriteria: 'Captura',
      requiresEvidence: true,
    })
    expect(r.boards[1].description).toBe('Entrada')
    expect(r.issue.locations).toEqual([
      {
        boardId: 7,
        board: 'Development',
        column: 'Demo',
        columnIndex: 2,
        purpose: 'Validar',
        exitCriteria: 'Captura',
        requiresEvidence: true,
        nextColumn: 'Review',
        nextColumnPurpose: 'Code review',
      },
    ])
    expect(r.issue.evidenceSinceEnteringColumn).toBe(false)
  })

  it('clearing a guide removes it', () => {
    const b = upsertColumnGuide(
      [{ boardId: 7, name: 'D', columns: [{ column: 'Demo', purpose: 'x' }] }],
      { boardId: 7, name: 'D' },
      { column: 'demo' },
    )
    expect(b).toEqual([])
  })
})

describe('evidence before leaving a column', () => {
  const guided = {
    boards: [
      {
        boardId: 7,
        name: 'Development',
        columns: [
          { column: 'Demo', exitCriteria: 'Captura', requiresEvidence: true },
          { column: 'Review', purpose: 'Code review' },
        ],
      },
    ],
  }

  it('blocks moving forward without an attachment added after entering the column', async () => {
    await setup(guided)
    const calls = mockFetch([
      ...boardRoutes,
      transitions,
      issueState('10', '2026-02-01T10:00:00.000+0100', [{ created: '2026-01-15T10:00:00.000+0100' }]),
    ])
    const r = await callTool(ctx.client, 'df_transition', { issueKey: 'TT-1', transitionId: '31', confirm: true })
    expect(r.isError).toBe(true)
    expect(r.text).toContain("columna 'Demo'")
    expect(r.text).toContain('df_upload_attachments')
    expect(calls.some((c) => c.method === 'POST')).toBe(false)
  })

  it('allows it once there is new evidence, and reports exit criteria / next column purpose', async () => {
    await setup(guided)
    mockFetch([
      ...boardRoutes,
      transitions,
      issueState('10', '2026-02-01T10:00:00.000+0100', [{ created: '2026-02-01T11:00:00.000+0100' }]),
      { method: 'POST', url: /transitions$/ },
    ])
    const p = JSON.parse((await callTool(ctx.client, 'df_transition', { issueKey: 'TT-1', transitionId: '31' })).text)
    expect(p.leaving).toEqual([{ board: 'Development', column: 'Demo', exitCriteria: 'Captura' }])
    expect(p.entering).toEqual([{ board: 'Development', column: 'Review', purpose: 'Code review' }])
    const r = JSON.parse((await callTool(ctx.client, 'df_transition', { issueKey: 'TT-1', transitionId: '31', confirm: true })).text)
    expect(r.success).toBe(true)
  })

  it('moving backwards never requires evidence', async () => {
    await setup(guided)
    mockFetch([...boardRoutes, transitions, issueState('10', '2026-02-01T10:00:00.000+0100'), { method: 'POST', url: /transitions$/ }])
    const r = await callTool(ctx.client, 'df_transition', { issueKey: 'TT-1', transitionId: '21', confirm: true })
    expect(r.isError, r.text).not.toBe(true)
  })

  it('hasEvidence falls back to any attachment when the changelog has no entry', () => {
    expect(hasEvidence({ enteredStatusAt: null, attachments: [] })).toBe(false)
    expect(hasEvidence({ enteredStatusAt: null, attachments: [{ created: 'x' }] })).toBe(true)
  })

  it('projects without guides make no board calls on transitions', async () => {
    await setup()
    const calls = mockFetch([transitions])
    await callTool(ctx.client, 'df_transition', { issueKey: 'TT-1', transitionId: '31' })
    expect(calls.some((c) => /agile/.test(c.url))).toBe(false)
  })
})

describe('PR/MR comment format', () => {
  it('renders the template with a clickable link and collapses an empty label', () => {
    const vars = { kind: 'MR', label: 'FRONT PRO', url: 'https://gl/mr/3', title: 'T', number: '3', branch: 'b', base: 'main', key: 'TT-1' }
    const lines = renderPrComment('{kind} {label} -> {url}', vars)
    expect(prCommentPlain(lines)).toBe('MR FRONT PRO -> https://gl/mr/3')
    expect(prCommentWiki(lines)).toBe('MR FRONT PRO -> [https://gl/mr/3|https://gl/mr/3]')
    expect(prCommentAdf(lines)).toEqual({
      type: 'doc',
      version: 1,
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'MR FRONT PRO -> ' },
            { type: 'text', text: 'https://gl/mr/3', marks: [{ type: 'link', attrs: { href: 'https://gl/mr/3' } }] },
          ],
        },
      ],
    })
    expect(prCommentPlain(renderPrComment('{kind} {label} -> {url}', { ...vars, label: '' }))).toBe('MR -> https://gl/mr/3')
    expect(() => renderPrComment('{kind} sin enlace', vars)).toThrow('{url}')
    expect(() => renderPrComment('{foo} {url}', vars)).toThrow('desconocidas')
  })

  it('df_pr_comment finds the MR of the branch, uses project label and never transitions', async () => {
    await setup({ prCommentLabel: 'FRONT PRO' })
    git('switch', '-q', '-c', 'feat/TT-1-login')
    const calls = mockFetch([
      { url: /merge_requests\?.*source_branch=feat%2FTT-1-login.*state=opened/, body: [{ iid: 3 }] },
      { url: /merge_requests\/3\/approvals/, body: { approved_by: [] } },
      {
        url: /merge_requests\/3$/,
        body: {
          web_url: 'https://gl/mr/3',
          iid: 3,
          title: 'TT-1: Login',
          state: 'opened',
          draft: false,
          source_branch: 'feat/TT-1-login',
          target_branch: 'main',
        },
      },
      { method: 'POST', url: /issue\/TT-1\/comment$/, body: { id: '55' } },
    ])
    const p = JSON.parse((await callTool(ctx.client, 'df_pr_comment', {})).text)
    expect(p).toMatchObject({ preview: true, issueKey: 'TT-1', comment: 'MR FRONT PRO -> https://gl/mr/3' })
    expect(calls.some((c) => c.method === 'POST')).toBe(false)
    const r = JSON.parse((await callTool(ctx.client, 'df_pr_comment', { label: 'BACK PRE', confirm: true })).text)
    expect(r).toMatchObject({ success: true, comment: 'MR BACK PRE -> https://gl/mr/3', issueStatusChanged: false })
    const posts = calls.filter((c) => c.method !== 'GET')
    expect(posts).toHaveLength(1)
    expect(posts[0].url).toMatch(/\/comment$/)
    expect(JSON.parse(posts[0].init.body as string).body.content[0].content[1].marks[0].attrs.href).toBe('https://gl/mr/3')
  })

  it('project template is validated on update', async () => {
    await setup()
    const bad = await callTool(ctx.client, 'df_project_update', { name: 'test', prCommentTemplate: 'MR sin url' })
    expect(bad.isError).toBe(true)
    const okR = await callTool(ctx.client, 'df_project_update', {
      name: 'test',
      prCommentTemplate: '{kind} {label}: {url}',
      prCommentLabel: 'FRONT',
      prBaseBranch: 'master',
    })
    expect(okR.isError, okR.text).not.toBe(true)
    expect(await new Storage(ctx.tempDir).getProject('test')).toMatchObject({
      prCommentTemplate: '{kind} {label}: {url}',
      prCommentLabel: 'FRONT',
      prBaseBranch: 'master',
    })
  })
})

describe('PR/MR target is main/master', () => {
  let bare: string
  beforeEach(async () => {
    bare = join(ctx.tempDir, 'remote.git')
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare])
    git('remote', 'add', 'origin', bare)
  })
  const prRoutes = (_calls: { base?: string }) => [
    { method: 'GET', url: /merge_requests\?/, body: [] },
    {
      method: 'POST',
      url: /merge_requests$/,
      body: { web_url: 'u', iid: 1, title: 't', state: 'opened' },
    },
  ]
  async function preparePushedBranch(mainName: string) {
    git('push', '-q', 'origin', `HEAD:refs/heads/${mainName}`)
    git('push', '-q', 'origin', 'HEAD:refs/heads/develop')
    git('fetch', '-q', 'origin')
    git('switch', '-q', '--no-track', '-c', 'feat/TT-2-x')
    git('commit', '--allow-empty', '-m', 'w')
    git('push', '-q', 'origin', 'feat/TT-2-x')
    git('fetch', '-q', 'origin')
  }

  it.each(['main', 'master'])('defaults to %s even if baseBranch is develop', async (mainName) => {
    await setup()
    if (mainName === 'master') {
      execFileSync('git', ['--git-dir', bare, 'symbolic-ref', 'HEAD', 'refs/heads/master'])
    }
    await preparePushedBranch(mainName)
    mockFetch(prRoutes({}))
    const p = JSON.parse((await callTool(ctx.client, 'df_pr', { title: 'X' })).text)
    expect(p.base).toBe(mainName)
  })

  it('explicit base and prBaseBranch override', async () => {
    await setup({ prBaseBranch: 'develop' })
    await preparePushedBranch('main')
    mockFetch(prRoutes({}))
    expect(JSON.parse((await callTool(ctx.client, 'df_pr', { title: 'X' })).text).base).toBe('develop')
    expect(JSON.parse((await callTool(ctx.client, 'df_pr', { title: 'X', base: 'main' })).text).base).toBe('main')
  })

  it('refuses closing directives in PR title/body unless explicitly allowed', async () => {
    await setup()
    await preparePushedBranch('main')
    mockFetch(prRoutes({}))
    const r = await callTool(ctx.client, 'df_pr', { title: 'X', body: 'Closes TT-2' })
    expect(r.isError).toBe(true)
    expect(r.text).toContain('Closes TT-2')
    const allowed = await callTool(ctx.client, 'df_pr', { title: 'X', body: 'Closes TT-2', allowClose: true })
    expect(allowed.isError, allowed.text).not.toBe(true)
  })
})

describe('closing directives', () => {
  it.each([
    ['Closes TT-1', true],
    ['fixes: TT-1', true],
    ['Resolved TT-12 finally', true],
    ['TT-1 #done', true],
    ['TT-1 #close', true],
    ['TT-1 #finalizada', true],
    ['TT-1: fix login crash', false],
    ['Close modal on escape', false],
    ['TT-1 #comment revisado', false],
    ['TT-1 #time 1h', false],
  ])('%s -> %s', (text, closes) => {
    expect(findClosingDirective(text) !== null).toBe(closes)
  })
  it('df_commit refuses a smart-commit close', async () => {
    await setup()
    git('switch', '-q', '-c', 'feat/TT-3-x')
    writeFileSync(join(repo, 'a'), 'a')
    const r = await callTool(ctx.client, 'df_commit', { message: 'listo #done', all: true, confirm: true })
    expect(r.isError).toBe(true)
    expect(git('log', '-1', '--format=%s')).toBe('init')
  })
})

describe('pr-ready flow', () => {
  it('targets main/master, comments with df_pr_comment and does not move the issue itself', async () => {
    const flow = JSON.parse((await callTool(ctx.client, 'df_flow_get', { name: 'pr-ready' })).text)
    const tools = flow.steps.map((s: { tool: string }) => s.tool)
    expect(tools).toEqual(['df_status', 'df_push', 'df_issue', 'df_pr', 'df_pr_comment', 'df_boards'])
    expect(tools).not.toContain('df_transition')
    expect(flow.steps[3].note).toContain('main/master')
  })
  it('migrates an untouched 0.2.x pr-ready and keeps customised ones', async () => {
    for (const customised of [false, true]) {
      const dir = mkdtempSync(join(tmpdir(), 'df-prr-'))
      try {
        mkdirSync(join(dir, 'flows'))
        const steps = customised ? [...LEGACY_PR_READY_STEPS, { tool: 'df_worklog' }] : LEGACY_PR_READY_STEPS
        writeFileSync(join(dir, 'flows', 'pr-ready.yaml'), stringify({ name: 'pr-ready', trigger: 't', steps }))
        writeFileSync(join(dir, 'flows', 'start-task.yaml'), stringify({ name: 'start-task', trigger: 'custom', steps: [] }))
        await new Storage(dir).setConfig('defaultFlowsVersion', 3)
        const after = (await new Storage(dir).getFlow('pr-ready'))!
        const tools = after.steps.map((s) => s.tool)
        if (customised) expect(tools).toContain('df_worklog')
        else expect(tools).toContain('df_pr_comment')
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }
  })
})
