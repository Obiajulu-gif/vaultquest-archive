import { afterEach, describe, expect, it, vi } from "vitest";
import { VaultApiClient } from "./apiClient";

const savedPool = {
  id: "saved-1",
  wallet_address: "GOWNER",
  pool_id: "pool-1",
  pool_name: "Updated pool",
  status: "open",
  tvl: "100",
  asset: "USDC",
  participant_count: 2,
  expected_yield: "4%",
  prize: null,
  opens_at: null,
  locks_at: null,
  draws_at: null,
  version: 3,
  created_at: "2026-05-30T00:00:00.000Z",
  updated_at: "2026-05-30T00:01:00.000Z",
};

describe("VaultApiClient.editSavedPool", () => {
  afterEach(() => vi.restoreAllMocks());

  it("sends an authenticated, versioned partial edit and returns field-level conflict details", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({
        data: {
          saved: savedPool,
          resolution: {
            version: 3,
            applied: [],
            rejected: [{
              field: "pool_name",
              winner: { edited_at: "2026-05-30T00:01:00.000Z", client_id: "tab-other" },
            }],
            unchanged: [],
          },
        },
      }), { status: 200, headers: { "content-type": "application/json" } }),
    );
    const api = new VaultApiClient("https://api.test");

    const result = await api.editSavedPool(
      "pool/1",
      2,
      { name: "My edit", prize: null },
      {
        sessionToken: "session-token",
        clientId: "tab-current",
        editedAt: "2026-05-30T00:00:30.000Z",
      },
    );

    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.test/saved-pools/pool%2F1",
      expect.objectContaining({
        method: "PATCH",
        headers: {
          authorization: "Bearer session-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          base_version: 2,
          client_id: "tab-current",
          edited_at: "2026-05-30T00:00:30.000Z",
          changes: { pool_name: "My edit", prize: null },
        }),
      }),
    );
    expect(result.saved).toMatchObject({ id: "pool-1", version: 3, updatedAt: savedPool.updated_at });
    expect(result.resolution.rejected[0].field).toBe("pool_name");
  });

  it("rejects missing authorization, invalid versions, and empty changes before making a request", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch");
    const api = new VaultApiClient("https://api.test");
    const options = { sessionToken: "session-token", clientId: "tab-current" };

    await expect(api.editSavedPool("pool-1", 1, { name: "Updated" }, { ...options, sessionToken: "" }))
      .rejects.toThrow("A wallet session is required");
    await expect(api.editSavedPool("pool-1", -1, { name: "Updated" }, options))
      .rejects.toThrow("A valid saved-pool version is required");
    await expect(api.editSavedPool("pool-1", 1, {}, options))
      .rejects.toThrow("At least one saved-pool field must be changed");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("surfaces authorization and stale-write responses instead of converting them to success", async () => {
    const api = new VaultApiClient("https://api.test");
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: "Session expired" } }), { status: 401 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: "Conflict; refresh and retry" } }), { status: 409 }));
    const options = { sessionToken: "session-token", clientId: "tab-current" };

    await expect(api.editSavedPool("pool-1", 1, { name: "Updated" }, options))
      .rejects.toMatchObject({ message: "Session expired", status: 401 });
    await expect(api.editSavedPool("pool-1", 1, { name: "Updated" }, options))
      .rejects.toMatchObject({ message: "Conflict; refresh and retry", status: 409 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
