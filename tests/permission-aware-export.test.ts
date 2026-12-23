/**
 * Tests for permission-aware export with field redaction (#1055).
 *
 * Coverage:
 *   • Normal happy paths for every role tier
 *   • Authorization failures (guest, anonymous, missing actor)
 *   • Field redaction logic (pii, financial, secret, public, nested, circular)
 *   • Retry semantics (retryable sink errors up to maxRetries)
 *   • Non-retryable sink errors → immediate rollback
 *   • Post-redaction leak detection (Stellar seed, SSN, Bearer token)
 *   • Edge cases: empty records, no sink, scopeOverride, deeply nested payloads
 */

import { describe, it, expect, vi } from "vitest";
import {
  classifyField,
  resolveActorScopes,
  authorizeExportActor,
  redactValue,
  redactRecords,
  verifyNoExportLeaks,
  executePermissionAwareExport,
  REDACTED_SENTINEL,
  PermissionExportAuthorizationError,
  PermissionExportLeakDetectedError,
  PermissionExportValidationError,
  type ExportActor,
} from "../lib/permission-aware-export";

// ─── Sample data ─────────────────────────────────────────────────────────────

const SAMPLE_RECORD = {
  id: "round-001",
  vaultName: "XLM Drip Vault",
  participants: 172,
  totalDeposits: 410000,
  prizePayout: 250,
  walletAddress: "GBBD3A7FQ6HZN2XR5DBLD3YIYS3L2ORWVUYVY4QBEAC3IKWMUOCFLA5",
  email: "user@example.com",
  ssn: "123-45-6789",
  privateKey: "SCZANGBA5YKPZAO4UJFZK6BNSMLFLYQEQFPEETRWCB5DFWZ6GRFBIMSE",
  adminCorrelationId: "corr-xyz",
};

const adminActor: ExportActor = { id: "admin-001", role: "admin" };
const auditActor: ExportActor = { id: "auditor-001", role: "auditor" };
const operatorActor: ExportActor = { id: "op-001", role: "operator" };
const userActor: ExportActor = { id: "user-001", role: "user" };
const guestActor: ExportActor = { id: "guest-001", role: "guest" };
const anonActor: ExportActor = { id: "", role: "anonymous" };

// ─── classifyField ───────────────────────────────────────────────────────────

describe("classifyField", () => {
  it("classifies secret-keyed fields correctly", () => {
    expect(classifyField("privateKey")).toBe("secret");
    expect(classifyField("wallet_seed")).toBe("secret");
    expect(classifyField("password")).toBe("secret");
    expect(classifyField("api_key")).toBe("secret");
    expect(classifyField("auth_token")).toBe("secret");
  });

  it("classifies PII fields correctly", () => {
    expect(classifyField("email")).toBe("pii");
    expect(classifyField("ssn")).toBe("pii");
    expect(classifyField("walletAddress")).toBe("pii");
    expect(classifyField("phone")).toBe("pii");
    expect(classifyField("date_of_birth")).toBe("pii");
    expect(classifyField("ip_address")).toBe("pii");
  });

  it("classifies financial fields correctly", () => {
    expect(classifyField("amount")).toBe("financial");
    expect(classifyField("balance")).toBe("financial");
    expect(classifyField("totalDeposits")).toBe("financial");
    expect(classifyField("prizePayout")).toBe("financial");
    expect(classifyField("yieldGenerated")).toBe("financial");
  });

  it("classifies admin fields correctly", () => {
    expect(classifyField("adminCorrelationId")).toBe("admin");
    expect(classifyField("auditReceiptId")).toBe("admin");
    expect(classifyField("internal_ref")).toBe("admin");
  });

  it("classifies unmatched fields as public", () => {
    expect(classifyField("id")).toBe("public");
    expect(classifyField("vaultName")).toBe("public");
    expect(classifyField("participants")).toBe("public");
    expect(classifyField("network")).toBe("public");
  });
});

// ─── resolveActorScopes ───────────────────────────────────────────────────────

