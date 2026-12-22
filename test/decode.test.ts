import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { decodeDataLayer, decodeRequest, matchVendor } from '../src/decode.ts'
import { inferSchema, PlanFile } from '../src/plan.ts'

const enc = (s: string) => new TextEncoder().encode(s)

describe('matchVendor', () => {
  it('matches by path, so first-party and server-side tagging hosts work', () => {
    expect(matchVendor('https://region1.google-analytics.com/g/collect?v=2')).toBe('ga4')
    expect(matchVendor('https://sgtm.shop.example/g/collect?v=2')).toBe('ga4')
    expect(matchVendor('https://api.segment.io/v1/t')).toBe('segment')
    expect(matchVendor('https://api2.amplitude.com/2/httpapi')).toBe('amplitude')
    expect(matchVendor('https://api-js.mixpanel.com/track/?ip=1')).toBe('mixpanel')
    expect(matchVendor('https://us.i.posthog.com/i/v0/e/?compression=gzip-js')).toBe('posthog')
    expect(matchVendor('https://shop.example/api/products')).toBeNull()
    expect(matchVendor('https://shop.example/seg/x', [{ prefix: 'https://shop.example/seg/', vendor: 'segment' }])).toBe('segment')
  })
})

describe('decodeRequest', () => {
  it('GA4: a single hit in the URL, with params, currency and items', () => {
    const url = 'https://www.google-analytics.com/g/collect?v=2&tid=G-TEST&cid=1.2&en=add_to_cart&cu=KRW&epn.value=12000&ep.coupon=WINTER&pr1=idSKU1~nmShirt~pr12000~qt1~k0color~v0blue'
    expect(decodeRequest(url, undefined)).toEqual([
      { vendor: 'ga4', name: 'add_to_cart', properties: { value: 12000, coupon: 'WINTER', currency: 'KRW', items: [{ item_id: 'SKU1', item_name: 'Shirt', price: 12000, quantity: 1, color: 'blue' }] } },
    ])
  })

  it('GA4: a batched hit has shared params in the URL and one event per body line', () => {
    const url = 'https://www.google-analytics.com/g/collect?v=2&tid=G-TEST&cid=1.2&cu=USD'
    const body = 'en=view_item&epn.value=10\nen=add_to_cart&epn.value=10&ep.method=button'
    expect(decodeRequest(url, enc(body)).map((e) => [e.name, e.properties])).toEqual([
      ['view_item', { value: 10, currency: 'USD' }],
      ['add_to_cart', { value: 10, method: 'button', currency: 'USD' }],
    ])
  })

  it('Segment: track and batch', () => {
    const one = JSON.stringify({ type: 'track', event: 'Order Completed', properties: { total: 30 }, writeKey: 'x' })
    expect(decodeRequest('https://api.segment.io/v1/t', one)).toEqual([{ vendor: 'segment', name: 'Order Completed', properties: { total: 30 } }])
    const batch = JSON.stringify({ batch: [{ type: 'page', name: 'Home', properties: { path: '/' } }, { type: 'track', event: 'Signed Up', properties: {} }] })
    expect(decodeRequest('https://api.segment.io/v1/batch', batch).map((e) => e.name)).toEqual(['page', 'Signed Up'])
  })

  it('Amplitude: events[] of event_type', () => {
    const body = JSON.stringify({ api_key: 'k', events: [{ event_type: 'Song Played', event_properties: { genre: 'jazz' }, user_id: 'u' }] })
    expect(decodeRequest('https://api2.amplitude.com/2/httpapi', body)).toEqual([{ vendor: 'amplitude', name: 'Song Played', properties: { genre: 'jazz' } }])
  })

  it('Mixpanel: base64 data= in a form body, SDK properties dropped', () => {
    const data = Buffer.from(JSON.stringify([{ event: 'Signup', properties: { plan: 'pro', token: 't', distinct_id: 'd', $os: 'Mac', mp_lib: 'web' } }])).toString('base64')
    expect(decodeRequest('https://api-js.mixpanel.com/track/?ip=1', 'data=' + encodeURIComponent(data))).toEqual([{ vendor: 'mixpanel', name: 'Signup', properties: { plan: 'pro' } }])
  })

  it('PostHog: gzip-js body with a batch, and the base64 form', () => {
    const payload = JSON.stringify([{ event: 'checkout_started', properties: { cart_size: 2, $current_url: 'x', token: 'phc' } }])
    const gz = decodeRequest('https://us.i.posthog.com/e/?compression=gzip-js', gzipSync(payload))
    expect(gz).toEqual([{ vendor: 'posthog', name: 'checkout_started', properties: { cart_size: 2 } }])
    const b64 = 'data=' + encodeURIComponent(Buffer.from(payload).toString('base64'))
    expect(decodeRequest('https://us.i.posthog.com/e/?compression=base64', b64)).toEqual(gz)
  })

  it('returns [] for a matching path whose payload is not analytics', () => {
    expect(decodeRequest('https://shop.example/track', '{"ok":true}')).toEqual([])
    expect(decodeRequest('https://shop.example/batch', 'not json')).toEqual([])
  })
})

