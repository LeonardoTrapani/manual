// Server-rendered HTML pages for Manual Cloud identity and OAuth consent.
//
// Markup and CSS stay together here with stable ids and classes so design styling can be layered on
// without touching routes or forms. Every page uses a per-response CSP nonce, blocks framing,
// disables third-party assets, strips referrers and opts out of caching.

import { Option, pipe } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { randomBase64 } from "manual/src/core/ids.ts";

import { canonicalAuthorizeReturnTo } from "../oauth/client.ts";
import type { WorkspaceGrantSummary } from "../space/identity.ts";
import type { SpaceId } from "../spaceId.ts";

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
.manual-nav, #connected-clients, #workspace-recovery, #consent-permissions {
  margin-top: 1.5rem;
  padding-top: 1.25rem;
  border-top: 1px solid var(--line);
}
#consent-permissions p { margin: 0; font-weight: 600; }
#workspace-recovery .manual-actions, .manual-actions + .manual-form { margin-top: 1.25rem; }
.manual-nav { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 1rem; font-size: .9375rem; }
.manual-nav .manual-btn { border: 0; padding: .5rem 0; text-decoration: underline; text-underline-offset: .2em; box-shadow: none; }
.manual-check { display: flex; gap: .75rem; align-items: flex-start; font-size: .9375rem; cursor: pointer; }
.manual-check input { flex: none; width: 1.25rem; height: 1.25rem; margin: .125rem 0 0; cursor: pointer; }
.manual-check label { cursor: pointer; }
#recover-remove-others-hint { margin-left: 2rem; font-size: .875rem; }
.manual-hidden { display: none; }
`);

/** Browser helper for WebAuthn base64url conversion and credential serialization. */
const WEBAUTHN_CLIENT_JS = Str.trim(`
const b64uToBytes = (s) => {
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  const raw = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
};
const bytesToB64u = (buf) => {
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
};
const setStatus = (el, msg, isError) => {
  if (!el) return;
  el.textContent = msg;
  el.classList.remove("manual-hidden");
  el.classList.toggle("manual-alert-error", Boolean(isError));
};
const serializeRegistration = (cred) => JSON.stringify({
  id: cred.id,
  rawId: bytesToB64u(cred.rawId),
  type: cred.type,
  response: {
    clientDataJSON: bytesToB64u(cred.response.clientDataJSON),
    attestationObject: bytesToB64u(cred.response.attestationObject),
    transports: typeof cred.response.getTransports === "function" ? cred.response.getTransports() : [],
  },
});
const serializeAssertion = (cred) => JSON.stringify({
  id: cred.id,
  rawId: bytesToB64u(cred.rawId),
  type: cred.type,
  response: {
    clientDataJSON: bytesToB64u(cred.response.clientDataJSON),
    authenticatorData: bytesToB64u(cred.response.authenticatorData),
    signature: bytesToB64u(cred.response.signature),
    userHandle: cred.response.userHandle ? bytesToB64u(cred.response.userHandle) : "",
  },
});
const prepareCreation = (opts) => ({
  ...opts,
  challenge: b64uToBytes(opts.challenge),
  user: { ...opts.user, id: b64uToBytes(opts.user.id) },
  excludeCredentials: (opts.excludeCredentials || []).map((c) => ({ ...c, id: b64uToBytes(c.id) })),
});
const prepareRequest = (opts) => ({
  ...opts,
  challenge: b64uToBytes(opts.challenge),
  allowCredentials: (opts.allowCredentials || []).map((c) => ({ ...c, id: b64uToBytes(c.id) })),
});
`);

interface PageResponseOptions {
  readonly status: number;
  readonly cookies: ReadonlyArray<string>;
  readonly connectSelf?: boolean;
  readonly omitFormAction?: boolean;
}

const buildCsp = (
  nonce: string,
  hasScript: boolean,
  options: Pick<PageResponseOptions, "connectSelf" | "omitFormAction">,
): string => {
  const directives: Array<string> = ["default-src 'none'"];

  if (hasScript) directives.push(`script-src 'nonce-${nonce}'`);

  directives.push(`style-src 'nonce-${nonce}'`);

  if (options.connectSelf === true) directives.push("connect-src 'self'");

  if (options.omitFormAction !== true) directives.push("form-action 'self'");

  directives.push("base-uri 'none'", "frame-ancestors 'none'");

  return Arr.join(directives, "; ");
};

const renderDocument = (
  title: string,
  body: string,
  script: string,
  options: PageResponseOptions,
): Response => {
  const nonce = randomBase64(16);
  const hasScript = script !== "";
  const scriptTag = hasScript ? `<script nonce="${nonce}">\n${script}\n</script>` : "";

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)} — Manual</title>
  <style nonce="${nonce}">${PAGE_CSS}</style>
</head>
<body>
  <main class="manual-page">
    <div class="manual-brand">
      <svg aria-hidden="true" width="28" height="28" viewBox="0 0 24 24" fill="currentColor">
        <path fill-rule="evenodd" d="M2 5Q2 2 5 2H18C8 6 14 18 2 22Z M22 19Q22 22 19 22H6C16 18 10 6 22 2Z"/>
      </svg>
      Manual
    </div>
    <section class="manual-card">
      ${body}
    </section>
  </main>
  ${scriptTag}
</body>
</html>`;

  const headers = new Headers({
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": buildCsp(nonce, hasScript, options),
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
      <a class="manual-btn manual-btn-primary" href="/signin">Sign in</a>
    </div>
    <p>Manual is in early access, with a limited number of workspaces. Each person gets one private
      workspace. You can also
      <a href="${sourceUrl}/blob/42a6b4430f740a0c3a40c33e71f98bd7e5324092/docs/CLOUD.md#first-deploy">self-host Manual</a>
      on your own Cloudflare account.</p>
    ${publicFooter}
  `;

  return renderDocument(title, body, "", { status: 200, cookies: [] });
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

  return renderDocument(title, body, "", { status: 200, cookies: [] });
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

const returnQuery = (returnTo: Option.Option<string>) =>
  Option.match(returnTo, {
    onNone: () => "",
    onSome: (target) => `?returnTo=${encodeURIComponent(target)}`,
  });

const returnValue = (returnTo: Option.Option<string>) => Option.getOrElse(returnTo, () => "/");

const errorBanner = (id: string, error: Option.Option<string>) =>
  Option.match(error, {
    onNone: () => `<div id="${id}" class="manual-alert manual-hidden" role="alert"></div>`,
    onSome: (message) =>
      `<div id="${id}" class="manual-alert manual-alert-error" role="alert">${escapeHtml(message)}</div>`,
  });

export const renderSignInPage = (input: {
  readonly csrf: string;
  readonly returnTo: Option.Option<string>;
  readonly error: Option.Option<string>;
  readonly cookies?: ReadonlyArray<string>;
  readonly status?: number;
}): Response => {
  const qs = returnQuery(input.returnTo);
  const ret = returnValue(input.returnTo);

  const body = `
    <header class="manual-header">
      <h1 id="signin-title" class="manual-title">Sign in to Manual</h1>
      <p class="manual-lead">Open your private workspace with your passkey.</p>
    </header>
    ${errorBanner("signin-status", input.error)}
    <div class="manual-actions">
      <button id="passkey-signin-btn" type="button" class="manual-btn manual-btn-primary">Sign in with passkey</button>
    </div>
    <form id="signin-complete-form" class="manual-hidden" method="POST" action="/signin/complete">
      <input type="hidden" name="csrf" value="${escapeHtml(input.csrf)}">
      <input type="hidden" name="returnTo" value="${escapeHtml(ret)}">
      <input type="hidden" name="challengeId" id="signin-challenge-id" value="">
      <input type="hidden" name="credential" id="signin-credential" value="">
    </form>
    <nav class="manual-nav" aria-label="Account options">
      <a id="link-create" href="/create${escapeHtml(qs)}">Create with an invite</a>
      <a id="link-recover" href="/recover${escapeHtml(qs)}">Use a recovery key</a>
    </nav>
  `;

  const script = Str.trim(`
${WEBAUTHN_CLIENT_JS}
(() => {
  const btn = document.getElementById("passkey-signin-btn");
  const status = document.getElementById("signin-status");
  const form = document.getElementById("signin-complete-form");
  const csrf = form.elements.csrf.value;
  btn.addEventListener("click", async () => {
    if (!navigator.credentials || typeof navigator.credentials.get !== "function") {
      setStatus(status, "Passkeys are not supported in this browser.", true);
      return;
    }
    btn.disabled = true;
    setStatus(status, "Waiting for your passkey...", false);
    try {
      const res = await fetch("/auth/passkey/login/options", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
        body: "{}",
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error?.message || "Could not start passkey sign-in.");
      const cred = await navigator.credentials.get({ publicKey: prepareRequest(data.options) });
      if (!cred) throw new Error("Passkey sign-in was cancelled.");
      document.getElementById("signin-challenge-id").value = data.challengeId;
      document.getElementById("signin-credential").value = serializeAssertion(cred);
      form.submit();
    } catch (err) {
      btn.disabled = false;
      setStatus(status, err instanceof Error ? err.message : "Passkey sign-in failed.", true);
    }
  });
})();
  `);

  return renderDocument("Sign in", body, script, {
    status: input.status ?? 200,
    cookies: input.cookies ?? [],
    connectSelf: true,
  });
};

export const renderCreatePage = (input: {
  readonly csrf: string;
  readonly returnTo: Option.Option<string>;
  readonly error: Option.Option<string>;
  readonly cookies?: ReadonlyArray<string>;
  readonly status?: number;
}): Response => {
  const qs = returnQuery(input.returnTo);
  const ret = returnValue(input.returnTo);

  const body = `
    <header class="manual-header">
      <h1 id="create-title" class="manual-title">Create your workspace</h1>
      <p class="manual-lead">Manual is in private alpha. Use your single-use invite code to create a passkey.</p>
    </header>
    ${errorBanner("create-status", input.error)}
    <form id="create-form" class="manual-form" novalidate>
      <div class="manual-field">
        <label for="invite-code">Invite code</label>
        <input id="invite-code" name="invite" type="text" autocomplete="off" spellcheck="false" required placeholder="mnl_inv_...">
      </div>
      <div class="manual-field">
        <label for="workspace-label">Workspace name (optional)</label>
        <input id="workspace-label" name="label" type="text" maxlength="80" placeholder="Personal">
      </div>
      <div class="manual-actions">
        <button id="passkey-create-btn" type="submit" class="manual-btn manual-btn-primary">Create workspace with passkey</button>
      </div>
    </form>
    <form id="create-complete-form" class="manual-hidden" method="POST" action="/create/complete">
      <input type="hidden" name="csrf" value="${escapeHtml(input.csrf)}">
      <input type="hidden" name="returnTo" value="${escapeHtml(ret)}">
      <input type="hidden" name="invite" id="create-hidden-invite" value="">
      <input type="hidden" name="label" id="create-hidden-label" value="">
      <input type="hidden" name="challengeId" id="create-challenge-id" value="">
      <input type="hidden" name="credential" id="create-credential" value="">
    </form>
    <nav class="manual-nav" aria-label="Account options">
      <a id="link-signin" href="/signin${escapeHtml(qs)}">Already have a workspace? Sign in</a>
    </nav>
  `;

  const script = Str.trim(`
${WEBAUTHN_CLIENT_JS}
(() => {
  const form = document.getElementById("create-form");
  const complete = document.getElementById("create-complete-form");
  const btn = document.getElementById("passkey-create-btn");
  const status = document.getElementById("create-status");
  const csrf = complete.elements.csrf.value;
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const invite = document.getElementById("invite-code").value.trim();
    const label = document.getElementById("workspace-label").value.trim();
    if (!invite) {
      setStatus(status, "Enter your invite code.", true);
      return;
    }
    if (!navigator.credentials || typeof navigator.credentials.create !== "function") {
      setStatus(status, "Passkeys are not supported in this browser.", true);
      return;
    }
    btn.disabled = true;
    setStatus(status, "Verifying invite and waiting for your passkey...", false);
    try {
      const res = await fetch("/auth/passkey/register/options", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
        body: JSON.stringify({ invite, label }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error?.message || "Could not verify invite.");
      const cred = await navigator.credentials.create({ publicKey: prepareCreation(data.options) });
      if (!cred) throw new Error("Passkey creation was cancelled.");
      document.getElementById("create-hidden-invite").value = invite;
      document.getElementById("create-hidden-label").value = label;
      document.getElementById("create-challenge-id").value = data.challengeId;
      document.getElementById("create-credential").value = serializeRegistration(cred);
      complete.submit();
    } catch (err) {
      btn.disabled = false;
      setStatus(status, err instanceof Error ? err.message : "Workspace creation failed.", true);
    }
  });
})();
  `);

  return renderDocument("Create workspace", body, script, {
    status: input.status ?? 200,
    cookies: input.cookies ?? [],
    connectSelf: true,
  });
};

export const renderRecoveryPage = (input: {
  readonly csrf: string;
  readonly returnTo: Option.Option<string>;
  readonly error: Option.Option<string>;
  readonly cookies?: ReadonlyArray<string>;
  readonly status?: number;
}): Response => {
  const qs = returnQuery(input.returnTo);
  const ret = returnValue(input.returnTo);

  const body = `
    <header class="manual-header">
      <h1 id="recover-title" class="manual-title">Recover workspace access</h1>
      <p class="manual-lead">Use your recovery key to add a passkey. You’ll get a new recovery key to save.</p>
    </header>
    <div id="recover-notice" class="manual-alert">
      Existing passkeys and connected agents are not revoked automatically.
    </div>
    ${errorBanner("recover-status", input.error)}
    <form id="recover-form" class="manual-form" novalidate>
      <div class="manual-field">
        <label for="recovery-key-input">Recovery key</label>
        <input id="recovery-key-input" name="recoveryKey" type="password" autocomplete="off" spellcheck="false" required placeholder="mnl_rec_....SPACE">
      </div>
      <div class="manual-field">
        <div class="manual-check">
          <input id="recover-remove-others" type="checkbox" aria-describedby="recover-remove-others-hint">
          <label for="recover-remove-others">A device was lost or stolen. Remove all other passkeys and sign out every browser.</label>
        </div>
        <p id="recover-remove-others-hint" class="manual-lead">Only your new passkey will work. Agents and paired tablets will stay connected.</p>
      </div>
      <div class="manual-actions">
        <button id="passkey-recover-btn" type="submit" class="manual-btn manual-btn-primary">Verify key and add passkey</button>
      </div>
    </form>
    <form id="recover-complete-form" class="manual-hidden" method="POST" action="/recover/complete">
      <input type="hidden" name="csrf" value="${escapeHtml(input.csrf)}">
      <input type="hidden" name="returnTo" value="${escapeHtml(ret)}">
      <input type="hidden" name="recoveryKey" id="recover-hidden-key" value="">
      <input type="hidden" name="removeOthers" id="recover-hidden-remove-others" value="">
      <input type="hidden" name="challengeId" id="recover-challenge-id" value="">
      <input type="hidden" name="credential" id="recover-credential" value="">
    </form>
    <nav class="manual-nav" aria-label="Account options">
      <a id="link-signin" href="/signin${escapeHtml(qs)}">Back to sign in</a>
    </nav>
  `;

  const script = Str.trim(`
${WEBAUTHN_CLIENT_JS}
(() => {
  const form = document.getElementById("recover-form");
  const complete = document.getElementById("recover-complete-form");
  const btn = document.getElementById("passkey-recover-btn");
  const status = document.getElementById("recover-status");
  const csrf = complete.elements.csrf.value;
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const recoveryKey = document.getElementById("recovery-key-input").value.trim();
    const removeOthers = document.getElementById("recover-remove-others").checked;
    if (!recoveryKey) {
      setStatus(status, "Enter your recovery key.", true);
      return;
    }
    if (!navigator.credentials || typeof navigator.credentials.create !== "function") {
      setStatus(status, "Passkeys are not supported in this browser.", true);
      return;
    }
    btn.disabled = true;
    setStatus(status, "Checking recovery key and waiting for your new passkey...", false);
    try {
      const res = await fetch("/auth/recover/options", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
        body: JSON.stringify({ recoveryKey, removeOthers }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error?.message || "Recovery key could not be verified.");
      const cred = await navigator.credentials.create({ publicKey: prepareCreation(data.options) });
      if (!cred) throw new Error("Passkey creation was cancelled.");
      document.getElementById("recover-hidden-key").value = recoveryKey;
      document.getElementById("recover-hidden-remove-others").value = removeOthers ? "yes" : "";
      document.getElementById("recover-challenge-id").value = data.challengeId;
      document.getElementById("recover-credential").value = serializeRegistration(cred);
      complete.submit();
    } catch (err) {
      btn.disabled = false;
      setStatus(status, err instanceof Error ? err.message : "Recovery failed.", true);
    }
  });
})();
  `);

  return renderDocument("Recover workspace", body, script, {
    status: input.status ?? 200,
    cookies: input.cookies ?? [],
    connectSelf: true,
  });
};

export const renderNewRecoveryKeyPage = (input: {
  readonly csrf: string;
  readonly error: Option.Option<string>;
  readonly cookies?: ReadonlyArray<string>;
  readonly status?: number;
}): Response => {
  const body = `
    <header class="manual-header">
      <h1 id="new-recovery-key-title" class="manual-title">Create a new recovery key</h1>
      <p class="manual-lead">Use this if you lost your recovery key, never saw it, or think someone else has it.</p>
    </header>
    <div id="new-recovery-key-notice" class="manual-alert">
      Your current recovery key stops working. The new one is shown once. Confirm with your passkey to continue.
    </div>
    ${errorBanner("new-recovery-key-status", input.error)}
    <div class="manual-actions">
      <button id="new-recovery-key-btn" type="button" class="manual-btn manual-btn-primary">Confirm with passkey</button>
    </div>
    <form id="new-recovery-key-form" class="manual-hidden" method="POST" action="/recovery-key/complete">
      <input type="hidden" name="csrf" value="${escapeHtml(input.csrf)}">
      <input type="hidden" name="challengeId" id="new-recovery-key-challenge-id" value="">
      <input type="hidden" name="credential" id="new-recovery-key-credential" value="">
    </form>
    <nav class="manual-nav" aria-label="Workspace">
      <a id="link-workspace" href="/">Back to your workspace</a>
    </nav>
  `;

  const script = Str.trim(`
