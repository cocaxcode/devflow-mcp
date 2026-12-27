import { mkdir, readFile, writeFile, readdir, unlink, chmod, rename } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { join, dirname, normalize, basename } from 'node:path'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import type { ProjectConfig, FlowDefinition, ServerConfig, Rule } from './types.js'
import {
  DEFAULT_FLOW,
  DEFAULT_FLOWS,
  DEFAULT_FLOWS_VERSION,
  DEFAULT_RULES,
  DEFAULT_RULES_VERSION,
  RULES_V1,
  LEGACY_PR_READY_STEPS,
  PR_READY_FLOW,
  isLegacyStartTask,
} from './types.js'

export function sanitizeName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
}

/** Canonical form of a path for scope matching: resolves symlinks (/var -> /private/var on macOS) when it exists. */
export function canonicalPath(path: string): string {
  // Resolve the deepest existing ancestor so /link/not-yet-created still maps to /real/not-yet-created.
  let current = normalize(path)
  const rest: string[] = []
  let resolved: string
  for (;;) {
    try {
      resolved = join(realpathSync.native(current), ...rest)
      break
    } catch {
      const parent = dirname(current)
      if (parent === current) {
        resolved = normalize(path)
        break
      }
      rest.unshift(basename(current))
      current = parent
    }
  }
  return normalize(resolved).replace(/\\/g, '/').replace(/\/+$/, '') || '/'
}

function isWithin(cwd: string, scope: string): boolean {
  return cwd === scope || cwd.startsWith(scope.endsWith('/') ? scope : scope + '/')
}

/** Working directory for git commands: the project path that contains cwd, else the first path. */
export function projectCwd(config: { paths: string[] }, cwd: string = process.cwd()): string {
  const current = canonicalPath(cwd)
  const match = config.paths
    .map((p) => ({ p, c: canonicalPath(p) }))
    .filter(({ c }) => isWithin(current, c))
    .sort((a, b) => b.c.length - a.c.length)[0]
  return match?.p ?? config.paths[0] ?? cwd
}

export class Storage {
  private readonly baseDir: string
  private readonly projectsDir: string
  private readonly flowsDir: string
  private readonly rulesDir: string
  private activeProject: string | null = null
  private rulesSeeded = false
  private dirSecured = false
  private readonly configFile: string

  constructor(baseDir?: string) {
    this.baseDir = baseDir ?? process.env.DEVFLOW_MCP_DIR ?? join(homedir(), '.devflow-mcp')
    this.projectsDir = join(this.baseDir, 'projects')
    this.flowsDir = join(this.baseDir, 'flows')
    this.rulesDir = join(this.baseDir, 'rules')
    this.configFile = join(this.baseDir, 'config.json')
  }

  // ── Projects ──

  async saveProject(config: ProjectConfig): Promise<void> {
    await this.ensureDir('projects')
    const filePath = join(this.projectsDir, `${sanitizeName(config.name)}.json`)
    await this.writeJson(filePath, config)
    await this.chmodSafe(filePath)
  }

  async getProject(name: string): Promise<ProjectConfig | null> {
    const filePath = join(this.projectsDir, `${sanitizeName(name)}.json`)
    return this.readJson<ProjectConfig>(filePath)
  }

  async listProjects(): Promise<ProjectConfig[]> {
    await this.ensureDir('projects')
    const files = await this.listJsonFiles(this.projectsDir)
    const projects = await Promise.all(files.map((file) => this.readJson<ProjectConfig>(join(this.projectsDir, file))))
    return projects.filter((p): p is ProjectConfig => p !== null)
  }

  async deleteProject(name: string): Promise<void> {
    const project = await this.getProject(name)
    if (!project) {
      throw new Error(`Proyecto '${name}' no encontrado`)
    }

    await unlink(join(this.projectsDir, `${sanitizeName(name)}.json`))

    if (this.activeProject && sanitizeName(this.activeProject) === sanitizeName(name)) {
      this.activeProject = null
    }
  }