describe("resolveActorScopes", () => {
  it("gives admin all scopes", () => {
    const scopes = resolveActorScopes(adminActor);
    expect(scopes.has("basic")).toBe(true);
    expect(scopes.has("pii_read")).toBe(true);
    expect(scopes.has("financial")).toBe(true);
    expect(scopes.has("admin_full")).toBe(true);
  });

  it("gives compliance_admin all scopes", () => {
    const scopes = resolveActorScopes({ id: "ca-1", role: "compliance_admin" });
    expect(scopes.size).toBe(4);
  });

  it("gives operator basic + pii_read + financial but not admin_full", () => {
    const scopes = resolveActorScopes(operatorActor);
    expect(scopes.has("basic")).toBe(true);
    expect(scopes.has("pii_read")).toBe(true);
    expect(scopes.has("financial")).toBe(true);
    expect(scopes.has("admin_full")).toBe(false);
  });

  it("gives auditor basic + financial only", () => {
    const scopes = resolveActorScopes(auditActor);
    expect(scopes.has("basic")).toBe(true);
    expect(scopes.has("financial")).toBe(true);
    expect(scopes.has("pii_read")).toBe(false);
    expect(scopes.has("admin_full")).toBe(false);
  });

  it("gives user only basic", () => {
    const scopes = resolveActorScopes(userActor);
    expect(scopes.has("basic")).toBe(true);
    expect(scopes.has("pii_read")).toBe(false);
    expect(scopes.has("financial")).toBe(false);
  });

  it("gives guest no scopes", () => {
    const scopes = resolveActorScopes(guestActor);
    expect(scopes.size).toBe(0);
  });

  it("merges explicit scopes on top of role scopes", () => {
    const actor: ExportActor = { id: "u2", role: "user", scopes: ["financial"] };
    const scopes = resolveActorScopes(actor);
    expect(scopes.has("basic")).toBe(true);
    expect(scopes.has("financial")).toBe(true);
    expect(scopes.has("pii_read")).toBe(false);
  });
});

// ─── authorizeExportActor ────────────────────────────────────────────────────

describe("authorizeExportActor", () => {
  it("accepts admin and returns scopes", () => {
    expect(() => authorizeExportActor(adminActor)).not.toThrow();
    const scopes = authorizeExportActor(adminActor);
    expect(scopes.size).toBe(4);
  });

  it("throws for guest actor", () => {
    expect(() => authorizeExportActor(guestActor)).toThrow(PermissionExportAuthorizationError);
  });

  it("throws for anonymous actor with empty id", () => {
    expect(() => authorizeExportActor(anonActor)).toThrow(PermissionExportAuthorizationError);
  });

  it("throws when actor id is missing", () => {
    // @ts-expect-error – intentionally testing bad input
    expect(() => authorizeExportActor({ role: "admin" })).toThrow(PermissionExportAuthorizationError);
  });

  it("throws when actor has no role", () => {
    // @ts-expect-error – intentionally testing bad input
    expect(() => authorizeExportActor({ id: "x", role: "" })).toThrow(PermissionExportAuthorizationError);
  });

  it("throws with statusCode 403", () => {
    try {
      authorizeExportActor(guestActor);
    } catch (err) {
      expect((err as PermissionExportAuthorizationError).statusCode).toBe(403);
    }
  });
});

// ─── redactValue ─────────────────────────────────────────────────────────────

