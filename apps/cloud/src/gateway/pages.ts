// Server-rendered HTML pages for Manual Cloud sign-in, OAuth consent, workspace home, and cap full.
//
// Markup and CSS stay together here with stable ids and classes so design styling can be layered on
// without touching routes or forms. Every page uses a per-response CSP nonce, blocks framing,
// disables third-party assets, strips referrers and opts out of caching.

import { Option, pipe } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { randomBase64 } from "manual/src/core/ids.ts";

import type { SpaceId } from "../spaceId.ts";
import type { ActiveAgentGrant } from "./betterAuth.ts";
import { TURN_MARK } from "./favicon.ts";

const escapeHtml = (value: string): string =>
  pipe(
    value,
    Str.replaceAll("&", "&amp;"),
    Str.replaceAll("<", "&lt;"),
    Str.replaceAll(">", "&gt;"),
    Str.replaceAll('"', "&quot;"),
    Str.replaceAll("'", "&#39;"),
  );

const PAGE_CSS = Str.trim(`
:root {
  color-scheme: light dark;
  --paper: #f3eee3;
  --ink: #1b1916;
  --quiet: #5e5850;
  --line: #c9c1b2;
  --field: #fffaf1;
  --edge: #82796c;
}
@media (prefers-color-scheme: dark) {
  :root {
    --paper: #1b1916;
    --ink: #f3eee3;
    --quiet: #c1baad;
    --line: #4b463d;
    --field: #26231f;
    --edge: #938b7c;
  }
}
* { box-sizing: border-box; }
body {
  margin: 0;
  padding: clamp(2rem, 8vw, 5rem) 1.375rem;
  background: var(--paper);
  color: var(--ink);
  font: 1rem/1.5 system-ui, sans-serif;
  accent-color: var(--ink);
}
.manual-page { max-width: 29rem; margin: auto; overflow-wrap: anywhere; }
.manual-brand {
  display: flex;
  align-items: center;
  gap: .45rem;
  font: bold 1.625rem/1 Georgia, serif;
  letter-spacing: -.05em;
  border-bottom: 1px solid;
  padding-bottom: 1.125rem;
  margin-bottom: 2rem;
}
.manual-brand svg { margin-left: -.125rem; }
h1, h2 { margin: 0 0 .5rem; text-wrap: balance; letter-spacing: -.035em; line-height: 1.15; }
h1 { font: 500 clamp(2rem, 6vw, 2.5rem)/1.08 Georgia, serif; }
h2 { font-size: 1.1875rem; font-weight: 600; }
.manual-header { margin-bottom: 1.5rem; }
.manual-lead { margin: 0; color: var(--quiet); text-wrap: pretty; }
a { color: inherit; text-underline-offset: .2em; }
a:hover { text-decoration-thickness: 2px; }
:focus-visible { outline: 2px solid var(--ink); outline-offset: 3px; }
.manual-form, .manual-field { display: grid; gap: 1.25rem; grid-template-columns: minmax(0, 1fr); }
.manual-field { gap: .4rem; }
.manual-field label { font-weight: 600; font-size: .9375rem; }
.manual-field input:not([type=checkbox]), .manual-code {
  width: 100%;
  padding: .75rem;
  font: inherit;
  color: inherit;
  border: 1px solid var(--edge);
  border-radius: .375rem;
  background: var(--field);
}
input::placeholder { color: var(--quiet); }
.manual-actions { display: flex; flex-wrap: wrap; gap: .75rem; margin-top: .375rem; }
.manual-btn {
  display: inline-block;
  text-align: center;
  padding: .75rem 1rem;
  font: 600 .9375rem/1.4 system-ui, sans-serif;
  border: 1px solid var(--edge);
  border-radius: .375rem;
  cursor: pointer;
  text-decoration: none;
  color: inherit;
  background: transparent;
}
.manual-actions .manual-btn { flex: auto; }
.manual-btn-primary { background: var(--ink); color: var(--paper); border-color: var(--ink); }
.manual-btn:hover { box-shadow: inset 0 0 0 1px currentColor; }
.manual-btn:disabled, .manual-btn[aria-disabled=true] { opacity: .6; cursor: default; }
.manual-alert {
  padding: .75rem 1rem;
  background: var(--field);
  border-left: 2px solid var(--edge);
  font-size: .9375rem;
  margin-bottom: 1.25rem;
}
.manual-alert-error { border-color: var(--ink); font-weight: 600; }
.manual-code { display: block; font: .9375rem/1.55 ui-monospace, monospace; user-select: all; border-color: var(--line); }
.manual-meta { margin: 0 0 1.25rem; }
.manual-meta dt { margin: .875rem 0 .125rem; color: var(--quiet); font-size: .875rem; }
.manual-meta dd { margin: 0; font-weight: 550; }
.manual-meta code { margin-top: .375rem; }
.manual-list { margin: .5rem 0 1.25rem; padding-left: 1.25rem; }
.manual-list li + li { margin-top: .375rem; }
.manual-grants { list-style: none; padding: 0; margin: 0; }
.manual-grant-item { display: flex; justify-content: space-between; align-items: center; gap: 1rem; padding: .375rem 0; }
.manual-grant-item > span { min-width: 0; }
.manual-grant-item > form { flex: none; }
.manual-grant-item .manual-btn { padding: .625rem .875rem; white-space: nowrap; }
.manual-nav, #connected-clients, #consent-permissions {
  margin-top: 1.5rem;
  padding-top: 1.25rem;
  border-top: 1px solid var(--line);
}
#consent-permissions p { margin: 0; font-weight: 600; }
.manual-actions + .manual-form { margin-top: 1.25rem; }
.manual-nav { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 1rem; font-size: .9375rem; }
.manual-nav .manual-btn { border: 0; padding: .5rem 0; text-decoration: underline; text-underline-offset: .2em; box-shadow: none; }
.manual-hidden { display: none; }
`);

