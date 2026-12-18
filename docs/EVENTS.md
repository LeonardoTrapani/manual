# MCP Events

Manual supports three ways for an MCP client to learn that a handwritten note arrived or a workspace
changed:

1. **[Official MCP Events](#official-mcp-events-manual-cloud)** (webhook push), when the deployment is
   configured with an explicit allowlist of trusted callback origins.
2. **[Asking for the inbox](#asking-for-the-inbox-universal)** (`manual_list` and
   `manual_annotations`), which works with every MCP client without extra setup.
3. **[Opt-in inbox SSE stream](#opt-in-inbox-stream-manual-events-inbox)** (`Manual-Events: inbox`),
   for clients that keep an HTTP stream open to `/mcp`.

## Official MCP Events (Manual Cloud)

Manual Cloud implements the webhook-delivery subset of the
[OpenAI MCP Events protocol](https://developers.openai.com/plugins/build/mcp-events.md) on the same
authenticated `/mcp` endpoint as its tools. Without `MANUAL_EVENT_ORIGINS` it does not advertise it and
answers `-32601` to `events/*`.

### Enable it: `MANUAL_EVENT_ORIGINS`

Set `MANUAL_EVENT_ORIGINS` before deploying Manual Cloud to a comma-separated list of exact HTTPS
origins that may receive callbacks (no paths, queries, fragments, userinfo, non-443 ports, IP
literals or local hostnames):

```sh
export MANUAL_EVENT_ORIGINS=https://callbacks.example.com
```

- When `MANUAL_EVENT_ORIGINS` is unset or empty, MCP Events is **off**: `initialize` omits
  `capabilities.events` and `events/list`, `events/subscribe` and `events/unsubscribe` return
  `-32601`.
- An invalid entry in `MANUAL_EVENT_ORIGINS` stops startup rather than being ignored silently.
- **Finding the client's callback origin is the operator's responsibility.** Manual does not ship a
  built-in ChatGPT or third-party callback origin. Check your MCP client's documentation or inspect
  its subscription request to determine the exact HTTPS origin to allowlist before enabling events.

### Capabilities and methods

When `MANUAL_EVENT_ORIGINS` is non-empty, `initialize` (over MCP Streamable HTTP `2025-03-26`,
`2025-06-18`, or `2025-11-25`) advertises:

```json
{
  "capabilities": {
    "tools": { "listChanged": false },
    "events": {}
  }
}
```

| Method               | Behavior                                                                                                                    |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `events/list`        | Returns the three event definitions with JSON Schemas (`additionalProperties: false`).                                      |
| `events/subscribe`   | Validates arguments/secret/origin, verifies the callback with a signed challenge, and stores or refreshes the subscription. |
| `events/unsubscribe` | Idempotently removes the caller's matching subscription and deletes its signing secrets.                                    |

**Payload changes.** A payload only ever gains optional fields, each added at the same time to the
`payloadSchema` that `events/list` returns; no field is removed, renamed or made required. A consumer
that validates payloads strictly (`additionalProperties: false`) should validate against the schema
`events/list` returns now, not a copy saved earlier. `annotation.created` gained `reviewId`,
`changedPages` and `changedPageCount` this way: a consumer holding the older schema rejects a review's
event until it lists the events again.

Events are for clients that `initialize` (MCP Streamable HTTP `2025-03-26`/`2025-06-18`/`2025-11-25`).
A client speaking protocol `2026-07-28` gets the tools and the `manual` skill statelessly
([OVERVIEW.md](OVERVIEW.md#mcp-tools-agent-side)), with no `events` capability, no `events/*` methods
and no inbox. Polling, streaming event modes, and the draft specification's `gap`/`terminated`
control notifications are also omitted.

### Event catalog

Every event row is written inside the **same SQLite transaction** as the change it reports, so an
event exists only after durable storage and never after a rolled-back write or conflict. Payloads
carry IDs and counts only — never note text, handwriting ink, images, document titles or document
body text.

| Event                | Filters (`inputSchema`)     | Payload (`payloadSchema`)                                                                                                                                                                             |
| -------------------- | --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `device.paired`      | `{}` (none)                 | `deviceId`, `pairedDeviceCount`                                                                                                                                                                       |
| `annotation.created` | `sessionId?`, `documentId?` | `annotationId`, `sessionId`, `deviceId`, `kind` (`page` \| `lasso`), `documentId`, `revision`, `sectionId`, `pendingAnnotations`; for a review also `reviewId?`, `changedPages?`, `changedPageCount?` |
| `document.updated`   | `sessionId?`, `documentId?` | `documentId`, `sessionId`, `revision`, `sectionCount`, `resolvedCount`, `merged`, `updatedByCredentialId`                                                                                             |

- `annotation.created` comes once per review the tablet submits, naming its first page's
  annotation. A review that only says which pages the user erased has no annotation: its
  `annotationId` is the review's id (`rvw_…`). Either way, `manual_annotations` reads it, and
  `pendingAnnotations` counts it until then.
- A review's `annotation.created` also carries `reviewId` (`rvw_…`), `changedPages` and
  `changedPageCount`, next to its `documentId` and `revision`. `changedPages` lists the pages the
  review changed, 1-based and ascending: those marked, those left out as unreadable, and those
  erased. It lists at most 64; `changedPageCount` counts them all. They are numbers only. The event
  is written in the transaction that accepts the review, so a submit the tablet repeats writes
  none. These fields are optional in `payloadSchema`: an event for a single note, and events
  written before them, have none, and subscribers that do not know them can ignore them.
- `document.updated`'s `sectionCount` is `0` for a PDF document, which has pages, not sections.
  A PDF sent through an upload link is delivered as soon as the upload commits.

#### Loop risk on `document.updated`

If an automated agent subscribes to `document.updated` and responds by calling `manual_update` or
`manual_publish`, each write emits another `document.updated` event and can create an infinite
feedback loop. Every `document.updated` payload includes `updatedByCredentialId` (the agent
credential ID that performed the write, or `null` for non-credential writes). Agents subscribing to
`document.updated` should ignore events whose `updatedByCredentialId` matches their own credential
(or only react to `annotation.created` from the tablet).

### Subscription lifecycle, signing and delivery

- **Ownership and deterministic IDs:** Subscriptions are owned by the authenticated credential
  (`agentId`). The subscription ID (`sub_…`) is derived deterministically from the principal,
  callback URL, event name and canonical JSON arguments, so refreshing with reordered filter keys
  updates the existing subscription instead of duplicating it.
- **Secrets:** `delivery.secret` must start with `whsec_` and decode as canonical standard base64
  to 24–64 bytes. Secrets are stored only in the workspace's private Durable Object SQLite (needed
  to compute HMAC signatures), never logged or returned, and deleted on unsubscribe, expiry,
  credential revocation or `410 Gone`.
- **Callback verification:** Before activating a new `(principal, callbackUrl)` pair, Manual sends a
  signed `POST` with `{"type":"verification","challenge":"…"}` (`webhook-id`, `webhook-timestamp`,
  `webhook-signature`, `X-MCP-Subscription-Id`) and compares the echoed `challenge` in constant time.
  Successful verifications are cached for 1 hour per `(principal, callbackUrl)`. Verification
  failures return JSON-RPC error `-32015` with `data.reason` (such as `challenge_failed`, `timeout`,
  `redirect_not_allowed`, `origin_not_allowed`).
- **Signing and rotation:** Deliveries are signed per Standard Webhooks (`v1,<base64 HMAC-SHA256>`
  over `${eventId}.${timestamp}.${body}`). Refreshing a subscription with a replacement secret keeps
  the previous secret for a 5-minute rotation window and signs with both keys
  (`v1,<new> v1,<old>`), then clears the previous secret from SQLite.
- **Delivery from the workspace alarm:** Deliveries run asynchronously from the workspace's Durable
  Object `alarm()`, shared safely with R2 orphan cleanup. A slow or dead receiver never blocks note
  uploads, other subscribers, or R2 sweeps. Each workspace is capped at 32 subscriptions, 100
  pending deliveries per subscription, and 500 pending deliveries total (hitting a queue cap never
  fails a note upload).
- **Retries, 410 and 413:** Transient failures retry with bounded exponential backoff (up to 7
  attempts, 1 s to 120 s) preserving the exact `eventId` / `webhook-id` while generating a fresh
  `webhook-timestamp` and `webhook-signature` on every attempt. Deliveries returning `413` are not
  retried (the subscription stays active). Deliveries returning `410` are not retried and deactivate
  the subscription (deleting its secrets and queued deliveries). Interrupted in-flight deliveries
  are reclaimed on restart and retried with the same `eventId`.
- **TTL, refresh, replay and truncation:** Default subscription lifetime is 24 hours, bounded
  between 1 second and 7 days (`ttlMs: null` receives the 7-day finite cap, never an unbounded
  subscription). Refreshing with the last saved `cursor` updates `refreshBefore` without duplicating
  queued deliveries, and returned cursors never skip events still awaiting delivery, nor events
  whose retries ran out or that a queue cap refused. Re-subscribing with a cursor replays missed
  matching events within retention (up to 250 events or 7 days): failed deliveries are sent again,
  delivered ones never. `truncated: true` means the replay is incomplete: older events were pruned,
  or a queue cap refused some, which stay behind the returned cursor for the next replay.
- **Revocation:** Revoking an agent credential immediately removes its subscriptions, queued
  deliveries and cached verifications, and delivery also rechecks credential liveness before every
  attempt.

### Egress security model

Outbound verification and delivery requests enforce:

- Exact origin match against `MANUAL_EVENT_ORIGINS` (checked at subscribe and again on every send).
- `https:` on default port 443 only; no userinfo, no fragments, no IP literals (IPv4, IPv6,
  integer/hex/octal encodings), no single-label or local hostnames (`localhost`, `*.local`,
  `*.internal`, `*.localdomain`, `*.home.arpa`, trailing dots).
- `redirect: "manual"` (every `3xx` response is rejected, never followed), short timeouts and small
  response body caps.
- Cloudflare's `global_fetch_strictly_public` compatibility flag on the deployed Worker.
- No environment flag disables these checks in a deployed Worker.

**Honest platform limit:** Cloudflare Workers `fetch()` does not expose a custom dialer and cannot
pin a pre-resolved IP address at connection time (the DNS-rebinding defense shown in the Go sample
of the OpenAI documentation). Requiring an explicit operator-managed `MANUAL_EVENT_ORIGINS`
allowlist — combined with `global_fetch_strictly_public`, no redirects and HTTPS port 443 only — is
why this trade-off is acceptable: arbitrary untrusted hostnames are never contacted.

### What was tested

- Tested in Node (`test/event-egress.test.ts`, `test/webhook-events.test.ts`) and on real `workerd`
  (`apps/cloud/test/webhook-events.test.ts`) against a real local loopback HTTP receiver, with
  signatures verified independently by the `standardwebhooks` package (`1.4.2`).
- **No ChatGPT account or live ChatGPT plugin connection was tested.** Real interoperability with
  ChatGPT's production webhook receiver remains to be verified by the operator once deployed and
  configured with ChatGPT's callback origin.

---

## Asking for the inbox (universal)

Every MCP client, with or without events configured, can read notes and documents
by calling the standard tools directly:

1. Call `manual_list` (with no arguments) to see sessions and their `pendingAnnotations` counts.
2. Call `manual_annotations` (optionally filtered by `sessionId` or `documentId`) to fetch unread
   handwritten notes and their images. Reading marks them `seen` only after the response is built.
3. Call `manual_publish` or `manual_update` to send a structured response back to the tablet.

Pulling with tools requires no outbound webhooks, no allowlisted origins and no open HTTP streams.
This is how T3 Code, like any other MCP client, reads Manual.

---

## Opt-in inbox stream (`Manual-Events: inbox`)

An MCP client that stays connected can also opt in to a lightweight SSE notification stream on `/mcp`,
Send `Manual-Events: inbox` on every request next
to the agent token:

```ts
const transport = new StreamableHTTPClientTransport(new URL("https://…/mcp"), {
  requestInit: { headers: { Authorization: `Bearer ${token}`, "Manual-Events": "inbox" } },
});

client.setNotificationHandler(ResourceUpdatedNotificationSchema, async () => {
  const inbox = await client.readResource({ uri: "manual://inbox" });
  // … then manual_annotations, for the sessions it lists
});

await client.connect(transport);
await client.subscribeResource({ uri: "manual://inbox" });
```

With the header, `initialize` offers `resources: { subscribe: true }` and returns an
`Mcp-Session-Id`, and `GET /mcp` opens the event stream. Without it there is no session and no
inbox (the only resource is the `manual` skill, `skill://manual/SKILL.md`), and `GET /mcp` answers 405.

`manual://inbox` is JSON: the sessions with unread notes, oldest session first, 100 at a time.
`next`, when present, is the URI of the next page. Reading it marks nothing as seen. A review that
only says which pages the user erased counts as one unread note until `manual_annotations` reads it.

```json
{ "sessions": [{ "sessionId": "ses_…", "project": "locus", "pendingAnnotations": 2 }] }
```

### What to rely on

- An event carries only the URI, and several notes may give one event. Read the inbox for the rest.
- After a disconnection the client opens the stream again. If there are unread notes newer than the
  last event it received (`Last-Event-ID`), it gets an event at once. The subscription survives a
  restart of Manual.
- An event id is opaque. An id saved from an older Manual is still taken: at worst it brings one
  event more, never one fewer.
- A session belongs to the agent token that started it. Another token gets 404 `session_not_found`,
  and a revoked one hears nothing more, also on an open stream: it ends at once. A browser page of
  another origin gets 403.
- An agent keeps its 8 most recent sessions, for 7 days without use. On a 404, initialize again.
- A session has one stream: a new one ends the one before. A quiet stream sends a comment every
  20 s.
- On Manual Cloud `update-space` ends every open stream of the space. Clients open it again, as
  after any disconnection.

### Limits of the inbox stream

- Tested with the official TypeScript SDK only (1.32.2), against `workerd` and the tests' in-process core. No MCP
  client application was tested, and this is not a claim that any of them supports it.
- It is not MCP Tasks, and Manual does not implement those.
- On Manual Cloud an open stream keeps the space's Durable Object running, which Cloudflare bills.
  Without streams an idle space costs nothing but storage.
