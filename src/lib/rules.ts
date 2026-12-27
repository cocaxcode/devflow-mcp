import type { Storage } from './storage.js'
import type { Rule, RuleMatch } from './types.js'

export const BUILTIN_RULES = ['no-merge-to-base', 'no-close-issues', 'no-merge-from-dev', 'only-own-issues'] as const

export interface RuleContext {
  tool: string
  /** Branch the action is about (new branch, pushed branch, merge source...). */
  branch?: string
  /** Target Jira status name for transitions. */
  targetStatus?: string
}

export interface RuleOutcome {
  blocked: string | null
  warnings: string[]
}

export function validateRuleMatch(match: RuleMatch | undefined): void {
  if (!match) return
  for (const key of ['branch', 'targetStatus'] as const) {
    const pattern = match[key]
    if (pattern === undefined) continue
    if (pattern.length > 200) throw new Error(`Patron ${key} demasiado largo`)
    try {
      new RegExp(pattern)
    } catch {
      throw new Error(`Patron ${key} no es una expresion regular valida: ${pattern}`)
    }
  }
  if (match.tools && match.tools.some((t) => !/^df_[a-z_]+$/.test(t))) throw new Error('match.tools solo admite nombres de tools df_*')
  if (!match.tools?.length && match.branch === undefined && match.targetStatus === undefined) {
    throw new Error('match necesita al menos tools, branch o targetStatus')
  }
}

/** A declarative rule applies when every condition it declares holds for the context. */
export function ruleMatches(match: RuleMatch, ctx: RuleContext): boolean {
  if (match.tools?.length && !match.tools.includes(ctx.tool)) return false
  if (match.branch !== undefined) {
    if (ctx.branch === undefined || !new RegExp(match.branch).test(ctx.branch)) return false
  }
  if (match.targetStatus !== undefined) {
    if (ctx.targetStatus === undefined || !new RegExp(match.targetStatus, 'i').test(ctx.targetStatus)) return false
  }
  return true
}

/** Applies a rule's action to a violation: block -> blocked message, warn -> warning. */
export function applyRule(outcome: RuleOutcome, rule: Rule, message: string): void {
  if (rule.action === 'block') outcome.blocked ??= `Bloqueado por regla '${rule.name}': ${message}`
  else outcome.warnings.push(`Aviso de regla '${rule.name}': ${message}`)
}

/** Evaluates custom (non built-in) declarative rules. Rules without `match` are advisory only. */
export async function evaluateCustomRules(
  storage: Storage,
  projectName: string,
  scope: 'git' | 'jira',
  ctx: RuleContext,
): Promise<RuleOutcome> {
  const outcome: RuleOutcome = { blocked: null, warnings: [] }
  const rules = await storage.getActiveRules(scope, projectName)
  for (const rule of rules) {
    if ((BUILTIN_RULES as readonly string[]).includes(rule.name) || !rule.match) continue
    if (ruleMatches(rule.match, ctx)) applyRule(outcome, rule, rule.description)
  }
  return outcome
}

export function blockedResult(message: string) {
  return { isError: true, content: [{ type: 'text' as const, text: message }] }
}