  // ── Active Project ──

  async getActiveProject(): Promise<string | null> {
    return this.activeProject
  }

  async setActiveProject(name: string): Promise<void> {
    const project = await this.getProject(name)
    if (!project) throw new Error(`Proyecto '${name}' no encontrado`)
    this.activeProject = name
  }

  async clearActiveProject(): Promise<void> {
    this.activeProject = null
  }

  /** Resuelve el proyecto activo: 1) active de sesión, 2) default por scope (CWD en paths) */
  async resolveProject(cwd: string): Promise<ProjectConfig> {
    // 1. Active de sesión (active-project file)
    const activeName = await this.getActiveProject()
    if (activeName) {
      const activeProject = await this.getProject(activeName)
      if (activeProject) return activeProject
    }

    // 2. Default por scope (CWD matchea paths del proyecto)
    const normalizedCwd = canonicalPath(cwd)
    const projects = await this.listProjects()
    const found = await this.resolveDefaultProject(cwd)
    if (found) return found

    const projectNames = projects.map((p) => p.name).join(', ')
    throw new Error(
      `El directorio actual (${normalizedCwd}) no coincide con ningún proyecto configurado.` +
        (projectNames ? ` Proyectos disponibles: ${projectNames}.` : '') +
        ' Navega al directorio del proyecto o usa df_project_setup para configurar uno nuevo.',
    )
  }

  /** Resuelve el proyecto default por scope (sin considerar active de sesión) */
  resolveDefaultProject(cwd: string): Promise<ProjectConfig | null> {
    const normalizedCwd = canonicalPath(cwd)
    return this.listProjects().then((projects) => {
      // Most specific (longest) matching scope wins, so nested repos resolve to the right project.
      let best: { project: ProjectConfig; length: number } | null = null
      for (const project of projects) {
        for (const path of project.paths) {
          const scope = canonicalPath(path)
          if (isWithin(normalizedCwd, scope) && (!best || scope.length > best.length)) {
            best = { project, length: scope.length }
          }
        }
      }
      return best?.project ?? null
    })
  }

  // ── Flows ──

  async saveFlow(flow: FlowDefinition): Promise<void> {
    await this.ensureDir('flows')
    const filePath = join(this.flowsDir, `${sanitizeName(flow.name)}.yaml`)
    await this.writeAtomic(filePath, stringifyYaml(flow))
  }

  async getFlow(name: string): Promise<FlowDefinition | null> {
    await this.ensureDefaultFlow()
    return this.readFlow(name)
  }

  private async readFlow(name: string): Promise<FlowDefinition | null> {
    try {
      const filePath = join(this.flowsDir, `${sanitizeName(name)}.yaml`)
      const content = await readFile(filePath, 'utf-8')
      return parseYaml(content) as FlowDefinition
    } catch {
      return null
    }
  }

  async listFlows(): Promise<FlowDefinition[]> {
    await this.ensureDefaultFlow()
    try {
      const files = await readdir(this.flowsDir)
      const yamlFiles = files.filter((f) => f.endsWith('.yaml'))
      const flows = await Promise.all(
        yamlFiles.map(async (file) => {
          try {
            const content = await readFile(join(this.flowsDir, file), 'utf-8')
            return parseYaml(content) as FlowDefinition
          } catch {
            return null
          }
        }),
      )
      return flows.filter((f): f is FlowDefinition => f !== null)
    } catch {
      return []
    }
  }

  async deleteFlow(name: string): Promise<void> {
    const flow = await this.getFlow(name)
    if (!flow) {
      throw new Error(`Flow '${name}' no encontrado`)
    }
    await unlink(join(this.flowsDir, `${sanitizeName(name)}.yaml`))
  }

