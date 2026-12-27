import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync, chmodSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { Storage, canonicalPath, projectCwd } from '../lib/storage.js'
import { buildBranchName, issueKeyFromBranch, slugify } from '../lib/branch.js'
import { resolveSecret } from '../lib/secrets.js'
import { parseRemoteString } from '../lib/git/detect.js'
import { GitHubClient, githubApiBase } from '../lib/git/github.js'
import { GitLabClient } from '../lib/git/gitlab.js'
import { parseDuration } from '../tools/workflow.js'
import { createTestClient, callTool, type TestContext } from './helpers.js'
import type { ProjectConfig } from '../lib/types.js'

// ── fetch mock with routing ──
type Route = { method?: string; url: RegExp; status?: number; body?: unknown }
function mockFetch(routes: Route[]) {
  const calls: Array<{ method: string; url: string; init: RequestInit }> = []
  const fn = vi.fn(async (url: string, init: RequestInit = {}) => {
    const method = (init.method ?? 'GET').toUpperCase()
    calls.push({ method, url, init })
    const route = routes.find((r) => (!r.method || r.method === method) && r.url.test(url))
    if (!route) throw new Error(`unmocked ${method} ${url}`)
    const status = route.status ?? 200
    const text = route.body === undefined ? '' : JSON.stringify(route.body)
    return { ok: status < 400, status, headers: new Headers(), text: async () => text, json: async () => JSON.parse(text || 'null') }
  })
  vi.stubGlobal('fetch', fn)
  return calls
}

let ctx: TestContext
let repo: string
const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
const bareRev = (bare: string, ref: string) => execFileSync('git', ['--git-dir', bare, 'rev-parse', ref], { encoding: 'utf8' }).trim()

function baseProject(overrides: Partial<ProjectConfig> = {}): ProjectConfig {
  return {
    name: 'test',
    paths: [repo],
    baseBranch: 'main',
    jiraUrl: 'https://jira.example.test',
    jiraType: 'cloud',
    jiraApiVersion: '3',
    jiraProjectKey: 'TT',
    jiraAuth: { type: 'cloud', email: 'a@b.c', apiToken: 'tok' },
    gitProvider: 'github',
    gitAuth: { token: 'ghtoken' },
    repoOwner: 'acme',
    repoName: 'app',
    createdAt: '',
    updatedAt: '',
    ...overrides,
  }
}

async function setup(overrides: Partial<ProjectConfig> = {}) {
  await new Storage(ctx.tempDir).saveProject(baseProject(overrides))
  await callTool(ctx.client, 'df_project_switch', { name: 'test' })
}

function initRepoWithRemote(remoteName = 'origin'): string {
  const bare = join(ctx.tempDir, `${remoteName}.git`)
  execFileSync('git', ['init', '--bare', '-b', 'main', bare])
  git('remote', 'add', remoteName, bare)
  git('push', remoteName, 'main')
  return bare
}

beforeEach(async () => {
  ctx = await createTestClient()
  repo = join(ctx.tempDir, 'repo')
  mkdirSync(repo)
  git('init', '-b', 'main')
  git('config', 'user.email', 't@t.t')
  git('config', 'user.name', 'T')
  git('commit', '--allow-empty', '-m', 'init')
})
afterEach(async () => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  await ctx.cleanup()
})

// ───────────────────────── Fixes ─────────────────────────

describe('fix: df_issues uses statusCategory', () => {
  it('excludes done issues in any language via statusCategory', async () => {
    await setup()
    const calls = mockFetch([{ url: /search\/jql/, body: { issues: [] } }])
    await callTool(ctx.client, 'df_issues')
    const jql = new URL(calls[0].url).searchParams.get('jql')
    expect(jql).toContain('statusCategory != Done')
    expect(jql).not.toMatch(/AND status != Done/)
  })
  it('explicit status filter replaces the category clause', async () => {
    await setup()
    const calls = mockFetch([{ url: /search\/jql/, body: { issues: [] } }])
    await callTool(ctx.client, 'df_issues', { status: 'En curso' })
    const jql = new URL(calls[0].url).searchParams.get('jql')!
    expect(jql).toContain('status = "En curso"')
    expect(jql).not.toContain('statusCategory')
  })
})

