const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs/promises');
const http = require('node:http');
const { browserTransfer, resumeBrowserTransfer } = require('../src/main/browser-transfer.cjs');

test('resumes saved browser bytes with an exact range and keeps the complete file', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pine-resume-'));
  t.after(() => fs.rm(root, { force: true, recursive: true, maxRetries: 5, retryDelay: 100 }));
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(req.headers);
    res.writeHead(206, { 'Content-Range': 'bytes 4-7/8', ETag: '"fixture"', 'Content-Length': 4, 'Content-Type': 'application/zip' });
    res.end('efgh');
  });
  t.after(() => server.close());
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const rootUrl = 'http://127.0.0.1:' + server.address().port;
  const start = { url: rootUrl + '/file.zip', method: 'GET' };
  const initial = await browserTransfer(root, start);
  await initial.save({ name: 'file.zip', length: 8, eTag: '"fixture"', urlChain: [start.url] });
  await fs.writeFile(initial.partial, 'abcd');
  const restored = await browserTransfer(root, start);
  assert.deepEqual(await resumeBrowserTransfer({ directory: root, source: { config: { baseUrl: rootUrl, hosts: [] } },
    referer: rootUrl, space: 1024n, report() {} }, restored), { name: 'file.zip', bytes: 8 });
  assert.equal(requests[0].range, 'bytes=4-');
  assert.equal(requests[0]['if-range'], '"fixture"');
  assert.equal(await fs.readFile(path.join(root, 'file.zip'), 'utf8'), 'abcdefgh');
  assert.deepEqual((await browserTransfer(root, start)).completed, { name: 'file.zip', bytes: 8 });
});