interface PageResponseOptions {
  readonly status: number;
  readonly cookies: ReadonlyArray<string>;
  readonly omitFormAction?: boolean;
}

const buildCsp = (nonce: string, options: Pick<PageResponseOptions, "omitFormAction">): string => {
  const directives: Array<string> = ["default-src 'none'", `style-src 'nonce-${nonce}'`];

  if (options.omitFormAction !== true) directives.push("form-action 'self'");

  directives.push("img-src 'self'", "base-uri 'none'", "frame-ancestors 'none'");

  return Arr.join(directives, "; ");
};

const renderDocument = (title: string, body: string, options: PageResponseOptions): Response => {
  const nonce = randomBase64(16);

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)} — Manual</title>
  <link rel="icon" href="/favicon.ico" type="image/x-icon" sizes="32x32">
  <link rel="icon" href="/favicon.svg" type="image/svg+xml" sizes="any">
  <style nonce="${nonce}">${PAGE_CSS}</style>
</head>
<body>
  <main class="manual-page">
    <div class="manual-brand">
      <svg aria-hidden="true" width="28" height="28" viewBox="0 0 24 24" fill="currentColor">
        ${TURN_MARK}
      </svg>
      Manual
    </div>
    <section class="manual-card">
      ${body}
    </section>
  </main>
