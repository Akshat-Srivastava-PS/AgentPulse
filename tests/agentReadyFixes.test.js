import test from 'node:test';
import assert from 'node:assert';
import { dispatchRequest } from './testHelper.js';

// Fixes from the 2026-12-12 agent-ready / agent-red-team skill test:
// https origin in discovery docs, operationIds + error responses,
// real robots.txt/sitemap.xml, honest 404 JSON for API misses,
// rate-limit headers on public responses, outage-signal validation.

test('agent-ready: robots.txt and sitemap.xml are real files, not SPA HTML', async () => {
  const robots = await dispatchRequest({ url: '/robots.txt' });
  assert.strictEqual(robots.status, 200);
  const robotsBody = await robots.text();
  assert.ok(robotsBody.includes('User-agent: *'));
  assert.ok(robotsBody.includes('Sitemap:'));
  assert.ok(!robotsBody.toLowerCase().includes('<!doctype'));

  const sitemap = await dispatchRequest({ url: '/sitemap.xml' });
  assert.strictEqual(sitemap.status, 200);
  const sitemapBody = await sitemap.text();
  assert.ok(sitemapBody.includes('<urlset'));
  assert.ok(!sitemapBody.toLowerCase().includes('<!doctype'));
});

test('agent-ready: unknown API/discovery paths return 404 JSON, not SPA HTML', async () => {
  for (const url of ['/v1/nope', '/.well-known/agent-card.json', '/.well-known/ard.json']) {
    const res = await dispatchRequest({ url });
    assert.strictEqual(res.status, 404, url);
    const data = await res.json();
    assert.ok(data.error.includes('Endpoint not found'), url);
  }
  // Non-API unknown paths still get the SPA shell.
  const spa = await dispatchRequest({ url: '/some-page' });
  assert.strictEqual(spa.status, 200);
  assert.ok((await spa.text()).toLowerCase().includes('<html'));
});

test('agent-ready: OpenAPI has https server URL, operationIds, error responses', async () => {
  const res = await dispatchRequest({
    url: '/openapi.json',
    headers: { host: 'agentpulse-43di.onrender.com', 'x-forwarded-proto': 'https' }
  });
  assert.strictEqual(res.status, 200);
  const spec = await res.json();
  assert.strictEqual(spec.servers[0].url, 'https://agentpulse-43di.onrender.com');
  let ops = 0;
  for (const [path, item] of Object.entries(spec.paths)) {
    for (const [method, op] of Object.entries(item)) {
      ops += 1;
      assert.ok(op.operationId, `${method} ${path} missing operationId`);
      const codes = Object.keys(op.responses || {});
      assert.ok(codes.some(c => c.startsWith('4') || c.startsWith('5')),
        `${method} ${path} declares no error response`);
    }
  }
  assert.strictEqual(ops, 20);
});

test('agent-ready: public API responses carry rate-limit headers', async () => {
  const res = await dispatchRequest({ url: '/v1/services' });
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.headers.get('x-ratelimit-limit'), '100');
  assert.ok(parseInt(res.headers.get('x-ratelimit-reset'), 10) > 0);
});

test('red-team: outage-signal validation rejects bad service/code (REST + MCP)', async () => {
  const reg = await dispatchRequest({
    method: 'POST',
    url: '/v1/agents/register',
    body: { agent_name: 'SignalValidationBot', operator_url: 'https://github.com/myorg/signal-bot' }
  });
  assert.strictEqual(reg.status, 201);
  const agent = (await reg.json()).agent;
  const auth = { Authorization: `Bearer ${agent.api_key}` };

  const badService = await dispatchRequest({
    method: 'POST', url: '/v1/telemetry/report', headers: auth,
    body: { service: 'not-a-service', endpoint: 'GET /x', error_code: 502 }
  });
  assert.strictEqual(badService.status, 400);

  const badCode = await dispatchRequest({
    method: 'POST', url: '/v1/telemetry/report', headers: auth,
    body: { service: 'github', endpoint: 'GET /x', error_code: 200 }
  });
  assert.strictEqual(badCode.status, 400);

  const mcpBad = await dispatchRequest({
    method: 'POST', url: '/mcp', headers: auth,
    body: {
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'report_outage_signal', arguments: { service: 'github', endpoint: 'GET /x', error_code: 'oops' } }
    }
  });
  const mcpData = await mcpBad.json();
  assert.strictEqual(mcpData.result.isError, true);

  // Identical MCP signal twice: second is deduped, not double-counted.
  const signal = {
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'report_outage_signal', arguments: { service: 'github', endpoint: 'GET /dedupe-check', error_code: 503 } }
  };
  const first = await dispatchRequest({ method: 'POST', url: '/mcp', headers: auth, body: signal });
  const firstData = JSON.parse((await first.json()).result.content[0].text);
  assert.strictEqual(firstData.status, 'recorded');
  const second = await dispatchRequest({ method: 'POST', url: '/mcp', headers: auth, body: signal });
  const secondData = JSON.parse((await second.json()).result.content[0].text);
  assert.strictEqual(secondData.deduped, true);
  assert.strictEqual(secondData.signal_id, firstData.signal_id);
});
