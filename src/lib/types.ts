// ── Auth Types ──

export interface JiraCloudAuth {
  type: 'cloud'
  email: string
  apiToken: string
}

export interface JiraServerAuth {
  type: 'server'
  pat: string
}

// ── Project Config ──

export interface ProjectConfig {
  name: string
  jiraUrl: string
  jiraType: 'cloud' | 'server'
  jiraApiVersion: '2' | '3'
  jiraProjectKey: string
  jiraAuth: JiraCloudAuth | JiraServerAuth
  gitProvider: 'github' | 'gitlab'
  gitProviderUrl?: string
  gitAuth: { token: string }
  baseBranch: string
  /** Remote used for fetch/pull/push (default: origin). Upstream tracking is never configured. */
  gitRemote?: string
  /** Branch name template with {type}, {key}, {desc} (default: {type}/{key}-{desc}). */
  branchTemplate?: string
  paths: string[]
  repoOwner: string
  repoName: string
  repoId?: number
  /** Target branch for PR/MR. Default: main or master on the remote (whichever exists), then baseBranch. */
  prBaseBranch?: string
  /** Comment format for df_pr_comment. Placeholders: {kind} {label} {url} {title} {number} {branch} {base} {key}. */
  prCommentTemplate?: string
  /** Default {label} for df_pr_comment (e.g. "FRONT PRO"). */
  prCommentLabel?: string
  /** What each board column means and what is needed to leave it. */
  boards?: BoardGuide[]
  ruleOverrides?: Record<string, boolean>
  projectRules?: Rule[]
  createdAt: string
  updatedAt: string
}

// ── Boards ──

export interface ColumnGuide {
  /** Column name exactly as on the Jira board */
  column: string
  /** What the column means / what is done there */
  purpose?: string
  /** What must be true before moving the issue to the next column */
  exitCriteria?: string
  /** Block leaving the column until an attachment was added after the issue entered it */
  requiresEvidence?: boolean
}

export interface BoardGuide {
  /** Jira board id (from df_boards) */
  boardId: number
  /** Board name (informative, refreshed from Jira) */
  name: string
  /** Free description of the board (e.g. "Inbox: entrada y triage") */
  description?: string
  columns: ColumnGuide[]
}

// ── Flow System ──

export interface FlowStep {
  tool: string
  confirm?: boolean
  target?: string
  note?: string
}

export interface FlowDefinition {
  name: string
  trigger: string
  steps: FlowStep[]
}

// ── Jira Types ──

export interface JiraIssue {
  key: string
  summary: string
  description: string | null
  status: { name: string; id: string }
  priority: { name: string; id: string }
  assignee: { accountId: string; displayName: string; emailAddress?: string } | null
  reporter: { displayName: string; emailAddress?: string }
  labels: string[]
  components: { name: string }[]
  subtasks: { key: string; summary: string; status: string }[]
  comments: { author: string; body: string; created: string }[]
  created: string
  updated: string
}

export interface JiraTransition {
  id: string
  name: string
  to: { name: string; id: string; statusCategory?: { key?: string } }
}

// ── Git Types ──

export type { BranchKind as BranchType } from './branch.js'

export interface GitRemoteInfo {
  provider: 'github' | 'gitlab'
  owner: string
  repo: string
  url: string
  host?: string
}

export interface WorkingDirStatus {
  hasRemote: boolean
  clean: boolean
  uncommittedFiles: string[]
  unpushedCommits: string[]
}

export interface PullRequestResult {
  provider: 'github' | 'gitlab'
  url: string
  number?: number
  iid?: number
  title: string
  state: string
}

// ── Rules ──

export type RuleScope = 'git' | 'jira' | 'all'
export type RuleAction = 'block' | 'warn'

/**
 * Declarative condition that makes a custom rule enforceable. All declared fields must match.
 * - tools: tool names the rule applies to (e.g. ["df_push"])
 * - branch: regex tested against the branch involved (new/pushed/merged branch)
 * - targetStatus: case-insensitive regex tested against the Jira target status
 */
export interface RuleMatch {
  tools?: string[]
  branch?: string
  targetStatus?: string
}

export interface Rule {
  name: string
  description: string
  enabled: boolean
  scope: RuleScope
  action: RuleAction
  /** Without match the rule is advisory text for the AI; with match it is enforced by the server. */
  match?: RuleMatch
  createdAt: string
  updatedAt: string
}

