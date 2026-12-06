// Server-only adapter; never import into a client component or expose as an MCP tool.
// Caller must authenticate the owner, resolve the binding server-side and reserve budget.
const BASE = "https://zernio.com/api/v1";
const PAGE_SIZE = 25;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 8_000;
const DAY_MS = 86_400_000;

export type ZernioErrorCode =
  | "disabled" | "invalid_input" | "budget_denied" | "scope_mismatch"
  | "not_connected" | "analytics_unavailable" | "provider_schema"
  | "rate_limited" | "provider_auth" | "provider_unavailable" | "timeout";

export class ZernioThreadsError extends Error {
  constructor(public readonly code: ZernioErrorCode) {
    super(code); // Never include upstream errors, URLs, credentials or response bodies.
    this.name = "ZernioThreadsError";
  }
}

export type ThreadsBinding = Readonly<{ profileId: string; accountId: string }>;
export type VerifiedThreadsBinding = ThreadsBinding & Readonly<{ platformUserId: string }>;
export type ProviderRequest = Readonly<{
  operation: "connect_url" | "verify_account" | "read_analytics";
  profileId: string;
  accountId?: string;
}>;
export type ZernioThreadsOptions = {
  enabled: boolean;
  apiKey: string;
  // Trusted deployment configuration, never a URL from a tool or HTTP caller.
  callbackUrl?: string;
  // Required: atomic, durable quota reservation in the authenticated owner's context.
  // Timeouts/failures still consume the reservation until reconciled by the caller.
  reserveRequest: (request: ProviderRequest) => boolean | Promise<boolean>;
  fetch?: typeof fetch;
};
export type ThreadsAccount = {
  profileId: string;
  accountId: string;
  username: string;
  platformUserId: string; // Native Threads account ID, distinct from Zernio accountId.
  analyticsAccess: boolean;
};
export type ThreadsPostSnapshot = {
  postId: string;
  publishedAt: string;
  lastUpdated: string | null;
  syncStatus: "synced" | "pending" | "unavailable";
  views: number | null;
  likes: number | null;
  comments: number | null;
  // Zernio's combined reposts + quotes, NOT a separate repost count.
  shares: number | null;
};
export type ThreadsAnalyticsPage = {
  fromDate: string;
  toDate: string;
  posts: ThreadsPostSnapshot[];
  hasMore: boolean;
  pageSize: number;
};

type RecordValue = Record<string, unknown>;
function fail(code: ZernioErrorCode): never { throw new ZernioThreadsError(code); }
function record(value: unknown): RecordValue {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail("provider_schema");
  return value as RecordValue;
}
function array(value: unknown, max: number): unknown[] {
  if (!Array.isArray(value) || value.length > max) fail("provider_schema");
  return value;
}
function validId(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{24}$/.test(value);
}
function profileId(value: unknown): string {
  if (!validId(value)) fail("invalid_input");
  return value;
}
function validNativeId(value: unknown): value is string {
  return typeof value === "string" && /^[1-9]\d{0,31}$/.test(value);
}
function checkedBinding(value: ThreadsBinding): ThreadsBinding {
  if (!value || !validId(value.profileId) || !validId(value.accountId)) fail("invalid_input");
  return { profileId: value.profileId, accountId: value.accountId };
}
function asDate(value: unknown): number {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) fail("invalid_input");
  const parsed = Date.parse(value + "T00:00:00Z");
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString().slice(0, 10) !== value) fail("invalid_input");
  return parsed;
}
function timestamp(value: unknown): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) fail("provider_schema");
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) fail("provider_schema");
  return new Date(parsed).toISOString();
}
function count(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) fail("provider_schema");
  return value;
}
function readOnlyScopes(value: unknown): boolean {
  // "read" may be represented as the preset name or its expanded scope areas.
  if (!Array.isArray(value) || value.length === 0) return false;
  const allowed = new Set(["read", "analytics", "comments_read", "messaging_read"]);
  return value.every(v => allowed.has(v)) &&
    (value.includes("read") || (value.includes("analytics") &&
      (value.includes("comments_read") || value.includes("messaging_read"))));
}
function safeCallback(configured: string | undefined, intent: string): string {
  if (!configured || typeof intent !== "string" || !/^[A-Za-z0-9_-]{32,128}$/.test(intent)) fail("invalid_input");
  let url: URL;
  try { url = new URL(configured); } catch { return fail("invalid_input"); }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) fail("invalid_input");
  url.searchParams.set("ohv_intent", intent);
  return url.toString();
}
function safeConnectUrl(raw: unknown): string {
  if (typeof raw !== "string" || raw.length > 4096) fail("provider_schema");
  let url: URL;
  try { url = new URL(raw); } catch { return fail("provider_schema"); }
  // Request the documented hosted welcome flow; do not redirect to arbitrary upstream URLs.
  if (url.origin !== "https://zernio.com" || url.pathname !== "/connect/welcome" ||
      url.username || url.password || url.hash || !url.searchParams.get("ticket")) fail("provider_schema");
  return url.toString();
}

