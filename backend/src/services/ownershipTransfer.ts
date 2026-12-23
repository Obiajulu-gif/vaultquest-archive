import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";

/**
 * Ownership transfer acceptance and expiry (#1236).
 *
 * A transfer is a short-lived signed grant from the current owner to a named
 * recipient. Acceptance is bound to the recipient, expires automatically, and
 * is idempotent so a retried acceptance returns the original result.
 */
export interface Transfer {
  assetId: string;
  from: string;
  to: string;
  expiresAt: number;
  nonce: string;
}

export class TransferError extends Error {
  constructor(readonly reason: "invalid" | "expired" | "unauthorized" | "cancelled") {
    super(`Transfer rejected: ${reason}`);
    this.name = "TransferError";
  }
}

export interface AcceptResult {
  assetId: string;
  newOwner: string;
  acceptedAt: number;
}

export class OwnershipTransferService {
  private readonly cancelled = new Set<string>();
  private readonly accepted = new Map<string, AcceptResult>();

  constructor(private readonly secret: string) {}

  propose(
    assetId: string,
    from: string,
    to: string,
    ttlMs: number,
    now = Date.now(),
  ): string {
    const transfer: Transfer = {
      assetId,
      from,
      to,
      expiresAt: now + ttlMs,
      nonce: randomUUID(),
    };
    const body = Buffer.from(JSON.stringify(transfer)).toString("base64url");
    return `${body}.${this.sign(body)}`;
  }

  inspect(token: string): Transfer {
    const transfer = this.decode(token);
    if (this.cancelled.has(transfer.nonce)) throw new TransferError("cancelled");
    return transfer;
  }

  accept(token: string, acceptor: string, now = Date.now()): AcceptResult {
    const transfer = this.decode(token);
    if (transfer.to !== acceptor) throw new TransferError("unauthorized");
    if (now >= transfer.expiresAt) throw new TransferError("expired");
    if (this.cancelled.has(transfer.nonce)) throw new TransferError("cancelled");

    const prior = this.accepted.get(transfer.nonce);
    if (prior) return prior;

    const result: AcceptResult = {
      assetId: transfer.assetId,
      newOwner: transfer.to,
      acceptedAt: now,
    };
    this.accepted.set(transfer.nonce, result);
    return result;
  }

  cancel(token: string): void {
    this.cancelled.add(this.decode(token).nonce);
  }

  private decode(token: string): Transfer {
    const [body, signature] = token.split(".");
    if (!body || !signature || !this.signatureMatches(body, signature)) {
      throw new TransferError("invalid");
    }
    try {
      return JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Transfer;
    } catch {
      throw new TransferError("invalid");
    }
  }

  private sign(body: string): string {
    return createHmac("sha256", this.secret).update(body).digest("base64url");
  }

  private signatureMatches(body: string, signature: string): boolean {
    const expected = Buffer.from(this.sign(body));
    const actual = Buffer.from(signature);
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  }
}