describe('fix: project scope resolves symlinks and multiple paths', () => {
  it('matches a project stored by real path when cwd is reached through a symlink', async () => {
    const link = join(ctx.tempDir, 'link')
    symlinkSync(repo, link)
    const storage = new Storage(ctx.tempDir)
    await storage.saveProject(baseProject({ paths: [canonicalPath(repo)] }))
    expect((await storage.resolveDefaultProject(join(link, 'src')))?.name).toBe('test')
    // and the other way round: stored through the symlink, cwd is the real path
    await storage.saveProject(baseProject({ paths: [link] }))
    expect((await storage.resolveDefaultProject(realpathSync(repo)))?.name).toBe('test')
  })
  it('prefers the most specific scope for nested projects', async () => {
    const storage = new Storage(ctx.tempDir)
    const inner = join(repo, 'packages', 'inner')
    mkdirSync(inner, { recursive: true })
    await storage.saveProject(baseProject({ name: 'outer', paths: [repo] }))
    await storage.saveProject(baseProject({ name: 'inner', paths: [inner] }))
    expect((await storage.resolveDefaultProject(join(inner, 'x')))?.name).toBe('inner')
  })
  it('runs git in the project path that contains cwd, not always paths[0]', () => {
    const other = join(ctx.tempDir, 'second')
    mkdirSync(join(other, 'sub'), { recursive: true })
    expect(projectCwd({ paths: [repo, other] }, join(other, 'sub'))).toBe(other)
    expect(projectCwd({ paths: [repo, other] }, '/elsewhere')).toBe(repo)
  })
})

describe('fix: GitHub Enterprise and provider detection', () => {
  it.each([
    ['https://github.com/acme/app.git', 'github'],
    ['git@github.acme.com:team/app.git', 'github'],
    ['https://github.acme.com/team/app', 'github'],
    ['https://acme.ghe.com/team/app.git', 'github'],
    ['https://token@github.com/acme/app.git', 'github'],
    ['git@gitlab.acme.com:g/s/app.git', 'gitlab'],
    ['https://git.acme.com/g/app.git', 'gitlab'],
  ])('%s -> %s', (url, provider) => {
    expect(parseRemoteString(url).provider).toBe(provider)
  })
  it('builds the right API base', () => {
    expect(githubApiBase()).toBe('https://api.github.com')
    expect(githubApiBase('https://github.com')).toBe('https://api.github.com')
    expect(githubApiBase('https://github.acme.com')).toBe('https://github.acme.com/api/v3')
    expect(() => githubApiBase('http://github.acme.com')).toThrow('HTTPS')
  })
  it('GitHub client talks to the enterprise host and never follows redirects', async () => {
    const calls = mockFetch([{ url: /pulls\?/, body: [] }])
    await new GitHubClient('t', 'acme', 'app', githubApiBase('https://github.acme.com')).findPullRequest('feat/x')
    expect(calls[0].url.startsWith('https://github.acme.com/api/v3/repos/acme/app/pulls')).toBe(true)
    expect(calls.every((c) => c.init.redirect === 'error')).toBe(true)
  })
})

describe('fix: GitHub finds PRs opened from forks', () => {
  it('falls back to matching head.ref when owner:branch finds nothing', async () => {
    mockFetch([
      { url: /head=acme%3Afeat%2Fx/, body: [] },
      {
        url: /pulls\?state=open/,
        body: [{ number: 7, html_url: 'u', title: 't', state: 'open', head: { ref: 'feat/x', sha: 's' }, base: { ref: 'main' } }],
      },
    ])
    const pr = await new GitHubClient('t', 'acme', 'app').findPullRequest('feat/x')
    expect(pr?.number).toBe(7)
  })
})

describe('fix: df_branch validates and normalises input', () => {
  beforeEach(() => setup())
  it('rejects malformed issue keys', async () => {
    const r = await callTool(ctx.client, 'df_branch', { issueKey: 'tt-1', type: 'feat', description: 'x' })
    expect(r.isError).toBe(true)
    expect(r.text).toContain('Issue key invalido')
  })
  it('slugifies free text and accepts new branch types', async () => {
    const r = await callTool(ctx.client, 'df_branch', { issueKey: 'TT-5', type: 'chore', description: 'Añadir Login (v2)!', confirm: true })
    expect(r.isError, r.text).not.toBe(true)
    expect(git('branch', '--show-current')).toBe('chore/TT-5-anadir-login-v2')
  })
  it('uses the per-project branch template', async () => {
    await setup({ branchTemplate: '{key}/{type}-{desc}' })
    const r = await callTool(ctx.client, 'df_branch', { issueKey: 'TT-6', type: 'fix', description: 'crash', confirm: true })
    expect(r.isError, r.text).not.toBe(true)
    expect(git('branch', '--show-current')).toBe('TT-6/fix-crash')
  })
  it('unit: helpers', () => {
    expect(slugify('  Ñandú   ÉPICO__test ')).toBe('nandu-epico-test')
    expect(() => buildBranchName('{type}/{desc}', { type: 'feat', key: 'TT-1', desc: 'x' })).toThrow('{key}')
    expect(() => buildBranchName('{type}/{key}-{foo}', { type: 'feat', key: 'TT-1', desc: 'x' })).toThrow('desconocidas')
    expect(issueKeyFromBranch('feat/OTHER-2-and-TT-9-x', 'TT')).toBe('TT-9')
    expect(issueKeyFromBranch('main')).toBeNull()
  })
})

// ───────────────────────── Improvements ─────────────────────────

