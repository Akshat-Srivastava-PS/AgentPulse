import test from 'node:test';
import assert from 'node:assert';
import crypto from 'node:crypto';
import { dispatchRequest, insertStripeIncidentFixture } from './testHelper.js';

// Round 2 of the 2026-12-12 agent-ready / agent-red-team findings:
// JSON-LD structured data, Idempotency-Key on writes, limit/offset
// pagination on list endpoints, and CORS scoping off the admin surface.

async function registerAgent(name) {
  const res = await dispatchRequest({
    method: 'POST',
    url: '/v1/agents/register',
    body: { agent_name: name, operator_url: 'https://example.com/bot' }
  });
  assert.strictEqual(res.status, 201);
  return (await res.json()).agent;
}

test('agent-ready: homepage carries parseable JSON-LD (WebAPI + SoftwareApplication offers)', async () => {
  const res = await dispatchRequest({ url: '/' });
  assert.strictEqual(res.status, 200);
  const html = await res.text();
  const match = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
  assert.ok(match, 'JSON-LD script block present');
  const data = JSON.parse(match[1]);
  const graph = data['@graph'];
  assert.ok(Array.isArray(graph));
  const api = graph.find(n => n['@type'] === 'WebAPI');
  const app = graph.find(n => n['@type'] === 'SoftwareApplication');
  assert.ok(api, 'WebAPI node');
  assert.ok(app, 'SoftwareApplication node');
  assert.ok(api.documentation.endsWith('/openapi.json'));
  const prices = Object.fromEntries(app.offers.map(o => [o.name, o.price]));
  assert.deepStrictEqual(prices, { Free: '0', Pro: '29', Team: '99' });
});

test('idempotency: retried registration replays the same agent, no duplicate', async () => {
  const key = crypto.randomUUID();
  const body = { agent_name: 'IdempotentBot', operator_url: 'https://example.com/idem' };
  const headers = { 'idempotency-key': key };

  const first = await dispatchRequest({ method: 'POST', url: '/v1/agents/register', headers, body });
  assert.strictEqual(first.status, 201);
  assert.strictEqual(first.headers.get('idempotency-replayed'), undefined);
  const firstAgent = (await first.json()).agent;

  const retry = await dispatchRequest({ method: 'POST', url: '/v1/agents/register', headers, body });
  assert.strictEqual(retry.status, 201);
  assert.strictEqual(retry.headers.get('idempotency-replayed'), 'true');
  const retryAgent = (await retry.json()).agent;
  assert.strictEqual(retryAgent.id, firstAgent.id);
  assert.strictEqual(retryAgent.api_key, firstAgent.api_key);
});

test('idempotency: same key with a different request is a 409', async () => {
  const key = crypto.randomUUID();
  const headers = { 'idempotency-key': key };
  const first = await dispatchRequest({
    method: 'POST', url: '/v1/agents/register', headers,
    body: { agent_name: 'ConflictBotA', operator_url: 'https://example.com/a' }
  });
  assert.strictEqual(first.status, 201);

  const conflict = await dispatchRequest({
    method: 'POST', url: '/v1/agents/register', headers,
    body: { agent_name: 'ConflictBotB', operator_url: 'https://example.com/b' }
  });
  assert.strictEqual(conflict.status, 409);
  assert.ok((await conflict.json()).error.includes('Idempotency-Key'));
});

test('idempotency: failed attempts are not stored; no header means no dedupe', async () => {
  const key = crypto.randomUUID();
  const headers = { 'idempotency-key': key };
  // 400 first (missing operator_url), then the corrected body under the
  // same key must execute, not 409/replay.
  const bad = await dispatchRequest({
    method: 'POST', url: '/v1/agents/register', headers,
    body: { agent_name: 'RetryBot' }
  });
  assert.strictEqual(bad.status, 400);
  const good = await dispatchRequest({
    method: 'POST', url: '/v1/agents/register', headers,
    body: { agent_name: 'RetryBot', operator_url: 'https://example.com/retry' }
  });
  assert.strictEqual(good.status, 201);

  // Without the header, identical registrations still create duplicates.
  const body = { agent_name: 'NoKeyBot', operator_url: 'https://example.com/nokey' };
  const a = await dispatchRequest({ method: 'POST', url: '/v1/agents/register', body });
  const b = await dispatchRequest({ method: 'POST', url: '/v1/agents/register', body });
  assert.notStrictEqual((await a.json()).agent.id, (await b.json()).agent.id);

  // Malformed key is a deterministic 400.
  const malformed = await dispatchRequest({
    method: 'POST', url: '/v1/agents/register',
    headers: { 'idempotency-key': 'has spaces in it' },
    body
  });
  assert.strictEqual(malformed.status, 400);
});

