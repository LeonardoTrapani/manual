// Browser pages for Better Auth Google sign-in, OAuth 2.1 consent, workspace management, and
// capacity cap. Keeps edits around `homePage` minimal so parallel UI work on `/` merges cleanly.

import { Context, Effect, Layer, Option } from "effect";
import * as Str from "effect/String";
import { failWith } from "manual/src/api/web.ts";
import type { AppError } from "manual/src/core/errors.ts";

import { GatewayConfig, LOOPBACK_HOSTS, type PublicOriginInfo } from "../config.ts";
import { AuthService } from "./betterAuth.ts";
import { ensureCsrf, readForm, redirectResponse, verifyCsrf } from "./httpUtils.ts";
import {
  renderConsentPage,
  renderErrorPage,
  renderFullPage,
  renderPrivacyPage,
  renderPublicHomePage,
  renderSignInPage,
  renderTermsPage,
  renderWorkspacePage,
} from "./pages.ts";
import { Spaces } from "./spaces.ts";

const displayRedirectHost = (raw: string): string => {
  if (!URL.canParse(raw)) return raw;

  const url = new URL(raw);

  if (url.protocol === "https:" || url.protocol === "http:") return url.host;

  return url.host.length > 0 ? `${url.protocol}//${url.host}` : raw;
};

const queryStringOf = (url: URL): Option.Option<string> =>
  Str.startsWith("?")(url.search) && url.search.length > 1
    ? Option.some(Str.slice(1)(url.search))
    : Option.none();

const workspaceLabelOf = (name: string, email: string): string => {
  const trimmed = Str.trim(name);

  if (trimmed.length > 0) return Str.takeLeft(trimmed, 80);

  const fallback = Str.trim(email);

  return fallback.length > 0 ? Str.takeLeft(fallback, 80) : "Personal";
};

export class AuthPages extends Context.Service<
  AuthPages,
  {
    readonly handle: (
      request: Request,
      workerUrl: Option.Option<string>,
    ) => Effect.Effect<Option.Option<Response>, AppError, AuthService>;
    readonly publicInfo: (
      request: Request,
      workerUrl: Option.Option<string>,
    ) => Effect.Effect<PublicOriginInfo, AppError>;
  }
