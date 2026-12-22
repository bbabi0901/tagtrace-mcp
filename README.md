# tagtrace-mcp

An MCP server that watches the analytics calls a running web app sends and checks them against your tracking plan, so a coding agent can prove the event it just added fires with the right properties.

It attaches to Chrome over the DevTools protocol, decodes GA4, Segment, Amplitude, Mixpanel and PostHog requests and `window.dataLayer` pushes, and keeps them in a buffer while you or the agent click through the app. It can share the browser that Chrome DevTools MCP or Playwright MCP is driving: one MCP clicks, tagtrace reports what fired.

```
> mark {"label": "before-add"}
Mark "before-add" set after event #12.

  (agent clicks "Add to cart" through Chrome DevTools MCP)

> check_events {"since": "before-add", "expect": ["add_to_cart"]}
FAIL: 1 ok, 1 invalid, 0 unknown, 0 missing, 1 skipped
#14 ga4 add_to_cart: /currency must be equal to one of the allowed values: KRW, USD; /items/0 must have required property 'quantity'
```

Requests are only observed, never blocked or changed. Nothing is sent anywhere.

## Why an MCP server

Events fire one at a time as the UI is used. Answering "what fired since my last click, and does it match the plan?" in the middle of a task needs a listener that stays attached to the browser between agent turns. A CLI would have to script the whole flow up front and replay it for every check.

## Install

Requires Node 22.12+ and Google Chrome.

**1. Start Chrome with remote debugging** (a separate profile is required since Chrome 136):

```bash
# macOS
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --remote-debugging-port=9222 --user-data-dir=/tmp/chrome-tagtrace
# Linux
google-chrome --remote-debugging-port=9222 --user-data-dir=/tmp/chrome-tagtrace
```

Point your browser-driving MCP at the same Chrome so both see the same tabs: Chrome DevTools MCP `--browser-url http://127.0.0.1:9222`, Playwright MCP `--cdp-endpoint http://127.0.0.1:9222`. Or skip this step and pass `--launch` to let tagtrace start Chrome itself.

**2. Add the server.**

Claude Code:

```bash
claude mcp add tagtrace -- npx -y tagtrace-mcp --plan ./tracking-plan.json
```

Cursor, VS Code, Claude Desktop and other clients:

```json
{
  "mcpServers": {
    "tagtrace": {
      "command": "npx",
      "args": ["-y", "tagtrace-mcp", "--plan", "/abs/path/to/tracking-plan.json"]
    }
  }
}
```

### Options

| Flag | Env | Meaning |
|---|---|---|
| `--browser-url <url>` | `TAGTRACE_BROWSER_URL` | Chrome DevTools endpoint to attach to. Default `http://127.0.0.1:9222`. |
| `--launch` | | Start Chrome (headed) instead of attaching. |
| `--executable-path <path>` | | Chrome binary for `--launch`. Default: installed Google Chrome. |
| `--plan <file>` | `TAGTRACE_PLAN` | Tracking plan JSON (below). Re-read when it changes. |
| `--endpoint <vendor>=<url-prefix>` | | Treat requests that start with this URL as that vendor's calls, for proxies on unusual paths. Repeatable. |

## Tools

All tools are read-only and return structured content with an output schema.

| Tool | Use it to | Returns |
|---|---|---|
| `mark` | Remember the current point before an action. | Mark name and the last event number. |
| `get_events` | See what fired (after a mark, by vendor or name). | Decoded events: vendor, name, properties, page, request URL. |
| `check_events` | Validate against the plan; optionally require events, in order. | Pass/fail, schema errors with JSON paths, unknown events, missing events. |
| `plan_gaps` | Draft plan entries for events the plan does not have. | A JSON Schema per event, inferred from every captured instance. |
| `status` | Find out why nothing shows up. | Connection state and fix, watched tabs, marks, counts per vendor. |

## What is decoded

| Source | Recognised by | Notes |
|---|---|---|
| GA4 | path `/g/collect` | Batched hits (one event per body line), `ep.*`/`epn.*` params, `cu` as `currency`, `pr1…` as `items`. Server-side tagging domains work because matching is by path. |
| Segment | `/v1/t`, `/v1/p`, `/v1/batch` … | `track` by event name; `page`, `identify`, `group` too. |
| Amplitude | `/2/httpapi`, `/batch` | `event_type` and `event_properties`. |
| Mixpanel | `/track` | base64 or JSON `data=`. |
| PostHog | `/e/`, `/i/v0/e/`, `/batch/` | gzip and base64 bodies. |
| dataLayer | `window.dataLayer.push` | `{event: …}` pushes and `gtag('event', …)`. GA4 `ecommerce` objects are flattened so the same schema fits the dataLayer push and the GA4 hit. GTM's own `gtm.*` events are skipped. |

SDK bookkeeping (`$`-prefixed properties, `token`, `distinct_id`) is dropped so properties show what the app sent. The Amplitude, Mixpanel, PostHog and Segment decoders are tested against the real SDKs running in Chrome; GA4 against the request format gtag.js sends.

## Tracking plan

One JSON Schema per event name, for the event's properties. Segment Protocols and most plan tools can export this shape. See [`examples/tracking-plan.json`](examples/tracking-plan.json).

```json
{
  "ignore": ["debug_ping"],
  "events": {
    "add_to_cart": {
      "vendors": ["ga4", "dataLayer"],
      "properties": {
        "type": "object",
        "required": ["currency", "value", "items"],
        "properties": { "currency": { "enum": ["KRW", "USD"] }, "value": { "type": "number" } }
      }
    }
  }
}
```

- `vendors` limits which sources an entry checks; events from other sources with the same name are skipped.
- SDK auto events (`page_view`, `session_start`, `first_visit`, `user_engagement`, `scroll`, Segment `page`/`identify`, `$`-prefixed PostHog and Mixpanel events) are not reported as unknown unless the plan defines them. `ignore` adds more names.
- No plan yet? Click through the app and call `plan_gaps`: it returns entries ready to paste.

## Limits

- Chrome only (any Chromium with a DevTools endpoint should work).
- A tab that opens and loads before tagtrace attaches to it can miss network calls from that first load. Its `dataLayer` is replayed on attach, and everything after a `mark` is captured.
- PostHog drops events from headless Chrome as bot traffic. Use a headed browser or set `opt_out_useragent_filter: true` in tests.
- Not covered yet: Meta and TikTok pixels, consent checks, server-side events.
- The buffer keeps the last 5000 events.

## Development

```bash
npm install
npm test          # decoders, plan checks, MCP tools, and the real SDKs in headless Chrome (skipped without Chrome)
npm run build
node dist/cli.js --launch --plan examples/tracking-plan.json
```

## License

MIT
