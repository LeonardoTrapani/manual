// Server-rendered HTML pages for Manual Cloud identity and OAuth consent.
//
// Markup and CSS stay together here with stable ids and classes so design styling can be layered on
// without touching routes or forms. Every page uses a per-response CSP nonce, blocks framing,
// disables third-party assets, strips referrers and opts out of caching.

import { Option, pipe } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { randomBase64 } from "manual/src/core/ids.ts";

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

const BARE_CSS = Str.trim(`
:root { color-scheme: light dark; font-family: system-ui, -apple-system, sans-serif; }
body { margin: 0; padding: 2rem 1rem; line-height: 1.5; }
.manual-page { max-width: 30rem; margin: 0 auto; }
.manual-card { border: 1px solid currentColor; border-radius: 0.5rem; padding: 1.5rem; }
.manual-header { margin-bottom: 1.25rem; }
.manual-title { margin: 0 0 0.25rem; font-size: 1.35rem; }
.manual-lead { margin: 0; opacity: 0.8; font-size: 0.95rem; }
.manual-form { display: grid; gap: 1rem; }
.manual-field { display: grid; gap: 0.35rem; }
.manual-field label { font-weight: 600; font-size: 0.9rem; }
.manual-field input { padding: 0.55rem 0.65rem; font: inherit; border: 1px solid currentColor; border-radius: 0.35rem; background: transparent; color: inherit; }
.manual-actions { display: flex; flex-wrap: wrap; gap: 0.75rem; align-items: center; margin-top: 0.5rem; }
.manual-btn { display: inline-block; padding: 0.6rem 1rem; font: inherit; font-weight: 600; border: 1px solid currentColor; border-radius: 0.35rem; cursor: pointer; text-decoration: none; color: inherit; background: transparent; }
.manual-btn-primary { background: currentColor; }
.manual-btn-primary span, .manual-btn-primary { color: Canvas; background: CanvasText; border-color: CanvasText; }
.manual-btn-danger { color: #b42318; border-color: #b42318; }
.manual-alert { padding: 0.75rem; border: 1px solid currentColor; border-radius: 0.35rem; font-size: 0.9rem; margin-bottom: 1rem; }
.manual-alert-error { border-color: #b42318; color: #b42318; }
.manual-code { display: block; padding: 0.75rem; border: 1px dashed currentColor; border-radius: 0.35rem; font-family: ui-monospace, SFMono-Regular, monospace; font-size: 0.9rem; word-break: break-all; user-select: all; }
.manual-meta { display: grid; gap: 0.5rem; margin: 1rem 0; }
.manual-meta dt { font-size: 0.8rem; opacity: 0.75; }
.manual-meta dd { margin: 0; font-weight: 600; word-break: break-all; }
.manual-list { margin: 0.5rem 0 1rem; padding-left: 1.25rem; }
.manual-grants { list-style: none; padding: 0; margin: 0.75rem 0 1rem; display: grid; gap: 0.5rem; }
.manual-grant-item { display: flex; justify-content: space-between; align-items: center; gap: 0.75rem; padding: 0.6rem; border: 1px solid currentColor; border-radius: 0.35rem; }
.manual-nav { margin-top: 1.25rem; padding-top: 1rem; border-top: 1px solid currentColor; display: flex; flex-wrap: wrap; gap: 1rem; font-size: 0.9rem; }
.manual-nav a { color: inherit; }
.manual-check { display: flex; gap: 0.5rem; align-items: flex-start; font-size: 0.9rem; }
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
  <style nonce="${nonce}">${BARE_CSS}</style>
</head>
<body>
  <main class="manual-page">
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
      <a id="link-create" href="/create${escapeHtml(qs)}">Create workspace with an invite</a>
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
      <p class="manual-lead">Private alpha: enter your single-use invite code and create a passkey.</p>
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
      <p class="manual-lead">Enter your recovery key to add a new passkey and receive a replacement recovery key.</p>
    </header>
    <div id="recover-notice" class="manual-alert">
      Signing in with a recovery key rotates the recovery key and adds a new passkey. Existing passkeys and connected MCP clients are not revoked automatically.
      If a device was lost or stolen, use the option below.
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
          <label for="recover-remove-others">A device was lost or stolen: remove all my other passkeys and sign out every browser</label>
        </div>
        <p id="recover-remove-others-hint" class="manual-lead">Afterwards you can sign in only with the passkey you create now. Connected agents and paired tablets stay connected.</p>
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

const replacedText = (replaced: Replaced): string => {
  switch (replaced.kind) {
    case "key_only":
      return `Your previous recovery key is now invalid. Your passkeys, signed-in browsers and
          connected agents have not changed.`;
    case "others_removed":
      // A new tab: leaving this page would lose the key.
      return `Your previous recovery key is now invalid.
          <strong>${replaced.existingPasskeys}</strong> other passkey(s) were removed and every other browser was signed out.
          <strong>${replaced.activeGrants}</strong> connected agent(s) stay connected. You can disconnect them on
          <a id="recovery-agents-link" href="/#connected-clients" target="_blank" rel="noopener">your workspace page (opens in a new tab)</a>.
          Paired tablets stay connected too: ask whoever runs this Manual to remove a lost one.`;
    case "recovered":
      return `Your previous recovery key is now invalid. Nothing else was revoked automatically:
          <strong>${replaced.existingPasskeys}</strong> previous passkey(s) and
          <strong>${replaced.activeGrants}</strong> active client grant(s) remain active.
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
      <p id="recovery-key-warning" class="manual-lead">Shown once. Store it in a password manager before continuing — it cannot be recovered later.</p>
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

  const body = `
    <header class="manual-header">
      <h1 id="consent-title" class="manual-title">Approve access</h1>
      <p class="manual-lead">An MCP client is requesting access to your Manual workspace.</p>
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
      <p>This client will be able to:</p>
      <ul class="manual-list">
        <li>Read handwritten notes and annotations from your Supernote</li>
        <li>Publish and update documents in this workspace</li>
        <li>List workspace projects, sessions and documents</li>
      </ul>
    </section>
    <form id="consent-form" class="manual-form" method="POST" action="/authorize">
      <input type="hidden" name="csrf" value="${escapeHtml(input.csrf)}">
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
      <button id="signout-btn" type="submit" class="manual-btn">Sign out / switch workspace</button>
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
      `<dt>Supernote plugin</dt><dd><a id="workspace-plugin-link" href="${escapeHtml(url)}">${escapeHtml(url)}</a></dd>`,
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
                <button type="submit" class="manual-btn manual-btn-danger">Revoke</button>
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
      <dt>Passkeys</dt>
      <dd id="workspace-passkeys">${input.passkeyCount}</dd>
      ${pluginRow}
    </dl>
    <section id="connected-clients" aria-label="Connected clients">
      <h2>Connected clients</h2>
      ${grantsHtml}
    </section>
    <section id="workspace-recovery" aria-label="Recovery key">
      <h2>Recovery key</h2>
      <p class="manual-lead">Lost it, or never saw it? Create a new one; the old one stops working.</p>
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