test('idempotency: authenticated webhook create replays instead of duplicating', async () => {
  const agent = await registerAgent('WebhookIdemBot');
  const key = crypto.randomUUID();
  const headers = {
    authorization: `Bearer ${agent.api_key}`,
    'idempotency-key': key
  };
  const body = { url: 'https://example.com/hook', events: ['incident.created'] };

  const first = await dispatchRequest({ method: 'POST', url: '/v1/agents/me/webhooks', headers, body });
  assert.strictEqual(first.status, 201);
  const firstHook = (await first.json()).webhook;

  const retry = await dispatchRequest({ method: 'POST', url: '/v1/agents/me/webhooks', headers, body });
  assert.strictEqual(retry.status, 201);
  assert.strictEqual(retry.headers.get('idempotency-replayed'), 'true');
  const retryHook = (await retry.json()).webhook;
  assert.strictEqual(retryHook.id, firstHook.id);
  assert.strictEqual(retryHook.secret, firstHook.secret);

  const list = await dispatchRequest({
    url: '/v1/agents/me/webhooks',
    headers: { authorization: `Bearer ${agent.api_key}` }
  });
  assert.strictEqual((await list.json()).count, 1);
});

test('idempotency: keys are scoped per agent', async () => {
  const agentA = await registerAgent('ScopeBotA');
  const agentB = await registerAgent('ScopeBotB');
  const key = crypto.randomUUID();
  const body = { dependencies: [{ service: 'stripe' }] };

  const resA = await dispatchRequest({
    method: 'PUT', url: '/v1/agents/me/dependencies',
    headers: { authorization: `Bearer ${agentA.api_key}`, 'idempotency-key': key },
    body
  });
  assert.strictEqual(resA.status, 200);
  assert.strictEqual((await resA.json()).agent_id, agentA.id);

  // Same key, same body, different agent: executes for B, no replay of A.
  const resB = await dispatchRequest({
    method: 'PUT', url: '/v1/agents/me/dependencies',
    headers: { authorization: `Bearer ${agentB.api_key}`, 'idempotency-key': key },
    body
  });
  assert.strictEqual(resB.status, 200);
  assert.strictEqual(resB.headers.get('idempotency-replayed'), undefined);
  assert.strictEqual((await resB.json()).agent_id, agentB.id);
});

test('pagination: /v1/services defaults unchanged, limit/offset page with metadata', async () => {
  const all = await (await dispatchRequest({ url: '/v1/services' })).json();
  assert.ok(all.total >= 30, 'catalog seeded');
  assert.strictEqual(all.count, all.total);
  assert.strictEqual(all.offset, 0);
  assert.strictEqual(all.has_more, false);
  assert.strictEqual(all.services.length, all.total);

  const page1 = await (await dispatchRequest({ url: '/v1/services?limit=5' })).json();
  assert.strictEqual(page1.count, 5);
  assert.strictEqual(page1.total, all.total);
  assert.strictEqual(page1.limit, 5);
  assert.strictEqual(page1.offset, 0);
  assert.strictEqual(page1.has_more, true);
  assert.deepStrictEqual(page1.services, all.services.slice(0, 5));

  const page2 = await (await dispatchRequest({ url: '/v1/services?limit=5&offset=5' })).json();
  assert.deepStrictEqual(page2.services, all.services.slice(5, 10));

  const tail = await (await dispatchRequest({
    url: `/v1/services?limit=500&offset=${all.total - 2}`
  })).json();
  assert.strictEqual(tail.count, 2);
  assert.strictEqual(tail.has_more, false);

  const beyond = await (await dispatchRequest({ url: '/v1/services?limit=5&offset=10000' })).json();
  assert.strictEqual(beyond.count, 0);
  assert.strictEqual(beyond.has_more, false);
});

test('pagination: /v1/incidents metadata, paging, and preserved defaults', async () => {
  insertStripeIncidentFixture();

  const active = await (await dispatchRequest({ url: '/v1/incidents' })).json();
  assert.strictEqual(active.active_only, true);
  assert.strictEqual(active.count, active.incidents.length);
  assert.strictEqual(active.total, active.count);
  assert.strictEqual(active.has_more, false);
  assert.ok(active.total >= 1);

  const recent = await (await dispatchRequest({ url: '/v1/incidents?active_only=false' })).json();
  assert.strictEqual(recent.active_only, false);
  assert.strictEqual(recent.limit, 50);
  assert.ok(recent.total >= recent.count);

  const page = await (await dispatchRequest({
    url: '/v1/incidents?active_only=false&limit=1&offset=0'
  })).json();
  assert.strictEqual(page.count, 1);
  assert.strictEqual(page.limit, 1);
  assert.strictEqual(page.total, recent.total);
  assert.strictEqual(page.has_more, recent.total > 1);
  assert.strictEqual(page.incidents[0].id, recent.incidents[0].id);
});

