import assert from "node:assert/strict";
import { it } from "node:test";
import { Effect, Option, Schema } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import * as Str from "effect/String";
import { createSha256 } from "../src/core/ids.ts";
import { pdfPickerPage, type PdfPickerView } from "../src/files/pdfPicker.ts";
import { syntheticPdf } from "./fixtures/pdfs.ts";
import { startHarness, tool } from "./helpers.ts";

const title = 'Guide <script>" &';

const choose = {
  kind: "choose",
  title,
  revision: 2,
  maxBytes: 50 * 1024 * 1024,
  expiresAt: "2026-12-19T00:02:13.345Z",
} as const;

it("posts one labelled PDF to the current link and shows its actual deadline", () => {
  const { html } = pdfPickerPage(choose);

  assert.match(html, /<form method="post" enctype="multipart\/form-data">/u);
  assert.match(html, /<label for="pdf">Choose PDF<\/label>/u);
  assert.match(
    html,
    /<input id="pdf" type="file" name="file" accept="application\/pdf,.pdf" aria-describedby="limit expiry" required>/u,
  );
  assert.match(html, /<button type="submit">Send<\/button>/u);
  assert.match(html, /My workspace<\/strong> \(private\)/u);
  assert.match(html, /00:02:13 UTC on 2026-12-19/u);
  assert.ok(Str.includes(`datetime="${choose.expiresAt}"`)(html));
  assert.doesNotMatch(html, /\bmultiple\b|\baction=|\bformaction=/u);
});

it("protects the secret link and permits only the exact inline stylesheet on every view", () => {
  const views: ReadonlyArray<PdfPickerView> = [
    choose,
    { kind: "sent", title, revision: 2, pageCount: Option.some(1), byteLength: 90000 },
    { kind: "refused", message: title, retry: true },
    { kind: "refused", message: title, retry: false },
  ];

  for (const view of views) {
    const { html, headers } = pdfPickerPage(view);
    const style = /<style>(.*?)<\/style>/su.exec(html)?.[1];

    assert.ok(style);
    const hash = createSha256().update(style).digest("base64");

    assert.equal(
      headers["Content-Security-Policy"],
      `default-src 'none'; style-src 'sha256-${hash}'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
    );
    assert.equal(headers["Cache-Control"], "no-store");
    assert.equal(headers["Referrer-Policy"], "no-referrer");
    assert.equal(headers["X-Frame-Options"], "DENY");
    assert.equal(headers["X-Content-Type-Options"], "nosniff");
    assert.equal(headers["Cross-Origin-Opener-Policy"], "same-origin");
    assert.match(html, /Guide &lt;script&gt;&quot; &amp;/u);
    assert.doesNotMatch(html, /<script|\bsrc=|\bhref=|url\(/iu);
  }
});

it("renders the route’s refusal verbatim with HTML escaping", () => {
  const message = "A guide named <%PDF- header> is already in your workspace.";
  const { html } = pdfPickerPage({ kind: "refused", message, retry: false });
  assert.match(html, /A guide named &lt;%PDF- header&gt; is already in your workspace\./u);
});

it("explains PDF refusals on the upload page without file format diagnostics", () =>
  Effect.gen(function* () {
    const harness = yield* Effect.acquireRelease(
      Effect.promise(() => startHarness()),
      (h) => Effect.promise(() => h.close()),
    );

    const { data } = yield* Effect.promise(() =>
      tool(harness, "manual_upload_pdf", { title: "Test guide", projectKey: "locus" }),
    );

    const { picker } = yield* Schema.decodeUnknownEffect(
      Schema.Struct({ picker: Schema.Struct({ url: Schema.String }) }),
    )(data);

    for (const [file, status, expected] of [
      ["plain text", 415, /isn&#39;t a PDF/u],
      ["%PDF-1.6", 422, /looks incomplete/u],
      ["", 422, /file is empty/u],
      [
        new Uint8Array(syntheticPdf({ pages: 1, encrypted: true })),
        422,
        /protected by a password/u,
      ],
    ] as const) {
      const form = new FormData();
      form.set("file", new Blob([file], { type: "application/pdf" }), "guide.pdf");

      const response = yield* HttpClient.execute(
        HttpClientRequest.bodyFormData(HttpClientRequest.post(picker.url), form),
      );

      const html = yield* response.text;
      assert.equal(response.status, status);
      assert.match(html, expected);
      assert.doesNotMatch(
        html,
        /bytes|%PDF-|%%EOF|not_a_pdf|pdf_incomplete|pdf_encrypted|pdf_empty/u,
      );
    }
  }).pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer), Effect.runPromise));
