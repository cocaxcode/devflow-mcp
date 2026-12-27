import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { projectCwd, type Storage } from '../lib/storage.js'
import { gitExec, gitExecRaw, getWorkingDirStatus, getCurrentBranch, getCommitsToPush } from '../lib/git-exec.js'
import { createGitProviderClient } from '../lib/git/factory.js'
import { BRANCH_TYPES, DEFAULT_BRANCH_TEMPLATE, buildBranchName, issueKeyFromBranch, projectRemote } from '../lib/branch.js'
import { assertNoClosingDirective, resolvePrBase } from '../lib/pr-comment.js'
import { applyRule, blockedResult, evaluateCustomRules, type RuleContext, type RuleOutcome } from '../lib/rules.js'
import type { ProjectConfig } from '../lib/types.js'

/**
 * Evaluates built-in violations (rule name + whether it is violated + message) and custom declarative rules.
 * Built-ins honour their action: block stops the tool, warn only adds a warning.
 */
async function checkGitRules(
  storage: Storage,
  config: ProjectConfig,
  ctx: RuleContext,
  builtins: Array<{ name: string; violated: boolean; message: string }> = [],
): Promise<RuleOutcome> {
  const outcome = await evaluateCustomRules(storage, config.name, 'git', ctx)
  if (builtins.some((b) => b.violated)) {
    const rules = await storage.getActiveRules('git', config.name)
    for (const b of builtins) {
      const rule = rules.find((r) => r.name === b.name)
      if (rule && b.violated) applyRule(outcome, rule, b.message)
    }
  }
  return outcome
}

function withWarnings<T extends object>(data: T, outcome: RuleOutcome): T & { warnings?: string[] } {
  return outcome.warnings.length ? { ...data, warnings: outcome.warnings } : data
}

/** Resuelve el directorio de trabajo del proyecto */
function getProjectCwd(config: { paths: string[] }): string {
  return projectCwd(config, process.cwd())
}

async function hasRemote(name: string, cwd: string): Promise<boolean> {
  return (await gitExec(['remote'], cwd)).split('\n').includes(name)
}

function pendingChangesMessage(status: { uncommittedFiles: string[]; unpushedCommits: string[] }): string {
  const parts: string[] = []
  if (status.uncommittedFiles.length > 0) parts.push(`Archivos sin commitear:\n${status.uncommittedFiles.join('\n')}`)
  if (status.unpushedCommits.length > 0) parts.push(`Commits que no estan en ningun remote:\n${status.unpushedCommits.join('\n')}`)
  return parts.join('\n\n')
}

