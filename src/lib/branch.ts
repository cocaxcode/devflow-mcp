import type { ProjectConfig } from './types.js'

export const BRANCH_TYPES = ['feat', 'fix', 'chore', 'refactor', 'hotfix', 'docs', 'test', 'perf'] as const
export type BranchKind = (typeof BRANCH_TYPES)[number]

export const DEFAULT_BRANCH_TEMPLATE = '{type}/{key}-{desc}'
export const DEFAULT_REMOTE = 'origin'

const ISSUE_KEY = /^[A-Z][A-Z0-9_]+-\d+$/

export function isValidIssueKey(key: string): boolean {
  return ISSUE_KEY.test(key)
}

/** Kebab-case ASCII slug: "Añadir Login (v2)" -> "anadir-login-v2". */
export function slugify(text: string, maxLength = 50): string {
  const slug = text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return slug.slice(0, maxLength).replace(/-+$/, '')
}

export function validateBranchTemplate(template: string): void {
  if (!template.includes('{key}')) throw new Error('La plantilla de rama debe contener {key}')
  const unknown = template.match(/\{[^}]*\}/g)?.filter((t) => !['{type}', '{key}', '{desc}'].includes(t)) ?? []
  if (unknown.length > 0) throw new Error(`Variables desconocidas en la plantilla: ${unknown.join(', ')}`)
}

export function buildBranchName(template: string, values: { type: string; key: string; desc: string }): string {
  validateBranchTemplate(template)
  if (!isValidIssueKey(values.key)) throw new Error(`Issue key invalido '${values.key}'. Formato esperado: PROJ-123`)
  const desc = slugify(values.desc)
  if (!desc && template.includes('{desc}')) throw new Error('La descripcion queda vacia tras normalizarla a kebab-case')
  return template
    .replaceAll('{type}', values.type)
    .replaceAll('{key}', values.key)
    .replaceAll('{desc}', desc)
    .replace(/-+$/, '')
}

/** First Jira key found in a branch name (prefers the configured project key). */
export function issueKeyFromBranch(branch: string, projectKey?: string): string | null {
  const matches = branch.match(/[A-Z][A-Z0-9_]+-\d+/g) ?? []
  if (projectKey) {
    const own = matches.find((m) => m.startsWith(`${projectKey}-`))
    if (own) return own
  }
  return matches[0] ?? null
}

export function validateRemoteName(remote: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(remote)) throw new Error(`Nombre de remote invalido '${remote}'`)
  return remote
}

export function projectRemote(config: Pick<ProjectConfig, 'gitRemote'>): string {
  return validateRemoteName(config.gitRemote ?? DEFAULT_REMOTE)
}
