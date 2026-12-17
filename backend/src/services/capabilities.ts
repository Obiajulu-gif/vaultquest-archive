import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";

/**
 * Expiring capability grants for sensitive actions (issue #1221).
 *
 * A capability is a short-lived, HMAC-signed token bound to exactly one action
 * and one wallet. It can be granted, verified, and revoked; verification
 * checks the signature, expiry, wallet/action scope and revocation state.
 */
export interface Capability {
  action: string;
  walletAddress: string;
  scope: string;
  expiresAt: number;
  nonce: string;
}

export interface GrantOptions {
  ttlMs: number;
  scope?: string;
  now?: number;
}

export class CapabilityError extends Error {
  constructor(readonly reason: "invalid" | "expired" | "revoked" | "scope") {
    super(`Capability rejected: ${reason}`);
    this.name = "CapabilityError";
  }
}

export class CapabilityService {
  private readonly revoked = new Set<string>();

  constructor(private readonly secret: string) {}

  grant(
    action: string,
    walletAddress: string,
    options: GrantOptions,
  ): string {
    const now = options.now ?? Date.now();
    const capability: Capability = {
      action,
      walletAddress,
      scope: options.scope ?? "default",
      expiresAt: now + options.ttlMs,
      nonce: randomUUID(),
    };
    const body = Buffer.from(JSON.stringify(capability)).toString("base64url");
    return `${body}.${this.sign(body)}`;
  }

  verify(
    token: string,
    expected: { action: string; walletAddress: string },
    now = Date.now(),
  ): Capability {
    const [body, signature] = token.split(".");
    if (!body || !signature || !this.signatureMatches(body, signature)) {
      throw new CapabilityError("invalid");
    }

    let capability: Capability;
    try {
      capability = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Capability;
    } catch {
      throw new CapabilityError("invalid");
    }

    if (
      capability.action !== expected.action ||
      capability.walletAddress !== expected.walletAddress
    ) {
      throw new CapabilityError("scope");
    }
    if (now >= capability.expiresAt) {
      throw new CapabilityError("expired");
    }
    if (this.revoked.has(capability.nonce)) {
      throw new CapabilityError("revoked");
    }
    return capability;
  }

  /** Revokes a capability by nonce. Idempotent, so retries are safe. */
  revoke(nonce: string): void {
    this.revoked.add(nonce);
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
