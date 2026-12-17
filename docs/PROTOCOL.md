# Manual device protocol (v1)

This is the contract between the Supernote plugin (React Native, `sn-plugin-lib`)
and the Manual server. The plugin is the only device client. Agents use the MCP
endpoint instead (see the [technical reference](OVERVIEW.md)). To set up a tablet, follow the
[Nomad quick start](NOMAD.md); the plugin itself is described in [plugin/README.md](../plugin/README.md).
Manual Cloud's connector has a protocol of its own (`src/protocol/connector.ts`, [CONNECTOR.md](CONNECTOR.md)).

- Base URL: the Tailscale Serve origin, e.g. `https://<machine>.<tailnet>.ts.net:8443`.
  The server itself is reachable only on that machine's loopback, in a container too.
  On [Manual Cloud](CLOUD.md) it is the Worker's HTTPS origin, and nothing else below changes.
- All bodies are JSON (UTF-8) unless noted. Times are ISO-8601 UTC strings.
- Errors always look like `{"error": {"code": "...", "message": "...", "details"?: ...}}`.
- IDs are opaque strings (`ses_…`, `doc_…`, `ann_…`). Do not parse them.

## 1. Pairing

The user runs `manual pair` on the computer and gets a code like `HA6S-JSAY`
(valid 10 minutes, single use, case-insensitive, dashes optional). Manual Cloud's operator hands out a
longer one, `7K2M9Q-HA6S-JSAY`: send whatever the user types. Tokens are opaque too.

```
POST /v1/pair
{"code": "HA6S-JSAY", "deviceName": "Nomad"}

201 {"deviceId": "dev_…", "token": "mnl_dev_…", "tokenType": "Bearer"}
401 invalid_pairing_code      wrong, used or expired
429 pairing_locked            10 failures in 10 minutes: every outstanding code is revoked
```

Store the token on the device. Send it on every other request:
`Authorization: Bearer mnl_dev_…`. A device token works only on `/v1/device/*`;
agent tokens are rejected there (401). Revocation (`manual revoke <id>`) makes
every call return 401: show "pair again".

`GET /v1/health` (no auth) → `{"ok": true, "name": "manual", "version": "0.1.0"}`.

## 2. Projects (allowlist)

```
GET /v1/device/projects
200 {"projects": [{"key": "locus", "label": "Locus"}]}
```

Only `key` and `label` are exposed. The server maps the key to a project
configured on the computer; the device can never send a path or a command.

## 3. Sending a prompt ("Send")

Send **only** on an explicit user gesture: a drawn page or a lasso selection.
Text is optional; the image is the prompt.

```
POST /v1/device/prompts
Content-Type: multipart/form-data

meta   (string, required)  JSON, see below
image  (file, required)    PNG. Lasso: generateLassoPreview output. Page: the page PNG.
page   (file, optional)    PNG of the full page for context (e.g. generateNotePng / generateCurrentDocImage)
ink    (string, optional)  JSON with stroke data (e.g. from getLassoElements), max 512 KB
```

React Native can send files without reading them into JS:
`form.append("image", {uri: "file://" + path, type: "image/png", name: "lasso.png"})`.

`meta`:

```jsonc
{
  "clientId": "01JFX9K6P3…", // required, 8–64 chars [A-Za-z0-9_-], generated ONCE per gesture
  "kind": "lasso", // "page" | "lasso"
  "createdAt": "2026-12-15T09:00:00Z", // optional, device clock
  "target": {
    "pageKey": "pk_3f9a…", // required, 1–128 chars [A-Za-z0-9_-]; see below
    "projectKey": "locus", // blank page that is not bound yet
    "documentId": "doc_…", // page that shows a Manual document section
    "revision": 2, // revision shown on that page
    "sectionId": "total", // section shown on that page
  },
  "page": { "fileKind": "NOTE", "page": 3, "width": 1404, "height": 1872 }, // fileKind "NOTE" | "DOC"
  "rect": { "x": 100, "y": 1200, "width": 400, "height": 520 }, // lasso rect in page pixels (getLassoRect)
  "text": "move total to the top", // optional recognized/typed text, max 4000 chars
}
```

### `pageKey`

