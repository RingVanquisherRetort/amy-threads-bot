const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { join } = require('node:path');
const { checkPilotConfiguration } = require('../.test-build/mcp/lib/mcp-pilot-preflight');

const valid = Object.freeze({
  OHV_MCP_OAUTH_ENABLED: '1',
  OHV_MCP_OAUTH_RESOURCE: 'https://mcp.invalid/api/mcp',
  OHV_MCP_OAUTH_ISSUER: 'https://auth.invalid/tenant/',
  OHV_MCP_OAUTH_INTROSPECTION_URL: 'https://auth.invalid/tenant/introspect',
  OHV_MCP_OAUTH_CHATGPT_CLIENT_ID: 'synthetic-chatgpt-client',
  OHV_MCP_OAUTH_INTROSPECTION_CLIENT_ID: 'synthetic-introspection-client',
  OHV_MCP_OAUTH_INTROSPECTION_SECRET: 'synthetic-introspection-secret',
  UPSTASH_REDIS_REST_URL: 'https://redis.invalid',
  UPSTASH_REDIS_REST_TOKEN: 'synthetic-redis-secret',
  ZERNIO_API_KEY: 'synthetic-provider-secret',
  OHV_MCP_ZERNIO_WORKSPACE_DAILY_LIMIT: '2',
  OHV_MCP_ZERNIO_GLOBAL_DAILY_LIMIT: '3',
});

test('accepts a complete configuration without accessing the network or advertising live readiness', t => {
  const fetch = t.mock.method(global, 'fetch', () => assert.fail('Unexpected outbound request'));
  assert.deepEqual(checkPilotConfiguration(valid), {
    configurationReady: true, externalChecks: 'not_run', issues: [],
  });
  assert.equal(fetch.mock.callCount(), 0);
});

test('each absent or empty setting blocks readiness', () => {
  for (const field of Object.keys(valid)) {
    const { [field]: omitted, ...missing } = valid;
    for (const env of [missing, { ...valid, [field]: '' }]) {
      const result = checkPilotConfiguration(env);
      assert.equal(result.configurationReady, false);
      assert.deepEqual(result.issues, [{ field, code: 'missing' }]);
    }
  }
});

test('rejects disabled OAuth, unsafe URL configurations and malformed credentials', () => {
  const cases = [
    ['OHV_MCP_OAUTH_ENABLED', '0', 'OHV_MCP_OAUTH_ENABLED', 'disabled'],
    ['OHV_MCP_OAUTH_ENABLED', 'true', 'OHV_MCP_OAUTH_ENABLED'],
    ['OHV_MCP_OAUTH_RESOURCE', 'https://mcp.invalid/api/other', 'OAuth'],
    ['OHV_MCP_OAUTH_ISSUER', 'http://auth.invalid/tenant/', 'OAuth'],
    ['OHV_MCP_OAUTH_ISSUER', 'https://...', 'OHV_MCP_OAUTH_ISSUER'],
    ['OHV_MCP_OAUTH_INTROSPECTION_URL', 'https://different.invalid/token', 'OAuth'],
    ['OHV_MCP_OAUTH_INTROSPECTION_URL', 'https://auth.invalid/token#private', 'OAuth'],
    ['OHV_MCP_OAUTH_CHATGPT_CLIENT_ID', valid.OHV_MCP_OAUTH_INTROSPECTION_CLIENT_ID, 'OAuth'],
    ['OHV_MCP_OAUTH_INTROSPECTION_SECRET', 'bad secret', 'OHV_MCP_OAUTH_INTROSPECTION_SECRET'],
    ['OHV_MCP_OAUTH_INTROSPECTION_SECRET', 'change-me', 'OHV_MCP_OAUTH_INTROSPECTION_SECRET'],
    ['UPSTASH_REDIS_REST_URL', 'http://redis.invalid', 'UPSTASH_REDIS_REST_URL'],
    ['UPSTASH_REDIS_REST_URL', 'https://...', 'UPSTASH_REDIS_REST_URL'],
    ['UPSTASH_REDIS_REST_URL', 'https://user:pass@redis.invalid', 'UPSTASH_REDIS_REST_URL'],
    ['UPSTASH_REDIS_REST_URL', 'https://redis.invalid/unexpected', 'UPSTASH_REDIS_REST_URL'],
    ['UPSTASH_REDIS_REST_URL', 'https://redis.invalid/?token=private', 'UPSTASH_REDIS_REST_URL'],
    ['UPSTASH_REDIS_REST_URL', 'https://redis.invalid/#', 'UPSTASH_REDIS_REST_URL'],
    ['UPSTASH_REDIS_REST_TOKEN', '...', 'UPSTASH_REDIS_REST_TOKEN'],
    ['UPSTASH_REDIS_REST_TOKEN', 'bad\r\nAuthorization', 'UPSTASH_REDIS_REST_TOKEN'],
  ];
  for (const [setting, value, field, code = 'invalid'] of cases) {
    const result = checkPilotConfiguration({ ...valid, [setting]: value });
    assert.equal(result.configurationReady, false);
    assert.deepEqual(result.issues, [{ field, code }]);
  }
});

test('accepts only positive integer quotas within the runtime limit', () => {
  for (const field of ['OHV_MCP_ZERNIO_WORKSPACE_DAILY_LIMIT', 'OHV_MCP_ZERNIO_GLOBAL_DAILY_LIMIT']) {
    for (const value of ['0', '-1', '+1', '01', '2.5', '2e3', ' 2', '2147483648']) {
      const result = checkPilotConfiguration({ ...valid, [field]: value });
      assert.deepEqual(result.issues, [{ field, code: 'invalid' }]);
      assert.equal(result.configurationReady, false);
    }
    assert.equal(checkPilotConfiguration({ ...valid, [field]: '2147483647' }).configurationReady, true);
  }
});

test('CLI fails closed, emits JSON and keeps credentials and endpoints out of output', () => {
  const script = join(__dirname, '../.test-build/mcp/scripts/mcp-pilot-preflight.js');
  const malformed = {
    ...valid,
    UPSTASH_REDIS_REST_URL: 'https://redis.invalid/?secret=never-print-this',
    OHV_MCP_OAUTH_INTROSPECTION_SECRET: 'do not echo this value',
  };
  for (const [env, status] of [[valid, 0], [malformed, 1]]) {
    const result = spawnSync(process.execPath, [script], { env, encoding: 'utf8' });
    assert.equal(result.status, status);
    assert.equal(result.stderr, '');
    assert.deepEqual(JSON.parse(result.stdout), checkPilotConfiguration(env));
    for (const value of [
      ...Object.values(malformed).filter(value => value.length > 3),
      ...Object.values(valid).filter(value => value.length > 3),
      'never-print-this',
    ]) assert.ok(!result.stdout.includes(value));
  }
});