describe('df_pull is fast-forward only', () => {
  it('refuses to create a merge commit when branches diverged', async () => {
    await setup()
    const bare = initRepoWithRemote()
    git('switch', '-c', 'tmp')
    git('commit', '--allow-empty', '-m', 'remote side')
    git('push', 'origin', 'tmp:main')
    git('switch', 'main')
    git('branch', '-D', 'tmp')
    git('commit', '--allow-empty', '-m', 'local side')
    const before = git('rev-parse', 'HEAD')
    const r = await callTool(ctx.client, 'df_pull')
    expect(r.isError).toBe(true)
    expect(r.text).toContain('divergido')
    expect(git('rev-parse', 'HEAD')).toBe(before)
    expect(bareRev(bare, 'main')).not.toBe(before)
  })
  it('fast-forwards when possible', async () => {
    await setup()
    initRepoWithRemote()
    git('switch', '-c', 'tmp')
    git('commit', '--allow-empty', '-m', 'remote side')
    git('push', 'origin', 'tmp:main')
    const target = git('rev-parse', 'HEAD')
    git('switch', 'main')
    git('branch', '-D', 'tmp')
    const r = await callTool(ctx.client, 'df_pull')
    expect(r.isError, r.text).not.toBe(true)
    expect(git('rev-parse', 'HEAD')).toBe(target)
  })
})

describe('configurable remote', () => {
  it('pushes, branches and finds branches using gitRemote', async () => {
    await setup({ gitRemote: 'gh' })
    const bare = initRepoWithRemote('gh')
    const r1 = await callTool(ctx.client, 'df_branch', { issueKey: 'TT-3', type: 'feat', description: 'remote', confirm: true })
    expect(JSON.parse(r1.text).from).toBe('refs/remotes/gh/main')
    git('commit', '--allow-empty', '-m', 'work')
    const r2 = await callTool(ctx.client, 'df_push', { confirm: true })
    expect(r2.isError, r2.text).not.toBe(true)
    expect(bareRev(bare, 'feat/TT-3-remote')).toBe(git('rev-parse', 'HEAD'))
    git('switch', 'main')
    git('branch', '-D', 'feat/TT-3-remote')
    const r3 = await callTool(ctx.client, 'df_find_branch', { issueKey: 'TT-3' })
    expect(JSON.parse(r3.text).branches).toEqual(['feat/TT-3-remote'])
  })
  it('rejects option-like remote names', async () => {
    await setup({ gitRemote: '--upload-pack=evil' })
    const r = await callTool(ctx.client, 'df_push', { confirm: true })
    expect(r.isError).toBe(true)
    expect(r.text).toContain('remote invalido')
  })
})

describe('secrets by env reference', () => {
  it('resolves env: references and fails clearly when missing', () => {
    vi.stubEnv('DF_TEST_TOKEN', 's3cret')
    expect(resolveSecret('env:DF_TEST_TOKEN')).toBe('s3cret')
    expect(resolveSecret('plain')).toBe('plain')
    expect(() => resolveSecret('env:DF_MISSING_X')).toThrow('DF_MISSING_X')
    expect(() => resolveSecret('env:bad-name')).toThrow('invalida')
  })
  it('Jira and GitHub clients send the resolved value', async () => {
    vi.stubEnv('DF_JIRA', 'jira-secret')
    vi.stubEnv('DF_GH', 'gh-secret')
    await setup({ jiraAuth: { type: 'cloud', email: 'a@b.c', apiToken: 'env:DF_JIRA' }, gitAuth: { token: 'env:DF_GH' } })
    const calls = mockFetch([
      { url: /search\/jql/, body: { issues: [] } },
      { url: /api\.github\.com/, body: [] },
    ])
    await callTool(ctx.client, 'df_issues')
    const auth = (calls[0].init.headers as Record<string, string>).Authorization
    expect(Buffer.from(auth.replace('Basic ', ''), 'base64').toString()).toBe('a@b.c:jira-secret')
    git('switch', '-c', 'feat/TT-1-x')
    await callTool(ctx.client, 'df_pr_status')
    expect((calls[1].init.headers as Record<string, string>).Authorization).toBe('Bearer gh-secret')
  })
})

describe('df_assign requires confirmation', () => {
  it('preview does not write; confirm assigns', async () => {
    await setup()
    const calls = mockFetch([
      {
        method: 'GET',
        url: /issue\/TT-1$/,
        body: {
          key: 'TT-1',
          fields: {
            summary: 's',
            status: { name: 'To Do', id: '1' },
            priority: { name: 'M', id: '3' },
            assignee: null,
            reporter: { displayName: 'r' },
            labels: [],
            components: [],
            subtasks: [],
            comment: { comments: [] },
            created: '',
            updated: '',
          },
        },
      },
      { method: 'GET', url: /myself/, body: { accountId: 'me', displayName: 'Me' } },
      { method: 'PUT', url: /assignee/ },
    ])
    const preview = await callTool(ctx.client, 'df_assign', { issueKey: 'TT-1' })
    expect(JSON.parse(preview.text).preview).toBe(true)
    expect(calls.some((c) => c.method === 'PUT')).toBe(false)
    const done = await callTool(ctx.client, 'df_assign', { issueKey: 'TT-1', confirm: true })
    expect(JSON.parse(done.text).success).toBe(true)
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(1)
  })
})