</body>
</html>`;

  const headers = new Headers({
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": buildCsp(nonce, options),
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "same-origin",
    "Cache-Control": "no-store",
    "Cross-Origin-Opener-Policy": "same-origin",
  });

  Arr.forEach(options.cookies, (cookie) => {
    headers.append("Set-Cookie", cookie);
  });

  return new Response(html, { status: options.status, headers });
};

const sourceUrl = "https://github.com/LeonardoTrapani/manual";

const publicFooter = `
    <footer class="manual-nav">
      <span><a href="/privacy">Privacy</a> · <a href="/terms">Terms</a> · <a href="${sourceUrl}">Source</a></span>
    </footer>
  `;

export const renderPublicHomePage = (): Response => {
  const title = "Review your AI agent's work in ink on a Supernote.";

  const body = `
    <header class="manual-header">
      <h1 class="manual-title">${escapeHtml(title)}</h1>
      <p class="manual-lead">Your agent publishes a plan or a long document to your Supernote tablet.
        You write on it by hand and send it back. Your agent reads your handwriting and publishes
        a revised version. Your ink stays on the earlier one.</p>
    </header>
    <div class="manual-actions">
      <a class="manual-btn manual-btn-primary" href="/signin/google">Sign in with Google</a>
    </div>
    <p>Manual is in early access, with a limited number of workspaces. Each person gets one private
      workspace. You can also
      <a href="${sourceUrl}/blob/v0.1.0-alpha.2/docs/CLOUD.md#first-deploy">self-host Manual</a>
      on your own Cloudflare account.</p>
    ${publicFooter}
  `;

  return renderDocument(title, body, { status: 200, cookies: [] });
};

const renderLegalPage = (title: string, content: string): Response => {
  const body = `
    <header class="manual-header">
      <h1 class="manual-title">${escapeHtml(title)}</h1>
      <p class="manual-lead">Last updated: 17 December 2026</p>
    </header>
    ${content}
    <p><strong>Contact:</strong> <a href="mailto:ciao@leotrapani.com">ciao@leotrapani.com</a></p>
    ${publicFooter}
  `;

  return renderDocument(title, body, { status: 200, cookies: [] });
};

export const renderPrivacyPage = (): Response =>
  renderLegalPage(
    "Privacy policy",
    `
    <p>Manual at manual.leotrapani.com is run by Leonardo Trapani ("we"). This policy covers the hosted
      service only. If you run Manual yourself on your own Cloudflare account, your data stays in that
      account, except what you or your agents share with the AI providers you authorize.</p>
    <h2>What we collect</h2>
    <ul class="manual-list">
      <li><strong>From Google sign-in:</strong> your Google account ID, name, email address and profile picture URL. We use
        them only to sign you in and to show who is signed in. We do not request offline access and do not
        keep your Google access or refresh tokens.</li>
      <li><strong>What you and your agents put in Manual:</strong> documents and their versions, the pages and images drawn
        from them, the handwriting you send from your tablet (images and ink), notes, and their status.</li>
      <li><strong>To run the service:</strong> a session cookie for signed-in browsers. We also keep records of the agents
        you authorized, your paired tablets, and their last use. We use no analytics or advertising cookies.</li>
    </ul>
    <h2>How we use it</h2>
    <p>Only to provide Manual: to show your documents on your tablet, to pass your notes to the agents you
      authorized, and to keep the service secure and within its limits. We do not sell your data, use it for
      advertising, or use it to train AI models.</p>
    <h2>Who can access it</h2>
    <ul class="manual-list">
      <li>The agents you connect can read and change the documents and notes in your workspace until you
        revoke them. What an agent does with that data is covered by its provider's terms.</li>
      <li>Your data is stored with Cloudflare, our hosting provider. Google handles sign-in.</li>
      <li>Your data is not end-to-end encrypted. The operator can technically access it, and does so only to
        run or secure the service, or when the law requires it.</li>
    </ul>
    <h2>Keeping and deleting data</h2>
    <p>We keep your data while your workspace exists. You can export your documents and a full backup at any
      time. To delete your workspace and account, write to <a href="mailto:ciao@leotrapani.com">ciao@leotrapani.com</a>.
      We delete the active data within 30 days of your request. We make no promise about backups kept by our hosting providers.</p>
  `,
  );

export const renderTermsPage = (): Response =>
  renderLegalPage(
    "Terms of use",
    `
    <p>Manual at manual.leotrapani.com is an early-access service run by Leonardo Trapani. By signing in you
      agree to these terms.</p>
    <ul class="manual-list">
      <li><strong>Early access.</strong> The service may change, have interruptions, lose data, or end. Keep your own copies
        of anything important: you can export documents and a full backup at any time. It is provided "as is",
        without warranties, to the extent the law allows.</li>
      <li><strong>Your content.</strong> You keep all rights to what you and your agents put in Manual. You let us store and
        process it only to provide the service to you.</li>
      <li><strong>Fair use.</strong> Don't use Manual for anything illegal, to harm others, or to get around its limits or
        security. Workspaces and usage are limited, and we may suspend accounts that break these terms.</li>
      <li><strong>Your agents.</strong> You are responsible for the AI agents you connect and what they do in your
        workspace. You can revoke them at any time.</li>
      <li><strong>Liability.</strong> To the extent the law allows, we are not liable for indirect damages or data loss.</li>
      <li><strong>Changes.</strong> We may update these terms and will change the date above when we do.</li>
      <li><strong>Law.</strong> These terms are governed by the laws of Italy.</li>
    </ul>
  `,
  );

const errorBanner = (id: string, error: Option.Option<string>) =>
  Option.match(error, {
    onNone: () => "",
    onSome: (message) =>
      `<div id="${id}" class="manual-alert manual-alert-error" role="alert">${escapeHtml(message)}</div>`,
  });

export const renderSignInPage = (input: {
  readonly csrf: string;
  readonly oauthQuery: Option.Option<string>;
  readonly error: Option.Option<string>;
  readonly cookies?: ReadonlyArray<string>;
  readonly status?: number;
}): Response => {
  const oauthInput = Option.match(input.oauthQuery, {
    onNone: () => "",
    onSome: (query) => `<input type="hidden" name="oauth_query" value="${escapeHtml(query)}">`,
  });

  const body = `
    <header class="manual-header">
      <h1 id="signin-title" class="manual-title">Sign in to Manual</h1>
      <p class="manual-lead">Continue with Google to open your private workspace.</p>
    </header>
    ${errorBanner("signin-status", input.error)}
    <form id="google-signin-form" class="manual-form" method="POST" action="/signin/google">
      <input type="hidden" name="csrf" value="${escapeHtml(input.csrf)}">
      ${oauthInput}
      <div class="manual-actions">
        <button id="google-signin-btn" type="submit" class="manual-btn manual-btn-primary">Continue with Google</button>
      </div>
    </form>
  `;

  // Omit `form-action` so the 302 redirect from `POST /signin/google` to `accounts.google.com` is
  // not blocked by Chromium's `form-action` redirect enforcement.
  return renderDocument("Sign in", body, {
    status: input.status ?? 200,
    cookies: input.cookies ?? [],
    omitFormAction: true,
  });
};

export const renderConsentPage = (input: {
  readonly csrf: string;
  readonly spaceId: SpaceId;
  readonly userEmail: string;
  readonly clientName: string;
  readonly redirectUri: string;
  readonly redirectHost: string;
  readonly scope: string;
  readonly oauthQuery: string;
  readonly cookies?: ReadonlyArray<string>;
}): Response => {
  const body = `
    <header class="manual-header">
      <h1 id="consent-title" class="manual-title">Approve access</h1>
      <p class="manual-lead">Check the client and where it will send you before approving access to your workspace.</p>
    </header>
    <dl class="manual-meta">
      <dt>Account</dt>
      <dd id="consent-account">${escapeHtml(input.userEmail)}</dd>
      <dt>Workspace</dt>
      <dd id="consent-workspace">${escapeHtml(input.spaceId)}</dd>
      <dt>Client</dt>
      <dd id="consent-client-name">${escapeHtml(input.clientName)}</dd>
      <dt>Redirect host</dt>
      <dd id="consent-redirect-host">${escapeHtml(input.redirectHost)}</dd>
      <dt>Exact redirect URI</dt>
      <dd id="consent-redirect-uri">${escapeHtml(input.redirectUri)}</dd>
      <dt>Scope</dt>
      <dd id="consent-scope">${escapeHtml(input.scope)}</dd>
    </dl>
    <section id="consent-permissions" aria-label="Permissions">
      <p>This client can</p>
      <ul class="manual-list">
        <li>View projects, sessions, documents and revision history</li>
        <li>Read handwritten notes and view ink and full-page images</li>
        <li>Publish and update documents and mark notes as seen or resolved</li>
        <li>Export documents as PDFs or full archives</li>
        <li>Download a backup of the entire workspace</li>
        <li>Use a one-time upload link to restore a backup only if this workspace is empty</li>
        <li>Check workspace status, see paired tablets and create one-time codes to pair new tablets</li>
        <li>Subscribe to inbox updates for unread notes</li>
        <li>Subscribe to activity notifications at approved sites if webhooks are enabled</li>
      </ul>
    </section>
    <form id="consent-form" class="manual-form" method="POST" action="/consent">
      <input type="hidden" name="csrf" value="${escapeHtml(input.csrf)}">
      <input type="hidden" name="oauth_query" value="${escapeHtml(input.oauthQuery)}">
      <div class="manual-actions">
        <button id="consent-approve-btn" type="submit" name="decision" value="approve" class="manual-btn manual-btn-primary">Approve access</button>
        <button id="consent-deny-btn" type="submit" name="decision" value="deny" class="manual-btn">Deny</button>
      </div>
    </form>
    <form id="signout-form" class="manual-nav" method="POST" action="/signout">
      <input type="hidden" name="csrf" value="${escapeHtml(input.csrf)}">
      <button id="signout-btn" type="submit" class="manual-btn">Sign out</button>
    </form>
  `;

  // Omit `form-action` on consent: Chromium enforces `form-action` on every redirect hop after
  // `POST /consent` (e.g. a client callback on loopback or a private-use scheme like `cursor://`).
  return renderDocument("Approve access", body, {
    status: 200,
    cookies: input.cookies ?? [],
    omitFormAction: true,
  });
};