  /**
   * Seeds default flows. Fresh installs get all of them; existing installs receive only flows added
   * after their recorded defaultFlowsVersion, so flows the user deleted are not recreated.
   */
  async ensureDefaultFlow(): Promise<void> {
    await this.ensureDir('flows')
    const files = (await readdir(this.flowsDir).catch(() => [] as string[])).filter((f) => f.endsWith('.yaml'))
    const config = await this.getConfig()
    const seeded = typeof config.defaultFlowsVersion === 'number' ? config.defaultFlowsVersion : files.length > 0 ? 1 : 0
    if (seeded >= DEFAULT_FLOWS_VERSION) return
    // Version 1 shipped only start-task.
    const toSeed = seeded === 0 ? DEFAULT_FLOWS : DEFAULT_FLOWS.filter((f) => f.name !== 'start-task')
    for (const flow of toSeed) {
      if (!files.includes(`${sanitizeName(flow.name)}.yaml`)) await this.saveFlow(flow)
    }
    // Version 3: start-task no longer auto-assigns. Replace only untouched legacy copies; custom ones are kept.
    if (seeded > 0 && seeded < 3) {
      const current = await this.readFlow('start-task')
      if (isLegacyStartTask(current)) await this.saveFlow(DEFAULT_FLOW)
    }
    // Version 4: pr-ready targets main/master, uses df_pr_comment and never moves the issue on its own.
    if (seeded > 1 && seeded < 4) {
      const current = await this.readFlow('pr-ready')
      if (current && JSON.stringify(current.steps) === JSON.stringify(LEGACY_PR_READY_STEPS)) await this.saveFlow(PR_READY_FLOW)
    }
    await this.setConfig('defaultFlowsVersion', DEFAULT_FLOWS_VERSION)
  }

  // ── Rules ──

  async saveRule(rule: Rule): Promise<void> {
    await this.ensureDefaultRules()
    const filePath = join(this.rulesDir, `${sanitizeName(rule.name)}.json`)
    await this.writeJson(filePath, rule)
  }

  async getRule(name: string): Promise<Rule | null> {
    await this.ensureDefaultRules()
    return this.readJson<Rule>(join(this.rulesDir, `${sanitizeName(name)}.json`))
  }

  async listRules(): Promise<Rule[]> {
    await this.ensureDefaultRules()
    const files = await this.listJsonFiles(this.rulesDir)
    const rules = await Promise.all(files.map((file) => this.readJson<Rule>(join(this.rulesDir, file))))
    return rules.filter((r): r is Rule => r !== null)
  }

  async deleteRule(name: string): Promise<void> {
    const rule = await this.getRule(name)
    if (!rule) {
      throw new Error(`Regla '${name}' no encontrada`)
    }
    await unlink(join(this.rulesDir, `${sanitizeName(name)}.json`))
  }

  /**
   * Seeds the built-in rules exactly once. Runs before any rule read/write, so creating a custom rule
   * first no longer prevents the defaults from existing. Legacy installs with rules are marked as seeded
   * (their deleted defaults are not recreated).
   */
  async ensureDefaultRules(): Promise<void> {
    if (this.rulesSeeded) return
    await this.ensureDir('rules')
    const config = await this.getConfig()
    const files = (await readdir(this.rulesDir).catch(() => [] as string[])).filter((f) => f.endsWith('.json'))
    // 0 = never seeded; 1 = legacy (defaultRulesSeeded or rules already present)
    const seeded =
      typeof config.defaultRulesVersion === 'number' ? config.defaultRulesVersion : config.defaultRulesSeeded || files.length > 0 ? 1 : 0
    if (seeded < DEFAULT_RULES_VERSION) {
      const toSeed = seeded === 0 ? DEFAULT_RULES : DEFAULT_RULES.filter((r) => !RULES_V1.includes(r.name))
      for (const rule of toSeed) {
        if (!files.includes(`${sanitizeName(rule.name)}.json`)) {
          await this.writeJson(join(this.rulesDir, `${sanitizeName(rule.name)}.json`), rule)
        }
      }
      await this.setConfig('defaultRulesSeeded', true)
      await this.setConfig('defaultRulesVersion', DEFAULT_RULES_VERSION)
    }
    this.rulesSeeded = true
  }

