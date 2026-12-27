import type { PullRequestResult } from '../types.js'

export interface CreatePullRequestParams {
  title: string
  body?: string
  head: string
  base: string
  draft?: boolean
  reviewers?: string[]
  labels?: string[]
}

export interface CreateMergeRequestParams {
  title: string
  description?: string
  sourceBranch: string
  targetBranch: string
}

export interface PullRequestStatus {
  provider: 'github' | 'gitlab'
  url: string
  number: number
  title: string
  state: string
  draft: boolean
  merged: boolean
  base: string
  head: string
  mergeable: string | null
  checks: { state: 'success' | 'failure' | 'pending' | 'none'; details: Array<{ name: string; status: string }> }
  reviews: { approvals: string[]; changesRequested: string[]; pending: string[] }
}

export interface GitProviderClient {
  createPullRequest(params: CreatePullRequestParams): Promise<PullRequestResult & { warnings?: string[] }>
  findPullRequest(head: string): Promise<PullRequestResult | null>
  /** Most recent PR/MR for the branch in any state (open first). */
  getPullRequestStatus(head: string): Promise<PullRequestStatus | null>
}

export function aggregateChecks(details: Array<{ name: string; status: string }>): PullRequestStatus['checks']['state'] {
  if (details.length === 0) return 'none'
  if (details.some((d) => ['failure', 'failed', 'error', 'cancelled', 'canceled', 'timed_out', 'action_required'].includes(d.status)))
    return 'failure'
  if (details.every((d) => ['success', 'neutral', 'skipped', 'passed'].includes(d.status))) return 'success'
  return 'pending'
}

export function secureHttpsBase(baseUrl: string, label: string): string {
  const url = new URL(baseUrl)
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new Error(`La URL de ${label} debe usar HTTPS para proteger las credenciales.`)
  }
  return baseUrl.replace(/\/+$/, '')
}
