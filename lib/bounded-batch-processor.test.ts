import test from 'node:test';
import assert from 'node:assert/strict';
import { processBoundedBatches } from './bounded-batch-processor.ts';

test('#1261: bounded batch processing covers normal, failure, retry, and authorization paths', async () => {
  const items = Array.from({ length: 10 }, (_, i) => i);
  const authorized = new Set(['batch-runner']);

  // Authorization path
  const unauth = await processBoundedBatches(items, {
    actor: 'rogue',
    authorizedActors: authorized,
    batchSize: 3,
    maxConcurrency: 2,
    maxRetries: 1,
    processItem: async () => {},
  });
  assert.equal(unauth.status, 'unauthorized');

  // Normal + retry path
  let transientFailures = 0;
  const seen: number[] = [];
  const okRes = await processBoundedBatches(items, {
    actor: 'batch-runner',
    authorizedActors: authorized,
    batchSize: 4,
    maxConcurrency: 2,
    maxRetries: 2,
    isRetryableError: (e) => e instanceof Error && e.message === 'TRANSIENT',
    processItem: async (item) => {
      if (item === 5 && transientFailures === 0) {
        transientFailures++;
        throw new Error('TRANSIENT');
      }
      seen.push(item);
    },
  });
  assert.equal(okRes.status, 'completed');
  assert.equal(okRes.processedCount, 10);
  assert.equal(okRes.lastCommittedIndex, 9);
  assert.equal(okRes.retriesUsed, 1);
  assert.equal(seen.length, 10);

  // Failure + checkpointed recovery path
  const failRes = await processBoundedBatches(items, {
    actor: 'batch-runner',
    authorizedActors: authorized,
    batchSize: 4,
    maxConcurrency: 1,
    maxRetries: 0,
    processItem: async (item) => {
      if (item === 6) throw new Error('PERMANENT');
    },
  });
  assert.equal(failRes.status, 'failed');
  assert.equal(failRes.lastCommittedIndex, 3); // First batch [0..3] committed
});
