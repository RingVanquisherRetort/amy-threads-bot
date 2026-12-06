# OHV-MCP-005D — guarded account onboarding (server-only)

## Scope
This is a disabled-by-default orchestration seam, not a deployed OAuth UI or a
new MCP tool. It uses the existing OAuth introspection, provider adapter,
binding indexes and UTC budget. Existing HTTP routes are unchanged. No
provider profile is created, and no credentials, live connections or real
Zernio requests are necessary for the tests.

## Contract
Enable only with OHV_MCP_THREADS_ONBOARDING_ENABLED=1 and OHV_MCP_OAUTH_ENABLED=1.
Use a trusted server-side resolver returning an already allocated, dedicated
Zernio profile. The profile must belong exclusively to the authenticated
workspace (including any provider-side accounts); never reuse a profile from
another workspace or accept a profile from the client. The resolver is not a
profile-creation endpoint. Configure a fixed HTTPS OHV_MCP_THREADS_CALLBACK_URL
and appropriate Zernio and OAuth credentials and daily quotas.

1. `beginThreadsConnection(request, {workspaceId}, trustedOptions)`: validates
   identity by OAuth, checks exact workspace and profile assignment, creates
   a cryptographically random 256-bit intent with a 10-minute TTL and obtains
   a hosted connect URL. One in-flight intent per profile. Only the digest is
   stored; the provider receives the opaque token in the configured callback.
2. `previewThreadsConnection(request, {intent, connected:'threads', profileId,
   accountId})`: accepts redirect parameters as hints, not identity proof.
   Re-authenticates the same owner. Atomically claims the issued intent,
   checks the exact provider account, profile, platform, read-only scope
   areas and analytics access, and returns the verified native ID, username
   and a second 256-bit one-time confirmation token. No binding exists yet.
3. `confirmThreadsConnection(request, {intent, confirmation, accountId})`:
   the accountId here is the **native** ID shown in the preview. The trusted
   interaction layer must require an explicit human confirmation. The server
   re-authenticates, claims the pending confirmation, re-verifies exact
   provider identity/username and analytics access, and re-authenticates
   again. A single Lua transaction checks the workspace, assigned profile,
   exact intent/lock, both indexes and TTL, writes the active binding and
   deletes the intent/lock. Never overwrites an unrelated owner or revoked
   native/provider ID. A matching native-only legacy row can be upgraded.

Public-facing failure is generic (null); no secrets or provider errors are
returned. Failures after claiming a phase leave it blocked until the original
TTL, with no automatic retries or TTL extension. A successful flow uses at
most three Zernio GETs (connect, preview, confirm). Every GET must pass both
the existing daily quotas and an atomic exact-phase intent/lock check in
Redis. The old trusted budget factory remains compatible with existing
server code; new onboarding always provides its intent proof.

## Required before exposing any endpoint or pilot
- Pick and configure the actual identity authorization server. The existing
  threads:read OAuth scope is used here as an identity check only; it is NOT
  a grant to expose account mutations as model tools. A future trusted UI
  must implement separate human approval, secure authenticated browser
  sessions, CSRF/origin protection and no-store/no-referrer handling. Never
  run preview or confirm automatically from a redirect, agent or GET.
- Parse callback parameters strictly, rejecting duplicates, provider errors
  and wrong platforms; do not log query strings, tokens or tickets.
  Strip the callback query promptly. Keep tokens out of model context.
- Verify on a dedicated test profile that Zernio preserves the original
  intent and returns the account ID after connection; verify actual Meta
  grant permissions, not just Zernio scopeAreas labels. If the hosted flow
  cannot enforce read-only, do not enable. Confirm actual response schema and
  profile isolation before allocating any real profiles.
- Verify Lua atomicity, TTL, KEEPTTL, TIME and read-after-write/revocation
  behavior on the intended Upstash topology. No cross-service transaction
  exists with OAuth or Zernio; an external request already sent can finish
  after revocation, and a revocation between the final identity check and
  Redis commit may race. Recheck account/authorization on subsequent reads.
- Upstream connections may remain after a failed intent or expiration; do
  not automatically disconnect or create more profiles. Define trusted
  cleanup/recovery policy; revoked IDs remain tombstoned.
- No deployment, live request or merge in this task. Review with 005C and
  006B before proceeding.

## Tests
Synthetic OAuth/Zernio, isolated real Redis via private Unix socket in CI.
Mandatory Redis for this feature branch. Tests cover disabled/invalid input,
ownership, profile assignment, parallel begin/preview/confirm, expiration,
hashed credentials, tampering, scope/identity changes, quota, revocation
and conflicting native claims.
