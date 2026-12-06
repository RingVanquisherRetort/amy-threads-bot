# OHV-MCP-005A — OAuth 2.1: resource server, offline acceptance

Base: feat/ohvatych-mcp-bindings-review @ 6df82664eb246bda932563c9a7bffb5e5a2e6a3b.
This branch does not configure or deploy an authorization server. It does not expose
analytics, issue OAuth tokens, publish, connect Threads, or modify legacy bot data.

## Boundary

ChatGPT is the OAuth client, a separately trusted authorization server (AS) manages
user identity, login/consent, authorization code with S256 PKCE, token exchange and
revocation, and Ohvatych is the OAuth protected resource. Do not build a password
database or a bespoke authorization server in this repository.

The resource URL is exactly the externally reachable HTTPS endpoint ending in
/api/mcp, not an origin guessed from Host or X-Forwarded-Host. RFC 9728 metadata:
- /.well-known/oauth-protected-resource/api/mcp (canonical)
- /.well-known/oauth-protected-resource (compatibility alias)
- WWW-Authenticate points to the canonical metadata URL on 401/403.

Only threads:read is required/advertised. OAuth mode has priority over legacy
opaque-session/demo modes. Invalid config returns 503; no unauthenticated fallback
and no use of a legacy token as an OAuth grant. All flags remain disabled by default.
When OAuth is active, each protected MCP POST and the analytics seam use token
introspection, rather than a reusable server-issued session. The existing only
read-only account-check tool remains unchanged apart from OAuth metadata.

## Configuration (separate non-production deployment only)

- OHV_MCP_OAUTH_ENABLED=0 unless pilot approved.
- OHV_MCP_OAUTH_RESOURCE: exact HTTPS MCP URL, like https://mcp.example.invalid/api/mcp.
- OHV_MCP_OAUTH_ISSUER: exact AS issuer (including trailing slash if AS uses it).
- OHV_MCP_OAUTH_INTROSPECTION_URL: configured HTTPS RFC 7662 endpoint on the
  issuer's origin; no query, fragment, credentials or redirects.
- OHV_MCP_OAUTH_CHATGPT_CLIENT_ID: exact administrator-registered ChatGPT OAuth
  client ID as shown in the selected AS configuration. No arbitrary dynamic
  clients are accepted. This pilot uses a predefined client; if implementing
  CIMD/DCR later, review client isolation and exact redirect handling separately.
- OHV_MCP_OAUTH_INTROSPECTION_CLIENT_ID and _SECRET: dedicated confidential
  resource-server client credentials for token introspection (client_secret_basic,
  correctly form-encoding ID and secret before Base64). Different from ChatGPT's
  client ID. Never provide to model, browser, logs, repo, or ChatGPT plugin UI.

## Required AS contract

AS metadata (RFC 8414/OIDC) advertises exact issuer, HTTPS authorize/token URLs,
authorization-code flow, S256 PKCE, supported token endpoint client authentication,
and the actual ChatGPT client/redirect URI from plugin management. Verify that
the AS enforces PKCE, state/callback protection, strict redirect registration,
resource indicators (RFC 8707) and requested scope, and supplies correct issuer
identification if claiming support. Configure short token TTL and access-only
introspection for this resource. No provider has yet been selected or validated.

The RFC 7662 endpoint must authenticate the resource server and report an active
access grant only. It must return active=true (boolean), token_type=Bearer,
iss=exact issuer, aud=resource URL (single string or single-element array),
client_id=registered ChatGPT client, sub=stable non-reassigned opaque identity
(1–255 visible ASCII chars), exp=integer epoch seconds and scope as a space-separated
string including threads:read. If present, nbf/iat must be valid, and token_use
must equal access. RFC 7662 allows optional claims; our stricter contract is
intentional. The AS MUST reject refresh/ID tokens as access grants even if it
omits the optional token_use field. An AS that does not return the required
claims or cannot enforce access-only introspection is not eligible for pilot.
Do not infer absent claims or fall back to email/name/provider ID.

One introspection at most per MCP request, no retries, 5-second transport
deadline, max 8 KiB bearer and 16 KiB response, no cache, no redirects.
External auth errors produce sanitized 503 and invalid/expired grants 401.
Missing read scope returns 403. No upstream identifiers or credentials in
error responses. The resource server relies on the AS's authenticated TLS
introspection response for token validation, not on unverified JWT parsing.
The AS must itself enforce revocation; no app-level introspection cache.

Owner IDs are stable UUIDv8 derived from SHA-256 over a versioned domain + exact
issuer + immutable subject (122 hash bits). Refreshing tokens with the same
verified identity preserves the ID; unrelated issuers/subjects differ. No user
is automatically linked to an old opaque-session workspace. No auto-provisioning,
email matching or migration; explicit owner-controlled workspace provisioning
and Zernio OAuth callback verification still need a separate onboarding flow.
Changing issuer or subject mapping is a planned migration, never a silent update.

## Checks and pilot blockers

Offline tests use only synthetic identities, fetch mocks and existing MCP SDK.
No external OAuth, Upstash, Zernio or Threads calls. CI also requires local Redis
for the prior 005B Lua tests. No new runtime package or deployment.

Before enabling a real pilot:
1. Choose AS without accidental paid upgrades; confirm exact AS metadata,
   client registration and access-only introspection response contract.
2. On isolated staging, verify actual end-to-end ChatGPT OAuth linking, PKCE,
   correct audience, refresh/ID token denial, revoked/expired grants and
   two-user isolation. Test two users and rejection before any real analytics.
3. Protect introspection endpoint from abuse with deployment-level request
   limits; set bounded budgets for auth and Zernio and confirm costs. Verify
   rate-limit behavior, availability, revocation consistency and Redis storage
   on selected environment; no production Redis credentials or eviction.
4. Implement trusted onboarding intent/profile allocation and callback verification,
   workspace selection and one-time nonce; only then integrate analytics tool
   and perform separately authorized read-only pilot. No Telegram requirement.
5. The AS's support for a real MCP authorization-code flow is not validated by
   these offline tests. Do not advertise OHV-MCP-005A as live OAuth acceptance.

Primary references:
- https://developers.openai.com/plugins/build/auth
- https://www.rfc-editor.org/rfc/rfc9728
- https://www.rfc-editor.org/rfc/rfc7662
- https://www.rfc-editor.org/rfc/rfc8707
- https://www.rfc-editor.org/rfc/rfc6750
