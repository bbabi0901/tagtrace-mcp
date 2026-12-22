import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { describe, expect, it } from 'vitest'
import { Capture } from '../src/capture.ts'
import { buildServer, type Options } from '../src/mcp.ts'

async function connect(opts: Options) {
  const [a, b] = InMemoryTransport.createLinkedPair()
  await buildServer(opts, new Capture(opts)).connect(a)
  const client = new Client({ name: 'test', version: '0' })
  await client.connect(b)
  return client
}

// Nothing listens on port 9; connection fails fast.
const NO_BROWSER = { browserUrl: 'http://127.0.0.1:9' }

describe('MCP server', () => {
  it('declares five read-only tools with output schemas and described params', async () => {
    const client = await connect(NO_BROWSER)
    const { tools } = await client.listTools()
    expect(tools.map((t) => t.name)).toEqual(['mark', 'get_events', 'check_events', 'plan_gaps', 'status'])
    for (const t of tools) {
      expect(t.annotations?.readOnlyHint).toBe(true)
      expect(t.outputSchema).toBeTruthy()
      for (const p of Object.values((t.inputSchema.properties ?? {}) as Record<string, { description?: string }>)) expect(p.description).toBeTruthy()
    }
  })

  it('says how to fix a missing browser or plan', async () => {
    const client = await connect(NO_BROWSER)
    const mark = await client.callTool({ name: 'mark', arguments: { label: 'x' } })
    expect(mark.isError).toBe(true)
    expect(JSON.stringify(mark.content)).toMatch(/remote-debugging-port=9222.*--launch/)

    const status = await client.callTool({ name: 'status', arguments: {} })
    expect(status.structuredContent).toMatchObject({ connected: false, plan: null, total: 0 })

    const check = await client.callTool({ name: 'check_events', arguments: {} })
    expect(check.isError).toBe(true)
    expect(JSON.stringify(check.content)).toMatch(/--plan/)
  })
})
