import { gunzipSync } from 'node:zlib'

export const VENDORS = ['ga4', 'segment', 'amplitude', 'mixpanel', 'posthog', 'dataLayer'] as const
export type Vendor = (typeof VENDORS)[number]

export type Props = Record<string, unknown>

/** One analytics call, normalised across vendors. */
export interface Decoded {
  vendor: Vendor
  name: string
  properties: Props
}

/** Custom URL prefixes (e.g. a first-party proxy) mapped to the vendor whose format they carry. */
export type Endpoints = { prefix: string; vendor: Vendor }[]

type Decoder = (url: URL, body: string) => Decoded[]

// Matched on the path so server-side tagging and first-party proxies work without config.
const PATHS: [RegExp, Vendor][] = [
  [/\/g\/collect$/, 'ga4'],
  [/\/v1\/(t|p|i|s|g|track|page|identify|screen|group|batch)$/, 'segment'],
  [/\/(2\/httpapi|batch)$/, 'amplitude'],
  [/\/(track|engage)\/?$/, 'mixpanel'],
  [/\/(e|i\/v0\/e|batch|capture)\/?$/, 'posthog'],
]

/** Which vendor format a request URL carries, or null when it is not an analytics call. */
export function matchVendor(url: string, endpoints: Endpoints = []): Vendor | null {
  const custom = endpoints.find((e) => url.startsWith(e.prefix))
  if (custom) return custom.vendor
  let path: string
  try {
    path = new URL(url).pathname
  } catch {
    return null
  }
  return PATHS.find(([re]) => re.test(path))?.[1] ?? null
}

/** Decode one request into zero or more events. Returns [] when the payload does not have the vendor's shape. */
export function decodeRequest(url: string, body: Uint8Array | string | undefined, endpoints: Endpoints = []): Decoded[] {
  const vendor = matchVendor(url, endpoints)
  if (!vendor || vendor === 'dataLayer') return []
  try {
    const u = new URL(url)
    const text = bodyText(body)
    // /batch is shared by Amplitude and PostHog: try both, keep whichever understands the payload.
    if (vendor === 'amplitude' && u.pathname.endsWith('/batch')) return amplitude(u, text).length ? amplitude(u, text) : posthog(u, text)
    return DECODERS[vendor](u, text)
  } catch {
    return []
  }
}

function bodyText(body: Uint8Array | string | undefined): string {
  if (body === undefined) return ''
  if (typeof body === 'string') return body
  const bytes = body[0] === 0x1f && body[1] === 0x8b ? gunzipSync(body) : body
  return Buffer.from(bytes).toString('utf8')
}

const json = (s: string): unknown => JSON.parse(s)
const obj = (v: unknown): Props => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Props) : {})

/** Drop the SDK's own bookkeeping ($os, $lib, token, distinct_id …) so properties show what the app sent. */
function appProps(p: unknown): Props {
  return Object.fromEntries(Object.entries(obj(p)).filter(([k]) => !k.startsWith('$') && !k.startsWith('mp_') && !['token', 'distinct_id', 'time'].includes(k)))
}

// ---------- GA4 ----------

const ITEM_KEYS: Record<string, string> = {
  id: 'item_id', nm: 'item_name', br: 'item_brand', ca: 'item_category', c2: 'item_category2', c3: 'item_category3', c4: 'item_category4', c5: 'item_category5',
  va: 'item_variant', pr: 'price', qt: 'quantity', cp: 'coupon', ds: 'discount', af: 'affiliation', lp: 'index', ln: 'item_list_name', li: 'item_list_id', lo: 'location_id',
}
const ITEM_NUMBERS = new Set(['price', 'quantity', 'discount', 'index'])

/** pr1=id~SKU1~nmShirt~pr10.5~qt2 → { item_id: 'SKU1', item_name: 'Shirt', price: 10.5, quantity: 2 } */
function ga4Item(s: string): Props {
  const item: Props = {}
  const custom: Record<string, string> = {}
  for (const part of s.split('~')) {
    const m = /^(k|v)(\d+)(.*)$/.exec(part)
    if (m) {
      custom[m[1] + m[2]] = m[3]
      continue
    }
    const key = ITEM_KEYS[part.slice(0, 2)]
    if (!key) continue
    const v = part.slice(2)
    item[key] = ITEM_NUMBERS.has(key) ? Number(v) : v
  }
  for (const [k, v] of Object.entries(custom)) if (k.startsWith('k') && custom['v' + k.slice(1)] !== undefined) item[v] = custom['v' + k.slice(1)]
  return item
}

