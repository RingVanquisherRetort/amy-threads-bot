# OHV-MCP-005E — offline preflight and gated read-only pilot tool

Baseline: 005D onboarding (faf5b4ea819f8030dc34880a9296c18446593abe).
Work 005C (e0f437b8c321d1e9de5fcec7ff10f61bc0d3637e) was reviewed
and its offline config checker, CLI, acceptance plan and tests were
incorporated here. No merge or change to the original branch. The CLI
and live gates share the same quota and OAuth parsers. Added missing
Zernio credential and optional onboarding callback checks. The CLI does
not verify service reachability; externalChecks remains not_run.

## Gate and tool
The existing demo and legacy account-only modes are unchanged while
OHV_MCP_ANALYTICS_ENABLED=0. The new ohvatych_get_threads_analytics
MCP tool is discoverable only with a valid OAuth bearer, an explicit flag
of 1 and complete syntactically valid pilot configuration. It accepts
only workspaceId, native accountId and inclusive UTC publication dates
(up to 30 days). It cannot publish, reply, change account state, link,
or accept Zernio account/profile IDs from the model. In this gate the
account check also requires the full current provider binding.

The provider and its two-request maximum quota guard are constructed
only after authenticated owner-scoped binding resolution. Before EACH
external GET re-check OAuth identity and current flags/configuration,
then atomically check the four Redis binding keys and debit workspace
and global UTC budgets. End-of-read auth and binding re-checks prevent
disclosing a result after a confirmed revocation observed by Redis.
No automatic retries, no pagination loop. A failed operation can still
consume a quota reservation. OAuth introspection requests are additional
and bounded (initial route auth, integration auth, per-GET auth, final auth);
deployment-level rate limits remain required.

Report is a single cumulative snapshot, not an equal-age comparison.
Records without a known actual lastUpdated or not synced are excluded
from measurements, not imputed with retrieval time. The accompanying
listedPosts, unmeasuredPosts and unknownFreshnessPosts report the gap;
listing completeness is always false or unknown. No causal inference,
format/topic ranking, weekly comparison, historical writes, or forecast.

## Acceptance and outstanding gates
Synthetic OAuth/Zernio, isolated real Redis in mandatory feature-branch
CI. Test tool visibility, strict input, owner and legacy isolation,
quota debit, mid-flight revocation, flag and storage failure, unknown
freshness and redaction. Vercel auto-deployment is disabled.

Not live readiness: actual AS registration/PKCE/introspection and ChatGPT
connection, provider read-only grant, trusted onboarding browser UI,
Upstash topology/atomicity/revocation, configured expense caps and
authorization for a separate staged connection still need verification.
A request already issued cannot be recalled; a revocation between
the last check and a cross-service call may race. The review does not
activate the feature, set real secrets or make any Zernio/Upstash/OAuth
requests. Do not deploy or enable flags without separate approval.
006B/C/D stay independent until reviewed; this seam uses no history store.
