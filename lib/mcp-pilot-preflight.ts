import { parseDailyQuota } from './mcp-budget';
import { oauthConfig } from './mcp-oauth';

const oauthUrls = [
  'OHV_MCP_OAUTH_RESOURCE',
  'OHV_MCP_OAUTH_ISSUER',
  'OHV_MCP_OAUTH_INTROSPECTION_URL',
] as const;
const oauthCredentials = [
  'OHV_MCP_OAUTH_CHATGPT_CLIENT_ID',
  'OHV_MCP_OAUTH_INTROSPECTION_CLIENT_ID',
  'OHV_MCP_OAUTH_INTROSPECTION_SECRET',
] as const;
const oauthFields = [...oauthUrls, ...oauthCredentials] as const;
const oauthEnabled = 'OHV_MCP_OAUTH_ENABLED';
const redisUrl = 'UPSTASH_REDIS_REST_URL';
const redisToken = 'UPSTASH_REDIS_REST_TOKEN';
const zernioKey = 'ZERNIO_API_KEY';
const onboardingEnabled = 'OHV_MCP_THREADS_ONBOARDING_ENABLED';
const callbackUrl = 'OHV_MCP_THREADS_CALLBACK_URL';
const quotaFields = ['OHV_MCP_ZERNIO_WORKSPACE_DAILY_LIMIT', 'OHV_MCP_ZERNIO_GLOBAL_DAILY_LIMIT'] as const;

type Field = typeof oauthFields[number] | typeof quotaFields[number] |
  typeof oauthEnabled | typeof redisUrl | typeof redisToken | typeof zernioKey | typeof onboardingEnabled | typeof callbackUrl | 'OAuth';
type Issue = Readonly<{ field: Field; code: 'missing' | 'invalid' | 'disabled' }>;

const placeholder = /^(?:\.{3}|<[^>]+>|change[-_]?me|replace[-_]?me|placeholder)$/i;

function hasValidHostname(value: string): boolean {
  try {
    const { hostname } = new URL(value);
    return hostname.startsWith('[') ||
      /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/.test(hostname);
  } catch {
    return false;
  }
}

function isRedisUrl(value: string): boolean {
  if (value.length > 2048 || /[?#]/.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.pathname === '/' && !url.username && !url.password &&
      hasValidHostname(value) &&
      (url.href === value || url.href === value + '/');
  } catch {
    return false;
  }
}

function isCallback(value: string): boolean {
  if (value.length > 2048 || /[?#]/.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && hasValidHostname(value) &&
      url.href === value;
  } catch { return false; }
}

function isCredential(value: string): boolean {
  return value.length <= 2048 && /^[\x21-\x7e]+$/.test(value);
}

// Offline only. Issues contain fixed identifiers and never any supplied value.
export function checkPilotConfiguration(env: Readonly<NodeJS.ProcessEnv>) {
  const issues: Issue[] = [];

  function check(field: Exclude<Field, 'OAuth'>, valid: (value: string) => boolean): boolean {
    const value = env[field];
    if (value === undefined || value === '') {
      issues.push({ field, code: 'missing' });
    } else if (placeholder.test(value) || !valid(value)) {
      issues.push({ field, code: 'invalid' });
    } else {
      return true;
    }
    return false;
  }

  if (env[oauthEnabled] === '0') issues.push({ field: oauthEnabled, code: 'disabled' });
  else check(oauthEnabled, value => value === '1');

  const fieldsValid = [
    ...oauthUrls.map(field => check(field, hasValidHostname)),
    ...oauthCredentials.map(field => check(field, isCredential)),
  ];

  if (fieldsValid.every(Boolean) && !oauthConfig(env)) issues.push({ field: 'OAuth', code: 'invalid' });

  check(redisUrl, isRedisUrl);
  check(redisToken, isCredential);
  check(zernioKey, isCredential);
  // Onboarding is optional for manually provisioned pilot bindings, but when
  // requested its trusted callback must pass the same offline safety gate.
  if (env[onboardingEnabled] === '1') check(callbackUrl, isCallback);
  else if (env[onboardingEnabled] !== undefined && env[onboardingEnabled] !== '0') {
    issues.push({ field: onboardingEnabled, code: 'invalid' });
  }
  for (const field of quotaFields) check(field, value => parseDailyQuota(value) > 0);

  return { configurationReady: issues.length === 0, externalChecks: 'not_run' as const, issues };
}