export const DEFAULT_RULES: Rule[] = [
  {
    name: 'no-merge-to-base',
    description: 'No permitir merge directo a la rama base (main/master). Usar siempre PR/MR.',
    enabled: true,
    scope: 'git',
    action: 'block',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  },
  {
    name: 'no-close-issues',
    description:
      'No permitir mover issues a estados finales o de cierre (Done, Closed, Resolved, Finalizado, Cerrado, etc.). Solo un humano desde Jira deberia cerrar tareas.',
    enabled: true,
    scope: 'jira',
    action: 'block',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  },
  {
    name: 'no-merge-from-dev',
    description:
      'No permitir mergear ramas de desarrollo (int, integration, dev, develop, development) hacia otras ramas. Estas ramas solo reciben merges, no se sacan de ellas.',
    enabled: true,
    scope: 'git',
    action: 'block',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  },
  {
    name: 'no-close-directives',
    description:
      'No escribir en commits, PR/MR ni comentarios texto que cierre o resuelva issues automaticamente (Closes/Fixes/Resolves PROJ-1, #done, #close...). Solo si el usuario lo pide expresamente (allowClose).',
    enabled: true,
    scope: 'all',
    action: 'block',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  },
  {
    name: 'require-column-evidence',
    description:
      'No mover un issue hacia delante fuera de una columna marcada con requiresEvidence (df_board_guide) sin un adjunto nuevo (captura/evidencia) desde que entro en ella.',
    enabled: true,
    scope: 'jira',
    action: 'block',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  },
  {
    name: 'pr-target-main',
    description:
      'Los PR/MR van de la rama desarrollada contra main/master. Avisa si el destino es otra rama (solo deberia pasar si el usuario lo pide).',
    enabled: true,
    scope: 'git',
    action: 'warn',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  },
  {
    name: 'only-own-issues',
    description:
      'No permitir transicionar, asignar ni editar issues que no esten asignados al usuario actual. Solo se permite consultar y comentar.',
    enabled: true,
    scope: 'jira',
    action: 'block',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  },
]

// ── Server Config ──

export interface ServerConfig {
  [key: string]: unknown
}

// ── Default Flow ──

export const DEFAULT_FLOW: FlowDefinition = {
  name: 'start-task',
  trigger: "cuando el usuario dice 'vamos con', 'empezar tarea', 'nueva tarea' + issue ID",
  steps: [
    {
      tool: 'df_issue',
      note: 'Resume brevemente la tarea e indica a quien esta asignada (sin asignar, a ti o a otra persona)',
    },
    {
      tool: 'df_find_branch',
      note: 'Si found=true: df_checkout a esa rama y saltar df_branch. Si found=false: continuar',
    },
    {
      tool: 'df_branch',
      confirm: true,
      note: 'Solo si df_find_branch no encontro rama. Internamente: fetch de la rama base desde el remote y crear la rama con --no-track (sin upstream)',
    },
    {
      tool: 'df_assign',
      confirm: true,
      note: 'NUNCA asignar automaticamente. Si el issue esta sin asignar, PREGUNTA al usuario si quiere asignarselo y solo si dice que si llama a df_assign (preview y luego confirm). Si esta asignado a otra persona, avisalo y no lo reasignes. Si ya es suyo, saltar',
    },
    {
      tool: 'df_statuses',
      note: 'Obtener transiciones disponibles para saber el ID de "In Progress" o equivalente',
    },
    {
      tool: 'df_transition',
      target: 'In Progress',
      confirm: true,
      note: 'Si el issue no es del usuario, la regla only-own-issues lo bloqueara: avisa y salta este paso',
    },
  ],
}

/** start-task as shipped up to 0.2.0 (auto-assigned). Used to migrate untouched copies. */
const LEGACY_START_TASK_NOTES = [
  'Solo si df_find_branch no encontro rama. Internamente: checkout main/master, pull, crear rama',
  'Solo si df_find_branch no encontro rama. Internamente: fetch de la rama base desde origin y crear la rama con --no-track (sin upstream)',
]

/** True when a stored start-task is an unmodified legacy default (safe to replace). */
export function isLegacyStartTask(flow: FlowDefinition | null): boolean {
  if (!flow || flow.name !== 'start-task' || !Array.isArray(flow.steps)) return false
  if (flow.trigger !== "cuando el usuario dice 'vamos con', 'empezar tarea', 'nueva tarea' + issue ID") return false
  const sig = flow.steps.map((st) => `${st.tool}|${st.confirm ?? ''}|${st.target ?? ''}|${st.note ?? ''}`)
  return LEGACY_START_TASK_NOTES.some((branchNote) => {
    const legacy = [
      'df_issue|||AI lee el detalle, resume brevemente la tarea',
      'df_find_branch|||Si found=true: df_checkout a esa rama y saltar df_branch. Si found=false: continuar',
      `df_branch|true||${branchNote}`,
      'df_statuses|||Obtener transiciones disponibles para saber el ID de "In Progress" o equivalente',
      'df_transition|true|In Progress|',
      'df_assign|||Si el issue no tiene asignado, asignarlo al usuario actual',
    ]
    return sig.length === legacy.length && sig.every((v, k) => v === legacy[k])
  })
}

