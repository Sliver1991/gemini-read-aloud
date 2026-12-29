import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getPacificDateKey,
  createEmptyQuotaState,
  selectCandidateTiers,
  recordRequestSuccess,
  recordTierExhausted,
  classifyApiError,
  estimatePaidCostUsd,
  shouldPrefetchNextBatch,
} from '../src/shared/quota-manager.js';

test('getPacificDateKey flips at midnight Pacific Time', () => {
  // 2026-12-29T07:59:00Z is 2026-12-28 23:59 PST
  assert.equal(getPacificDateKey(new Date('2026-12-29T07:59:00Z')), '2026-12-28');
  // 2026-12-29T08:01:00Z is 2026-12-29 00:01 PST
  assert.equal(getPacificDateKey(new Date('2026-12-29T08:01:00Z')), '2026-12-29');
});

test('selectCandidateTiers follows free-lite -> free-flash -> paid-lite cascade', () => {
  const now = new Date('2026-12-29T12:00:00Z');
  const settings = {
    freeApiKey: 'FREE_KEY',
    paidApiKey: 'PAID_KEY',
    allowPaidFallback: true,
  };
  let quota = createEmptyQuotaState(now);

  assert.deepEqual(
    selectCandidateTiers(settings, quota, now).map((t) => t.id),
    ['free-lite', 'free-flash', 'paid-lite']
  );

  // Exhaust free-lite
  quota = recordTierExhausted(quota, 'free-lite', now);
  assert.deepEqual(
    selectCandidateTiers(settings, quota, now).map((t) => t.id),
    ['free-flash', 'paid-lite']
  );

  // Exhaust free-flash
  quota = recordTierExhausted(quota, 'free-flash', now);
  assert.deepEqual(
    selectCandidateTiers(settings, quota, now).map((t) => t.id),
    ['paid-lite']
  );

  // Disabled paid fallback blocks paid tier
  assert.deepEqual(
    selectCandidateTiers({ ...settings, allowPaidFallback: false }, quota, now),
    []
  );

  // Next PT day resets counters automatically
  const nextDay = new Date('2026-12-30T12:00:00Z');
  assert.deepEqual(
    selectCandidateTiers(settings, quota, nextDay).map((t) => t.id),
    ['free-lite', 'free-flash', 'paid-lite']
  );
});

test('classifyApiError distinguishes RPM, RPD, and auth failures', () => {
  const rpd = classifyApiError(429, {
    error: {
      message: 'Quota exceeded for metric: generate_content_free_tier_requests, limit: 10, PerDay',
    },
  });
  assert.equal(rpd.kind, 'rpd_exhausted');

  const rpm = classifyApiError(429, {
    error: {
      message: 'Rate limit exceeded PerMinute',
      details: [{ retryDelay: '12s' }],
    },
  });
  assert.equal(rpm.kind, 'rpm_limited');
  assert.equal(rpm.retryAfterMs, 12000);

  const auth = classifyApiError(400, {
    error: { message: 'API key not valid. Please pass a valid API key.' },
  });
  assert.equal(auth.kind, 'auth_error');
});

test('estimatePaidCostUsd applies 2026 vs 2027 rates', () => {
  // 480s audio = 12,000 audio tokens; 6,400 chars = 1,600 input tokens
  const cost2026 = estimatePaidCostUsd(480, 6400, new Date('2026-12-29T12:00:00Z'));
  const cost2027 = estimatePaidCostUsd(480, 6400, new Date('2027-01-02T12:00:00Z'));
  assert.ok(Math.abs(cost2026 - 0.0728) < 0.001, `cost2026=${cost2026}`);
  assert.ok(Math.abs(cost2027 - 0.1456) < 0.001, `cost2027=${cost2027}`);

  const now = new Date('2026-12-29T12:00:00Z');
  let q = createEmptyQuotaState(now);
  q = recordRequestSuccess(q, 'paid-lite', 480, 6400, now);
  assert.equal(q.tiers['paid-lite'].count, 1);
  assert.ok(Math.abs(q.tiers['paid-lite'].estimatedCostUsd - cost2026) < 0.0001);
});

test('shouldPrefetchNextBatch respects free-only guard at 80%', () => {
  const now = new Date('2026-12-29T12:00:00Z');
  const settings = { freeApiKey: 'F', paidApiKey: 'P', allowPaidFallback: true };
  let q = createEmptyQuotaState(now);

  assert.equal(shouldPrefetchNextBatch('free-only', 0.5, settings, q, now), false);
  assert.equal(shouldPrefetchNextBatch('free-only', 0.85, settings, q, now), true);

  q = recordTierExhausted(q, 'free-lite', now);
  q = recordTierExhausted(q, 'free-flash', now);
  assert.equal(shouldPrefetchNextBatch('free-only', 0.9, settings, q, now), false);
  assert.equal(shouldPrefetchNextBatch('always', 0.9, settings, q, now), true);
  assert.equal(shouldPrefetchNextBatch('off', 0.9, settings, q, now), false);
});
