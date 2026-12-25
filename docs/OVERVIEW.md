# Manual

Review an AI-generated plan on your Supernote Nomad. Circle what you'd change, write in the margin, and tap **Send review**. Your agent returns a new version of the same plan.

**[Set up Manual](NOMAD.md)** · [Self-host](SETUP.md#self-host-on-your-own-cloudflare-account) · [Troubleshooting](SETUP.md#troubleshooting)

## Catch a risky rollout

The plan ships to everyone on day one. Circle **100%** and ask what would stop the rollout.

| Your pen marks                                                                                                      | The revised plan                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| [![Rollout plan annotated with “5% first!” and “when do we stop?”](images/rollout-ink.png)](images/rollout-ink.png) | [![Revised schedule starting with 5% of users and pausing if sync errors exceed 1%](images/rollout-v2.png)](images/rollout-v2.png) |

## Sketch a feature on a wireframe

Bracket part of a recording and write **“loop this bit”**. The revised player shows the selected range and a loop control.

| Your pen marks                                                                                                           | The revised player                                                                                                                |
| ------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| [![An audio player with handwritten brackets around part of the waveform](images/player-ink.png)](images/player-ink.png) | [![Revised wireframe with loop handles, a highlighted waveform and a Loop on button](images/player-v2.png)](images/player-v2.png) |

_These are real Manual page renders with simulated handwriting and scripted revisions. Tap a page to see it full size. Physical Nomad testing is still pending._

## Try it

1. **Connect** Manual to your agent as a remote MCP server and ask: "Help me set up Manual." The [setup guide](NOMAD.md) covers signing in, the plugin and pairing.
2. **On your computer**, ask your agent to put a PDF on Manual: one you have, or one it writes for you.
3. **On the Nomad**, tap **Plugins > Open latest** on alpha.5 or alpha.4 or **Plugins → Manual → Open ›** on alpha.3. Write on the PDF and tap **Plugins > Send review**. On alpha.5, **Plugins > Manual** lists every document, newest first, with its review status.
4. **Back in chat**, ask the agent: "Read my notes and revise it." Use **Open latest** again for v2, or tap **Open ›** beside its title in Manual. Your old ink stays on v1.

On alpha.5, use **Plugins > Manual > ••• > Earlier versions** to reopen v1 or a section note,
**Plugins > Manual > ••• > Send this page** for one PDF page and **Plugins > Manual > ••• > Device**
to switch workspaces. Updating from alpha.4 or alpha.3 is optional.

Any MCP client that can read images works, T3 Code included. After the one-time plugin copy, reviews need no Drive sync. To have a note wake an agent without a chat message, use [MCP Events](EVENTS.md) where the server offers them.

[Setup guide](NOMAD.md) · [Plugin](../plugin/README.md) · [Agent skill](../skills/manual/SKILL.md) · [Device protocol](PROTOCOL.md)

<details>
<summary><strong>Technical reference</strong> · Architecture, MCP tools, code layout and development</summary>

```
Nomad plugin ──HTTPS──▶ Manual on Cloudflare (Worker + one Durable Object per workspace, R2)
     ▲  GET section PNGs, statuses              │
     └──────────────────────────────────────────│
                                                ▼
                 agent (any MCP client) ◀── MCP /mcp: annotations (images), publish, update, list
```

1. Draw on a notebook page and tap **Send review** (**Send** on alpha.3), or select part of it and tap **Lasso › Send**.
2. Manual stores the image durably. The note waits until an MCP client reads it; a client that asked
   for [events](EVENTS.md) hears about it at once.
3. The agent reads the drawing through Manual's MCP tools, does the work and publishes a document.
   Each section renders as a Nomad-width PNG.
4. Write on a section (e.g. an arrow: "move Total to the top") and send it: the agent sees the note,
   the section as you saw it and the image, and publishes the next revision. Repeat as often as you
   like.

Answers are documents of sections; a section can carry an editable vector **figure** (rectangles,
ellipses, lines, arrows, text) next to its text, so a wireframe can come back as a drawing the agent
keeps editing.

Components in this repo: the portable core (TypeScript, Effect), Manual Cloud on Cloudflare with its
[Alchemy](https://alchemy.run) stack ([CLOUD.md](CLOUD.md)), the portable `manual` agent skill
([skills/manual/SKILL.md](../skills/manual/SKILL.md), also served by `/mcp` through the MCP Skills
extension as `skill://manual/SKILL.md`), the device protocol ([PROTOCOL.md](PROTOCOL.md)),
the Supernote Nomad plugin ([plugin/README.md](../plugin/README.md)) and a simulated Supernote
(`packages/supernote-simulator`).

## Where Manual runs

| Setup                                                                 | Where it runs                                        | Who picks up a note               |
| --------------------------------------------------------------------- | ---------------------------------------------------- | --------------------------------- |
| [Hosted alpha](NOMAD.md)                                              | Manual Cloud, run for you (Google sign-in, limited)  | Any MCP client, over public HTTPS |
| [Your own account](SETUP.md#self-host-on-your-own-cloudflare-account) | Manual Cloud on your Cloudflare account, your domain | Any MCP client, over public HTTPS |

Both can serve several MCP clients at once. A client that stays connected can ask for
[events](EVENTS.md) instead of polling. The Node server, its Docker image and the T3 wake-ups were
removed in 0.1.0-alpha.2 ([moving from an older version](SETUP.md#moving-from-an-older-version)).

## Working over several rounds

Nothing wakes the client unless it asked for events, so you do: "read my notes on Manual and answer
there".

1. `manual_list` shows the sessions with unread notes; `manual_annotations {sessionId}` returns
   them with their images and marks them seen.
2. `manual_publish {sessionId, title, sections, resolves}` answers as a document (revision 1).
3. You write on that document and send it. The note joins the same session, with the section as
   you saw it.
4. Ask the client again: `manual_annotations`, then
   `manual_update {documentId, baseRevision, sections, resolves}` for the next revision.

The session lives in Manual, not in the client: any later conversation, or another client, can pick
it up. On the Nomad such a note shows **Sent**, then **Seen by agent** once read. In **Recent sends**, a plan review
shows **Sent**, then **Read by agent**. To start from the computer, call `manual_publish` with `projectKey`
alone.

## MCP tools (agent side)

`POST /mcp` with an OAuth access token or `Authorization: Bearer mnl_agt_…` (Streamable HTTP, JSON
responses, stateless; `GET /mcp` returns 405 unless the client opted in to the
[inbox stream](EVENTS.md#opt-in-inbox-stream-manual-events-inbox)). Protocol versions `2025-11-25`,
`2025-06-18` and `2025-03-26` through `initialize`; every request stands alone, with no
`Mcp-Session-Id`. Protocol `2026-07-28` too, with no `initialize` (`src/mcp/modern.ts`): a request
naming it in `params._meta` and `MCP-Protocol-Version` gets `server/discover`, the tools and the
`manual` skill, never a session or the inbox; a header that does not mirror the body is 400 `-32020`,
another version 400 `-32022`, another method 404 `-32601`.

The endpoint is Manual's own on purpose. Effect's stateless HTTP transport
(`McpServer.layerHttpRequestScoped`) accepts only protocols it marks stateless,
and it marks every 2025 version stateful (`StatefulRuntimeDescriptor` in
`effect/ai/McpProtocol`). Moving to it would drop the clients that speak those
versions today, or add sessions that a restart loses.

| tool                                               | purpose                                                                                                                                                                                                                |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `manual_annotations`                               | pending, unresolved or all notes with their PNGs as MCP image content, position, page context, ink, and the targeted section (figure included) as the user saw it; marks unread ones seen                              |
| `manual_read_pages`                                | images of any pages (1-based, at most 4 a call) of one revision of an uploaded PDF, as uploaded and without ink, each after a `Page N of M · "Title" vR` line; drawn by PDFium, cached, read-only (marks nothing seen) |
| `manual_publish`                                   | new document (revision 1) from sections `{id?, title, body, figure?}`, for a session (`sessionId`) or a new session in an allowlisted project (`projectKey`). A `threadId` is refused (`thread_binding_removed`)       |
| `manual_update`                                    | next revision from the full section list + `baseRevision`; section-level three-way merge (figures included), conflicts returned without writing; `resolves` marks notes done; reports notes that arrived meanwhile     |
| `manual_list`                                      | allowlisted projects, sessions → documents → revisions, annotation status per section, editable source of any revision                                                                                                 |
| `manual_setup`                                     | the workspace's setup state and the next step ([SETUP.md](SETUP.md))                                                                                                                                                   |
| `manual_export`, `manual_backup`, `manual_restore` | PDFs, archives, whole-workspace backup and restore ([EXPORT.md](EXPORT.md))                                                                                                                                            |

### Typefaces

`manual_publish` takes an optional `typeface` for the whole document: `"mono"` (the default) or
`"serif"`, for long prose. It is stored with the document's source, so revisions, archives and
backups keep it, and an update that names another one is refused (`typeface_immutable`).

A serif page is set in [Source Serif 4](../src/render/fonts/source-serif-4/SOURCE.md), with a text
column beside a margin to write in. Code, and any character the serif lacks, is in DejaVu Sans Mono.
Both fonts are bundled, so the tests' native renderer and the Worker's WebAssembly one break the
lines in the same places. The measurements are in `src/render/serif.ts`. The
glyph widths in `src/render/serifMetrics.json` come from the fonts: run `pnpm fonts:widths` after
changing one.

### Figures

`figure: {width ≤ 1260, height ≤ 1600, caption?, shapes[≤ 200]}` with shapes
`rect`, `ellipse`, `line` (optional arrowheads) and single-line `text`, painted
`black`/`gray`/`white`/`none`. Every key and value is validated (closed set,
finite in-bounds numbers, no control characters); there is no SVG, image, file
or URL input, and the renderer only emits its own markup. Figures are stored in
the revision source, returned by `manual_list`/`manual_annotations`, merged
per section, shown in the device revision view and rendered into the section
PNG.

Rendering is budgeted before rasterising: at most 9360 px tall (five Nomad
pages; longer sections are cut with a visible notice), at most 4 embedded
note images per section (repeated references included; more are refused at
publish time), 16 M decoded source pixels of embedded images per section, and
embedded images scaled to at most 3744 px tall.

## Code layout

| Module                          | Role                                                                                | Runs on       |
| ------------------------------- | ----------------------------------------------------------------------------------- | ------------- |
| `src/core/`                     | Store, document merge, ids; the space's SQL schema (`migrations/`)                  | Any runtime\* |
| `src/protocol/`, `src/api/`     | Device protocol, and the HTTP handler over Web `Request`/`Response`                 | Any runtime\* |
| `src/mcp/`                      | The MCP endpoint, its tools and events                                              | Any runtime\* |
| `src/files/`                    | Export, backup and restore                                                          | Any runtime\* |
| `src/render/`                   | Section layout and the `Rasterizer` port                                            | Any runtime   |
| `src/cloudflare/`               | Image bytes in R2 and the space's alarm                                             | Worker        |
| `apps/cloud/`                   | Manual Cloud: gateway, spaces, renderer, operator commands and their Alchemy stack  | Worker        |
| `test/fixtures/node/`           | The core over `node:http`, `node:sqlite` and native resvg, in the test process only | Node (tests)  |
| `packages/supernote-simulator/` | A simulated Supernote that drives the real plugin against `workerd`                 | Node (tests)  |

\* No socket, file or native module. One Node built-in is left: `src/core/ids.ts` and
`src/core/document.ts` use `node:crypto` (random ids, SHA-256), so a Worker needs the `nodejs_compat`
flag. `test/cloudflare.test.ts` fails if another one, or a native module, gets in.

[Manual Cloud](CLOUD.md) runs the handler, store and MCP endpoint in a Durable Object, with SQL on
the object's own storage (`src/core/sql.ts`, migrated by `Cloudflare.SqlMigrations`), image bytes in R2
(`src/cloudflare/r2Blobs.ts`) and a rasterizer in WebAssembly. `bin/manual.js` only says that the Node server was removed and where to go.

## Develop

Managed with [Vite+](https://viteplus.dev) (`vp`) and pnpm 12 (`devEngines`), with dependencies at exact
versions from the catalog in `pnpm-workspace.yaml`. The root package is the portable core and its
tests, `apps/cloud` is Manual Cloud; other `apps/*` and `packages/*` packages join the workspace and
extend `tsconfig.base.json`. The plugin (`plugin/`) stays a separate pnpm project with its own lockfile.

```sh
pnpm install          # also installs the git hooks (vp config)
pnpm --dir plugin install --frozen-lockfile  # React Native types for lint and plugin checks
pnpm ready            # format check, lint ratchet, tsrs type check, tests, knip
pnpm plugin:check     # plugin typecheck, native build (JDK 21), tests, .snplg package and verify
pnpm simulate         # the simulated Supernote against workerd
```

| Command            | What it does                                                                                  |
| ------------------ | --------------------------------------------------------------------------------------------- |
| `pnpm typecheck`   | `effect-tsgo tsrs --noEmit`: tsrs with the Effect language service (`tsconfig.effect.json`).  |
| `pnpm lint`        | The lint ratchet (`tools/lint-ratchet`): the full config on new code, existing debt reported. |
| `pnpm lint:strict` | The full config on every file, no comparison: the whole debt.                                 |
| `pnpm integrity`   | Fails a change that weakens its own checks (disables, skipped tests, lowered rules).          |
| `pnpm knip`        | Unused files, exports and dependencies.                                                       |
| `vp fmt`           | Format (oxfmt). `skills/manual/SKILL.md` is excluded: it is copied byte for byte.             |

Lint is [Oxlint](https://oxc.rs) through `effect-tsgo --tsrs-lint`, type-aware on tsrs, with the
[anti-slop](https://github.com/K-Mistele/anti-slop) rules vendored in `tools/oxlint/anti-slop` (see its
`UPSTREAM.md`; no rule calls the network). The Effect rule families cover the server, its tests and
scripts, and every `apps/*` and `packages/*`; the plugin and `tools/` get every other rule.

### The lint ratchet

Existing code still breaks many rules (see `pnpm lint:strict`), so `pnpm lint` compares instead of
failing on all of it. It lints the change and each reference commit with the change's own config, maps
every error through `git diff`, and fails on any error that a reference does not have, identical, on the
same unchanged line. New files, new or changed lines and rules that are clean today get the full config;
there is no baseline file and no disable comment.

At bootstrap (`7f8673c`, Node 24.24 with both installs), strict lint reported 2,064 errors and 309 warnings.
Of those errors, 1,830 were in the server, scripts and tests and 234 in the plugin. These counts describe
the initial measurement. The gate compares individual diagnostics and accepts no new errors.

- Reference: the merge base with the target branch (`LINT_RATCHET_TARGET`, `BASE` in CI, else
  `origin/HEAD`, `origin/main`, `main`) once it has `oxlint.config.ts`. Until then (bootstrap), the first
  commit after that merge base that adds it. With neither it exits 2; it never compares HEAD with itself
  unless HEAD is that bootstrap commit, and says so.
- Also, every error must be in the previous push (`LINT_RATCHET_PREVIOUS` in CI, the branch's push or
  upstream ref locally) when the branch tip descends from it on the same merge base, and in HEAD for the pre-commit
  hook (`--staged`, which lints the index, not the working tree). So a fixed line cannot regress.
- Fails closed (exit 2) when git or the lint fails, prints no report, exceeds `LINT_RATCHET_TIMEOUT_MS`
  (default 5 minutes; the whole process group is killed) or history is missing (shallow clones).
- Each tree is linted once. The result is kept for two weeks in the shared git directory
  (`git rev-parse --git-common-dir`, `lint-ratchet/`), under a hash of the tree, the lint config, the
  installed packages and the Node version. So a commit lints its index only, and pushing a clean,
  committed tree lints nothing. The lint of a working tree itself is never stored. Delete the
  directory to start over.
- `pnpm integrity` uses the same reference.

Hooks (`.vite-hooks`): pre-commit formats staged files and then checks the index; pre-push runs
the ratchet and integrity.

## Tests

```sh
pnpm typecheck
pnpm test
```

All tests use synthetic data in temporary directories; no account, network service or device is
touched, and nothing is deployed. The root tests run the core in the test process
(`test/fixtures/node/`); `pnpm ready` also runs Manual Cloud's tests, which start the stack in
`workerd` on loopback ([CLOUD.md](CLOUD.md#develop)).

On `workerd` (`apps/cloud/test/`):

- `cloud.test.ts`: a tablet and the official MCP client end to end, publish → ink → v2, across a restart.
- `isolation.test.ts`: spaces, roles and devices kept apart; pairing, revocation and the pairing lock.
- `oauth.test.ts`, `browser.test.ts`, `hardening/*.test.ts`: Google sign-in (mock Google), MCP OAuth 2.1,
  consent, revocation and the sign-up cap.
- `events.test.ts`, `webhook-events.test.ts`: event subscriptions, from a note to the subscriber.
- `reviews.test.ts`: the native review PDF, a whole-plan review and its replay.
- `files.test.ts`, `space-restore.test.ts`: export, backup and restore.
- `onboarding.test.ts`, `operator.test.ts`, `gateway.test.ts`: setup, the operator's commands, public
  pages, and the `410` for the removed connector.

In the test process (`test/`):

- `flow.test.ts`, `figure-flow.test.ts`: the end-to-end scenario with real PNGs: a hand-drawn
  wireframe, the agent's document, a lasso arrow, the next revision; stale notes and merges.
- `generic-mcp.test.ts`: the official MCP SDK client over several rounds, and the error for an old
  `threadId`.
- `security.test.ts`: separate device and agent tokens, revocation, pairing, project allowlist,
  upload limits.
- `files.test.ts`, `review-backup.test.ts`, `restore-safety.test.ts`: PDFs, archives, backups across
  versions (one with T3 fields), and refused restores.
- `cloudflare.test.ts`, `r2Blobs.test.ts`: the core over Durable-Object-shaped storage and R2.
- `mcp-events.test.ts`, `webhook-events.test.ts`, `event-egress.test.ts`: events.
- `skills.test.ts`: the `manual` skill over MCP (`skills/list`, `skills/get`, `resources/read`),
  byte for byte the repository's SKILL.md, and the same clients as before for the rest.
- `mcp-modern.test.ts`: protocol `2026-07-28` next to the legacy handshake (also on workerd).
- `cli.test.ts`: the message of the removed `manual` command, and the skill's frontmatter.

Export the synthetic scenario's inputs and the real renders of both revisions (plus measurements)
for a visual check:

```sh
pnpm proof /tmp/manual-proof   # input-*.png, locus-rev1-screen.png, locus-rev2-screen.png, proof.json
```

Plugin tests (`plugin/`): unit tests, DOC ink PNG pixel compositing, Java path/origin guards,
end-to-end tests against the core in the test process, and `.snplg` packaging (see
[plugin/README.md](../plugin/README.md)).

CI (`.github/workflows/ci.yml`) runs `pnpm ready` and `pnpm integrity` on Ubuntu (the ratchet's debt
goes to the step summary, and `pnpm lint:strict` runs as a non-blocking report), the plugin on Ubuntu
and macOS, and the simulator against `workerd`.

## Limits (v1)

- Inside a workspace, every paired device can read every session and document.
- The plugin polls; there is no push to the device.
- Nothing wakes an agent except [events](EVENTS.md): otherwise ask your MCP client to read Manual.
- Uploads are PNG only (10 MB per image, 24 MB per request).
- Rendering defaults to monospace with a small Markdown subset (no tables or links).
- More limits of Manual Cloud: [CLOUD.md](CLOUD.md#limits).

</details>