describe("redactValue", () => {
  const basicScopes = new Set<ExportPermissionScope>(["basic"]);
  const fullScopes = new Set<ExportPermissionScope>(["basic", "pii_read", "financial", "admin_full"]);

  it("passes through public scalar values regardless of scopes", () => {
    expect(redactValue("XLM Drip Vault", "vaultName", basicScopes)).toBe("XLM Drip Vault");
    expect(redactValue(42, "participants", basicScopes)).toBe(42);
  });

  it("redacts pii field for basic-only actor", () => {
    expect(redactValue("user@example.com", "email", basicScopes)).toBe(REDACTED_SENTINEL);
  });

  it("reveals pii field for actor with pii_read", () => {
    const scopes = new Set<ExportPermissionScope>(["basic", "pii_read"]);
    expect(redactValue("user@example.com", "email", scopes)).toBe("user@example.com");
  });

  it("redacts financial field for basic-only actor", () => {
    expect(redactValue(410000, "totalDeposits", basicScopes)).toBe(REDACTED_SENTINEL);
  });

  it("redacts secret field for everyone except admin_full", () => {
    const noAdmin = new Set<ExportPermissionScope>(["basic", "pii_read", "financial"]);
    expect(redactValue("S" + "A".repeat(55), "privateKey", noAdmin)).toBe(REDACTED_SENTINEL);
    expect(redactValue("S" + "A".repeat(55), "privateKey", fullScopes)).toBe("S" + "A".repeat(55));
  });

  it("recursively redacts object fields", () => {
    const record = { walletAddress: "GA123", amount: 100, vaultName: "Test" };
    const result = redactValue(record, "", basicScopes) as Record<string, unknown>;
    expect(result.vaultName).toBe("Test");
    expect(result.walletAddress).toBe(REDACTED_SENTINEL);
    expect(result.amount).toBe(REDACTED_SENTINEL);
  });

  it("handles arrays of objects", () => {
    const arr = [{ email: "a@b.com" }, { email: "c@d.com" }];
    const result = redactValue(arr, "", basicScopes) as Array<Record<string, unknown>>;
    expect(result[0].email).toBe(REDACTED_SENTINEL);
    expect(result[1].email).toBe(REDACTED_SENTINEL);
  });

  it("handles null and undefined without throwing", () => {
    expect(redactValue(null, "email", basicScopes)).toBeNull();
    expect(redactValue(undefined, "email", basicScopes)).toBeUndefined();
  });

  it("handles circular references safely", () => {
    const obj: Record<string, unknown> = { vaultName: "Test" };
    obj.self = obj;
    const result = redactValue(obj, "", fullScopes) as Record<string, unknown>;
    expect(result.self).toBe("[CIRCULAR]");
  });

  it("caps recursion at MAX_REDACTION_DEPTH", () => {
    // Build a deeply nested object
    let deep: Record<string, unknown> = { vaultName: "leaf" };
    for (let i = 0; i < 15; i++) deep = { nested: deep };
    // Should not throw; instead returns a sentinel at the depth limit
    expect(() => redactValue(deep, "", basicScopes)).not.toThrow();
  });
});

// ─── redactRecords ───────────────────────────────────────────────────────────

describe("redactRecords", () => {
  it("redacts all sensitive fields in a record array for a basic user", () => {
    const basicScopes = new Set<ExportPermissionScope>(["basic"]);
    const result = redactRecords([SAMPLE_RECORD], basicScopes) as Array<Record<string, unknown>>;
    expect(result[0].id).toBe("round-001");
    expect(result[0].vaultName).toBe("XLM Drip Vault");
    expect(result[0].walletAddress).toBe(REDACTED_SENTINEL);
    expect(result[0].email).toBe(REDACTED_SENTINEL);
    expect(result[0].ssn).toBe(REDACTED_SENTINEL);
    expect(result[0].privateKey).toBe(REDACTED_SENTINEL);
    expect(result[0].adminCorrelationId).toBe(REDACTED_SENTINEL);
    expect(result[0].prizePayout).toBe(REDACTED_SENTINEL);
  });

  it("reveals all fields for admin_full actor", () => {
    const fullScopes = new Set<ExportPermissionScope>(["basic", "pii_read", "financial", "admin_full"]);
    const result = redactRecords([SAMPLE_RECORD], fullScopes) as Array<Record<string, unknown>>;
    expect(result[0].walletAddress).toBe(SAMPLE_RECORD.walletAddress);
    expect(result[0].email).toBe(SAMPLE_RECORD.email);
    expect(result[0].privateKey).toBe(SAMPLE_RECORD.privateKey);
    expect(result[0].adminCorrelationId).toBe(SAMPLE_RECORD.adminCorrelationId);
    expect(result[0].prizePayout).toBe(SAMPLE_RECORD.prizePayout);
  });

  it("does not mutate the original records", () => {
    const original = [{ ...SAMPLE_RECORD }];
    const originalStr = JSON.stringify(original);
    const basicScopes = new Set<ExportPermissionScope>(["basic"]);
    redactRecords(original, basicScopes);
    expect(JSON.stringify(original)).toBe(originalStr);
  });

  it("handles an empty array without throwing", () => {
    expect(redactRecords([], new Set(["basic"]))).toEqual([]);
  });
});

