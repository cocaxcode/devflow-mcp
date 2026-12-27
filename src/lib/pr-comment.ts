import { gitExecRaw } from './git-exec.js'
import type { ProjectConfig } from './types.js'

export const DEFAULT_PR_COMMENT_TEMPLATE = '{kind} {label} -> {url}'
const PLACEHOLDERS = ['kind', 'label', 'url', 'title', 'number', 'branch', 'base', 'key'] as const
export type PrCommentVars = Record<(typeof PLACEHOLDERS)[number], string>

export function validatePrCommentTemplate(template: string): void {
  if (!template.includes('{url}')) throw new Error('La plantilla del comentario debe contener {url}')
  if (template.length > 500) throw new Error('La plantilla del comentario es demasiado larga (max 500)')
  const unknown = [...template.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).filter((p) => !(PLACEHOLDERS as readonly string[]).includes(p))
  if (unknown.length) throw new Error(`Variables desconocidas en la plantilla: ${unknown.join(', ')}. Validas: ${PLACEHOLDERS.join(', ')}`)
}

type Segment = { text: string; link?: string }

/** Renders the template into lines of segments; {url} becomes a link segment. Empty {label} collapses spaces. */
export function renderPrComment(template: string, vars: PrCommentVars): Segment[][] {
  validatePrCommentTemplate(template)
  return template.split('\n').map((line) => {
    const segments: Segment[] = []
    for (const part of line.split(/(\{url\})/)) {
      if (part === '{url}') {
        segments.push({ text: vars.url, link: vars.url })
        continue
      }
      const text = part.replace(/\{(\w+)\}/g, (_m, k: keyof PrCommentVars) => vars[k] ?? '')
      if (text) segments.push({ text })
    }
    // collapse double spaces left by empty placeholders, trim edges
    for (const s of segments) if (!s.link) s.text = s.text.replace(/ {2,}/g, ' ')
    if (segments[0] && !segments[0].link) segments[0].text = segments[0].text.trimStart()
    const last = segments[segments.length - 1]
    if (last && !last.link) last.text = last.text.trimEnd()
    return segments.filter((s) => s.text)
  })
}

export function prCommentPlain(lines: Segment[][]): string {
  return lines.map((l) => l.map((s) => s.text).join('')).join('\n')
}

export function prCommentAdf(lines: Segment[][]): unknown {
  return {
    type: 'doc',
    version: 1,
    content: lines
      .filter((l) => l.length)
      .map((l) => ({
        type: 'paragraph',
        content: l.map((s) =>
          s.link ? { type: 'text', text: s.text, marks: [{ type: 'link', attrs: { href: s.link } }] } : { type: 'text', text: s.text },
        ),
      })),
  }
}

export function prCommentWiki(lines: Segment[][]): string {
  return lines.map((l) => l.map((s) => (s.link ? `[${s.text}|${s.link}]` : s.text)).join('')).join('\n')
}

// ── Never close the issue implicitly ──

const CLOSING_KEYWORDS =
  /\b(close[sd]?|closing|fix(?:e[sd])?|fixing|resolve[sd]?|resolving|implement(?:s|ed)?)\b[\s:]+(?:jira:\s*)?[A-Z][A-Z0-9_]+-\d+/i
const SMART_COMMIT_CLOSE =
  /(^|\s)#(close[sd]?|done|resolve[sd]?|finish(ed)?|complete[d]?|cerrar|cerrad[oa]|hech[oa]|finalizad[oa]|finalizar|terminad[oa]|resuelt[oa])\b/i

/**
 * Text that would make GitLab/Jira integrations or Jira smart commits close/resolve an issue when pushed or merged.
 * Returns the offending fragment or null.
 */
export function findClosingDirective(text: string | undefined): string | null {
  if (!text) return null
  const m = text.match(CLOSING_KEYWORDS) ?? text.match(SMART_COMMIT_CLOSE)
  return m ? m[0].trim() : null
}

/** Check for the built-in rule no-close-directives. allowClose = the user asked explicitly for this call. */
export function closingDirectiveCheck(fields: Record<string, string | undefined>, allowClose?: boolean) {
  for (const [field, value] of Object.entries(fields)) {
    const hit = allowClose ? null : findClosingDirective(value)
    if (hit) {
      return {
        name: 'no-close-directives' as const,
        violated: true,
        message:
          `'${field}' contiene '${hit}', que puede cerrar/resolver el issue automaticamente (integracion Jira o smart commit). ` +
          'Quitalo, o pasa allowClose: true solo si el usuario lo ha pedido expresamente.',
      }
    }
  }
  return { name: 'no-close-directives' as const, violated: false, message: '' }
}

// ── PR/MR target ──

/**
 * PRs/MRs go from the developed branch to main/master unless the user says otherwise:
 * explicit base > project prBaseBranch > main or master on the remote > baseBranch.
 */
export async function resolvePrBase(config: ProjectConfig, remote: string, cwd: string, explicit?: string): Promise<string> {
  if (explicit) return explicit
  if (config.prBaseBranch) return config.prBaseBranch
  for (const candidate of ['main', 'master']) {
    const r = await gitExecRaw(['rev-parse', '--verify', '-q', `refs/remotes/${remote}/${candidate}`], cwd)
    if (r.code === 0) return candidate
  }
  for (const candidate of ['main', 'master']) {
    const r = await gitExecRaw(['ls-remote', '--exit-code', '--heads', remote, candidate], cwd)
    if (r.code === 0) return candidate
  }
  return config.baseBranch
}
