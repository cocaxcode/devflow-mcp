import { execFile } from 'node:child_process'
import type { WorkingDirStatus } from './types.js'

const NETWORK_COMMANDS = new Set(['fetch', 'push', 'pull', 'ls-remote', 'clone'])
const NETWORK_TIMEOUT_MS = 90_000
const LOCAL_TIMEOUT_MS = 30_000
/** Commits run the repository hooks (lint, tests...), which may legitimately take a while. */
const COMMIT_TIMEOUT_MS = 300_000

/** First git subcommand, skipping global options such as `-c key=value`. */
function subcommand(args: string[]): string {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-c' || args[i] === '-C') {
      i++
      continue
    }
    if (!args[i].startsWith('-')) return args[i]
  }
  return ''
}

export function gitTimeoutMs(args: string[], env: NodeJS.ProcessEnv = process.env): number {
  const cmd = subcommand(args)
  const override = Number(env.DEVFLOW_GIT_TIMEOUT_MS)
  const base = Number.isFinite(override) && override > 0 ? override : null
  if (cmd === 'commit') return Math.max(base ?? 0, COMMIT_TIMEOUT_MS)
  if (NETWORK_COMMANDS.has(cmd)) return base ?? NETWORK_TIMEOUT_MS
  return base ?? LOCAL_TIMEOUT_MS
}

/**
 * Git must never wait for input: the MCP server has no user at the other end of git's prompts.
 * Credential prompts fail fast instead of hanging; the timeout covers the rest (unreachable hosts, SSH passphrases).
 */
export function gitEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    ...env,
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    GIT_ASKPASS: env.GIT_ASKPASS ?? '',
    SSH_ASKPASS_REQUIRE: 'never',
  }
}

function timeoutMessage(args: string[], ms: number): string {
  const cmd = subcommand(args)
  const hint = NETWORK_COMMANDS.has(cmd)
    ? ' Revisa red/VPN y que git no necesite credenciales interactivas (configura un credential helper o ssh-agent).'
    : ''
  return `git ${cmd} no respondio en ${Math.round(ms / 1000)} s y se cancelo.${hint} Ajustable con DEVFLOW_GIT_TIMEOUT_MS.`
}

interface RawResult {
  code: number
  stdout: string
  stderr: string
  timedOut: boolean
}

function run(args: string[], cwd?: string): Promise<RawResult> {
  const timeout = gitTimeoutMs(args)
  return new Promise((resolve) => {
    const child = execFile(
      'git',
      args,
      { cwd, encoding: 'utf-8', maxBuffer: 10 * 1024 * 1024, timeout, killSignal: 'SIGKILL', env: gitEnv(), windowsHide: true },
      (error, stdout, stderr) => {
        const timedOut = !!error && (error as NodeJS.ErrnoException & { killed?: boolean }).killed === true
        resolve({
          code: error ? (child.exitCode ?? 1) : 0,
          stdout: (stdout ?? '').trim(),
          stderr: timedOut ? timeoutMessage(args, timeout) : (stderr ?? '').trim(),
          timedOut,
        })
      },
    )
    // Nothing is ever written to git's stdin.
    child.stdin?.end()
  })
}

export async function gitExec(args: string[], cwd?: string): Promise<string> {
  const r = await run(args, cwd)
  if (r.code !== 0 || r.timedOut) throw new Error(r.stderr || r.stdout || `git ${subcommand(args)} fallo`)
  return r.stdout
}

export async function gitExecRaw(args: string[], cwd?: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const r = await run(args, cwd)
  return { code: r.timedOut ? 124 : r.code, stdout: r.stdout, stderr: r.stderr }
}

export async function getWorkingDirStatus(cwd?: string): Promise<WorkingDirStatus> {
  const uncommittedFiles: string[] = []
  const unpushedCommits: string[] = []

  // Cambios sin commitear
  const statusOutput = await gitExec(['status', '--porcelain'], cwd)
  if (statusOutput) {
    uncommittedFiles.push(...statusOutput.split('\n').filter(Boolean))
  }

  // Upstream tracking is intentionally ignored: "unpushed" means commits reachable from HEAD
  // that no remote-tracking ref contains. Branches never need branch.<name>.remote/merge.
  const remotes = (await gitExec(['remote'], cwd)).split('\n').filter(Boolean)
  const hasRemote = remotes.length > 0
  if (hasRemote) {
    const head = await gitExecRaw(['rev-parse', '--verify', '-q', 'HEAD'], cwd)
    if (head.code === 0) {
      const logOutput = await gitExec(['log', '--oneline', 'HEAD', '--not', '--remotes'], cwd)
      if (logOutput) unpushedCommits.push(...logOutput.split('\n').filter(Boolean))
    }
  }

  return {
    hasRemote,
    clean: uncommittedFiles.length === 0 && unpushedCommits.length === 0,
    uncommittedFiles,
    unpushedCommits,
  }
}

/** Commits of HEAD missing from `<remote>/<branch>` (or from every ref of that remote if the branch was never pushed). */
export async function getCommitsToPush(remote: string, branch: string, cwd?: string): Promise<string[]> {
  const remoteRef = `refs/remotes/${remote}/${branch}`
  const exists = await gitExecRaw(['rev-parse', '--verify', '-q', remoteRef], cwd)
  const args = exists.code === 0 ? ['log', '--oneline', `${remoteRef}..HEAD`] : ['log', '--oneline', 'HEAD', '--not', `--remotes=${remote}`]
  const output = await gitExec(args, cwd)
  return output ? output.split('\n').filter(Boolean) : []
}

export async function getCurrentBranch(cwd?: string): Promise<string> {
  return gitExec(['branch', '--show-current'], cwd)
}

export async function detectBaseBranch(cwd?: string, remote = 'origin'): Promise<string> {
  // Intentar symbolic-ref primero
  try {
    const ref = await gitExec(['symbolic-ref', `refs/remotes/${remote}/HEAD`], cwd)
    // refs/remotes/origin/main → main
    return ref.replace(`refs/remotes/${remote}/`, '')
  } catch {
    // Fallback: verificar si existe <remote>/main o <remote>/master
  }

  for (const candidate of ['main', 'master']) {
    const res = await gitExecRaw(['rev-parse', '--verify', '-q', `refs/remotes/${remote}/${candidate}`], cwd)
    if (res.code === 0) return candidate
  }

  throw new Error('No se pudo detectar la rama base (main/master). Configura baseBranch manualmente.')
}
