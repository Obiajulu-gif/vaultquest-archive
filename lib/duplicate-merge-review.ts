export interface ArchiveRecord {
  id: string;
  dedupKey: string;
  data: Record<string, unknown>;
  status: 'active' | 'merged';
  mergedInto?: string;
}

export interface DuplicateGroup {
  dedupKey: string;
  recordIds: string[];
}

export interface MergeProposal {
  proposalId: string;
  primaryId: string;
  duplicateIds: string[];
  createdBy: string;
  status: 'pending' | 'applied' | 'rolled_back';
  snapshot: ArchiveRecord[];
}

export interface MergeReviewOutcome {
  ok: boolean;
  status: 'applied' | 'rolled_back' | 'already_applied' | 'unauthorized' | 'not_found' | 'conflict';
  retryable: boolean;
  reason?: string;
}

/**
 * Detects duplicate records in O(N) time and O(N) space using a hash map.
 */
export function detectDuplicates(records: readonly ArchiveRecord[]): DuplicateGroup[] {
  const buckets = new Map<string, string[]>();
  for (const rec of records) {
    if (rec.status !== 'active') continue;
    const list = buckets.get(rec.dedupKey);
    if (list) {
      list.push(rec.id);
    } else {
      buckets.set(rec.dedupKey, [rec.id]);
    }
  }

  const duplicates: DuplicateGroup[] = [];
  for (const [dedupKey, recordIds] of buckets.entries()) {
    if (recordIds.length > 1) {
      duplicates.push({ dedupKey, recordIds });
    }
  }
  return duplicates;
}

export class ReversibleMergeReviewStore {
  private records = new Map<string, ArchiveRecord>();
  private proposals = new Map<string, MergeProposal>();

  constructor(initialRecords: readonly ArchiveRecord[]) {
    for (const r of initialRecords) {
      this.records.set(r.id, { ...r, data: { ...r.data } });
    }
  }

  getRecord(id: string): ArchiveRecord | undefined {
    return this.records.get(id);
  }

  getProposal(id: string): MergeProposal | undefined {
    return this.proposals.get(id);
  }

  proposeMerge(proposalId: string, primaryId: string, duplicateIds: string[], createdBy: string): MergeProposal {
    const proposal: MergeProposal = {
      proposalId,
      primaryId,
      duplicateIds: [...duplicateIds],
      createdBy,
      status: 'pending',
      snapshot: [],
    };
    this.proposals.set(proposalId, proposal);
    return proposal;
  }

  /**
   * Approves and applies a merge with pre-merge snapshot for rollback.
   * Time: O(M) where M is number of duplicateIds; Space: O(M) for snapshot.
   */
  approveAndApplyMerge(
    proposalId: string,
    reviewer: string,
    authorizedReviewers: ReadonlySet<string>
  ): MergeReviewOutcome {
    if (!authorizedReviewers.has(reviewer)) {
      return { ok: false, status: 'unauthorized', retryable: false, reason: 'Reviewer not authorized' };
    }

    const proposal = this.proposals.get(proposalId);
    if (!proposal) {
      return { ok: false, status: 'not_found', retryable: false, reason: 'Proposal not found' };
    }

    // Idempotent retry path
    if (proposal.status === 'applied') {
      return { ok: true, status: 'already_applied', retryable: false, reason: 'Merge already applied' };
    }

    const primary = this.records.get(proposal.primaryId);
    if (!primary || primary.status !== 'active') {
      return { ok: false, status: 'conflict', retryable: false, reason: 'Primary record missing or inactive' };
    }

    const snapshot: ArchiveRecord[] = [{ ...primary, data: { ...primary.data } }];
    for (const dupId of proposal.duplicateIds) {
      const dup = this.records.get(dupId);
      if (!dup || dup.status !== 'active') {
        return { ok: false, status: 'conflict', retryable: false, reason: `Duplicate ${dupId} missing or already merged` };
      }
      snapshot.push({ ...dup, data: { ...dup.data } });
    }

    proposal.snapshot = snapshot;
    for (const dupId of proposal.duplicateIds) {
      const dup = this.records.get(dupId)!;
      dup.status = 'merged';
      dup.mergedInto = primary.id;
    }
    proposal.status = 'applied';

    return { ok: true, status: 'applied', retryable: false };
  }

  /**
   * Reverts an applied merge using the stored pre-merge snapshot.
   * Time: O(M); Space: O(1) additional.
   */
  rollbackMerge(
    proposalId: string,
    reviewer: string,
    authorizedReviewers: ReadonlySet<string>
  ): MergeReviewOutcome {
    if (!authorizedReviewers.has(reviewer)) {
      return { ok: false, status: 'unauthorized', retryable: false, reason: 'Reviewer not authorized' };
    }

    const proposal = this.proposals.get(proposalId);
    if (!proposal) {
      return { ok: false, status: 'not_found', retryable: false, reason: 'Proposal not found' };
    }

    if (proposal.status !== 'applied') {
      return { ok: false, status: 'conflict', retryable: false, reason: 'Only applied merges can be rolled back' };
    }

    for (const snap of proposal.snapshot) {
      this.records.set(snap.id, { ...snap, data: { ...snap.data } });
    }
    proposal.status = 'rolled_back';

    return { ok: true, status: 'rolled_back', retryable: false };
  }
}
