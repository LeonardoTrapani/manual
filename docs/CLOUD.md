# Manual Cloud

The same Manual on Cloudflare, for tablets and agents that share no private network. It is a stack of
its own (`apps/cloud/alchemy.run.ts`): it shares the service's code with a local or self-hosted
Manual, and no data, state or credential. The device protocol ([PROTOCOL.md](PROTOCOL.md)), the MCP
tools and the plugin are unchanged.

It has run only on this repository's test machines, in `workerd`, Cloudflare's own runtime. It has never
been deployed to a Cloudflare account: do the [first deploy](#first-deploy) with synthetic notes.

```
Nomad plugin ──HTTPS──▶ Gateway (Worker) ──▶ Space (Durable Object, SQLite), one per space
MCP client   ──HTTPS──▶    /v1/device, /mcp     ├─▶ Images (private R2 bucket), under spaces/<id>/
connector    ──HTTPS──▶    /v1/connector        └─▶ Renderer (Worker without a URL: resvg, DejaVu)
operator     ──HTTPS──▶    /v1/admin
                             └─▶ Registry (Durable Object: ids and labels of the spaces)
```

| Part     | What it does                                                                                   |
| -------- | ---------------------------------------------------------------------------------------------- |
| Gateway  | Finds the space a credential names and hands the request over. Keeps no data, grants nothing.  |
| Space    | One tenant: devices, agents, notes, documents and the delivery queue. It authenticates.        |
| Images   | Bytes of notes and of drawn sections. No public URL, no signed link; only spaces read it.      |
| Renderer | Draws one section at a time. WebAssembly memory never shrinks, so it is kept out of the space. |
| Registry | Makes ids unique and lists spaces for the operator. No device or agent request reaches it.     |

## Who may do what

| Credential      | Looks like         | Opens                                               | Issued by                    |
| --------------- | ------------------ | --------------------------------------------------- | ---------------------------- |
| Operator token  | `mnl_opr_…`        | `/v1/admin/*` only                                  | `new-token`, on your machine |
| Pairing code    | `7K2M9Q-ABCD-EFGH` | one `POST /v1/pair`, within 10 minutes              | the operator                 |
| Device token    | `mnl_dev_….7K2M9Q` | `/v1/device/*` of its space                         | pairing                      |
| Agent token     | `mnl_agt_….7K2M9Q` | `/mcp` of its space                                 | the operator                 |
| Connector token | `mnl_con_….7K2M9Q` | `/v1/connector/*` of its space: the queue, no notes | the operator, one per space  |

- There is no sign-up. Only the operator creates spaces and the codes and tokens that open them, so the
  operator is the root of trust.
- The last six characters of a token are the space. They only route: the space checks the rest against
  its own digests, so a token sent to another space is an unknown one. An unknown space answers the same
  401 as a wrong token.
- The Worker stores the SHA-256 of the operator token, never the token. Spaces store digests too.
- Inside a space every paired tablet and agent sees everything, as in a local Manual. Give two people
  who should not read each other two spaces.
- Ten wrong pairing codes within ten minutes revoke that space's outstanding codes, and no other's.
- A request over plain `http://` gets 403 `https_required`.

## First deploy

You need a Cloudflare account with Workers, Durable Objects and R2. Drawing a section takes far more CPU
than the Free plan's allowance per request, so use Workers Paid.

```sh
pnpm install --frozen-lockfile
cd apps/cloud
export ALCHEMY_TELEMETRY_DISABLED=1      # optional: Alchemy sends usage data otherwise
pnpm operator new-token                  # offline: prints the token and its digest
```

Put `MANUAL_OPERATOR_TOKEN` in a password manager. Only the digest is deployed:

```sh
export MANUAL_OPERATOR_TOKEN_SHA256=…    # 64 hex digits; without it the stack refuses to start
pnpm exec alchemy plan --stage prod      # asks for Cloudflare credentials the first time
pnpm exec alchemy deploy --stage prod    # prints the Worker's https://….workers.dev URL
```

- Outside a terminal, Alchemy takes `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. Give the token
  only Workers and R2 permissions on that account.
- Always use the same `--stage`: another one is another, empty, Manual Cloud.
- Alchemy's state is in `apps/cloud/.alchemy/`, outside git. Keep it, or deploy again with `--adopt`.
- The Gateway and the bucket are protected: Alchemy refuses a plan that would delete them, and with
  them every space.

## Create a space and pair

```sh
export MANUAL_CLOUD_URL=https://….workers.dev
read -rs MANUAL_OPERATOR_TOKEN && export MANUAL_OPERATOR_TOKEN   # paste it: not in the shell history

pnpm operator create-space "Studio" --project locus=Locus --project "casa=Casa mia"   # prints 7K2M9Q
pnpm operator pair 7K2M9Q                # one code, one tablet, 10 minutes
pnpm operator agent-token 7K2M9Q laptop  # shown once
```

1. In the plugin, enter the Worker's URL, with no path, and the code. Case, spaces and dashes do not
   matter.
2. Give the agent `https://….workers.dev/mcp` and its token, as for
   [any other Manual](../README.md#connect-the-agent).
3. Send the code and the token through a channel you trust, and never both tablets' codes to one person.

| Command                                       | What it does                                               |
| --------------------------------------------- | ---------------------------------------------------------- |
| `spaces`                                      | Lists ids and labels.                                      |
| `update-space <space> <label> --project k=L…` | Replaces the label and the whole project list. Notes stay. |
| `connector-token <space> [name]`              | Issues the space's [connector](CONNECTOR.md) token, once.  |
| `credentials <space>`                         | Lists active tablets, agents and the connector.            |
| `revoke <space> <credential>`                 | Stops one at its next request, and its event streams now.  |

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

The cloud itself wakes nobody. Notes wait in the space's queue, and survive restarts and deploys, until one of
these reads them:

- Any MCP client, when asked to read Manual.
- A T3 thread that the [connector](CONNECTOR.md) woke. It runs next to T3 and fetches the queue over outbound
  HTTPS; the space never learns T3's address, sign-in, projects or thread ids.
- A connected MCP client that asked for [events](EVENTS.md).

## Limits

- Never deployed to Cloudflare: CPU time, memory and latency there are unmeasured. `workerd` on a laptop
  does not enforce the 128 MB per isolate. Measured on one, resvg's WebAssembly memory stays under 50 MB
  for the largest sections, because it draws half a page at a time.
- One request with images runs at a time per space (60 s at most); the others wait. Spaces do not wait
  for each other.
- A section embeds at most 12 MiB of images and 8 million source pixels, against 40 MiB and 16 million
  on a local Manual: one image at the protocol's limit, or three full pages.
- One answer to an agent carries at most 10 MiB of images, or one note whatever its size. `remaining`
  says how many notes are left.
- The wrong-code counter is in memory: it restarts when Cloudflare unloads an idle space. Codes have 40
  random bits and live ten minutes.
- No command deletes a space. Documents can be exported (clean/annotated PDF or ZIP archive) and a
  whole workspace can be backed up and restored into an empty one (including between a local Manual
  and Manual Cloud); see [EXPORT.md](EXPORT.md). Backups are on demand, not scheduled automatically.
- The operator can issue a token for any space, and so read it. Notes are not end-to-end encrypted.

## Develop

```sh
pnpm --filter @manual/cloud test       # workerd on loopback, no account, about half a minute
pnpm --filter @manual/cloud typecheck
```

The tests start `alchemy dev` in an empty environment and a temporary directory: no Cloudflare credential is read,
and nothing is deployed. Bundled third-party code and fonts are in
[apps/cloud/LICENSES.md](../apps/cloud/LICENSES.md).
