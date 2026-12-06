# OHV-MCP-006B — integration review

Base: 3dff816475d63753eabdcc56088ec8c432f6b921. The supplied task
manifest matches all 15 base files byte-for-byte; the delivered patch
applies cleanly and reproduces the four new implementation/contract/test
files. The original report is preserved as OHV-MCP-006B-claude-result.md.

The submitted 94 analytics tests passed on the base. Integration review
added three regression cases that failed before the following fixes:

- The 006A selector previously discarded a different publishedAt before
  checking competing versions. With 006B's two-variant schema this made it
  possible to report one conflicting measurement. Check same-instant
  publication time and metrics together; isolated nonmatching publication
  rows remain rejected, nearest conflict blocks fallback. Source/scope and
  temporal validation remain in force.
- Expired stored keys with more than two variants now trigger the same
  corruption refusal as non-expired stored keys, rather than silently
  discarding corrupt state before checking the invariant.

All 97 analytics tests pass after correction (29 storage tests). The new
module is exported in the analytics index. Full repository checks are
required on the isolated feature branch with mandatory real Redis in CI.
Vercel auto-deployment is disabled.

No storage engine, scheduler, public MCP tool, remote Redis connection,
real provider request, deletion, or commercial retention policy is introduced.
For the subsequent server adapter require account ownership, revocation
checks, atomic compare-and-set (or transaction), explicit storage retention
and byte/record caps. Concurrent writers must never discard a conflicting
version. Listing completeness remains independent of snapshots.
