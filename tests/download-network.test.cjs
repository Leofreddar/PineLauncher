const test = require('node:test');
const assert = require('node:assert/strict');
const { DownloadNetwork, proxyEndpoints } = require('../src/main/download-network.cjs');

const routes = ['http://proxy-one.test:8080', 'https://proxy-two.test:8443'];
const disconnect = () => Object.assign(new Error('unreachable'), { cause: { code: 'ENETUNREACH' } });

test('download requests fall back in order after connection failures', async () => {
  const attempts = [];
  const network = new DownloadNetwork(() => routes, async (_target, options) => {
    attempts.push(options.dispatcher);
    if (attempts.length === 1) throw disconnect();
    if (attempts.length === 2) throw Object.assign(new TypeError('fetch failed'), { cause: new DOMException('Request was cancelled.') });
    return new Response('archive');
  });
  assert.equal(await (await network.fetch('https://files.example.org/archive.zip')).text(), 'archive');
  assert.equal(attempts.length, 3);
  assert.equal(attempts[0], undefined);
  assert.ok(attempts[1] && attempts[2] && attempts[1] !== attempts[2]);
});

test('proxies do not retry access restrictions, invalid certificates, local requests or POSTs', async () => {
  for (const [url, options, outcome] of [
    ['https://files.example.org/archive.zip', {}, new Response(null, { status: 403 })],
    ['https://files.example.org/archive.zip', {}, Object.assign(new Error('certificate'), { cause: { code: 'CERT_HAS_EXPIRED' } })],
    ['http://127.0.0.1:8000/archive.zip', {}, disconnect()],
    ['https://files.example.org/archive.zip', { method: 'POST' }, disconnect()]
  ]) {
    let attempts = 0;
    const network = new DownloadNetwork(() => routes, async () => {
      attempts++;
      if (outcome instanceof Error) throw outcome;
      return outcome;
    });
    if (outcome instanceof Error) await assert.rejects(network.fetch(url, options), outcome);
    else assert.equal((await network.fetch(url, options)).status, 403);
    assert.equal(attempts, 1);
  }
  assert.deepEqual(proxyEndpoints(routes.join('\n'), true), routes);
  assert.throws(() => proxyEndpoints('https://user:password@proxy.example.org', true), /proxy addresses/);
});
