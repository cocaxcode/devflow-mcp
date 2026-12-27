import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { registerChecklistTools } from './checklist.js'
import type { Storage } from '../lib/storage.js'
import { JiraClient } from '../lib/jira/client.js'
import { descriptionRevision, editDescription } from '../lib/jira/description.js'
import { markdownDescription } from '../lib/jira/markdown-description.js'
import { applyBuiltinRules, applyRule, blockedResult, evaluateCustomRules } from '../lib/rules.js'
import { findColumnOfStatus, hasEvidence, loadBoards } from '../lib/boards.js'

/** Escapa caracteres especiales en valores JQL para prevenir inyección */
function escapeJql(value: string): string {
  // JQL reserved chars: + - & | ! ( ) { } [ ] ^ ~ * ? \ : "
  return value.replace(/([+\-&|!(){}[\]^~*?\\:"])/g, '\\$1')
}

/** Valida formato de issue key (PROJECT-123) */
function isValidIssueKey(key: string): boolean {
  return /^[A-Z][A-Z0-9_]+-\d+$/.test(key)
}

export async function checkOwnIssueRule(
  storage: Storage,
  client: JiraClient,
  issueKey: string,
  projectName?: string,
): Promise<string | null> {
  const rules = await storage.getActiveRules('jira', projectName)
  const rule = rules.find((r) => r.name === 'only-own-issues')
  if (!rule) return null

  const issue = await client.getIssue(issueKey)
  const currentUser = await client.getCurrentUser()

  // Comparar por accountId (unico) en vez de displayName (puede repetirse)
  const isOwner = issue.assignee?.accountId === currentUser.accountId

  if (!isOwner) {
    const msg = `Regla '${rule.name}': No puedes modificar el issue ${issueKey} porque esta asignado a ${issue.assignee?.displayName ?? 'nadie'}. Solo puedes consultar o comentar issues ajenos.`
    if (rule.action === 'block') return msg
    console.error(`devflow-mcp: aviso ${msg}`)
    return null
  }

  return null
}

export function registerJiraTools(server: McpServer, storage: Storage): void {
  registerChecklistTools(server, storage)
  server.tool(
    'df_get_description',
    'Lee la descripcion original completa (ADF en Cloud o texto en Server) y una vista legible.',
    { issueKey: z.string().describe('Clave del issue') },
    async ({ issueKey }) => {
      try {
        if (!isValidIssueKey(issueKey)) throw new Error('Formato de issue key invalido')
        const config = await storage.resolveProject(process.cwd())
        const client = new JiraClient(config)
        const raw = await client.getRawDescription(issueKey)
        if (
          raw !== null &&
          ((config.jiraApiVersion === '3' && (typeof raw !== 'object' || Array.isArray(raw))) ||
            (config.jiraApiVersion === '2' && typeof raw !== 'string'))
        ) {
          throw new Error('El formato de la descripcion no corresponde a la API de Jira')
        }
        const revision = descriptionRevision(raw)
        return {
          content: [
            { type: 'text' as const, text: JSON.stringify({ issueKey, raw, text: client.readableDescription(raw), revision }, null, 2) },
          ],
        }
      } catch (err) {
        return { isError: true, content: [{ type: 'text' as const, text: `Error: ${err instanceof Error ? err.message : String(err)}` }] }
      }
    },
  )

  server.tool(
    'df_edit_description',
    'Edita descripcion preservando el resto. Cloud ADF: replaceText, setMarks, insertNode, removeNode, setTaskState experimental; Server: replaceFragment o setChecklistState para checks textuales unicos. Paths recorren indices content. Preview devuelve revision y confirmationToken; confirmar con los mismos valores y operaciones.',
    {
      issueKey: z.string(),
      operations: z
        .array(
          z.discriminatedUnion('op', [
            z.strictObject({ op: z.literal('replaceText'), path: z.array(z.number().int().nonnegative()), text: z.string().min(1) }),
            z.strictObject({
              op: z.literal('setMarks'),
              path: z.array(z.number().int().nonnegative()),
              marks: z.array(z.strictObject({ type: z.string().min(1), attrs: z.record(z.string(), z.unknown()).optional() })),
            }),
            z.strictObject({
              op: z.literal('setTaskState'),
              path: z.array(z.number().int().nonnegative()),
              state: z.enum(['TODO', 'DONE']),
            }),
            z.strictObject({ op: z.literal('replaceFragment'), find: z.string().min(1), replacement: z.string() }),
            z.strictObject({ op: z.literal('setChecklistState'), text: z.string().min(1), state: z.enum(['TODO', 'DONE']) }),
            z.strictObject({
              op: z.literal('insertNode'),
              path: z.array(z.number().int().nonnegative()),
              index: z.number().int().nonnegative(),
              node: z.object({ type: z.string().min(1) }).catchall(z.unknown()),
            }),
            z.strictObject({ op: z.literal('removeNode'), path: z.array(z.number().int().nonnegative()).min(1) }),
          ]),
        )
        .min(1),
      revision: z.string().optional(),
      confirmationToken: z.string().optional(),
      confirm: z.boolean().optional(),
    },
    async ({ issueKey, operations, revision, confirmationToken, confirm }) => {
      try {
        if (!isValidIssueKey(issueKey)) throw new Error('Formato de issue key invalido')
        const config = await storage.resolveProject(process.cwd())
        const client = new JiraClient(config)
        const before = await client.getAssignedRawDescription(issueKey)
        if (
          (config.jiraApiVersion === '3' && (typeof before !== 'object' || before === null)) ||
          (config.jiraApiVersion === '2' && typeof before !== 'string')
        ) {
          throw new Error('El formato de la descripcion no corresponde a la API de Jira; edicion parcial bloqueada')
        }
        const currentRevision = descriptionRevision(before)
        if (confirm && (!revision || revision !== currentRevision)) throw new Error('Conflicto de revision: vuelve a obtener un preview')
        const after = editDescription(before, operations)
        const expectedToken = descriptionRevision({ instance: config.jiraUrl, issueKey, revision: currentRevision, operations, after })
        if (!confirm)
          return {
            content: [
              {
                type: 'text' as const,
                text: JSON.stringify(
                  { preview: true, issueKey, revision: currentRevision, confirmationToken: expectedToken, before, after },
                  null,
                  2,
                ),
              },
            ],
          }
        if (!confirmationToken || confirmationToken !== expectedToken)
          throw new Error('La confirmacion no corresponde al preview; vuelve a previsualizar')
        await client.updateRawDescription(issueKey, after)
        return { content: [{ type: 'text' as const, text: JSON.stringify({ success: true, issueKey }) }] }
      } catch (err) {
        return { isError: true, content: [{ type: 'text' as const, text: `Error: ${err instanceof Error ? err.message : String(err)}` }] }
      }
    },
  )

  server.tool(
    'df_update_description',
    'Reemplazar la descripcion completa de un issue asignado al usuario actual. Sin confirm devuelve preview.',
    {
      issueKey: z.string().describe('Clave del issue (ej: PROJ-123)'),
      description: z.string().describe('Nueva descripcion completa; reemplaza el formato anterior'),
      format: z
        .enum(['plain', 'markdown'])
        .optional()
        .describe(
          'Por defecto plain. Markdown limitado: tareas []/[ ]/[x]/[X] (opcional - ), encabezados # y listas planas; resto literal, sin interpretar Markdown inline. Action Items nativos requieren API v3; soporte Cloud empirico, no garantia Data Center.',
        ),
      confirm: z.boolean().optional().describe('true para reemplazar la descripcion'),
    },
    async (params) => {
      try {
        if (!isValidIssueKey(params.issueKey)) throw new Error('Formato de issue key invalido')
        const config = await storage.resolveProject(process.cwd())
        const client = new JiraClient(config)
        if (!(await client.isAssignedToCurrentUser(params.issueKey))) {
          throw new Error('Solo se puede editar un issue asignado al usuario actual con identidad verificable')
        }
        const parsed = params.format === 'markdown' ? markdownDescription(params.description) : null
        if (parsed?.tasks.total && config.jiraApiVersion !== '3') {
          throw new Error(
            'Action Items nativos requieren API v3 (ADF); API v2 Server/Data Center no admite esta conversion. No se enviaron checks textuales ni ADF.',
          )
        }
        if (params.confirm === true) {
          if (parsed && config.jiraApiVersion === '3') await client.updateRawDescription(params.issueKey, parsed.adf)
          else await client.updateDescription(params.issueKey, params.description)
          return { content: [{ type: 'text' as const, text: JSON.stringify({ success: true, issueKey: params.issueKey }) }] }
        }
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(
                {
                  preview: true,
                  issueKey: params.issueKey,
                  description: params.description,
                  format: params.format ?? 'plain',
                  ...(parsed
                    ? {
                        tasks: parsed.tasks,
                        ...(config.jiraApiVersion === '3' ? { adf: parsed.adf } : {}),
                        warning:
                          'Markdown limitado: tareas, encabezados ATX y listas planas; resto literal, incluidos enlaces e inline Markdown. API v2 conserva el texto exacto. Action Items: soporte Cloud empirico, no garantia de soporte en Server/Data Center.',
                      }
                    : {}),
                  message: 'Reemplaza la descripcion y su formato. Usa confirm: true para ejecutar.',
                },
                null,
                2,
              ),
            },
          ],
        }
      } catch (err) {
        return { isError: true, content: [{ type: 'text' as const, text: `Error: ${err instanceof Error ? err.message : String(err)}` }] }
      }
    },
  )
  // ── df_issues ──
  server.tool(
    'df_issues',
    'Listar mis issues asignados en Jira. Soporta filtros opcionales por proyecto y estado.',
    {
      project: z.string().optional().describe('Filtrar por clave de proyecto (ej: PROJ)'),
      status: z.string().optional().describe('Filtrar por estado (ej: "To Do", "In Progress")'),
      limit: z.number().int().min(1).max(100).optional().describe('Maximo de issues (por defecto 50, max 100)'),
    },
    async (params) => {
      try {
        const config = await storage.resolveProject(process.cwd())
        const client = new JiraClient(config)

        const projectKey = params.project ?? config.jiraProjectKey
        // statusCategory works for any language/workflow (Done, Finalizado, Closed, Released...)
        let jql = 'assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC'

        if (projectKey) {
          const safeKey = escapeJql(projectKey)
          jql = `project = "${safeKey}" AND ${jql}`
        }
        if (params.status) {
          const safeStatus = escapeJql(params.status)
          jql = jql.replace('AND statusCategory != Done', `AND status = "${safeStatus}"`)
        }

        const limit = params.limit ?? 50
        const fetched = await client.searchIssues(jql, limit + 1)
        const truncated = fetched.length > limit
        const issues = fetched.slice(0, limit)

        const list = issues.map((i) => ({
          key: i.key,
          summary: i.summary,
          status: i.status.name,
          priority: i.priority.name,
          updated: i.updated,
        }))

        return {
          content: [
            {
              type: 'text' as const,
              text: list.length > 0 ? JSON.stringify(list, null, 2) : 'No se encontraron issues asignados.',
            },
            ...(truncated
              ? [
                  {
                    type: 'text' as const,
                    text: `Hay mas de ${limit} issues: se muestran los ${limit} actualizados mas recientemente. Filtra por status o sube limit (max 100).`,
                  },
                ]
              : []),
          ],
        }
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text' as const, text: `Error: ${err instanceof Error ? err.message : String(err)}` }],
        }
      }
    },
  )

  // ── df_issue ──
  server.tool(
    'df_issue',
    'Obtener el detalle completo de un issue de Jira. Solo lectura, sin efectos secundarios.',
    {
      issueKey: z.string().describe('Clave del issue (ej: PROJ-123)'),
    },
    async (params) => {
      try {
        if (!isValidIssueKey(params.issueKey)) {
          return {
            isError: true,
            content: [
              { type: 'text' as const, text: `Error: Formato de issue key invalido '${params.issueKey}'. Formato esperado: PROJ-123` },
            ],
          }
        }
        const config = await storage.resolveProject(process.cwd())
        const client = new JiraClient(config)
        const issue = await client.getIssue(params.issueKey)

        return {
          content: [{ type: 'text' as const, text: JSON.stringify(issue, null, 2) }],
        }
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text' as const, text: `Error: ${err instanceof Error ? err.message : String(err)}` }],
        }
      }
    },
  )

  // ── df_statuses ──
  server.tool(
    'df_statuses',
    'Listar las transiciones disponibles para un issue (los estados a los que se puede mover desde su estado actual).',
    {
      issueKey: z.string().describe('Clave del issue (ej: PROJ-123)'),
    },
    async (params) => {
      try {
        if (!isValidIssueKey(params.issueKey)) {
          return {
            isError: true,
            content: [
              { type: 'text' as const, text: `Error: Formato de issue key invalido '${params.issueKey}'. Formato esperado: PROJ-123` },
            ],
          }
        }
        const config = await storage.resolveProject(process.cwd())
        const client = new JiraClient(config)
        const transitions = await client.getTransitions(params.issueKey)

        const list = transitions.map((t) => ({
          id: t.id,
          name: t.name,
          targetStatus: t.to.name,
        }))

        return {
          content: [{ type: 'text' as const, text: JSON.stringify(list, null, 2) }],
        }
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text' as const, text: `Error: ${err instanceof Error ? err.message : String(err)}` }],
        }
      }
    },
  )

  // ── df_transition ──
  server.tool(
    'df_transition',
    'Mover un issue a un nuevo estado. Requiere confirm: true para ejecutar. Sin confirm devuelve preview.',
    {
      issueKey: z.string().describe('Clave del issue (ej: PROJ-123)'),
      transitionId: z.string().describe('ID de la transicion (obtenido de df_statuses)'),
      confirm: z.boolean().optional().describe('true para ejecutar la transicion'),
    },
    async (params) => {
      try {
        if (!isValidIssueKey(params.issueKey)) {
          return {
            isError: true,
            content: [
              { type: 'text' as const, text: `Error: Formato de issue key invalido '${params.issueKey}'. Formato esperado: PROJ-123` },
            ],
          }
        }
        const config = await storage.resolveProject(process.cwd())
        const client = new JiraClient(config)

        // Verificar regla only-own-issues
        const ruleError = await checkOwnIssueRule(storage, client, params.issueKey, config.name)
        if (ruleError) {
          return {
            isError: true,
            content: [{ type: 'text' as const, text: `Bloqueado: ${ruleError}` }],
          }
        }

        // Obtener transiciones disponibles para validar
        const transitions = await client.getTransitions(params.issueKey)
        const target = transitions.find((t) => t.id === params.transitionId)

        if (!target) {
          const available = transitions.map((t) => `  ${t.id}: ${t.name} → ${t.to.name}`).join('\n')
          return {
            isError: true,
            content: [
              {
                type: 'text' as const,
                text: `Error: Transicion '${params.transitionId}' no disponible.\n\nTransiciones disponibles:\n${available}`,
              },
            ],
          }
        }

        // Reglas: no-close-issues (por categoria de estado) y reglas declarativas sobre targetStatus
        const outcome = await evaluateCustomRules(storage, config.name, 'jira', { tool: 'df_transition', targetStatus: target.to.name })
        const closeRules = await storage.getActiveRules('jira', config.name)
        const noCloseRule = closeRules.find((r) => r.name === 'no-close-issues')
        if (noCloseRule) {
          const category = target.to.statusCategory?.key
          if (!category || !['new', 'indeterminate', 'done'].includes(category)) {
            if (noCloseRule.action === 'block')
              throw new Error('No se puede determinar la categoria del estado de destino; transicion bloqueada.')
            outcome.warnings.push(`Aviso de regla '${noCloseRule.name}': no se pudo determinar la categoria de '${target.to.name}'.`)
          } else if (category === 'done') {
            applyRule(
              outcome,
              noCloseRule,
              `No se puede mover ${params.issueKey} a '${target.to.name}'. Los issues solo deben cerrarse desde Jira directamente.`,
            )
          }
        }
        if (outcome.blocked) return blockedResult(outcome.blocked)

        // Guia de columnas: que exige la columna actual para salir y para que sirve la de destino
        let boardInfo: Record<string, unknown> = {}
        if (config.boards?.some((b) => b.columns.length)) {
          const boards = await loadBoards(client, config)
          const state = await client.getStatusAndAttachments(params.issueKey)
          const from = findColumnOfStatus(boards, state.statusId)
          const to = findColumnOfStatus(boards, String(target.to.id))
          const leaving = from.filter(({ board, column }) => {
            const dest = to.find((t) => t.board.boardId === board.boardId)
            if (!dest || dest.column.name === column.name) return false
            // backwards moves never require the exit criteria
            return board.columns.indexOf(dest.column) > board.columns.indexOf(column)
          })
          const needsEvidence = leaving.find(({ column }) => column.requiresEvidence)
          await applyBuiltinRules(storage, config.name, 'jira', outcome, [
            {
              name: 'require-column-evidence',
              violated: !!needsEvidence && !hasEvidence(state),
              message: needsEvidence
                ? `La columna '${needsEvidence.column.name}' (${needsEvidence.board.name}) exige evidencia antes de pasar a la siguiente. ` +
                  (needsEvidence.column.exitCriteria ? `Requisito: ${needsEvidence.column.exitCriteria}. ` : '') +
                  'Sube la(s) captura(s) con df_upload_attachments y referencialas con df_comment_attachments (comentario breve, ej: "Captura"); despues repite la transicion.'
                : '',
            },
          ])
          if (outcome.blocked) return blockedResult(outcome.blocked)
          boardInfo = {
            ...(leaving.length
              ? {
                  leaving: leaving.map(({ board, column }) => ({
                    board: board.name,
                    column: column.name,
                    exitCriteria: column.exitCriteria ?? null,
                  })),
                }
              : {}),
            ...(to.length
              ? { entering: to.map(({ board, column }) => ({ board: board.name, column: column.name, purpose: column.purpose ?? null })) }
              : {}),
          }
        }
        const warnings = { ...boardInfo, ...(outcome.warnings.length ? { warnings: outcome.warnings } : {}) }

        // Sin confirm → preview
        if (!params.confirm) {
          return {
            content: [
              {
                type: 'text' as const,
                text: JSON.stringify(
                  {
                    preview: true,
                    issueKey: params.issueKey,
                    transition: target.name,
                    targetStatus: target.to.name,
                    ...warnings,
                    message: 'Usa confirm: true para ejecutar esta transicion.',
                  },
                  null,
                  2,
                ),
              },
            ],
          }
        }

        // Con confirm → ejecutar
        await client.transitionIssue(params.issueKey, params.transitionId)

        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(
                {
                  success: true,
                  issueKey: params.issueKey,
                  newStatus: target.to.name,
                  ...warnings,
                },
                null,
                2,
              ),
            },
          ],
        }
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text' as const, text: `Error: ${err instanceof Error ? err.message : String(err)}` }],
        }
      }
    },
  )

  // ── df_assign ──
  server.tool(
    'df_assign',
    'Asignar un issue sin asignar al usuario actual. Requiere confirm: true; sin confirm devuelve preview. Si ya esta asignado a ti no hace nada; si es de otra persona, bloquea.',
    {
      issueKey: z.string().describe('Clave del issue (ej: PROJ-123)'),
      confirm: z.boolean().optional().describe('true para asignar'),
    },
    async (params) => {
      try {
        if (!isValidIssueKey(params.issueKey)) {
          return {
            isError: true,
            content: [
              { type: 'text' as const, text: `Error: Formato de issue key invalido '${params.issueKey}'. Formato esperado: PROJ-123` },
            ],
          }
        }
        const config = await storage.resolveProject(process.cwd())
        const client = new JiraClient(config)

        // Verificar si ya tiene asignado
        const issue = await client.getIssue(params.issueKey)
        const currentUser = await client.getCurrentUser()

        if (issue.assignee) {
          // Si ya es mío, todo bien (comparar por accountId, unico)
          if (issue.assignee.accountId === currentUser.accountId) {
            return {
              content: [
                {
                  type: 'text' as const,
                  text: JSON.stringify(
                    {
                      skipped: true,
                      issueKey: params.issueKey,
                      assignee: issue.assignee.displayName,
                      message: 'El issue ya esta asignado a ti.',
                    },
                    null,
                    2,
                  ),
                },
              ],
            }
          }
          // Si es de otra persona, bloquear
          return {
            isError: true,
            content: [
              {
                type: 'text' as const,
                text: `Bloqueado: El issue ${params.issueKey} esta asignado a ${issue.assignee.displayName}. No se puede reasignar.`,
              },
            ],
          }
        }

        if (!params.confirm) {
          return {
            content: [
              {
                type: 'text' as const,
                text: JSON.stringify(
                  {
                    preview: true,
                    issueKey: params.issueKey,
                    assignTo: currentUser.displayName,
                    message: 'Usa confirm: true para asignarte el issue.',
                  },
                  null,
                  2,
                ),
              },
            ],
          }
        }

        // Sin asignar → asignar al usuario actual
        await client.assignIssue(params.issueKey, currentUser.accountId)

        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(
                {
                  success: true,
                  issueKey: params.issueKey,
                  assignedTo: currentUser.displayName,
                },
                null,
                2,
              ),
            },
          ],
        }
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text' as const, text: `Error: ${err instanceof Error ? err.message : String(err)}` }],
        }
      }
    },
  )

  // ── df_comment ──
  server.tool(
    'df_comment',
    'Añadir un comentario a un issue de Jira. Requiere confirm: true para ejecutar.',
    {
      issueKey: z.string().describe('Clave del issue (ej: PROJ-123)'),
      body: z.string().describe('Texto del comentario'),
      confirm: z.boolean().optional().describe('true para publicar el comentario'),
    },
    async (params) => {
      try {
        if (!isValidIssueKey(params.issueKey)) {
          return {
            isError: true,
            content: [
              { type: 'text' as const, text: `Error: Formato de issue key invalido '${params.issueKey}'. Formato esperado: PROJ-123` },
            ],
          }
        }
        const config = await storage.resolveProject(process.cwd())
        const client = new JiraClient(config)

        // Sin confirm → preview
        if (!params.confirm) {
          return {
            content: [
              {
                type: 'text' as const,
                text: JSON.stringify(
                  {
                    preview: true,
                    issueKey: params.issueKey,
                    comment: params.body,
                    message: 'Usa confirm: true para publicar este comentario.',
                  },
                  null,
                  2,
                ),
              },
            ],
          }
        }

        const result = await client.addComment(params.issueKey, params.body)

        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(
                {
                  success: true,
                  issueKey: params.issueKey,
                  commentId: result.id,
                },
                null,
                2,
              ),
            },
          ],
        }
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text' as const, text: `Error: ${err instanceof Error ? err.message : String(err)}` }],
        }
      }
    },
  )
}
