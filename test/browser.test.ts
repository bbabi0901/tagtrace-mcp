// Runs the real vendor SDKs in headless Chrome against a local server and checks what tagtrace decodes.
// Skipped when no Chrome is installed.
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { computeSystemExecutablePath, Browser as B, ChromeReleaseChannel } from '@puppeteer/browsers'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Capture } from '../src/capture.ts'
import { buildServer } from '../src/mcp.ts'

const chrome = (() => {
  try {
    const p = process.env.CHROME_PATH ?? computeSystemExecutablePath({ browser: B.CHROME, channel: ChromeReleaseChannel.STABLE })
    return existsSync(p) ? p : null
  } catch {
    return null
  }
})()

const nm = (p: string) => join(import.meta.dirname, '..', 'node_modules', p)
const SDKS: Record<string, string> = {
  '/sdk/posthog.js': nm('posthog-js/dist/array.full.js'),
  '/sdk/mixpanel.js': nm('mixpanel-browser/dist/mixpanel.umd.js'),
  '/sdk/amplitude.js': nm('@amplitude/analytics-browser/lib/scripts/amplitude-min.umd.js'),
  '/sdk/segment.js': nm('@segment/analytics-next/dist/umd/index.js'),
}

const PAGE = `<!doctype html><html><head>
<script>window.dataLayer = window.dataLayer || []; function gtag(){dataLayer.push(arguments)} gtag('js', new Date()); gtag('config', 'G-TEST');</script>
<script src="/sdk/posthog.js"></script><script src="/sdk/mixpanel.js"></script><script src="/sdk/amplitude.js"></script><script src="/sdk/segment.js"></script>
</head><body><script>
  const o = location.origin
  posthog.init('phc_test', { api_host: o, autocapture: false, capture_pageview: false, disable_session_recording: true, advanced_disable_feature_flags: true, request_batching: false, opt_out_useragent_filter: true })
  mixpanel.init('mp_token', { api_host: o, track_pageview: false, batch_requests: false })
  amplitude.init('amp_key', { serverUrl: o + '/2/httpapi', autocapture: false, flushIntervalMillis: 50, flushQueueSize: 1 })
  const segment = AnalyticsNext.AnalyticsBrowser.load({ writeKey: 'seg_key', cdnSettings: { integrations: { 'Segment.io': { apiKey: 'seg_key', apiHost: location.host + '/v1', protocol: 'http' } } } })
  window.fire = () => {
    dataLayer.push({ event: 'add_to_cart', ecommerce: { currency: 'KRW', value: 12000, items: [{ item_id: 'SKU1', price: 12000, quantity: 1 }] } })
    gtag('event', 'add_to_cart', { currency: 'EUR', value: 'free', items: [] })
    // gtag.js itself is Google's script and not on npm; send the batched hit it would send.
    navigator.sendBeacon(o + '/g/collect?v=2&tid=G-TEST&cid=1.1&cu=KRW', 'en=view_item&epn.value=12000\\nen=add_to_cart&epn.value=12000&pr1=idSKU1~pr12000~qt1')
    posthog.capture('checkout_started', { cart_size: 1 })
    mixpanel.track('Signup', { plan: 'pro' })
    amplitude.track('Song Played', { genre: 'jazz' })
    segment.track('Order Completed', { total: 30 })
  }
</script></body></html>`

let http: Server
let origin = ''
const requests: string[] = []

beforeAll(async () => {
  http = createServer((req, res) => {
    requests.push(req.url ?? '')
    const sdk = SDKS[req.url ?? '']
    if (sdk) return res.writeHead(200, { 'content-type': 'text/javascript' }).end(readFileSync(sdk))
    if (req.url === '/') return res.writeHead(200, { 'content-type': 'text/html' }).end(PAGE)
    req.resume()
    res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' }).end('{"status":1,"code":200}')
  })
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r))
  origin = `http://127.0.0.1:${(http.address() as AddressInfo).port}`
})
afterAll(() => http?.close())

