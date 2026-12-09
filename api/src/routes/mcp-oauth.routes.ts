/**
 * OAuth 2.1 endpoints that let MCP clients connect with just the server URL.
 *
 * Flow (all standard, nothing client-specific):
 *   1. Client POSTs to /api/mcp without a token → 401 + WWW-Authenticate
 *      pointing at RFC 9728 resource metadata.
 *   2. Client discovers this AS (RFC 8414), registers itself (RFC 7591),
 *      and opens /api/oauth/mcp/authorize in the user's browser.
 *   3. User signs in with their Mako session (redirected to /login first if
 *      needed), picks a workspace on the consent page, and approves.
 *   4. Client exchanges the code (PKCE S256) at /api/oauth/mcp/token and
 *      calls /api/mcp with `Authorization: Bearer mcpat_…`.
 *
 * The well-known documents are mounted at the domain root in src/index.ts;
 * everything else lives under /api/oauth/mcp via register-routes.ts.
 */
import { Hono, type Context } from "hono";
import { getCookie } from "hono/cookie";

import { sessionManager } from "../auth/session";
import {
  ACP_MCP_CLIENT_ID,
  MCP_OAUTH_SCOPES,
  McpOAuthGrantError,
  createAuthorizationCode,
  exchangeAuthorizationCode,
  getOAuthClient,
  parseMcpOAuthScopes,
  refreshAccessToken,
  registerOAuthClient,
} from "../auth/mcp-oauth.service";
import { workspaceService } from "../services/workspace.service";
import { authMessagePage } from "../auth/auth-page";
import { AUTHORIZE_PATH, consentPage } from "../auth/mcp-consent-page";
import { loggers } from "../logging";

const logger = loggers.auth();

/**
 * Whether `host` is this service's own direct Cloud Run hostname. Cloud Run
 * routes by Host, so a request carrying another service's run.app name never
 * reaches us; on Cloud Run (K_SERVICE set) the name must also be ours.
 */
export function isOwnRunAppHost(host: string): boolean {
  const hostname = host.split(":")[0].toLowerCase();
  if (!hostname.endsWith(".run.app")) return false;
  const service = process.env.K_SERVICE?.toLowerCase();
  return !service || hostname.startsWith(`${service}-`);
}

/**
 * Public origin clients use to reach Mako (the Vite dev server proxy or the
 * production host): the issuer and every endpoint in the discovery
 * documents. Configuration first — PUBLIC_URL, CLIENT_URL, BASE_URL — and
 * never `x-forwarded-host`, which any client can set: these documents tell
 * an MCP client where to send the user's sign-in, so a request-controlled
 * value would let a crafted request advertise an attacker's host (and poison
 * any cache in front). Only with nothing configured does the request's own
 * Host decide.
 */
export function publicBaseUrl(c: Context): string {
  const url = new URL(c.req.url);
  const host = url.host;
  // A direct Cloud Run host bypasses the CDN/WAF that fronts the canonical
  // domain. Serve self-referential metadata there so the entire OAuth dance
  // stays on the host the client actually reached — e.g. connecting claude.ai
  // to a PR preview via its *.run.app URL when Cloudflare blocks Anthropic's
  // user agents on the canonical host. run.app is always https.
  //
  // Only for a DIRECT hit, though. The edge Workers (cloudflare/app-router,
  // cloudflare/worker.js) rewrite Host to the run.app origin on every request
  // they proxy and carry the public host in X-Forwarded-Host. Treating those
  // as direct hits advertised the run.app host to every client that came
  // through app.mako.ai: the browser then signed in on a host with no Mako
  // session cookie, and Google sign-in (whose callback is app.mako.ai) left
  // the user in the app with the authorize request lost. The header's
  // VALUE is never used, only its presence, and a proxied request falls
  // back to the configured URL — so forging it can only produce the
  // canonical origin, never an attacker's.
  if (isOwnRunAppHost(host) && !c.req.header("x-forwarded-host")) {
    return `https://${host}`;
  }
  const configured =
    process.env.PUBLIC_URL || process.env.CLIENT_URL || process.env.BASE_URL;
  if (configured) return configured.replace(/\/$/, "");
  const forwardedProto = c.req.header("x-forwarded-proto")?.split(",")[0];
  const proto =
    forwardedProto === "https" || forwardedProto === "http"
      ? forwardedProto
      : url.protocol.slice(0, -1);
  return `${proto}://${host}`;
}

export function mcpResourceMetadataUrl(c: Context): string {
  return `${publicBaseUrl(c)}/.well-known/oauth-protected-resource/api/mcp`;
}