async function validateBranchRef(ref: string, cwd: string): Promise<string> {
  if (!ref || ref.startsWith('-') || ref.includes('@{') || (ref.startsWith('refs/') && !/^refs\/(heads|remotes)\//.test(ref))) {
    throw new Error('Referencia de rama invalida')
  }
  const shortRef = ref.replace(/^refs\/(heads|remotes)\//, '')
  const result = await gitExecRaw(['check-ref-format', '--branch', shortRef], cwd)
  if (result.code !== 0) throw new Error('Referencia de rama invalida')
  if (ref.startsWith('refs/heads/')) return shortRef
  const remotes = (await gitExec(['remote'], cwd)).split('\n').filter(Boolean)
  const remoteRef = shortRef.replace(/^remotes\//, '')
  const remote = remotes.find((name) => remoteRef.startsWith(`${name}/`))
  if (remote) return remoteRef.slice(remote.length + 1)
  if (ref.startsWith('refs/remotes/') || ref.startsWith('remotes/')) return remoteRef.replace(/^[^/]+\//, '')
  // Origin is the default remote even before it has been configured.
  return remoteRef.replace(/^origin\//, '')
}

async function resolveMergeRef(ref: string, cwd: string): Promise<{ ref: string; branch: string }> {
  await validateBranchRef(ref, cwd)
  const candidates = new Set([
    ref,
    `refs/${ref}`,
    `refs/tags/${ref}`,
    `refs/heads/${ref}`,
    `refs/remotes/${ref}`,
    `refs/remotes/${ref}/HEAD`,
  ])
  const refs = (await gitExec(['for-each-ref', '--format=%(refname)'], cwd)).split('\n').filter((name) => candidates.has(name))
  if (refs.length !== 1) throw new Error('Referencia de rama ambigua o inexistente')
  const symbolic = await gitExecRaw(['symbolic-ref', '-q', refs[0]], cwd)
  const resolved = symbolic.code === 0 ? symbolic.stdout : refs[0]
  let branch: string
  if (resolved.startsWith('refs/heads/')) {
    branch = resolved.slice('refs/heads/'.length)
  } else if (resolved.startsWith('refs/remotes/')) {
    const remoteBranch = resolved.slice('refs/remotes/'.length)
    const remotes = (await gitExec(['remote'], cwd)).split('\n').filter(Boolean)
    const remote = remotes.sort((a, b) => b.length - a.length).find((name) => remoteBranch.startsWith(`${name}/`))
    if (!remote) throw new Error('Referencia remota invalida')
    branch = remoteBranch.slice(remote.length + 1)
  } else {
    throw new Error('La referencia no corresponde a una rama local o remota')
  }
  return { ref: resolved, branch }
}

export function registerGitTools(server: McpServer, storage: Storage): void {
  // ── df_branch ──
  server.tool(
    'df_branch',
    'Crear una nueva branch desde la rama base (actualizada desde el remote) con la plantilla del proyecto (por defecto {type}/{key}-{desc}, ej: feat/PROJ-123-add-login), sin upstream/tracking. Requiere confirm: true. Verifica que no haya cambios sin commitear ni commits sin subir.',
    {
      issueKey: z.string().describe('Clave del issue de Jira (ej: PROJ-123)'),
      type: z.enum(BRANCH_TYPES).describe('Tipo de branch: feat, fix, chore, refactor, hotfix, docs, test o perf'),
      description: z.string().describe('Descripcion corta; se normaliza a kebab-case (ej: "Add login" -> add-login)'),
      confirm: z.boolean().optional().describe('true para crear la branch'),
    },
    async (params) => {
      try {
        const config = await storage.resolveProject(process.cwd())
        const cwd = getProjectCwd(config)
        const remote = projectRemote(config)
        const branchName = buildBranchName(config.branchTemplate ?? DEFAULT_BRANCH_TEMPLATE, {
          type: params.type,
          key: params.issueKey,
          desc: params.description,
        })

        // Guard: verificar working directory limpio
        const status = await getWorkingDirStatus(cwd)
        if (!status.clean) {
          return {
            isError: true,
            content: [
              {
                type: 'text' as const,
                text: `Error: Hay cambios pendientes. Resuelve antes de crear la branch.\n\n${pendingChangesMessage(status)}`,
              },
            ],
          }
        }

        await validateBranchRef(`refs/heads/${branchName}`, cwd)
        const outcome = await checkGitRules(storage, config, { tool: 'df_branch', branch: branchName })
        if (outcome.blocked) return blockedResult(outcome.blocked)
        const baseBranch = await validateBranchRef(config.baseBranch, cwd)
        const useRemote = await hasRemote(remote, cwd)
        const startPoint = useRemote ? `refs/remotes/${remote}/${baseBranch}` : `refs/heads/${baseBranch}`
        const fetchArgs = ['fetch', '--no-tags', '--', remote, `+refs/heads/${baseBranch}:${startPoint}`]
        const switchArgs = ['switch', '--no-track', '-c', branchName, startPoint]

        // Sin confirm → preview
        if (!params.confirm) {
          return {
            content: [
              {
                type: 'text' as const,
                text: JSON.stringify(
                  withWarnings(
                    {
                      preview: true,
                      branch: branchName,
                      baseBranch: config.baseBranch,
                      upstream: false,
                      actions: [...(useRemote ? [`git ${fetchArgs.join(' ')}`] : []), `git ${switchArgs.join(' ')}`],
                      message: 'Usa confirm: true para crear la branch.',
                    },
                    outcome,
                  ),
                  null,
                  2,
                ),
              },
            ],
          }
        }

        // Verificar que la branch no exista
        try {
          await gitExec(['rev-parse', '--verify', branchName], cwd)
          return {
            isError: true,
            content: [{ type: 'text' as const, text: `Error: La branch '${branchName}' ya existe.` }],
          }
        } catch {
          // Branch no existe — OK
        }

        // Ejecutar: fetch base → crear rama desde la base actualizada, sin tracking
        if (useRemote) await gitExec(fetchArgs, cwd)
        await gitExec(switchArgs, cwd)

        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(
                withWarnings(
                  {
                    success: true,
                    branch: branchName,
                    baseBranch: config.baseBranch,
                    from: startPoint,
                    upstream: false,
                  },
                  outcome,
                ),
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

  // ── df_find_branch ──
  server.tool(
    'df_find_branch',
    'Buscar si existe una rama local o remota que contenga un issue key (ej: PROJ-123). Devuelve la rama si existe o null.',
    {
      issueKey: z.string().describe('Clave del issue (ej: PROJ-123)'),
    },
    async (params) => {
      try {
        const config = await storage.resolveProject(process.cwd())
        const cwd = getProjectCwd(config)
        // Buscar en ramas locales y remotas
        if (!/^[A-Z][A-Z0-9_]+-\d+$/.test(params.issueKey)) throw new Error('Formato de issue key invalido. Formato esperado: PROJ-123')
        const remotes = (await gitExec(['remote'], cwd))
          .split('\n')
          .filter(Boolean)
          .sort((a, b) => b.length - a.length)
        const allBranches = await gitExec(['branch', '-a', '--format=%(refname)', '--list', `*${params.issueKey}*`], cwd)
        const branches = allBranches
          .split('\n')
          .map((ref) => {
            if (ref.startsWith('refs/heads/')) return ref.slice('refs/heads/'.length)
            const remoteBranch = ref.replace(/^refs\/remotes\//, '')
            const remote = remotes.find((name) => remoteBranch.startsWith(`${name}/`))
            return remote ? remoteBranch.slice(remote.length + 1) : remoteBranch
          })
          .filter((b) => b && b !== 'HEAD')
          .filter(Boolean)
          // Eliminar duplicados (local y remote pueden tener la misma)
          .filter((b, i, arr) => arr.indexOf(b) === i)

        if (branches.length === 0) {
          return {
            content: [
              {
                type: 'text' as const,
                text: JSON.stringify({ found: false, issueKey: params.issueKey }, null, 2),
              },
            ],
          }
        }

        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify({ found: true, issueKey: params.issueKey, branches }, null, 2),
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

  // ── df_checkout ──
  server.tool(
    'df_checkout',
    'Cambiar a una rama existente (local o remota). Las remotas se crean como rama local sin upstream. Verifica que no haya cambios sin commitear ni commits sin subir.',
    {
      branch: z.string().describe('Nombre de la rama'),
    },
    async (params) => {
      try {
        const config = await storage.resolveProject(process.cwd())
        const cwd = getProjectCwd(config)

        await validateBranchRef(params.branch, cwd)

        // Guard: verificar working directory limpio
        const status = await getWorkingDirStatus(cwd)
        if (!status.clean) {
          return {
            isError: true,
            content: [
              {
                type: 'text' as const,
                text: `Error: Hay cambios pendientes. Resuelve antes de cambiar de rama.\n\n${pendingChangesMessage(status)}`,
              },
            ],
          }
        }

        const resolution = await gitExecRaw(['rev-parse', '--symbolic-full-name', '--verify', '--end-of-options', params.branch], cwd)
        let resolvedRef = resolution.stdout
        if (resolution.code !== 0) {
          const remotes = (await gitExec(['remote'], cwd)).split('\n').filter(Boolean)
          const refs = (await gitExec(['for-each-ref', '--format=%(refname)', 'refs/remotes/'], cwd)).split('\n')
          const matches = remotes.map((remote) => `refs/remotes/${remote}/${params.branch}`).filter((ref) => refs.includes(ref))
          if (matches.length !== 1) throw new Error('Referencia remota ambigua o inexistente')
          resolvedRef = matches[0]
        }
        if (resolvedRef.startsWith('refs/remotes/')) {
          // Create an attached local branch (no upstream) rather than checking out a remote in detached HEAD.
          const remoteBranch = resolvedRef.slice('refs/remotes/'.length)
          const remotes = (await gitExec(['remote'], cwd)).split('\n').filter(Boolean)
          const remote = remotes.sort((a, b) => b.length - a.length).find((name) => remoteBranch.startsWith(`${name}/`))
          if (!remote) throw new Error('Referencia remota invalida')
          const localName = remoteBranch.slice(remote.length + 1)
          await validateBranchRef(`refs/heads/${localName}`, cwd)
          const local = await gitExecRaw(['rev-parse', '--verify', '-q', `refs/heads/${localName}`], cwd)
          if (local.code === 0) await gitExec(['switch', '--', localName], cwd)
          else await gitExec(['switch', '--no-track', '-c', localName, resolvedRef], cwd)
        } else if (resolvedRef.startsWith('refs/heads/')) {
          await gitExec(['switch', '--', resolvedRef.slice('refs/heads/'.length)], cwd)
        } else {
          throw new Error('La referencia no corresponde a una rama local o remota')
        }
        const current = await getCurrentBranch(cwd)

        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify({ success: true, branch: current }, null, 2),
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

  // ── df_pull ──
  server.tool(
    'df_pull',
    'Hacer pull (solo fast-forward) de la rama del mismo nombre en el remote del proyecto. Nunca crea commits de merge; si las ramas divergen, avisa.',
    {},
    async () => {
      try {
        const config = await storage.resolveProject(process.cwd())
        const cwd = getProjectCwd(config)
        const branch = await getCurrentBranch(cwd)
        if (!branch) throw new Error('No hay rama actual (HEAD desacoplado)')
        const remote = projectRemote(config)
        const result = await gitExecRaw(
          ['pull', '--ff-only', '--no-tags', '--', remote, `refs/heads/${await validateBranchRef(`refs/heads/${branch}`, cwd)}`],
          cwd,
        )
        if (result.code !== 0) {
          const diverged = /not possible to fast-forward|diverg/i.test(result.stderr)
          throw new Error(
            diverged
              ? `La rama local y ${remote}/${branch} han divergido. Decide tu si hacer rebase o merge; df_pull solo hace fast-forward.`
              : result.stderr || 'git pull fallo',
          )
        }
        const output = result.stdout

        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(
                {
                  success: true,
                  branch,
                  output: output || 'Already up to date.',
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

  // ── df_merge ──
  server.tool(
    'df_merge',
    'Mergear una rama en la rama actual. Requiere confirm: true. Si hay conflictos, los reporta sin abortar.',
    {
      branch: z.string().describe('Nombre de la rama a mergear en la rama actual'),
      confirm: z.boolean().optional().describe('true para ejecutar el merge'),
    },
    async (params) => {
      try {
        const config = await storage.resolveProject(process.cwd())
        const cwd = getProjectCwd(config)
        const source = await resolveMergeRef(params.branch, cwd)
        const currentBranch = await getCurrentBranch(cwd)

        // Reglas: no-merge-to-base, no-merge-from-dev y reglas declarativas
        const devBranches = ['int', 'integration', 'dev', 'develop', 'development']
        const outcome = await checkGitRules(storage, config, { tool: 'df_merge', branch: source.branch }, [
          {
            name: 'no-merge-to-base',
            violated: currentBranch === (await validateBranchRef(config.baseBranch, cwd)),
            message: `No se puede mergear directamente a '${config.baseBranch}'. Usa un PR/MR.`,
          },
          {
            name: 'no-merge-from-dev',
            violated: devBranches.includes(source.branch),
            message: `No se puede mergear '${params.branch}' hacia '${currentBranch}'. Las ramas de desarrollo solo reciben merges, no se sacan de ellas.`,
          },
        ])
        if (outcome.blocked) return blockedResult(outcome.blocked)

        // Sin confirm → preview
        if (!params.confirm) {
          return {
            content: [
              {
                type: 'text' as const,
                text: JSON.stringify(
                  withWarnings(
                    {
                      preview: true,
                      action: `git merge ${params.branch}`,
                      into: currentBranch,
                      from: params.branch,
                      message: 'Usa confirm: true para ejecutar el merge.',
                    },
                    outcome,
                  ),
                  null,
                  2,
                ),
              },
            ],
          }
        }

        // Ejecutar merge
        const result = await gitExecRaw(['merge', '--', source.ref], cwd)

        // Merge limpio
        if (result.code === 0) {
          return {
            content: [
              {
                type: 'text' as const,
                text: JSON.stringify(
                  withWarnings(
                    {
                      success: true,
                      into: currentBranch,
                      from: params.branch,
                      output: result.stdout || 'Merge completado.',
                    },
                    outcome,
                  ),
                  null,
                  2,
                ),
              },
            ],
          }
        }

        // Posible conflicto — listar archivos en conflicto
        const conflictResult = await gitExecRaw(['diff', '--name-only', '--diff-filter=U'], cwd)
        const conflictedFiles = conflictResult.stdout.split('\n').filter(Boolean)

        if (conflictedFiles.length > 0) {
          return {
            isError: true,
            content: [
              {
                type: 'text' as const,
                text: JSON.stringify(
                  {
                    conflict: true,
                    into: currentBranch,
                    from: params.branch,
                    conflictedFiles,
                    message: 'Hay conflictos en el merge. Resuelve los archivos listados, haz git add y git commit para completar.',
                  },
                  null,
                  2,
                ),
              },
            ],
          }
        }

        // Otro error de merge
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text: `Error en merge: ${result.stderr || result.stdout}`,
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

  // ── df_push ──
  server.tool(
    'df_push',
    'Hacer push de la rama actual a la rama del mismo nombre en el remote del proyecto (origin por defecto), sin configurar upstream. Requiere confirm: true para ejecutar. Sin confirm devuelve preview.',
    {
      confirm: z.boolean().optional().describe('true para ejecutar el push'),
    },
    async (params) => {
      try {
        const config = await storage.resolveProject(process.cwd())
        const cwd = getProjectCwd(config)
        const branch = await getCurrentBranch(cwd)

        const status = await getWorkingDirStatus(cwd)
        // Upstream config (branch.<name>.remote/merge) is ignored on purpose: always same-name branch on origin.
        const remote = projectRemote(config)
        if (!branch) throw new Error('No hay rama actual (HEAD desacoplado)')
        if (!(await hasRemote(remote, cwd))) throw new Error(`No existe el remote '${remote}'`)
        const destination = `refs/heads/${branch}`
        if (destination !== `refs/heads/${await validateBranchRef(destination, cwd)}`) {
          throw new Error('Destino de push invalido')
        }

        // Reglas: no-merge-to-base y reglas declarativas
        const baseBranch = await validateBranchRef(config.baseBranch, cwd)
        const outcome = await checkGitRules(storage, config, { tool: 'df_push', branch }, [
          {
            name: 'no-merge-to-base',
            violated: branch === baseBranch || destination === `refs/heads/${baseBranch}`,
            message: `No se puede pushear directamente a '${config.baseBranch}'. Usa una branch y crea un PR/MR.`,
          },
        ])
        if (outcome.blocked) return blockedResult(outcome.blocked)

        // Verificar que hay algo que pushear
        if (status.uncommittedFiles.length > 0) {
          return {
            isError: true,
            content: [
              {
                type: 'text' as const,
                text: `Error: Hay archivos sin commitear. Haz commit antes de push.\n\n${status.uncommittedFiles.join('\n')}`,
              },
            ],
          }
        }

        const commits = await getCommitsToPush(remote, branch, cwd)
        if (commits.length === 0) {
          return {
            content: [
              {
                type: 'text' as const,
                text: JSON.stringify(
                  {
                    skipped: true,
                    branch,
                    message: 'No hay commits pendientes de push.',
                  },
                  null,
                  2,
                ),
              },
            ],
          }
        }

        // Sin confirm → preview
        if (!params.confirm) {
          return {
            content: [
              {
                type: 'text' as const,
                text: JSON.stringify(
                  withWarnings(
                    {
                      preview: true,
                      branch,
                      commits,
                      upstream: false,
                      action: `git push --no-follow-tags --recurse-submodules=no ${remote} refs/heads/${branch}:${destination}`,
                      message: 'Usa confirm: true para ejecutar el push.',
                    },
                    outcome,
                  ),
                  null,
                  2,
                ),
              },
            ],
          }
        }

        // Con confirm → ejecutar
        const output = await gitExec(
          ['push', '--no-follow-tags', '--recurse-submodules=no', '--', remote, `refs/heads/${branch}:${destination}`],
          cwd,
        )

        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(
                withWarnings(
                  {
                    success: true,
                    branch,
                    pushedCommits: commits.length,
                    output: output || 'Push completado.',
                  },
                  outcome,
                ),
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

  // ── df_pr ──
  server.tool(
    'df_pr',
    'Crear un Pull Request (GitHub) o Merge Request (GitLab) de la rama actual contra main/master (salvo que el usuario pida otra base). Sin confirm devuelve preview. Antepone la clave del issue al titulo. Exige que la rama este subida. Nunca cierra el issue ni mergea.',
    {
      title: z.string().describe('Titulo del PR/MR'),
      body: z.string().optional().describe('Descripcion del PR/MR'),
      base: z
        .string()
        .optional()
        .describe('Rama destino. Por defecto main o master (o prBaseBranch del proyecto). Solo cambiarla si el usuario lo pide'),
      allowClose: z
        .boolean()
        .optional()
        .describe('Solo si el usuario lo pide expresamente: permite texto que cierra el issue (Closes PROJ-1, #done)'),
      draft: z.boolean().optional().describe('Crear como borrador'),
      reviewers: z.array(z.string()).optional().describe('Usuarios revisores (login de GitHub / username de GitLab)'),
      labels: z.array(z.string()).optional().describe('Etiquetas'),
      confirm: z.boolean().optional().describe('true para crear el PR/MR'),
    },
    async (params) => {
      try {
        const config = await storage.resolveProject(process.cwd())
        const cwd = getProjectCwd(config)
        const currentBranch = await getCurrentBranch(cwd)
        if (!currentBranch) throw new Error('No hay rama actual (HEAD desacoplado)')
        const remote = projectRemote(config)
        const target = await validateBranchRef(`refs/heads/${await resolvePrBase(config, remote, cwd, params.base)}`, cwd)

        // Validar que no estemos en la rama base / destino
        if (currentBranch === (await validateBranchRef(config.baseBranch, cwd)) || currentBranch === target) {
          return {
            isError: true,
            content: [
              {
                type: 'text' as const,
                text: `Error: No se puede crear un PR/MR desde '${currentBranch}' hacia '${target}'.`,
              },
            ],
          }
        }

        const pending = await getCommitsToPush(remote, currentBranch, cwd)
        if (pending.length > 0) {
          return {
            isError: true,
            content: [
              {
                type: 'text' as const,
                text: `Error: La rama tiene commits sin subir a ${remote}. Usa df_push antes de crear el PR/MR.\n\n${pending.join('\n')}`,
              },
            ],
          }
        }

        const outcome = await checkGitRules(storage, config, { tool: 'df_pr', branch: currentBranch })
        if (outcome.blocked) return blockedResult(outcome.blocked)

        const issueKey = issueKeyFromBranch(currentBranch, config.jiraProjectKey)
        const title = issueKey && !params.title.includes(issueKey) ? `${issueKey}: ${params.title}` : params.title
        assertNoClosingDirective({ title, body: params.body }, params.allowClose)

        const gitClient = createGitProviderClient(config)

        // Verificar si ya existe un PR/MR
        const existing = await gitClient.findPullRequest(currentBranch)
        if (existing) {
          return {
            isError: true,
            content: [
              {
                type: 'text' as const,
                text: JSON.stringify(
                  {
                    error: 'Ya existe un PR/MR para esta rama',
                    url: existing.url,
                    title: existing.title,
                    state: existing.state,
                  },
                  null,
                  2,
                ),
              },
            ],
          }
        }

        const request = {
          title,
          body: params.body,
          head: currentBranch,
          base: target,
          draft: params.draft,
          reviewers: params.reviewers,
          labels: params.labels,
        }

        if (!params.confirm) {
          return {
            content: [
              {
                type: 'text' as const,
                text: JSON.stringify(
                  withWarnings(
                    {
                      preview: true,
                      provider: config.gitProvider,
                      issueKey,
                      ...request,
                      message: 'Usa confirm: true para crear el PR/MR.',
                    },
                    outcome,
                  ),
                  null,
                  2,
                ),
              },
            ],
          }
        }

        const result = await gitClient.createPullRequest(request)

        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(
                {
                  success: true,
                  provider: result.provider,
                  url: result.url,
                  number: result.number ?? result.iid,
                  title: result.title,
                  base: target,
                  issueKey,
                  ...(result.warnings || outcome.warnings.length ? { warnings: [...(result.warnings ?? []), ...outcome.warnings] } : {}),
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

  // ── df_pr_status ──
  server.tool(
    'df_pr_status',
    'Estado del PR/MR de una rama (por defecto la actual): estado, borrador, mergeable, checks/pipeline y revisiones. Solo lectura.',
    {
      branch: z.string().optional().describe('Rama (por defecto la actual)'),
    },
    async (params) => {
      try {
        const config = await storage.resolveProject(process.cwd())
        const cwd = getProjectCwd(config)
        const branch = params.branch ? await validateBranchRef(`refs/heads/${params.branch}`, cwd) : await getCurrentBranch(cwd)
        if (!branch) throw new Error('No hay rama actual (HEAD desacoplado)')
        const status = await createGitProviderClient(config).getPullRequestStatus(branch)
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(status ?? { found: false, branch }, null, 2),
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