function ga4Hit(p: URLSearchParams): Decoded | null {
  const name = p.get('en')
  if (!name) return null
  const properties: Props = {}
  const items: Props[] = []
  for (const [k, v] of p) {
    if (k.startsWith('ep.')) properties[k.slice(3)] = v
    else if (k.startsWith('epn.')) properties[k.slice(4)] = Number(v)
    else if (/^pr\d+$/.test(k)) items[Number(k.slice(2)) - 1] = ga4Item(v)
  }
  const currency = p.get('cu')
  if (currency) properties.currency = currency
  if (items.length) properties.items = items.filter(Boolean)
  return { vendor: 'ga4', name, properties }
}

const ga4: Decoder = (u, body) => {
  const lines = body.split(/\r?\n/).filter(Boolean)
  if (!lines.length) lines.push('')
  // A batched hit carries shared params in the URL and one event per body line.
  return lines.map((l) => ga4Hit(new URLSearchParams([...u.searchParams, ...new URLSearchParams(l)]))).filter((e) => e !== null)
}

// ---------- Segment ----------

const segment: Decoder = (_u, body) => {
  const data = obj(json(body))
  const msgs = Array.isArray(data.batch) ? data.batch.map(obj) : [data]
  return msgs.flatMap((m): Decoded[] => {
    const type = m.type as string | undefined
    if (type === 'track' && typeof m.event === 'string') return [{ vendor: 'segment', name: m.event, properties: obj(m.properties) }]
    if (type === 'page' || type === 'screen') return [{ vendor: 'segment', name: type, properties: { ...obj(m.properties), ...(m.name ? { name: m.name } : {}) } }]
    if (type === 'identify' || type === 'group') return [{ vendor: 'segment', name: type, properties: obj(m.traits) }]
    return []
  })
}

// ---------- Amplitude ----------

const amplitude: Decoder = (_u, body) => {
  const events = obj(json(body)).events
  if (!Array.isArray(events)) return []
  return events
    .map(obj)
    .filter((e) => typeof e.event_type === 'string')
    .map((e) => ({ vendor: 'amplitude', name: e.event_type as string, properties: obj(e.event_properties) }))
}

// ---------- Mixpanel ----------

const mixpanel: Decoder = (u, body) => {
  // data= is base64 JSON (classic) or plain JSON; it can be in the query (GET) or a form body. Newer SDKs may post JSON directly.
  const raw = new URLSearchParams(body).get('data') ?? u.searchParams.get('data')
  let parsed: unknown
  if (raw !== null) {
    try {
      parsed = json(raw)
    } catch {
      parsed = json(Buffer.from(raw, 'base64').toString('utf8'))
    }
  } else parsed = json(body)
  return (Array.isArray(parsed) ? parsed : [parsed])
    .map(obj)
    .filter((e) => typeof e.event === 'string')
    .map((e) => ({ vendor: 'mixpanel', name: e.event as string, properties: appProps(e.properties) }))
}

// ---------- PostHog ----------

const posthog: Decoder = (u, body) => {
  let text = body
  const form = new URLSearchParams(body)
  if (u.searchParams.get('compression') === 'base64' || (form.has('data') && !body.trimStart().startsWith('{') && !body.trimStart().startsWith('['))) {
    text = Buffer.from(form.get('data') ?? '', 'base64').toString('utf8')
  }
  const parsed = json(text)
  const list = Array.isArray(parsed) ? parsed : Array.isArray(obj(parsed).batch) ? (obj(parsed).batch as unknown[]) : [parsed]
  return list
    .map(obj)
    .filter((e) => typeof e.event === 'string')
    .map((e) => ({ vendor: 'posthog', name: e.event as string, properties: appProps(e.properties) }))
}

const DECODERS: Record<Exclude<Vendor, 'dataLayer'>, Decoder> = { ga4, segment, amplitude, mixpanel, posthog }

// ---------- dataLayer ----------

/**
 * One dataLayer.push argument, as reported by the page hook (gtag's `arguments` arrive as {__args: [...]}).
 * Returns null for pushes that are not events: variable sets, gtag config, GTM's own gtm.* lifecycle events.
 */
export function decodeDataLayer(item: unknown): Decoded | null {
  const o = obj(item)
  if (Array.isArray(o.__args)) {
    const [cmd, name, params] = o.__args as unknown[]
    return cmd === 'event' && typeof name === 'string' ? { vendor: 'dataLayer', name, properties: obj(params) } : null
  }
  if (typeof o.event !== 'string' || o.event.startsWith('gtm.')) return null
  const { event, ecommerce, ...rest } = o
  // GA4 ecommerce pushes nest the payload under `ecommerce`; flatten it so the plan schema matches the GA4 hit.
  return { vendor: 'dataLayer', name: event, properties: { ...rest, ...obj(ecommerce) } }
}
