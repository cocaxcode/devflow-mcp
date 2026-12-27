import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { projectCwd, type Storage } from '../lib/storage.js'
import { gitExec, gitExecRaw, getCurrentBranch, getCommitsToPush } from '../lib/git-exec.js'
import { createGitProviderClient } from '../lib/git/factory.js'
import { JiraClient } from '../lib/jira/client.js'
import { isValidIssueKey, issueKeyFromBranch, projectRemote } from '../lib/branch.js'
import { applyBuiltinRules, blockedResult, evaluateCustomRules } from '../lib/rules.js'
import { checkOwnIssueRule } from './jira.js'
import { closingDirectiveCheck } from '../lib/pr-comment.js'
import { loadBoards, locateStatus } from '../lib/boards.js'

function ok(data: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] }
}

function fail(err: unknown) {
  return { isError: true, content: [{ type: 'text' as const, text: `Error: ${err instanceof Error ? err.message : String(err)}` }] }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** "1h 30m", "90m", "1.5h", "2h15m" -> seconds. Days/weeks are rejected (their length depends on Jira config). */
export function parseDuration(input: string): number {
  const text = input.trim().toLowerCase()
  if (!/^(\d+(\.\d+)?\s*[hm]\s*)+$/.test(text)) throw new Error(`Duracion invalida '${input}'. Usa formatos como 1h 30m, 45m o 1.5h`)
  let seconds = 0
  for (const [, value, unit] of text.matchAll(/(\d+(?:\.\d+)?)\s*([hm])/g)) {
    seconds += Number(value) * (unit === 'h' ? 3600 : 60)
  }
  seconds = Math.round(seconds)
  if (seconds < 60) throw new Error('La duracion minima es 1m')
  if (seconds > 24 * 3600) throw new Error('La duracion maxima por registro es 24h')
  return seconds
}

async function baseDivergence(cwd: string, remote: string, base: string): Promise<{ ahead: number; behind: number } | null> {
  const ref = `refs/remotes/${remote}/${base}`
  const exists = await gitExecRaw(['rev-parse', '--verify', '-q', ref], cwd)
  if (exists.code !== 0) return null
  const out = await gitExec(['rev-list', '--left-right', '--count', `${ref}...HEAD`], cwd)
  const [behind, ahead] = out.split(/\s+/).map(Number)
  return { ahead, behind }
}

function validateRelativePaths(files: string[]): void {
  for (const f of files) {
    if (!f || f.startsWith('-') || f.startsWith('/') || /^[A-Za-z]:[\\/]/.test(f) || f.split(/[\\/]/).includes('..')) {
      throw new Error(`Ruta invalida '${f}': usa rutas relativas al repositorio, sin '..'`)
    }
  }
}

export function registerWorkflowTools(server: McpServer, storage: Storage): void {
  // ── df_status ──
  server.tool(
    'df_status',
    'Resumen de la tarea actual en una llamada: rama, issue de Jira deducido de la rama (estado, resumen), cambios sin commitear, commits sin subir, distancia con la rama base y PR/MR asociado. Solo lectura (fetch opcional).',
    {
      fetch: z.boolean().optional().describe('true para hacer fetch del remote antes (actualiza ahead/behind)'),
    },
    async (params) => {
      try {
        const config = await storage.resolveProject(process.cwd())
        const cwd = projectCwd(config)
        const remote = projectRemote(config)
        if (params.fetch) await gitExec(['fetch', '--no-tags', '--prune', '--', remote], cwd)
        const branch = await getCurrentBranch(cwd)
        const porcelain = await gitExec(['status', '--porcelain'], cwd)
        const issueKey = branch ? issueKeyFromBranch(branch, config.jiraProjectKey) : null
        const onRemote = branch
          ? (await gitExecRaw(['rev-parse', '--verify', '-q', `refs/remotes/${remote}/${branch}`], cwd)).code === 0
          : false

        const [jira, pr] = await Promise.all([
          issueKey
            ? new JiraClient(config).getIssue(issueKey).then(
                (i) => ({ key: i.key, summary: i.summary, status: i.status.name, assignee: i.assignee?.displayName ?? null }),
                (err) => ({ key: issueKey, error: errorText(err) }),
              )
            : Promise.resolve(null),
          branch && branch !== config.baseBranch
            ? createGitProviderClient(config)
                .getPullRequestStatus(branch)
                .then(
                  (s) =>
                    s && {
                      url: s.url,
                      number: s.number,
                      state: s.state,
                      draft: s.draft,
                      checks: s.checks.state,
                      approvals: s.reviews.approvals,
                      changesRequested: s.reviews.changesRequested,
                    },
                  (err) => ({ error: errorText(err) }),
                )
            : Promise.resolve(null),
        ])

        return ok({
          project: config.name,
          branch: branch || null,
          detached: !branch,
          issueKey,
          jira,
          uncommittedFiles: porcelain ? porcelain.split('\n').filter(Boolean) : [],
          branchOnRemote: onRemote,
          commitsToPush: branch ? await getCommitsToPush(remote, branch, cwd) : [],
          base: { branch: config.baseBranch, ...((await baseDivergence(cwd, remote, config.baseBranch)) ?? { unknown: true }) },
          pr,
          ...(issueKey && config.boards?.some((b) => b.columns.length)
            ? {
                board: await (async () => {
                  try {
                    const client = new JiraClient(config)
                    const [boards, state] = await Promise.all([loadBoards(client, config), client.getStatusAndAttachments(issueKey)])
                    return locateStatus(boards, state.statusId)
                  } catch (err) {
                    return { error: errorText(err) }
                  }
                })(),
              }
            : {}),
        })
      } catch (err) {
        return fail(err)
      }
    },
  )

  // ── df_commit ──
  server.tool(
    'df_commit',
    'Crear un commit con la clave del issue en el mensaje ("PROJ-123: mensaje"), deducida de la rama si no se indica. Sin confirm devuelve preview. Usa files para anadir rutas concretas o all:true para todo; si no, commitea lo ya preparado (staged). Ejecuta los hooks del repo.',
    {
      message: z.string().min(1).describe('Mensaje del commit (sin la clave; se antepone si falta)'),
      issueKey: z.string().optional().describe('Clave del issue (por defecto la deducida de la rama)'),
      files: z.array(z.string()).optional().describe('Rutas relativas a anadir antes del commit'),
      all: z.boolean().optional().describe('true para anadir todos los cambios (git add -A)'),
      allowClose: z
        .boolean()
        .optional()
        .describe('Solo si el usuario lo pide expresamente: permite texto que cierra el issue (#done, Closes PROJ-1)'),
      confirm: z.boolean().optional().describe('true para crear el commit'),
    },
    async (params) => {
      try {
        const config = await storage.resolveProject(process.cwd())
        const cwd = projectCwd(config)
        const branch = await getCurrentBranch(cwd)
        if (!branch) throw new Error('No hay rama actual (HEAD desacoplado)')
        if (params.files && params.all) throw new Error('Usa files o all, no ambos')
        if (params.files) validateRelativePaths(params.files)
        const key = params.issueKey ?? issueKeyFromBranch(branch, config.jiraProjectKey)
        if (key && !isValidIssueKey(key)) throw new Error(`Issue key invalido '${key}'`)
        const firstLine = params.message.split('\n')[0].trim()
        if (!firstLine) throw new Error('El mensaje no puede empezar por una linea vacia')
        const message = key && !params.message.includes(key) ? `${key}: ${params.message.trim()}` : params.message.trim()

        const outcome = await applyBuiltinRules(
          storage,
          config.name,
          'git',
          await evaluateCustomRules(storage, config.name, 'git', { tool: 'df_commit', branch }),
          [closingDirectiveCheck({ message }, params.allowClose)],
        )
        if (outcome.blocked) return blockedResult(outcome.blocked)

        const staged = (await gitExec(['diff', '--cached', '--name-only'], cwd)).split('\n').filter(Boolean)
        const porcelain = (await gitExec(['status', '--porcelain'], cwd)).split('\n').filter(Boolean)
        const willInclude = params.all ? porcelain : params.files ? [...new Set([...staged, ...params.files])] : staged

        if (!params.confirm) {
          return ok({
            preview: true,
            branch,
            issueKey: key,
            message,
            files: willInclude,
            ...(key ? {} : { warning: 'No se detecto clave de issue en la rama; el commit no la llevara.' }),
            ...(outcome.warnings.length ? { warnings: outcome.warnings } : {}),
            ...(willInclude.length === 0 ? { warning: 'No hay cambios preparados; usa files o all.' } : {}),
            note: 'Usa confirm: true para crear el commit.',
          })
        }

        if (params.all) await gitExec(['add', '-A'], cwd)
        else if (params.files?.length) await gitExec(['add', '--', ...params.files], cwd)
        const nowStaged = (await gitExec(['diff', '--cached', '--name-only'], cwd)).split('\n').filter(Boolean)
        if (nowStaged.length === 0) throw new Error('No hay cambios preparados para commitear')

        const result = await gitExecRaw(['commit', '-m', message], cwd)
        if (result.code !== 0) throw new Error(result.stderr || result.stdout || 'git commit fallo')
        const sha = await gitExec(['rev-parse', '--short', 'HEAD'], cwd)
        return ok({
          success: true,
          branch,
          commit: sha,
          message,
          files: nowStaged,
          ...(outcome.warnings.length ? { warnings: outcome.warnings } : {}),
        })
      } catch (err) {
        return fail(err)
      }
    },
  )

  // ── df_worklog ──
  server.tool(
    'df_worklog',
    'Imputar tiempo trabajado a un issue de Jira (por defecto el de la rama actual). Duracion como "1h 30m", "45m" o "1.5h". Sin confirm devuelve preview.',
    {
      time: z.string().describe('Tiempo trabajado (ej: 1h 30m)'),
      issueKey: z.string().optional().describe('Clave del issue (por defecto la deducida de la rama)'),
      comment: z.string().optional().describe('Comentario del registro'),
      started: z.string().optional().describe('Inicio en ISO-8601 (por defecto ahora menos la duracion)'),
      confirm: z.boolean().optional().describe('true para registrar'),
    },
    async (params) => {
      try {
        const config = await storage.resolveProject(process.cwd())
        const cwd = projectCwd(config)
        const branch = await getCurrentBranch(cwd).catch(() => '')
        const key = params.issueKey ?? (branch ? issueKeyFromBranch(branch, config.jiraProjectKey) : null)
        if (!key) throw new Error('No se pudo deducir el issue de la rama; indica issueKey')
        if (!isValidIssueKey(key)) throw new Error(`Issue key invalido '${key}'`)
        const seconds = parseDuration(params.time)
        const started = params.started ? new Date(params.started) : new Date(Date.now() - seconds * 1000)
        if (Number.isNaN(started.getTime())) throw new Error('started no es una fecha ISO-8601 valida')
        if (started.getTime() > Date.now() + 60_000) throw new Error('started no puede estar en el futuro')

        const client = new JiraClient(config)
        const ruleError = await checkOwnIssueRule(storage, client, key, config.name)
        if (ruleError) return blockedResult(`Bloqueado: ${ruleError}`)

        const minutes = Math.round(seconds / 60)
        const human = `${Math.floor(minutes / 60)}h ${minutes % 60}m`
        if (!params.confirm) {
          return ok({
            preview: true,
            issueKey: key,
            timeSpent: human,
            timeSpentSeconds: seconds,
            started: started.toISOString(),
            comment: params.comment ?? null,
            message: 'Usa confirm: true para registrar el tiempo.',
          })
        }
        const res = await client.addWorklog(key, seconds, started, params.comment)
        return ok({ success: true, issueKey: key, worklogId: res.id, timeSpent: res.timeSpent ?? human })
      } catch (err) {
        return fail(err)
      }
    },
  )

  // ── df_finish ──
  server.tool(
    'df_finish',
    'Cerrar el ciclo de una rama ya integrada: comprueba que esta mergeada en la base remota (por ancestro o PR/MR merged, vale para squash), vuelve a la base actualizada (fast-forward) y borra la rama local. No toca la rama remota ni Jira. Sin confirm devuelve preview.',
    {
      confirm: z.boolean().optional().describe('true para ejecutar'),
      keepLocal: z.boolean().optional().describe('true para no borrar la rama local'),
    },
    async (params) => {
      try {
        const config = await storage.resolveProject(process.cwd())
        const cwd = projectCwd(config)
        const remote = projectRemote(config)
        const base = config.baseBranch
        const branch = await getCurrentBranch(cwd)
        if (!branch) throw new Error('No hay rama actual (HEAD desacoplado)')
        if (branch === base) throw new Error(`Ya estas en la rama base '${base}'`)
        const porcelain = await gitExec(['status', '--porcelain'], cwd)
        if (porcelain) throw new Error(`Hay archivos sin commitear:\n${porcelain}`)

        const hasRemote = (await gitExec(['remote'], cwd)).split('\n').includes(remote)
        if (!hasRemote) throw new Error(`No existe el remote '${remote}'`)
        const baseRef = `refs/remotes/${remote}/${base}`
        await gitExec(['fetch', '--no-tags', '--', remote, `+refs/heads/${base}:${baseRef}`], cwd)

        let mergedBy: 'ancestor' | 'pr' | null = null
        if ((await gitExecRaw(['merge-base', '--is-ancestor', 'HEAD', baseRef], cwd)).code === 0) {
          mergedBy = 'ancestor'
        } else {
          const status = await createGitProviderClient(config)
            .getPullRequestStatus(branch)
            .catch(() => null)
          if (status?.merged) {
            // Squash/rebase merges: only safe if nothing was committed after the PR head that got merged.
            const local = await gitExec(['rev-parse', 'HEAD'], cwd)
            const remoteHead = await gitExecRaw(['rev-parse', '--verify', '-q', `refs/remotes/${remote}/${branch}`], cwd)
            if (remoteHead.code === 0 && remoteHead.stdout !== local) {
              throw new Error(
                `El PR/MR esta mergeado pero la rama local difiere de ${remote}/${branch}; revisa los commits antes de borrarla.`,
              )
            }
            mergedBy = 'pr'
          }
        }
        if (!mergedBy) {
          throw new Error(`La rama '${branch}' no esta integrada en ${remote}/${base} ni tiene un PR/MR mergeado. No se hace nada.`)
        }

        const localBase = (await gitExecRaw(['rev-parse', '--verify', '-q', `refs/heads/${base}`], cwd)).code === 0
        const actions = [
          localBase ? `git switch ${base} && git merge --ff-only ${remote}/${base}` : `git switch --no-track -c ${base} ${remote}/${base}`,
          ...(params.keepLocal ? [] : [`git branch -D ${branch}`]),
        ]
        if (!params.confirm) {
          return ok({ preview: true, branch, mergedBy, actions, message: 'Usa confirm: true para ejecutar.' })
        }

        const warnings: string[] = []
        if (localBase) {
          await gitExec(['switch', '--', base], cwd)
          const ff = await gitExecRaw(['merge', '--ff-only', baseRef], cwd)
          if (ff.code !== 0) warnings.push(`La ${base} local ha divergido de ${remote}/${base}; no se actualizo.`)
        } else {
          await gitExec(['switch', '--no-track', '-c', base, baseRef], cwd)
        }
        if (!params.keepLocal) await gitExec(['branch', '-D', '--', branch], cwd)
        return ok({
          success: true,
          finished: branch,
          mergedBy,
          now: base,
          deleted: !params.keepLocal,
          ...(warnings.length ? { warnings } : {}),
        })
      } catch (err) {
        return fail(err)
      }
    },
  )
}
