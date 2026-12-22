import { readFileSync, statSync } from 'node:fs'
import { Ajv, type ValidateFunction } from 'ajv'
import type { Props, Vendor } from './decode.ts'

export interface PlanEvent {
  description?: string
  /** Only check events from these vendors. Default: all. */
  vendors?: Vendor[]
  /** JSON Schema for the event properties. */
  properties?: object
}

export interface Plan {
  events: Record<string, PlanEvent>
  /** Event names never reported as unknown, on top of the SDK auto events. */
  ignore?: string[]
}

/** Events SDKs send on their own. Not reported as unknown unless the plan defines them. */
const AUTO = new Set(['page_view', 'session_start', 'first_visit', 'user_engagement', 'scroll', 'page', 'screen', 'identify', 'group'])
const isAuto = (name: string) => AUTO.has(name) || name.startsWith('$') || name.startsWith('[Amplitude]')

export interface CheckedEvent {
  seq: number
  vendor: Vendor
  name: string
  status: 'ok' | 'invalid' | 'unknown'
  errors: { path: string; message: string }[]
}

export interface Seen {
  seq: number
  vendor: Vendor
  name: string
  properties: Props
}

/** Loads the plan from disk, re-reading it when the file changes. */
export class PlanFile {
  private mtime = 0
  private plan?: Plan
  private validators = new Map<string, ValidateFunction>()

  readonly path: string

  constructor(path: string) {
    this.path = path
  }

  get(): Plan {
    const m = statSync(this.path).mtimeMs
    if (!this.plan || m !== this.mtime) {
      const plan = JSON.parse(readFileSync(this.path, 'utf8')) as Plan
      if (!plan || typeof plan.events !== 'object') throw new Error(`${this.path}: a tracking plan needs an "events" object, e.g. {"events": {"add_to_cart": {"properties": {...JSON Schema}}}}.`)
      const ajv = new Ajv({ allErrors: true, strict: false })
      const validators = new Map<string, ValidateFunction>()
      for (const [name, e] of Object.entries(plan.events)) {
        try {
          validators.set(name, ajv.compile(e.properties ?? {}))
        } catch (err) {
          throw new Error(`${this.path}: the schema for "${name}" is not valid JSON Schema: ${(err as Error).message}`)
        }
      }
      this.plan = plan
      this.validators = validators
      this.mtime = m
    }
    return this.plan
  }

  check(events: Seen[], expect?: string[], ordered = false) {
    const plan = this.get()
    const ignore = new Set(plan.ignore ?? [])
    const checked: CheckedEvent[] = []
    let skipped = 0
    for (const e of events) {
      const def = plan.events[e.name]
      if (!def) {
        if (isAuto(e.name) || ignore.has(e.name)) skipped++
        else checked.push({ seq: e.seq, vendor: e.vendor, name: e.name, status: 'unknown', errors: [] })
        continue
      }
      if (def.vendors && !def.vendors.includes(e.vendor)) {
        skipped++
        continue
      }
      const validate = this.validators.get(e.name)!
      const valid = validate(e.properties)
      const errors = valid ? [] : (validate.errors ?? []).map((x) => ({ path: x.instancePath || '/', message: (x.message ?? 'invalid') + (Array.isArray(x.params?.allowedValues) ? `: ${x.params.allowedValues.join(', ')}` : '') }))
      checked.push({ seq: e.seq, vendor: e.vendor, name: e.name, status: valid ? 'ok' : 'invalid', errors })
    }

    const names = checked.filter((c) => c.status !== 'unknown').map((c) => c.name)
    const missing = (expect ?? []).filter((n) => !names.includes(n))
    let orderError: string | null = null
    if (ordered && expect && !missing.length) {
      let i = 0
      for (const n of names) if (n === expect[i]) i++
      if (i < expect.length) orderError = `Expected ${expect.join(' → ')} in that order; seen ${names.join(' → ')}.`
    }
    return {
      events: checked,
      missing,
      orderError,
      summary: {
        ok: checked.filter((c) => c.status === 'ok').length,
        invalid: checked.filter((c) => c.status === 'invalid').length,
        unknown: checked.filter((c) => c.status === 'unknown').length,
        missing: missing.length,
        skipped,
      },
    }
  }
}

// ---------- schema inference for plan_gaps ----------

type Schema = { type?: string | string[]; properties?: Record<string, Schema>; required?: string[]; items?: Schema }

function typeOf(v: unknown): string {
  if (v === null) return 'null'
  if (Array.isArray(v)) return 'array'
  if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number'
  return typeof v
}

function infer(v: unknown): Schema {
  const t = typeOf(v)
  if (t === 'object') {
    const o = v as Props
    return { type: 'object', properties: Object.fromEntries(Object.entries(o).map(([k, x]) => [k, infer(x)])), required: Object.keys(o) }
  }
  if (t === 'array') {
    const a = v as unknown[]
    return a.length ? { type: 'array', items: a.map(infer).reduce(merge) } : { type: 'array' }
  }
  return { type: t }
}

function merge(a: Schema, b: Schema): Schema {
  const types = [...new Set([a.type, b.type].flat().filter((t): t is string => !!t))]
  // integer and number seen together is just number.
  const t = types.includes('number') ? types.filter((x) => x !== 'integer') : types
  const out: Schema = { type: t.length === 1 ? t[0] : t }
  if (a.properties || b.properties) {
    const keys = new Set([...Object.keys(a.properties ?? {}), ...Object.keys(b.properties ?? {})])
    out.properties = Object.fromEntries([...keys].map((k) => [k, a.properties?.[k] && b.properties?.[k] ? merge(a.properties[k], b.properties[k]) : (a.properties?.[k] ?? b.properties![k])]))
    // Required only when every sample had it.
    out.required = (a.required ?? []).filter((k) => (b.required ?? []).includes(k))
  }
  if (a.items || b.items) out.items = a.items && b.items ? merge(a.items, b.items) : (a.items ?? b.items)
  return out
}

/** JSON Schema covering every sample's properties. */
export function inferSchema(samples: Props[]): Schema {
  return samples.map(infer).reduce(merge)
}
