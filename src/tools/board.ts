import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { projectCwd, type Storage } from '../lib/storage.js'
import { JiraClient } from '../lib/jira/client.js'
import { getCurrentBranch } from '../lib/git-exec.js'
import { createGitProviderClient } from '../lib/git/factory.js'
import { isValidIssueKey, issueKeyFromBranch } from '../lib/branch.js'
import { applyBuiltinRules, blockedResult, evaluateCustomRules, withWarnings } from '../lib/rules.js'
import { hasEvidence, loadBoards, locateStatus, upsertColumnGuide } from '../lib/boards.js'
import {
  DEFAULT_PR_COMMENT_TEMPLATE,
  closingDirectiveCheck,
  prCommentAdf,
  prCommentPlain,
  prCommentWiki,
  renderPrComment,
  validatePrCommentTemplate,
} from '../lib/pr-comment.js'

function ok(data: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] }
}

function fail(err: unknown) {
  return { isError: true, content: [{ type: 'text' as const, text: `Error: ${err instanceof Error ? err.message : String(err)}` }] }
}

export function registerBoardTools(server: McpServer, storage: Storage): void {
  // ── df_boards ──
  server.tool(
    'df_boards',
    'Tableros (boards) del proyecto en Jira con sus columnas, estados de cada columna y la guia guardada (para que sirve cada columna y que hace falta para pasar a la siguiente). Con issueKey dice en que columna de cada tablero esta el issue, que exige esa columna y cual es la siguiente. Solo lectura. Consultalo antes de mover issues entre columnas.',
    {
      issueKey: z.string().optional().describe('Issue a localizar en los tableros (por defecto el de la rama actual, si lo hay)'),
    },
    async (params) => {
      try {
        const config = await storage.resolveProject(process.cwd())
        const client = new JiraClient(config)
        const boards = await loadBoards(client, config)
        let key = params.issueKey
        if (!key) {
          const branch = await getCurrentBranch(projectCwd(config)).catch(() => '')
          key = (branch && issueKeyFromBranch(branch, config.jiraProjectKey)) || undefined
        }
        let issue: unknown = undefined
        if (key) {
          if (!isValidIssueKey(key)) throw new Error(`Issue key invalido '${key}'`)
          const state = await client.getStatusAndAttachments(key)
          const locations = locateStatus(boards, state.statusId)
          issue = {
            key,
            status: state.statusName,
            locations,
            ...(locations.some((l) => l.requiresEvidence)
              ? { evidenceSinceEnteringColumn: hasEvidence(state), enteredStatusAt: state.enteredStatusAt }
              : {}),
          }
        }
        return ok({
          boards: boards.map((b) => ({ ...b, columns: b.columns.map(({ statusIds: _ids, ...c }) => c) })),
          ...(issue ? { issue } : {}),
          ...(boards.length === 0
            ? {
                note: `No hay tableros en Jira para ${config.jiraProjectKey}. Si usas un tablero de otro proyecto, registralo con df_board_guide (boardId).`,
              }
            : {}),
        })
      } catch (err) {
        return fail(err)
      }
    },
  )

  // ── df_board_guide ──
  server.tool(
    'df_board_guide',
    'Guardar que significa una columna de un tablero y que hace falta para sacar un issue de ella (ej: Demo -> subir captura(s) con comentario breve "Captura"). Se guarda en el proyecto y lo usan df_boards, df_status y df_transition. requiresEvidence bloquea mover el issue fuera de la columna hasta que tenga un adjunto nuevo. Sin purpose/exitCriteria/requiresEvidence borra la guia de esa columna. Requiere confirm.',
    {
      board: z.union([z.number().int().positive(), z.string().min(1)]).describe('Id o nombre del tablero (ver df_boards)'),
      column: z.string().min(1).describe('Nombre de la columna tal cual aparece en el tablero'),
      purpose: z.string().max(500).optional().describe('Para que sirve la columna / que se hace en ella'),
      exitCriteria: z.string().max(500).optional().describe('Que debe cumplirse para pasar a la siguiente columna'),
      requiresEvidence: z.boolean().optional().describe('true para exigir un adjunto (captura/evidencia) antes de salir de la columna'),
      boardDescription: z.string().max(300).optional().describe('Descripcion del tablero (ej: "Inbox: entrada y triage")'),
      confirm: z.boolean().optional(),
    },
    async (params) => {
      try {
        const config = await storage.resolveProject(process.cwd())
        const client = new JiraClient(config)
        let boardInfo: { id: number; name: string }
        if (typeof params.board === 'number' || /^\d+$/.test(params.board)) {
          boardInfo = await client.getBoard(Number(params.board))
        } else {
          const all = await loadBoards(client, config)
          const matches = all.filter((b) => b.name.toLowerCase() === String(params.board).toLowerCase())
          if (matches.length !== 1) {
            throw new Error(
              matches.length
                ? `Hay varios tableros llamados '${params.board}': usa el id (${matches.map((m) => m.boardId).join(', ')})`
                : `Tablero '${params.board}' no encontrado. Disponibles: ${all.map((b) => `${b.boardId}:${b.name}`).join(', ') || 'ninguno'}`,
            )
          }
          boardInfo = { id: matches[0].boardId, name: matches[0].name }
        }
        const columns = await client.getBoardColumns(boardInfo.id)
        const column = columns.find((c) => c.name.toLowerCase() === params.column.toLowerCase())
        if (!column) {
          throw new Error(
            `La columna '${params.column}' no existe en '${boardInfo.name}'. Columnas: ${columns.map((c) => c.name).join(', ')}`,
          )
        }
        const guide = {
          column: column.name,
          purpose: params.purpose?.trim(),
          exitCriteria: params.exitCriteria?.trim(),
          requiresEvidence: params.requiresEvidence,
        }
        const boards = upsertColumnGuide(config.boards, { boardId: boardInfo.id, name: boardInfo.name }, guide, params.boardDescription)
        const removed = !guide.purpose && !guide.exitCriteria && !guide.requiresEvidence
        if (!params.confirm) {
          return ok({
            preview: true,
            board: boardInfo.name,
            boardId: boardInfo.id,
            ...(removed ? { remove: column.name } : { guide }),
            message: 'Usa confirm: true para guardar.',
          })
        }
        config.boards = boards
        config.updatedAt = new Date().toISOString()
        await storage.saveProject(config)
        return ok({ success: true, board: boardInfo.name, boardId: boardInfo.id, ...(removed ? { removed: column.name } : { guide }) })
      } catch (err) {
        return fail(err)
      }
    },
  )

  // ── df_pr_comment ──
  server.tool(
    'df_pr_comment',
    'Comentar en el issue de Jira el enlace al PR/MR con el formato del proyecto (por defecto "{kind} {label} -> {url}", ej: "MR FRONT PRO -> https://..."; el enlace queda clicable). Busca el PR/MR de la rama actual si no se da url. NUNCA mueve ni cierra el issue. Requiere confirm.',
    {
      issueKey: z.string().optional().describe('Issue (por defecto el deducido de la rama actual)'),
      url: z.string().url().optional().describe('URL del PR/MR (por defecto el de la rama actual)'),
      label: z.string().max(60).optional().describe('Etiqueta para {label}, ej: "FRONT PRO" (por defecto prCommentLabel del proyecto)'),
      template: z
        .string()
        .max(500)
        .optional()
        .describe(
          'Formato puntual (por defecto prCommentTemplate del proyecto). Variables: {kind} {label} {url} {title} {number} {branch} {base} {key}',
        ),
      allowClose: z.boolean().optional().describe('Solo si el usuario lo pide expresamente: permite texto que cierra el issue'),
      confirm: z.boolean().optional(),
    },
    async (params) => {
      try {
        const config = await storage.resolveProject(process.cwd())
        const cwd = projectCwd(config)
        const branch = await getCurrentBranch(cwd).catch(() => '')
        const key = params.issueKey ?? (branch ? issueKeyFromBranch(branch, config.jiraProjectKey) : null)
        if (!key) throw new Error('No se pudo deducir el issue de la rama; indica issueKey')
        if (!isValidIssueKey(key)) throw new Error(`Issue key invalido '${key}'`)

        const kind = config.gitProvider === 'gitlab' ? 'MR' : 'PR'
        let pr: { url: string; title: string; number: string; base: string; branch: string }
        if (params.url) {
          if (!params.url.startsWith('https://')) throw new Error('La URL del PR/MR debe ser HTTPS')
          pr = { url: params.url, title: '', number: params.url.match(/(\d+)\/?$/)?.[1] ?? '', base: '', branch: branch || '' }
        } else {
          if (!branch) throw new Error('No hay rama actual; indica url')
          const status = await createGitProviderClient(config).getPullRequestStatus(branch)
          if (!status) throw new Error(`No hay ${kind} para la rama '${branch}'. Crealo con df_pr o indica url.`)
          pr = { url: status.url, title: status.title, number: String(status.number), base: status.base, branch }
        }

        const template = params.template ?? config.prCommentTemplate ?? DEFAULT_PR_COMMENT_TEMPLATE
        validatePrCommentTemplate(template)
        const lines = renderPrComment(template, {
          kind,
          label: (params.label ?? config.prCommentLabel ?? '').trim(),
          url: pr.url,
          title: pr.title,
          number: pr.number,
          branch: pr.branch,
          base: pr.base,
          key,
        })
        const text = prCommentPlain(lines)
        const outcome = await applyBuiltinRules(
          storage,
          config.name,
          'jira',
          await evaluateCustomRules(storage, config.name, 'jira', { tool: 'df_pr_comment', branch: branch || undefined }),
          [closingDirectiveCheck({ comment: text }, params.allowClose)],
        )
        if (outcome.blocked) return blockedResult(outcome.blocked)

        if (!params.confirm) {
          return ok(
            withWarnings(
              {
                preview: true,
                issueKey: key,
                comment: text,
                message: 'Usa confirm: true para publicar el comentario. El issue no se movera de columna.',
              },
              outcome,
            ),
          )
        }
        const res = await new JiraClient(config).addRichComment(key, prCommentAdf(lines), prCommentWiki(lines))
        return ok(withWarnings({ success: true, issueKey: key, commentId: res.id, comment: text, issueStatusChanged: false }, outcome))
      } catch (err) {
        return fail(err)
      }
    },
  )
}
