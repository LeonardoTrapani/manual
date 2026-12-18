// A single-use link is a secret. Post to the current URL without copying it into the page,
// load nothing, and allow only this stylesheet by its hash.

import { Option, pipe } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";

import { createSha256 } from "../core/ids.ts";

/** What the page shows: the picker, the file sent, or why it was refused. */
export type PdfPickerView =
  | {
      readonly kind: "choose";
      /** The document the PDF becomes, and its revision when it is the next one of a document. */
      readonly title: string;
      readonly revision: number;
      readonly maxBytes: number;
      readonly expiresAt: string;
    }
  | {
      readonly kind: "sent";
      readonly title: string;
      readonly revision: number;
      readonly pageCount: Option.Option<number>;
      readonly byteLength: number;
    }
  | {
      readonly kind: "refused";
      /** Plain copy selected by error code in the file-link route. */
      readonly message: string;
      /** Whether the same link may be used again. */
      readonly retry: boolean;
    }
  | {
      readonly kind: "unavailable";
      /** Why any link, not only this picker's, can no longer be used: expired, used or unknown. */
      readonly message: string;
    };

const CSS = Str.trim(`
body { margin: 0; padding: clamp(2rem, 9vw, 5rem) 1.25rem; font: 1rem/1.5 system-ui, sans-serif; color: #181818; background: white; }
main { max-width: 27rem; margin: auto; overflow-wrap: anywhere; }
h1 { margin: 0 0 .5rem; font-size: clamp(1.5rem, 5vw, 2rem); line-height: 1.2; letter-spacing: -.03em; }
p { margin: 0 0 1rem; }
.quiet { color: #505050; font-size: .9375rem; }
time { display: inline-block; }
form { margin: 1.75rem 0 1rem; }
.file { display: flex; align-items: center; gap: .75rem; margin-bottom: .5rem; }
input, label, button { cursor: pointer; font: inherit; }
input { min-width: 0; flex: 1; text-overflow: ellipsis; }
input::file-selector-button { display: none; }
label, button { border: 2px solid #181818; border-radius: .4rem; padding: .65rem 1rem; font-weight: 650; }
label:hover { background: #eee; }
button { width: 100%; background: #181818; color: white; }
button:hover { background: #383838; }
.file:focus-within, button:focus-visible { outline: 3px solid #165ac4; outline-offset: 4px; }
@media (max-width: 21rem) {
  .file { flex-direction: column; align-items: stretch; text-align: center; }
  input { flex: auto; width: 100%; }
}
`);

const STYLE_HASH = createSha256().update(CSS).digest("base64");

const CSP = Arr.join(
  [
    "default-src 'none'",
    `style-src 'sha256-${STYLE_HASH}'`,
    "form-action 'self'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ],
  "; ",
);

const escapeHtml = (value: string): string =>
  pipe(
    value,
    Str.replaceAll("&", "&amp;"),
    Str.replaceAll("<", "&lt;"),
    Str.replaceAll(">", "&gt;"),
    Str.replaceAll('"', "&quot;"),
    Str.replaceAll("'", "&#39;"),
  );

const megabytes = (bytes: number) => `${Math.round((bytes / 1024 / 1024) * 10) / 10} MB`;

const bodyOf = (view: PdfPickerView) => {
  switch (view.kind) {
    case "choose":
      return `<h1>Send a PDF to Manual</h1>
<p>To <strong>My workspace</strong> (private)</p>
<p><strong>${escapeHtml(view.title)}</strong> v${view.revision}</p>
<form method="post" enctype="multipart/form-data">
<div class="file">
<label for="pdf">Choose PDF</label>
<input id="pdf" type="file" name="file" accept="application/pdf,.pdf" aria-describedby="limit expiry" required>
</div>
<p class="quiet" id="limit">One PDF up to ${megabytes(view.maxBytes)}.</p>
<button type="submit">Send</button>
</form>
<p class="quiet" id="expiry">One use. Link expires at <time datetime="${escapeHtml(view.expiresAt)}">${escapeHtml(Str.slice(11, 19)(view.expiresAt))} UTC on ${escapeHtml(Str.slice(0, 10)(view.expiresAt))}</time>.</p>`;
    case "sent": {
      const pages = Option.match(view.pageCount, {
        onNone: () => "",
        onSome: (count) => `, ${count} ${count === 1 ? "page" : "pages"}`,
      });

      return `<h1>Sent</h1>
<p><strong>${escapeHtml(view.title)}</strong> v${view.revision} is in My workspace (private).</p>
<p class="quiet">${megabytes(view.byteLength)}${pages}</p>
<p>You can close this page.</p>`;
    }

    case "refused":
      return `<h1>Not sent</h1>
<p>${escapeHtml(view.message)}</p>
<p class="quiet">${view.retry ? "Go back and choose another PDF before the link expires." : "Ask your agent for a new link."}</p>`;

    case "unavailable":
      return `<h1>Link unavailable</h1>
<p>${escapeHtml(view.message)}</p>
<p class="quiet">Ask your agent for a new link.</p>`;
  }
};

/** A dead link's page is about the link, which may have been a download: it names no upload. */
const titleOf = (view: PdfPickerView) =>
  view.kind === "unavailable" ? "Link unavailable" : "Send a PDF to Manual";

/** The page, with the headers that must go with it. */
export const pdfPickerPage = (view: PdfPickerView) => ({
  html: `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${titleOf(view)}</title>
<style>${CSS}</style>
</head>
<body>
<main>
${bodyOf(view)}
</main>
</body>
</html>`,
  headers: {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": CSP,
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
    "Cross-Origin-Opener-Policy": "same-origin",
  },
});
