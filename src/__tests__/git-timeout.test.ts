import { afterEach, describe, expect, it, vi } from 'vitest'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { gitEnv, gitExec, gitExecRaw, gitTimeoutMs } from '../lib/git-exec.js'

describe('git never hangs', () => {
  let dir: string
  let server: Server | undefined
  afterEach(() => {
    vi.unstubAllEnvs()
    server?.close()
    server = undefined
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  it('timeouts per command type, overridable, commits get room for hooks', () => {
    expect(gitTimeoutMs(['fetch', 'origin'], {})).toBe(90_000)
    expect(gitTimeoutMs(['-c', 'x=y', 'push', 'origin'], {})).toBe(90_000)
    expect(gitTimeoutMs(['status'], {})).toBe(30_000)
    expect(gitTimeoutMs(['commit', '-m', 'x'], {})).toBe(300_000)
    expect(gitTimeoutMs(['fetch'], { DEVFLOW_GIT_TIMEOUT_MS: '5000' })).toBe(5000)
    expect(gitTimeoutMs(['commit'], { DEVFLOW_GIT_TIMEOUT_MS: '5000' })).toBe(300_000)
    expect(gitTimeoutMs(['fetch'], { DEVFLOW_GIT_TIMEOUT_MS: 'nope' })).toBe(90_000)
  })

  it('disables interactive credential prompts without dropping the user environment', () => {
    const env = gitEnv({ PATH: '/x', SSH_AUTH_SOCK: '/sock', GIT_ASKPASS: '/my/askpass' })
    expect(env).toMatchObject({
      PATH: '/x',
      SSH_AUTH_SOCK: '/sock',
      GIT_TERMINAL_PROMPT: '0',
      GCM_INTERACTIVE: 'never',
      GIT_ASKPASS: '/my/askpass',
    })
  })

  it('a remote asking for credentials fails fast instead of prompting', async () => {
    dir = mkdtempSync(join(tmpdir(), 'df-cred-'))
    execFileSync('git', ['init', '-q', dir])
    server = createServer((_req, res) => {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="x"' })
      res.end()
    })
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r))
    const port = (server.address() as { port: number }).port
    const t = Date.now()
    const r = await gitExecRaw(['-c', 'credential.helper=', 'ls-remote', `http://127.0.0.1:${port}/repo.git`], dir)
    expect(r.code).not.toBe(0)
    expect(Date.now() - t).toBeLessThan(10_000)
  })

  it('an unreachable remote is cancelled at the timeout with a clear message', async () => {
    vi.stubEnv('DEVFLOW_GIT_TIMEOUT_MS', '1500')
    dir = mkdtempSync(join(tmpdir(), 'df-hang-'))
    execFileSync('git', ['init', '-q', dir])
    // A server that accepts the connection and never answers: deterministic hang, no external network needed.
    server = createServer(() => {})
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r))
    const port = (server.address() as { port: number }).port
    const t = Date.now()
    await expect(gitExec(['ls-remote', `http://127.0.0.1:${port}/repo.git`], dir)).rejects.toThrow(/no respondio en 2 s/)
    expect(Date.now() - t).toBeLessThan(8_000)
    const raw = await gitExecRaw(['fetch', `http://127.0.0.1:${port}/repo.git`], dir)
    expect(raw.code).toBe(124)
  }, 20_000)
})