describe('decodeDataLayer', () => {
  it('reads event pushes, flattens ecommerce, handles gtag arguments, skips the rest', () => {
    expect(decodeDataLayer({ event: 'add_to_cart', ecommerce: { currency: 'KRW', value: 1, items: [] }, page_type: 'pdp' })).toEqual({
      vendor: 'dataLayer',
      name: 'add_to_cart',
      properties: { page_type: 'pdp', currency: 'KRW', value: 1, items: [] },
    })
    expect(decodeDataLayer({ __args: ['event', 'login', { method: 'google' }] })).toEqual({ vendor: 'dataLayer', name: 'login', properties: { method: 'google' } })
    expect(decodeDataLayer({ __args: ['config', 'G-TEST'] })).toBeNull()
    expect(decodeDataLayer({ event: 'gtm.js' })).toBeNull()
    expect(decodeDataLayer({ ecommerce: null })).toBeNull()
  })
})

const ev = (seq: number, name: string, properties: Record<string, unknown>, vendor: 'ga4' | 'dataLayer' = 'ga4') => ({ seq, vendor, name, properties })

describe('PlanFile', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tagtrace-'))
  const path = join(dir, 'plan.json')
  writeFileSync(
    path,
    JSON.stringify({
      ignore: ['debug_ping'],
      events: {
        view_item: { properties: { type: 'object', required: ['currency'] } },
        add_to_cart: {
          vendors: ['ga4'],
          properties: {
            type: 'object',
            required: ['currency', 'value', 'items'],
            properties: { currency: { enum: ['KRW', 'USD'] }, value: { type: 'number' }, items: { type: 'array', items: { type: 'object', required: ['item_id'] } } },
          },
        },
      },
    }),
  )
  const plan = new PlanFile(path)

  it('reports invalid, unknown, skipped and missing events', () => {
    const r = plan.check(
      [
        ev(1, 'page_view', {}),
        ev(2, 'add_to_cart', { currency: 'EUR', value: 1, items: [{}] }),
        ev(3, 'add_to_cart', { anything: true }, 'dataLayer'),
        ev(4, 'promo_clicked', {}),
        ev(5, 'debug_ping', {}),
      ],
      ['view_item', 'add_to_cart'],
    )
    expect(r.summary).toEqual({ ok: 0, invalid: 1, unknown: 1, missing: 1, skipped: 3 })
    expect(r.missing).toEqual(['view_item'])
    expect(r.events[0].errors).toEqual([
      { path: '/currency', message: 'must be equal to one of the allowed values: KRW, USD' },
      { path: '/items/0', message: "must have required property 'item_id'" },
    ])
  })

  it('checks order when asked', () => {
    const evs = [ev(1, 'add_to_cart', { currency: 'KRW', value: 1, items: [] }), ev(2, 'view_item', { currency: 'KRW' })]
    expect(plan.check(evs, ['view_item', 'add_to_cart']).orderError).toBeNull()
    expect(plan.check(evs, ['view_item', 'add_to_cart'], true).orderError).toMatch(/in that order/)
  })

  it('rejects a file without events', () => {
    const bad = join(dir, 'bad.json')
    writeFileSync(bad, '{"foo": 1}')
    expect(() => new PlanFile(bad).get()).toThrow(/"events" object/)
  })
})

describe('inferSchema', () => {
  it('unions samples; required only when always present; integer+number is number', () => {
    expect(inferSchema([{ value: 1, items: [{ id: 'a' }] }, { value: 1.5, coupon: 'X', items: [] }])).toEqual({
      type: 'object',
      properties: { value: { type: 'number' }, items: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } }, coupon: { type: 'string' } },
      required: ['value', 'items'],
    })
  })
})

describe('examples/tracking-plan.json', () => {
  it('loads and validates a correct add_to_cart', () => {
    const plan = new PlanFile(join(import.meta.dirname, '..', 'examples', 'tracking-plan.json'))
    const r = plan.check([ev(1, 'add_to_cart', { currency: 'KRW', value: 1000, items: [{ item_id: 'A', price: 1000, quantity: 1 }] }), ev(2, 'view_item', { currency: 'KRW', value: 1, items: [] })])
    expect(r.events.map((e) => [e.name, e.status, e.errors.map((x) => x.path)])).toEqual([
      ['add_to_cart', 'ok', []],
      ['view_item', 'invalid', ['/items']],
    ])
  })
})
