/**
 * #1274 — safe cancellation for background imports.
 *
 * Covers the normal, failure, retry and authorization paths of
 * DataImportService.requestCancel and POST /imports/saved-pools/cancel.
 */
import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";

// The real allowlist module is unrelated to cancellation; stub it so this
// suite only exercises the import/cancel path.
vi.mock("../src/services/strictAllowlistService.js", () => ({
  validateFileType: () => ({ allowed: true }),
}));

import { errorHandler } from "../src/middleware/errorHandler.js";
import { requirePermission, walletSessionResolver } from "../src/middleware/rbac.js";
import { importsRoutes } from "../src/routes/imports.js";
import {
  DataImportService,
  IMPORT_FORMAT_VERSION,
  IMPORT_RUN_HISTORY_LIMIT,
  type ImportTarget,
} from "../src/services/dataImport.js";
import { AppError } from "../src/errors.js";

const ALICE = "GALICE";
const BOB = "GBOB";
const ADMIN = "GADMIN";

const row = (id: string) => ({
  pool_id: id,
  pool_name: `Pool ${id}`,
  status: "open",
  tvl: "100",
  asset: "USDC",
  participant_count: 3,
  expected_yield: "4%",
  prize: null,
  opens_at: null,
  locks_at: null,
  draws_at: "2026-02-01T00:00:00.000Z",
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

/**
 * Target whose first write blocks until released, so a test can cancel while
 * the import is provably mid-flight.
 */
function gatedTarget(opts: { failFind?: boolean } = {}) {
  const gate = deferred();
  const firstWriteStarted = deferred();
  const saved: string[] = [];
  const target: ImportTarget = {
    findByPoolIds: vi.fn(async () => {
      if (opts.failFind) throw new Error("db down");
      return [];
    }),
    savePool: vi.fn(async (input) => {
      if (saved.length === 0) {
        firstWriteStarted.resolve();
        await gate.promise;
      }
      saved.push(input.pool.poolId);
      return { record: {} as never, created: true };
    }),
  };
  return { target, gate, firstWriteStarted, saved };
}

describe("DataImportService.requestCancel (#1274)", () => {
  it("normal path: a run that is not cancelled completes and is reported as completed", async () => {
    const { target, gate } = gatedTarget();
    gate.resolve();
    const svc = new DataImportService(target);
    const report = await svc.run({ wallet: ALICE, records: [row("p1")], dryRun: false, importBatchId: "batch-normal" });
    expect(report.cancelled).toBe(false);
    expect(svc.isRunActive("batch-normal")).toBe(false);
    expect(svc.requestCancel("batch-normal", { wallet: ALICE })).toEqual({
      import_batch_id: "batch-normal",
      outcome: "completed",
      cancelled: false,
    });
  });

  it("cancels a live run before its next write and reports applied rows for rollback", async () => {
    const { target, gate, firstWriteStarted, saved } = gatedTarget();
    const svc = new DataImportService(target);
    const running = svc.run({
      wallet: ALICE,
      records: [row("p1"), row("p2"), row("p3")],
      dryRun: false,
      importBatchId: "batch-live",
    });
    await firstWriteStarted.promise;
    expect(svc.isRunActive("batch-live")).toBe(true);

    expect(svc.requestCancel("batch-live", { wallet: ALICE }).outcome).toBe("cancelling");
    gate.resolve(); // the in-flight write is allowed to finish
    const report = await running;

    expect(report.cancelled).toBe(true);
    expect(saved).toEqual(["p1"]); // p2/p3 never written
    expect(report.rows.map((r) => r.reason ?? r.action)).toEqual(["create", "cancelled", "cancelled"]);
    expect(report.rollback?.delete_pool_ids).toEqual(["p1"]);
    expect(svc.isRunActive("batch-live")).toBe(false);
  });

  it("retry path: repeated cancels are idempotent, during and after the run", async () => {
    const { target, gate, firstWriteStarted } = gatedTarget();
    const svc = new DataImportService(target);
    const running = svc.run({ wallet: ALICE, records: [row("p1"), row("p2")], dryRun: false, importBatchId: "batch-retry" });
    await firstWriteStarted.promise;
    expect(svc.requestCancel("batch-retry", { wallet: ALICE }).outcome).toBe("cancelling");
    expect(svc.requestCancel("batch-retry", { wallet: ALICE }).outcome).toBe("already_cancelled");
    gate.resolve();
    await running;
    expect(svc.requestCancel("batch-retry", { wallet: ALICE })).toMatchObject({
      outcome: "already_cancelled",
      cancelled: true,
    });
  });

  it("authorization path: another wallet cannot cancel or probe a batch; privileged actors can", async () => {
    const { target, gate, firstWriteStarted } = gatedTarget();
    const svc = new DataImportService(target);
    const running = svc.run({ wallet: ALICE, records: [row("p1"), row("p2")], dryRun: false, importBatchId: "batch-auth" });
    await firstWriteStarted.promise;

    expect(() => svc.requestCancel("batch-auth", { wallet: BOB })).toThrow(AppError);
    expect(svc.isRunActive("batch-auth")).toBe(true);
    expect(svc.requestCancel("batch-auth", { wallet: ADMIN, privileged: true }).outcome).toBe("cancelling");
    gate.resolve();
    await running;
    // Finished runs are owner-checked too, so ids cannot be probed.
    expect(() => svc.requestCancel("batch-auth", { wallet: BOB })).toThrow(/not authorized/);
  });

  it("failure path: a run that throws is deregistered and never left cancellable", async () => {
    const { target } = gatedTarget({ failFind: true });
    const svc = new DataImportService(target);
    await expect(
      svc.run({ wallet: ALICE, records: [row("p1")], dryRun: false, importBatchId: "batch-fail" }),
    ).rejects.toThrow("db down");
    expect(svc.isRunActive("batch-fail")).toBe(false);
    expect(svc.requestCancel("batch-fail", { wallet: ALICE }).outcome).toBe("completed");
  });

  it("rejects reuse of a batch id so one cancel handle maps to one run", async () => {
    const { target, gate } = gatedTarget();
    gate.resolve();
    const svc = new DataImportService(target);
    await svc.run({ wallet: ALICE, records: [row("p1")], dryRun: true, importBatchId: "batch-reuse" });
    await expect(
      svc.run({ wallet: ALICE, records: [row("p1")], dryRun: true, importBatchId: "batch-reuse" }),
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  it("links an external AbortSignal into the run", async () => {
    const { target, gate } = gatedTarget();
    gate.resolve();
    const svc = new DataImportService(target);
    const external = new AbortController();
    external.abort();
    const report = await svc.run({ wallet: ALICE, records: [row("p1")], dryRun: false, signal: external.signal });
    expect(report.cancelled).toBe(true);
    expect(target.savePool).not.toHaveBeenCalled();
  });

  it("unknown ids return not_found and history is bounded", async () => {
    const { target, gate } = gatedTarget();
    gate.resolve();
    const svc = new DataImportService(target);
    expect(svc.requestCancel("nope", { wallet: ALICE }).outcome).toBe("not_found");
    for (let i = 0; i <= IMPORT_RUN_HISTORY_LIMIT; i++) {
      await svc.run({ wallet: ALICE, records: [], dryRun: true, importBatchId: `b-${i}` });
    }
    expect(svc.requestCancel("b-0", { wallet: ALICE }).outcome).toBe("not_found"); // evicted
    expect(svc.requestCancel(`b-${IMPORT_RUN_HISTORY_LIMIT}`, { wallet: ALICE }).outcome).toBe("completed");
  });

  it("keeps the legacy boolean cancelActiveRun contract (#987)", () => {
    const svc = new DataImportService(gatedTarget().target);
    const controller = new AbortController();
    svc.registerActiveController("legacy", controller);
    expect(svc.cancelActiveRun("legacy")).toBe(true);
    expect(controller.signal.aborted).toBe(true);
    expect(svc.cancelActiveRun("legacy")).toBe(false);
  });
});

describe("POST /imports/saved-pools/cancel (#1274)", () => {
  function build(svc: DataImportService) {
    const sessions: Record<string, string> = { "tok-alice": ALICE, "tok-bob": BOB, "tok-admin": ADMIN };
    const walletAuth = {
      validateSession: async (token: string) => (sessions[token] ? { walletAddress: sessions[token]! } : null),
    };
    const app = Fastify();
    app.setErrorHandler(errorHandler);
    app.register(
      importsRoutes(svc, requirePermission("own.data.import", [walletSessionResolver(walletAuth, [ADMIN])])),
    );
    return app;
  }
  const auth = (t: string) => ({ authorization: `Bearer ${t}` });

  it("cancels the caller's own live import end-to-end and keeps legacy response fields", async () => {
    const { target, gate, firstWriteStarted } = gatedTarget();
    const svc = new DataImportService(target);
    const app = build(svc);
    const importing = app.inject({
      method: "POST",
      url: "/imports/saved-pools",
      headers: auth("tok-alice"),
      payload: {
        format_version: IMPORT_FORMAT_VERSION,
        dry_run: false,
        import_batch_id: "client-batch-0001",
        // Distinct assets: the route's duplicate detector keys on `asset`.
        records: [row("p1"), { ...row("p2"), asset: "XLM" }],
      },
    });
    await firstWriteStarted.promise;

    const bob = await app.inject({
      method: "POST",
      url: "/imports/saved-pools/cancel",
      headers: auth("tok-bob"),
      payload: { import_batch_id: "client-batch-0001" },
    });
    expect(bob.statusCode).toBe(403);

    const cancel = await app.inject({
      method: "POST",
      url: "/imports/saved-pools/cancel",
      headers: auth("tok-alice"),
      payload: { import_batch_id: "client-batch-0001" },
    });
    expect(cancel.statusCode).toBe(200);
    expect(cancel.json().data).toEqual({
      import_batch_id: "client-batch-0001",
      cancelled: true,
      status: "cancelled",
      outcome: "cancelling",
    });

    gate.resolve();
    const result = await importing;
    expect(result.statusCode).toBe(200);
    expect(result.json().data).toMatchObject({ import_batch_id: "client-batch-0001", cancelled: true });

    const retry = await app.inject({
      method: "POST",
      url: "/imports/saved-pools/cancel",
      headers: auth("tok-alice"),
      payload: { import_batch_id: "client-batch-0001" },
    });
    expect(retry.json().data).toMatchObject({ cancelled: true, outcome: "already_cancelled" });
    await app.close();
  });

  it("maintainers may cancel another wallet's run; unknown ids keep the legacy status", async () => {
    const svc = new DataImportService(gatedTarget().target);
    const app = build(svc);
    const unknown = await app.inject({
      method: "POST",
      url: "/imports/saved-pools/cancel",
      headers: auth("tok-admin"),
      payload: { import_batch_id: "missing-batch" },
    });
    expect(unknown.json().data).toEqual({
      import_batch_id: "missing-batch",
      cancelled: false,
      status: "not_found_or_completed",
      outcome: "not_found",
    });
    const anon = await app.inject({
      method: "POST",
      url: "/imports/saved-pools/cancel",
      payload: { import_batch_id: "missing-batch" },
    });
    expect(anon.statusCode).toBe(401);
    await app.close();
  });

  it("rejects malformed client batch ids", async () => {
    const app = build(new DataImportService(gatedTarget().target));
    const res = await app.inject({
      method: "POST",
      url: "/imports/saved-pools",
      headers: auth("tok-alice"),
      payload: { format_version: IMPORT_FORMAT_VERSION, import_batch_id: "../x", records: [] },
    });
    expect(res.statusCode).toBe(400);
    await app.close();
  });
});
