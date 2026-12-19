# Manual Cloud

Manual runs on Cloudflare: the hosted early-access service, and any copy you deploy to your own Cloudflare
account. Each deployment is a stack of its own (`apps/cloud/alchemy.run.ts`) with its own data,
state and credentials; yours shares nothing with the hosted one. The device protocol
([PROTOCOL.md](PROTOCOL.md)), the MCP tools and the plugin are the same everywhere.

The hosted early-access service runs at `https://manual.leotrapani.com/mcp`. When deploying your own stack, do
the [first deploy](#first-deploy) with synthetic notes.

```
MCP client   ──HTTPS──▶ Gateway (Worker) ──▶ Space (Durable Object, SQLite), one per workspace
Nomad plugin ──HTTPS──▶    /mcp, /v1/device      ├─▶ Images (private R2 bucket), under spaces/<id>/
Browser      ──HTTPS──▶    /signin, /consent, /  └─▶ Renderer (Worker without a URL: resvg, fonts)
operator     ──HTTPS──▶    /v1/admin
                             ├─▶ AuthDb (D1: Better Auth users, sessions, OAuth clients/consents/tokens, user_spaces)
                             └─▶ Registry (Durable Object: workspace ids)
```

| Part     | What it does                                                                                                   |
| -------- | -------------------------------------------------------------------------------------------------------------- |
| Gateway  | Runs Better Auth (Google sign-in, MCP OAuth 2.1), finds the workspace a credential names, hands requests over. |
| AuthDb   | D1 database: who signed in with Google, their browser sessions, MCP clients, consents and refresh tokens.      |
| Space    | One private workspace: devices, notes, documents, queue, and a shadow grant per connected MCP client.          |
| Images   | Bytes of notes and of drawn sections. No public URL, no signed link; only spaces read it.                      |
| Renderer | Draws one section at a time. WebAssembly memory never shrinks, so it is kept out of the space.                 |
| Registry | Keeps workspace ids unique across Google sign-ups and operator-created spaces.                                 |

## Who may do what

| Credential     | Looks like                 | Opens                                                     | Issued by                       |
| -------------- | -------------------------- | --------------------------------------------------------- | ------------------------------- |
| Operator token | `mnl_opr_…`                | `/v1/admin/*` only                                        | `new-token`, on your machine    |
| Google sign-in | Better Auth session cookie | The person's own workspace page (`/`) and `/consent`      | `/signin` → Google → callback   |
| OAuth access   | JWT (EdDSA)                | `/mcp` of its user's workspace (1 hour, scope `manual`)   | `/api/auth/oauth2/token`        |
| OAuth refresh  | opaque                     | `/api/auth/oauth2/token` refresh (30 days)                | `/api/auth/oauth2/token`        |
| Pairing code   | `7K2M9Q-ABCD-EFGH`         | one `POST /v1/pair`, within 10 minutes                    | `manual_setup`, or the operator |
| Device token   | `mnl_dev_….7K2M9Q`         | `/v1/device/*` of its workspace                           | pairing                         |
| Agent token    | `mnl_agt_….7K2M9Q`         | `/mcp` of its workspace (static operator-issued fallback) | `pnpm operator agent-token`     |

- **One workspace per Google account**: the first sign-in creates a workspace for that account and records
  it in `user_spaces` (one row per person, one person per workspace). Later sign-ins open the same one.
  A person is their Google account id (`sub`), never their email: accounts are never linked by email,
  so a Google account that now holds an address someone else signed up with is refused, not given
  their workspace.
- **Sign-up cap**: at most `MANUAL_MAX_SIGNUPS` (default 25) Google sign-ups. Before Better Auth stores a
  new user, one conditional insert that counts `user_spaces` reserves the person's row, so two sign-ups
  at the same moment can not both take the last slot. Spaces the operator creates are not in
  `user_spaces` and do not count. A new sign-up past the cap stores no user, account or session and lands
  on "Manual is full for now"; people who already have a workspace sign in as usual. Deleting a workspace
  frees its slot, and the cleanup cron frees a reserved slot whose user was never stored.
- **What is stored about a person**: Google's account id, name, email and picture URL. Manual asks Google
  for `openid email profile` only, online (no refresh token), and stores no Google access, refresh or ID
  token, and no IP address or user agent on browser sessions.
- **Routing**: static tokens, device tokens and file links end with the workspace id, as before; the Space
  Durable Object verifies them against its own SHA-256 digests. OAuth access tokens are verified by the
  Gateway (signature, issuer, audience `https://<origin>/mcp`, scope `manual`), then the consent is looked
  up in D1 on every request, so a revoked client stops at once even with an unexpired token; a token
  issued before the client's current consent (`iat` earlier than its creation second) is refused too.
  A token issued in the same second the consent was re-created cannot be told apart, because Better
  Auth stores consent times to the second.
  Only `mnl_agt_` tokens are routed straight to a workspace; tokens of the retired OAuth server open
  nothing. Their grant rows stay, marked revoked, so nothing they set up (event subscriptions, inbox
  waits, file links) stays live. Gateway-authenticated MCP requests pass the same browser `Origin`
  check as static tokens. An unknown
  workspace answers the same status, code and message as a wrong credential. One exception: after ten
  wrong pairing codes an existing workspace answers `429 pairing_locked`.
- **Digests only**: the Worker stores the SHA-256 of the operator token, and Spaces store SHA-256 digests
  of every device token and agent token.
- **Inside a workspace**: every paired tablet and authorized MCP client sees that workspace's notes and
  documents, and never another workspace's.
- **Brute-force guards**: ten wrong pairing codes within ten minutes revoke that workspace's outstanding
  codes.
- A request over plain `http://` gets `403 https_required` (loopback is permitted only under `alchemy dev`).

## Sign-in and OAuth 2.1

Sign-in is [Better Auth](https://www.better-auth.com/) with Google as its only provider, and Better Auth's
official MCP OAuth provider (`@better-auth/mcp`) serves the MCP clients. Its routes live under
`/api/auth`; the pages around them (`/signin`, `/consent`, `/`, `/full`) are Manual's. Signed out, `/` is
the public homepage, whose **Sign in with Google** button goes straight to Google (`/signin/google`).

An MCP client (such as Claude, ChatGPT or the official MCP SDK) connects to `https://<origin>/mcp`:

1. `/mcp` without a valid token answers `401` with
   `WWW-Authenticate: Bearer resource_metadata="https://<origin>/.well-known/oauth-protected-resource/mcp"`.
2. The client reads Protected Resource Metadata there and Authorization Server Metadata at
   `/.well-known/oauth-authorization-server/api/auth` (issuer `https://<origin>/api/auth`).
3. The client registers dynamically at `POST /api/auth/oauth2/register` (RFC 7591). Registrations are
   rows in D1, so they are limited per client address (`MANUAL_DCR_RATE_LIMIT` a minute, by a Cloudflare
   rate limit binding). A Cron Trigger on the Gateway (`*/30 * * * *`) deletes registrations older than
   `MANUAL_DCR_CLEANUP_TTL_MS` (24 hours) that hold no consent and no tokens, whether or not someone
   was signed in when registering, at most 100 per run. Cron Triggers cost nothing on Workers; each run
   makes two bounded D1 writes.
4. The client opens `/api/auth/oauth2/authorize` in the browser (PKCE `S256` required, `resource`
   `https://<origin>/mcp`). A person who is not signed in goes to `/signin`, and **Continue with Google**
   takes them to Google and back to `https://<origin>/api/auth/callback/google`.
5. `/consent` names the account, the workspace, the client, its exact redirect URI and what it may do.
   Approving records the consent in D1 and a shadow grant in the workspace, which keys that client's
   inbox, event subscriptions and file links.
6. The client exchanges the code at `/api/auth/oauth2/token` for a 1-hour access token and a 30-day
   refresh token.

**Hardening**: the session-to-JWT endpoint `/api/auth/token` is disabled, `/get-session` sends no
`set-auth-jwt` header, the endpoints that would use or link provider tokens are disabled, and Google
sign-in starts only from `/signin/google` (a direct `POST /api/auth/sign-in/social` is refused).

**Revoking** a client on the workspace page (`/`) first revokes its shadow grant, which ends its event
streams, then deletes its consent, its access and refresh token rows and any authorization code it has not redeemed; if a step fails, revoking again
finishes it. `pnpm operator revoke <space> <credential>` takes the same path for an OAuth client. Better
Auth's own client, consent and account management endpoints are disabled; a client may still revoke its
own token at `/api/auth/oauth2/revoke`.

## Deployment variables

| Variable                       | Required          | Rules and purpose                                                                                                                                                                                                                                                |
| ------------------------------ | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MANUAL_OPERATOR_TOKEN_SHA256` | Always            | 64 lowercase hex digits (SHA-256 of `MANUAL_OPERATOR_TOKEN`).                                                                                                                                                                                                    |
| `MANUAL_PUBLIC_URL`            | Always            | Canonical `https://` origin (no path, query, credentials or trailing slash). Sets the OAuth issuer, the protected `resource`, the Google callback and links. Loopback `http://localhost:<port>` / `http://127.0.0.1:<port>` is allowed only under `alchemy dev`. |
| `BETTER_AUTH_SECRET`           | Always (secret)   | At least 32 random characters. Signs sessions and OAuth state. Deployed as a Worker secret.                                                                                                                                                                      |
| `GOOGLE_CLIENT_ID`             | Always (secret)   | The Google OAuth client's id. Deployed as a Worker secret.                                                                                                                                                                                                       |
| `GOOGLE_CLIENT_SECRET`         | Always (secret)   | The Google OAuth client's secret. Deployed as a Worker secret.                                                                                                                                                                                                   |
| `MANUAL_MAX_SIGNUPS`           | Optional          | Positive integer, default `25`: Google sign-ups allowed. Operator-created spaces do not count.                                                                                                                                                                   |
| `MANUAL_DCR_RATE_LIMIT`        | Optional          | Positive integer, default `5`: dynamic client registrations per client address per minute.                                                                                                                                                                       |
| `MANUAL_DCR_CLEANUP_TTL_MS`    | Optional          | Non-negative integer, default `86400000` (24 hours): age after which the cleanup cron deletes registrations with no consent.                                                                                                                                     |
| `MANUAL_WORKER_NAME`           | Optional (opt-in) | Stable Cloudflare Worker script name (`^[a-z0-9](?:[a-z0-9-]{0,52}[a-z0-9])?$`), e.g. `manual` gives `https://manual.<account>.workers.dev`.                                                                                                                     |
| `MANUAL_PLUGIN_URL`            | Optional          | `https://` download link for `Manual.snplg`, shown on workspace and onboarding surfaces.                                                                                                                                                                         |

A deploy without `MANUAL_PUBLIC_URL`, `BETTER_AUTH_SECRET`, `GOOGLE_CLIENT_ID` or `GOOGLE_CLIENT_SECRET`
stops before changing anything and names what is missing.

Setting `MANUAL_PUBLIC_URL` to your own hostname on a Cloudflare zone in the same account attaches it to
the Worker as a custom domain. OAuth and the Google callback follow that hostname: add
`https://<hostname>/api/auth/callback/google` to the Google client's redirect URIs first. The
`workers.dev` address keeps serving the tablet and file API (`/v1/health`, `/v1/pair`, `/v1/device/*`,
`/v1/files/*`) and redirects everything else (`308`) to the canonical origin. The plugin from
`v0.1.0-alpha.2` is pre-filled with `https://manual.leotrapani.com`; one installed from `v0.1.0-alpha.1`
is pre-filled with the `workers.dev` address, which keeps working for the tablet and is editable in
**Settings**. Updating the plugin never rewrites a saved address.

> **Changing `MANUAL_WORKER_NAME` on an existing deployment**: Alchemy identifies the Worker by its
> script name, and Cloudflare attaches Durable Object storage (`Space` and `Registry`) to that Worker
> script. Changing `MANUAL_WORKER_NAME` (or setting it after a deployment that used Alchemy's generated
> name) plans a replacement Worker under a new script name and new `workers.dev` URL:
>
> - `RemovalPolicy.protect()` on the Gateway stops Alchemy from deleting the old Worker (and its Durable Objects).
> - A new Worker starts with an empty Registry and empty Durable Objects — existing workspaces stay on the old script.
> - Changing the hostname also changes the OAuth issuer and the Google callback.
>   Set `MANUAL_WORKER_NAME` before the first production deploy and keep it fixed.

## First deploy

You need a Cloudflare account with Workers, Durable Objects, D1 and R2. Drawing a section takes far more
CPU than the Free plan's allowance per request, so use Workers Paid. Workers, Durable Objects, D1, R2
storage and operations, and account-wide usage can all incur charges depending on your Cloudflare plan.

You also need a Google OAuth client (Google Cloud console → APIs & Services → Credentials → OAuth client
ID, type **Web application**), with the scopes `openid`, `email` and `profile` on its consent screen and
`https://<origin>/api/auth/callback/google` as its only authorized redirect URI.

```sh
pnpm install --frozen-lockfile
cd apps/cloud
export ALCHEMY_TELEMETRY_DISABLED=1          # optional: Alchemy sends usage data otherwise
pnpm operator new-token                      # offline: prints the token and its digest
```

Put `MANUAL_OPERATOR_TOKEN` in a password manager. Only the digest is deployed. Export the three secrets
from wherever you keep them (a password manager, or files only you can read), never by pasting them into
a chat or a command line that lands in your shell history:

```sh
export MANUAL_OPERATOR_TOKEN_SHA256=…        # 64 hex digits; without it the stack refuses to start
export MANUAL_WORKER_NAME=manual             # optional: choose before first deploy
export MANUAL_PUBLIC_URL=https://manual.<account>.workers.dev
export MANUAL_PLUGIN_URL=https://github.com/LeonardoTrapani/manual/releases/download/v0.1.0-alpha.5/Manual.snplg  # v<PLUGIN_RELEASE>, src/protocol/device.ts
export BETTER_AUTH_SECRET="$(cat /path/to/better-auth-secret)"      # e.g. openssl rand -base64 32, once
export GOOGLE_CLIENT_ID="$(cat /path/to/google-client-id)"
export GOOGLE_CLIENT_SECRET="$(cat /path/to/google-client-secret)"
pnpm exec alchemy plan --stage prod          # asks for Cloudflare credentials the first time
pnpm exec alchemy deploy --stage prod        # prints the Worker's https://….workers.dev URL
```

- The deploy creates the D1 database `AuthDb` and migrates it: Better Auth's tables (user, session,
  account, verification, jwks, oauthClient, oauthConsent, oauthAccessToken, oauthRefreshToken and the
  plugin's others) and Manual's `user_spaces` (`apps/cloud/migrations/auth/`). Migrations only add; no
  deploy drops a table or deletes a row.
- Each workspace's SQLite is migrated the next time it opens, from the files in `src/core/migrations/`
  that the deploy embeds (`Cloudflare.SqlMigrations`), each file with its row in `__alchemy_migrations`
  in one transaction. A workspace from before keeps its `schema_version` table, read once to record
  the files it already ran and written after each new one, so an older deploy can still open it.
  Never edit or renumber a deployed file: add the next one.
- `BETTER_AUTH_SECRET`, `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` become Worker secrets
  (`secret_text`), not plain variables. Keep `BETTER_AUTH_SECRET` fixed: changing it signs everyone out.
- Outside a terminal, Alchemy takes `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. Give the token
  only Workers, D1 and R2 permissions on that account (plus Zone Read and Workers custom-domain
  permissions on the target zone when attaching a custom hostname via `MANUAL_PUBLIC_URL`).
- Always use the same `--stage`: another one is another, empty, Manual Cloud.
- Alchemy's state is in `apps/cloud/.alchemy/`, outside git. Keep it, or deploy again with `--adopt`.
- The Gateway, the R2 bucket and the `AuthDb` database are protected (`RemovalPolicy.protect()`),
  `workers.dev` is enabled, and preview URLs are disabled (`previewsEnabled: false`).

### Run your own

Manual runs on Cloudflare only. To run your own, deploy this stack to your own Cloudflare account, with
your own Google OAuth client, your own `BETTER_AUTH_SECRET` and your own domain (or `workers.dev`
address), as above. Nothing is shared with the hosted alpha: not its users, data, secrets or Google
client. Change the MCP URL your agents use to `https://<your origin>/mcp`, and the server URL in the
**Pair with Manual** screen. On an already paired tablet use **Plugins > Manual > ••• > Device**
and expand **Advanced**. On alpha.4 or alpha.3 use **⚙ Settings**.

## Workspaces and operator commands

People create their own workspace by signing in with Google, up to the sign-up cap: they add
`https://<origin>/mcp` to their MCP client, sign in when the browser opens, and approve the client.
Their workspace starts with one default project `"Notes"` and a sample document, and `manual_setup`
guides them from there ([SETUP.md](SETUP.md#hosted-manual-early-access)).

The operator can still create spaces that belong to no Google account (fixtures, or a person who uses
static tokens only); they do not count toward the cap:

```sh
export MANUAL_CLOUD_URL=https://manual.<account>.workers.dev
read -rs MANUAL_OPERATOR_TOKEN && export MANUAL_OPERATOR_TOKEN   # paste it: not in the shell history

pnpm operator create-space "Studio"                                     # defaults to project Notes
pnpm operator create-space "Studio" --project locus=Locus               # custom projects
pnpm operator pair 7K2M9Q                                               # one code, one tablet, 10 minutes
pnpm operator agent-token 7K2M9Q laptop                                 # shown once
```

| Command                                       | What it does                                                                                                |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `spaces`                                      | Lists workspace ids and labels.                                                                             |
| `create-space <label> [--project k=L…]`       | Creates a workspace (defaults to `notes=Notes` if no `--project`).                                          |
| `update-space <space> <label> --project k=L…` | Replaces the label and the whole project list. Notes stay.                                                  |
| `pair <space>`                                | Issues one pairing code (10 minutes).                                                                       |
| `agent-token <space> [name]`                  | Issues a static `mnl_agt_` agent token, once.                                                               |
| `credentials <space>`                         | Lists active tablets, static agents and OAuth clients.                                                      |
| `revoke <space> <credential>`                 | Stops one at its next request, and its event streams now. For an OAuth client, also its consent and tokens. |
| `delete-space <space> --confirm <space>`      | Deletes the workspace for good: see below.                                                                  |

`delete-space` asks for the workspace id twice and then deletes, in this order: the Google account behind
it (Better Auth user, sessions, account, consents and refresh tokens, and the `user_spaces` row, which
frees a sign-up slot), then the workspace's notes, documents, images and credentials. If it fails half
way, nobody can reach what is left; run it again to finish. Export or back up first if anything should be
kept ([EXPORT.md](EXPORT.md)).

To change the operator token, generate a new one and deploy its digest: the old one stops at once, and
tablets and agents do not notice.

## How an image is stored

A Durable Object's SQLite refuses values near the protocol's 10 MiB per image, so bytes go to R2 and the row
stays in SQLite. The two can not commit together, so the order makes every interruption harmless:

1. A retry (`clientId` and content already known) is answered from its row. Nothing is written.
2. The object is recorded, then written to R2, which checks its SHA-256. A failed call is tried three times.
3. One SQLite transaction stores the note with its rows. Only now does the tablet get its 202.

If anything fails before 3, the tablet gets an error it retries and there is no note. The request deletes
its own object; what it can not delete, the space's alarm deletes 15 minutes later. So a note never
points to a missing image, and an orphan never lasts. A lost cached drawing is drawn again.

New error codes, all 503 and safe to retry: `blob_store_unavailable`, `alarm_unavailable`,
`render_unavailable`, `request_timeout`, `space_unavailable`.

## Waking an agent

Manual wakes nobody. Notes wait in the space, and survive restarts and deploys, until one of these reads them:

- Any MCP client, T3 Code included, when asked to read Manual.
- A connected MCP client that asked for [events](EVENTS.md).

The T3 connector was removed in 0.1.0-alpha.2. `/v1/connector/*` and the operator's `connector-token` answer
`410 connector_removed` with where to connect T3 Code instead (`<origin>/mcp`).

## Limits

- `workerd` on a laptop does not enforce Cloudflare's 128 MB per-isolate memory limit. Measured locally,
  resvg's WebAssembly memory stays under 50 MB for the largest sections, because it draws half a page at
  a time; live CPU time, memory and latency depend on your Cloudflare plan and workload.
- **Client ID Metadata Documents (CIMD / SEP-991)** are not supported: MCP clients (Claude, ChatGPT,
  official SDK) use Dynamic Client Registration (`POST /api/auth/oauth2/register`).
- Every client uses PKCE `S256`, public (`token_endpoint_auth_method: "none"`, what MCP clients
  register) or not. The `client_credentials` grant is not offered: every token acts for a signed-in person.
- One request with images runs at a time per space (60 s at most): an upload, an image or a drawn
  section for the tablet, or an agent reading notes with `manual_annotations`. The others wait; every
  other MCP call answers meanwhile. Cold review-PDF
  preparation (`/revisions/.../review`, up to 120 s) runs outside that lock, single-flight per
  `(document, revision)` and one plan at a time per space (both because measuring is CPU-bound on one
  thread and because of Cloudflare's 128 MB per-isolate memory limit); a second plan opened meanwhile
  waits and may need a second tap. Spaces do not wait for each other.
- `manual_read_pages` draws pages with PDFium (WebAssembly) in the renderer Worker, which the space streams
  the stored PDF to: at most 4 pages a call, 1568 px on a page's longer side, PDFs up to 40 MiB (larger
  ones are refused, their download stays), and PDFium's memory bounded at 64 MiB (a page that needs more is
  named as not drawn, or incomplete, and the call's other pages still come). One PDF job at a time per
  renderer isolate; an instance that grew past 32 MiB is dropped after its job, which gives its memory back.
  A call gives up after 30 s: the space then answers `render_timeout`, whatever the renderer is doing. The
  renderer gives up by itself after 28 s, reading the PDF included: it cancels a transfer that stalls,
  answers `render_timeout` and frees its job slot. Its CPU limit is the same 30 s (`limits.cpuMs`), since
  WebAssembly cannot be interrupted from inside its isolate. Measured on local workerd: the 36-page, 5.2 MB synthetic field guide in nine
  calls of four pages, 1 to 2 s each cold; a cached page costs only its transfer. A workspace caches at
  most 200 drawn pages, the oldest leaving first with their blobs; a new engine build drops the older
  build's drawings when it caches its first.
- A section embeds at most 12 MiB of images and 8 million source pixels: one image at the protocol's
  limit, or three full pages.
- One answer to an agent carries at most 10 MiB of images, or one note whatever its size. `remaining`
  says how many notes are left.
- The wrong-pairing-code counter is in memory: it restarts when Cloudflare unloads an idle space. Codes have 40
  random bits and live ten minutes.
- Only the operator deletes a space (`delete-space`). Documents can be exported (clean/annotated PDF or ZIP archive) and a
  whole workspace can be backed up and restored into an empty one (including from the Node server of
  versions before 0.1.0-alpha.2); see [EXPORT.md](EXPORT.md). Backups are on demand, not scheduled automatically.
  Single-request restore uploads on Cloudflare Free and Pro plans are capped at 100 MB (Cloudflare
  returns `413` above that before the request reaches the Worker).
- The operator can issue a token for any space, and so read it. Notes are not end-to-end encrypted.

## Develop

```sh
pnpm --filter @manual/cloud test       # workerd on loopback, no account, under a minute
pnpm --filter @manual/cloud typecheck
```

The tests start `alchemy dev` in an empty environment and a temporary directory: no Cloudflare credential is read,
and nothing is deployed. Bundled third-party code and fonts are in
[apps/cloud/LICENSES.md](../apps/cloud/LICENSES.md).
