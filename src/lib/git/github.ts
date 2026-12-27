import type { PullRequestResult } from '../types.js'
import type { GitProviderClient, CreatePullRequestParams, PullRequestStatus } from './types.js'
import { aggregateChecks, secureHttpsBase } from './types.js'

interface GitHubPRResponse {
  html_url: string
  number: number
  title: string
  state: string
  draft?: boolean
  merged_at?: string | null
  merged?: boolean
  mergeable_state?: string
  head: { ref: string; sha: string }
  base: { ref: string }
}

export const GITHUB_API = 'https://api.github.com'

/** API base for github.com or GitHub Enterprise Server (https://host -> https://host/api/v3). */
export function githubApiBase(providerUrl?: string): string {
  if (!providerUrl) return GITHUB_API
  const base = secureHttpsBase(providerUrl, 'GitHub')
  if (new URL(base).hostname === 'github.com') return GITHUB_API
  return base.endsWith('/api/v3') ? base : `${base}/api/v3`
}

export class GitHubClient implements GitProviderClient {
  private readonly token: string
  private readonly owner: string
  private readonly repo: string
  private readonly apiBase: string

  constructor(token: string, owner: string, repo: string, apiBase: string = GITHUB_API) {
    this.token = token
    this.owner = owner
    this.repo = repo
    this.apiBase = secureHttpsBase(apiBase, 'GitHub')
  }

  private get repoPath(): string {
    return `/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}`
  }

  async createPullRequest(params: CreatePullRequestParams): Promise<PullRequestResult & { warnings?: string[] }> {
    const res = await this.request<GitHubPRResponse>('POST', `${this.repoPath}/pulls`, {
      title: params.title,
      body: params.body ?? '',
      head: params.head,
      base: params.base,
      draft: params.draft ?? false,
    })
    const warnings: string[] = []
    if (params.reviewers?.length) {
      await this.request('POST', `${this.repoPath}/pulls/${res.number}/requested_reviewers`, { reviewers: params.reviewers }).catch((err) =>
        warnings.push(`No se pudieron pedir revisores: ${err instanceof Error ? err.message : String(err)}`),
      )
    }
    if (params.labels?.length) {
      await this.request('POST', `${this.repoPath}/issues/${res.number}/labels`, { labels: params.labels }).catch((err) =>
        warnings.push(`No se pudieron poner etiquetas: ${err instanceof Error ? err.message : String(err)}`),
      )
    }
    return {
      provider: 'github',
      url: res.html_url,
      number: res.number,
      title: res.title,
      state: res.state,
      ...(warnings.length ? { warnings } : {}),
    }
  }

  private async findRaw(head: string, state: 'open' | 'all'): Promise<GitHubPRResponse | null> {
    const exact = await this.request<GitHubPRResponse[]>(
      'GET',
      `${this.repoPath}/pulls?${new URLSearchParams({ head: `${this.owner}:${head}`, state, per_page: '10' })}`,
    )
    if (exact?.length) return exact[0]
    // Fallback for PRs whose head lives in another repository (forks): match by branch name.
    const all = await this.request<GitHubPRResponse[]>(
      'GET',
      `${this.repoPath}/pulls?${new URLSearchParams({ state, per_page: '100', sort: 'updated', direction: 'desc' })}`,
    )
    return all?.find((pr) => pr.head?.ref === head) ?? null
  }

  async findPullRequest(head: string): Promise<PullRequestResult | null> {
    const pr = await this.findRaw(head, 'open')
    if (!pr) return null
    return { provider: 'github', url: pr.html_url, number: pr.number, title: pr.title, state: pr.state }
  }

  async getPullRequestStatus(head: string): Promise<PullRequestStatus | null> {
    const found = (await this.findRaw(head, 'open')) ?? (await this.findRaw(head, 'all'))
    if (!found) return null
    const pr = await this.request<GitHubPRResponse>('GET', `${this.repoPath}/pulls/${found.number}`)
    const sha = encodeURIComponent(pr.head.sha)
    const [runs, combined, reviews] = await Promise.all([
      this.request<{ check_runs: Array<{ name: string; status: string; conclusion: string | null }> }>(
        'GET',
        `${this.repoPath}/commits/${sha}/check-runs?per_page=100`,
      ),
      this.request<{ statuses: Array<{ context: string; state: string }> }>('GET', `${this.repoPath}/commits/${sha}/status`),
      this.request<Array<{ user: { login: string } | null; state: string }>>(
        'GET',
        `${this.repoPath}/pulls/${pr.number}/reviews?per_page=100`,
      ),
    ])
    const details = [
      ...(runs?.check_runs ?? []).map((r) => ({
        name: r.name,
        status: r.status === 'completed' ? (r.conclusion ?? 'neutral') : 'pending',
      })),
      ...(combined?.statuses ?? []).map((s) => ({ name: s.context, status: s.state })),
    ]
    const latest = new Map<string, string>()
    for (const r of reviews ?? []) {
      if (!r.user || r.state === 'COMMENTED') continue
      latest.set(r.user.login, r.state)
    }
    const by = (state: string) => [...latest].filter(([, s]) => s === state).map(([u]) => u)
    const merged = Boolean(pr.merged || pr.merged_at)
    return {
      provider: 'github',
      url: pr.html_url,
      number: pr.number,
      title: pr.title,
      state: merged ? 'merged' : pr.state,
      draft: Boolean(pr.draft),
      merged,
      base: pr.base.ref,
      head: pr.head.ref,
      mergeable: pr.mergeable_state ?? null,
      checks: { state: aggregateChecks(details), details },
      reviews: { approvals: by('APPROVED'), changesRequested: by('CHANGES_REQUESTED'), pending: by('PENDING') },
    }
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const url = `${this.apiBase}${path}`
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'devflow-mcp',
    }

    const init: RequestInit = {
      method,
      headers,
      // Never follow redirects: the Authorization header must not reach another host.
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    }

    if (body) {
      headers['Content-Type'] = 'application/json'
      init.body = JSON.stringify(body)
    }

    let res: Response
    try {
      res = await fetch(url, init)
    } catch (err) {
      if (err instanceof DOMException && err.name === 'TimeoutError') {
        throw new Error('GitHub no responde (timeout 30s)', { cause: err })
      }
      throw new Error(`GitHub no accesible: ${err instanceof Error ? err.message : String(err)}`, { cause: err })
    }

    if (!res.ok) {
      if (res.status === 401) {
        throw new Error('Token de GitHub invalido. Usa df_project_update para actualizar.')
      }
      if (res.status === 404) {
        throw new Error(`Repositorio o recurso no encontrado: ${this.owner}/${this.repo}`)
      }
      if (res.status === 422) {
        const error = (await res.json().catch(() => ({}))) as Record<string, unknown>
        const msg = (error.errors as Array<{ message: string }>)?.[0]?.message ?? (error.message as string) ?? 'Validacion fallida'
        throw new Error(`GitHub: ${msg}`)
      }
      throw new Error(`GitHub: HTTP ${res.status}`)
    }

    const text = await res.text()
    return (text ? JSON.parse(text) : undefined) as T
  }
}
