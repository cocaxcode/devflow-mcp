import { execFile } from 'node:child_process'
import type { WorkingDirStatus } from './types.js'

export async function gitExec(args: string[], cwd?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, encoding: 'utf-8', maxBuffer: 10 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        const message = stderr?.trim() || stdout?.trim() || error.message
        reject(new Error(message))
        return
      }
      resolve(stdout.trim())
    })
  })
}

export async function gitExecRaw(args: string[], cwd?: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile('git', args, { cwd, encoding: 'utf-8', maxBuffer: 10 * 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({
        code: error ? (child.exitCode ?? 1) : 0,
        stdout: (stdout ?? '').trim(),
        stderr: (stderr ?? '').trim(),
      })
    })
  })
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
  const args = exists.code === 0
    ? ['log', '--oneline', `${remoteRef}..HEAD`]
    : ['log', '--oneline', 'HEAD', '--not', `--remotes=${remote}`]
  const output = await gitExec(args, cwd)
  return output ? output.split('\n').filter(Boolean) : []
}

export async function getCurrentBranch(cwd?: string): Promise<string> {
  return gitExec(['branch', '--show-current'], cwd)
}

export async function detectBaseBranch(cwd?: string): Promise<string> {
  // Intentar symbolic-ref primero
  try {
    const ref = await gitExec(['symbolic-ref', 'refs/remotes/origin/HEAD'], cwd)
    // refs/remotes/origin/main → main
    return ref.replace('refs/remotes/origin/', '')
  } catch {
    // Fallback: verificar si existe origin/main o origin/master
  }

  try {
    await gitExec(['rev-parse', '--verify', 'origin/main'], cwd)
    return 'main'
  } catch {
    // main no existe
  }

  try {
    await gitExec(['rev-parse', '--verify', 'origin/master'], cwd)
    return 'master'
  } catch {
    // master tampoco existe
  }

  throw new Error('No se pudo detectar la rama base (main/master). Configura baseBranch manualmente.')
}