describe('df_pr', () => {
  beforeEach(async () => {
    await setup()
    initRepoWithRemote()
    git('switch', '--no-track', '-c', 'feat/TT-8-login')
    git('commit', '--allow-empty', '-m', 'work')
  })
  it('refuses when the branch has unpushed commits', async () => {
    const r = await callTool(ctx.client, 'df_pr', { title: 'Login' })
    expect(r.isError).toBe(true)
    expect(r.text).toContain('df_push')
  })
  it('previews without creating, prefixes the key and honours base/draft/reviewers/labels', async () => {
    git('push', 'origin', 'feat/TT-8-login')
    git('fetch', 'origin')
    git('push', 'origin', 'main:refs/heads/develop')
    git('fetch', 'origin')
    git('branch', 'develop', 'origin/develop', '--no-track')
    const calls = mockFetch([
      { method: 'GET', url: /pulls\?/, body: [] },
      {
        method: 'POST',
        url: /\/pulls$/,
        body: {
          number: 12,
          html_url: 'https://gh/pr/12',
          title: 'TT-8: Login',
          state: 'open',
          head: { ref: 'x', sha: 's' },
          base: { ref: 'develop' },
        },
      },
      { method: 'POST', url: /requested_reviewers/, body: {} },
      { method: 'POST', url: /labels/, status: 422, body: { message: 'bad label' } },
    ])
    const preview = await callTool(ctx.client, 'df_pr', { title: 'Login', base: 'develop', draft: true, reviewers: ['ana'], labels: ['x'] })
    const p = JSON.parse(preview.text)
    expect(p.preview).toBe(true)
    expect(p.title).toBe('TT-8: Login')
    expect(p.base).toBe('develop')
    expect(calls.some((c) => c.method === 'POST')).toBe(false)
    const created = await callTool(ctx.client, 'df_pr', {
      title: 'Login',
      base: 'develop',
      draft: true,
      reviewers: ['ana'],
      labels: ['x'],
      confirm: true,
    })
    const c = JSON.parse(created.text)
    expect(c.success).toBe(true)
    expect(c.warnings.join(' ')).toContain('etiquetas')
    const body = JSON.parse(calls.find((x) => x.method === 'POST' && /\/pulls$/.test(x.url))!.init.body as string)
    expect(body).toMatchObject({ title: 'TT-8: Login', base: 'develop', head: 'feat/TT-8-login', draft: true })
    expect(JSON.parse(calls.find((x) => /requested_reviewers/.test(x.url))!.init.body as string)).toEqual({ reviewers: ['ana'] })
  })
})

describe('GitLab MR options and status', () => {
  it('creates a draft MR with labels and resolved reviewers', async () => {
    const calls = mockFetch([
      { url: /users\?username=ana/, body: [{ id: 42, username: 'ana' }] },
      { url: /users\?username=ghost/, body: [] },
      { method: 'POST', url: /merge_requests$/, body: { web_url: 'u', iid: 3, title: 'Draft: X', state: 'opened' } },
    ])
    const r = await new GitLabClient('t', 'https://gitlab.example.test', 1).createPullRequest({
      title: 'X',
      head: 'h',
      base: 'main',
      draft: true,
      labels: ['a', 'b'],
      reviewers: ['ana', 'ghost'],
    })
    const body = JSON.parse(calls.find((c) => c.method === 'POST')!.init.body as string)
    expect(body).toMatchObject({ title: 'Draft: X', labels: 'a,b', reviewer_ids: [42] })
    expect(r.warnings?.[0]).toContain('ghost')
  })
  it('reports pipeline and approvals', async () => {
    mockFetch([
      { url: /merge_requests\?.*state=opened/, body: [{ iid: 3 }] },
      { url: /merge_requests\/3\/approvals/, body: { approved_by: [{ user: { username: 'ana' } }] } },
      {
        url: /merge_requests\/3$/,
        body: {
          web_url: 'u',
          iid: 3,
          title: 'T',
          state: 'opened',
          draft: false,
          source_branch: 'h',
          target_branch: 'main',
          detailed_merge_status: 'mergeable',
          head_pipeline: { status: 'failed' },
        },
      },
    ])
    const s = await new GitLabClient('t', 'https://gitlab.example.test', 1).getPullRequestStatus('h')
    expect(s).toMatchObject({ number: 3, checks: { state: 'failure' }, reviews: { approvals: ['ana'] }, mergeable: 'mergeable' })
  })
})