// ─── verifyNoExportLeaks ──────────────────────────────────────────────────────

describe("verifyNoExportLeaks", () => {
  it("passes clean output without throwing", () => {
    expect(() => verifyNoExportLeaks('{"vaultName":"Test","amount":"[REDACTED]"}')).not.toThrow();
  });

  it("throws on a Stellar seed in the output", () => {
    const seed = "S" + "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".repeat(2).slice(0, 55);
    expect(() => verifyNoExportLeaks(`{"privateKey":"${seed}"}`)).toThrow(PermissionExportLeakDetectedError);
  });

  it("throws on an SSN in the output", () => {
    expect(() => verifyNoExportLeaks('{"ssn":"123-45-6789"}')).toThrow(PermissionExportLeakDetectedError);
  });

  it("throws on a Bearer token in the output", () => {
    expect(() => verifyNoExportLeaks('{"auth":"Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig"}')).toThrow(
      PermissionExportLeakDetectedError,
    );
  });

  it("sets statusCode 500 on leak errors", () => {
    try {
      verifyNoExportLeaks('{"ssn":"123-45-6789"}');
    } catch (err) {
      expect((err as PermissionExportLeakDetectedError).statusCode).toBe(500);
    }
  });
});

// ─── executePermissionAwareExport — normal paths ─────────────────────────────

describe("executePermissionAwareExport — normal paths", () => {
  it("commits an export for an admin actor with no sink", async () => {
    const result = await executePermissionAwareExport({
      actor: adminActor,
      records: [SAMPLE_RECORD],
    });
    expect(result.committed).toBe(true);
    expect(result.rolledBack).toBe(false);
    expect(result.attemptsUsed).toBe(1);
    expect(result.recordCount).toBe(1);
  });

  it("calls the sink with redacted records", async () => {
    const sink = vi.fn().mockResolvedValue(undefined);
    const result = await executePermissionAwareExport({
      actor: adminActor,
      records: [SAMPLE_RECORD],
      sinkFn: sink,
    });
    expect(sink).toHaveBeenCalledOnce();
    expect(result.committed).toBe(true);

    // The sink must receive fully-visible data for admin
    const sinkArg = sink.mock.calls[0][0] as Array<Record<string, unknown>>;
    expect(sinkArg[0].email).toBe(SAMPLE_RECORD.email);
    expect(sinkArg[0].privateKey).toBe(SAMPLE_RECORD.privateKey);
  });

  it("redacts pii fields for a basic user export", async () => {
    const result = await executePermissionAwareExport({
      actor: userActor,
      records: [SAMPLE_RECORD],
    });
    const record = result.records[0] as Record<string, unknown>;
    expect(record.vaultName).toBe("XLM Drip Vault");
    expect(record.email).toBe(REDACTED_SENTINEL);
    expect(record.walletAddress).toBe(REDACTED_SENTINEL);
    expect(record.prizePayout).toBe(REDACTED_SENTINEL);
    expect(record.privateKey).toBe(REDACTED_SENTINEL);
    expect(result.scopesUsed).toContain("basic");
    expect(result.scopesUsed).not.toContain("pii_read");
  });

  it("includes pii fields for an operator actor", async () => {
    const result = await executePermissionAwareExport({
      actor: operatorActor,
      records: [SAMPLE_RECORD],
    });
    const record = result.records[0] as Record<string, unknown>;
    expect(record.email).toBe(SAMPLE_RECORD.email);
    expect(record.walletAddress).toBe(SAMPLE_RECORD.walletAddress);
    expect(record.prizePayout).toBe(SAMPLE_RECORD.prizePayout);
    // Secret fields must still be redacted (operator lacks admin_full)
    expect(record.privateKey).toBe(REDACTED_SENTINEL);
  });

  it("exports only public fields for a plain user, with no PII or financial data visible", async () => {
    const result = await executePermissionAwareExport({
      actor: userActor,
      records: [SAMPLE_RECORD],
    });
    const record = result.records[0] as Record<string, unknown>;
    expect(record.id).toBe("round-001");
    expect(record.participants).toBe(172);
    expect(record.ssn).toBe(REDACTED_SENTINEL);
  });

  it("handles an empty records array correctly", async () => {
    const result = await executePermissionAwareExport({
      actor: adminActor,
      records: [],
    });
    expect(result.committed).toBe(true);
    expect(result.recordCount).toBe(0);
    expect(result.records).toEqual([]);
  });

  it("includes scopesUsed in the result", async () => {
    const result = await executePermissionAwareExport({
      actor: auditActor,
      records: [],
    });
    expect(result.scopesUsed).toContain("basic");
    expect(result.scopesUsed).toContain("financial");
    expect(result.scopesUsed).not.toContain("pii_read");
  });
});

