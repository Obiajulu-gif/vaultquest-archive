import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import {
  signImportedRecord,
  verifyImportedRecordProvenance,
  type ProvenanceMetadata,
} from './signed-provenance-import.ts';

test('#1260: signed provenance checks cover normal, failure, retry, and authorization paths', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const registry = new Map([
    ['ed25519-key-1', { publicKey, allowedActors: new Set(['importer-svc']) }],
  ]);

  const provenance: ProvenanceMetadata = {
    importBatchId: 'batch-100',
    sourceSystem: 'stellar-horizon',
    actor: 'importer-svc',
    transformVersion: '1.0.0',
    importedAt: '2026-12-22T12:00:00Z',
    keyId: 'ed25519-key-1',
  };

  const signed = signImportedRecord('rec-1', { amount: 50, asset: 'USDC' }, provenance, privateKey);

  // Normal path
  assert.equal(verifyImportedRecordProvenance(signed, registry).status, 'verified');

  // Failure path: tampered payload
  const tampered = { ...signed, payload: { amount: 5000, asset: 'USDC' } };
  assert.equal(verifyImportedRecordProvenance(tampered, registry).status, 'payload_hash_mismatch');

  // Authorization path: unauthorized actor
  const unauth = signImportedRecord(
    'rec-2',
    { amount: 50 },
    { ...provenance, actor: 'rogue-actor' },
    privateKey
  );
  assert.equal(verifyImportedRecordProvenance(unauth, registry).status, 'unauthorized_actor');

  // Retry path: transient key lookup failure
  const retryRes = verifyImportedRecordProvenance(signed, registry, {
    simulateKeyLookupTransientError: true,
  });
  assert.equal(retryRes.status, 'transient_key_lookup_error');
  assert.equal(retryRes.retryable, true);
});
