/**
 * Provenance manifest for a batch of imported evidence (#1213).
 *
 * `verifyImportedEvidence` proves one envelope is authentic. A batch import
 * also needs to prove that nothing was added, dropped or reordered between
 * verification and storage. The manifest is a hash chain over the verified
 * envelopes: each entry commits to the previous entry's hash, and the last
 * hash is the batch root. Store or sign the root; recompute it later.
 *
 * Paths:
 *  - normal: `buildEvidenceManifest` accepts only envelopes that verify against
 *    `trustedKeyIds`, and returns a deterministic manifest.
 *  - failure: one bad envelope rejects the whole batch, naming every failure.
 *  - retry: the same batch (in the same order) always yields the same root, so
 *    re-running an import is idempotent.
 *  - authorization: an envelope from an untrusted key is rejected before it can
 *    enter a manifest.
 *
 * Edge cases and recovery:
 *  - Order is part of the chain; sort the batch before building if the source
 *    does not guarantee an order.
 *  - Duplicate evidence ids and empty batches are rejected.
 *  - A failed verification means the stored batch or its manifest changed;
 *    re-import from the source and rebuild. Nothing here mutates stored data.
 */
import crypto from "crypto";
import { canonicalJson } from "../utils/canonicalJson.js";
import { verifyImportedEvidence, type SignedEvidence } from "./evidenceVerification.js";

export const MANIFEST_VERSION = 1 as const;

export interface ManifestEntry {
  index: number;
  evidenceId: string;
  source: string;
  subject: string;
  digest: string;
  prevHash: string;
  entryHash: string;
}

export interface EvidenceManifest {
  version: typeof MANIFEST_VERSION;
  batchId: string;
  count: number;
  entries: ManifestEntry[];
  /** entryHash of the last entry; commit to this value. */
  rootHash: string;
}

export type ManifestFailure = "MALFORMED" | "CHAIN_BROKEN" | "ROOT_MISMATCH" | "EVIDENCE_MISMATCH";

export class ManifestRejectedError extends Error {
  constructor(readonly failures: Array<{ evidenceId: string; reason: string }>) {
    super(`evidence batch rejected: ${failures.map((f) => `${f.evidenceId}:${f.reason}`).join(", ")}`);
    this.name = "ManifestRejectedError";
  }
}

const sha256 = (text: string): string => crypto.createHash("sha256").update(text, "utf8").digest("hex");

export const manifestGenesis = (batchId: string): string => sha256(`vaultquest-evidence-manifest:v1:${batchId}`);

function entryHashOf(e: Omit<ManifestEntry, "entryHash">): string {
  return sha256(canonicalJson(e));
}

export function buildEvidenceManifest(
  batchId: string,
  evidence: readonly SignedEvidence[],
  trustedKeyIds: readonly string[],
): EvidenceManifest {
  if (!batchId.trim()) throw new RangeError("batchId is required");
  if (evidence.length === 0) throw new RangeError("an evidence batch must not be empty");

  const failures: Array<{ evidenceId: string; reason: string }> = [];
  const seen = new Set<string>();
  for (const item of evidence) {
    const result = verifyImportedEvidence(item, trustedKeyIds);
    if (!result.valid) failures.push({ evidenceId: String(item?.evidenceId), reason: result.reason ?? "INVALID" });
    else if (seen.has(item.evidenceId)) failures.push({ evidenceId: item.evidenceId, reason: "DUPLICATE" });
    seen.add(item.evidenceId);
  }
  if (failures.length > 0) throw new ManifestRejectedError(failures);

  let prevHash = manifestGenesis(batchId);
  const entries: ManifestEntry[] = evidence.map((item, index) => {
    const base = {
      index,
      evidenceId: item.evidenceId,
      source: item.source,
      subject: item.subject,
      digest: item.digest,
      prevHash,
    };
    const entry = { ...base, entryHash: entryHashOf(base) };
    prevHash = entry.entryHash;
    return entry;
  });
  return { version: MANIFEST_VERSION, batchId, count: entries.length, entries, rootHash: prevHash };
}

/**
 * Recomputes the chain. Pass the stored `evidence` to also check that the
 * manifest covers exactly those envelopes, in order.
 */
export function verifyEvidenceManifest(
  manifest: unknown,
  evidence?: readonly Pick<SignedEvidence, "evidenceId" | "digest">[],
): { valid: boolean; reason?: ManifestFailure; index?: number } {
  const m = manifest as Partial<EvidenceManifest> | null;
  if (
    !m ||
    typeof m !== "object" ||
    m.version !== MANIFEST_VERSION ||
    typeof m.batchId !== "string" ||
    !Array.isArray(m.entries) ||
    typeof m.rootHash !== "string"
  ) {
    return { valid: false, reason: "MALFORMED" };
  }

  let prev = manifestGenesis(m.batchId);
  for (let i = 0; i < m.entries.length; i++) {
    const { entryHash, ...base } = m.entries[i] as ManifestEntry;
    if (base.index !== i || base.prevHash !== prev || entryHashOf(base) !== entryHash) {
      return { valid: false, reason: "CHAIN_BROKEN", index: i };
    }
    prev = entryHash;
  }
  if (m.count !== m.entries.length || m.rootHash !== prev) return { valid: false, reason: "ROOT_MISMATCH" };

  if (evidence) {
    if (evidence.length !== m.entries.length) return { valid: false, reason: "EVIDENCE_MISMATCH" };
    for (let i = 0; i < evidence.length; i++) {
      const entry = m.entries[i] as ManifestEntry;
      if (entry.evidenceId !== evidence[i].evidenceId || entry.digest !== evidence[i].digest) {
        return { valid: false, reason: "EVIDENCE_MISMATCH", index: i };
      }
    }
  }
  return { valid: true };
}
