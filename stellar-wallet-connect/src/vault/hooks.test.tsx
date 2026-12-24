import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMockVaultClient, SAMPLE_ADDRESS } from "./contract/mockClient";
import type { PoolSummary } from "./contract/types";
import { usePoolDetail, usePoolDiscovery, useSavedPools, useTransactionStatus } from "./hooks";
import { vaultQueryClient } from "./data/queryClient";

const pool: PoolSummary = {
  id: "pool-1",
  name: "Weekly USDC",
  status: "open",
  tvl: "10000",
  asset: "USDC",
  participantCount: 12,
  expectedYield: "5.2% APY",
  prize: "120 USDC",
  opensAt: "2026-05-01T00:00:00Z",
  locksAt: "2026-05-08T00:00:00Z",
  drawsAt: "2026-05-09T00:00:00Z",
};

function jsonResponse(body: unknown, init: ResponseInit = {}) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  });
}

describe("vault data hooks", () => {
  beforeEach(() => {
    vaultQueryClient.clear();
    vi.restoreAllMocks();
  });

  it("normalizes pool detail reads behind the contract adapter", async () => {
    const client = createMockVaultClient({ pools: { [pool.id]: pool } });

    const { result } = renderHook(() => usePoolDetail(client, pool.id, SAMPLE_ADDRESS));

    await waitFor(() => expect(result.current.pool?.id).toBe(pool.id));
    expect(result.current.loading).toBe(false);
    expect(result.current.error).toBeNull();
  });

  it("uses backend pool discovery first and falls back to contract reads", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(jsonResponse({ error: { message: "missing" } }, { status: 404 }));
    const client = createMockVaultClient({ pools: { [pool.id]: pool } });

    const { result } = renderHook(() => usePoolDiscovery(client, { apiBaseUrl: "https://api.test" }));

    await waitFor(() => expect(result.current.data).toEqual([pool]));
    expect(fetch).toHaveBeenCalledWith("https://api.test/pools", expect.any(Object));
  });

  it("invalidates saved-pool query state after mutations", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(jsonResponse({ data: [] }))
      .mockResolvedValueOnce(jsonResponse({ data: { saved: {
        id: "saved-1",
        wallet_address: SAMPLE_ADDRESS,
        pool_id: pool.id,
        pool_name: pool.name,
        status: pool.status,
        tvl: pool.tvl,
        asset: pool.asset,
        participant_count: pool.participantCount,
        expected_yield: pool.expectedYield,
        prize: pool.prize,
        opens_at: pool.opensAt,
        locks_at: pool.locksAt,
        draws_at: pool.drawsAt,
        created_at: "2026-05-30T00:00:00Z",
        updated_at: "2026-05-30T00:00:00Z",
      } } }))
      .mockResolvedValueOnce(jsonResponse({ data: [] }));

    const { result } = renderHook(() => useSavedPools(SAMPLE_ADDRESS, "https://api.test"));

    await waitFor(() => expect(result.current.data).toEqual([]));
    const saved = await result.current.savePool(pool);

    expect(saved.id).toBe(pool.id);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    expect(fetchMock).toHaveBeenNthCalledWith(2, "https://api.test/saved-pools", expect.objectContaining({ method: "POST" }));
  });

  it("submits tab edits against the loaded revision and returns server conflict details for recovery", async () => {
    const row = {
      id: "saved-1",
      wallet_address: SAMPLE_ADDRESS,
      pool_id: pool.id,
      pool_name: pool.name,
      status: pool.status,
      tvl: pool.tvl,
      asset: pool.asset,
      participant_count: pool.participantCount,
      expected_yield: pool.expectedYield,
      prize: pool.prize,
      opens_at: pool.opensAt,
      locks_at: pool.locksAt,
      draws_at: pool.drawsAt,
      version: 4,
      created_at: "2026-05-30T00:00:00Z",
      updated_at: "2026-05-30T00:00:00Z",
    };
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(jsonResponse({ data: [row] }))
      .mockResolvedValueOnce(jsonResponse({ data: {
        saved: { ...row, pool_name: "Server winner", version: 5 },
        resolution: {
          version: 5,
          applied: [],
          rejected: [{
            field: "pool_name",
            winner: { edited_at: "2026-05-30T00:01:00Z", client_id: "other-tab" },
          }],
          unchanged: [],
        },
      } }))
      .mockResolvedValueOnce(jsonResponse({ data: [{ ...row, pool_name: "Server winner", version: 5 }] }))
      .mockResolvedValueOnce(jsonResponse({ data: {
        saved: { ...row, pool_name: "My retried edit", version: 6 },
        resolution: { version: 6, applied: ["pool_name"], rejected: [], unchanged: [] },
      } }))
      .mockResolvedValueOnce(jsonResponse({ data: [{ ...row, pool_name: "My retried edit", version: 6 }] }));

    const { result } = renderHook(() => useSavedPools(SAMPLE_ADDRESS, "https://api.test"));
    await waitFor(() => expect(result.current.data?.[0].version).toBe(4));

    let edit: Awaited<ReturnType<typeof result.current.editPool>> | undefined;
    await act(async () => {
      edit = await result.current.editPool(pool.id, { name: "My tab edit" }, "session-token");
    });

    expect(fetchMock).toHaveBeenNthCalledWith(2, "https://api.test/saved-pools/pool-1", expect.objectContaining({
      method: "PATCH",
      headers: expect.objectContaining({ authorization: "Bearer session-token" }),
      body: expect.stringContaining('"base_version":4'),
    }));
    expect(edit?.resolution.rejected).toEqual([expect.objectContaining({ field: "pool_name" })]);
    await waitFor(() => expect(result.current.data?.[0].name).toBe("Server winner"));

    let retried: Awaited<ReturnType<typeof result.current.editPool>> | undefined;
    await act(async () => {
      retried = await result.current.editPool(pool.id, { name: "My retried edit" }, "session-token");
    });
    expect(fetchMock).toHaveBeenNthCalledWith(4, "https://api.test/saved-pools/pool-1", expect.objectContaining({
      body: expect.stringContaining('"base_version":5'),
    }));
    expect(retried?.resolution.applied).toEqual(["pool_name"]);
    await waitFor(() => expect(result.current.data?.[0].name).toBe("My retried edit"));
  });

  it("does not submit edits from a legacy saved-pool cache without a server revision", async () => {
    localStorage.clear();
    const row = {
      id: "saved-1",
      wallet_address: SAMPLE_ADDRESS,
      pool_id: pool.id,
      pool_name: pool.name,
      status: pool.status,
      tvl: pool.tvl,
      asset: pool.asset,
      participant_count: pool.participantCount,
      expected_yield: pool.expectedYield,
      prize: pool.prize,
      opens_at: pool.opensAt,
      locks_at: pool.locksAt,
      draws_at: pool.drawsAt,
      created_at: "2026-05-30T00:00:00Z",
      updated_at: "2026-05-30T00:00:00Z",
    };
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(jsonResponse({ data: [row] }));
    const { result } = renderHook(() => useSavedPools(SAMPLE_ADDRESS, "https://api.test"));
    await waitFor(() => expect(result.current.data?.[0].id).toBe(pool.id));

    await expect(result.current.editPool(pool.id, { name: "Updated" }, "session-token"))
      .rejects.toThrow("refresh the list before editing");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("refreshes the revision after a 409 but still returns the conflict to the caller", async () => {
    const row = {
      id: "saved-1",
      wallet_address: SAMPLE_ADDRESS,
      pool_id: pool.id,
      pool_name: pool.name,
      status: pool.status,
      tvl: pool.tvl,
      asset: pool.asset,
      participant_count: pool.participantCount,
      expected_yield: pool.expectedYield,
      prize: pool.prize,
      opens_at: pool.opensAt,
      locks_at: pool.locksAt,
      draws_at: pool.drawsAt,
      version: 4,
      created_at: "2026-05-30T00:00:00Z",
      updated_at: "2026-05-30T00:00:00Z",
    };
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(jsonResponse({ data: [row] }))
      .mockResolvedValueOnce(jsonResponse({ error: { message: "Conflict; refresh and retry" } }, { status: 409 }))
      .mockResolvedValueOnce(jsonResponse({ data: [{ ...row, version: 5 }] }));

    const { result } = renderHook(() => useSavedPools(SAMPLE_ADDRESS, "https://api.test"));
    await waitFor(() => expect(result.current.data?.[0].version).toBe(4));

    await act(async () => {
      await expect(result.current.editPool(pool.id, { name: "My edit" }, "session-token"))
        .rejects.toMatchObject({ message: "Conflict; refresh and retry", status: 409 });
    });

    await waitFor(() => expect(result.current.data?.[0].version).toBe(5));
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("normalizes transaction status payloads for polling views", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(jsonResponse({ data: {
      id: "act-1",
      wallet_address: SAMPLE_ADDRESS,
      action_type: "join",
      action_payload: { vault_id: pool.id, amount: "25" },
      status: "confirmed",
      tx_hash: "tx-1",
      error_code: null,
      error_detail: null,
      created_at: "2026-05-30T00:00:00Z",
      updated_at: "2026-05-30T00:01:00Z",
      submitted_at: "2026-05-30T00:00:30Z",
      confirmed_at: "2026-05-30T00:01:00Z",
    } }));

    const { result } = renderHook(() => useTransactionStatus("act-1", { apiBaseUrl: "https://api.test" }));

    await waitFor(() => expect(result.current.data?.status).toBe("confirmed"));
    expect(result.current.data?.poolId).toBe(pool.id);
    expect(result.current.polling).toBe(false);
  });
});
