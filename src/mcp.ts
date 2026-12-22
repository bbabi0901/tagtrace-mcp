import { McpServer } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import * as z from 'zod'
import { Capture, type CaptureOptions, type CapturedEvent } from './capture.ts'
import { VENDORS } from './decode.ts'
import { inferSchema, PlanFile } from './plan.ts'

export const VERSION = '0.1.0'

export interface Options extends CaptureOptions {
  /** Tracking plan JSON file. */
  plan?: string
}

const NO_PLAN =
  'No tracking plan is configured. Start the server with `--plan tracking-plan.json` (or TAGTRACE_PLAN): {"events": {"<event name>": {"properties": <JSON Schema>}}}. plan_gaps can draft entries from the events you have captured.'

const vendor = z.enum(VENDORS).describe('Where the event came from: ga4, segment, amplitude, mixpanel, posthog (network calls) or dataLayer (window.dataLayer.push / gtag).')
const since = z
  .string()
  .optional()
  .describe('Name of a mark set with `mark`; only events captured after it are used. Omit to use everything captured since the server started (up to the last 5000 events).')

const eventOut = z.object({
  seq: z.number().describe('Capture order, increasing.'),
  time: z.string().describe('ISO time the call was seen.'),
  vendor,
  name: z.string().describe('Event name as sent (GA4 `en`, Segment `event`, Amplitude `event_type`, Mixpanel/PostHog `event`, dataLayer `event`).'),
  properties: z.record(z.string(), z.unknown()).describe('Decoded properties. GA4 ep./epn. params become strings/numbers and pr1… become `items`; dataLayer `ecommerce` is flattened; SDK bookkeeping ($-prefixed, token, distinct_id) is dropped.'),
  page: z.string().describe('URL of the page that sent it.'),
  request: z.string().nullable().describe('Request URL, or null for dataLayer pushes.'),
})

function ok<T extends Record<string, unknown>>(structuredContent: T, text: string) {
  return { content: [{ type: 'text' as const, text }], structuredContent }
}

function fail(e: unknown) {
  return { content: [{ type: 'text' as const, text: e instanceof Error ? e.message : String(e) }], isError: true }
}

const short = (p: Record<string, unknown>) => {
  const s = JSON.stringify(p)
  return s.length > 300 ? s.slice(0, 297) + '...' : s
}
const fmt = (e: CapturedEvent) => `#${e.seq} ${e.vendor} ${e.name} ${short(e.properties)}`

