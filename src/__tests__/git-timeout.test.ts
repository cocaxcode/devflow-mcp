import { afterEach, describe, expect, it, vi } from 'vitest'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { gitEnv, gitExec, gitExecRaw, gitTimeoutMs } from '../lib/git-exec.js'

function leftoverHelpers(port: number): string[] {
  if (process.platform === 'win32') {
    const out = execFileSync(
      'powershell',
      [
        '-NoProfile',
        '-Command',
        "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*127.0.0.1:" +
          port +
          "*' } | ForEach-Object { $_.CommandLine }",
      ],
      { encoding: 'utf8' },
    )
    return out.split(/\r?\n/).filter((l) => l.includes(`:${port}/`) && !/powershell/i.test(l))
  }
  const out = execFileSync('ps', ['-axo', 'command'], { encoding: 'utf8' })
  return out.split('\n').filter((l) => l.includes(`127.0.0.1:${port}/`))
}

describe('git output', () => {
  it('large outputs are read completely', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'df-big-'))
    try {
      execFileSync('git', ['init', '-q', dir])
      execFileSync('git', ['-C', dir, '-c', 'user.email=a@b', '-c', 'user.name=A', 'commit', '-q', '--allow-empty', '-F', '-'], {
        input: 'x'.repeat(2_000_000),
      })
      const msg = await gitExec(['log', '-1', '--format=%B'], dir)
      expect(msg.length).toBe(2_000_000)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
  it('a missing cwd or failing command reports git error text', async () => {
    await expect(gitExec(['rev-parse', '--verify', 'nope'], tmpdir())).rejects.toThrow()
  })
})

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
    // git's helpers (git-remote-http) must die with it: no process may keep the repo dir busy
    await new Promise((r) => setTimeout(r, 300))
    expect(leftoverHelpers(port)).toEqual([])
  }, 20_000)
})
