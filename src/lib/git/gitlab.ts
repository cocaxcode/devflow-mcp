import type { PullRequestResult } from '../types.js'
import type { GitProviderClient, CreatePullRequestParams, PullRequestStatus } from './types.js'
import { aggregateChecks } from './types.js'

interface GitLabMRResponse {
  web_url: string
  iid: number
  title: string
  state: string
  draft?: boolean
  work_in_progress?: boolean
  source_branch?: string
  target_branch?: string
  detailed_merge_status?: string
  merge_status?: string
  head_pipeline?: { status: string; web_url?: string } | null
}

interface GitLabProjectResponse {
  id: number
  path_with_namespace: string
}

function secureBaseUrl(baseUrl: string): string {
  const url = new URL(baseUrl)
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new Error('La URL de GitLab debe usar HTTPS para proteger las credenciales.')
  }
  return baseUrl.replace(/\/+$/, '')
}

/** GitLab returns {message: string | string[] | Record<string, string[]>} or {error}; surface it briefly. */
async function gitlabErrorDetail(res: Response): Promise<string> {
  try {
    const text = await res.text()
    const body = JSON.parse(text) as { message?: unknown; error?: unknown }
    const raw = body.message ?? body.error
    const msg =
      typeof raw === 'string'
        ? raw
        : Array.isArray(raw)
          ? raw.join('; ')
          : raw && typeof raw === 'object'
            ? Object.entries(raw as Record<string, unknown>)
                .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : String(v)}`)
                .join('; ')
            : ''
    return msg ? ` — ${msg.slice(0, 300)}` : ''
  } catch {
    return ''
  }
}

export class GitLabClient implements GitProviderClient {
  private readonly token: string
  private readonly baseUrl: string
  private readonly projectId: number

  constructor(token: string, baseUrl: string, projectId: number) {
    const url = secureBaseUrl(baseUrl)
    this.token = token
    this.baseUrl = url
    this.projectId = projectId
  }

  async createPullRequest(params: CreatePullRequestParams): Promise<PullRequestResult & { warnings?: string[] }> {
    const warnings: string[] = []
    const reviewerIds: number[] = []
    for (const username of params.reviewers ?? []) {
      try {
        const users = await this.request<Array<{ id: number; username: string }>>(
          'GET',
          `/api/v4/users?${new URLSearchParams({ username })}`,
        )
        const user = users?.find((u) => u.username === username)
        if (user) reviewerIds.push(user.id)
        else warnings.push(`Revisor no encontrado en GitLab: ${username}`)
      } catch (err) {
        warnings.push(`No se pudo resolver el revisor ${username}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    const title = params.draft && !/^(draft|wip):/i.test(params.title) ? `Draft: ${params.title}` : params.title
    const res = await this.request<GitLabMRResponse>('POST', `/api/v4/projects/${this.projectId}/merge_requests`, {
      title,
      description: params.body ?? '',
      source_branch: params.head,
      target_branch: params.base,
      ...(params.labels?.length ? { labels: params.labels.join(',') } : {}),
      ...(reviewerIds.length ? { reviewer_ids: reviewerIds } : {}),
    })

    return {
      provider: 'gitlab',
      url: res.web_url,
      iid: res.iid,
      title: res.title,
      state: res.state,
      ...(warnings.length ? { warnings } : {}),
    }
  }

  async getPullRequestStatus(head: string): Promise<PullRequestStatus | null> {
    const list = async (state?: string) =>
      this.request<GitLabMRResponse[]>(
        'GET',
        `/api/v4/projects/${this.projectId}/merge_requests?${new URLSearchParams({ source_branch: head, order_by: 'updated_at', ...(state ? { state } : {}) })}`,
      )
    const found = (await list('opened'))?.[0] ?? (await list())?.[0]
    if (!found) return null
    const mr = await this.request<GitLabMRResponse>('GET', `/api/v4/projects/${this.projectId}/merge_requests/${found.iid}`)
    const approvals = await this.request<{ approved_by?: Array<{ user: { username: string } }> }>(
      'GET',
      `/api/v4/projects/${this.projectId}/merge_requests/${found.iid}/approvals`,
    ).catch(() => ({ approved_by: [] }))
    const details = mr.head_pipeline ? [{ name: 'pipeline', status: mr.head_pipeline.status }] : []
    return {
      provider: 'gitlab',
      url: mr.web_url,
      number: mr.iid,
      title: mr.title,
      state: mr.state,
      draft: Boolean(mr.draft ?? mr.work_in_progress),
      merged: mr.state === 'merged',
      base: mr.target_branch ?? '',
      head: mr.source_branch ?? head,
      mergeable: mr.detailed_merge_status ?? mr.merge_status ?? null,
      checks: { state: aggregateChecks(details), details },
      reviews: { approvals: (approvals?.approved_by ?? []).map((a) => a.user.username), changesRequested: [], pending: [] },
    }
  }

  async findPullRequest(head: string): Promise<PullRequestResult | null> {
    const params = new URLSearchParams({
      source_branch: head,
      state: 'opened',
    })

    const results = await this.request<GitLabMRResponse[]>('GET', `/api/v4/projects/${this.projectId}/merge_requests?${params}`)

    if (!results || results.length === 0) return null

    const mr = results[0]
    return {
      provider: 'gitlab',
      url: mr.web_url,
      iid: mr.iid,
      title: mr.title,
      state: mr.state,
    }
  }

  /**
   * Obtener el project ID de GitLab a partir de owner/repo.
   * Se usa durante df_project_setup.
   */
  static async getProjectId(token: string, baseUrl: string, owner: string, repo: string): Promise<number> {
    const encodedPath = encodeURIComponent(`${owner}/${repo}`)
    const url = `${secureBaseUrl(baseUrl)}/api/v4/projects/${encodedPath}`

    const res = await fetch(url, {
      headers: {
        'PRIVATE-TOKEN': token,
        Accept: 'application/json',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    })

    if (!res.ok) {
      if (res.status === 401) {
        throw new Error('Token de GitLab invalido. Verifica tus credenciales.')
      }
      if (res.status === 404) {
        throw new Error(`Proyecto GitLab no encontrado: ${owner}/${repo}`)
      }
      throw new Error(`GitLab: HTTP ${res.status}`)
    }

    const project = (await res.json()) as GitLabProjectResponse
    return project.id
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const url = `${this.baseUrl}${path}`
    const headers: Record<string, string> = {
      'PRIVATE-TOKEN': this.token,
      Accept: 'application/json',
    }

    const init: RequestInit = {
      method,
      headers,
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
        throw new Error('GitLab no responde (timeout 30s)', { cause: err })
      }
      throw new Error(`GitLab no accesible: ${err instanceof Error ? err.message : String(err)}`, { cause: err })
    }

    if (!res.ok) {
      const detail = await gitlabErrorDetail(res)
      if (res.status === 401) {
        throw new Error('Token de GitLab invalido o caducado. Usa df_project_update para actualizar.')
      }
      if (res.status === 403) {
        throw new Error(`GitLab: sin permisos (el token necesita scope 'api' y rol Developer o superior)${detail}`)
      }
      if (res.status === 404) {
        throw new Error(`Recurso no encontrado en GitLab: ${path}`)
      }
      if (res.status === 409) {
        throw new Error(`GitLab: ya existe un merge request para esta rama${detail}`)
      }
      throw new Error(`GitLab: HTTP ${res.status}${detail}`)
    }

    return (await res.json()) as T
  }
}