describe.skipIf(!chrome)('real SDKs in Chrome', () => {
  const capture = new Capture({ launch: 'headless', executablePath: chrome ?? undefined })
  afterAll(() => capture.close())

  it('captures and checks every vendor through the MCP tools', { timeout: 30000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tagtrace-'))
    const planPath = join(dir, 'plan.json')
    writeFileSync(
      planPath,
      JSON.stringify({
        events: {
          view_item: { properties: { type: 'object' } },
          add_to_cart: { properties: { type: 'object', required: ['currency', 'value', 'items'], properties: { currency: { enum: ['KRW', 'USD'] }, value: { type: 'number' } } } },
          checkout_started: { properties: { type: 'object', required: ['cart_size'] } },
        },
      }),
    )
    const [a, b] = InMemoryTransport.createLinkedPair()
    await buildServer({ plan: planPath }, capture).connect(a)
    const client = new Client({ name: 'test', version: '0' })
    await client.connect(b)

    const browser = await capture.ensure()
    const page = await browser.newPage()
    await capture.attach(page)
    await page.goto(origin + '/', { waitUntil: 'load' })
    await client.callTool({ name: 'mark', arguments: { label: 'before' } })
    await page.evaluate(() => (window as unknown as { fire: () => void }).fire())

    const want = ['dataLayer:add_to_cart', 'ga4:add_to_cart', 'ga4:view_item', 'posthog:checkout_started', 'mixpanel:Signup', 'amplitude:Song Played', 'segment:Order Completed']
    let got: { vendor: string; name: string; properties: Record<string, unknown> }[] = []
    for (let i = 0; i < 100; i++) {
      const r = await client.callTool({ name: 'get_events', arguments: { since: 'before' } })
      got = (r.structuredContent as { events: typeof got }).events
      if (want.every((w) => got.some((e) => `${e.vendor}:${e.name}` === w))) break
      await new Promise((r) => setTimeout(r, 100))
    }
    expect(got.map((e) => `${e.vendor}:${e.name}`).sort(), `requests seen: ${requests.join(' ')}`).toEqual(expect.arrayContaining(want))
    const find = (k: string) => got.find((e) => `${e.vendor}:${e.name}` === k)?.properties
    expect(find('dataLayer:add_to_cart')).toEqual({ currency: 'KRW', value: 12000, items: [{ item_id: 'SKU1', price: 12000, quantity: 1 }] })
    expect(find('ga4:add_to_cart')).toEqual({ value: 12000, currency: 'KRW', items: [{ item_id: 'SKU1', price: 12000, quantity: 1 }] })
    expect(find('posthog:checkout_started')).toEqual({ cart_size: 1 })
    expect(find('mixpanel:Signup')).toEqual({ plan: 'pro' })
    expect(find('amplitude:Song Played')).toEqual({ genre: 'jazz' })
    expect(find('segment:Order Completed')).toEqual({ total: 30 })

    const check = await client.callTool({ name: 'check_events', arguments: { since: 'before', expect: ['view_item', 'add_to_cart', 'checkout_started'] } })
    const sc = check.structuredContent as { pass: boolean; events: { vendor: string; name: string; status: string; errors: { path: string }[] }[] }
    expect(sc.pass).toBe(false)
    // The gtag call with currency EUR and value "free" is the one that breaks the plan.
    const bad = sc.events.filter((e) => e.status === 'invalid')
    expect(bad.map((e) => [e.vendor, e.name, e.errors.map((x) => x.path)])).toEqual([['dataLayer', 'add_to_cart', ['/currency', '/value']]])
    expect(sc.events.filter((e) => e.status === 'unknown').map((e) => e.name).sort()).toEqual(['Order Completed', 'Signup', 'Song Played'])

    const gaps = await client.callTool({ name: 'plan_gaps', arguments: { since: 'before' } })
    const g = (gaps.structuredContent as { gaps: { name: string; entry: { properties: unknown } }[] }).gaps
    expect(g.find((x) => x.name === 'Signup')?.entry.properties).toEqual({ type: 'object', properties: { plan: { type: 'string' } }, required: ['plan'] })
  })
})
