const assert = require('node:assert');
const { loadRemoteTemplate } = require('../lib/promptEngine');

const MAX_BYTES = 1024 * 1024;
const URL_UNDER_TEST = 'https://example.test/start.json';
const template = { title: 'Remote', steps: [{ id: 'first', prompt: 'test prompt' }] };
const templateJson = JSON.stringify(template);

const redirectTo = (location, status = 302) => new Response(null, { status, headers: { location } });

/** Runs a load against stubbed routes and records requested URLs and logged errors. */
async function load(url, routes) {
  const requested = [];
  const errors = [];
  const originalError = console.error;
  console.error = (message) => errors.push(message);
  try {
    const result = await loadRemoteTemplate(url, {
      fetchImpl: async (target, init) => {
        assert.strictEqual(init.redirect, 'manual', 'Redirects must be validated before they are followed');
        requested.push(target);
        return routes[target]();
      }
    });
    return { result, requested, errors: errors.join('\n') };
  } finally {
    console.error = originalError;
  }
}

/** Streams chunks on demand so a test can tell how much of the body was read. */
function streamedResponse(chunkCount, chunkBytes) {
  const stats = { pulled: 0, cancelled: false };
  const body = new ReadableStream({
    pull(controller) {
      if (stats.pulled === chunkCount) {
        controller.close();
        return;
      }
      stats.pulled++;
      controller.enqueue(new Uint8Array(chunkBytes).fill(0x20));
    },
    cancel() {
      stats.cancelled = true;
    }
  });
  return { response: new Response(body), stats };
}

async function testHttpsRequired() {
  for (const url of ['http://example.test/a.json', 'HTTP://127.0.0.1/a.json', 'ftp://example.test/a.json']) {
    const { result, requested, errors } = await load(url, {});
    assert.strictEqual(result, null, `${url} must be rejected`);
    assert.deepStrictEqual(requested, [], `${url} must be rejected before any request`);
    assert.match(errors, /must use an https:\/\/ URL/);
  }
  assert.strictEqual((await load('not a url', {})).result, null, 'A malformed URL must fail cleanly');
}

async function testRedirects() {
  for (const status of [301, 302, 303, 307, 308]) {
    const { result } = await load(URL_UNDER_TEST, {
      [URL_UNDER_TEST]: () => redirectTo('/next.json', status),
      'https://example.test/next.json': () => redirectTo('https://cdn.example.test/final.json', status),
      'https://cdn.example.test/final.json': () => new Response(templateJson)
    });
    assert.strictEqual(result.title, 'Remote', `HTTPS ${status} redirects must be followed`);
    assert.strictEqual(result.id, 'start', 'The id must still come from the requested URL');
  }

  // The insecure hop would lead back to HTTPS, so checking only the final URL would miss it.
  const insecure = await load(URL_UNDER_TEST, {
    [URL_UNDER_TEST]: () => redirectTo('http://example.test/hop.json'),
    'http://example.test/hop.json': () => redirectTo('https://example.test/final.json'),
    'https://example.test/final.json': () => new Response(templateJson)
  });
  assert.strictEqual(insecure.result, null, 'A redirect to HTTP must be rejected');
  assert.deepStrictEqual(insecure.requested, [URL_UNDER_TEST], 'The HTTP hop must never be requested');
  assert.match(insecure.errors, /redirected to a non-HTTPS URL/);

  const loop = await load(URL_UNDER_TEST, { [URL_UNDER_TEST]: () => redirectTo(URL_UNDER_TEST) });
  assert.strictEqual(loop.result, null, 'A redirect loop must terminate');
  assert.match(loop.errors, /redirected too many times/);
}

async function testSizeLimit() {
  const declared = streamedResponse(1, 10);
  declared.response.headers.set('content-length', String(MAX_BYTES + 1));
  const early = await load(URL_UNDER_TEST, { [URL_UNDER_TEST]: () => declared.response });
  assert.strictEqual(early.result, null, 'An oversized Content-Length must be rejected');
  assert.match(early.errors, /exceeds the 1 MB size limit/);

  for (const contentLength of [null, '10']) {
    const { response, stats } = streamedResponse(64, MAX_BYTES / 4);
    if (contentLength) response.headers.set('content-length', contentLength);
    const streamed = await load(URL_UNDER_TEST, { [URL_UNDER_TEST]: () => response });
    assert.strictEqual(streamed.result, null, 'An oversized body must be rejected');
    assert.match(streamed.errors, /exceeds the 1 MB size limit/);
    assert(stats.pulled < 10, `Reading must stop near the limit, pulled ${stats.pulled} of 64 chunks`);
    assert.strictEqual(stats.cancelled, true, 'The rest of the body must be cancelled');
  }

  // Multi-byte padding proves the limit counts bytes rather than characters.
  const multiByte = JSON.stringify({ ...template, description: '\u00e9'.repeat(MAX_BYTES / 2) });
  assert(multiByte.length < MAX_BYTES);
  const bytes = await load(URL_UNDER_TEST, { [URL_UNDER_TEST]: () => new Response(multiByte) });
  assert.strictEqual(bytes.result, null, 'The limit must be measured in bytes');

  const atLimit = templateJson.padEnd(MAX_BYTES, ' ');
  const accepted = await load(URL_UNDER_TEST, { [URL_UNDER_TEST]: () => new Response(atLimit) });
  assert.strictEqual(accepted.result.title, 'Remote', 'A body exactly at the limit must load');
  const rejected = await load(URL_UNDER_TEST, { [URL_UNDER_TEST]: () => new Response(`${atLimit} `) });
  assert.strictEqual(rejected.result, null, 'A body one byte over the limit must be rejected');
}

(async () => {
  await testHttpsRequired();
  await testRedirects();
  await testSizeLimit();
  console.log('Remote template security tests passed.');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