describe('df_pr_status (GitHub)', () => {
  it('aggregates check runs, commit statuses and latest review per user', async () => {
    await setup()
    git('switch', '-c', 'feat/TT-2-x')
    const pr = {
      number: 5,
      html_url: 'u',
      title: 'T',
      state: 'open',
      draft: false,
      merged: false,
      mergeable_state: 'clean',
      head: { ref: 'feat/TT-2-x', sha: 'abc' },
      base: { ref: 'main' },
    }
    mockFetch([
      { url: /pulls\?head=/, body: [pr] },
      {
        url: /pulls\/5\/reviews/,
        body: [
          { user: { login: 'ana' }, state: 'CHANGES_REQUESTED' },
          { user: { login: 'ana' }, state: 'APPROVED' },
          { user: { login: 'bo' }, state: 'COMMENTED' },
        ],
      },
      { url: /pulls\/5$/, body: pr },
      {
        url: /check-runs/,
        body: {
          check_runs: [
            { name: 'ci', status: 'completed', conclusion: 'success' },
            { name: 'lint', status: 'in_progress', conclusion: null },
          ],
        },
      },
      { url: /commits\/abc\/status/, body: { statuses: [] } },
    ])
    const r = JSON.parse((await callTool(ctx.client, 'df_pr_status')).text)
    expect(r.checks.state).toBe('pending')
    expect(r.reviews).toEqual({ approvals: ['ana'], changesRequested: [], pending: [] })
  })
})

describe('df_status', () => {
  it('summarises branch, issue, pending work and base divergence; external errors are non-fatal', async () => {
    await setup()
    initRepoWithRemote()
    git('switch', '--no-track', '-c', 'feat/TT-4-thing')
    git('commit', '--allow-empty', '-m', 'one')
    writeFileSync(join(repo, 'dirty.txt'), 'x')
    mockFetch([
      {
        url: /issue\/TT-4$/,
        body: {
          key: 'TT-4',
          fields: {
            summary: 'Thing',
            status: { name: 'En curso', id: '3' },
            priority: { name: 'M', id: '3' },
            assignee: { accountId: 'me', displayName: 'Me' },
            reporter: { displayName: 'r' },
            labels: [],
            components: [],
            subtasks: [],
            comment: { comments: [] },
            created: '',
            updated: '',
          },
        },
      },
      { url: /api\.github\.com/, status: 500 },
    ])
    const r = JSON.parse((await callTool(ctx.client, 'df_status')).text)
    expect(r).toMatchObject({
      branch: 'feat/TT-4-thing',
      issueKey: 'TT-4',
      jira: { status: 'En curso', summary: 'Thing' },
      branchOnRemote: false,
      base: { branch: 'main', ahead: 1, behind: 0 },
    })
    expect(r.uncommittedFiles).toEqual(['?? dirty.txt'])
    expect(r.commitsToPush).toHaveLength(1)
    expect(r.pr.error).toContain('500')
  })
})

describe('df_commit', () => {
  beforeEach(async () => {
    await setup()
    git('switch', '-c', 'fix/TT-7-bug')
    writeFileSync(join(repo, 'a.txt'), 'a')
    writeFileSync(join(repo, 'b.txt'), 'b')
  })
  it('previews without staging, then commits only the given files with the key prefix', async () => {
    const preview = JSON.parse((await callTool(ctx.client, 'df_commit', { message: 'arregla bug', files: ['a.txt'] })).text)
    expect(preview).toMatchObject({ preview: true, message: 'TT-7: arregla bug', files: ['a.txt'] })
    expect(git('diff', '--cached', '--name-only')).toBe('')
    const r = JSON.parse((await callTool(ctx.client, 'df_commit', { message: 'arregla bug', files: ['a.txt'], confirm: true })).text)
    expect(r.success).toBe(true)
    expect(git('log', '-1', '--format=%s')).toBe('TT-7: arregla bug')
    expect(git('show', '--name-only', '--format=', 'HEAD')).toBe('a.txt')
    expect(git('status', '--porcelain')).toBe('?? b.txt')
  })
  it('does not duplicate the key and rejects unsafe paths', async () => {
    const r = JSON.parse((await callTool(ctx.client, 'df_commit', { message: 'TT-7 ya incluida', all: true, confirm: true })).text)
    expect(r.message).toBe('TT-7 ya incluida')
    for (const f of ['../x', '/etc/passwd', '--force']) {
      const bad = await callTool(ctx.client, 'df_commit', { message: 'm', files: [f], confirm: true })
      expect(bad.isError, f).toBe(true)
    }
  })
  it('runs repository hooks and reports their failure', async () => {
    const hook = join(repo, '.git', 'hooks', 'pre-commit')
    writeFileSync(hook, '#!/bin/sh\necho "hook says no" >&2\nexit 1\n')
    chmodSync(hook, 0o755)
    const r = await callTool(ctx.client, 'df_commit', { message: 'm', all: true, confirm: true })
    expect(r.isError).toBe(true)
    expect(r.text).toContain('hook says no')
  })
})

