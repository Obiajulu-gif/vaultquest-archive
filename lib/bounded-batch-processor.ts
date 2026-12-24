export interface BoundedBatchOptions<T> {
  actor: string;
  authorizedActors: ReadonlySet<string>;
  batchSize: number;
  maxBatchSize?: number;
  maxConcurrency: number;
  maxRetries: number;
  startIndex?: number;
  processItem: (item: T, index: number) => Promise<void>;
  isRetryableError?: (err: unknown) => boolean;
}

export interface BoundedBatchResult {
  ok: boolean;
  status: 'completed' | 'unauthorized' | 'invalid_config' | 'failed';
  processedCount: number;
  lastCommittedIndex: number;
  retriesUsed: number;
  error?: string;
}

/**
 * Processes a large collection in bounded batches with bounded concurrency and retryable error handling.
 * Time Complexity: O(N) item invocations; Space Complexity: O(B) where B = batchSize (independent of N).
 */
export async function processBoundedBatches<T>(
  items: readonly T[],
  options: BoundedBatchOptions<T>
): Promise<BoundedBatchResult> {
  if (!options.authorizedActors.has(options.actor)) {
    return {
      ok: false,
      status: 'unauthorized',
      processedCount: 0,
      lastCommittedIndex: (options.startIndex ?? 0) - 1,
      retriesUsed: 0,
      error: 'Actor is not authorized for batch processing',
    };
  }

  const maxBatch = options.maxBatchSize ?? 500;
  if (
    !Number.isInteger(options.batchSize) ||
    options.batchSize <= 0 ||
    options.batchSize > maxBatch ||
    !Number.isInteger(options.maxConcurrency) ||
    options.maxConcurrency <= 0 ||
    options.maxRetries < 0
  ) {
    return {
      ok: false,
      status: 'invalid_config',
      processedCount: 0,
      lastCommittedIndex: (options.startIndex ?? 0) - 1,
      retriesUsed: 0,
      error: 'Invalid batchSize, maxConcurrency, or maxRetries',
    };
  }

  const start = options.startIndex ?? 0;
  let processedCount = 0;
  let lastCommittedIndex = start - 1;
  let retriesUsed = 0;
  const isRetryable = options.isRetryableError ?? (() => false);

  for (let offset = start; offset < items.length; offset += options.batchSize) {
    const end = Math.min(offset + options.batchSize, items.length);
    let cursor = offset;

    const runWorker = async (): Promise<void> => {
      while (true) {
        const idx = cursor++;
        if (idx >= end) return;

        let attempt = 0;
        while (true) {
          try {
            await options.processItem(items[idx], idx);
            processedCount++;
            break;
          } catch (err) {
            if (attempt < options.maxRetries && isRetryable(err)) {
              attempt++;
              retriesUsed++;
              continue;
            }
            throw err;
          }
        }
      }
    };

    try {
      const workerCount = Math.min(options.maxConcurrency, end - offset);
      await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
      lastCommittedIndex = end - 1;
    } catch (err) {
      return {
        ok: false,
        status: 'failed',
        processedCount,
        lastCommittedIndex,
        retriesUsed,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  return {
    ok: true,
    status: 'completed',
    processedCount,
    lastCommittedIndex,
    retriesUsed,
  };
}