  async getActiveRules(scope?: 'git' | 'jira', projectName?: string): Promise<Rule[]> {
    // 1. Reglas globales
    const globalRules = await this.listRules()

    // 2. Merge con overrides del proyecto
    let project: ProjectConfig | null = null
    if (projectName) {
      project = await this.getProject(projectName)
    }

    const overrides = project?.ruleOverrides ?? {}
    const projectRules = project?.projectRules ?? []

    // Aplicar overrides: proyecto puede desactivar/activar reglas globales
    const mergedRules = globalRules.map((r) => {
      if (r.name in overrides) {
        return { ...r, enabled: overrides[r.name] }
      }
      return r
    })

    // Añadir reglas propias del proyecto
    const allRules = [...mergedRules, ...projectRules]

    return allRules.filter((r) => {
      if (!r.enabled) return false
      if (!scope) return true
      return r.scope === scope || r.scope === 'all'
    })
  }

  // ── Config ──

  async getConfig(): Promise<ServerConfig> {
    const config = await this.readJson<ServerConfig>(this.configFile)
    return config ?? {}
  }

  async setConfig(key: string, value: unknown): Promise<void> {
    const config = await this.getConfig()
    config[key] = value
    await this.ensureDir()
    await this.writeJson(this.configFile, config)
  }

  // ── Private Helpers ──

  /** The data dir holds credentials: owner-only (0700) on POSIX; chmod is a no-op on Windows. */
  private async ensureDir(subdir?: string): Promise<void> {
    const dir = subdir ? join(this.baseDir, subdir) : this.baseDir
    await mkdir(dir, { recursive: true, mode: 0o700 })
    if (!this.dirSecured) {
      this.dirSecured = true
      await chmod(this.baseDir, 0o700).catch(() => {})
      // Files copied from another machine or written by old versions may be world-readable: tighten them once.
      const projectsDir = join(this.baseDir, 'projects')
      const files = await readdir(projectsDir).catch(() => [] as string[])
      await Promise.all(files.filter((f) => f.endsWith('.json')).map((f) => chmod(join(projectsDir, f), 0o600).catch(() => {})))
    }
  }

  private async readJson<T>(filePath: string): Promise<T | null> {
    try {
      const content = await readFile(filePath, 'utf-8')
      return JSON.parse(content) as T
    } catch {
      return null
    }
  }

  private async writeJson(filePath: string, data: unknown): Promise<void> {
    await this.writeAtomic(filePath, JSON.stringify(data, null, 2))
  }

  /**
   * Atomic write (temp file + rename) created owner-only from the start, so a concurrent reader never
   * sees a half-written file and credentials are never briefly world-readable.
   */
  private async writeAtomic(filePath: string, content: string): Promise<void> {
    const tmpPath = join(dirname(filePath), `.tmp-${randomBytes(6).toString('hex')}`)
    await writeFile(tmpPath, content, { encoding: 'utf-8', mode: 0o600 })
    try {
      await rename(tmpPath, filePath)
    } catch {
      // Windows: rename can fail if the target is locked; fall back to a direct write
      await writeFile(filePath, content, { encoding: 'utf-8', mode: 0o600 })
      await unlink(tmpPath).catch(() => {})
    }
  }

  private async listJsonFiles(dir: string): Promise<string[]> {
    try {
      const files = await readdir(dir)
      return files.filter((f) => f.endsWith('.json'))
    } catch {
      return []
    }
  }

  private async chmodSafe(filePath: string): Promise<void> {
    try {
      await chmod(filePath, 0o600)
    } catch {
      // Windows: chmod no soportado, ignorar
    }
  }
}
