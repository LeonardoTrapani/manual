import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { NodeServices } from "@effect/platform-node";
import { Effect, Exit, Layer, Option, pipe, Predicate, Ref, Schema, Scope } from "effect";
import * as Arr from "effect/Array";
import {
  Cookies,
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  type HttpMethod,
} from "effect/http";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { randomBase64Url, sha256Base64Url } from "manual/src/core/ids.ts";
import { jsonText } from "manual/src/core/json.ts";
import { HOSTED_RESTORE_UPLOAD_BYTES } from "manual/src/files/backup.ts";
import { NOMAD_WIDTH_PT } from "manual/src/files/pdf.ts";
import { maxPixelDiffAgainstPng, readPdfIndependent } from "manual/test/fixtures/pdfRead.ts";
import { Canvas, locusWireframePng, moveTotalUpArrowPng } from "manual/test/fixtures/synth.ts";
import { readZipIndependent } from "manual/test/fixtures/zipRead.ts";

import {
  call,
  decoded,
  deviceGet,
  mcpClient,
  operator,
  pageNote,
  pair,
  Paired,
  pairingCode,
  provisioned,
  sendNote,
} from "./fixtures/clients.ts";
import {
  createSoftwareAuthenticator,
  type SoftwareAuthenticator,
} from "./fixtures/softwareAuthenticator.ts";
import { runningStack, stateDirectory } from "./fixtures/stack.ts";

const UNICODE_ENGLISH_SECTION = {
  id: "budget",
  title: "Café résumé & naïve façade",
  body: "The café résumé lists a naïve façade repair for 5 € — Zürich to Montréal, déjà vu.",
};

const PromptSent = Schema.Struct({
  prompt: Schema.Struct({ id: Schema.String, sessionId: Schema.String }),
});

const Published = Schema.Struct({ documentId: Schema.String, revision: Schema.Finite });

const ExportPdfResult = Schema.Struct({
  documentId: Schema.String,
  revision: Schema.Finite,
  format: Schema.Literal("pdf"),
  sections: Schema.Finite,
  notesOnRevision: Schema.Finite,
  expiresAt: Schema.String,
  files: Schema.Struct({
    clean: Schema.Struct({ url: Schema.String, filename: Schema.String }),
    annotated: Schema.Struct({ url: Schema.String, filename: Schema.String }),
  }),
});

const ExportArchiveResult = Schema.Struct({
  documentId: Schema.String,
  revisions: Schema.Array(Schema.Finite),
  format: Schema.Literal("archive"),
  file: Schema.Struct({ url: Schema.String, filename: Schema.String }),
});

const BackupResult = Schema.Struct({
  format: Schema.Literal("manual-workspace-backup"),
  version: Schema.Literal(1),
  restoreUploadLimitBytes: Schema.Finite,
  exceedsRestoreUploadLimit: Schema.Boolean,
  counts: Schema.Struct({
    documents: Schema.Finite,
    revisions: Schema.Finite,
    prompts: Schema.Finite,
    blobs: Schema.Finite,
    ink: Schema.Finite,
  }),
  file: Schema.Struct({ url: Schema.String, filename: Schema.String }),
});

const RestoreLinkResult = Schema.Struct({
  oneTime: Schema.Literal(true),
  upload: Schema.Struct({
    url: Schema.String,
    method: Schema.Literal("PUT"),
    maxBytes: Schema.Finite,
  }),
});

const RestoreErrorResult = Schema.Struct({ error: Schema.String });

const TokenIssued = Schema.Struct({ id: Schema.String, token: Schema.String });

const DocumentDetail = Schema.Struct({
  document: Schema.Struct({
    id: Schema.String,
    title: Schema.String,
    latestRevision: Schema.Finite,
    revisions: Schema.Array(Schema.Struct({ revision: Schema.Finite })),
  }),
});

const PromptDetail = Schema.Struct({
  prompt: Schema.Struct({
    id: Schema.String,
    status: Schema.String,
    resolvedRevision: Schema.NullOr(Schema.Finite),
  }),
});

const ListResult = Schema.Struct({
  projects: Schema.Array(Schema.Struct({ key: Schema.String, label: Schema.String })),
});

const InviteCreated = Schema.Struct({
  invite: Schema.Struct({ id: Schema.String, code: Schema.String }),
});

const RegisteredClient = Schema.Struct({ client_id: Schema.String });

const RegisterOptionsPayload = Schema.Struct({
  challengeId: Schema.String,
  options: Schema.Struct({
    challenge: Schema.String,
    rp: Schema.Struct({ id: Schema.optionalKey(Schema.String) }),
    user: Schema.Struct({ id: Schema.String }),
  }),
});

