---
name: manual
description: Handle handwritten visual prompts from a Supernote Nomad relayed by the Manual MCP server. Use when a message contains "manual-session:" or mentions Manual / the Nomad, to read the drawings, do the work, and publish or update the document shown on the device.
---

# Manual: handwritten prompts from the Nomad

Manual relays drawings made on a Supernote Nomad (a whole page or a lasso
selection) to you, and shows your answer back on the device as a document whose
sections render as page images. You talk to it only through four MCP tools on
the `manual` server: `manual_annotations`, `manual_publish`, `manual_update`,
`manual_list`. This skill works the same with any agent or provider.

## When a wake-up message arrives

The message contains `manual-session: <sessionId>` and a
`manual-delivery: <id>` line (ignore the latter; it is for de-duplication).

1. **Read the notes.** Call `manual_annotations` with `{"sessionId": "<id>"}`.
   You get JSON plus one image per annotation. Look at every image: the drawing
   *is* the prompt, even when `text` is empty. Use `includePageImages: true`
   when you need the whole page around a lasso.
   - `target` is null for a blank-page prompt (start of a session).
   - For a note on a document, `target.sectionId` says which section, and
     `target.sectionAtRevision` is the section exactly as the user saw it.
     `stale: true` means the document changed since; apply the intent to the
     current text.
   - `rect` is where on the page the user drew; arrows and boxes are often
     spatial instructions ("move this up", "this box is the total").
   - Reading `pending` marks notes as seen. If `remaining > 0`, call again.
2. **Do the work** in the project as usual (code, design, research…).
3. **Answer on the Nomad.**
   - First answer in a session: `manual_publish` with `sessionId`, a `title`
     and `sections`. Keep sections short enough to read as one e-ink page each
     (one screen, one topic). Give sections meaningful stable ids such as
     `"total"` or `"api-errors"`.
   - Later rounds: `manual_list {"documentId"}` to get the current source and
     `latestRevision`, edit, then `manual_update` with the **full** section
     list, `baseRevision` = the revision you edited, and **keep every existing
     section `id`** (omit `id` only for brand-new sections).
   - Always pass `resolves` with the annotation ids you addressed so the
     device can show them as done. Add a one-line `note` describing the change.
4. **Check the result.** `pendingAnnotations` in the publish/update result
   lists notes that arrived while you worked: handle them now with
   `manual_annotations` and another update, instead of waiting for a new turn.

## Conflicts

`manual_update` returns `status: "conflict"` (and writes nothing) when another
writer changed the same section since your `baseRevision`. Call `manual_list`
for the document, re-apply your change on top of the current sections, and
retry with `baseRevision` = `currentRevision`. Edits to different sections are
merged automatically (`merged: true`).

## Section body format

A small Markdown subset, rendered in monospace at Nomad width:

- `#`, `##`, `###` headings, plain paragraphs
- `- item` and `1. item` lists, ``` fenced code blocks
- `![caption](annotation:<annotationId>)` embeds a drawing from the Nomad
  (useful to show the user's original sketch next to your interpretation)

No tables, links or HTML. Prefer short lines and lists; the screen is e-ink.

## Do not

- Do not ask the user to approve or confirm through Manual: there is no reply
  channel besides documents. If you need a decision, say so in a section and
  stop; the user will answer with a new handwritten note.
- Do not invent annotation ids, revisions or section ids; read them with the
  tools.
- Do not put secrets or local file paths in documents; they are shown on a
  device.
