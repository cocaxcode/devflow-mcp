import type { ProjectConfig } from '../types.js'
import type { GitProviderClient } from './types.js'
import { GitHubClient, githubApiBase } from './github.js'
import { GitLabClient } from './gitlab.js'
import { resolveSecret } from '../secrets.js'

export function createGitProviderClient(config: ProjectConfig): GitProviderClient {
  const token = resolveSecret(config.gitAuth.token)
  if (config.gitProvider === 'github') {
    return new GitHubClient(token, config.repoOwner, config.repoName, githubApiBase(config.gitProviderUrl))
  }

  if (!config.repoId) {
    throw new Error('GitLab project ID no configurado. Ejecuta df_project_setup de nuevo.')
  }

  const baseUrl = config.gitProviderUrl ?? 'https://gitlab.com'
  return new GitLabClient(token, baseUrl, config.repoId)
}