const OAuthTokenPayload = Schema.Struct({
  access_token: Schema.String,
  refresh_token: Schema.String,
});

const manualPlatform = Layer.merge(
  NodeServices.layer,
  FetchHttpClient.layer.pipe(
    Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { redirect: "manual" })),
  ),
);

const runManual = <A, E>(
  program: Effect.Effect<A, E, Scope.Scope | HttpClient.HttpClient | NodeServices.NodeServices>,
) => program.pipe(Effect.scoped, Effect.provide(manualPlatform), Effect.runPromise);

const swapSpaceSuffix = (linkUrl: string, otherSpace: string): string => {
  const url = new URL(linkUrl);
  const parts = Str.split(".")(url.pathname);
  const head = Arr.join(parts.slice(0, -1), ".");

  url.pathname = `${head}.${otherSpace}`;

  return url.toString();
};

const httpGet = (url: string) =>
  Effect.gen(function* () {
    const response = yield* HttpClient.execute(HttpClientRequest.get(url));
    const buffer = yield* response.arrayBuffer;

    return {
      status: response.status,
      headers: response.headers,
      bytes: new Uint8Array(buffer),
    };
  });

const httpPutBytes = (url: string, body: Uint8Array) =>
  Effect.gen(function* () {
    const req = HttpClientRequest.bodyUint8Array(
      HttpClientRequest.put(url),
      body,
      "application/zip",
    );

    const response = yield* HttpClient.execute(req);
    const buffer = yield* response.arrayBuffer;

    return {
      status: response.status,
      headers: response.headers,
      bytes: new Uint8Array(buffer),
    };
  });

const manualHttp = (
  url: string,
  options: {
    readonly method?: HttpMethod.HttpMethod;
    readonly headers?: Readonly<Record<string, string>>;
    readonly body?: string;
  } = {},
) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    let req = HttpClientRequest.make(options.method ?? "GET")(url);

    if (options.headers !== undefined) req = HttpClientRequest.setHeaders(req, options.headers);

    if (options.body !== undefined) req = HttpClientRequest.bodyText(req, options.body);

    const res = yield* client.execute(req);
    const text = yield* res.text;
    const headers = new Headers();

    for (const [k, v] of Rec.toEntries(res.headers)) {
      if (Predicate.isString(v)) headers.set(k, v);
    }

    const rawCookies = Cookies.toSetCookieHeaders(res.cookies);

    headers.delete("set-cookie");
    Arr.forEach(rawCookies, (line) => {
      headers.append("set-cookie", line);
    });

    return { status: res.status, headers, text };
  });

const makeBrowserJar = Effect.gen(function* () {
  const store = yield* Ref.make<ReadonlyMap<string, string>>(new Map());

  const capture = (headers: Headers) =>
    Ref.update(store, (current) => {
      const next = new Map(current);

      for (const line of headers.getSetCookie()) {
        const [pairPart = ""] = Str.split(";")(line);
        const idx = Str.indexOf("=")(pairPart);

        if (Option.isNone(idx) || idx.value <= 0) continue;

        const name = Str.trim(Str.takeLeft(pairPart, idx.value));
        const value = Str.trim(Str.slice(idx.value + 1)(pairPart));

        if (value === "" || /Max-Age=0/iu.test(line)) next.delete(name);
        else next.set(name, value);
      }

      return next;
    });

  const send = (
    url: string,
    options: {
      readonly method?: HttpMethod.HttpMethod;
      readonly headers?: Readonly<Record<string, string>>;
      readonly body?: string;
    } = {},
  ) =>
    Effect.gen(function* () {
      const cookies = yield* Ref.get(store);

      const cookieHeader = Arr.join(
        Arr.map([...cookies.entries()], ([k, v]) => `${k}=${v}`),
        "; ",
      );

      const baseHeaders = options.headers ?? {};

      const headers: Readonly<Record<string, string>> =
        cookieHeader === "" ? baseHeaders : { ...baseHeaders, Cookie: cookieHeader };

      const answer = yield* manualHttp(url, { ...options, headers });

      yield* capture(answer.headers);

      return answer;
    });

  return { send };
});

const extractInput = (html: string, name: string): string => {
  const re = new RegExp(
    `name="${name}"[^>]*value="([^"]*)"|value="([^"]*)"[^>]*name="${name}"`,
    "u",
  );

  const m = re.exec(html);
  const raw = m?.[1] ?? m?.[2] ?? "";

  return pipe(raw, Str.replaceAll("&amp;", "&"), Str.replaceAll("&quot;", '"'));
};

const extractRecoveryKey = (html: string): string =>
  /data-recovery-key="([^"]+)"/u.exec(html)?.[1] ?? "";

