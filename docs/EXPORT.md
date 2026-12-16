# Export, backup and restore

People own their pages. Any document can leave Manual as a PDF (clean or with handwriting) or as a
self-contained ZIP archive, and an entire workspace can be backed up and restored into an empty one.
The same MCP tools and `/v1/files/…` routes work on both [Manual Cloud](CLOUD.md) and a local
Manual.

## MCP tools

| Tool             | Arguments                                               | What it returns                                                                                                                                                                                                                                      |
| ---------------- | ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `manual_export`  | `{ documentId, revision?, format: "pdf" \| "archive" }` | Short-lived download link(s) with filenames, descriptions and cached source byte counts. `pdf` returns both `clean` and `annotated` PDFs for `revision` (default latest); `archive` returns a ZIP of every revision (or just `revision` when given). |
| `manual_backup`  | `{}`                                                    | Short-lived download link for a streaming ZIP backup of the whole workspace, with row counts and estimated size.                                                                                                                                     |
| `manual_restore` | `{}`                                                    | One-time upload link (`PUT` or `POST`, `application/zip`) accepted only while the workspace is empty (an untouched sample document does not count).                                                                                                  |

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
  Standard-14 `/Courier` fonts with generated `/ToUnicode` CMaps. Unicode extraction preserves
  accents and `€` while changing zero visible pixels.
- **Annotated PDF**:
  - Sections without notes stay in the file as clean pages.
  - Notes that carry a full-page capture (`kind: "page"`, or a lasso with `page`) appear inline
    using that full-page image.
  - A lasso without a full-page image is overlaid inline at its `rect` only when the coordinate
    spaces provably match (`fileKind === "NOTE"`, `page === 0`, `page.width === section.width`,
    in-bounds `rect`, matching aspect ratio). Otherwise it is appended on its own captioned page;
    ink is never placed in a guessed position.
  - Multiple notes on the same section all appear.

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
  its `review_id` and `review_page`, so the agent still reads the review as one set. Reviews still
  being uploaded, their staged pages, and the record of review PDFs (`review_files`, made again on
  demand) are left out. A backup made before reviews existed has neither file nor fields and
  restores as before. Review PDFs are not exports: they are served to the tablet only.
- **No secrets or event logs**: backups never export or restore credentials, tokens, pairing codes,
  connector state, delivery queues, recovery keys, or the event tables (`events`, `event_state`,
  `event_subscriptions`, `event_deliveries`, `event_verifications`, including webhook signing
  secrets). Host-specific session bindings (`thread_id`, connector ownership) are cleared on
  restore, and restoring never emits events for restored notes or revisions.
- **Validated atomic restore**: the streaming ZIP reader checks path safety, compression method,
  CRC-32, Central Directory/EOCD consistency, zip-bomb expansion ratios, per-entry and total byte
  caps (`512 MiB` max), manifest version, 1-to-1 SHA-256 digests, counts, schemas, PNG headers, and
  foreign keys while staging blobs one at a time. Nothing becomes visible until one final SQLite
  transaction commits; a failed or interrupted upload cleans up staged data and leaves the workspace
  empty and reusable. Old revisions, notes, statuses, ids and raw ink JSON survive byte for byte.

## Download and upload link security

- Links live under `/v1/files/<token>` (`https://` on Manual Cloud). Tokens carry 256 random bits
  (routed by workspace suffix in Cloud), are stored only as SHA-256 digests, and expire after 10
  minutes.
- Every download sends `Content-Disposition: attachment`, `Cache-Control: no-store`,
  `Referrer-Policy: no-referrer`, and `X-Content-Type-Options: nosniff`.
- Links are bound to the agent credential that created them and stop working immediately if that
  credential is revoked. Restore upload links are single-use.
