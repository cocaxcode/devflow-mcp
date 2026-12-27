import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { GitLabClient } from '../lib/git/gitlab.js'
import { Storage } from '../lib/storage.js'
import { createTestClient, callTool, type TestContext } from './helpers.js'

type Route = { method?: string; url: RegExp; status?: number; body?: unknown; raw?: string }
function mockFetch(routes: Route[]) {
  const calls: Array<{ method: string; url: string; init: RequestInit }> = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = (init.method ?? 'GET').toUpperCase()
      calls.push({ method, url, init })
      const r = routes.find((x) => (!x.method || x.method === method) && x.url.test(url))
      if (!r) throw new Error(`unmocked ${method} ${url}`)
      const status = r.status ?? 200
      const text = r.raw ?? (r.body === undefined ? '' : JSON.stringify(r.body))
      return { ok: status < 400, status, headers: new Headers(), text: async () => text, json: async () => JSON.parse(text || 'null') }
    }),
  )
  return calls
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

const gl = () => new GitLabClient('tok', 'https://gitlab.example.test/', 42)

describe('GitLab client', () => {
  it('refuses non-HTTPS or credentialed base URLs', () => {
    expect(() => new GitLabClient('t', 'http://gitlab.example.test', 1)).toThrow('HTTPS')
    expect(() => new GitLabClient('t', 'https://user:pw@gitlab.example.test', 1)).toThrow('HTTPS')
  })

  it('sends PRIVATE-TOKEN, never follows redirects and has a timeout', async () => {
    const calls = mockFetch([{ url: /merge_requests\?/, body: [] }])
    await gl().findPullRequest('feat/x')
    const init = calls[0].init as RequestInit & { headers: Record<string, string> }
    expect(calls[0].url).toBe('https://gitlab.example.test/api/v4/projects/42/merge_requests?source_branch=feat%2Fx&state=opened')
    expect(init.headers['PRIVATE-TOKEN']).toBe('tok')
    expect(init.redirect).toBe('error')
    expect(init.signal).toBeInstanceOf(AbortSignal)
  })

  it('creates a plain MR, keeps an existing Draft: prefix and omits empty options', async () => {
    const calls = mockFetch([
      { method: 'POST', url: /merge_requests$/, body: { web_url: 'u', iid: 9, title: 'Draft: X', state: 'opened' } },
    ])
    const r = await gl().createPullRequest({ title: 'Draft: X', head: 'feat/x', base: 'main', draft: true })
    const body = JSON.parse(calls[0].init.body as string)
    expect(body).toEqual({ title: 'Draft: X', description: '', source_branch: 'feat/x', target_branch: 'main' })
    expect(r).toEqual({ provider: 'gitlab', url: 'u', iid: 9, title: 'Draft: X', state: 'opened' })
  })

  it('reviewer lookup failures become warnings, not errors', async () => {
    mockFetch([
      { url: /users\?username=ana/, status: 500, body: {} },
      { method: 'POST', url: /merge_requests$/, body: { web_url: 'u', iid: 1, title: 't', state: 'opened' } },
    ])
    const r = await gl().createPullRequest({ title: 't', head: 'h', base: 'main', reviewers: ['ana'] })
    expect(r.warnings?.[0]).toContain('ana')
  })

  it.each([
    [401, {}, 'invalido o caducado'],
    [403, { message: '403 Forbidden' }, "scope 'api'"],
    [404, {}, 'no encontrado'],
    [409, { message: ['Another open merge request already exists for this source branch: !3'] }, 'ya existe un merge request'],
    [422, { message: { target_branch: ['is invalid'] } }, 'target_branch: is invalid'],
    [500, { error: 'boom' }, 'HTTP 500 — boom'],
  ])('HTTP %i gives a clear error', async (status, body, expected) => {
    mockFetch([{ url: /merge_requests/, status, body }])
    await expect(gl().createPullRequest({ title: 't', head: 'h', base: 'main' })).rejects.toThrow(expected)
  })

  it('non-JSON error bodies do not hide the status', async () => {
    mockFetch([{ url: /merge_requests/, status: 502, raw: '<html>bad gateway</html>' }])
    await expect(gl().findPullRequest('h')).rejects.toThrow(/^GitLab: HTTP 502$/)
  })

  it('network failures and timeouts are reported', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new DOMException('t', 'TimeoutError')
      }),
    )
    await expect(gl().findPullRequest('h')).rejects.toThrow('no responde')
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('getaddrinfo ENOTFOUND')
      }),
    )
    await expect(gl().findPullRequest('h')).rejects.toThrow('ENOTFOUND')
  })

  it('status falls back to the latest MR in any state (merged) and tolerates missing approvals', async () => {
    mockFetch([
      { url: /merge_requests\?.*state=opened/, body: [] },
      { url: /merge_requests\?source_branch=h&order_by=updated_at$/, body: [{ iid: 5 }] },
      { url: /merge_requests\/5\/approvals/, status: 403, body: {} },
      {
        url: /merge_requests\/5$/,
        body: {
          web_url: 'u',
          iid: 5,
          title: 'T',
          state: 'merged',
          work_in_progress: true,
          source_branch: 'h',
          target_branch: 'main',
          merge_status: 'can_be_merged',
          head_pipeline: { status: 'success' },
        },
      },
    ])
    const s = await gl().getPullRequestStatus('h')
    expect(s).toMatchObject({
      merged: true,
      draft: true,
      mergeable: 'can_be_merged',
      checks: { state: 'success' },
      reviews: { approvals: [] },
    })
  })

  it('getProjectId encodes subgroups and reports auth/not-found clearly', async () => {
    const calls = mockFetch([{ url: /projects\/g%2Fsub%2Fapp$/, body: { id: 77, path_with_namespace: 'g/sub/app' } }])
    expect(await GitLabClient.getProjectId('t', 'https://gitlab.example.test', 'g/sub', 'app')).toBe(77)
    expect(calls[0].init.redirect).toBe('error')
    mockFetch([{ url: /projects/, status: 401 }])
    await expect(GitLabClient.getProjectId('t', 'https://gitlab.example.test', 'g', 'a')).rejects.toThrow('Token de GitLab invalido')
    mockFetch([{ url: /projects/, status: 404 }])
    await expect(GitLabClient.getProjectId('t', 'https://gitlab.example.test', 'g', 'a')).rejects.toThrow('no encontrado: g/a')
  })
})