An opaque, stable key for "this page of this file", e.g.
`"pk_" + sha256(notePath + "#" + pageNumber).slice(0, 32)`. Paths are rejected
(only `[A-Za-z0-9_-]` is allowed), so hash them on the device.

### Routing (server side)

1. `target.documentId` set → the prompt goes to that document's session/thread.
   `revision` and `sectionId` are validated (404 if unknown). A note on an older
   revision is accepted and marked stale for the agent, with the section as it
   was at that revision.
2. otherwise, `pageKey` already bound (an earlier prompt from this page) → same
   session, same thread. Repeat rounds on a blank page therefore need no
   `projectKey`. If one is sent and it differs from the bound session's
   project, the note is refused with 409 `page_project_conflict` (nothing is
   stored; `details.projectKey` names the page's project): a bound page never
   files a note under another project. Use a new page (a new `pageKey`) for
   another project.
3. otherwise `projectKey` is required (422 `project_required`) and must be in
   the allowlist (403 `project_not_allowed`) → new session, new agent thread.

### Responses

```
202 {"prompt": Prompt, "replayed": false}   stored durably; delivery happens in the background
200 {"prompt": Prompt, "replayed": true}    same clientId + identical content seen before
409 idempotency_conflict                    clientId reused with different content
409 page_project_conflict                   pageKey bound to a session of another project
4xx see §7
```

### Offline queue and retries

The server is idempotent per `(device, clientId)`, durably (SQLite), across
restarts. Recommended plugin behaviour:

1. On gesture: generate `clientId`, write the PNG(s) and `meta` to a local queue.
2. Try to POST. On network error / 5xx / timeout, keep the item and retry with
   backoff (and when the plugin opens). A 200 `replayed` means it had already
   arrived: drop it from the queue.
3. Drop the item on any 4xx except 401 (re-pair) and 429; show the error.
4. Never regenerate `clientId` for a retry; never send without a gesture.

## 4. Prompt status

```
GET /v1/device/prompts/{id}
200 {"prompt": Prompt}

Prompt = {
  "id": "ann_…", "clientId": "…", "kind": "page" | "lasso",
  "status": "queued" | "delivering" | "held" | "failed" | "delivered" | "seen" | "resolved",
  "reason": null | "needs_input" | "agent_busy" | "status_unknown" | "host_unavailable" | "host_timeout"
          | "host_failed" | "host_invalid_output" | "host_auth_required" | "host_permission_denied"
          | "host_unsupported" | "thread_not_sendable" | "delivery_unconfirmed" | "project_not_configured"
          | "thread_already_bound" | "reconcile_pending",   // fixed codes only: never host output or paths
  "sessionId": "ses_…", "documentId": "doc_…" | null, "revision": 2 | null, "sectionId": "total" | null,
  "resolvedRevision": 3 | null, "createdAt": "…"
}
```

| status                                                                        | meaning for the user                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `queued`                                                                      | stored; waiting to wake the agent, or the agent is busy (`reason: "agent_busy"`) and will get it once its thread is idle, together with any other waiting notes                                                                                                                                                                                                                                                                              |
| `delivering`                                                                  | the wake-up is being sent (or being reconciled after a crash)                                                                                                                                                                                                                                                                                                                                                                                |
| `held` + `needs_input`                                                        | the agent thread is waiting for an answer/approval in T3. Manual never answers for you; it retries automatically after you answer there                                                                                                                                                                                                                                                                                                      |
| `held` + `status_unknown` / `host_*`                                          | the agent host is unreachable or reported something unexpected; nothing is sent, automatic retry with backoff                                                                                                                                                                                                                                                                                                                                |
| `held` + `host_auth_required` / `host_permission_denied` / `host_unsupported` | Manual is not signed in to T3 (or the sign-in expired or was revoked), was approved read-only, the thread runs above the access Manual was approved with, or T3 lacks the tools Manual needs; nothing is sent and no retry is used up until the operator runs `manual t3-login` (with broad enough access) / updates T3                                                                                                                      |
| `held` + `reconcile_pending`                                                  | an earlier wake-up's outcome is still being checked (T3 unreachable meanwhile); automatic retry                                                                                                                                                                                                                                                                                                                                              |
| `failed` + `thread_not_sendable`                                              | the thread is read-only, archived, gone or no longer in the configured project; nothing was sent there                                                                                                                                                                                                                                                                                                                                       |
| `failed`                                                                      | gave up (10 attempts, project removed, or `delivery_unconfirmed`: an interrupted wake-up that may or may not have arrived is not resent blindly). The note stays unread: the next note wakes the agent and it gets both. When the unconfirmed wake-up was the one that starts the thread, later notes on that page are kept but also show `delivery_unconfirmed` (a second thread is never started) until the operator runs `manual recover` |
| `delivered`                                                                   | the agent was woken up                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `seen`                                                                        | the agent read the drawing                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `resolved`                                                                    | addressed in document revision `resolvedRevision`                                                                                                                                                                                                                                                                                                                                                                                            |

`GET /v1/device/prompts/{id}/image` and `/page` return the stored PNGs (history).

## 5. Sessions

```
GET /v1/device/sessions/{id}
200 {"session": {
  "id", "projectKey", "projectLabel", "title", "threadLinked": true,
  "agent": {"state": "idle" | "busy" | "needs_input" | "unknown", "observedAt", "delivery": {"state", "reason", "attempts"} | null},
  "documents": [DocumentSummary], "prompts": [Prompt] /* latest 50 */, "createdAt", "updatedAt"
}}
```

`agent.delivery.reason` uses the prompt reason codes plus `already_read` (the
agent had read every note before the wake-up went out, so none was sent),
and `reconcile_pending` (an interrupted wake-up is being checked). A wake-up
is never taken as the answer to a pending question: follow-ups are queued
behind it in T3. Sessions created by an agent thread
(see README, "Publishing from an existing T3 thread") have titles
`Manual: <label> [ses_…]`.

## 6. Documents

A document is an ordered list of sections with **stable ids**. Every agent edit
creates a new immutable revision; old revisions stay readable.

```
GET /v1/device/documents[?sessionId=ses_…]
200 {"documents": [DocumentSummary]}      // newest updatedAt first; poll this to detect updates

DocumentSummary = {"id", "sessionId", "title", "latestRevision", "createdAt", "updatedAt"}

GET /v1/device/documents/{id}
200 {"document": DocumentSummary & {"revisions": [
  {"revision": 1, "baseRevision": null, "merged": false, "note": null, "resolves": ["ann_…"], "createdAt"}
]}}

GET /v1/device/documents/{id}/revisions/{n | latest}
200 {"revision": {
  "documentId", "sessionId", "title", "revision", "latestRevision", "createdAt",
  "sections": [{
    "id": "total", "title": "Total", "body": "<markdown subset>",
    "figure": null | {"width", "height", "caption"?, "shapes": [...]},   // editable vector drawing, see README
    "png": "/v1/device/documents/doc_…/revisions/2/sections/total.png",
    "annotations": [Prompt]               // notes made on this section, any revision
  }]
}}

GET /v1/device/documents/{id}/revisions/{n}/sections/{sectionId}.png
200 image/png, 1404 px wide (Nomad portrait width), height grows with content.
    Immutable: cache forever by URL.
```

Showing content on the Nomad:

- **Section PNG** (recommended): one image per section, rendered from the
  agent's source in black on white, with a footer `doc · rev · section`. Use it
  in an RN `<Image source={{uri: base + png, headers: {Authorization}}}>`, or
  save it and `insertImage` into a note page if the plugin can write files.
- **Structured source**: `body` uses a tiny Markdown subset (headings, lists,
  code, paragraphs, `![caption](annotation:ann_…)`) if the plugin prefers
  native RN text; `figure` holds validated shapes (`rect`, `ellipse`, `line`,
  `text`) that the section PNG already draws above the body.

Documents can also be published from an agent thread without any device
prompt (the user asked the agent for Manual on the computer). They appear in
`GET /v1/device/documents` like any other; notes on them wake that thread.

To annotate a document, the plugin must remember which `(documentId, revision,
sectionId)` it placed on which page (keyed by `pageKey`) and send them in
`target` with the gesture.

Updates and conflicts are resolved on the server: concurrent agent edits are
three-way merged per section, or rejected and retried by the agent. The device
only ever reads revisions, so it never sees a conflict; it just shows
`latestRevision` (and may keep showing an older one the user is annotating).

## 7. Whole-plan review

A revision can also be read as one ordinary PDF in Supernote's own viewer. The
user writes on any pages and sends them all at once; the agent gets them as one
set and answers with one new revision.

```
GET  /v1/device/documents/{id}/revisions/{n | latest}/review[?refresh=1]
     200 {"reviewFile": ReviewFile}
GET  /v1/device/documents/{id}/revisions/{n}/review.pdf
     200 application/pdf, ETag "<sha256>", X-Manual-SHA256: <sha256>
GET  /v1/device/review-files/{sha256}
     200 {"reviewFile": ReviewFile} | 404 not_found
POST /v1/device/reviews                       JSON body        201 | 200 replay  {"review": Review}
POST /v1/device/reviews/{id}/pages/{page}     multipart        202 | 200 replay  {"review": Review}
POST /v1/device/reviews/{id}/submit           no body          200 {"review": Review, "replayed": bool}
GET  /v1/device/reviews/{id}                                   200 {"review": Review}
GET  /v1/device/reviews?documentId=doc_…                       200 {"reviews": [Review]}  newest first, at most 20

ReviewFile = {"documentId", "sessionId", "title", "revision", "latestRevision", "createdAt",
  "sha256", "byteLength", "pageCount", "pageWidth": 1404, "pageHeight": 1872,
  "pages": [ReviewPage], "pdf": "/v1/device/documents/…/revisions/…/review.pdf"}

ReviewPage = {"page", "sectionId", "sectionTitle", "sectionPage", "sectionPages",
  "sourceTop", "sourceHeight", "pageTop"}   // 0-based; rows of the section PNG shown on this page

POST /v1/device/reviews
{"clientId",                         // [A-Za-z0-9_-]{8,64}, once per Send review gesture
 "createdAt"?, "documentId", "revision", "fileSha256",
 "pages": [{"page", "clientId"}],    // 1..200, unique pages and clientIds, inside pageCount
 "unreadable"?: [{"page", "reason"}]} // marked pages left out; reason [a-z_]{1,40}

Page upload: meta {"clientId", "page": {"width", "height"}}, image (PNG), ink? (JSON in the
image's pixel space). The image and ink limits of section 3 apply.

Review = {"id": "rvw_…", "clientId", "state": "uploading" | "submitted" | "expired",
  "documentId", "sessionId", "revision", "fileSha256", "pageCount",
  "expected", "received", "missing", "unreadable",
  "prompts": [Prompt],               // [] until submitted, then one per page, in page order
  "resolvedRevision": null | n,      // set when every prompt is resolved
  "createdAt", "submittedAt": null | "…"}
```

- Every page of the PDF is 1404 x 1872 px (336.96 x 449.28 pt) and belongs to
  exactly one section. Tall sections are cut at a white row found in the
  rendered pixels; where there is none, the page is cut full and its last 48
  rows are repeated on the next one. Continuation pages start with 40 px of
  white. The PDF keeps an invisible text layer.
- The server's page map decides the section of each page: the tablet never
  names one. The file is identified by the SHA-256 of its bytes, never by name.
- The same revision gives the same bytes. If the downloaded bytes do not match
  `sha256` (renders lost and drawn again by a newer renderer), ask the `review`
  route with `?refresh=1`: it records another file. Older files stay valid.
- Because `review.pdf` sends `ETag` and `X-Manual-SHA256` in its response
  headers before the first body byte, measuring runs single-flight per
  `(document, revision)` (incrementally, with bounded memory): concurrent
  requests for the same revision join the in-flight measurement, and if a client
  disconnects while measuring, the server finishes and records the result so the
  next tap is immediate. Across distinct plans, Manual prepares one plan at a
  time (on a local server because measuring is CPU-bound on one thread, and on
  hosted [Manual Cloud](CLOUD.md) per space also because of the Cloudflare
  isolate's 128 MB memory limit, which has not been measured on a real deploy);
  a second plan opened meanwhile waits for the current measurement to finish and
  may need a second tap. Only streaming the PDF bytes stops when the client
  disconnects. The plugin always asks the `review` route first, so normal
  `review.pdf` downloads find that record already stored and stream lazily on
  reader pull.
- Every request may be repeated with the same ids: after a lost answer, a kill
  or a server restart. A page already stored answers `200` from its row.
- Until `submit` the review is invisible: no notes, no wake-up, no event. `submit`
  needs every expected page and creates one `page` prompt per page
  (`fileKind: "DOC"`), one wake-up and one `annotation.created` event for the
  whole review. Repeating it changes nothing.
- A review of an older revision is accepted, and its notes are stale.
- An uploading review untouched for 7 days expires and its pages are deleted.
  Beginning again with the same `clientId` and content reopens it with every
  page missing. A submitted review never expires.
- A review belongs to the device that began it: any other device gets `404`, a
  revoked one `401`.
- Reading a review on the agent side (`manual_annotations`): optional `reviewId`
  filters to one submitted review's pages in page order, and optional `after`
  (an annotation id) continues behind that row in the same stable order; unknown
  ids or ids from another session, document or review are refused. For `status`
  `"unresolved"` and `"all"`, an answer with `remaining > 0` carries `next` (the
  value to pass as `after`); `"pending"` omits `next` because reading marks
  returned annotations seen. Whenever an answer omits any page of a review it
  mentions (regardless of `unread`), the text names the missing pages and the
  exact `manual_annotations` call that fetches them.
- Resolving a review on the agent side (`manual_update` `resolves`): pass either
  the review id (`rvw_…`) or any of its annotation ids. If any annotation id in
  `resolves` belongs to a review, the same rules apply as for the review id: all
  pages of that review must have been read (otherwise `422 review_unread`), the
  update must target the review's own document (otherwise `422 invalid_resolves`),
  an already-resolved review cannot be resolved again by a different revision
  (`409 review_already_resolved`; an identical `manual_update` retry is idempotent),
  and resolving any of its annotations resolves the whole review. Plain non-review
  annotations keep their individual resolution behaviour.

## 8. Errors

| HTTP | code                                                                                                                                                  | when                                                                                                                                                                                                                                                                                                            |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 400  | `invalid_json`, `invalid_multipart`, `bad_request`                                                                                                    | malformed body / ink is not JSON                                                                                                                                                                                                                                                                                |
| 401  | `unauthorized`, `invalid_pairing_code`                                                                                                                | missing/revoked token, bad code                                                                                                                                                                                                                                                                                 |
| 403  | `project_not_allowed`, `https_required`                                                                                                               | project key not in allowlist; plain HTTP (Manual Cloud)                                                                                                                                                                                                                                                         |
| 404  | `not_found`                                                                                                                                           | unknown prompt/session/document/revision/section/route, review or review file of another device or workspace                                                                                                                                                                                                    |
| 409  | `idempotency_conflict`, `page_project_conflict`                                                                                                       | clientId reused for different content; bound page, different `projectKey`                                                                                                                                                                                                                                       |
| 409  | `review_file_unknown`, `review_incomplete`, `review_submitted`, `review_already_resolved`                                                             | hash is not a review PDF of that revision; submit before every page (`details.missing`); a page the submitted review does not have; review already resolved by an earlier revision (`details.resolvedRevision`)                                                                                                 |
| 413  | `payload_too_large`, `image_too_large`, `ink_too_large`                                                                                               | body > 24 MB, image > 10 MB, ink > 512 KB                                                                                                                                                                                                                                                                       |
| 415  | `multipart_required`, `unsupported_image`                                                                                                             | not multipart / not a PNG                                                                                                                                                                                                                                                                                       |
| 422  | `invalid_meta`, `missing_meta`, `missing_image`, `project_required`, `invalid_pairing_request`, `invalid_review`, `invalid_resolves`, `review_unread` | validation (`invalid_pairing_request` also for a pairing body that is not a JSON object; `invalid_resolves` when a resolve id does not belong to the session or a review does not belong to the updated document; `review_unread` when resolving a review or any of its annotations before every page was read) |
| 429  | `pairing_locked`                                                                                                                                      | pairing brute-force lock                                                                                                                                                                                                                                                                                        |
| 500  | `internal`                                                                                                                                            | bug; retry later                                                                                                                                                                                                                                                                                                |
| 503  | `blob_store_unavailable`, `alarm_unavailable`, `render_unavailable`, `request_timeout`, `space_unavailable`                                           | Manual Cloud only: a short outage; retry with the same `clientId`                                                                                                                                                                                                                                               |
