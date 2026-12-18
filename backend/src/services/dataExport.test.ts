import { describe, it, expect } from "vitest";
import { authorizeExportFields, OWNER_ONLY_FIELDS } from "./dataExport.js";

describe("field-level export authorization", () => {
  const sampleAction = {
    id: "act-1",
    action_type: "deposit",
    pool_id: "pool-123",
    asset: "USDC",
    amount: "500.00",
    status: "confirmed",
  };

  it("retains owner-only fields when exported by the wallet owner", () => {
    const result = authorizeExportFields("actions", sampleAction, true);
    expect(result.redactedFields).toEqual([]);
    expect(result.row).toEqual(sampleAction);
  });

  it("redacts owner-only fields when exported by a non-owner", () => {
    const result = authorizeExportFields("actions", sampleAction, false);
    expect(result.redactedFields).toEqual(
      OWNER_ONLY_FIELDS.actions.map((f) => `actions.${f}`)
    );
    expect(result.row).not.toHaveProperty("pool_id");
    expect(result.row).not.toHaveProperty("asset");
    expect(result.row).not.toHaveProperty("amount");
    expect(result.row.id).toBe("act-1");
    expect(result.row.status).toBe("confirmed");
  });
});
