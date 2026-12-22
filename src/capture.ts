import puppeteer, { type Browser, type Page } from 'puppeteer-core'
import { decodeDataLayer, decodeRequest, matchVendor, type Decoded, type Endpoints, type Vendor } from './decode.ts'

export interface CapturedEvent extends Decoded {
  seq: number
  /** ISO time the call was seen. */
  time: string
  /** URL of the page that sent it. */
  page: string
  /** Request URL; null for dataLayer pushes. */
  request: string | null
}

export interface CaptureOptions {
  /** CDP endpoint of a running Chrome, e.g. http://127.0.0.1:9222. */
  browserUrl?: string
  /** Start Chrome instead of attaching. 'headless' is for tests and CI. */
  launch?: boolean | 'headless'
  /** Chrome executable for --launch; default: the installed stable Chrome. */
  executablePath?: string
  endpoints?: Endpoints
}

const MAX_EVENTS = 5000 // ponytail: fixed ring buffer; make it a flag if long sessions need more.
const BINDING = '__tagtrace'

// Runs in every page before its own scripts. Wraps dataLayer.push and keeps wrapping it when GTM
// replaces push or the page reassigns window.dataLayer, so every push is reported once.
const HOOK = `(() => {
  if (window.${BINDING}Hooked) return; window.${BINDING}Hooked = true;
  const report = (x) => { try {
    const v = Object.prototype.toString.call(x) === '[object Arguments]' ? { __args: Array.from(x) } : x;
    window.${BINDING}(JSON.stringify(v));
  } catch {} };
  const hook = (arr) => {
    if (!Array.isArray(arr) || arr.${BINDING}) return arr;
    Object.defineProperty(arr, '${BINDING}', { value: true });
    arr.forEach(report);
    let push = arr.push;
    Object.defineProperty(arr, 'push', { configurable: true,
      get() { return function (...a) { a.forEach(report); return push.apply(this, a); }; },
      set(f) { push = f; } });
    return arr;
  };
  let dl = hook(window.dataLayer);
  Object.defineProperty(window, 'dataLayer', { configurable: true, get() { return dl; }, set(v) { dl = hook(v); } });
})()`

export class Capture {
  private events: CapturedEvent[] = []
  private seq = 0
  private marks = new Map<string, number>()
  private browser?: Browser
  private connecting?: Promise<Browser>
  private attached = new WeakMap<Page, Promise<void>>()
  lastError: string | null = null

  private opts: CaptureOptions

  constructor(opts: CaptureOptions) {
    this.opts = opts
  }

  /** Connects (or launches) once; later calls reuse the browser and retry after a failure. */
  async ensure(): Promise<Browser> {
    if (this.browser?.connected) return this.browser
    this.connecting ??= this.connect().finally(() => (this.connecting = undefined))
    return this.connecting
  }

  private async connect(): Promise<Browser> {
    const { launch, browserUrl = 'http://127.0.0.1:9222', executablePath } = this.opts
    try {
      const browser = launch
        ? await puppeteer.launch({
            ...(executablePath ? { executablePath } : { channel: 'chrome' }),
            headless: launch === 'headless',
            defaultViewport: null,
          })
        : await puppeteer.connect({ browserURL: browserUrl, defaultViewport: null })
      this.browser = browser
      this.lastError = null
      browser.on('targetcreated', async (t) => {
        if (t.type() !== 'page') return
        const p = await t.page().catch(() => null)
        if (p) await this.attach(p).catch(() => {})
      })
      for (const p of await browser.pages()) await this.attach(p).catch(() => {})
      return browser
    } catch (e) {
      this.lastError = launch
        ? `Could not start Chrome: ${(e as Error).message}. Install Google Chrome, or pass --executable-path.`
        : `No Chrome is listening at ${browserUrl} (${(e as Error).message}). Start Chrome with --remote-debugging-port=9222 (the same browser Chrome DevTools MCP or Playwright MCP can drive), or run tagtrace-mcp with --launch.`
      throw new Error(this.lastError)
    }
  }

  /** Start watching a tab. New tabs are attached automatically; awaiting this guarantees the hooks are in place. */
  attach(page: Page): Promise<void> {
    let p = this.attached.get(page)
    if (!p) this.attached.set(page, (p = this.setup(page)))
    return p
  }

  private async setup(page: Page): Promise<void> {
    page.on('request', async (req) => {
      const url = req.url()
      if (!matchVendor(url, this.opts.endpoints)) return
      const body = req.hasPostData() ? ((await req.content().catch(() => undefined)) ?? req.postData()) : undefined
      for (const d of decodeRequest(url, body, this.opts.endpoints)) this.add(d, page.url(), url)
    })
    await page.exposeFunction(BINDING, (s: string) => {
      const d = decodeDataLayer(JSON.parse(s))
      if (d) this.add(d, page.url(), null)
    })
    await page.evaluateOnNewDocument(HOOK)
    // Pages already open: hook their current dataLayer too.
    await page.evaluate(HOOK).catch(() => {})
  }

  add(d: Decoded, page: string, request: string | null): void {
    this.events.push({ seq: ++this.seq, time: new Date().toISOString(), page, request, ...d })
    if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS)
  }

  mark(label: string): { label: string; seq: number } {
    this.marks.set(label, this.seq)
    return { label, seq: this.seq }
  }

  /** Events after the mark (all when no mark is given), oldest first. */
  since(mark?: string): CapturedEvent[] {
    if (mark === undefined) return [...this.events]
    const seq = this.marks.get(mark)
    if (seq === undefined) throw new Error(`No mark named "${mark}". Marks: ${[...this.marks.keys()].join(', ') || 'none yet; call mark first'}.`)
    return this.events.filter((e) => e.seq > seq)
  }

  async status() {
    const pages = this.browser?.connected ? (await this.browser.pages()).map((p) => p.url()) : []
    const counts: Partial<Record<Vendor, number>> = {}
    for (const e of this.events) counts[e.vendor] = (counts[e.vendor] ?? 0) + 1
    return { connected: !!this.browser?.connected, error: this.lastError, pages, marks: [...this.marks.keys()], total: this.events.length, counts }
  }

  async close(): Promise<void> {
    if (!this.browser) return
    if (this.opts.launch) await this.browser.close()
    else await this.browser.disconnect()
  }
}