export const renderWorkspacePage = (input: {
  readonly csrf: string;
  readonly spaceId: SpaceId;
  readonly label: string;
  readonly email: string;
  readonly grants: ReadonlyArray<ActiveAgentGrant>;
  readonly mcpUrl: string;
  readonly pluginUrl: Option.Option<string>;
  readonly cookies?: ReadonlyArray<string>;
}): Response => {
  const pluginRow = Option.match(input.pluginUrl, {
    onNone: () => "",
    onSome: (url) =>
      `<dt>Supernote plugin</dt><dd><a id="workspace-plugin-link" href="${escapeHtml(url)}">Download Manual.snplg</a></dd>`,
  });

  const grantsHtml =
    input.grants.length === 0
      ? `<p id="workspace-no-grants" class="manual-lead">No connected MCP clients yet.</p>`
      : `<ul id="workspace-grants" class="manual-grants">${Arr.join(
          Arr.map(
            input.grants,
            (
              grant,
            ) => `<li class="manual-grant-item" data-grant-id="${escapeHtml(grant.consentId)}">
              <span><strong>${escapeHtml(grant.clientName)}</strong> (${escapeHtml(grant.scopes)})</span>
              <form method="POST" action="/grants/revoke">
                <input type="hidden" name="csrf" value="${escapeHtml(input.csrf)}">
                <input type="hidden" name="grantId" value="${escapeHtml(grant.consentId)}">
                <button type="submit" class="manual-btn manual-btn-danger" aria-label="Revoke ${escapeHtml(grant.clientName)}">Revoke</button>
              </form>
            </li>`,
          ),
          "",
        )}</ul>`;

  const body = `
    <header class="manual-header">
      <h1 id="workspace-title" class="manual-title">${escapeHtml(input.label)}</h1>
      <p class="manual-lead">Signed in as <span id="workspace-email">${escapeHtml(input.email)}</span>.</p>
    </header>
    <dl class="manual-meta">
      <dt>Workspace ID</dt>
      <dd id="workspace-id">${escapeHtml(input.spaceId)}</dd>
      <dt>MCP server URL</dt>
      <dd><code id="workspace-mcp-url" class="manual-code">${escapeHtml(input.mcpUrl)}</code></dd>
      ${pluginRow}
    </dl>
    <section id="connected-clients" aria-label="Connected clients">
      <h2>Connected clients</h2>
      ${grantsHtml}
    </section>
    <form id="signout-form" class="manual-nav" method="POST" action="/signout">
      <input type="hidden" name="csrf" value="${escapeHtml(input.csrf)}">
      <button id="signout-btn" type="submit" class="manual-btn">Sign out</button>
    </form>
  `;

  return renderDocument("Workspace", body, {
    status: 200,
    cookies: input.cookies ?? [],
  });
};

export const renderFullPage = (cookies: ReadonlyArray<string> = []): Response => {
  const body = `
    <header class="manual-header">
      <h1 id="full-title" class="manual-title">Manual is full for now</h1>
      <p class="manual-lead">New sign-ups are closed while early access is at capacity. If you already have a workspace, you can still sign in.</p>
    </header>
    <nav class="manual-nav">
      <a id="link-signin" href="/signin">Sign in with an existing account</a>
    </nav>
  `;

  return renderDocument("Manual is full for now", body, {
    status: 403,
    cookies,
  });
};

export const renderErrorPage = (input: {
  readonly title: string;
  readonly message: string;
  readonly status?: number;
  readonly cookies?: ReadonlyArray<string>;
}): Response => {
  const body = `
    <header class="manual-header">
      <h1 id="error-title" class="manual-title">${escapeHtml(input.title)}</h1>
    </header>
    <div id="error-message" class="manual-alert manual-alert-error" role="alert">${escapeHtml(input.message)}</div>
    <nav class="manual-nav">
      <a id="link-signin" href="/signin">Back to sign in</a>
    </nav>
  `;

  return renderDocument(input.title, body, {
    status: input.status ?? 400,
    cookies: input.cookies ?? [],
  });
};