>()("@manual/cloud/gateway/authPages", {
  make: Effect.gen(function* () {
    const config = yield* GatewayConfig;
    const spaces = yield* Spaces;

    const publicInfo = Effect.fn("AuthPages.publicInfo")(function* (
      request: Request,
      workerUrl: Option.Option<string>,
    ) {
      const info = yield* config.resolve(workerUrl);
      const host = new URL(request.url).hostname;

      if (info.isLoopback && !LOOPBACK_HOSTS.has(host)) {
        return yield* failWith(
          403,
          "loopback_only",
          "Loopback configuration cannot serve remote hosts",
        );
      }

      return info;
    });

    const ensureWorkspace = (userId: string, label: string) =>
      Effect.gen(function* () {
        const auth = yield* AuthService;

        const outcome = yield* auth.ensureUserSpace(userId, spaces.reserve(label), (space) =>
          Effect.asVoid(spaces.removeFromRegistry(space)),
        );

        if (outcome.kind === "full") return outcome;

        yield* spaces.ensureProvisioned(outcome.spaceId, label);

        return outcome;
      });

    const homePage = Effect.fn("AuthPages.homePage")(function* (
      request: Request,
      info: PublicOriginInfo,
    ) {
      const auth = yield* AuthService;
      const session = yield* auth.getSession(request);

      if (Option.isNone(session)) return renderPublicHomePage();

      const csrf = ensureCsrf(request, info);

      const label = workspaceLabelOf(session.value.name, session.value.email);
      const space = yield* ensureWorkspace(session.value.userId, label);

      if (space.kind === "full") {
        yield* auth.deleteUserById(session.value.userId).pipe(Effect.ignore);

        return yield* auth.signOut(request, "/full");
      }

      const grants = yield* auth.listUserGrants(session.value.userId);

      return renderWorkspacePage({
        csrf: csrf.token,
        spaceId: space.spaceId,
        label,
        email: session.value.email,
        grants,
        mcpUrl: info.resourceUrl,
        pluginUrl: info.pluginUrl,
        cookies: csrf.setCookies,
      });
    });

    const signInPage = Effect.fn("AuthPages.signInPage")(function* (
      request: Request,
      info: PublicOriginInfo,
    ) {
      const csrf = ensureCsrf(request, info);
      const oauthQuery = queryStringOf(new URL(request.url));

      return renderSignInPage({
        csrf: csrf.token,
        oauthQuery,
        error: Option.none(),
        cookies: csrf.setCookies,
      });
    });

    const signInGoogle = Effect.fn("AuthPages.signInGoogle")(function* (
      request: Request,
      info: PublicOriginInfo,
    ) {
      const auth = yield* AuthService;
      const form = yield* readForm(request);

      yield* verifyCsrf(request, info, form.get("csrf") ?? "");

      const rawOAuthQuery = Option.filter(
        Option.fromNullOr(form.get("oauth_query")),
        (value) => value.length > 0,
      );

      return yield* auth.startGoogleSignIn(request, rawOAuthQuery, "/");
    });

    /** The homepage's "Sign in with Google" link: a plain sign-in, with no OAuth request to resume. */
    const signInGoogleLink = Effect.fn("AuthPages.signInGoogleLink")(function* (request: Request) {
      const auth = yield* AuthService;

      return yield* auth.startGoogleSignIn(request, Option.none(), "/");
    });

    const consentGet = Effect.fn("AuthPages.consentGet")(function* (
      request: Request,
      info: PublicOriginInfo,
    ) {
      const auth = yield* AuthService;
      const rawQuery = queryStringOf(new URL(request.url));

      if (Option.isNone(rawQuery)) {
        return renderErrorPage({
          title: "Invalid authorization request",
          message: "Missing authorization query parameters.",
          status: 400,
        });
      }

      const valid = yield* auth.verifyOAuthQuery(rawQuery.value);

      if (!valid) {
        return renderErrorPage({
          title: "Invalid authorization request",
          message: "Authorization request expired or signature is invalid.",
          status: 400,
        });
      }

      const session = yield* auth.getSession(request);
      const csrf = ensureCsrf(request, info);

      if (Option.isNone(session)) {
        return redirectResponse(`/signin?${rawQuery.value}`, csrf.setCookies);
      }

      const label = workspaceLabelOf(session.value.name, session.value.email);
      const space = yield* ensureWorkspace(session.value.userId, label);

      if (space.kind === "full") {
        yield* auth.deleteUserById(session.value.userId).pipe(Effect.ignore);

        return yield* auth.signOut(request, "/full");
      }

      const params = new URLSearchParams(rawQuery.value);
      const clientId = params.get("client_id") ?? "";
      const redirectUri = params.get("redirect_uri") ?? "";
      const scope = params.get("scope") ?? "manual";
      const client = yield* auth.lookupOAuthClient(clientId);

      const clientName = Option.match(client, {
        onNone: () => clientId,
        onSome: (found) => found.clientName,
      });

      return renderConsentPage({
        csrf: csrf.token,
        spaceId: space.spaceId,
        userEmail: session.value.email,
        clientName,
        redirectUri,
        redirectHost: displayRedirectHost(redirectUri),
        scope,
        oauthQuery: rawQuery.value,
        cookies: csrf.setCookies,
      });
    });

    const consentPost = Effect.fn("AuthPages.consentPost")(function* (
      request: Request,
      info: PublicOriginInfo,
    ) {
      const auth = yield* AuthService;
      const form = yield* readForm(request);

      yield* verifyCsrf(request, info, form.get("csrf") ?? "");

      const session = yield* auth.getSession(request);

      if (Option.isNone(session)) {
        return renderErrorPage({
          title: "Session expired",
          message: "Your sign-in session expired. Restart authorization from your MCP client.",
          status: 401,
        });
      }

      const oauthQuery = form.get("oauth_query") ?? "";
      const approve = form.get("decision") === "approve";
      const submitted = yield* auth.submitConsent(request, oauthQuery, approve);

      if (approve && Option.isSome(submitted.grant)) {
        const label = workspaceLabelOf(session.value.name, session.value.email);
        const space = yield* ensureWorkspace(session.value.userId, label);

        if (space.kind === "ready") {
          const { clientId, clientName, consentId, scopes } = submitted.grant.value;

          yield* spaces.ensureOAuthGrant(space.spaceId, {
            id: consentId,
            clientId,
            clientName,
            scope: scopes,
            resource: info.resourceUrl,
          });
        }
      }

      return redirectResponse(submitted.redirectUrl);
    });

    const revokeGrant = Effect.fn("AuthPages.revokeGrant")(function* (
      request: Request,
      info: PublicOriginInfo,
    ) {
      const auth = yield* AuthService;
      const form = yield* readForm(request);

      yield* verifyCsrf(request, info, form.get("csrf") ?? "");

      const session = yield* auth.getSession(request);

      if (Option.isNone(session)) return redirectResponse("/signin");

      const grantId = form.get("grantId") ?? "";

      if (grantId !== "") {
        const revoked = yield* auth.revokeUserGrant(session.value.userId, grantId);

        if (Option.isSome(revoked)) {
          const space = yield* auth.lookupUserSpace(session.value.userId);

          if (Option.isSome(space)) {
            yield* spaces.revokeCredential(space.value, revoked.value).pipe(
              Effect.catchIf(
                (err) => err.code === "space_not_found",
                () => Effect.succeed(false),
              ),
            );
          }
        }
      }

      return redirectResponse("/");
    });

    const signOut = Effect.fn("AuthPages.signOut")(function* (
      request: Request,
      info: PublicOriginInfo,
    ) {
      const auth = yield* AuthService;
      const form = yield* readForm(request);

      yield* verifyCsrf(request, info, form.get("csrf") ?? "");

      return yield* auth.signOut(request, "/signin");
    });

    const dispatch = (
      method: string,
      pathname: string,
      request: Request,
      info: PublicOriginInfo,
    ): Option.Option<Effect.Effect<Response, AppError, AuthService>> => {
      switch (`${method} ${pathname}`) {
        case "GET /":
          return Option.some(homePage(request, info));
        case "GET /privacy":
          return Option.some(Effect.sync(renderPrivacyPage));
        case "GET /terms":
          return Option.some(Effect.sync(renderTermsPage));
        case "GET /signin":
          return Option.some(signInPage(request, info));
        case "GET /signin/google":
          return Option.some(signInGoogleLink(request));
        case "POST /signin/google":
          return Option.some(signInGoogle(request, info));
        case "GET /consent":
          return Option.some(consentGet(request, info));
        case "POST /consent":
          return Option.some(consentPost(request, info));
        case "POST /grants/revoke":
          return Option.some(revokeGrant(request, info));
        case "POST /signout":
          return Option.some(signOut(request, info));
        case "GET /full":
          return Option.some(Effect.succeed(renderFullPage()));
        default:
          return Option.none();
      }
    };

    const handle = Effect.fn("AuthPages.handle")(function* (
      request: Request,
      workerUrl: Option.Option<string>,
    ) {
      const { pathname } = new URL(request.url);
      const info = yield* publicInfo(request, workerUrl);

      return yield* Effect.transposeOption(dispatch(request.method, pathname, request, info));
    });

    return { handle, publicInfo };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