// ---------------------------------------------------------------------------
// Well-known discovery documents (mounted at the domain root)
// ---------------------------------------------------------------------------

export const mcpOAuthWellKnownRoutes = new Hono();

function protectedResourceMetadata(c: Context) {
  const base = publicBaseUrl(c);
  return c.json({
    resource: `${base}/api/mcp`,
    authorization_servers: [base],
    bearer_methods_supported: ["header"],
    scopes_supported: MCP_OAUTH_SCOPES,
    resource_name: "Mako MCP",
  });
}

mcpOAuthWellKnownRoutes.get(
  "/.well-known/oauth-protected-resource/api/mcp",
  protectedResourceMetadata,
);
mcpOAuthWellKnownRoutes.get(
  "/.well-known/oauth-protected-resource",
  protectedResourceMetadata,
);

function authorizationServerMetadata(c: Context) {
  const base = publicBaseUrl(c);
  return c.json({
    issuer: base,
    authorization_endpoint: `${base}${AUTHORIZE_PATH}`,
    token_endpoint: `${base}/api/oauth/mcp/token`,
    registration_endpoint: `${base}/api/oauth/mcp/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: MCP_OAUTH_SCOPES,
    // RFC 9207: every authorize redirect (code, error, denial) carries
    // `iss` equal to `issuer` above — see withIssuer().
    authorization_response_iss_parameter_supported: true,
  });
}

/** RFC 9207: name the issuer on an authorization response redirect. */
function withIssuer(c: Context, redirect: URL | string): string {
  const url = new URL(redirect);
  url.searchParams.set("iss", publicBaseUrl(c));
  return url.toString();
}

/**
 * RFC 8414 §3.1 / MCP auth spec: clients try the path-inserted variants
 * (…/oauth-authorization-server/api/mcp) before the root document, plus the
 * OIDC-discovery spellings. Serve the same metadata on all of them — a miss
 * would fall through to the SPA fallback, which returns index.html with 200
 * and poisons the client's discovery (it never retries the next variant).
 */
const AS_METADATA_PATHS = [
  "/.well-known/oauth-authorization-server",
  "/.well-known/oauth-authorization-server/api/mcp",
  "/.well-known/openid-configuration",
  "/.well-known/openid-configuration/api/mcp",
  "/api/mcp/.well-known/openid-configuration",
  "/api/mcp/.well-known/oauth-authorization-server",
];
for (const path of AS_METADATA_PATHS) {
  mcpOAuthWellKnownRoutes.get(path, authorizationServerMetadata);
}

// ---------------------------------------------------------------------------
// AS endpoints (mounted at /api/oauth/mcp)
// ---------------------------------------------------------------------------

export const mcpOAuthRoutes = new Hono();

/** RFC 7591 dynamic client registration — public clients only. */
mcpOAuthRoutes.post("/register", async c => {
  let body: Record<string, unknown>;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid_client_metadata" }, 400);
  }
  const redirectUris = Array.isArray(body.redirect_uris)
    ? body.redirect_uris.filter((u): u is string => typeof u === "string")
    : [];
  try {
    const client = await registerOAuthClient({
      clientName:
        typeof body.client_name === "string" ? body.client_name : undefined,
      redirectUris,
    });
    return c.json(
      {
        client_id: client.clientId,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        redirect_uris: client.redirectUris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        ...(typeof body.client_name === "string"
          ? { client_name: body.client_name }
          : {}),
      },
      201,
    );
  } catch (error) {
    return c.json(
      {
        error: "invalid_client_metadata",
        error_description:
          error instanceof Error ? error.message : "registration failed",
      },
      400,
    );
  }
});

interface AuthorizeParams {
  clientId: string;
  redirectUri: string;
  state?: string;
  codeChallenge: string;
  scopes: ReturnType<typeof parseMcpOAuthScopes>;
}

/**
 * Validate the authorize request. Client/redirect problems return an error
 * page (never redirect to an unverified URI); other problems redirect back
 * to the client with a standard OAuth error.
 */
async function parseAuthorizeParams(
  params: Record<string, string | undefined>,
): Promise<
  | { ok: true; value: AuthorizeParams }
  | { ok: false; status: 400; message: string }
  | { ok: false; redirect: string }
> {
  const clientId = params.client_id;
  const redirectUri = params.redirect_uri;
  if (!clientId || !redirectUri) {
    return {
      ok: false,
      status: 400,
      message: "Missing client_id or redirect_uri",
    };
  }
  const client = await getOAuthClient(clientId);
  if (!client) {
    return { ok: false, status: 400, message: "Unknown client_id" };
  }
  // Session-mint only — never show the trusted "Mako Coding Agent (ACP)"
  // consent page or issue codes via the public authorize flow.
  if (clientId === ACP_MCP_CLIENT_ID) {
    return {
      ok: false,
      status: 400,
      message:
        "This client is for Desktop session minting only and cannot use the browser authorize flow",
    };
  }
  if (!client.redirectUris.includes(redirectUri)) {
    return {
      ok: false,
      status: 400,
      message: "redirect_uri is not registered for this client",
    };
  }

  const fail = (error: string, description: string) => {
    const url = new URL(redirectUri);
    url.searchParams.set("error", error);
    url.searchParams.set("error_description", description);
    if (params.state) url.searchParams.set("state", params.state);
    return { ok: false as const, redirect: url.toString() };
  };

  if (params.response_type !== "code") {
    return fail(
      "unsupported_response_type",
      "Only response_type=code is supported",
    );
  }
  if (!params.code_challenge) {
    return fail("invalid_request", "PKCE code_challenge is required");
  }
  if ((params.code_challenge_method ?? "S256") !== "S256") {
    return fail(
      "invalid_request",
      "Only code_challenge_method=S256 is supported",
    );
  }

  let scopes: ReturnType<typeof parseMcpOAuthScopes>;
  try {
    scopes = parseMcpOAuthScopes(params.scope);
  } catch (error) {
    return fail(
      "invalid_scope",
      error instanceof Error ? error.message : "Unsupported OAuth scope",
    );
  }

  return {
    ok: true,
    value: {
      clientId,
      redirectUri,
      state: params.state,
      codeChallenge: params.code_challenge,
      scopes,
    },
  };
}

/** Any refusal of the authorize request, in the same card as the consent. */
function cannotConnectPage(message: string): string {
  return authMessagePage({
    heading: "Can’t connect",
    message,
    next: {
      title: "Start again from your client",
      body: "Retry the sign-in from the app or terminal that opened this page (for the Mako CLI: mako login).",
    },
  });
}

async function sessionUser(c: Context) {
  const sessionId = getCookie(c, sessionManager.sessionCookieName);
  if (!sessionId) return null;
  const { session, user } = await sessionManager.validateSession(sessionId);
  if (!session || !user) return null;
  return user;
}

mcpOAuthRoutes.get("/authorize", async c => {
  const query = c.req.query();
  const parsed = await parseAuthorizeParams(query);
  if (!parsed.ok) {
    if ("redirect" in parsed) {
      return c.redirect(withIssuer(c, parsed.redirect), 302);
    }
    return c.html(cannotConnectPage(parsed.message), parsed.status);
  }

  const user = await sessionUser(c);
  if (!user) {
    // Bounce through the app's login and come back with the same query.
    const returnTo = encodeURIComponent(
      `${AUTHORIZE_PATH}?${new URL(c.req.url).searchParams.toString()}`,
    );
    return c.redirect(`/login?returnTo=${returnTo}`, 302);
  }

  const memberships = await workspaceService.getWorkspacesForUser(
    String(user.id),
  );
  if (memberships.length === 0) {
    return c.html(
      authMessagePage({
        heading: "No workspace yet",
        message:
          "This account is not a member of any Mako workspace, so there is nothing to connect to.",
        next: {
          title: "Create or join a workspace",
          body: "Create a workspace in Mako (or accept an invitation), then start the connection again from your MCP client.",
        },
      }),
      400,
    );
  }

  const client = await getOAuthClient(parsed.value.clientId);
  return c.html(
    consentPage({
      clientName: client?.clientName || "An MCP client",
      params: parsed.value,
      workspaces: memberships.map(m => ({
        id: m.workspace._id.toString(),
        name: m.workspace.name,
        role: m.role,
      })),
    }),
  );
});

mcpOAuthRoutes.post("/authorize", async c => {
  const form = await c.req.parseBody();
  const params: Record<string, string | undefined> = {
    response_type: "code",
    code_challenge_method: "S256",
    client_id: typeof form.client_id === "string" ? form.client_id : undefined,
    redirect_uri:
      typeof form.redirect_uri === "string" ? form.redirect_uri : undefined,
    state: typeof form.state === "string" ? form.state : undefined,
    code_challenge:
      typeof form.code_challenge === "string" ? form.code_challenge : undefined,
    scope: typeof form.scope === "string" ? form.scope : undefined,
  };
  const parsed = await parseAuthorizeParams(params);
  if (!parsed.ok) {
    if ("redirect" in parsed) {
      return c.redirect(withIssuer(c, parsed.redirect), 302);
    }
    return c.html(cannotConnectPage(parsed.message), parsed.status);
  }

  const user = await sessionUser(c);
  if (!user) {
    return c.json({ error: "Unauthorized" }, 401);
  }

  const redirect = new URL(parsed.value.redirectUri);
  if (parsed.value.state) {
    redirect.searchParams.set("state", parsed.value.state);
  }

  if (form.decision !== "allow") {
    redirect.searchParams.set("error", "access_denied");
    return c.redirect(withIssuer(c, redirect), 302);
  }

  const workspaceId =
    typeof form.workspace_id === "string" ? form.workspace_id : "";
  const member = await workspaceService.getMember(workspaceId, String(user.id));
  if (!member) {
    return c.html(
      cannotConnectPage("You are not a member of that workspace."),
      403,
    );
  }
  // Every grant carries the full MCP scope set (parseMcpOAuthScopes); what a
  // viewer may not do is decided by their live role at each tool call.
  const scopes = parsed.value.scopes;

  const code = await createAuthorizationCode({
    clientId: parsed.value.clientId,
    userId: String(user.id),
    workspaceId,
    redirectUri: parsed.value.redirectUri,
    codeChallenge: parsed.value.codeChallenge,
    scopes,
  });
  logger.info("MCP OAuth grant approved", {
    clientId: parsed.value.clientId,
    workspaceId,
    scopes,
  });
  redirect.searchParams.set("code", code);
  return c.redirect(withIssuer(c, redirect), 302);
});

mcpOAuthRoutes.post("/token", async c => {
  const form = await c.req.parseBody();
  const str = (key: string) =>
    typeof form[key] === "string" ? (form[key] as string) : undefined;

  const grantType = str("grant_type");
  const clientId = str("client_id");
  if (!clientId) {
    return c.json(
      { error: "invalid_client", error_description: "client_id is required" },
      400,
    );
  }

  try {
    if (grantType === "authorization_code") {
      if (clientId === ACP_MCP_CLIENT_ID) {
        return c.json(
          {
            error: "unauthorized_client",
            error_description:
              "mako-acp-local cannot use authorization_code; mint via session",
          },
          400,
        );
      }
      const code = str("code");
      const codeVerifier = str("code_verifier");
      if (!code || !codeVerifier) {
        return c.json(
          {
            error: "invalid_request",
            error_description: "code and code_verifier are required",
          },
          400,
        );
      }
      const tokens = await exchangeAuthorizationCode({
        code,
        clientId,
        redirectUri: str("redirect_uri"),
        codeVerifier,
      });
      return c.json({
        access_token: tokens.accessToken,
        token_type: "Bearer",
        expires_in: tokens.expiresInSeconds,
        refresh_token: tokens.refreshToken,
        scope: tokens.scopes.join(" "),
      });
    }
    if (grantType === "refresh_token") {
      // Session-minted ACP tokens are short-lived and never expose refresh to
      // the browser; keep this client off the public token endpoint entirely.
      if (clientId === ACP_MCP_CLIENT_ID) {
        return c.json(
          {
            error: "unauthorized_client",
            error_description:
              "mako-acp-local cannot use refresh_token; mint via session",
          },
          400,
        );
      }
      const refreshToken = str("refresh_token");
      if (!refreshToken) {
        return c.json(
          {
            error: "invalid_request",
            error_description: "refresh_token is required",
          },
          400,
        );
      }
      const tokens = await refreshAccessToken({ refreshToken, clientId });
      return c.json({
        access_token: tokens.accessToken,
        token_type: "Bearer",
        expires_in: tokens.expiresInSeconds,
        refresh_token: tokens.refreshToken,
        scope: tokens.scopes.join(" "),
      });
    }
    return c.json(
      {
        error: "unsupported_grant_type",
        error_description:
          "Supported grant types: authorization_code, refresh_token",
      },
      400,
    );
  } catch (error) {
    if (error instanceof McpOAuthGrantError) {
      return c.json(
        {
          error: "invalid_grant",
          error_description: error.message,
        },
        400,
      );
    }
    logger.error("MCP OAuth token endpoint transient error", {
      grant_type: grantType,
      client_id: clientId.slice(0, 128),
      error: error instanceof Error ? error.message : String(error),
    });
    return c.json(
      {
        error: "temporarily_unavailable",
        error_description:
          "OAuth token store temporarily unavailable; retry shortly",
      },
      503,
    );
  }
});
