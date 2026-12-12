const test = require('node:test');
const assert = require('node:assert/strict');
const { DownloadEstimate } = require('../src/main/download-estimate.cjs');

test('download ETA warms up, smooths a burst, and expires after a stall', () => {
  const estimate = new DownloadEstimate();
  const update = (bytes, at) => estimate.update(bytes, 20000, at, at);
  assert.deepEqual(update(0, 0), {});
  assert.deepEqual(update(1000, 1000), {});
  assert.deepEqual(update(2000, 2000), {});
  assert.deepEqual(update(3000, 3000), { rate: 1000, eta: 17, validUntil: 11000 });
  const burst = update(7000, 4000);
  assert.ok(burst.rate > 1000 && burst.rate < 1500);
  assert.ok(burst.eta >= 9 && burst.eta <= 13);
  assert.equal(update(7000, 8500).validUntil, 12000);
  assert.deepEqual(update(7000, 12000), {});
});

test('download ETA is withheld after pause or a restart and handles an unknown size', () => {
  const estimate = new DownloadEstimate();
  estimate.update(4000, 9000, 0, 0);
  assert.equal(estimate.update(7000, 9000, 3000, 3000).eta, 2);
  estimate.reset();
  assert.deepEqual(estimate.update(7000, 9000, 9000, 9000), {});
  assert.equal(estimate.update(8500, null, 12000, 12000).eta, null);
  assert.deepEqual(estimate.update(100, 9000, 13000, 13000), {});
});