const extractWorkspaceId = (html: string): string =>
  Str.trim(/id="workspace-id"[^>]*>([^<]+)</u.exec(html)?.[1] ?? "");

/**
 * Provisions a real passkey workspace through `/create` + OAuth 2.1 DCR + `/authorize` + `/token`
 * on live `workerd`, returning its workspace id, recovery key, client_id, access token, refresh
 * token, and paired device token.
 */
const signInOAuthWorkspace = (baseUrl: string, label: string) =>
  Effect.gen(function* () {
    const invAns = yield* operator(baseUrl, "POST", "/invites", { label });
    const { invite } = yield* decoded(invAns, InviteCreated);
    const jar = yield* makeBrowserJar;
    const authenticator: SoftwareAuthenticator = createSoftwareAuthenticator();
    const redirectUri = "http://127.0.0.1:44123/cb";

    const regBody = yield* jsonText({
      client_name: `OAuth Client (${label})`,
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    });

    const regRes = yield* manualHttp(`${baseUrl}/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: regBody,
    });

    assert.equal(regRes.status, 201);

    const { client_id: clientId } = yield* Schema.decodeEffect(
      Schema.fromJsonString(RegisteredClient),
    )(regRes.text);

    const createPage = yield* jar.send(`${baseUrl}/create`);

    assert.equal(createPage.status, 200);
    const csrf = extractInput(createPage.text, "csrf");
    const optBody = yield* jsonText({ invite: invite.code, label });

    const optRes = yield* jar.send(`${baseUrl}/auth/passkey/register/options`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf, Origin: baseUrl },
      body: optBody,
    });

    assert.equal(optRes.status, 200);

    const optJson = yield* Schema.decodeEffect(Schema.fromJsonString(RegisterOptionsPayload))(
      optRes.text,
    );

    const credentialJson = yield* authenticator.create(optJson.options, { origin: baseUrl });

    const completeForm = new URLSearchParams({
      csrf,
      invite: invite.code,
      label,
      challengeId: optJson.challengeId,
      credential: credentialJson,
      returnTo: "/",
    });

    const completeRes = yield* jar.send(`${baseUrl}/create/complete`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: baseUrl },
      body: completeForm.toString(),
    });

    assert.equal(completeRes.status, 200);
    const spaceId = extractWorkspaceId(completeRes.text);
    const recoveryKey = extractRecoveryKey(completeRes.text);

    assert.ok(Str.startsWith("mnl_rec_")(recoveryKey));

    const verifier = randomBase64Url(48);
    const challenge = sha256Base64Url(verifier);
    const state = randomBase64Url(16);

    const authUrl = new URL(`${baseUrl}/authorize`);

    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", clientId);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("code_challenge", challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("resource", `${baseUrl}/mcp`);
    authUrl.searchParams.set("state", state);

    const consentPage = yield* jar.send(authUrl.toString());

    assert.equal(consentPage.status, 200);

    const approveForm = new URLSearchParams({
      csrf: extractInput(consentPage.text, "csrf"),
      space_id: extractInput(consentPage.text, "space_id"),
      response_type: "code",
      client_id: extractInput(consentPage.text, "client_id"),
      redirect_uri: extractInput(consentPage.text, "redirect_uri"),
      code_challenge: extractInput(consentPage.text, "code_challenge"),
      code_challenge_method: "S256",
      scope: extractInput(consentPage.text, "scope"),
      resource: extractInput(consentPage.text, "resource"),
      state,
      decision: "approve",
    });

    const approved = yield* jar.send(`${baseUrl}/authorize`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: baseUrl },
      body: approveForm.toString(),
    });

    assert.equal(approved.status, 302);
    const callbackLocation = approved.headers.get("location");

    assert.ok(callbackLocation !== null);
    const code = new URL(callbackLocation).searchParams.get("code");

    assert.ok(code !== null && code.length > 0);

    const tokenRes = yield* manualHttp(`${baseUrl}/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: clientId,
        redirect_uri: redirectUri,
        code_verifier: verifier,
        resource: `${baseUrl}/mcp`,
      }).toString(),
    });

    assert.equal(tokenRes.status, 200);

    const tokens = yield* Schema.decodeEffect(Schema.fromJsonString(OAuthTokenPayload))(
      tokenRes.text,
    );

    const pairCode = yield* pairingCode(baseUrl, spaceId);
    const pairAns = yield* pair(baseUrl, pairCode);
    const paired = yield* decoded(pairAns, Paired);

    return {
      spaceId,
      recoveryKey,
      clientId,
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      deviceToken: paired.token,
    };
  });