${WEBAUTHN_CLIENT_JS}
(() => {
  const btn = document.getElementById("new-recovery-key-btn");
  const status = document.getElementById("new-recovery-key-status");
  const form = document.getElementById("new-recovery-key-form");
  const csrf = form.elements.csrf.value;
  btn.addEventListener("click", async () => {
    if (!navigator.credentials || typeof navigator.credentials.get !== "function") {
      setStatus(status, "Passkeys are not supported in this browser.", true);
      return;
    }
    btn.disabled = true;
    setStatus(status, "Waiting for your passkey...", false);
    try {
      const res = await fetch("/auth/recovery-key/options", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
        body: "{}",
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error?.message || "Could not start the confirmation.");
      const cred = await navigator.credentials.get({ publicKey: prepareRequest(data.options) });
      if (!cred) throw new Error("Passkey confirmation was cancelled.");
      document.getElementById("new-recovery-key-challenge-id").value = data.challengeId;
      document.getElementById("new-recovery-key-credential").value = serializeAssertion(cred);
      form.submit();
    } catch (err) {
      btn.disabled = false;
      setStatus(status, err instanceof Error ? err.message : "Passkey confirmation failed.", true);
    }
  });
})();
  `);

  return renderDocument("New recovery key", body, script, {
    status: input.status ?? 200,
    cookies: input.cookies ?? [],
    connectSelf: true,
  });
};

/** What happened to the recovery key this one replaces, and to everything else. */
type Replaced =
  | { readonly kind: "key_only" }
  | {
      readonly kind: "recovered" | "others_removed";
      readonly existingPasskeys: number;
      readonly activeGrants: number;
    };

const counted = (count: number, singular: string, plural: string) =>
  `<strong>${count}</strong> ${count === 1 ? singular : plural}`;

const replacedText = (replaced: Replaced): string => {
  switch (replaced.kind) {
    case "key_only":
      return `Your previous recovery key is now invalid. Your passkeys, signed-in browsers and
          connected agents have not changed.`;
    case "others_removed":
      // A new tab: leaving this page would lose the key.
      return `Your previous recovery key is now invalid.
          ${counted(replaced.existingPasskeys, "other passkey was", "other passkeys were")} removed and every other browser was signed out.
          ${counted(replaced.activeGrants, "agent remains", "agents remain")} connected. You can disconnect agents on
          <a id="recovery-agents-link" href="/#connected-clients" target="_blank" rel="noopener">your workspace page (opens in a new tab)</a>.
          Paired tablets stay connected. Ask whoever runs this Manual to remove a lost one.`;
    case "recovered":
      return `Your previous recovery key is now invalid. Nothing else was revoked automatically.
          ${counted(replaced.existingPasskeys, "previous passkey", "previous passkeys")} and
          ${counted(replaced.activeGrants, "client grant", "client grants")} remain active.
          You can revoke client grants from your workspace page if a device was lost.`;
  }
};

export const renderShowRecoveryKeyPage = (input: {
  readonly spaceId: SpaceId;
  readonly recoveryKey: string;
  readonly returnTo: Option.Option<string>;
  readonly replaced?: Replaced;
  readonly cookies?: ReadonlyArray<string>;
}): Response => {
  const nextHref = returnValue(input.returnTo);
  const nextLabel = Option.isSome(input.returnTo) ? "Continue to approve client" : "Open workspace";

  const impact =
    input.replaced === undefined
      ? ""
      : `<div id="recovery-impact" class="manual-alert">
          ${replacedText(input.replaced)}
        </div>`;

  const body = `
    <header class="manual-header">
      <h1 id="recovery-key-title" class="manual-title">Save your recovery key</h1>
      <p id="recovery-key-warning" class="manual-lead">You’ll only see this key once. Save it in a password manager before you continue.</p>
    </header>
    ${impact}
    <dl class="manual-meta">
      <dt>Workspace</dt>
      <dd id="workspace-id">${escapeHtml(input.spaceId)}</dd>
      <dt>Recovery key (shown once)</dt>
      <dd><code id="recovery-key" class="manual-code" data-recovery-key="${escapeHtml(input.recoveryKey)}">${escapeHtml(input.recoveryKey)}</code></dd>
    </dl>
    <div id="copy-status" class="manual-alert manual-hidden" role="status"></div>
    <div class="manual-actions">
      <button id="copy-recovery-key" type="button" class="manual-btn">Copy recovery key</button>
    </div>
    <div class="manual-form">
      <label class="manual-check">
        <input id="recovery-saved-checkbox" type="checkbox">
        <span>I have saved this recovery key somewhere safe.</span>
      </label>
      <div class="manual-actions">
        <a id="continue-btn" class="manual-btn manual-btn-primary" href="${escapeHtml(nextHref)}">${escapeHtml(nextLabel)}</a>
      </div>
    </div>
  `;

  const script = Str.trim(`
