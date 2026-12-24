export type BackfillCheckpointStatus = "in_progress" | "failed" | "completed";

export interface MigrationCheckpoint {
  migrationId: string;
  lastCursor: string | null;
  processedCount: number;
  status: BackfillCheckpointStatus;
  lastError: string | null;
  updatedAt: string;
}

export interface BackfillActor {
  actorId: string;
  isAdmin: boolean;
}

export class MigrationCheckpointService {
  private checkpoints = new Map<string, MigrationCheckpoint>();

  private assertAuthorized(actor: BackfillActor): void {
    if (!actor.isAdmin) {
      throw new Error("Forbidden: admin role required for migration backfill");
    }
  }

  getCheckpoint(actor: BackfillActor, migrationId: string): MigrationCheckpoint | null {
    this.assertAuthorized(actor);
    return this.checkpoints.get(migrationId) ?? null;
  }

  async runWithCheckpoints<T extends { id: string }>(
    actor: BackfillActor,
    migrationId: string,
    records: T[],
    processRecord: (record: T) => Promise<void> | void,
  ): Promise<MigrationCheckpoint> {
    this.assertAuthorized(actor);

    const existing = this.checkpoints.get(migrationId);
    const startIndex =
      existing?.lastCursor !== undefined && existing.lastCursor !== null
        ? records.findIndex((r) => r.id === existing.lastCursor) + 1
        : 0;

    let processedCount = existing?.processedCount ?? 0;
    let lastCursor = existing?.lastCursor ?? null;

    for (let i = Math.max(0, startIndex); i < records.length; i++) {
      const record = records[i];
      try {
        await processRecord(record);
        processedCount += 1;
        lastCursor = record.id;
        this.checkpoints.set(migrationId, {
          migrationId,
          lastCursor,
          processedCount,
          status: "in_progress",
          lastError: null,
          updatedAt: new Date().toISOString(),
        });
      } catch (err) {
        const failed: MigrationCheckpoint = {
          migrationId,
          lastCursor,
          processedCount,
          status: "failed",
          lastError: err instanceof Error ? err.message : String(err),
          updatedAt: new Date().toISOString(),
        };
        this.checkpoints.set(migrationId, failed);
        throw err;
      }
    }

    const completed: MigrationCheckpoint = {
      migrationId,
      lastCursor,
      processedCount,
      status: "completed",
      lastError: null,
      updatedAt: new Date().toISOString(),
    };
    this.checkpoints.set(migrationId, completed);
    return completed;
  }

  rollbackCheckpoint(actor: BackfillActor, migrationId: string): void {
    this.assertAuthorized(actor);
    this.checkpoints.delete(migrationId);
  }
}
