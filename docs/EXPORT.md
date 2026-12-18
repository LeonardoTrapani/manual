# Export, backup and restore

People own their pages. Any document can leave Manual as a PDF (clean or with handwriting) or as a
self-contained ZIP archive, and an entire workspace can be backed up and restored into an empty one.
The MCP tools and `/v1/files/…` routes are the same on every [Manual Cloud](CLOUD.md) deployment.
A backup made by the Node server before 0.1.0-alpha.2 restores too.

## MCP tools

| Tool             | Arguments                                               | What it returns                                                                                                                                                                                                                                      |
| ---------------- | ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `manual_export`  | `{ documentId, revision?, format: "pdf" \| "archive" }` | Short-lived download link(s) with filenames, descriptions and cached source byte counts. `pdf` returns both `clean` and `annotated` PDFs for `revision` (default latest); `archive` returns a ZIP of every revision (or just `revision` when given). |
| `manual_backup`  | `{}`                                                    | Short-lived download link for a streaming ZIP backup of the whole workspace, with row counts, estimated size, and an upfront warning if the archive exceeds the 100 MB hosted restore upload limit.                                                  |
| `manual_restore` | `{}`                                                    | One-time upload link (`PUT` or `POST`, `application/zip`, up to `100 MB` per request on Cloudflare Free/Pro) accepted only while the workspace is empty (an untouched sample document does not count).                                               |

## PDFs

Manual writes PDF 1.7 directly without external PDF libraries or Typst. (Page and ink fidelity come
first in this alpha, and `typst-ts-web-compiler` 0.7.0 throws `EvalError` at
`new TypstCompilerBuilder` on `workerd` because its JS glue calls `Function`; size and memory are
not the reason.)

- **Lossless images**: non-interlaced grayscale, RGB and indexed PNGs without `tRNS` are embedded
  directly as `/FlateDecode` streams with `/Predictor 15` (zero re-encoding). RGBA, grayscale+alpha,
  `tRNS` and interlaced PNGs are decoded losslessly, split into color + `/SMask` when non-opaque,
  and re-encoded with PNG Up filtering.
- **Nomad sizing and metadata**: every page is `336.96 pt` wide (Nomad's `1404 px` at `300 PPI`)
  with proportional height (`449.28 pt` for `1404×1872`), carrying UTF-16BE `/Title` and revision
  metadata.
- **Searchable text layer**: clean section pages (and full-page captures provably aligned to page 0)
  carry an invisible text layer (`3 Tr`) positioned from `layoutSection`'s exact coordinates using
  Standard-14 `/Courier` fonts with generated `/ToUnicode` CMaps. In a serif document each word is
  stretched to the width it has on the page. Unicode extraction preserves
  accents and `€` while changing zero visible pixels.
- **Annotated PDF**:
  - Sections without notes stay in the file as clean pages.
  - A full-page capture (`kind: "page"`, or a lasso carrying `page`) replaces the clean section page
    inline **only** when it provably covers the full section (`fileKind === "NOTE"`, `page === 0`,
    matching width, height at least the section height) **and** contains the rendered section's dark
    content underneath (verified pixel-wise). Otherwise — including blank/ink-only captures, captures
    of another page, or tall multi-page sections spanning multiple Nomad pages — the full clean
    section page stays in the PDF with its text layer intact, and each capture is appended as a
    captioned page right after it.
  - A lasso without a full-page image is overlaid inline at its `rect` only when the coordinate
    spaces provably match (`fileKind === "NOTE"`, `page === 0`, `page.width === section.width`,
    in-bounds `rect`, matching aspect ratio). Otherwise it is appended on its own captioned page;
    ink is never placed in a guessed position.
  - Multiple notes on the same section all appear, and the section's text is never lost.

## Document archives and workspace backups

- **Document archive** (`manual-document-archive` v1): `document.json`, every revision's
  `source.json`, rendered section PNGs, `clean.pdf`, `annotated.pdf`, every note's `meta.json`,
  original `image.png`, `page.png` (when present), original `ink.json` byte for byte, and a
  `manifest.json` with SHA-256 and byte length per entry.
- **Workspace backup** (`manual-workspace-backup` v1): `manifest.json` first (version, counts,
  SHA-256 and byte size per entry), `data/*.ndjson` tables (`sessions`, `page_bindings`,
  `documents`, `revisions`, `renders`, `prompts`, `blobs`, `reviews`), `ink/<promptId>.json` byte
  for byte, and `blobs/<blobId>.png` streamed one blob at a time.
- **Whole-plan reviews**: submitted reviews are kept in `data/reviews.ndjson`, and each prompt keeps
  its `review_id` and `review_page`, so the agent still reads the review as one set. Each review
  keeps its place in the order reviews were submitted in (`submitted_seq`), which a restore gives
  back exactly; a backup without it restores that order by the times of submission. Reviews still
  being uploaded, their staged pages, and the record of review PDFs (`review_files`, made again on
  demand) are left out. A backup made before reviews existed has neither file nor fields and
  restores as before. Review PDFs are not exports: they are served to the tablet only.
- **No secrets, sign-in state or event logs**: backups never export or restore credentials, tokens,
  pairing codes, passkeys, WebAuthn challenges, recovery keys, browser sessions, OAuth codes, OAuth
  grants, OAuth access/refresh tokens, state of the removed T3 connector and wake-ups, or the event tables
  (`events`, `event_state`, `event_subscriptions`, `event_deliveries`, `event_verifications`,
  including webhook signing secrets). T3 fields in an older backup (`thread_id`, wake-up state) are
  ignored on restore, restoring never emits events for restored notes or revisions,
  and restoring never alters the sign-in or credentials of the target workspace.
- **Validated atomic restore & upload limit**: the streaming ZIP reader checks path safety,
  compression method, CRC-32, Central Directory/EOCD consistency, zip-bomb expansion ratios,
  per-entry and total byte caps (`100 MB` / `100,000,000` bytes compressed upload cap matching
  Cloudflare's Free and Pro incoming request body limit; `200 MiB` uncompressed cap), manifest
  version, 1-to-1 SHA-256 digests, counts, schemas, PNG headers, and foreign keys while staging
  blobs one at a time. `manual_backup` warns upfront if the estimated archive exceeds `100 MB` so
  users learn before trying to restore on hosted Manual Cloud. Nothing becomes visible until one
  final SQLite transaction commits; a failed or interrupted upload cleans up staged data and leaves
  the workspace empty and reusable. Old revisions, notes, statuses, ids and raw ink JSON survive
  byte for byte.

## Download and upload link security

- Links live under `https://<origin>/v1/files/<token>`. Tokens carry 256 random bits (routed by
  workspace suffix), are stored only as SHA-256 digests, and expire after 10
  minutes.
- Every download sends `Content-Disposition: attachment`, `Cache-Control: no-store`,
  `Referrer-Policy: no-referrer`, and `X-Content-Type-Options: nosniff`.
- Links are bound to the issuing static agent credential or OAuth grant. They keep working when an
  OAuth access token is refreshed, and stop working immediately if the credential or OAuth grant is
  revoked. Restore upload links are single-use.