(() => {
  const copyBtn = document.getElementById("copy-recovery-key");
  const codeEl = document.getElementById("recovery-key");
  const statusEl = document.getElementById("copy-status");
  const checkbox = document.getElementById("recovery-saved-checkbox");
  const cont = document.getElementById("continue-btn");
  copyBtn.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(codeEl.textContent || "");
      statusEl.textContent = "Recovery key copied to clipboard.";
      statusEl.classList.remove("manual-hidden");
    } catch {
      statusEl.textContent = "Copy failed — select and copy the key manually.";
      statusEl.classList.remove("manual-hidden");
    }
  });
  const sync = () => {
    cont.setAttribute("aria-disabled", checkbox.checked ? "false" : "true");
  };
  checkbox.addEventListener("change", sync);
  cont.addEventListener("click", (e) => {
    if (!checkbox.checked) {
      e.preventDefault();
      statusEl.textContent = "Confirm that you saved your recovery key before continuing.";
      statusEl.classList.remove("manual-hidden");
    }
  });
  sync();
})();
  `);

  return renderDocument("Save recovery key", body, script, {
    status: 200,
    cookies: input.cookies ?? [],
  });
};

export const renderConsentPage = (input: {
  readonly csrf: string;
  readonly spaceId: SpaceId;
  readonly workspaceLabel: string;
  readonly clientId: string;
  readonly clientName: string;
  readonly redirectUri: string;
  readonly redirectHost: string;
  readonly codeChallenge: string;
  readonly scope: string;
  readonly resource: string;
  readonly state: Option.Option<string>;
  readonly cookies?: ReadonlyArray<string>;
}): Response => {
  const stateInput = Option.match(input.state, {
    onNone: () => "",
    onSome: (value) => `<input type="hidden" name="state" value="${escapeHtml(value)}">`,
  });

  const switchReturnTo = canonicalAuthorizeReturnTo(input);

  const body = `
    <header class="manual-header">
      <h1 id="consent-title" class="manual-title">Approve access</h1>
      <p class="manual-lead">Check the client and where it will send you before approving access to your workspace.</p>
    </header>
    <dl class="manual-meta">
      <dt>Workspace</dt>
      <dd id="consent-workspace">${escapeHtml(input.workspaceLabel)} (${escapeHtml(input.spaceId)})</dd>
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
    <form id="consent-form" class="manual-form" method="POST" action="/authorize">
      <input type="hidden" name="csrf" value="${escapeHtml(input.csrf)}">
      <input type="hidden" name="space_id" value="${escapeHtml(input.spaceId)}">
      <input type="hidden" name="response_type" value="code">
      <input type="hidden" name="client_id" value="${escapeHtml(input.clientId)}">
      <input type="hidden" name="redirect_uri" value="${escapeHtml(input.redirectUri)}">
      <input type="hidden" name="code_challenge" value="${escapeHtml(input.codeChallenge)}">
      <input type="hidden" name="code_challenge_method" value="S256">
      <input type="hidden" name="scope" value="${escapeHtml(input.scope)}">
      <input type="hidden" name="resource" value="${escapeHtml(input.resource)}">
      ${stateInput}
      <div class="manual-actions">
        <button id="consent-approve-btn" type="submit" name="decision" value="approve" class="manual-btn manual-btn-primary">Approve access</button>
        <button id="consent-deny-btn" type="submit" name="decision" value="deny" class="manual-btn">Deny</button>
      </div>
    </form>
    <form id="signout-form" class="manual-nav" method="POST" action="/signout">
      <input type="hidden" name="csrf" value="${escapeHtml(input.csrf)}">
      <input type="hidden" name="returnTo" value="${escapeHtml(switchReturnTo)}">
      <button id="signout-btn" type="submit" class="manual-btn">Sign out or switch workspace</button>
    </form>
  `;

  // Omit `form-action` on consent only: Chromium enforces `form-action` on every redirect hop after
  // `POST /authorize` (e.g. a client callback forwarding 308 to another origin or a private-use
  // scheme), which we cannot predict. This page has no script, escapes all dynamic values, and
  // `POST /authorize` validates the registered `redirect_uri`, CSRF token and `Origin` server-side.
  return renderDocument("Approve access", body, "", {
    status: 200,
    cookies: input.cookies ?? [],
    omitFormAction: true,
  });
};

export const renderWorkspacePage = (input: {
  readonly csrf: string;
  readonly spaceId: SpaceId;
  readonly label: string;
  readonly passkeyCount: number;
  readonly grants: ReadonlyArray<WorkspaceGrantSummary>;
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
            (grant) => `<li class="manual-grant-item" data-grant-id="${escapeHtml(grant.id)}">
              <span><strong>${escapeHtml(grant.clientName)}</strong> (${escapeHtml(grant.scope)})</span>
              <form method="POST" action="/grants/revoke">
                <input type="hidden" name="csrf" value="${escapeHtml(input.csrf)}">
                <input type="hidden" name="grantId" value="${escapeHtml(grant.id)}">
                <button type="submit" class="manual-btn manual-btn-danger" aria-label="Revoke ${escapeHtml(grant.clientName)}">Revoke</button>
              </form>
            </li>`,
          ),
          "",
        )}</ul>`;

  const body = `
    <header class="manual-header">
      <h1 id="workspace-title" class="manual-title">${escapeHtml(input.label)}</h1>
      <p class="manual-lead">Signed in to your private Manual workspace.</p>
    </header>
    <dl class="manual-meta">
      <dt>Workspace ID</dt>
      <dd id="workspace-id">${escapeHtml(input.spaceId)}</dd>
      <dt>MCP server URL</dt>
      <dd><code id="workspace-mcp-url" class="manual-code">${escapeHtml(input.mcpUrl)}</code></dd>
      <dt>${input.passkeyCount === 1 ? "Passkey" : "Passkeys"}</dt>
      <dd id="workspace-passkeys">${input.passkeyCount}</dd>
      ${pluginRow}
    </dl>
    <section id="connected-clients" aria-label="Connected clients">
      <h2>Connected clients</h2>
      ${grantsHtml}
    </section>
    <section id="workspace-recovery" aria-label="Recovery key">
      <h2>Recovery key</h2>
      <p class="manual-lead">If you lost your key or never saw it, create a new one. The old key will stop working.</p>
      <div class="manual-actions">
        <a id="link-new-recovery-key" class="manual-btn" href="/recovery-key">Create a new recovery key</a>
      </div>
    </section>
    <form id="signout-form" class="manual-nav" method="POST" action="/signout">
      <input type="hidden" name="csrf" value="${escapeHtml(input.csrf)}">
      <button id="signout-btn" type="submit" class="manual-btn">Sign out</button>
    </form>
  `;

  return renderDocument("Workspace", body, "", {
    status: 200,
    cookies: input.cookies ?? [],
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

  return renderDocument(input.title, body, "", {
    status: input.status ?? 400,
    cookies: input.cookies ?? [],
  });
};