export function buildServer(opts: Options, capture = new Capture(opts)): McpServer {
  const plan = opts.plan ? new PlanFile(opts.plan) : undefined
  const needPlan = () => {
    if (!plan) throw new Error(NO_PLAN)
    return plan
  }
  // Events already captured stay readable after the browser goes away; only fail when there is nothing to show.
  const ready = () => capture.ensure().catch((e) => {
    if (!capture.since().length) throw e
  })
  // Start listening right away so events fired before the first tool call are kept.
  capture.ensure().catch(() => {})

  const server = new McpServer({ name: 'tagtrace-mcp', version: VERSION })
  const annotations = { readOnlyHint: true, openWorldHint: false }

  server.registerTool(
    'mark',
    {
      title: 'Set a mark',
      description:
        'Remember the current point in the event stream under a label, before you or the user does something in the app (click "Add to cart", submit a form, navigate). Then pass `since: <label>` to get_events, check_events or plan_gaps to look only at what fired afterwards. Reusing a label moves it. Also connects to the browser if it is not connected yet.',
      inputSchema: z.object({ label: z.string().min(1).describe('Name for this point, e.g. "before-add-to-cart".') }),
      outputSchema: z.object({ label: z.string().describe('The mark name.'), seq: z.number().describe('Last event seq at the time of the mark; events after it have a higher seq.') }),
      annotations: { ...annotations, idempotentHint: false },
    },
    async ({ label }) => {
      try {
        await capture.ensure()
        const m = capture.mark(label)
        return ok(m, `Mark "${m.label}" set after event #${m.seq}.`)
      } catch (e) {
        return fail(e)
      }
    },
  )

  server.registerTool(
    'get_events',
    {
      title: 'Get captured events',
      description:
        'List the analytics events the app sent, decoded: GA4 (gtag / Measurement Protocol, including batched hits and server-side tagging domains), Segment, Amplitude, Mixpanel, PostHog, and window.dataLayer pushes. Use it to see exactly what fired and with which properties after a UI action. To compare against the tracking plan use check_events instead.',
      inputSchema: z.object({
        since,
        vendor: vendor.optional().describe('Only events from this source.'),
        name: z.string().optional().describe('Only events with this exact name.'),
        limit: z.number().int().min(1).max(500).optional().describe('Return at most this many of the latest matching events. Default 100.'),
      }),
      outputSchema: z.object({ total: z.number().describe('Matching events before the limit.'), events: z.array(eventOut).describe('Oldest first.') }),
      annotations: { ...annotations, idempotentHint: true },
    },
    async (args) => {
      try {
        await ready()
        const all = capture.since(args.since).filter((e) => (!args.vendor || e.vendor === args.vendor) && (!args.name || e.name === args.name))
        const events = all.slice(-(args.limit ?? 100))
        const text = `${all.length} events${all.length > events.length ? ` (showing last ${events.length})` : ''}\n` + events.map(fmt).join('\n')
        return ok({ total: all.length, events }, text)
      } catch (e) {
        return fail(e)
      }
    },
  )

  server.registerTool(
    'check_events',
    {
      title: 'Check events against the tracking plan',
      description:
        'Validate captured events against the tracking plan (one JSON Schema per event name). Reports events whose properties break the schema (with the JSON path and reason), events the plan does not define, and, when `expect` is given, expected events that never fired or fired out of order. SDK auto events (page_view, session_start, $pageview …) are skipped unless the plan defines them. Typical use: mark, trigger the flow, then check_events with since and expect.',
      inputSchema: z.object({
        since,
        expect: z.array(z.string()).optional().describe('Event names that must appear (from a vendor the plan allows), e.g. ["view_item", "add_to_cart"].'),
        ordered: z.boolean().optional().describe('Also require `expect` to appear in that order. Default false.'),
      }),
      outputSchema: z.object({
        pass: z.boolean().describe('True when nothing is invalid, unknown, missing or out of order.'),
        summary: z.object({
          ok: z.number().describe('Events that match their schema.'),
          invalid: z.number().describe('Events that break their schema.'),
          unknown: z.number().describe('Events not in the plan.'),
          missing: z.number().describe('Expected events that did not fire.'),
          skipped: z.number().describe('SDK auto events, ignored names, or vendors the plan entry excludes.'),
        }),
        missing: z.array(z.string()).describe('Expected event names that did not fire.'),
        orderError: z.string().nullable().describe('Why the order check failed, or null.'),
        events: z
          .array(
            z.object({
              seq: z.number().describe('Event seq, as in get_events.'),
              vendor,
              name: z.string().describe('Event name.'),
              status: z.enum(['ok', 'invalid', 'unknown']).describe('Result for this event.'),
              errors: z.array(z.object({ path: z.string().describe('JSON pointer into the properties, e.g. "/items/0/price".'), message: z.string().describe('What is wrong.') })).describe('Schema errors; empty unless invalid.'),
            }),
          )
          .describe('Every checked event, oldest first.'),
      }),
      annotations: { ...annotations, idempotentHint: true },
    },
    async (args) => {
      try {
        const p = needPlan()
        await ready()
        const r = p.check(capture.since(args.since), args.expect, args.ordered)
        const pass = !r.summary.invalid && !r.summary.unknown && !r.missing.length && !r.orderError
        const lines = [
          `${pass ? 'PASS' : 'FAIL'}: ${r.summary.ok} ok, ${r.summary.invalid} invalid, ${r.summary.unknown} unknown, ${r.missing.length} missing, ${r.summary.skipped} skipped`,
          ...r.events.filter((e) => e.status !== 'ok').map((e) => `#${e.seq} ${e.vendor} ${e.name}: ${e.status === 'unknown' ? 'not in the plan' : e.errors.map((x) => `${x.path} ${x.message}`).join('; ')}`),
          ...r.missing.map((n) => `missing: ${n}`),
          ...(r.orderError ? [r.orderError] : []),
        ]
        return ok({ pass, ...r }, lines.join('\n'))
      } catch (e) {
        return fail(e)
      }
    },
  )

  server.registerTool(
    'plan_gaps',
    {
      title: 'Draft plan entries for unplanned events',
      description:
        'List captured events that the tracking plan does not define, with a JSON Schema inferred from every captured instance (types, and required = present in all of them). Paste the drafts into the plan after reviewing them; add enums or formats by hand. Works without a plan too: then every captured event is a gap.',
      inputSchema: z.object({ since }),
      outputSchema: z.object({
        gaps: z
          .array(
            z.object({
              name: z.string().describe('Event name.'),
              vendors: z.array(vendor).describe('Sources it came from.'),
              count: z.number().describe('Times it was captured.'),
              entry: z.record(z.string(), z.unknown()).describe('Draft plan entry: {"vendors": [...], "properties": <JSON Schema>}.'),
            }),
          )
          .describe('One entry per unplanned event name.'),
      }),
      annotations: { ...annotations, idempotentHint: true },
    },
    async (args) => {
      try {
        await ready()
        const defined = plan ? plan.get().events : {}
        const byName = new Map<string, CapturedEvent[]>()
        for (const e of capture.since(args.since)) if (!defined[e.name]) byName.set(e.name, [...(byName.get(e.name) ?? []), e])
        const gaps = [...byName].map(([name, list]) => {
          const vendors = [...new Set(list.map((e) => e.vendor))]
          return { name, vendors, count: list.length, entry: { vendors, properties: inferSchema(list.map((e) => e.properties)) } }
        })
        const text = gaps.length ? JSON.stringify(Object.fromEntries(gaps.map((g) => [g.name, g.entry])), null, 2) : 'Every captured event is in the plan.'
        return ok({ gaps }, text)
      } catch (e) {
        return fail(e)
      }
    },
  )

  server.registerTool(
    'status',
    {
      title: 'Capture status',
      description: 'Show whether the browser is connected (and the error and fix if not), which pages are being watched, the marks, the tracking plan in use, and how many events each source has sent. Call it first when get_events returns nothing.',
      inputSchema: z.object({}),
      outputSchema: z.object({
        connected: z.boolean().describe('Whether a Chrome is attached.'),
        error: z.string().nullable().describe('Last connection error with how to fix it, or null.'),
        pages: z.array(z.string()).describe('URLs of the watched tabs.'),
        marks: z.array(z.string()).describe('Mark names set so far.'),
        plan: z.string().nullable().describe('Tracking plan path, or null.'),
        planEvents: z.number().describe('Events the plan defines.'),
        total: z.number().describe('Events captured (kept up to 5000).'),
        counts: z.record(z.string(), z.number()).describe('Events per source.'),
      }),
      annotations: { ...annotations, idempotentHint: true },
    },
    async () => {
      try {
        await capture.ensure().catch(() => {})
        const s = await capture.status()
        const planEvents = plan ? Object.keys(plan.get().events).length : 0
        const text = [
          s.connected ? `Connected; watching ${s.pages.length} tab(s): ${s.pages.join(', ')}` : `Not connected. ${s.error ?? ''}`,
          `Plan: ${opts.plan ? `${opts.plan} (${planEvents} events)` : 'none'}`,
          `Captured: ${s.total} ${JSON.stringify(s.counts)}; marks: ${s.marks.join(', ') || 'none'}`,
        ].join('\n')
        return ok({ ...s, plan: opts.plan ?? null, planEvents }, text)
      } catch (e) {
        return fail(e)
      }
    },
  )

  return server
}

export function serve(opts: Options): void {
  const capture = new Capture(opts)
  serveStdio(() => buildServer(opts, capture))
  const stop = () => capture.close().finally(() => process.exit(0))
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}
