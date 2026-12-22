import test from 'node:test';
import assert from 'node:assert/strict';
import {
  detectDuplicates,
  ReversibleMergeReviewStore,
  type ArchiveRecord,
} from './duplicate-merge-review.ts';

test('#1267: duplicate detection and reversible merge review cover normal, failure, retry, and auth paths', () => {
  const initial: ArchiveRecord[] = [
    { id: 'r1', dedupKey: 'tx:abc', data: { amount: 10 }, status: 'active' },
    { id: 'r2', dedupKey: 'tx:abc', data: { amount: 10 }, status: 'active' },
    { id: 'r3', dedupKey: 'tx:def', data: { amount: 20 }, status: 'active' },
  ];

  const groups = detectDuplicates(initial);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].recordIds, ['r1', 'r2']);

  const store = new ReversibleMergeReviewStore(initial);
  const reviewers = new Set(['alice-reviewer']);
  store.proposeMerge('prop-1', 'r1', ['r2'], 'system');

  // Authorization failure
  assert.equal(store.approveAndApplyMerge('prop-1', 'bob', reviewers).status, 'unauthorized');

  // Normal apply
  assert.equal(store.approveAndApplyMerge('prop-1', 'alice-reviewer', reviewers).status, 'applied');
  assert.equal(store.getRecord('r2')?.status, 'merged');
  assert.equal(store.getRecord('r2')?.mergedInto, 'r1');

  // Idempotent retry
  assert.equal(store.approveAndApplyMerge('prop-1', 'alice-reviewer', reviewers).status, 'already_applied');

  // Reversible rollback
  assert.equal(store.rollbackMerge('prop-1', 'alice-reviewer', reviewers).status, 'rolled_back');
  assert.equal(store.getRecord('r2')?.status, 'active');
  assert.equal(store.getRecord('r2')?.mergedInto, undefined);
});
