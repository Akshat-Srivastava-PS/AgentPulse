import test from 'node:test';
import assert from 'node:assert';
import { dispatchRequest } from './testHelper.js';
import { saveSpecSnapshot } from '../src/db/index.js';
import {
  processFetchedSpec,
  pollAllSpecDiffs,
  hashSpecText,
  DEFAULT_SPEC_DIFF_INTERVAL_MS,
  DEFAULT_SPEC_DIFF_STAGGER_MS
} from '../src/workers/specDiff.js';
import { STATUSPAGE_REGISTRY } from '../src/workers/statuspage.js';

// Stability fixes (Dec 16, 2026 flapping): lightweight /healthz,
// hash-before-parse spec-diff with stagger + 6h default cadence, and the
// Stripe Statuspage feed pointing at the host that actually serves it.

test('113. Healthz: GET /healthz returns 200 {status:"ok"} without auth', async () => {
  const res = await dispatchRequest({ url: '/healthz' });
  assert.strictEqual(res.status, 200);
  assert.deepStrictEqual(await res.json(), { status: 'ok' });
  assert.strictEqual(res.headers.get('cache-control'), 'no-store');
});

test('114. Healthz: HEAD /healthz returns 200 with no body', async () => {
  const res = await dispatchRequest({ method: 'HEAD', url: '/healthz' });
  assert.strictEqual(res.status, 200);
  assert.strictEqual(await res.text(), '');
});

test('115. Statuspage registry: Stripe polls the stripestatus.com feed', () => {
  // status.stripe.com/api/v2/summary.json is a 404 HTML page; the
  // Statuspage-shaped summary is served from www.stripestatus.com.
  assert.strictEqual(STATUSPAGE_REGISTRY.stripe, 'https://www.stripestatus.com');
});

test('116. SpecDiff: unchanged spec is skipped by hash before any JSON.parse', () => {
  // Store a snapshot whose hash matches deliberately invalid JSON. If
  // processFetchedSpec parsed before hash-checking, this would come back
  // as invalid_json; hash-first means it is a clean "unchanged" skip.
  const specUrl = 'https://specs.example.test/hash-skip.json';
  const rawText = 'this is not json at all {{{';
  saveSpecSnapshot({
    service_slug: 'cohere',
    spec_url: specUrl,
    spec_hash: hashSpecText(rawText),
    spec_json: rawText
  });

  const result = processFetchedSpec('cohere', specUrl, rawText);
  assert.strictEqual(result.changed, false);
  assert.strictEqual(result.error, undefined);
  assert.strictEqual(result.inserted, 0);
});

test('117. SpecDiff: changed spec still diffs and records breaking changes', () => {
  const specUrl = 'https://specs.example.test/hash-change.json';
  const baseSpec = {
    info: { version: '1.0.0' },
    paths: {
      '/v1/things': {
        get: {
          responses: {
            '200': {
              content: {
                'application/json': {
                  schema: { type: 'object', properties: { id: { type: 'string' } } }
                }
              }
            }
          }
        }
      }
    }
  };
  const changedSpec = JSON.parse(JSON.stringify(baseSpec));
  delete changedSpec.paths['/v1/things'];

  const baseline = processFetchedSpec('cohere', specUrl, JSON.stringify(baseSpec));
  assert.strictEqual(baseline.baseline, true);

  const again = processFetchedSpec('cohere', specUrl, JSON.stringify(baseSpec));
  assert.strictEqual(again.changed, false);

  const result = processFetchedSpec('cohere', specUrl, JSON.stringify(changedSpec));
  assert.strictEqual(result.changed, true);
  assert.ok(result.inserted >= 1, 'removed path must still be recorded');
});

test('118. SpecDiff: oversized spec is skipped by the size cap', () => {
  const prev = process.env.SPEC_MAX_BYTES;
  process.env.SPEC_MAX_BYTES = '64';
  try {
    const result = processFetchedSpec(
      'cohere',
      'https://specs.example.test/too-big.json',
      JSON.stringify({ info: { version: '1' }, paths: {}, padding: 'x'.repeat(256) })
    );
    assert.strictEqual(result.error, 'spec_too_large');
    assert.strictEqual(result.changed, false);
  } finally {
    if (prev === undefined) delete process.env.SPEC_MAX_BYTES;
    else process.env.SPEC_MAX_BYTES = prev;
  }
});

test('119. SpecDiff: poll cycle staggers between specs; defaults are 6h / 2s', async () => {
  assert.strictEqual(DEFAULT_SPEC_DIFF_INTERVAL_MS, 6 * 60 * 60 * 1000);
  assert.strictEqual(DEFAULT_SPEC_DIFF_STAGGER_MS, 2000);

  const prevSources = process.env.SPEC_SOURCES_JSON;
  process.env.SPEC_SOURCES_JSON = JSON.stringify({
    cohere: 'https://specs.example.test/a.json',
    openai: 'https://specs.example.test/b.json',
    github: 'https://specs.example.test/c.json'
  });
  try {
    const sleeps = [];
    const fetchImpl = async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ info: { version: '1' }, paths: {} })
    });
    const results = await pollAllSpecDiffs(fetchImpl, {
      staggerMs: 1234,
      sleepImpl: async (ms) => { sleeps.push(ms); }
    });
    assert.strictEqual(results.length, 3);
    // One pause before each spec after the first — never back-to-back.
    assert.deepStrictEqual(sleeps, [1234, 1234]);
  } finally {
    if (prevSources === undefined) delete process.env.SPEC_SOURCES_JSON;
    else process.env.SPEC_SOURCES_JSON = prevSources;
  }
});
