export const DOWNLOAD_LIMIT = 100 * 1024 * 1024
import type { ProjectConfig, JiraIssue, JiraTransition } from '../types.js'
import { resolveSecret } from '../secrets.js'
import type { JiraServerInfo, JiraIssueResponse, JiraSearchResponse, JiraTransitionsResponse, JiraMyselfResponse } from './types.js'

type ChangelogHistory = { created: string; items?: Array<{ field: string; to?: string | null }> }

export class JiraClient {
  private readonly baseUrl: string
  private readonly apiVersion: '2' | '3'
  private readonly authHeader: string

  constructor(config: ProjectConfig) {
    const url = config.jiraUrl.replace(/\/+$/, '')
    if (!/^https:\/\//i.test(url)) {
      throw new Error('La URL de Jira debe usar HTTPS para proteger las credenciales.')
    }
    this.baseUrl = url
    this.apiVersion = config.jiraApiVersion
    this.authHeader = this.buildAuthHeader(config)
  }

  private buildAuthHeader(config: ProjectConfig): string {
    if (config.jiraAuth.type === 'cloud') {
      const { email, apiToken } = config.jiraAuth
      const encoded = Buffer.from(`${resolveSecret(email)}:${resolveSecret(apiToken)}`).toString('base64')
      return `Basic ${encoded}`
    }
    return `Bearer ${resolveSecret(config.jiraAuth.pat)}`
  }

  async getAttachments(
    issueKey: string,
  ): Promise<Array<{ id: string; filename: string; size: number; mimeType: string; content: string }>> {
    if (!/^[A-Z][A-Z0-9_]+-\d+$/.test(issueKey)) throw new Error('Issue key invalido')
    const issue = await this.request<{
      key: string
      fields?: { attachment?: Array<{ id: string; filename: string; size: number; mimeType: string; content: string }> }
    }>('GET', `/rest/api/${this.apiVersion}/issue/${issueKey}?fields=attachment`)
    if (issue.key !== issueKey || !Array.isArray(issue.fields?.attachment)) throw new Error('No se pudo verificar el ticket y sus adjuntos')
    return issue.fields.attachment.map((a) => {
      const id: unknown = a.id
      if (
        !((typeof id === 'string' && /^\d+$/.test(id)) || (typeof id === 'number' && Number.isSafeInteger(id) && id >= 0)) ||
        typeof a.filename !== 'string' ||
        !a.filename.trim() ||
        a.filename.length > 255 ||
        typeof a.content !== 'string' ||
        !Number.isSafeInteger(a.size) ||
        a.size < 0 ||
        typeof a.mimeType !== 'string'
      )
        throw new Error('Metadatos de adjunto invalidos')
      return { id: String(id), filename: a.filename, size: a.size, mimeType: a.mimeType, content: a.content }
    })
  }