describe('project tools', () => {
  let ctx: TestContext
  let repo: string
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
  const jiraOk: Route[] = [
    { url: /serverInfo/, body: { deploymentType: 'Cloud' } },
    { url: /myself/, body: { accountId: 'me', displayName: 'Me' } },
  ]

  beforeEach(async () => {
    ctx = await createTestClient()
    repo = join(ctx.tempDir, 'repo')
    mkdirSync(repo)
    git('init', '-q', '-b', 'main')
    git('config', 'user.email', 't@t.t')
    git('config', 'user.name', 'T')
    git('commit', '--allow-empty', '-m', 'i')
  })
  afterEach(() => ctx.cleanup())

  const setupArgs = (extra: Record<string, unknown> = {}) => ({
    name: 'work',
    jiraUrl: 'https://jira.example.test',
    jiraProjectKey: 'TT',
    jiraEmail: 'a@b.c',
    jiraToken: 'jt',
    gitToken: 'env:DF_GL',
    path: repo,
    ...extra,
  })

  it('sets up a self-hosted GitLab project with subgroups (resolving the env token for the lookup)', async () => {
    vi.stubEnv('DF_GL', 'gl-secret')
    git('remote', 'add', 'origin', 'git@gitlab.empresa.test:front/web/app.git')
    git('update-ref', 'refs/remotes/origin/main', 'HEAD')
    const calls = mockFetch([
      ...jiraOk,
      { url: /gitlab\.empresa\.test\/api\/v4\/projects\/front%2Fweb%2Fapp$/, body: { id: 314, path_with_namespace: 'front/web/app' } },
    ])
    const r = await callTool(ctx.client, 'df_project_setup', setupArgs())
    expect(r.isError, r.text).not.toBe(true)
    const saved = (await new Storage(ctx.tempDir).getProject('work'))!
    expect(saved).toMatchObject({
      gitProvider: 'gitlab',
      gitProviderUrl: 'https://gitlab.empresa.test',
      repoOwner: 'front/web',
      repoName: 'app',
      repoId: 314,
    })
    expect(saved.gitAuth.token).toBe('env:DF_GL')
    const glCall = calls.find((c) => /gitlab/.test(c.url))!
    expect((glCall.init.headers as Record<string, string>)['PRIVATE-TOKEN']).toBe('gl-secret')
  })

  it('rejects a duplicate project name and invalid Jira credentials without saving', async () => {
    vi.stubEnv('DF_GL', 'x')
    git('remote', 'add', 'origin', 'https://github.com/o/r.git')
    git('update-ref', 'refs/remotes/origin/main', 'HEAD')
    mockFetch([
      { url: /serverInfo/, body: { deploymentType: 'Cloud' } },
      { url: /myself/, status: 401 },
    ])
    const bad = await callTool(ctx.client, 'df_project_setup', setupArgs())
    expect(bad.isError).toBe(true)
    expect(await new Storage(ctx.tempDir).getProject('work')).toBeNull()
    mockFetch(jiraOk)
    expect((await callTool(ctx.client, 'df_project_setup', setupArgs())).isError).not.toBe(true)
    const dup = await callTool(ctx.client, 'df_project_setup', setupArgs())
    expect(dup.isError).toBe(true)
    expect(dup.text).toContain('Ya existe')
  })

  it('overwrite reconfigures but keeps rules, overrides, boards, paths and PR comment settings', async () => {
    vi.stubEnv('DF_GL', 'x')
    git('remote', 'add', 'origin', 'https://github.com/o/r.git')
    git('update-ref', 'refs/remotes/origin/main', 'HEAD')
    mockFetch(jiraOk)
    await callTool(ctx.client, 'df_project_setup', setupArgs())
    const storage = new Storage(ctx.tempDir)
    const before = (await storage.getProject('work'))!
    const extra = join(ctx.tempDir, 'extra')
    mkdirSync(extra)
    await storage.saveProject({
      ...before,
      paths: [...before.paths, extra],
      ruleOverrides: { 'no-merge-to-base': false },
      projectRules: [{ name: 'x', description: 'd', enabled: true, scope: 'git', action: 'warn', createdAt: '', updatedAt: '' }],
      boards: [{ boardId: 7, columns: [{ column: 'Demo', requiresEvidence: true }] }],
      prCommentLabel: 'FRONT PRO',
    })
    const r = await callTool(ctx.client, 'df_project_setup', setupArgs({ jiraToken: 'nuevo', overwrite: true }))
    expect(r.isError, r.text).not.toBe(true)
    const after = (await storage.getProject('work'))!
    expect(after.jiraAuth).toMatchObject({ apiToken: 'nuevo' })
    expect(after).toMatchObject({ ruleOverrides: { 'no-merge-to-base': false }, prCommentLabel: 'FRONT PRO', createdAt: before.createdAt })
    expect(after.projectRules).toHaveLength(1)
    expect(after.boards).toHaveLength(1)
    expect(after.paths).toHaveLength(2)
  })

  it('df_project_update validates remote/template/paths and keeps the old config on failure', async () => {
    vi.stubEnv('DF_GL', 'x')
    git('remote', 'add', 'origin', 'https://github.com/o/r.git')
    git('update-ref', 'refs/remotes/origin/main', 'HEAD')
    mockFetch(jiraOk)
    const created = await callTool(ctx.client, 'df_project_setup', setupArgs())
    expect(created.isError, created.text).not.toBe(true)
    for (const args of [{ gitRemote: '--evil' }, { branchTemplate: '{type}/{desc}' }, { addPath: 'relative' }, { prBaseBranch: '-x' }]) {
      const r = await callTool(ctx.client, 'df_project_update', { name: 'work', ...args })
      expect(r.isError, JSON.stringify(args)).toBe(true)
    }
    const saved = (await new Storage(ctx.tempDir).getProject('work'))!
    expect(saved.gitRemote).toBeUndefined()
    expect(saved.branchTemplate).toBeUndefined()
    const other = join(ctx.tempDir, 'other')
    mkdirSync(other)
    const ok = await callTool(ctx.client, 'df_project_update', { name: 'work', gitRemote: 'upstream-x', addPath: other })
    expect(ok.isError, ok.text).not.toBe(true)
    expect((await new Storage(ctx.tempDir).getProject('work'))!.paths).toHaveLength(2)
  })

  it('df_project_list never exposes secrets', async () => {
    await new Storage(ctx.tempDir).saveProject({
      name: 'p',
      paths: [repo],
      baseBranch: 'main',
      jiraUrl: 'https://j.example.test',
      jiraType: 'cloud',
      jiraApiVersion: '3',
      jiraProjectKey: 'TT',
      jiraAuth: { type: 'cloud', email: 'a@b.c', apiToken: 'SUPER-SECRET-JIRA' },
      gitProvider: 'github',
      gitAuth: { token: 'SUPER-SECRET-GIT' },
      repoOwner: 'o',
      repoName: 'r',
      createdAt: '',
      updatedAt: '',
    })
    const r = await callTool(ctx.client, 'df_project_list')
    expect(r.text).not.toContain('SUPER-SECRET')
  })

  it('df_project_delete previews first and needs confirm', async () => {
    const storage = new Storage(ctx.tempDir)
    await storage.saveProject({
      name: 'p',
      paths: [repo],
      baseBranch: 'main',
      jiraUrl: 'https://j.example.test',
      jiraType: 'cloud',
      jiraApiVersion: '3',
      jiraProjectKey: 'TT',
      jiraAuth: { type: 'cloud', email: 'a', apiToken: 'b' },
      gitProvider: 'github',
      gitAuth: { token: 'c' },
      repoOwner: 'o',
      repoName: 'r',
      createdAt: '',
      updatedAt: '',
    })
    const preview = JSON.parse((await callTool(ctx.client, 'df_project_delete', { name: 'p' })).text)
    expect(preview.preview).toBe(true)
    expect(await storage.getProject('p')).not.toBeNull()
    await callTool(ctx.client, 'df_project_delete', { name: 'p', confirm: true })
    expect(await storage.getProject('p')).toBeNull()
  })
})