describe("Manual Cloud files, export, backup and restore on workerd", () => {
  const scope = Scope.makeUnsafe();
  const stack = { url: "" };

  before(() =>
    stateDirectory.pipe(
      Effect.flatMap(runningStack),
      Effect.tap((url) =>
        Effect.sync(() => {
          stack.url = url;
        }),
      ),
      Scope.provide(scope),
      Effect.provide(NodeServices.layer),
      Effect.runPromise,
    ),
  );

  after(() => Effect.runPromise(Scope.close(scope, Exit.void)));

  it("exports PDFs and archive, enforces link routing and revocation, and restores one workspace into another byte for byte", () =>
    runManual(
      Effect.gen(function* () {
        const { url } = stack;
        const spaceA = yield* provisioned(url, "Workspace A");
        const spaceB = yield* provisioned(url, "Workspace B");

        const clientA = yield* mcpClient(url, spaceA.agent);
        const clientB = yield* mcpClient(url, spaceB.agent);

        const rawInk =
          '{"z": 1,  "coordSpace": "android_px",  "marker": "exact-bytes", "strokes": [[[12.5, 24], [48, 96]]]}';

        // 1) Create session + document v1 & v2 + multiple notes in Workspace A.
        const blankPage = locusWireframePng();

        const sent1 = yield* sendNote(url, spaceA.device, {
          meta: pageNote("cloud-page-0001"),
          image: blankPage,
        });

        const first = (yield* decoded(sent1, PromptSent)).prompt;

        const pub = yield* call(
          clientA,
          "manual_publish",
          {
            sessionId: first.sessionId,
            title: "Café Budget Plan",
            sections: [
              UNICODE_ENGLISH_SECTION,
              {
                id: "note",
                title: "Layout note",
                body: `Total sits at the bottom:\n\n![sketch](annotation:${first.id})`,
              },
              {
                id: "clean-only",
                title: "Untouched section",
                body: "Remains in the annotated PDF without changes.",
              },
            ],
            resolves: [first.id],
          },
          Published,
        );

        const { documentId } = pub.data;

        const v1BudgetPng = (yield* deviceGet(
          url,
          spaceA.device,
          `/documents/${documentId}/revisions/1/sections/budget.png`,
        )).bytes;

        const v1NotePng = (yield* deviceGet(
          url,
          spaceA.device,
          `/documents/${documentId}/revisions/1/sections/note.png`,
        )).bytes;

        const v1CleanOnlyPng = (yield* deviceGet(
          url,
          spaceA.device,
          `/documents/${documentId}/revisions/1/sections/clean-only.png`,
        )).bytes;

        const fullCanvas = new Canvas(1404, 1872);

        fullCanvas.rect(80, 90, 420, 180, 4);
        fullCanvas.arrow(200, 450, 200, 160, 4);
        const fullPagePng = fullCanvas.png();
        const lassoPng = moveTotalUpArrowPng();

        const sent2 = yield* sendNote(url, spaceA.device, {
          meta: {
            clientId: "cloud-lasso-0002",
            kind: "lasso",
            target: { pageKey: "pk_doc_budget", documentId, revision: 1, sectionId: "budget" },
            page: { fileKind: "NOTE", page: 0, width: 1404, height: 1872 },
            rect: { x: 80, y: 90, width: 420, height: 180 },
          },
          image: lassoPng,
          page: fullPagePng,
          ink: rawInk,
        });

        const second = (yield* decoded(sent2, PromptSent)).prompt;

        const sent3 = yield* sendNote(url, spaceA.device, {
          meta: {
            clientId: "cloud-lasso-0003",
            kind: "lasso",
            target: { pageKey: "pk_doc_note", documentId, revision: 1, sectionId: "note" },
            page: { fileKind: "NOTE", page: 1, width: 1404, height: 1872 },
            rect: { x: 100, y: 200, width: 400, height: 520 },
            text: "Move total up",
          },
          image: lassoPng,
        });

        const third = (yield* decoded(sent3, PromptSent)).prompt;

        const upd = yield* call(
          clientA,
          "manual_update",
          {
            documentId,
            baseRevision: 1,
            sections: [
              UNICODE_ENGLISH_SECTION,
              { id: "note", title: "Layout v2", body: "Total moved to the top." },
              { id: "clean-only", title: "Untouched section", body: "Unchanged." },
            ],
            resolves: [second.id],
            note: "Revised after Nomad marks",
          },
          Published,
        );

        assert.equal(upd.data.revision, 2);

        const v2NotePng = (yield* deviceGet(
          url,
          spaceA.device,
          `/documents/${documentId}/revisions/2/sections/note.png`,
        )).bytes;

        // 2) Export clean + annotated PDFs for v1 and verify with independent pdfjs.
        const pdfExport = yield* call(
          clientA,
          "manual_export",
          { documentId, revision: 1, format: "pdf" },
          ExportPdfResult,
        );

        const cleanRes = yield* httpGet(pdfExport.data.files.clean.url);

        assert.equal(cleanRes.status, 200);
        assert.equal(cleanRes.headers["content-type"], "application/pdf");
        assert.match(cleanRes.headers["content-disposition"] ?? "", /^attachment; filename="/u);
        assert.equal(cleanRes.headers["cache-control"], "no-store");
        assert.equal(cleanRes.headers["referrer-policy"], "no-referrer");
        assert.equal(cleanRes.headers["x-content-type-options"], "nosniff");

        const annotRes = yield* httpGet(pdfExport.data.files.annotated.url);

        assert.equal(annotRes.status, 200);

        const cleanPdf = yield* Effect.acquireRelease(
          readPdfIndependent(cleanRes.bytes),
          (pdf) => pdf.close,
        );

        const annotPdf = yield* Effect.acquireRelease(
          readPdfIndependent(annotRes.bytes),
          (pdf) => pdf.close,
        );

        assert.equal(cleanPdf.pageCount, 3);
        assert.equal(cleanPdf.title, "Café Budget Plan");
        assert.equal(cleanPdf.subject, "Revision 1");

        const cp0 = Option.getOrThrow(Arr.get(cleanPdf.pages, 0));
        const cp1 = Option.getOrThrow(Arr.get(cleanPdf.pages, 1));

        assert.ok(Math.abs(cp0.widthPt - NOMAD_WIDTH_PT) < 0.05);
        assert.ok(Str.includes("naïve façade repair for 5 €")(cp0.text));
        assert.deepEqual(
          Option.getOrThrow(
            maxPixelDiffAgainstPng(Option.getOrThrow(Arr.get(cp0.images, 0)), v1BudgetPng),
          ),
          { maxDiff: 0, diffCount: 0 },
        );
        assert.deepEqual(
          Option.getOrThrow(
            maxPixelDiffAgainstPng(Option.getOrThrow(Arr.get(cp1.images, 0)), v1NotePng),
          ),
          { maxDiff: 0, diffCount: 0 },
        );

        // 5 pages: clean budget + captioned non-containing page capture + clean note + captioned lasso + clean-only.
        assert.equal(annotPdf.pageCount, 5);

        const ap0 = Option.getOrThrow(Arr.get(annotPdf.pages, 0));
        const ap1 = Option.getOrThrow(Arr.get(annotPdf.pages, 1));
        const ap3 = Option.getOrThrow(Arr.get(annotPdf.pages, 3));
        const ap4 = Option.getOrThrow(Arr.get(annotPdf.pages, 4));

        assert.ok(Str.includes("naïve façade repair for 5 €")(ap0.text));
        assert.deepEqual(
          Option.getOrThrow(
            maxPixelDiffAgainstPng(Option.getOrThrow(Arr.get(ap0.images, 0)), v1BudgetPng),
          ),
          { maxDiff: 0, diffCount: 0 },
        );
        assert.deepEqual(
          Option.getOrThrow(
            maxPixelDiffAgainstPng(Option.getOrThrow(Arr.get(ap1.images, 0)), fullPagePng),
          ),
          { maxDiff: 0, diffCount: 0 },
        );
        assert.ok(Str.includes("Move total up")(ap3.text));
        assert.deepEqual(
          Option.getOrThrow(
            maxPixelDiffAgainstPng(Option.getOrThrow(Arr.get(ap3.images, 0)), lassoPng),
          ),
          { maxDiff: 0, diffCount: 0 },
        );
        assert.deepEqual(
          Option.getOrThrow(
            maxPixelDiffAgainstPng(Option.getOrThrow(Arr.get(ap4.images, 0)), v1CleanOnlyPng),
          ),
          { maxDiff: 0, diffCount: 0 },
        );

        // 3) Export document archive and verify entries + raw ink JSON byte for byte.
        const archiveExport = yield* call(
          clientA,
          "manual_export",
          { documentId, format: "archive" },
          ExportArchiveResult,
        );

        const archiveRes = yield* httpGet(archiveExport.data.file.url);

        assert.equal(archiveRes.status, 200);
        const archiveZip = readZipIndependent(archiveRes.bytes);

        assert.equal(
          archiveZip.get(`notes/${second.id}/ink.json`)?.bytes.toString("utf8"),
          rawInk,
          "cloud archive keeps ink JSON byte for byte",
        );
        assert.deepEqual(
          archiveZip.get("revisions/r1/sections/budget.png")?.bytes,
          Buffer.from(v1BudgetPng),
        );
        assert.deepEqual(
          archiveZip.get("revisions/r2/sections/note.png")?.bytes,
          Buffer.from(v2NotePng),
        );

        // 4) Foreign workspace link & revoked credential checks on real workerd.
        const foreignUrl = swapSpaceSuffix(pdfExport.data.files.clean.url, spaceB.space);
        const foreignRes = yield* httpGet(foreignUrl);

        assert.equal(foreignRes.status, 401, "Workspace A link routed to Workspace B is rejected");

        const missingSpaceUrl = swapSpaceSuffix(pdfExport.data.files.clean.url, "AAAAAA");
        const missingSpaceRes = yield* httpGet(missingSpaceUrl);

        assert.equal(missingSpaceRes.status, 401);

        const issuedSecond = yield* operator(url, "POST", `/spaces/${spaceA.space}/agent-tokens`, {
          name: "temp-agent",
        });

        const tempAgent = yield* decoded(issuedSecond, TokenIssued);
        const tempClient = yield* mcpClient(url, tempAgent.token);
        const tempBackup = yield* call(tempClient, "manual_backup", {}, BackupResult);
        const beforeRevoke = yield* httpGet(tempBackup.data.file.url);

        assert.equal(beforeRevoke.status, 200);

        const revoked = yield* operator(
          url,
          "DELETE",
          `/spaces/${spaceA.space}/credentials/${tempAgent.id}`,
        );

        assert.equal(revoked.status, 204);
        const afterRevoke = yield* httpGet(tempBackup.data.file.url);

        assert.equal(
          afterRevoke.status,
          401,
          "download link dies immediately when its issuing credential is revoked",
        );

        // 5) Workspace backup from A -> failed/corrupted restore on B -> reused link check -> clean restore into B!
        const backupA = yield* call(clientA, "manual_backup", {}, BackupResult);

        assert.equal(backupA.data.counts.documents, 2);
        assert.equal(backupA.data.counts.revisions, 3);
        assert.equal(backupA.data.counts.prompts, 3);
        assert.equal(backupA.data.counts.ink, 1);
        assert.equal(backupA.data.restoreUploadLimitBytes, HOSTED_RESTORE_UPLOAD_BYTES);
        assert.equal(backupA.data.exceedsRestoreUploadLimit, false);

        const backupRes = yield* httpGet(backupA.data.file.url);

        assert.equal(backupRes.status, 200);
        const backupBytes = backupRes.bytes;

        const badRestore = yield* call(clientB, "manual_restore", {}, RestoreLinkResult);

        assert.equal(badRestore.data.upload.maxBytes, HOSTED_RESTORE_UPLOAD_BYTES);

        const badUpload = yield* httpPutBytes(
          badRestore.data.upload.url,
          backupBytes.subarray(0, 128),
        );

        assert.equal(badUpload.status, 400);

        const reusedBad = yield* httpPutBytes(badRestore.data.upload.url, backupBytes);

        assert.equal(reusedBad.status, 401);

        const restoreB = yield* call(clientB, "manual_restore", {}, RestoreLinkResult);

        const foreignRestore = yield* httpPutBytes(
          swapSpaceSuffix(restoreB.data.upload.url, spaceA.space),
          backupBytes,
        );

        assert.equal(foreignRestore.status, 401);

        const okRestore = yield* httpPutBytes(restoreB.data.upload.url, backupBytes);

        assert.equal(okRestore.status, 200);
        assert.equal(okRestore.headers["referrer-policy"], "no-referrer");

        const reusedOk = yield* httpPutBytes(restoreB.data.upload.url, backupBytes);

        assert.equal(reusedOk.status, 401);

        const refusedAgain = yield* call(clientB, "manual_restore", {}, RestoreErrorResult);

        assert.equal(refusedAgain.data.error, "workspace_not_empty");

        // 6) Byte-for-byte verification on Workspace B!
        const docBAnswer = yield* deviceGet(url, spaceB.device, `/documents/${documentId}`);
        const docB = yield* decoded(docBAnswer, DocumentDetail);

        assert.equal(docB.document.id, documentId);
        assert.equal(docB.document.title, "Café Budget Plan");
        assert.equal(docB.document.latestRevision, 2);
        assert.equal(docB.document.revisions.length, 2);

        const bV1Budget = (yield* deviceGet(
          url,
          spaceB.device,
          `/documents/${documentId}/revisions/1/sections/budget.png`,
        )).bytes;

        const bV1Note = (yield* deviceGet(
          url,
          spaceB.device,
          `/documents/${documentId}/revisions/1/sections/note.png`,
        )).bytes;

        const bV2Note = (yield* deviceGet(
          url,
          spaceB.device,
          `/documents/${documentId}/revisions/2/sections/note.png`,
        )).bytes;

        assert.deepEqual(
          Buffer.from(bV1Budget),
          Buffer.from(v1BudgetPng),
          "v1 budget PNG byte-identical",
        );
        assert.deepEqual(
          Buffer.from(bV1Note),
          Buffer.from(v1NotePng),
          "v1 note PNG byte-identical",
        );
        assert.deepEqual(
          Buffer.from(bV2Note),
          Buffer.from(v2NotePng),
          "v2 note PNG byte-identical",
        );

        const p2BAnswer = yield* deviceGet(url, spaceB.device, `/prompts/${second.id}`);
        const p2B = yield* decoded(p2BAnswer, PromptDetail);

        const p3BAnswer = yield* deviceGet(url, spaceB.device, `/prompts/${third.id}`);
        const p3B = yield* decoded(p3BAnswer, PromptDetail);

        assert.equal(p2B.prompt.status, "resolved");
        assert.equal(p2B.prompt.resolvedRevision, 2);
        assert.equal(p3B.prompt.status, "queued");

        const p2ImgB = (yield* deviceGet(url, spaceB.device, `/prompts/${second.id}/image`)).bytes;
        const p2PageB = (yield* deviceGet(url, spaceB.device, `/prompts/${second.id}/page`)).bytes;

        assert.deepEqual(Buffer.from(p2ImgB), Buffer.from(lassoPng));
        assert.deepEqual(Buffer.from(p2PageB), Buffer.from(fullPagePng));

        const archiveB = yield* call(
          clientB,
          "manual_export",
          { documentId, format: "archive" },
          ExportArchiveResult,
        );

        const archiveBRes = yield* httpGet(archiveB.data.file.url);
        const archiveBZip = readZipIndependent(archiveBRes.bytes);

        assert.equal(
          archiveBZip.get(`notes/${second.id}/ink.json`)?.bytes.toString("utf8"),
          rawInk,
          "original ink JSON survives backup + restore on workerd byte for byte",
        );
      }),
    ));

  it("supports OAuth-signed-in agents for export, backup and restore, keeps links alive across token refresh, kills them on grant revoke, and excludes identity secrets", () =>
    runManual(
      Effect.gen(function* () {
        const { url } = stack;
        const src = yield* signInOAuthWorkspace(url, "OAuth Source");
        const dst = yield* signInOAuthWorkspace(url, "OAuth Target");
        const revDst = yield* signInOAuthWorkspace(url, "OAuth Revoke Target");

        const srcClient = yield* mcpClient(url, src.accessToken);
        const dstClient = yield* mcpClient(url, dst.accessToken);
        const revDstClient = yield* mcpClient(url, revDst.accessToken);

        const rawInk =
          '{"coordSpace":"android_px",  "oauth": true, "strokes": [[[10, 20], [50, 80]]]}';

        const pub = yield* call(
          srcClient,
          "manual_publish",
          {
            projectKey: "notes",
            title: "OAuth Sign-In Export",
            sections: [UNICODE_ENGLISH_SECTION],
          },
          Published,
        );

        const { documentId } = pub.data;

        const sentNote = yield* sendNote(url, src.deviceToken, {
          meta: {
            clientId: "oauth-note-0001",
            kind: "lasso",
            target: { pageKey: "pk_oauth_1", documentId, revision: 1, sectionId: "budget" },
            page: { fileKind: "NOTE", page: 1, width: 1404, height: 1872 },
            rect: { x: 40, y: 80, width: 240, height: 160 },
            text: "Signed-in note",
          },
          image: moveTotalUpArrowPng(),
          ink: rawInk,
        });

        const noteId = (yield* decoded(sentNote, PromptSent)).prompt.id;

        // Issue export (PDF + archive), backup, and restore links using OAuth access tokens.
        const pdfLinks = yield* call(
          srcClient,
          "manual_export",
          { documentId, revision: 1, format: "pdf" },
          ExportPdfResult,
        );

        const archiveLink = yield* call(
          srcClient,
          "manual_export",
          { documentId, format: "archive" },
          ExportArchiveResult,
        );

        const backupLink = yield* call(srcClient, "manual_backup", {}, BackupResult);
        const restoreLink = yield* call(dstClient, "manual_restore", {}, RestoreLinkResult);

        // Refresh access tokens on BOTH workspaces: previously issued links MUST keep working!
        const srcRefreshRes = yield* manualHttp(`${url}/token`, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "refresh_token",
            refresh_token: src.refreshToken,
            client_id: src.clientId,
            resource: `${url}/mcp`,
          }).toString(),
        });

        assert.equal(srcRefreshRes.status, 200);

        const srcRefreshed = yield* Schema.decodeEffect(Schema.fromJsonString(OAuthTokenPayload))(
          srcRefreshRes.text,
        );

        const dstRefreshRes = yield* manualHttp(`${url}/token`, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "refresh_token",
            refresh_token: dst.refreshToken,
            client_id: dst.clientId,
            resource: `${url}/mcp`,
          }).toString(),
        });

        assert.equal(dstRefreshRes.status, 200);

        const dstRefreshed = yield* Schema.decodeEffect(Schema.fromJsonString(OAuthTokenPayload))(
          dstRefreshRes.text,
        );

        const cleanAfterRefresh = yield* httpGet(pdfLinks.data.files.clean.url);
        const annotAfterRefresh = yield* httpGet(pdfLinks.data.files.annotated.url);
        const archAfterRefresh = yield* httpGet(archiveLink.data.file.url);
        const backupAfterRefresh = yield* httpGet(backupLink.data.file.url);

        assert.equal(cleanAfterRefresh.status, 200, "clean PDF link survives access token refresh");
        assert.equal(
          annotAfterRefresh.status,
          200,
          "annotated PDF link survives access token refresh",
        );
        assert.equal(archAfterRefresh.status, 200, "archive link survives access token refresh");
        assert.equal(backupAfterRefresh.status, 200, "backup link survives access token refresh");

        // Verify the backup ZIP contains NO identity secrets or tables.
        const backupZip = readZipIndependent(backupAfterRefresh.bytes);
        const backupLatin1 = Buffer.from(backupAfterRefresh.bytes).toString("latin1");

        for (const entryPath of backupZip.keys()) {
          for (const forbidden of [
            "passkey",
            "recovery",
            "browser",
            "oauth",
            "credential",
            "event",
          ]) {
            assert.ok(
              !Str.includes(forbidden)(entryPath),
              `OAuth workspace backup must not contain ${entryPath}`,
            );
          }
        }

        assert.ok(!Str.includes(src.recoveryKey)(backupLatin1));
        assert.ok(!Str.includes(src.accessToken)(backupLatin1));
        assert.ok(!Str.includes(src.refreshToken)(backupLatin1));
        assert.ok(!Str.includes(srcRefreshed.access_token)(backupLatin1));

        // Restore using the previously issued OAuth restore link AFTER dst's access token refresh!
        const restoredRes = yield* httpPutBytes(
          restoreLink.data.upload.url,
          backupAfterRefresh.bytes,
        );

        assert.equal(restoredRes.status, 200, "OAuth restore link survives access token refresh");

        // Target workspace's own OAuth sign-in still works unchanged, and holds restored data byte for byte!
        const dstRefreshedClient = yield* mcpClient(url, dstRefreshed.access_token);
        const dstListed = yield* call(dstRefreshedClient, "manual_list", {}, ListResult);

        assert.ok(dstListed.data.projects.length > 0, "target workspace OAuth sign-in still works");

        const dstArchive = yield* call(
          dstRefreshedClient,
          "manual_export",
          { documentId, format: "archive" },
          ExportArchiveResult,
        );

        const dstArchiveRes = yield* httpGet(dstArchive.data.file.url);

        assert.equal(dstArchiveRes.status, 200);
        const dstArchiveZip = readZipIndependent(dstArchiveRes.bytes);

        assert.equal(dstArchiveZip.get(`notes/${noteId}/ink.json`)?.bytes.toString("utf8"), rawInk);

        // Revoking the OAuth grant MUST immediately kill export, backup, AND restore links!
        const revRestoreLink = yield* call(revDstClient, "manual_restore", {}, RestoreLinkResult);

        const revokeSrc = yield* manualHttp(`${url}/revoke`, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ token: srcRefreshed.refresh_token }).toString(),
        });

        assert.equal(revokeSrc.status, 200);

        const revokeDst = yield* manualHttp(`${url}/revoke`, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ token: revDst.refreshToken }).toString(),
        });

        assert.equal(revokeDst.status, 200);

        assert.equal(
          (yield* httpGet(pdfLinks.data.files.clean.url)).status,
          401,
          "clean PDF link dies immediately when OAuth grant is revoked",
        );
        assert.equal(
          (yield* httpGet(pdfLinks.data.files.annotated.url)).status,
          401,
          "annotated PDF link dies immediately when OAuth grant is revoked",
        );
        assert.equal(
          (yield* httpGet(archiveLink.data.file.url)).status,
          401,
          "archive link dies immediately when OAuth grant is revoked",
        );
        assert.equal(
          (yield* httpGet(backupLink.data.file.url)).status,
          401,
          "backup link dies immediately when OAuth grant is revoked",
        );
        assert.equal(
          (yield* httpPutBytes(revRestoreLink.data.upload.url, backupAfterRefresh.bytes)).status,
          401,
          "restore link dies immediately when OAuth grant is revoked",
        );
      }),
    ));
});
