const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile, spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { promisify } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');
const {
  collectPilotThreadsHistory, pilotCollectionEnabled,
} = require('../.test-build/mcp/lib/mcp-history-collector');
const { authenticateMcp, createWorkspace } = require('../.test-build/mcp/lib/mcp-auth');
const { bindVerifiedProviderAccount, revokeProviderBinding, activeBindingCheck } = require('../.test-build/mcp/lib/mcp-bindings');
const { createCollectionJournal, collectionJournalKey } = require('../.test-build/mcp/lib/mcp-collection-journal');
const { createReserveRequest } = require('../.test-build/mcp/lib/mcp-budget');
const { readThreadsHistory, updateThreadsHistory } = require('../.test-build/mcp/lib/mcp-history-store');

const DAY = 86400000;
const HOUR = 3600000;
const native = '90071992547409930001';
const profile = 'a'.repeat(24);
const providerAccount = 'b'.repeat(24);
const binding = { profileId: profile, accountId: providerAccount, platformUserId: native };
const resource = 'https://ohv.invalid/api/mcp';
const issuer = 'https://auth.invalid';
const authUrl = issuer + '/oauth/introspect';
const redisUrl = 'https://collector-redis.invalid';
const configured = {
  OHV_MCP_OAUTH_ENABLED: '1', OHV_MCP_ANALYTICS_ENABLED: '1', OHV_MCP_AUTH_ENABLED: '0',
  OHV_MCP_DEMO_ENABLED: '0', OHV_MCP_THREADS_ONBOARDING_ENABLED: '0',
  OHV_MCP_HISTORY_COLLECTION_ENABLED: '1', OHV_MCP_HISTORY_REDIS_ENABLED: '1',
  OHV_MCP_OAUTH_RESOURCE: resource, OHV_MCP_OAUTH_ISSUER: issuer,
  OHV_MCP_OAUTH_INTROSPECTION_URL: authUrl, OHV_MCP_OAUTH_CHATGPT_CLIENT_ID: 'chatgpt-test',
  OHV_MCP_OAUTH_INTROSPECTION_CLIENT_ID: 'server', OHV_MCP_OAUTH_INTROSPECTION_SECRET: 'fake-secret',
  ZERNIO_API_KEY: 'synthetic-only', UPSTASH_REDIS_REST_URL: redisUrl, UPSTASH_REDIS_REST_TOKEN: 'synthetic-only',
  OHV_MCP_ZERNIO_WORKSPACE_DAILY_LIMIT: '30', OHV_MCP_ZERNIO_GLOBAL_DAILY_LIMIT: '30',
};
const iso = n => new Date(n).toISOString();
const request = (who = 'alice') => new Request(resource, { method: 'POST', headers: { authorization: 'Bearer synthetic-' + who } });
const claims = who => {
  const now = Math.floor(Date.now()/1000);
  return { active: true, sub: who, iss: issuer, aud: resource, client_id: 'chatgpt-test',
    token_type: 'Bearer', token_use: 'access', scope: 'threads:read', iat: now - 1, exp: now + 300 };
};
function env(t, changes) {
  const prior = Object.fromEntries(Object.keys(changes).map(key => [key, process.env[key]]));
  Object.assign(process.env, changes);
  t.after(() => {
    for (const [k,v] of Object.entries(prior)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  });
}
function args(workspaceId = '00000000-0000-4000-8000-000000000001', age = 72) {
  const published = Date.now() - age * HOUR;
  const start = Math.floor(published / DAY) * DAY;
  const scope = { workspaceId, platform: 'threads', accountRef: native };
  return { scope, listing: { scope: { ...scope }, window: {
    start: iso(start), end: iso(start + DAY), listingComplete: null,
    posts: [{ postId: '12345', publishedAt: iso(published) }],
  } }, policy: {
    cutoffAt: iso(Date.now()-30*DAY), maxRecords: 1000, maxBytes: 262144,
    targetAgeHours: 72, toleranceHours: 6, maxPages: 2, remainingRequests: 4, cooldownMinutes: 1,
  }};
}
test('collection requires independent exact flags and full pilot preflight; disabled does no I/O', async t => {
  env(t, configured);
  assert.equal(pilotCollectionEnabled(configured), true);
  for (const key of ['OHV_MCP_HISTORY_COLLECTION_ENABLED','OHV_MCP_HISTORY_REDIS_ENABLED','OHV_MCP_ANALYTICS_ENABLED','OHV_MCP_OAUTH_ENABLED']) {
    assert.equal(pilotCollectionEnabled({ ...configured, [key]: 'true' }), false);
  }
  assert.equal(pilotCollectionEnabled({ ...configured, ZERNIO_API_KEY: '' }), false);
  process.env.OHV_MCP_HISTORY_COLLECTION_ENABLED = '0';
  const fetch = t.mock.method(global, 'fetch', async () => { throw Error('unexpected network'); });
  assert.equal((await collectPilotThreadsHistory(request(), args())).code, 'disabled');
  assert.equal(fetch.mock.callCount(), 0);
});
test('wrong scoped listing, extra provider IDs, unsupported policies fail before auth', async t => {
  env(t, configured);
  const fetch = t.mock.method(global, 'fetch', async () => { throw Error('unexpected network'); });
  const a = args();
  for (const input of [
    { ...a, profileId: profile }, { ...a, listing: { ...a.listing, scope: { ...a.scope, accountRef: '999' } } },
    { ...a, policy: { ...a.policy, cooldownMinutes: 0 } },
    { ...a, policy: { ...a.policy, toleranceHours: 1/7 } },
    { ...a, listing: { ...a.listing, window: { ...a.listing.window, posts: [{ ...a.listing.window.posts[0], scope: {} }] } } },
  ]) assert.equal((await collectPilotThreadsHistory(request(), input)).code, 'invalid_input');
  assert.equal(fetch.mock.callCount(), 0);
});
test('bad journal response and Redis transport failures are sanitized', async t => {
  env(t, configured);
  const j = createCollectionJournal({ userId: '00000000-0000-4000-8000-000000000002' }, args().scope.workspaceId, binding);
  let result = ['ok', String(Date.now()), '2026-01-01', 'bad-secret'];
  t.mock.method(global, 'fetch', async () => {
    if (result === null) throw Error('fake-secret');
    return Response.json({ result });
  });
  assert.deepEqual(await j.read(), { ok: false, code: 'corrupt' });
  result = null;
  assert.deepEqual(await j.read(), { ok: false, code: 'unavailable' });
});

const serverBin = process.env.OHV_TEST_REDIS_SERVER || 'redis-server';
const cliBin = process.env.OHV_TEST_REDIS_CLI || 'redis-cli';
const hasRedis = [serverBin, cliBin].every(bin => spawnSync(bin, ['--version'], { timeout: 2000 }).status === 0);
if (process.env.OHV_REQUIRE_TEST_REDIS === '1' && !hasRedis) throw Error('Redis required');
const integration = { skip: hasRedis ? false : 'requires local redis-server and redis-cli' };
const run = promisify(execFile);

async function fixture(t, options = {}) {
  env(t, configured);
  const dir = await mkdtemp(join(tmpdir(), 'ohv-collect-'));
  const socket = join(dir, 'redis.sock');
  const server = spawn(serverBin, ['--port','0','--unixsocket',socket,'--unixsocketperm','700','--dir',dir,
    '--save','','--appendonly','no'], { stdio: 'ignore' });
  const stopped = once(server, 'close');
  t.after(async () => { server.kill(); try { await stopped; } finally { await rm(dir, {recursive:true,force:true}); } });
  async function redis(...aa) {
    const { stdout } = await run(cliBin, ['-s',socket,'--json','-e',...aa.map(String)], {timeout:3000,maxBuffer:2*1024*1024});
    return JSON.parse(stdout);
  }
  for (let i=0;;i++) {
    try { assert.equal(await redis('PING'),'PONG'); break; }
    catch (e) { if(i===49 || server.exitCode!==null) throw e; await delay(20); }
  }
  const state = { active: true, calls: [], onVerify: undefined, onRead: undefined, redisBefore: undefined, redisAfter: undefined };
  let input;
  t.mock.method(global, 'fetch', async (url, init) => {
    if (url === redisUrl) {
      const command = JSON.parse(init.body);
      try {
        if (state.redisBefore) await state.redisBefore(command);
        const result = await redis(...command);
        if (state.redisAfter) await state.redisAfter(command, result);
        return Response.json({ result });
      } catch { return Response.json({ error: 'synthetic Redis error' }, {status:503}); }
    }
    if (url === authUrl) {
      const who = new URLSearchParams(init.body).get('token');
      return Response.json(state.active && ['synthetic-alice','synthetic-bob'].includes(who) ? claims(who) : {active:false});
    }
    const u = new URL(url);
    assert.equal(u.origin, 'https://zernio.com');
    assert.equal(init.method, 'GET');
    assert.equal(init.redirect, 'error');
    state.calls.push(u.pathname);
    if (u.pathname === '/api/v1/accounts') {
      if (state.onVerify) await state.onVerify();
      return Response.json({ accounts:[{ _id:providerAccount, profileId:profile, platform:'threads',
        platformUserId:native, username:'test_user',isActive:true,scopeAreas:['read'] }], hasAnalyticsAccess:true });
    }
    assert.equal(u.pathname,'/api/v1/analytics');
    const publication = input.listing.window.posts[0].publishedAt;
    assert.equal(u.searchParams.get('fromDate'), publication.slice(0,10));
    assert.equal(u.searchParams.get('toDate'), publication.slice(0,10));
    assert.equal(u.searchParams.get('accountId'), providerAccount);
    if (state.onRead) await state.onRead();
    const row = { publishedAt:publication, content:'never-return-this',
      platformAnalytics:[{ accountId:providerAccount,platform:'threads',status:'published',platformPostId:'12345',
        syncStatus:options.pending?'pending':'synced',analytics:{views:100,likes:0,comments:null,shares:3,
          ...(options.unknown ? {} : {lastUpdated:iso(Date.parse(publication)+72*HOUR)})} }] };
    return Response.json({hasAnalyticsAccess:true,posts:[row],pagination:{page:1,limit:25,total:1,pages:1}});
  });
  const principal = await authenticateMcp(request());
  const workspaceId = await createWorkspace(principal);
  assert.equal(await bindVerifiedProviderAccount(principal, workspaceId, binding),true);
  input = args(workspaceId, options.age ?? 72);
  const key = collectionJournalKey(workspaceId,native);
  const historyKey = 'ohv:mcp:history:zernio:1:'+workspaceId+':'+native;
  const journal = createCollectionJournal(principal, workspaceId, binding);
  const date = input.listing.window.posts[0].publishedAt.slice(0,10);
  const runCollection = (a=input, who='alice') => collectPilotThreadsHistory(request(who),a);
  const reserve = claim => createReserveRequest(principal,workspaceId,{kind:'bound',binding,collectionClaim:claim});
  const operation = {operation:'verify_account',profileId:profile,accountId:providerAccount};
  const take = async (when=Date.now(), deadline=when+HOUR) => journal.claim(date, when, deadline,1);
  const quota = () => redis('GET','ohv:mcp:budget:zernio:global');
  return { redis,state,principal,workspaceId,input,key,historyKey,journal,date,runCollection,reserve,operation,take,quota };
}
test('one pass reserves two actual GETs and persists genuine snapshotAt, not retrievedAt', integration, async t => {
  const x = await fixture(t);
  const r = await x.runCollection();
  assert.equal(r.ok,true);
  assert.deepEqual(r.counts,{planned:1,claimed:1,recorded:1,skipped:0,received:1,unusable:0});
  assert.equal(r.listingCompletenessProven,false);
  assert.deepEqual(x.state.calls,['/api/v1/accounts','/api/v1/analytics']);
  assert.match(await x.quota(),/:2$/);
  const stored = JSON.parse(await x.redis('GET',x.historyKey));
  assert.equal(stored.records.length,1);
  const row=stored.records[0];
  assert.equal(row.snapshotAt,iso(Date.parse(x.input.listing.window.posts[0].publishedAt)+72*HOUR));
  assert.equal(row.metrics.likes,0); assert.equal(row.metrics.comments,null);
  assert.equal((await x.journal.read()).attempts[0].state,'recorded');
  assert.equal(await x.redis('PTTL',x.key),-1);
  assert.ok(!JSON.stringify(r).includes(native));
  assert.equal((await x.runCollection()).ok,true);
  assert.equal(x.state.calls.length,2);
});
test('no due posts or zero budget does not claim or debit', integration, async t => {
  const x=await fixture(t);
  const noBudget={...x.input,policy:{...x.input.policy,remainingRequests:0}};
  const r=await x.runCollection(noBudget);
  assert.equal(r.ok,true); assert.equal(r.counts.planned,0);
  const empty={...x.input,listing:{...x.input.listing,window:{...x.input.listing.window,posts:[]}}};
  assert.equal((await x.runCollection(empty)).counts.planned,0);
  assert.equal(await x.redis('EXISTS',x.key),0);assert.equal(x.state.calls.length,0);assert.equal(await x.quota(),null);
});
test('other owner and inactive OAuth cannot collect or read journal',integration,async t=>{
  const x=await fixture(t);
  assert.equal((await x.runCollection(x.input,'bob')).code,'account_unavailable');
  x.state.active=false;
  assert.equal((await x.runCollection()).code,'unauthorized');
  assert.equal(x.state.calls.length,0);
});
test('parallel claims: only one winner, stale completion cannot change current state',integration,async t=>{
  const x=await fixture(t);
  const results=await Promise.all([x.take(),x.take()]);
  assert.equal(results.filter(r=>r.ok).length,1);
  assert.equal(results.find(r=>!r.ok).code,'held');
  const c=results.find(r=>r.ok).claim;
  assert.equal(await x.journal.finish({...c,token:'00000000-0000-4000-8000-000000000001'},'recorded'),false);
  assert.equal(await x.journal.finish(c,'recorded'),true);
  assert.equal((await x.take()).code,'cooldown');
  assert.equal(await x.journal.finish(c,'hold'),false);
  // A stale plan cannot retry a newer attempt even after cooldown has elapsed.
  const newer = Date.now()-120000;
  const olderPlan = newer-1000;
  await x.redis('HSET',x.key,x.date,'recorded|'+c.token+'|'+newer+'|'+(newer+HOUR));
  assert.equal((await x.take(olderPlan,Date.now()+HOUR)).code,'cooldown');
  assert.equal((await x.take()).ok,true);
});
test('hold and claimed survive cooldown without automatic takeover',integration,async t=>{
  const x=await fixture(t);
  const r=await x.take();assert.equal(r.ok,true);
  assert.equal(await x.journal.finish(r.claim,'hold'),true);
  const old=Date.now()-120000;
  const keyRow='hold|'+r.claim.token+'|'+old+'|'+(old+HOUR);
  await x.redis('HSET',x.key,x.date,keyRow);
  assert.equal((await x.take()).code,'held');
  const run=await x.runCollection();
  assert.equal(run.ok,true);assert.equal(run.counts.skipped,1);assert.equal(x.state.calls.length,0);
  await x.redis('HSET',x.key,x.date,keyRow.replace(/^hold/,'claimed'));
  assert.equal((await x.take()).code,'held');
});
test('claim atomically checked together with quota; stale token or removed claim never debits',integration,async t=>{
  const x=await fixture(t);
  const r=await x.take();assert.equal(r.ok,true);
  const c=r.claim;
  const stale=x.reserve({...c,token:'00000000-0000-4000-8000-000000000002'});
  assert.equal(await stale(x.operation),false);assert.equal(await x.quota(),null);
  const debit=x.reserve(c);
  assert.equal(await debit(x.operation),true);assert.match(await x.quota(),/:1$/);
  await x.journal.finish(c,'hold');
  assert.equal(await debit(x.operation),false);assert.match(await x.quota(),/:1$/);
});
test('expired deadline blocks claim and reservation without consuming quota',integration,async t=>{
  const x=await fixture(t);
  assert.equal((await x.take(Date.now()-1000,Date.now()-1)).code,'expired');
  const r=await x.take();assert.equal(r.ok,true);
  const now=Date.now();
  const old={...r.claim,attemptedAtMs:now-1000,deadlineMs:now-1};
  await x.redis('HSET',x.key,x.date,'claimed|'+old.token+'|'+old.attemptedAtMs+'|'+old.deadlineMs);
  assert.equal(await x.reserve(old)(x.operation),false);assert.equal(await x.quota(),null);
});
test('simultaneous full passes cannot both spend for the same date',integration,async t=>{
  const x=await fixture(t);
  const results=await Promise.all([x.runCollection(),x.runCollection()]);
  assert.equal(results.reduce((n,r)=>n+r.counts.recorded,0),1);
  assert.equal(x.state.calls.length,2);assert.match(await x.quota(),/:2$/);
});
test('one remaining global request: second GET denied and journal records a known block',integration,async t=>{
  const x=await fixture(t);
  process.env.OHV_MCP_ZERNIO_GLOBAL_DAILY_LIMIT='1';
  const r=await x.runCollection();
  assert.equal(r.code,'budget_denied');
  assert.deepEqual(x.state.calls,['/api/v1/accounts']);
  assert.match(await x.quota(),/:1$/);assert.equal((await x.journal.read()).attempts[0].state,'blocked');
  assert.equal(await x.redis('EXISTS',x.historyKey),0);
});
test('binding revoked after verification: no analytics GET, no history write',integration,async t=>{
  const x=await fixture(t);
  x.state.onVerify=async()=>assert.equal(await revokeProviderBinding(x.principal,x.workspaceId,native),true);
  const r=await x.runCollection();
  assert.equal(r.ok,false);assert.equal(x.state.calls.length,1);
  assert.match(await x.quota(),/:1$/);assert.equal(await x.redis('EXISTS',x.historyKey),0);
});
test('revocation while analytics is in flight blocks persistence',integration,async t=>{
  const x=await fixture(t);
  x.state.onRead=async()=>assert.equal(await revokeProviderBinding(x.principal,x.workspaceId,native),true);
  assert.equal((await x.runCollection()).code,'account_unavailable');
  assert.equal(x.state.calls.length,2);assert.equal(await x.redis('EXISTS',x.historyKey),0);
});
test('unknown outcome: provider failure holds job; no history and no retry',integration,async t=>{
  const x=await fixture(t);
  x.state.onRead=async()=>{throw Error('fake-private-error')};
  const result=await x.runCollection();
  assert.equal(result.code,'provider_unavailable');
  assert.equal((await x.journal.read()).attempts[0].state,'hold');
  assert.equal(await x.redis('EXISTS',x.historyKey),0);
  assert.ok(!JSON.stringify(result).includes('fake-private-error'));
  await x.runCollection();assert.equal(x.state.calls.length,2);
});
test('lost response after claim refuses network and retains claimed barrier',integration,async t=>{
  const x=await fixture(t);
  x.state.redisAfter=async(cmd,res)=>{
    if(cmd[0]==='EVAL' && cmd[1].includes("date, 'claimed|'") && Array.isArray(res) && res[0]==='ok') throw Error('lost');
  };
  assert.equal((await x.runCollection()).code,'journal_unavailable');
  assert.equal(x.state.calls.length,0);
  assert.equal((await x.journal.read()).attempts[0].state,'claimed');
});
test('unknown snapshot does not manufacture measured data; pending completes attempt',integration,async t=>{
  const x=await fixture(t,{pending:true});
  const result=await x.runCollection();assert.equal(result.ok,true);assert.equal(result.counts.unusable,1);
  const stored=JSON.parse(await x.redis('GET',x.historyKey));assert.deepEqual(stored.records,[]);
  assert.equal((await x.journal.read()).attempts[0].state,'recorded');
});
test('corrupt journal and corrupt history block all provider reads',integration,async t=>{
  const x=await fixture(t);
  const check=activeBindingCheck(x.principal,x.workspaceId,binding);
  await x.redis('HSET',x.key,'binding',check.args[1],x.date,'bad-secret');
  assert.equal((await x.runCollection()).code,'journal_unavailable');
  await x.redis('DEL',x.key);await x.redis('SET',x.historyKey,'bad-secret');
  assert.equal((await x.runCollection()).code,'history_unavailable');
  assert.equal(x.state.calls.length,0);assert.equal(await x.quota(),null);
});
test('history operations refuse a different expected provider binding',integration,async t=>{
  const x=await fixture(t);
  const policy={reportAt:iso(Date.now()),cutoffAt:x.input.policy.cutoffAt,maxRecords:1000,maxBytes:262144};
  const wrong={...binding,accountId:'c'.repeat(24)};
  assert.equal((await readThreadsHistory(x.principal,x.workspaceId,native,policy,wrong)).code,'account_unavailable');
  assert.equal((await updateThreadsHistory(x.principal,x.workspaceId,native,policy,'[]',wrong)).code,'account_unavailable');
  assert.equal(await x.redis('EXISTS',x.historyKey),0);
});

test('journal size cap rejects new claims without overwriting existing history',integration,async t=>{
  const x=await fixture(t);const check=activeBindingCheck(x.principal,x.workspaceId,binding);
  const old=Date.now()-2*DAY;
  const row='recorded|00000000-0000-4000-8000-000000000001|'+old+'|'+(old+HOUR);
  const fields=['binding',check.args[1]];
  for(let i=0;i<128;i++) fields.push(iso(Date.now()-(i+10)*DAY).slice(0,10),row);
  await x.redis('HSET',x.key,...fields);
  assert.equal((await x.journal.read()).ok,true);
  assert.equal((await x.take()).code,'limit_exceeded');
  assert.equal(await x.redis('HLEN',x.key),129);
  assert.equal(await x.quota(),null);
});
test('lost storage acknowledgment leaves permanent hold, despite possible saved history',integration,async t=>{
  const x=await fixture(t);
  let lostWrites=0;
  x.state.redisAfter=async(cmd,res)=>{
    // Read validates with the same CAS script, but an empty replacement.
    // Drop the reply only after a successful history write.
    if(cmd[0]==='EVAL' && cmd[1].includes("redis.call('SET', KEYS[5], ARGV[7])") && cmd.at(-1)!=='' && res==='ok') {
      lostWrites++;
      throw Error('lost');
    }
  };
  const r=await x.runCollection();assert.equal(r.code,'storage_unavailable');
  assert.equal(lostWrites,1);
  assert.equal(await x.redis('EXISTS',x.historyKey),1);
  assert.equal((await x.journal.read()).attempts[0].state,'hold');
  assert.equal(x.state.calls.length,2);
});