describe('df_worklog', () => {
  it('parses durations', () => {
    expect(parseDuration('1h 30m')).toBe(5400)
    expect(parseDuration('1.5h')).toBe(5400)
    expect(parseDuration('45m')).toBe(2700)
    expect(() => parseDuration('2d')).toThrow()
    expect(() => parseDuration('25h')).toThrow('maxima')
  })
  it('previews then posts the Jira worklog for the branch issue', async () => {
    await setup({ ruleOverrides: { 'only-own-issues': false } })
    git('switch', '-c', 'feat/TT-9-x')
    const calls = mockFetch([{ method: 'POST', url: /issue\/TT-9\/worklog/, body: { id: '100', timeSpent: '1h 30m' } }])
    const p = JSON.parse((await callTool(ctx.client, 'df_worklog', { time: '1h 30m', comment: 'pairing' })).text)
    expect(p).toMatchObject({ preview: true, issueKey: 'TT-9', timeSpentSeconds: 5400 })
    expect(calls).toHaveLength(0)
    const r = JSON.parse(
      (await callTool(ctx.client, 'df_worklog', { time: '1h 30m', comment: 'pairing', started: '2026-12-01T09:00:00Z', confirm: true }))
        .text,
    )
    expect(r).toMatchObject({ success: true, worklogId: '100' })
    const body = JSON.parse(calls[0].init.body as string)
    expect(body.timeSpentSeconds).toBe(5400)
    expect(body.started).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{4}$/)
    expect(body.comment.type).toBe('doc')
  })
})

describe('df_finish', () => {
  let bare: string
  beforeEach(async () => {
    await setup()
    bare = initRepoWithRemote()
    git('switch', '--no-track', '-c', 'feat/TT-10-done')
    git('commit', '--allow-empty', '-m', 'feature')
    git('push', 'origin', 'feat/TT-10-done')
  })
  it('blocks when the branch is not merged', async () => {
    mockFetch([{ url: /api\.github\.com/, body: [] }])
    const r = await callTool(ctx.client, 'df_finish', { confirm: true })
    expect(r.isError).toBe(true)
    expect(r.text).toContain('no esta integrada')
    expect(git('branch', '--show-current')).toBe('feat/TT-10-done')
  })
  it('finishes a branch merged by ancestry: back to updated base, local branch deleted, no upstream', async () => {
    git('push', 'origin', 'feat/TT-10-done:main')
    const p = JSON.parse((await callTool(ctx.client, 'df_finish')).text)
    expect(p).toMatchObject({ preview: true, mergedBy: 'ancestor' })
    const r = JSON.parse((await callTool(ctx.client, 'df_finish', { confirm: true })).text)
    expect(r).toMatchObject({ success: true, now: 'main', deleted: true })
    expect(git('branch', '--show-current')).toBe('main')
    expect(git('rev-parse', 'HEAD')).toBe(bareRev(bare, 'main'))
    expect(git('branch', '--list', 'feat/TT-10-done')).toBe('')
    expect(() => git('rev-parse', '--abbrev-ref', '@{u}')).toThrow()
  })
  it('finishes a squash-merged branch when the PR is merged', async () => {
    git('switch', 'main')
    git('commit', '--allow-empty', '-m', 'squashed feature')
    git('push', 'origin', 'main')
    git('reset', '--hard', 'HEAD~1')
    git('switch', 'feat/TT-10-done')
    const pr = {
      number: 9,
      html_url: 'u',
      title: 'T',
      state: 'closed',
      merged: true,
      merged_at: 'x',
      head: { ref: 'feat/TT-10-done', sha: 'abc' },
      base: { ref: 'main' },
    }
    mockFetch([
      { url: /pulls\?head=.*state=open/, body: [] },
      { url: /pulls\?state=open/, body: [] },
      { url: /pulls\?head=.*state=all/, body: [pr] },
      { url: /pulls\/9\/reviews/, body: [] },
      { url: /pulls\/9$/, body: pr },
      { url: /check-runs/, body: { check_runs: [] } },
      { url: /status$/, body: { statuses: [] } },
    ])
    const r = JSON.parse((await callTool(ctx.client, 'df_finish', { confirm: true })).text)
    expect(r).toMatchObject({ success: true, mergedBy: 'pr' })
    expect(git('rev-parse', 'HEAD')).toBe(bareRev(bare, 'main'))
  })
})

