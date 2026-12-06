// OHV-MCP-005A: OAuth resource server; the trusted authorization server owns
// login, consent, authorization-code + PKCE, token issuance and revocation.
// No client secrets are accepted from users and no token is cached or logged.
import { createHash } from 'node:crypto';

export const OAUTH_SCOPE = 'threads:read';
const MAX_TOKEN = 8192;
const MAX_RESPONSE = 16384;
const TIMEOUT = 5000;

type OAuthConfig = Readonly<{
  resource: string; issuer: string; introspectionUrl: string;
  allowedClientId: string; introspectionClientId: string; introspectionSecret: string;
}>;
export type OAuthResult =
  | { kind: 'authenticated'; userId: string }
  | { kind: 'missing' | 'invalid' | 'insufficient_scope' | 'unavailable' };

export const oauthEnabled = () => process.env.OHV_MCP_OAUTH_ENABLED === '1';

function httpsUrl(value: string | undefined): URL | null {
  if (!value || value.length > 2048 || /[?#]/.test(value)) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && (url.href === value || url.href === value + '/') &&
      !url.username && !url.password && !url.search && !url.hash ? url : null;
  } catch { return null; }
}

function validCredential(value: string | undefined): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 2048 &&
    /^[\x21-\x7e]+$/.test(value);
}

// All endpoints and the exact client ID are operator-configured.
// In particular: do not discover an introspection destination from a bearer token.
export function oauthConfig(): OAuthConfig | null {
  const resource = httpsUrl(process.env.OHV_MCP_OAUTH_RESOURCE);
  const issuer = httpsUrl(process.env.OHV_MCP_OAUTH_ISSUER);
  const introspection = httpsUrl(process.env.OHV_MCP_OAUTH_INTROSPECTION_URL);
  const allowedClientId = process.env.OHV_MCP_OAUTH_CHATGPT_CLIENT_ID;
  const introspectionClientId = process.env.OHV_MCP_OAUTH_INTROSPECTION_CLIENT_ID;
  const introspectionSecret = process.env.OHV_MCP_OAUTH_INTROSPECTION_SECRET;
  if (!resource || resource.pathname !== '/api/mcp' || !issuer || !introspection ||
      introspection.origin !== issuer.origin || !validCredential(allowedClientId) ||
      !validCredential(introspectionClientId) || !validCredential(introspectionSecret) ||
      allowedClientId === introspectionClientId) return null;
  return { resource: resource.href, issuer: process.env.OHV_MCP_OAUTH_ISSUER!, introspectionUrl: introspection.href,
    allowedClientId, introspectionClientId, introspectionSecret };
}

export function oauthMetadataUrl(config: OAuthConfig): string {
  return new URL('/.well-known/oauth-protected-resource/api/mcp', config.resource).href;
}

export function oauthChallenge(config: OAuthConfig, kind: 'missing' | 'invalid' | 'insufficient_scope'): string {
  const base = `Bearer resource_metadata="${oauthMetadataUrl(config)}", scope="${OAUTH_SCOPE}"`;
  return kind === 'missing' ? base : base + `, error="${kind === 'invalid' ? 'invalid_token' : 'insufficient_scope'}"`;
}

export function protectedResourceMetadata(): Response {
  if (!oauthEnabled()) return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
  const config = oauthConfig();
  if (!config) return new Response('Authentication unavailable', { status: 503, headers: { 'Cache-Control': 'no-store' } });
  return Response.json({
    resource: config.resource, authorization_servers: [config.issuer],
    scopes_supported: [OAUTH_SCOPE], bearer_methods_supported: ['header'],
  }, { headers: { 'Cache-Control': 'no-store' } });
}

async function boundedJSON(response: Response): Promise<Record<string, unknown>> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('invalid_response');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0, body = '';
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > MAX_RESPONSE) { void reader.cancel().catch(() => undefined); throw new Error('response_limit'); }
      body += decoder.decode(chunk.value, { stream: true });
    }
    body += decoder.decode();
    const value: unknown = JSON.parse(body);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_response');
    return value as Record<string, unknown>;
  } finally { reader.releaseLock(); }
}

// Stable UUIDv8 (122 hash bits) scoped to the issuer and its immutable subject.
// No identity is derived from email, model args, caller headers or provider IDs.
function ownerId(issuer: string, subject: string): string {
  const bytes = createHash('sha256').update(JSON.stringify(['ohvatych:oauth-owner:v1', issuer, subject])).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 15) | 0x80;
  bytes[8] = (bytes[8] & 63) | 0x80;
  const h = bytes.toString('hex');
  return [h.slice(0, 8), h.slice(8, 12), h.slice(12, 16), h.slice(16, 20), h.slice(20)].join('-');
}

const encodedCredential = (value: string) => new URLSearchParams({ x: value }).toString().slice(2);
const epoch = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;

export async function verifyOAuth(request: Request, config: OAuthConfig): Promise<OAuthResult> {
  const header = request.headers.get('authorization');
  if (header === null) return { kind: 'missing' };
  if (header.length > MAX_TOKEN + 7) return { kind: 'invalid' };
  const token = /^Bearer ([A-Za-z0-9._~+/-]+=*)$/i.exec(header)?.[1];
  if (!token || token.length > MAX_TOKEN) return { kind: 'invalid' };
  try {
    const credentials = Buffer.from(encodedCredential(config.introspectionClientId) + ':' +
      encodedCredential(config.introspectionSecret)).toString('base64');
    const signal = AbortSignal.timeout(TIMEOUT);
    const response = await fetch(config.introspectionUrl, {
      method: 'POST', headers: { Authorization: 'Basic ' + credentials,
        'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      cache: 'no-store', redirect: 'error', signal,
      body: new URLSearchParams({ token, token_type_hint: 'access_token' }).toString(),
    });
    if (response.status !== 200 || signal.aborted) {
      void response.body?.cancel().catch(() => undefined);
      return { kind: 'unavailable' };
    }
    const claims = await boundedJSON(response);
    if (signal.aborted) return { kind: 'unavailable' };
    if (claims.active !== true) return { kind: 'invalid' };
    // RFC 7662 permits optional fields; our chosen AS must return this stricter
    // contract for access tokens. Missing/ambiguous claims are never inferred.
    const audience = claims.aud;
    const matchesAudience = audience === config.resource ||
      (Array.isArray(audience) && audience.length === 1 && audience[0] === config.resource);
    const now = Math.floor(Date.now() / 1000);
    if (claims.iss !== config.issuer || !matchesAudience || claims.client_id !== config.allowedClientId ||
        typeof claims.token_type !== 'string' || claims.token_type.toLowerCase() !== 'bearer' ||
        (claims.token_use !== undefined && claims.token_use !== 'access') ||
        typeof claims.sub !== 'string' || claims.sub.length < 1 || claims.sub.length > 255 ||
        !/^[\x21-\x7e]+$/.test(claims.sub) ||
        !epoch(claims.exp) || claims.exp <= now ||
        (claims.nbf !== undefined && (!epoch(claims.nbf) || claims.nbf > now)) ||
        (claims.iat !== undefined && (!epoch(claims.iat) || claims.iat > now || claims.iat >= claims.exp))) {
      return { kind: 'invalid' };
    }
    if (typeof claims.scope !== 'string' || !claims.scope.split(' ').includes(OAUTH_SCOPE)) {
      return { kind: 'insufficient_scope' };
    }
    return { kind: 'authenticated', userId: ownerId(config.issuer, claims.sub) };
  } catch { return { kind: 'unavailable' }; }
}
