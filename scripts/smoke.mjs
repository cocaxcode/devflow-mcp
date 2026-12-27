// Starts the built server over stdio and checks it answers tools/list. Used by CI on every OS.
import { spawn } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const MIN_TOOLS = 50
const store = mkdtempSync(join(tmpdir(), 'df-smoke-'))
const server = spawn(process.execPath, ['dist/index.js'], {
  env: { ...process.env, DEVFLOW_MCP_DIR: store },
  stdio: ['pipe', 'pipe', 'inherit'],
})
const timer = setTimeout(() => fail('timeout waiting for tools/list'), 20_000)
let buffer = ''

function fail(msg) {
  console.error('smoke FAILED:', msg)
  server.kill()
  process.exit(1)
}

server.stdout.on('data', (chunk) => {
  buffer += chunk
  let nl
  while ((nl = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, nl)
    buffer = buffer.slice(nl + 1)
    let msg
    try {
      msg = JSON.parse(line)
    } catch {
      return fail(`non JSON output on stdout: ${line.slice(0, 200)}`)
    }
    if (msg.id === 2) {
      const names = (msg.result?.tools ?? []).map((t) => t.name)
      clearTimeout(timer)
      server.kill()
      if (names.length < MIN_TOOLS) return fail(`only ${names.length} tools`)
      console.log(`smoke OK: ${names.length} tools`)
      process.exit(0)
    }
  }
})

const send = (m) => server.stdin.write(JSON.stringify(m) + '\n')
send({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } },
})
send({ jsonrpc: '2.0', method: 'notifications/initialized' })
send({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
