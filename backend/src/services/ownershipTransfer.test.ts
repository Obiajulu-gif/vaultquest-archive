import { describe, expect, it } from "vitest";
import { OwnershipTransferService, TransferError } from "./ownershipTransfer.js";

const NOW = Date.UTC(2026, 11, 17, 12, 0, 0);

describe("OwnershipTransferService", () => {
  const service = new OwnershipTransferService("secret");
  const propose = () => service.propose("vault-1", "OWNER", "BUYER", 60_000, NOW);

  it("accepts a valid transfer for the named recipient", () => {
    const result = service.accept(propose(), "BUYER", NOW + 1_000);
    expect(result).toEqual({
      assetId: "vault-1",
      newOwner: "BUYER",
      acceptedAt: NOW + 1_000,
    });
  });

  it("is idempotent when acceptance is retried", () => {
    const token = propose();
    const first = service.accept(token, "BUYER", NOW + 1_000);
    expect(service.accept(token, "BUYER", NOW + 2_000)).toEqual(first);
  });

  it("rejects tampered and expired transfers", () => {
    const token = propose();
    expect(() => service.accept(`${token}x`, "BUYER", NOW)).toThrow(TransferError);
    expect(() => service.accept(token, "BUYER", NOW + 60_000)).toThrow("expired");
  });

  it("rejects a different acceptor", () => {
    expect(() => service.accept(propose(), "STRANGER", NOW)).toThrow("unauthorized");
  });

  it("cancels a pending transfer", () => {
    const token = propose();
    service.cancel(token);
    expect(() => service.accept(token, "BUYER", NOW)).toThrow("cancelled");
  });
});
