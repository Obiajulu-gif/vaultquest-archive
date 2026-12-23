import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildAttackFixtures,
  verifyEnvelope,
  type VerificationContext,
} from './malformed-replay-fixtures.ts';

function createContext(nowMs: number): VerificationContext {
  return {
    nowMs,
    maxSkewMs: 5 * 60 * 1000,
    maxPayloadBytes: 4096,
    authorizedKeys: new Map([
      [
        'key-1',
        {
          secret: 'super-secret-key',
          account: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
        },
      ],
    ]),
    accountSequences: new Map(),
    seenNonces: new Set(),
    maxSeenNonces: 100,
  };
}

test('#1057: malformed payload and replay attack fixtures cover normal, failure, replay, and auth paths', () => {
  const nowMs = 1_700_000_000_000;
  const ctx = createContext(nowMs);
  const fixtures = buildAttackFixtures(nowMs, 'super-secret-key');

  for (const fixture of fixtures) {
    const outcome = verifyEnvelope(fixture.payload, ctx);
    assert.equal(
      outcome.status,
      fixture.expectedStatus,
      `Fixture ${fixture.name} expected ${fixture.expectedStatus}, got ${outcome.status} (${outcome.reason})`
    );
  }
});