describe('default flows', () => {
  it('fresh installs get start-task, pr-ready and finish-task', async () => {
    const names = JSON.parse((await callTool(ctx.client, 'df_flow_list')).text)
      .map((f: { name: string }) => f.name)
      .sort()
    expect(names).toEqual(['finish-task', 'pr-ready', 'start-task'])
  })
  it('existing installs receive new flows once and deleted ones stay deleted', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'df-flows-'))
    try {
      mkdirSync(join(dir, 'flows'))
      writeFileSync(join(dir, 'flows', 'start-task.yaml'), 'name: start-task\ntrigger: t\nsteps: []\n')
      const storage = new Storage(dir)
      expect((await storage.listFlows()).map((f) => f.name).sort()).toEqual(['finish-task', 'pr-ready', 'start-task'])
      await storage.deleteFlow('pr-ready')
      expect(readdirSync(join(dir, 'flows')).sort()).toEqual(['finish-task.yaml', 'start-task.yaml'])
      expect((await new Storage(dir).listFlows()).map((f) => f.name).sort()).toEqual(['finish-task', 'start-task'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
  it('start-task never auto-assigns: it asks first', async () => {
    const flow = JSON.parse((await callTool(ctx.client, 'df_flow_get', { name: 'start-task' })).text)
    const assign = flow.steps.find((st: { tool: string }) => st.tool === 'df_assign')
    expect(assign.note).toContain('NUNCA asignar automaticamente')
    expect(assign.note).toContain('PREGUNTA')
    expect(assign.confirm).toBe(true)
    // asked before moving the issue, so only-own-issues does not block the transition unexpectedly
    const tools = flow.steps.map((st: { tool: string }) => st.tool)
    expect(tools.indexOf('df_assign')).toBeLessThan(tools.indexOf('df_transition'))
  })
  it.each([
    ['0.1.x', 'Solo si df_find_branch no encontro rama. Internamente: checkout main/master, pull, crear rama', undefined],
    [
      '0.2.0',
      'Solo si df_find_branch no encontro rama. Internamente: fetch de la rama base desde origin y crear la rama con --no-track (sin upstream)',
      2,
    ],
  ])('migrates an untouched %s start-task and keeps customised ones', async (_v, branchNote, version) => {
    const legacy = {
      name: 'start-task',
      trigger: "cuando el usuario dice 'vamos con', 'empezar tarea', 'nueva tarea' + issue ID",
      steps: [
        { tool: 'df_issue', note: 'AI lee el detalle, resume brevemente la tarea' },
        { tool: 'df_find_branch', note: 'Si found=true: df_checkout a esa rama y saltar df_branch. Si found=false: continuar' },
        { tool: 'df_branch', confirm: true, note: branchNote },
        { tool: 'df_statuses', note: 'Obtener transiciones disponibles para saber el ID de "In Progress" o equivalente' },
        { tool: 'df_transition', target: 'In Progress', confirm: true },
        { tool: 'df_assign', note: 'Si el issue no tiene asignado, asignarlo al usuario actual' },
      ],
    }
    for (const customised of [false, true]) {
      const dir = mkdtempSync(join(tmpdir(), 'df-mig-'))
      try {
        const seedStorage = new Storage(dir)
        const flow = customised ? { ...legacy, trigger: 'mi trigger propio' } : legacy
        mkdirSync(join(dir, 'flows'))
        writeFileSync(join(dir, 'flows', 'start-task.yaml'), (await import('yaml')).stringify(flow))
        if (version) await seedStorage.setConfig('defaultFlowsVersion', version)
        const after = (await new Storage(dir).listFlows()).find((f) => f.name === 'start-task')!
        const assign = after.steps.find((st) => st.tool === 'df_assign')!
        if (customised) expect(after.trigger).toBe('mi trigger propio')
        else expect(assign.note).toContain('NUNCA asignar automaticamente')
        if (customised) expect(assign.note).toBe('Si el issue no tiene asignado, asignarlo al usuario actual')
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }
  })
  it('flows can reference the new tools', async () => {
    const r = await callTool(ctx.client, 'df_flow_create', {
      name: 'x',
      trigger: 't',
      steps: [{ tool: 'df_status' }, { tool: 'df_commit' }, { tool: 'df_worklog' }, { tool: 'df_finish' }, { tool: 'df_pr_status' }],
    })
    expect(r.isError, r.text).not.toBe(true)
  })
})

describe('rules are enforced', () => {
  beforeEach(() => setup())
  it('declarative branch rule blocks df_branch', async () => {
    const created = await callTool(ctx.client, 'df_rule_create', {
      name: 'no-hotfix',
      description: 'No se crean hotfix desde el asistente',
      scope: 'git',
      action: 'block',
      match: { tools: ['df_branch'], branch: '^hotfix/' },
    })
    expect(JSON.parse(created.text).enforcement).toBe('enforced')
    const r = await callTool(ctx.client, 'df_branch', { issueKey: 'TT-1', type: 'hotfix', description: 'x', confirm: true })
    expect(r.isError).toBe(true)
    expect(r.text).toContain('no-hotfix')
    const ok = await callTool(ctx.client, 'df_branch', { issueKey: 'TT-1', type: 'fix', description: 'x', confirm: true })
    expect(ok.isError, ok.text).not.toBe(true)
  })
  it('warn rules let the action through with a warning, including built-ins', async () => {
    const bare = initRepoWithRemote()
    await callTool(ctx.client, 'df_rule_update', { name: 'no-merge-to-base', action: 'warn' })
    git('commit', '--allow-empty', '-m', 'on main')
    const r = JSON.parse((await callTool(ctx.client, 'df_push', { confirm: true })).text)
    expect(r.success).toBe(true)
    expect(r.warnings[0]).toContain('no-merge-to-base')
    expect(bareRev(bare, 'main')).toBe(git('rev-parse', 'HEAD'))
  })
  it('targetStatus rule blocks a Jira transition', async () => {
    await setup({ ruleOverrides: { 'only-own-issues': false } })
    await callTool(ctx.client, 'df_rule_project_add', {
      name: 'no-qa',
      description: 'QA lo mueve el equipo de QA',
      scope: 'jira',
      action: 'block',
      match: { targetStatus: '^qa' },
    })
    mockFetch([
      {
        url: /transitions/,
        body: { transitions: [{ id: '5', name: 'To QA', to: { id: '9', name: 'QA', statusCategory: { key: 'indeterminate' } } }] },
      },
    ])
    const r = await callTool(ctx.client, 'df_transition', { issueKey: 'TT-1', transitionId: '5' })
    expect(r.isError).toBe(true)
    expect(r.text).toContain('no-qa')
  })
  it('rejects invalid patterns and lists advisory rules as such', async () => {
    const bad = await callTool(ctx.client, 'df_rule_create', {
      name: 'bad',
      description: 'd',
      scope: 'git',
      action: 'block',
      match: { branch: '(' },
    })
    expect(bad.isError).toBe(true)
    await callTool(ctx.client, 'df_rule_create', { name: 'guide', description: 'solo guia', scope: 'git', action: 'warn' })
    const list = JSON.parse((await callTool(ctx.client, 'df_rule_list')).text) as Array<{ name: string; enforcement: string }>
    expect(list.find((r) => r.name === 'guide')?.enforcement).toBe('advisory')
    expect(list.find((r) => r.name === 'no-merge-to-base')?.enforcement).toBe('builtin')
  })
})

describe('project setup options', () => {
  it('configures a repo by path, detects GitHub Enterprise and stores canonical path, remote and template', async () => {
    const link = join(ctx.tempDir, 'via-link')
    symlinkSync(repo, link)
    git('remote', 'add', 'gh', 'git@github.acme.com:team/app.git')
    git('update-ref', 'refs/remotes/gh/main', 'HEAD')
    mockFetch([
      { url: /serverInfo/, body: { deploymentType: 'Cloud' } },
      { url: /myself/, body: { accountId: 'me', displayName: 'Me' } },
    ])
    const r = await callTool(ctx.client, 'df_project_setup', {
      name: 'ghe',
      jiraUrl: 'https://jira.example.test',
      jiraProjectKey: 'TT',
      jiraEmail: 'a@b.c',
      jiraToken: 'env:DF_NOT_STORED_PLAIN',
      gitToken: 'env:DF_GH',
      path: link,
      gitRemote: 'gh',
      branchTemplate: '{type}/{key}_{desc}',
    })
    // env var is missing -> setup must fail before storing anything
    expect(r.isError).toBe(true)
    expect(r.text).toContain('DF_NOT_STORED_PLAIN')
    vi.stubEnv('DF_NOT_STORED_PLAIN', 'x')
    const r2 = await callTool(ctx.client, 'df_project_setup', {
      name: 'ghe',
      jiraUrl: 'https://jira.example.test',
      jiraProjectKey: 'TT',
      jiraEmail: 'a@b.c',
      jiraToken: 'env:DF_NOT_STORED_PLAIN',
      gitToken: 'env:DF_GH',
      path: link,
      gitRemote: 'gh',
      branchTemplate: '{type}/{key}_{desc}',
    })
    expect(r2.isError, r2.text).not.toBe(true)
    const saved = (await new Storage(ctx.tempDir).getProject('ghe'))!
    expect(saved).toMatchObject({
      gitProvider: 'github',
      gitProviderUrl: 'https://github.acme.com',
      gitRemote: 'gh',
      branchTemplate: '{type}/{key}_{desc}',
      paths: [canonicalPath(repo)],
      repoOwner: 'team',
      repoName: 'app',
      baseBranch: 'main',
    })
    expect(saved.jiraAuth).toMatchObject({ apiToken: 'env:DF_NOT_STORED_PLAIN' })
    expect(saved.gitAuth.token).toBe('env:DF_GH')
  })
  it('rejects relative or missing paths', async () => {
    for (const path of ['relative/dir', join(ctx.tempDir, 'nope')]) {
      const r = await callTool(ctx.client, 'df_project_setup', {
        name: 'p',
        jiraUrl: 'https://j.example.test',
        jiraProjectKey: 'TT',
        jiraEmail: 'a',
        jiraToken: 'b',
        gitToken: 'c',
        path,
      })
      expect(r.isError, path).toBe(true)
    }
  })
})
