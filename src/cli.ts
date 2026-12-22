#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { VENDORS, type Endpoints, type Vendor } from './decode.ts'
import { serve, VERSION } from './mcp.ts'

const HELP = `tagtrace-mcp ${VERSION}: capture the analytics events a web app sends and check them against a tracking plan.

Usage
  tagtrace-mcp [--browser-url <url> | --launch] [--plan <file>] [--endpoint vendor=url-prefix ...]

Options
  --browser-url      CDP endpoint of a Chrome started with --remote-debugging-port   (env TAGTRACE_BROWSER_URL, default http://127.0.0.1:9222)
  --launch           start Chrome (headed) instead of attaching
  --executable-path  Chrome binary for --launch; default: installed Google Chrome
  --plan             tracking plan JSON: {"events": {"<name>": {"properties": <JSON Schema>}}}   (env TAGTRACE_PLAN)
  --endpoint         treat requests starting with this URL as <vendor> calls, e.g. segment=https://example.com/seg/
                     vendors: ${VENDORS.filter((v) => v !== 'dataLayer').join(', ')}`

const { values } = parseArgs({
  options: {
    'browser-url': { type: 'string', default: process.env.TAGTRACE_BROWSER_URL },
    launch: { type: 'boolean' },
    'executable-path': { type: 'string' },
    plan: { type: 'string', default: process.env.TAGTRACE_PLAN },
    endpoint: { type: 'string', multiple: true },
    help: { type: 'boolean', short: 'h' },
    version: { type: 'boolean', short: 'v' },
  },
})

if (values.help) console.log(HELP)
else if (values.version) console.log(VERSION)
else {
  const endpoints: Endpoints = (values.endpoint ?? []).map((s) => {
    const i = s.indexOf('=')
    const vendor = s.slice(0, i) as Vendor
    if (i < 1 || !VENDORS.includes(vendor) || vendor === 'dataLayer') {
      console.error(`--endpoint ${s}: expected vendor=url-prefix with vendor one of ga4, segment, amplitude, mixpanel, posthog.`)
      process.exit(2)
    }
    return { vendor, prefix: s.slice(i + 1) }
  })
  serve({ browserUrl: values['browser-url'], launch: values.launch, executablePath: values['executable-path'], plan: values.plan, endpoints })
}