async function boundedJSON(response: Response): Promise<RecordValue> {
  const reader = response.body?.getReader();
  if (!reader) fail("provider_schema");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let json = "";
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) break;
      size += result.value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        void reader.cancel().catch(() => undefined);
        fail("provider_schema");
      }
      json += decoder.decode(result.value, { stream: true });
    }
    json += decoder.decode();
    return record(JSON.parse(json));
  } finally {
    reader.releaseLock();
  }
}

export function createZernioThreadsProvider(options: ZernioThreadsOptions) {
  if (typeof window !== "undefined") fail("disabled");
  const { enabled, apiKey, callbackUrl, reserveRequest } = options;
  const transport = options.fetch ?? globalThis.fetch;

  async function get(operation: ProviderRequest, path: "/accounts" | "/analytics" | "/connect/threads",
    query: Record<string, string>): Promise<RecordValue> {
    if (enabled !== true || typeof apiKey !== "string" || !apiKey.trim() ||
        typeof reserveRequest !== "function") fail("disabled");
    let reserved: boolean;
    try { reserved = await reserveRequest(Object.freeze({ ...operation })); }
    catch { return fail("budget_denied"); }
    if (reserved !== true) fail("budget_denied");
    const url = new URL(BASE + path);
    url.search = new URLSearchParams(query).toString();
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    try {
      const response = await transport(url, {
        method: "GET",
        headers: { Authorization: "Bearer " + apiKey, Accept: "application/json" },
        cache: "no-store",
        redirect: "error", // Do not forward the API key if upstream tries to redirect.
        signal,
      });
      if (response.status !== 200) {
        void response.body?.cancel().catch(() => undefined);
        if (response.status === 429) fail("rate_limited");
        if (response.status === 401 || response.status === 403) fail("provider_auth");
        if (response.status === 404 || response.status === 409) fail("not_connected");
        if (response.status === 402) fail("analytics_unavailable");
        fail("provider_unavailable");
      }
      try { return await boundedJSON(response); }
      catch (error) {
        if (signal.aborted) fail("timeout");
        if (error instanceof ZernioThreadsError) throw error;
        return fail("provider_schema");
      }
    } catch (error) {
      if (signal.aborted) fail("timeout");
      if (error instanceof ZernioThreadsError) throw error;
      return fail("provider_unavailable");
    }
  }

  async function verifyAccount(input: ThreadsBinding): Promise<ThreadsAccount> {
    const binding = checkedBinding(input);
    const response = await get({ ...binding, operation: "verify_account" }, "/accounts", {
      profileId: binding.profileId, platform: "threads", search: binding.accountId, page: "1", limit: "2",
    });
    const accounts = array(response.accounts, 2).map(record);
    // Exact match search; never accept an ambiguous or out-of-scope response.
    if (accounts.length === 0) fail("not_connected");
    if (accounts.length !== 1) fail("scope_mismatch");
    const account = accounts[0];
    const actualProfile = typeof account.profileId === "string" ? account.profileId :
      record(account.profileId)._id;
    if (account._id !== binding.accountId || actualProfile !== binding.profileId ||
        account.platform !== "threads") fail("scope_mismatch");
    if (account.isActive !== true || account.needsReconnection === true || account.enabled === false) fail("not_connected");
    if (!readOnlyScopes(account.scopeAreas)) fail("scope_mismatch");
    if (typeof account.username !== "string" || !/^[a-zA-Z0-9._]{1,64}$/.test(account.username) ||
        !validNativeId(account.platformUserId) ||
        typeof response.hasAnalyticsAccess !== "boolean") fail("provider_schema");
    return { ...binding, username: account.username, platformUserId: account.platformUserId,
      analyticsAccess: response.hasAnalyticsAccess };
  }

  return {
    // Requires an already-authenticated owner, allocated profile, one-time intent and quota.
    // The intent must be securely generated, stored, expired and consumed by the caller.
    async getConnectUrl(input: { profileId: string; intent: string }): Promise<string> {
      const profile = profileId(input.profileId);
      const redirect = safeCallback(callbackUrl, input.intent);
      const response = await get({ profileId: profile, operation: "connect_url" }, "/connect/threads", {
        profileId: profile, scopes: "read", welcome: "true", redirect_url: redirect,
      });
      return safeConnectUrl(response.authUrl);
    },
    verifyAccount,
    // At most two GETs, no pagination loop or retries. Range refers to publication dates,
    // not the time when engagements occurred. Metrics are cumulative snapshots.
    async readAnalytics(input: VerifiedThreadsBinding, fromDate: string, toDate: string): Promise<ThreadsAnalyticsPage> {
      const binding = checkedBinding(input);
      const expectedNativeId = input.platformUserId;
      if (!validNativeId(expectedNativeId)) fail("invalid_input");
      const from = asDate(fromDate), to = asDate(toDate);
      if (to < from || to - from >= 30 * DAY_MS) fail("invalid_input");
      const account = await verifyAccount(binding);
      if (account.platformUserId !== expectedNativeId) fail("scope_mismatch");
      if (!account.analyticsAccess) fail("analytics_unavailable");
      const response = await get({ ...binding, operation: "read_analytics" }, "/analytics", {
        ...binding, platform: "threads", fromDate, toDate, page: "1", limit: String(PAGE_SIZE),
        view: "full", sortBy: "date", order: "desc",
      });
      if (response.hasAnalyticsAccess !== true) fail("analytics_unavailable");
      const rows = array(response.posts, PAGE_SIZE);
      const pagination = record(response.pagination);
      const total = count(pagination.total);
      const pages = count(pagination.pages);
      if (pagination.page !== 1 || pagination.limit !== PAGE_SIZE || total === null || pages === null ||
          total < rows.length || rows.length !== Math.min(total, PAGE_SIZE) ||
          (pages !== Math.ceil(total / PAGE_SIZE) && !(total === 0 && pages === 1))) fail("provider_schema");
      const posts: ThreadsPostSnapshot[] = [];
      const seen = new Set<string>();
      for (const raw of rows) {
        const row = record(raw);
        const matches = array(row.platformAnalytics, 100).map(record).filter(
          entry => entry.platform === "threads" && entry.accountId === binding.accountId,
        );
        // Cross-post siblings and aggregate metrics are never returned.
        if (matches.length !== 1) fail("scope_mismatch");
        const entry = matches[0];
        if (entry.status !== "published" || typeof entry.platformPostId !== "string" ||
            !/^\d{1,40}$/.test(entry.platformPostId) || seen.has(entry.platformPostId)) fail("provider_schema");
        const publishedAt = timestamp(row.publishedAt);
        const published = Date.parse(publishedAt);
        if (published < from || published >= to + DAY_MS) fail("scope_mismatch");
        const syncStatus = entry.syncStatus;
        if (syncStatus !== "synced" && syncStatus !== "pending" && syncStatus !== "unavailable") fail("provider_schema");
        const metrics = syncStatus === "synced" ? record(entry.analytics) : {};
        const lastUpdated = metrics.lastUpdated == null ? null : timestamp(metrics.lastUpdated);
        seen.add(entry.platformPostId);
        posts.push({
          postId: entry.platformPostId, publishedAt, lastUpdated, syncStatus,
          views: count(metrics.views), likes: count(metrics.likes),
          comments: count(metrics.comments), shares: count(metrics.shares),
        });
      }
      return { fromDate, toDate, posts, pageSize: PAGE_SIZE, hasMore: total > PAGE_SIZE };
    },
  };
}
