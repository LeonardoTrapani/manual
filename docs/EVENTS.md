# Optional MCP events

An MCP client can learn that a note arrived without asking again and again. This is an option of `/mcp`, on
a local Manual and on [Manual Cloud](CLOUD.md), for clients that stay connected and know what to do with
it. Every other client keeps working as before, and pulling with `manual_annotations` stays the only way to
read a note.

An event starts no agent turn by itself: the client decides. To wake a T3 thread use T3's adapter or
the [connector](CONNECTOR.md).

## Ask for it

Send `Manual-Events: inbox` on every request, next to the agent token. With the official TypeScript SDK:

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

With the header, `initialize` offers `resources: {subscribe: true}` and returns an `Mcp-Session-Id`, and `GET
/mcp` opens the event stream. Without it there is no session and no resource, and `GET /mcp` answers 405.

`manual://inbox` is JSON: the sessions with unread notes, oldest first, 100 at a time. `next`, when present, is
the URI of the next page. Reading it marks nothing as seen.

```json
{ "sessions": [{ "sessionId": "ses_…", "project": "locus", "pendingAnnotations": 2 }] }
```

## What to rely on

- An event carries only the URI, and several notes may give one event. Read the inbox for the rest.
- After a disconnection the client opens the stream again. If there are unread notes newer than the last event
  it received (`Last-Event-ID`), it gets an event at once. The subscription survives a restart of Manual.
- A session belongs to the agent token that started it. Another token gets 404 `session_not_found`, and a
  revoked one hears nothing more, also on an open stream: it ends at once on Manual Cloud, and within 20 s on a
  local Manual. A browser page of another origin gets 403.
- An agent keeps its 8 most recent sessions, for 7 days without use. On a 404, initialize again.
- A session has one stream: a new one ends the one before. A quiet stream sends a comment every 20 s.
- On Manual Cloud `update-space` ends every open stream of the space. Clients open it again, as after any
  disconnection.

## Limits

- Tested with the official TypeScript SDK only (1.32.2), in Node and against `workerd`. No MCP client
  application was tested, and this is not a claim that any of them supports it.
- It is not MCP Tasks, and Manual does not implement those.
- On Manual Cloud an open stream keeps the space's Durable Object running, which Cloudflare bills. Without
  streams an idle space costs nothing but storage.