  async downloadAttachment(
    issueKey: string,
    attachmentId: string,
  ): Promise<{ attachment: Awaited<ReturnType<JiraClient['getAttachments']>>[number]; bytes: Buffer }> {
    if (!/^\d+$/.test(attachmentId)) throw new Error('ID invalido')
    const attachment = (await this.getAttachments(issueKey)).find((a) => a.id === attachmentId)
    if (!attachment) throw new Error('Adjunto no pertenece al ticket')
    const limit = DOWNLOAD_LIMIT
    if (attachment.size > limit) throw new Error('Adjunto excede limite 100 MiB')
    const base = new URL(this.baseUrl)
    let url = new URL(this.attachmentUrl(attachment))
    const signal = AbortSignal.timeout(180_000)
    for (let hop = 0; hop <= 3; hop++) {
      const sameOrigin = url.origin === base.origin
      if (
        url.protocol !== 'https:' ||
        url.username ||
        url.password ||
        (!sameOrigin &&
          (this.apiVersion !== '3' ||
            !['api.media.atlassian.com', 'attachment-cdn.atlassian.com'].includes(url.hostname) ||
            (url.port && url.port !== '443')))
      )
        throw new Error('Redireccion de adjunto no permitida')
      const res = await fetch(url.href, { headers: sameOrigin ? { Authorization: this.authHeader } : {}, redirect: 'manual', signal })
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        const location = res.headers.get('location')
        await res.body?.cancel()
        if (!location) throw new Error('Redireccion sin destino')
        url = new URL(location, url)
        continue
      }
      if (!res.ok) {
        await res.body?.cancel()
        throw new Error(`Descarga Jira HTTP ${res.status}`)
      }
      if (Number(res.headers.get('content-length')) > limit) {
        await res.body?.cancel()
        throw new Error('Descarga excede limite 100 MiB')
      }
      const reader = res.body?.getReader()
      if (!reader) throw new Error('Descarga sin contenido')
      const chunks: Uint8Array[] = []
      let size = 0
      try {
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          size += value.byteLength
          if (size > limit) throw new Error('Descarga excede limite 100 MiB')
          chunks.push(value)
        }
      } catch (err) {
        await reader.cancel().catch(() => {})
        throw err
      } finally {
        reader.releaseLock()
      }
      if (size !== attachment.size) throw new Error('Tamano descargado no coincide con metadatos')
      return { attachment, bytes: Buffer.concat(chunks) }
    }
    throw new Error('Demasiadas redirecciones')
  }

  /** Resolve the Media Services UUID from Jira's authenticated redirect, never from numeric attachment IDs.
   * The redirect shape is an integration assumption, not a guaranteed public Media API contract.
   * Do not follow the signed URL or expose its query tokens.
   */
  async attachmentMediaId(issueKey: string, attachmentId: string): Promise<string> {
    if (this.apiVersion !== '3' || !/^\d+$/.test(attachmentId)) throw new Error('Media requiere Cloud e ID valido')
    if (!(await this.getAttachments(issueKey)).some((a) => a.id === attachmentId)) throw new Error('Adjunto no pertenece al ticket')
    let res: Response
    try {
      res = await fetch(`${this.baseUrl}/rest/api/3/attachment/content/${attachmentId}?redirect=true`, {
        headers: { Authorization: this.authHeader },
        redirect: 'manual',
        signal: AbortSignal.timeout(180_000),
      })
    } catch {
      throw new Error('No se pudo resolver media UUID; sin fallback a links')
    }
    const location = res.headers.get('location')
    await res.body?.cancel()
    if (![301, 302, 303, 307, 308].includes(res.status) || !location)
      throw new Error('Media UUID no disponible en redirect autenticado; sin fallback a links')
    let url: URL
    try {
      url = new URL(location)
    } catch {
      throw new Error('Redirect media invalido')
    }
    const match = /^\/file\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(?:binary|image)$/i.exec(url.pathname)
    if (url.protocol !== 'https:' || url.hostname !== 'api.media.atlassian.com' || url.port || url.username || url.password || !match)
      throw new Error('Redirect media no soportado; sin fallback a links')
    return match[1]
  }

  async uploadAttachment(issueKey: string, filename: string, mimeType: string, bytes: Uint8Array): Promise<Array<{ id: string }>> {
    if (!/^[A-Z][A-Z0-9_]+-\d+$/.test(issueKey)) throw new Error('Issue key invalido')
    const form = new FormData()
    form.append('file', new Blob([new Uint8Array(bytes)], { type: mimeType }), filename)
    const response = await this.request<Array<{ id: unknown }>>('POST', `/rest/api/${this.apiVersion}/issue/${issueKey}/attachments`, form)
    if (!Array.isArray(response)) throw new Error('POST enviado sin metadatos verificables')
    return response.map((a) => {
      if (
        !a ||
        !((typeof a.id === 'string' && /^\d+$/.test(a.id)) || (typeof a.id === 'number' && Number.isSafeInteger(a.id) && a.id >= 0))
      )
        throw new Error('POST enviado sin ID verificable')
      return { id: String(a.id) }
    })
  }

  attachmentUrl(attachment: { id: string; content: string }): string {
    const base = new URL(this.baseUrl)
    const url = new URL(attachment.content)
    const prefix = base.pathname.replace(/\/$/, '')
    const allowedPath =
      url.pathname.startsWith(`${prefix}/secure/attachment/${attachment.id}/`) ||
      url.pathname === `${prefix}/rest/api/${this.apiVersion}/attachment/content/${attachment.id}` ||
      (this.apiVersion === '3' && prefix === '' && url.pathname === `/jira/rest/api/3/attachment/content/${attachment.id}`)
    if (
      !/^\d+$/.test(attachment.id) ||
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.origin !== base.origin ||
      !allowedPath ||
      /[[\]|\r\n]/.test(url.href)
    )
      throw new Error('URL de adjunto fuera del endpoint Jira verificado')
    return url.href
  }

  async addAttachmentComment(issueKey: string, body: unknown): Promise<{ id: string }> {
    if (!/^[A-Z][A-Z0-9_]+-\d+$/.test(issueKey)) throw new Error('Issue key invalido')
    return this.request('POST', `/rest/api/${this.apiVersion}/issue/${issueKey}/comment`, { body })
  }

  async getAttachmentComment(issueKey: string, commentId: string): Promise<{ id: string; body: unknown }> {
    if (!/^[A-Z][A-Z0-9_]+-\d+$/.test(issueKey) || !/^\d+$/.test(commentId)) throw new Error('ID invalido')
    return this.request('GET', `/rest/api/${this.apiVersion}/issue/${issueKey}/comment/${commentId}`)
  }

  // ── Public API ──

  async getChecklistFields(): Promise<Array<{ id: string; name: string; custom?: boolean; schema?: { type?: string; custom?: string } }>> {
    return this.request('GET', '/rest/api/2/field')
  }

  async getChecklistRaw(issueKey: string, fieldId: string): Promise<string> {
    if (!/^customfield_\d+$/.test(fieldId)) throw new Error('fieldId invalido')
    const issue = await this.request<{ fields?: Record<string, unknown> }>('GET', `/rest/api/2/issue/${issueKey}?fields=${fieldId}`)
    const raw = issue.fields?.[fieldId]
    if (typeof raw !== 'string') throw new Error('El campo checklist debe ser string; ausente/null no se asume vacio')
    return raw
  }

  async getAssignedChecklistRaw(issueKey: string, fieldId: string): Promise<string> {
    if (!/^customfield_\d+$/.test(fieldId)) throw new Error('fieldId invalido')
    const user = await this.request<JiraMyselfResponse>('GET', '/rest/api/2/myself')
    const issue = await this.request<{ fields?: Record<string, unknown> & { assignee?: { name?: string } } }>(
      'GET',
      `/rest/api/2/issue/${issueKey}?fields=${fieldId},assignee`,
    )
    const owner = issue.fields?.assignee?.name
    if (typeof user.name !== 'string' || !user.name.trim() || typeof owner !== 'string' || !owner.trim() || owner !== user.name)
      throw new Error('Solo se puede editar un issue asignado al usuario actual con identidad verificable')
    const raw = issue.fields?.[fieldId]
    if (typeof raw !== 'string') throw new Error('El campo checklist debe ser string; ausente/null no se asume vacio')
    return raw
  }

  async updateChecklistRaw(issueKey: string, fieldId: string, raw: string): Promise<void> {
    if (!/^customfield_\d+$/.test(fieldId) || typeof raw !== 'string') throw new Error('Campo checklist invalido')
    await this.request('PUT', `/rest/api/2/issue/${issueKey}`, { fields: { [fieldId]: raw } })
  }

  async getServerInfo(): Promise<JiraServerInfo> {
    return this.request<JiraServerInfo>('GET', '/rest/api/2/serverInfo')
  }

  async searchIssues(jql: string, maxResults = 50): Promise<JiraIssue[]> {
    let response: JiraSearchResponse

    if (this.apiVersion === '3') {
      // Jira Cloud — usa el nuevo endpoint /rest/api/3/search/jql
      const params = new URLSearchParams({
        jql,
        maxResults: String(maxResults),
        fields: 'summary,status,priority,assignee,reporter,labels,updated,created',
      })
      response = await this.request<JiraSearchResponse>('GET', `/rest/api/3/search/jql?${params}`)
    } else {
      // Jira Server — usa /rest/api/2/search (POST)
      response = await this.request<JiraSearchResponse>('POST', '/rest/api/2/search', {
        jql,
        maxResults,
        fields: ['summary', 'status', 'priority', 'assignee', 'reporter', 'labels', 'updated', 'created'],
      })
    }

    return response.issues.map((issue) => this.mapIssue(issue))
  }

  async getIssue(issueKey: string): Promise<JiraIssue> {
    const response = await this.request<JiraIssueResponse>('GET', `/rest/api/${this.apiVersion}/issue/${issueKey}`)
    return this.mapIssue(response)
  }

  async getRawDescription(issueKey: string): Promise<unknown> {
    const issue = await this.request<JiraIssueResponse>('GET', `/rest/api/${this.apiVersion}/issue/${issueKey}`)
    if (!issue.fields || !Object.prototype.hasOwnProperty.call(issue.fields, 'description')) {
      throw new Error('Jira no devolvio la descripcion; no se puede asumir que esta vacia')
    }
    return issue.fields.description
  }

  async getAssignedRawDescription(issueKey: string): Promise<unknown> {
    const currentUser = await this.request<JiraMyselfResponse>('GET', `/rest/api/${this.apiVersion}/myself`)
    const issue = await this.request<JiraIssueResponse>('GET', `/rest/api/${this.apiVersion}/issue/${issueKey}`)
    const assignee = issue.fields?.assignee
    const assigneeId = this.apiVersion === '3' ? assignee?.accountId : assignee?.name
    const currentId = this.apiVersion === '3' ? currentUser.accountId : currentUser.name
    if (
      typeof assigneeId !== 'string' ||
      !assigneeId.trim() ||
      typeof currentId !== 'string' ||
      !currentId.trim() ||
      assigneeId !== currentId
    ) {
      throw new Error('Solo se puede editar un issue asignado al usuario actual con identidad verificable')
    }
    if (!issue.fields || !Object.prototype.hasOwnProperty.call(issue.fields, 'description')) {
      throw new Error('Jira no devolvio la descripcion; no se puede asumir que esta vacia')
    }
    return issue.fields.description
  }

  readableDescription(description: unknown): string | null {
    return typeof description === 'string' ? description : this.extractDescription(description)
  }

  async isAssignedToCurrentUser(issueKey: string): Promise<boolean> {
    const issue = await this.request<JiraIssueResponse>('GET', `/rest/api/${this.apiVersion}/issue/${issueKey}`)
    const currentUser = await this.request<JiraMyselfResponse>('GET', `/rest/api/${this.apiVersion}/myself`)
    const assignee = issue.fields?.assignee
    const assigneeId = this.apiVersion === '3' ? assignee?.accountId : assignee?.name
    const currentId = this.apiVersion === '3' ? currentUser.accountId : currentUser.name
    return (
      typeof assigneeId === 'string' &&
      assigneeId.trim().length > 0 &&
      typeof currentId === 'string' &&
      currentId.trim().length > 0 &&
      assigneeId === currentId
    )
  }

  async updateRawDescription(issueKey: string, description: unknown): Promise<void> {
    await this.request('PUT', `/rest/api/${this.apiVersion}/issue/${issueKey}`, { fields: { description } })
  }

  async updateDescription(issueKey: string, description: string): Promise<void> {
    const value =
      this.apiVersion === '3'
        ? {
            type: 'doc',
            version: 1,
            content: description.split(/\r\n|\r|\n/).map((line) => ({
              type: 'paragraph',
              content: line ? [{ type: 'text', text: line }] : [],
            })),
          }
        : description
    await this.request('PUT', `/rest/api/${this.apiVersion}/issue/${issueKey}`, { fields: { description: value } })
  }

  async getTransitions(issueKey: string): Promise<JiraTransition[]> {
    const response = await this.request<JiraTransitionsResponse>('GET', `/rest/api/${this.apiVersion}/issue/${issueKey}/transitions`)
    return response.transitions.map((t) => ({
      id: t.id,
      name: t.name,
      to: { name: t.to.name, id: t.to.id, statusCategory: t.to.statusCategory },
    }))
  }

  async transitionIssue(issueKey: string, transitionId: string): Promise<void> {
    await this.request('POST', `/rest/api/${this.apiVersion}/issue/${issueKey}/transitions`, { transition: { id: transitionId } })
  }

  async addComment(issueKey: string, body: string): Promise<{ id: string; body: string }> {
    // Cloud v3 usa ADF, Server v2 usa string plano
    const commentBody =
      this.apiVersion === '3'
        ? { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: body }] }] }
        : body

    const response = await this.request<{ id: string; body: unknown }>('POST', `/rest/api/${this.apiVersion}/issue/${issueKey}/comment`, {
      body: commentBody,
    })

    return { id: response.id, body }
  }

  /** Posts a comment given as ADF (Cloud v3) or wiki markup (Server v2). */
  async addRichComment(issueKey: string, adf: unknown, wiki: string): Promise<{ id: string }> {
    const response = await this.request<{ id: string }>('POST', `/rest/api/${this.apiVersion}/issue/${issueKey}/comment`, {
      body: this.apiVersion === '3' ? adf : wiki,
    })
    return { id: response.id }
  }

  // ── Agile boards ──

  async listBoards(projectKey: string): Promise<Array<{ id: number; name: string; type: string; projectKey?: string }>> {
    const res = await this.request<{ values?: Array<{ id: number; name: string; type: string; location?: { projectKey?: string } }> }>(
      'GET',
      `/rest/agile/1.0/board?projectKeyOrId=${encodeURIComponent(projectKey)}&maxResults=50`,
    )
    return (res.values ?? []).map((b) => ({ id: b.id, name: b.name, type: b.type, projectKey: b.location?.projectKey }))
  }

  async getBoard(boardId: number): Promise<{ id: number; name: string; type: string; projectKey?: string }> {
    const b = await this.request<{ id: number; name: string; type: string; location?: { projectKey?: string } }>(
      'GET',
      `/rest/agile/1.0/board/${boardId}`,
    )
    return { id: b.id, name: b.name, type: b.type, projectKey: b.location?.projectKey }
  }

  async getBoardColumns(boardId: number): Promise<Array<{ name: string; statusIds: string[] }>> {
    const res = await this.request<{ columnConfig?: { columns?: Array<{ name: string; statuses?: Array<{ id: string }> }> } }>(
      'GET',
      `/rest/agile/1.0/board/${boardId}/configuration`,
    )
    return (res.columnConfig?.columns ?? []).map((c) => ({ name: c.name, statusIds: (c.statuses ?? []).map((st) => String(st.id)) }))
  }

  async getStatusNames(): Promise<Map<string, string>> {
    const res = await this.request<Array<{ id: string; name: string }>>('GET', `/rest/api/${this.apiVersion}/status`)
    return new Map((res ?? []).map((st) => [String(st.id), st.name]))
  }

  /** Current status, when the issue last entered it (from changelog) and attachments with creation date. */
  async getStatusAndAttachments(issueKey: string): Promise<{
    statusId: string
    statusName: string
    enteredStatusAt: string | null
    attachments: Array<{ id: string; filename: string; mimeType: string; created: string }>
  }> {
    const raw = await this.request<{
      fields?: {
        status?: { id: string; name: string }
        attachment?: Array<{ id: string; filename: string; mimeType: string; created: string }>
      }
      changelog?: { histories?: Array<{ created: string; items?: Array<{ field: string; to?: string | null }> }> }
    }>('GET', `/rest/api/${this.apiVersion}/issue/${issueKey}?fields=status,attachment&expand=changelog`)
    const statusId = String(raw.fields?.status?.id ?? '')
    const latestEntry = (histories: ChangelogHistory[]) => {
      let entered: string | null = null
      for (const h of histories) {
        if ((h.items ?? []).some((i) => i.field === 'status' && String(i.to ?? '') === statusId)) {
          if (!entered || Date.parse(h.created) > Date.parse(entered)) entered = h.created
        }
      }
      return entered
    }
    // The embedded changelog is capped (100 entries). On Cloud, page the dedicated endpoint from the newest
    // page backwards so long-lived issues still report when they really entered their current status.
    let entered: string | null
    if (this.apiVersion === '3') {
      try {
        entered = await this.enteredStatusFromChangelog(issueKey, latestEntry)
      } catch {
        entered = latestEntry(raw.changelog?.histories ?? [])
      }
    } else {
      entered = latestEntry(raw.changelog?.histories ?? [])
    }
    return {
      statusId,
      statusName: raw.fields?.status?.name ?? 'Unknown',
      enteredStatusAt: entered,
      attachments: (raw.fields?.attachment ?? []).map((a) => ({
        id: String(a.id),
        filename: a.filename,
        mimeType: a.mimeType,
        created: a.created,
      })),
    }
  }

  private async enteredStatusFromChangelog(
    issueKey: string,
    latestEntry: (h: ChangelogHistory[]) => string | null,
  ): Promise<string | null> {
    type Page = { total?: number; values?: ChangelogHistory[] }
    const pageSize = 100
    const first = await this.request<Page>('GET', `/rest/api/3/issue/${issueKey}/changelog?startAt=0&maxResults=1`)
    const total = first.total ?? 0
    // newest page first, at most 10 pages (1000 entries)
    for (let start = Math.max(0, total - pageSize), pages = 0; pages < 10; start = Math.max(0, start - pageSize), pages++) {
      const page = await this.request<Page>('GET', `/rest/api/3/issue/${issueKey}/changelog?startAt=${start}&maxResults=${pageSize}`)
      const found = latestEntry(page.values ?? [])
      if (found || start === 0) return found
    }
    return null
  }

  async assignIssue(issueKey: string, accountId: string): Promise<void> {
    // Cloud usa accountId, Server usa name
    const body = this.apiVersion === '3' ? { accountId } : { name: accountId }
    await this.request('PUT', `/rest/api/${this.apiVersion}/issue/${issueKey}/assignee`, body)
  }

  /** Log work. Jira requires started as yyyy-MM-dd'T'HH:mm:ss.SSSZ (local offset). */
  async addWorklog(
    issueKey: string,
    timeSpentSeconds: number,
    started: Date,
    comment?: string,
  ): Promise<{ id: string; timeSpent?: string }> {
    const pad = (n: number, w = 2) => String(Math.abs(n)).padStart(w, '0')
    const offset = -started.getTimezoneOffset()
    const startedStr = `${started.getFullYear()}-${pad(started.getMonth() + 1)}-${pad(started.getDate())}T${pad(started.getHours())}:${pad(started.getMinutes())}:${pad(started.getSeconds())}.${pad(started.getMilliseconds(), 3)}${offset >= 0 ? '+' : '-'}${pad(Math.floor(Math.abs(offset) / 60))}${pad(Math.abs(offset) % 60)}`
    const body: Record<string, unknown> = { timeSpentSeconds, started: startedStr }
    if (comment) {
      body.comment =
        this.apiVersion === '3'
          ? { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: comment }] }] }
          : comment
    }
    const res = await this.request<{ id: string; timeSpent?: string }>(
      'POST',
      `/rest/api/${this.apiVersion}/issue/${issueKey}/worklog`,
      body,
    )
    return { id: String(res?.id ?? ''), timeSpent: res?.timeSpent }
  }

  async getCurrentUser(): Promise<{ accountId: string; displayName: string }> {
    const response = await this.request<JiraMyselfResponse>('GET', `/rest/api/${this.apiVersion}/myself`)
    // Cloud usa accountId, Server usa name
    return {
      accountId: response.accountId ?? response.name ?? response.displayName,
      displayName: response.displayName,
    }
  }

  // ── Static: detect Jira type from serverInfo ──

  static async detect(jiraUrl: string, authHeader: string): Promise<{ jiraType: 'cloud' | 'server'; jiraApiVersion: '2' | '3' }> {
    const cleanUrl = jiraUrl.replace(/\/+$/, '')
    if (!/^https:\/\//i.test(cleanUrl)) {
      throw new Error('La URL de Jira debe usar HTTPS para proteger las credenciales.')
    }
    const url = `${cleanUrl}/rest/api/2/serverInfo`
    const res = await fetch(url, {
      headers: {
        Authorization: authHeader,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(15_000),
    })

    if (!res.ok) {
      if (res.status === 401 || res.status === 403) {
        throw new Error('Credenciales de Jira invalidas o sin permisos')
      }
      throw new Error(`Jira no accesible: HTTP ${res.status}`)
    }

    const info = (await res.json()) as JiraServerInfo

    // Cloud tiene deploymentType 'Cloud', Server tiene 'Server' o 'DataCenter'
    const isCloud = info.deploymentType === 'Cloud'
    return {
      jiraType: isCloud ? 'cloud' : 'server',
      jiraApiVersion: isCloud ? '3' : '2',
    }
  }

  // ── Private ──

  private async request<T>(method: string, path: string, body?: unknown): Promise<T>
  private async request(method: string, path: string, body?: unknown): Promise<unknown> {
    const url = `${this.baseUrl}${path}`
    const headers: Record<string, string> = {
      Authorization: this.authHeader,
      Accept: 'application/json',
    }

    // Uploads may be large (up to 100 MiB); regular API calls should answer quickly.
    const timeoutMs = body instanceof FormData ? 180_000 : 30_000
    const init: RequestInit = {
      method,
      headers,
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    }

    if (body instanceof FormData) {
      headers['X-Atlassian-Token'] = 'no-check'
      init.body = body
    } else if (body) {
      headers['Content-Type'] = 'application/json'
      init.body = JSON.stringify(body)
    }

    let res: Response
    try {
      res = await fetch(url, init)
    } catch (err) {
      if (err instanceof DOMException && err.name === 'TimeoutError') {
        throw new Error(`Jira no responde (timeout ${timeoutMs / 1000}s)`, { cause: err })
      }
      throw new Error(`Jira no accesible: ${err instanceof Error ? err.message : String(err)}`, { cause: err })
    }

    if (!res.ok) {
      if (res.status === 401 || res.status === 403) {
        throw new Error('Credenciales de Jira invalidas o sin permisos. Usa df_project_update para actualizar.')
      }
      if (res.status === 404) {
        throw new Error(`Recurso no encontrado en Jira: ${path}`)
      }
      const text = await res.text().catch(() => '')
      throw new Error(`Error de Jira: HTTP ${res.status} — ${text}`)
    }

    // Algunas respuestas (como transition POST) no tienen body
    const text = await res.text()
    if (!text) return undefined
    return JSON.parse(text)
  }

  private mapIssue(raw: JiraIssueResponse): JiraIssue {
    const f = raw.fields
    if (!f) {
      return {
        key: raw.key,
        summary: '(sin datos)',
        description: null,
        status: { name: 'Unknown', id: '0' },
        priority: { name: 'None', id: '0' },
        assignee: null,
        reporter: { displayName: 'Unknown' },
        labels: [],
        components: [],
        subtasks: [],
        comments: [],
        created: '',
        updated: '',
      }
    }
    return {
      key: raw.key,
      summary: f.summary ?? '(sin titulo)',
      description: this.extractDescription(f.description),
      status: { name: f.status?.name ?? 'Unknown', id: f.status?.id ?? '0' },
      priority: { name: f.priority?.name ?? 'None', id: f.priority?.id ?? '0' },
      assignee: f.assignee
        ? {
            accountId: f.assignee.accountId ?? f.assignee.name ?? f.assignee.displayName,
            displayName: f.assignee.displayName,
            emailAddress: f.assignee.emailAddress,
          }
        : null,
      reporter: f.reporter ? { displayName: f.reporter.displayName, emailAddress: f.reporter.emailAddress } : { displayName: 'Unknown' },
      labels: f.labels ?? [],
      components: (f.components ?? []).map((c) => ({ name: c.name })),
      subtasks: (f.subtasks ?? []).map((s) => ({
        key: s.key,
        summary: s.fields?.summary ?? '',
        status: s.fields?.status?.name ?? 'Unknown',
      })),
      comments: (f.comment?.comments ?? []).map((c) => ({
        author: c.author?.displayName ?? 'Unknown',
        body: this.extractDescription(c.body) ?? '',
        created: c.created,
      })),
      created: f.created ?? '',
      updated: f.updated ?? '',
    }
  }

  private extractDescription(desc: unknown): string | null {
    if (!desc) return null
    if (typeof desc === 'string') return desc

    // Jira Cloud v3 usa ADF (Atlassian Document Format)
    // Extraer texto plano recursivamente
    if (typeof desc === 'object' && desc !== null && 'content' in desc) {
      return this.extractAdfText(desc)
    }

    return String(desc)
  }

  private extractAdfText(node: unknown): string {
    if (!node || typeof node !== 'object') return ''

    const n = node as Record<string, unknown>

    const attrs = n.attrs && typeof n.attrs === 'object' ? (n.attrs as Record<string, unknown>) : {}
    if ((n.type === 'inlineCard' || n.type === 'blockCard') && typeof attrs.url === 'string') return attrs.url
    if (n.type === 'text' && typeof n.text === 'string') {
      const links = Array.isArray(n.marks)
        ? n.marks.filter(
            (mark): mark is { type: string; attrs: { href: string } } =>
              !!mark && typeof mark === 'object' && mark.type === 'link' && typeof mark.attrs?.href === 'string',
          )
        : []
      return (
        n.text +
        links
          .filter((link) => link.attrs.href !== n.text)
          .map((link) => ` (${link.attrs.href})`)
          .join('')
      )
    }

    if (n.type === 'hardBreak') return '\n'

    if (Array.isArray(n.content)) {
      if (n.type === 'bulletList' || n.type === 'orderedList') {
        return n.content
          .map((child: unknown, index: number) => {
            const start = typeof attrs.order === 'number' ? attrs.order : 1
            const prefix = n.type === 'bulletList' ? '- ' : `${start + index}. `
            return prefix + this.extractAdfText(child).trimEnd() + '\n'
          })
          .join('')
      }
      const inner = n.content.map((child: unknown) => this.extractAdfText(child)).join(n.type === 'tableRow' ? ' | ' : '')
      if (n.type === 'heading') {
        const level = typeof attrs.level === 'number' ? Math.min(6, Math.max(1, attrs.level)) : 1
        return `${'#'.repeat(level)} ${inner}\n`
      }
      if (n.type === 'taskItem') {
        const attrs = n.attrs && typeof n.attrs === 'object' ? (n.attrs as Record<string, unknown>) : {}
        return `${attrs.state === 'DONE' ? '[x]' : attrs.state === 'TODO' ? '[ ]' : '[?]'} ${inner}\n`
      }
      if (n.type === 'tableRow') return inner.replace(/\n+\s*\|\s*/g, ' | ').trimEnd() + '\n'
      // Separar bloques (paragraph, heading, etc.) con newlines
      const blockTypes = ['paragraph', 'heading', 'bulletList', 'orderedList', 'blockquote', 'codeBlock', 'listItem']
      if (blockTypes.includes(n.type as string)) {
        return inner + '\n'
      }
      return inner
    }

    return ''
  }
}
