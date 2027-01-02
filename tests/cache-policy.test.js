import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SETTINGS, resolveCachePolicy } from '../src/shared/constants.js';

test('resolveCachePolicy returns safe defaults (150 MB, TTL off, 168h)', () => {
  const p = resolveCachePolicy({});
  assert.equal(p.maxMb, 150);
  assert.equal(p.maxBytes, 150 * 1024 * 1024);
  assert.equal(p.ttlEnabled, false);
  assert.equal(p.ttlHours, 168);
  assert.equal(p.ttlMs, null);

  assert.equal(DEFAULT_SETTINGS.cacheMaxMb, 150);
  assert.equal(DEFAULT_SETTINGS.cacheTtlEnabled, false);
  assert.equal(DEFAULT_SETTINGS.cacheTtlHours, 168);
});

test('resolveCachePolicy clamps bounds and calculates ttlMs when enabled', () => {
  const low = resolveCachePolicy({ cacheMaxMb: 2, cacheTtlEnabled: true, cacheTtlHours: 0 });
  assert.equal(low.maxMb, 10);
  assert.equal(low.maxBytes, 10 * 1024 * 1024);
  assert.equal(low.ttlEnabled, true);
  assert.equal(low.ttlHours, 1);
  assert.equal(low.ttlMs, 3600 * 1000);

  const high = resolveCachePolicy({ cacheMaxMb: 99999, cacheTtlEnabled: true, cacheTtlHours: 50000 });
  assert.equal(high.maxMb, 4096);
  assert.equal(high.ttlHours, 8760);
  assert.equal(high.ttlMs, 8760 * 3600 * 1000);

  const invalid = resolveCachePolicy({ cacheMaxMb: 'abc', cacheTtlEnabled: false, cacheTtlHours: NaN });
  assert.equal(invalid.maxMb, 150);
  assert.equal(invalid.ttlHours, 168);
  assert.equal(invalid.ttlMs, null);
});