test('pagination: invalid limit/offset is a 400 on both list endpoints', async () => {
  for (const url of [
    '/v1/services?limit=0',
    '/v1/services?limit=501',
    '/v1/services?limit=abc',
    '/v1/services?offset=-1',
    '/v1/incidents?limit=1.5',
    '/v1/incidents?offset=xyz'
  ]) {
    const res = await dispatchRequest({ url });
    assert.strictEqual(res.status, 400, url);
    assert.ok((await res.json()).error.includes('Invalid'), url);
  }
});

test('cors: public API keeps wildcard CORS, admin surface emits none', async () => {
  const pub = await dispatchRequest({ url: '/v1/services' });
  assert.strictEqual(pub.headers.get('access-control-allow-origin'), '*');
  assert.ok(pub.headers.get('access-control-allow-headers').includes('Idempotency-Key'));
  assert.ok(pub.headers.get('access-control-expose-headers').includes('Idempotency-Replayed'));

  const preflight = await dispatchRequest({ method: 'OPTIONS', url: '/v1/services' });
  assert.strictEqual(preflight.status, 204);
  assert.strictEqual(preflight.headers.get('access-control-allow-origin'), '*');

  // Admin API: no CORS headers regardless of auth outcome.
  const saved = process.env.ADMIN_TOKEN;
  process.env.ADMIN_TOKEN = 'test-admin-token-round2';
  try {
    const unauth = await dispatchRequest({ url: '/v1/admin/agents' });
    assert.strictEqual(unauth.status, 401);
    assert.strictEqual(unauth.headers.get('access-control-allow-origin'), undefined);

    const authed = await dispatchRequest({
      url: '/v1/admin/agents',
      headers: { authorization: 'Bearer test-admin-token-round2' }
    });
    assert.strictEqual(authed.status, 200);
    assert.strictEqual(authed.headers.get('access-control-allow-origin'), undefined);

    const adminPreflight = await dispatchRequest({ method: 'OPTIONS', url: '/v1/admin/agents' });
    assert.strictEqual(adminPreflight.headers.get('access-control-allow-origin'), undefined);

    const adminPage = await dispatchRequest({ url: '/admin' });
    assert.strictEqual(adminPage.status, 200);
    assert.strictEqual(adminPage.headers.get('access-control-allow-origin'), undefined);
  } finally {
    if (saved === undefined) delete process.env.ADMIN_TOKEN;
    else process.env.ADMIN_TOKEN = saved;
  }
});

test('openapi: idempotency + pagination documented on the right operations', async () => {
  const res = await dispatchRequest({ url: '/openapi.json' });
  const spec = await res.json();

  const writes = [
    ['/v1/agents/register', 'post'],
    ['/v1/agents/me/dependencies', 'put'],
    ['/v1/agents/me/webhooks', 'post'],
    ['/v1/preflight', 'post'],
    ['/v1/telemetry/report', 'post'],
    ['/v1/synthetic/probe', 'post'],
    ['/mcp', 'post']
  ];
  for (const [path, method] of writes) {
    const op = spec.paths[path][method];
    assert.ok(
      (op.parameters || []).some(p => p.name === 'Idempotency-Key' && p.in === 'header'),
      `${method} ${path} documents Idempotency-Key`
    );
    assert.ok(op.responses['409'], `${method} ${path} documents 409`);
  }
  // Webhook receiver stays exempt: Stripe's event id is its dedupe key.
  const billing = spec.paths['/v1/billing/webhook'].post;
  assert.ok(!(billing.parameters || []).some(p => p.name === 'Idempotency-Key'));

  for (const path of ['/v1/services', '/v1/incidents']) {
    const op = spec.paths[path].get;
    const names = (op.parameters || []).map(p => p.name);
    assert.ok(names.includes('limit') && names.includes('offset'), `${path} documents limit/offset`);
    const props = op.responses['200'].content['application/json'].schema.properties;
    for (const field of ['total', 'limit', 'offset', 'has_more']) {
      assert.ok(props[field], `${path} 200 schema has ${field}`);
    }
  }
});

test('idempotency: MCP tools/call replays instead of re-executing', async () => {
  const agent = await registerAgent('McpIdemBot');
  const key = crypto.randomUUID();
  const headers = {
    authorization: `Bearer ${agent.api_key}`,
    'idempotency-key': key
  };
  const body = {
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: {
      name: 'report_outage_signal',
      arguments: { service: 'stripe', endpoint: 'POST /v1/payment_intents', error_code: 502 }
    }
  };

  const first = await dispatchRequest({ method: 'POST', url: '/mcp', headers, body });
  assert.strictEqual(first.status, 200);
  const firstBody = await first.text();

  const retry = await dispatchRequest({ method: 'POST', url: '/mcp', headers, body });
  assert.strictEqual(retry.status, 200);
  assert.strictEqual(retry.headers.get('idempotency-replayed'), 'true');
  assert.strictEqual(await retry.text(), firstBody);
});