// ─── executePermissionAwareExport — authorization failures ───────────────────

describe("executePermissionAwareExport — authorization failures", () => {
  it("throws PermissionExportAuthorizationError for guest actor", async () => {
    await expect(
      executePermissionAwareExport({ actor: guestActor, records: [] }),
    ).rejects.toThrow(PermissionExportAuthorizationError);
  });

  it("throws for anonymous actor with empty id", async () => {
    await expect(
      executePermissionAwareExport({ actor: anonActor, records: [] }),
    ).rejects.toThrow(PermissionExportAuthorizationError);
  });

  it("throws PermissionExportValidationError when records is not an array", async () => {
    await expect(
      executePermissionAwareExport({
        actor: adminActor,
        // @ts-expect-error – intentionally bad input
        records: "not-an-array",
      }),
    ).rejects.toThrow(PermissionExportValidationError);
  });
});

// ─── executePermissionAwareExport — retry semantics ──────────────────────────

describe("executePermissionAwareExport — retry semantics", () => {
  it("retries the sink on a retryable error and succeeds on the second attempt", async () => {
    let calls = 0;
    const sink: ExportSinkFn = async () => {
      calls += 1;
      if (calls < 2) {
        const err = new Error("transient") as Error & { retryable: boolean };
        err.retryable = true;
        throw err;
      }
    };

    const result = await executePermissionAwareExport({
      actor: adminActor,
      records: [SAMPLE_RECORD],
      sinkFn: sink,
      maxRetries: 2,
    });

    expect(result.committed).toBe(true);
    expect(result.rolledBack).toBe(false);
    expect(result.attemptsUsed).toBe(2);
    expect(calls).toBe(2);
  });

  it("exhausts retries and sets rolledBack when all attempts fail with retryable errors", async () => {
    const retryError = Object.assign(new Error("always fails"), { retryable: true });
    const sink = vi.fn().mockRejectedValue(retryError);

    await expect(
      executePermissionAwareExport({
        actor: adminActor,
        records: [SAMPLE_RECORD],
        sinkFn: sink,
        maxRetries: 2,
      }),
    ).rejects.toThrow("always fails");

    // 3 total attempts (1 initial + 2 retries) before giving up
    expect(sink).toHaveBeenCalledTimes(3);
  });

  it("does NOT retry on a non-retryable error — rolls back immediately", async () => {
    const fatalError = new Error("fatal");
    const sink = vi.fn().mockRejectedValue(fatalError);

    await expect(
      executePermissionAwareExport({
        actor: adminActor,
        records: [SAMPLE_RECORD],
        sinkFn: sink,
        maxRetries: 2,
      }),
    ).rejects.toThrow("fatal");

    // Only called once — no retry on non-retryable
    expect(sink).toHaveBeenCalledTimes(1);
  });
});

// ─── executePermissionAwareExport — post-redaction leak detection ─────────────

