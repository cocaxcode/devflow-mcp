import type { GitRemoteInfo } from '../types.js'
import { gitExec } from '../git-exec.js'

/**
 * Parsea una URL de remote git y detecta el provider.
 *
 * Soporta:
 * - SSH:   git@github.com:owner/repo.git
 * - HTTPS: https://github.com/owner/repo.git
 * - HTTPS: https://gitlab.company.com/group/repo.git
 * - SSH:   git@gitlab.company.com:group/repo.git
 */
export function parseRemoteString(remoteUrl: string): GitRemoteInfo {
  let owner: string
  let repo: string
  let host: string

  // SSH format: git@host:owner/repo.git
  const sshMatch = remoteUrl.match(/^git@([^:]+):(.+?)(?:\.git)?$/)
  if (sshMatch) {
    host = sshMatch[1]
    const path = sshMatch[2]
    const parts = path.split('/')
    repo = parts.pop()!
    owner = parts.join('/')
  } else {
    // HTTPS format: https://host/owner/repo.git
    const httpsMatch = remoteUrl.match(/^https?:\/\/([^/]+)\/(.+?)(?:\.git)?$/)
    if (!httpsMatch) {
      throw new Error(`No se pudo parsear la URL del remote: ${remoteUrl}`)
    }
    host = httpsMatch[1]
    const path = httpsMatch[2]
    const parts = path.split('/')
    repo = parts.pop()!
    owner = parts.join('/')
  }

  // Detectar provider por host
  // github.com, GitHub Enterprise (github.empresa.com, *.ghe.com) -> GitHub; everything else -> GitLab.
  // df_project_setup accepts an explicit gitProvider when the host name is ambiguous.
  const hostname = host
    .replace(/^[^@]*@/, '')
    .replace(/:\d+$/, '')
    .toLowerCase()
  const provider: 'github' | 'gitlab' =
    hostname === 'github.com' || /(^|\.)github\./.test(hostname) || hostname.endsWith('.ghe.com') ? 'github' : 'gitlab'

  return { provider, owner, repo, url: remoteUrl, host: hostname }
}

/**
 * Detecta el remote origin del directorio actual y lo parsea.
 */
export async function parseRemoteUrl(cwd?: string, remote = 'origin'): Promise<GitRemoteInfo> {
  const remoteUrl = await gitExec(['remote', 'get-url', '--', remote], cwd)
  if (!remoteUrl) {
    throw new Error(`No hay remote "${remote}" configurado. Configura un remote primero.`)
  }
  return parseRemoteString(remoteUrl)
}
