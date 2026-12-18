// The page a pdf-upload link shows in a browser: one file input and a Send button that posts the PDF
// back to the same link. A placeholder until the designed page replaces it: no script at all, a
// stylesheet allowed by its hash only, nothing loaded from anywhere, and no referrer that could carry
// the link's secret elsewhere.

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
      readonly message: string;
      /** Whether the same link may be used again. */
      readonly retry: boolean;
    };

const CSS = Str.trim(`
:root { color-scheme: light dark; }
body { margin: 0; padding: 3rem 1.25rem; font: 1rem/1.5 system-ui, sans-serif; }
main { max-width: 28rem; margin: auto; }
h1 { font: 500 1.75rem/1.15 Georgia, serif; margin: 0 0 .75rem; }
p { margin: 0 0 1rem; }
form { display: grid; gap: 1rem; }
input, button { font: inherit; }
button { padding: .75rem 1rem; font-weight: 600; cursor: pointer; }
.quiet { opacity: .75; font-size: .9375rem; }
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
<p>It becomes <strong>${escapeHtml(view.title)}</strong> v${view.revision} in your private workspace.</p>
<form method="post" enctype="multipart/form-data">
<input type="file" name="file" accept="application/pdf,.pdf" required>
<button type="submit">Send</button>
</form>
<p class="quiet">One PDF up to ${megabytes(view.maxBytes)}. This link works once, until ${escapeHtml(view.expiresAt)}.</p>`;
    case "sent": {
      const pages = Option.match(view.pageCount, {
        onNone: () => "",
        onSome: (count) => `, ${count} pages`,
      });

      return `<h1>Sent</h1>
<p><strong>${escapeHtml(view.title)}</strong> v${view.revision} is in your workspace (${megabytes(view.byteLength)}${pages}). You can close this page.</p>`;
    }

    case "refused":
      return `<h1>Not sent</h1>
<p>${escapeHtml(view.message)}</p>
<p class="quiet">${view.retry ? "Go back and choose another file: this link still works until it expires." : "Ask your agent for a new link."}</p>`;
  }
};

/** The page, with the headers that must go with it. */
export const pdfPickerPage = (view: PdfPickerView) => ({
  html: `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Send a PDF to Manual</title>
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