describe("executePermissionAwareExport — post-redaction leak detection", () => {
  it("aborts when a record still contains a raw Stellar seed after redaction", async () => {
    // A record where a free-form 'notes' field embeds a seed — classifyField
    // won't match it as 'secret' so it escapes redaction; leak scan catches it.
    const seed = `S${"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".repeat(2).slice(0, 55)}`;
    const leaked = { vaultName: "Test", notes: `config seed=${seed}` };
    const sink = vi.fn();

    await expect(
      executePermissionAwareExport({ actor: adminActor, records: [leaked], sinkFn: sink }),
    ).rejects.toThrow(PermissionExportLeakDetectedError);

    // Sink must NOT have been called
    expect(sink).not.toHaveBeenCalled();
  });

  it("aborts when a record contains a raw SSN after redaction", async () => {
    const leaked = { vaultName: "Test", comment: "user ssn 123-45-6789 verified" };
    const sink = vi.fn();

    await expect(
      executePermissionAwareExport({ actor: adminActor, records: [leaked], sinkFn: sink }),
    ).rejects.toThrow(PermissionExportLeakDetectedError);

    expect(sink).not.toHaveBeenCalled();
  });
});

// ─── executePermissionAwareExport — scopeOverride ────────────────────────────

describe("executePermissionAwareExport — scopeOverride", () => {
  it("respects scopeOverride to elevate a user's visible fields", async () => {
    const result = await executePermissionAwareExport({
      actor: userActor,
      records: [SAMPLE_RECORD],
      scopeOverride: ["basic", "pii_read"],
    });
    const record = result.records[0] as Record<string, unknown>;
    expect(record.email).toBe(SAMPLE_RECORD.email);
    expect(record.walletAddress).toBe(SAMPLE_RECORD.walletAddress);
    // Financial still redacted — not in override
    expect(record.prizePayout).toBe(REDACTED_SENTINEL);
  });

  it("respects scopeOverride to restrict an admin's scope", async () => {
    const result = await executePermissionAwareExport({
      actor: adminActor,
      records: [SAMPLE_RECORD],
      scopeOverride: ["basic"],
    });
    const record = result.records[0] as Record<string, unknown>;
    expect(record.email).toBe(REDACTED_SENTINEL);
  });
});

// ─── Edge cases ───────────────────────────────────────────────────────────────

describe("edge cases", () => {
  it("handles records containing null and undefined values", async () => {
    const record = { id: "r1", vaultName: null as unknown, email: undefined as unknown };
    const result = await executePermissionAwareExport({
      actor: userActor,
      records: [record],
    });
    const r = result.records[0] as Record<string, unknown>;
    expect(r.vaultName).toBeNull();
    expect(r.email).toBeUndefined();
  });

  it("handles records containing nested arrays of sensitive objects", async () => {
    const record = {
      id: "r2",
      winners: [
        { rank: 1, walletAddress: "GBQ...", amount: 100 },
        { rank: 2, walletAddress: "GBR...", amount: 50 },
      ],
    };
    const result = await executePermissionAwareExport({
      actor: userActor,
      records: [record],
    });
    const r = result.records[0] as Record<string, unknown>;
    const winners = r.winners as Array<Record<string, unknown>>;
    expect(winners[0].walletAddress).toBe(REDACTED_SENTINEL);
    expect(winners[0].amount).toBe(REDACTED_SENTINEL);
    expect(winners[0].rank).toBe(1);
  });

  it("produces the same redacted output on repeated calls (deterministic)", async () => {
    const run1 = await executePermissionAwareExport({ actor: userActor, records: [SAMPLE_RECORD] });
    const run2 = await executePermissionAwareExport({ actor: userActor, records: [SAMPLE_RECORD] });
    expect(JSON.stringify(run1.records)).toBe(JSON.stringify(run2.records));
  });

  it("works without an explicit sinkFn and still commits", async () => {
    const result = await executePermissionAwareExport({ actor: adminActor, records: [SAMPLE_RECORD] });
    expect(result.committed).toBe(true);
    expect(result.attemptsUsed).toBe(1);
  });

  it("passes meta.attempt to the sink on each call", async () => {
    const attempts: number[] = [];
    const retryError = Object.assign(new Error("retry"), { retryable: true });
    const sink: ExportSinkFn = async (_, meta) => {
      attempts.push(meta.attempt);
      if (meta.attempt < 2) throw retryError;
    };

    await executePermissionAwareExport({
      actor: adminActor,
      records: [],
      sinkFn: sink,
      maxRetries: 2,
    });

    expect(attempts).toEqual([1, 2]);
  });
});
