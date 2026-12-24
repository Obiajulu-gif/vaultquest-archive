import { describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { issueEvidence, type EvidenceIssuer } from "../src/services/evidenceVerification.js";
import {
  ManifestRejectedError,
  buildEvidenceManifest,
  verifyEvidenceManifest,
} from "../src/services/evidenceManifest.js";

// #1213 - cryptographic provenance for imported evidence batches.

const kp = Keypair.random();
const issuer: EvidenceIssuer = { keyId: kp.publicKey(), sign: (m) => kp.sign(m).toString("base64") };
const trusted = [kp.publicKey()];

function batch(n: number) {
  return Array.from({ length: n }, (_, i) =>
    issueEvidence({
      source: "oracle:acme",
      subject: `pool-${i}`,
      payload: { i },
      issuer,
      issuedAt: "2026-01-01T00:00:00.000Z",
    }),
  );
}

describe("evidence manifest (#1213)", () => {
  it("normal: builds a chain whose root verifies", () => {
    const evidence = batch(3);
    const manifest = buildEvidenceManifest("b-1", evidence, trusted);
    expect(manifest.count).toBe(3);
    expect(manifest.entries[1].prevHash).toBe(manifest.entries[0].entryHash);
    expect(manifest.rootHash).toBe(manifest.entries[2].entryHash);
    expect(verifyEvidenceManifest(manifest, evidence)).toEqual({ valid: true });
  });

  it("retry: the same batch yields the same root", () => {
    const evidence = batch(4);
    expect(buildEvidenceManifest("b-1", evidence, trusted).rootHash).toBe(
      buildEvidenceManifest("b-1", evidence, trusted).rootHash,
    );
    expect(buildEvidenceManifest("b-2", evidence, trusted).rootHash).not.toBe(
      buildEvidenceManifest("b-1", evidence, trusted).rootHash,
    );
  });

  it("failure: an edited entry breaks the chain at its index", () => {
    const manifest = buildEvidenceManifest("b-1", batch(3), trusted);
    const tampered = structuredClone(manifest);
    tampered.entries[1].digest = "0".repeat(64);
    expect(verifyEvidenceManifest(tampered)).toEqual({ valid: false, reason: "CHAIN_BROKEN", index: 1 });
  });

  it("failure: dropping or reordering stored evidence is detected", () => {
    const evidence = batch(3);
    const manifest = buildEvidenceManifest("b-1", evidence, trusted);
    expect(verifyEvidenceManifest(manifest, evidence.slice(0, 2)).reason).toBe("EVIDENCE_MISMATCH");
    expect(verifyEvidenceManifest(manifest, [evidence[1], evidence[0], evidence[2]]).reason).toBe("EVIDENCE_MISMATCH");
  });

  it("failure: a truncated manifest no longer matches its root", () => {
    const manifest = buildEvidenceManifest("b-1", batch(3), trusted);
    const cut = { ...structuredClone(manifest), entries: manifest.entries.slice(0, 2), count: 2 };
    expect(verifyEvidenceManifest(cut).reason).toBe("ROOT_MISMATCH");
  });

  it("authorization: evidence from an untrusted key rejects the whole batch", () => {
    const evidence = batch(2);
    const stranger = Keypair.random().publicKey();
    expect(() => buildEvidenceManifest("b-1", evidence, [stranger])).toThrow(ManifestRejectedError);
  });

  it("rejects empty batches and duplicate evidence ids", () => {
    expect(() => buildEvidenceManifest("b-1", [], trusted)).toThrow(RangeError);
    const [one] = batch(1);
    expect(() => buildEvidenceManifest("b-1", [one, one], trusted)).toThrow(ManifestRejectedError);
  });

  it("malformed manifests fail closed", () => {
    expect(verifyEvidenceManifest(null)).toEqual({ valid: false, reason: "MALFORMED" });
    expect(verifyEvidenceManifest({ version: 2 })).toEqual({ valid: false, reason: "MALFORMED" });
  });
});
