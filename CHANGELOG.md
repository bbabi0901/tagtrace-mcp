# Changelog

## 0.1.0 (unreleased)

First release.

- Attach to Chrome over the DevTools protocol (`--browser-url`) or start it (`--launch`); every tab is watched, including ones opened later by another MCP.
- Decode GA4 (including batched hits and server-side tagging domains), Segment, Amplitude, Mixpanel and PostHog requests, and `window.dataLayer` / `gtag` pushes.
- Tools: `mark`, `get_events`, `check_events` (JSON Schema tracking plan, expected and ordered events), `plan_gaps` (draft entries inferred from captured events), `status`.