export const PR_READY_FLOW: FlowDefinition = {
  name: 'pr-ready',
  trigger: "cuando el usuario dice 'PR listo', 'MR listo', 'listo para revision', 'abre el PR' (opcionalmente con issue ID)",
  steps: [
    {
      tool: 'df_status',
      note: 'Comprobar rama, issue deducido, cambios sin commitear y commits sin subir. Si hay cambios sin commitear, preguntar si usar df_commit',
    },
    {
      tool: 'df_push',
      confirm: true,
      note: 'Sube la rama a la del mismo nombre en el remote, sin upstream. Si no hay commits pendientes, continuar',
    },
    { tool: 'df_issue', note: 'Leer el issue para redactar titulo y descripcion breves del PR/MR (que cambia y como probarlo)' },
    {
      tool: 'df_pr',
      confirm: true,
      note: 'De la rama desarrollada contra main/master (no pasar base salvo que el usuario lo pida). Titulo con la clave del issue. Mostrar preview antes de confirmar. Nunca incluir "Closes/Fixes PROJ-1" ni #done',
    },
    {
      tool: 'df_pr_comment',
      confirm: true,
      note: 'Comentar el enlace con el formato del proyecto (ej: "MR FRONT PRO -> url"). Preguntar la etiqueta si el usuario suele usarla y no esta configurada',
    },
    {
      tool: 'df_boards',
      note: 'Ver en que columna esta el issue, que exige para salir y cual es la siguiente. NO mover el issue automaticamente: preguntar al usuario. Nunca cerrarlo ni pasarlo a una columna final salvo peticion expresa',
    },
  ],
}

/** pr-ready as shipped in 0.2.0/0.2.1, used to migrate untouched copies. */
export const LEGACY_PR_READY_STEPS: FlowStep[] = [
  {
    tool: 'df_status',
    note: 'Comprobar rama, issue deducido, cambios sin commitear y commits sin subir. Si hay cambios sin commitear, preguntar si usar df_commit',
  },
  {
    tool: 'df_push',
    confirm: true,
    note: 'Sube la rama a la del mismo nombre en el remote, sin upstream. Si no hay commits pendientes, continuar',
  },
  { tool: 'df_issue', note: 'Leer el issue para redactar titulo y descripcion del PR (resumen, que cambia, como probarlo)' },
  { tool: 'df_pr', confirm: true, note: 'El titulo lleva la clave del issue. Mostrar preview al usuario antes de confirmar' },
  { tool: 'df_statuses', note: 'Buscar la transicion a "In Review" / "En revision" o equivalente' },
  { tool: 'df_transition', target: 'In Review', confirm: true, note: 'Si no existe un estado de revision, saltar' },
  { tool: 'df_comment', confirm: true, note: 'Comentar en el issue el enlace al PR/MR' },
]

export const FINISH_FLOW: FlowDefinition = {
  name: 'finish-task',
  trigger: "cuando el usuario dice 'ya se mergeo', 'terminar tarea', 'limpiar rama'",
  steps: [
    { tool: 'df_pr_status', note: 'Confirmar que el PR/MR esta mergeado' },
    {
      tool: 'df_finish',
      confirm: true,
      note: 'Vuelve a la base actualizada y borra la rama local. No cierra el issue (regla no-close-issues)',
    },
    { tool: 'df_worklog', note: 'Opcional: preguntar si quiere imputar tiempo antes de cerrar' },
  ],
}

export const DEFAULT_FLOWS: FlowDefinition[] = [DEFAULT_FLOW, PR_READY_FLOW, FINISH_FLOW]

/** Bump when DEFAULT_FLOWS gains new entries so existing installs receive them once. */
export const DEFAULT_FLOWS_VERSION = 4

/** Bump when DEFAULT_RULES gains rules; existing installs get the new ones once (deleted ones stay deleted). */
export const DEFAULT_RULES_VERSION = 2
/** Rules shipped in version 1 (0.1.x - 0.3.0). */
export const RULES_V1 = ['no-merge-to-base', 'no-close-issues', 'no-merge-from-dev', 'only-own-issues']

// ── Valid Tool Names (for flow validation) ──

export const VALID_TOOL_NAMES = [
  'df_project_setup',
  'df_project_update',
  'df_project_list',
  'df_project_switch',
  'df_project_delete',
  'df_issues',
  'df_issue',
  'df_statuses',
  'df_transition',
  'df_assign',
  'df_attachments',
  'df_read_attachment',
  'df_upload_attachments',
  'df_comment_attachments',
  'df_comment',
  'df_update_description',
  'df_get_description',
  'df_edit_description',
  'df_checklist_fields',
  'df_get_checklist',
  'df_update_checklist',
  'df_branch',
  'df_find_branch',
  'df_checkout',
  'df_pull',
  'df_push',
  'df_merge',
  'df_pr',
  'df_pr_status',
  'df_pr_comment',
  'df_boards',
  'df_board_guide',
  'df_status',
  'df_commit',
  'df_worklog',
  'df_finish',
  'df_rule_create',
  'df_rule_list',
  'df_rule_get',
  'df_rule_update',
  'df_rule_toggle',
  'df_rule_delete',
  'df_flow_create',
  'df_flow_list',
  'df_flow_get',
  'df_flow_update',
  'df_flow_delete',
  'df_rule_project_override',
  'df_rule_project_add',
  'df_rule_project_remove',
] as const
