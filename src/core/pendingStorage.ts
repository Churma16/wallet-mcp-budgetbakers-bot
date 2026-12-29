import fs from 'node:fs';
import { TicketDispatchState } from '../brain/constants.js';
import { applicationLogger } from '../lib/logger.js';
import { writeJsonFileAtomically } from '../lib/atomicJsonFile.js';
import type {
  PendingAccountSelectionDraft,
  PendingCategorySelectionDraft,
  PendingTransactionDispatchState,
  PendingTransactionItem,
  PendingTransactionStorageSnapshot,
} from './pendingTypes.js';

/**
 * In-memory pending state recovered from a storage snapshot, ready for
 * `PendingTransactionService` to adopt as its own maps.
 */
export interface LoadedPendingState {
  pendingTransactionMap: Map<number, PendingTransactionItem>;
  pendingAccountSelectionDraftMap: Map<number, PendingAccountSelectionDraft>;
  pendingCategorySelectionDraftMap: Map<number, PendingCategorySelectionDraft>;
  dispatchStateMap: Map<number, PendingTransactionDispatchState>;
  recentlyResolvedTicketIds: Map<number, number>;
  nextTicketSequentialId: number;
  /**
   * True when loading threw midway and this state holds only what was
   * revived before the failure (with missing dispatch states backfilled to
   * UNKNOWN to fail closed and `nextTicketSequentialId` advanced past revived
   * IDs). The caller adopts the partial state and `nextTicketSequentialId`,
   * but skips purge and the restored-count info log.
   */
  partialRecovery: boolean;
}

function parseSafeDate(value: unknown, fallback: Date): Date;
function parseSafeDate(value: unknown, fallback?: undefined): Date | undefined;
function parseSafeDate(value: unknown, fallback?: Date): Date | undefined {
  if (typeof value === 'string' || typeof value === 'number') {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed;
    }
  }
  return fallback;
}

function backfillMissingDispatchStates(
  dispatchStateMap: Map<number, PendingTransactionDispatchState>,
  fallbackState: PendingTransactionDispatchState,
  ...ticketMaps: ReadonlyArray<ReadonlyMap<number, unknown>>
): void {
  for (const ticketMap of ticketMaps) {
    for (const ticketId of ticketMap.keys()) {
      if (!dispatchStateMap.has(ticketId)) {
        dispatchStateMap.set(ticketId, fallbackState);
      }
    }
  }
}

function computeNextTicketSequentialId(
  persistedNextId: unknown,
  ...ticketMaps: ReadonlyArray<ReadonlyMap<number, unknown>>
): number {
  let maxActiveId = 0;
  for (const ticketMap of ticketMaps) {
    for (const ticketId of ticketMap.keys()) {
      if (ticketId > maxActiveId) {
        maxActiveId = ticketId;
      }
    }
  }
  return typeof persistedNextId === 'number' && persistedNextId > maxActiveId
    ? persistedNextId
    : maxActiveId + 1;
}

/**
 * Loads and revives the pending snapshot at `storageFilePath`, returning the
 * recovered state, or `undefined` when there is nothing to restore (missing
 * or empty file, or an unreadable snapshot, which is preserved as a
 * `.corrupted.<timestamp>` backup). PROCESSING dispatch states recover as
 * PENDING so an interrupted dispatch can be claimed again.
 */
export function loadPendingSnapshotFromDisk(
  storageFilePath: string,
  defaultTimeToLiveMilliseconds: number
): LoadedPendingState | undefined {
  if (!fs.existsSync(storageFilePath)) {
    return undefined;
  }

  const pendingTransactionMap = new Map<number, PendingTransactionItem>();
  const pendingAccountSelectionDraftMap = new Map<number, PendingAccountSelectionDraft>();
  const pendingCategorySelectionDraftMap = new Map<number, PendingCategorySelectionDraft>();
  const dispatchStateMap = new Map<number, PendingTransactionDispatchState>();
  const recentlyResolvedTicketIds = new Map<number, number>();

  try {
    const rawContent = fs.readFileSync(storageFilePath, 'utf-8');
    if (!rawContent || rawContent.trim().length === 0) {
      return undefined;
    }

    const data = JSON.parse(rawContent) as Partial<PendingTransactionStorageSnapshot>;

    if (Array.isArray(data.pendingTransactions)) {
      for (const rawItem of data.pendingTransactions) {
        if (!rawItem || typeof rawItem.ticketId !== 'number') continue;
        const fallbackExpiresAt = new Date(Date.now() + defaultTimeToLiveMilliseconds);
        const revivedItem: PendingTransactionItem = {
          ...rawItem,
          createdAt: parseSafeDate(rawItem.createdAt, new Date()),
          expiresAt: parseSafeDate(rawItem.expiresAt, fallbackExpiresAt),
        };
        pendingTransactionMap.set(revivedItem.ticketId, revivedItem);
      }
    }

    if (Array.isArray(data.pendingAccountSelectionDrafts)) {
      for (const rawDraft of data.pendingAccountSelectionDrafts) {
        if (!rawDraft || typeof rawDraft.ticketId !== 'number') continue;
        const fallbackExpiresAt = new Date(Date.now() + defaultTimeToLiveMilliseconds);
        const revivedDraft: PendingAccountSelectionDraft = {
          ...rawDraft,
          createdAt: parseSafeDate(rawDraft.createdAt, new Date()),
          expiresAt: parseSafeDate(rawDraft.expiresAt, fallbackExpiresAt),
          sourceReferenceInstant: parseSafeDate(rawDraft.sourceReferenceInstant),
        };
        pendingAccountSelectionDraftMap.set(revivedDraft.ticketId, revivedDraft);
      }
    }

    if (Array.isArray(data.pendingCategorySelectionDrafts)) {
      for (const rawDraft of data.pendingCategorySelectionDrafts) {
        if (!rawDraft || typeof rawDraft.ticketId !== 'number') continue;
        const fallbackExpiresAt = new Date(Date.now() + defaultTimeToLiveMilliseconds);
        const revivedDraft: PendingCategorySelectionDraft = {
          ...rawDraft,
          createdAt: parseSafeDate(rawDraft.createdAt, new Date()),
          expiresAt: parseSafeDate(rawDraft.expiresAt, fallbackExpiresAt),
          sourceReferenceInstant: parseSafeDate(rawDraft.sourceReferenceInstant),
        };
        pendingCategorySelectionDraftMap.set(revivedDraft.ticketId, revivedDraft);
      }
    }

    if (Array.isArray(data.dispatchStates)) {
      for (const [ticketId, state] of data.dispatchStates) {
        if (
          typeof ticketId === 'number' &&
          typeof state === 'string' &&
          (pendingTransactionMap.has(ticketId) ||
            pendingAccountSelectionDraftMap.has(ticketId) ||
            pendingCategorySelectionDraftMap.has(ticketId))
        ) {
          const recoveredState: PendingTransactionDispatchState =
            state === TicketDispatchState.Processing
              ? TicketDispatchState.Pending
              : (state as PendingTransactionDispatchState);
          dispatchStateMap.set(ticketId, recoveredState);
        }
      }
    }

    backfillMissingDispatchStates(
      dispatchStateMap,
      TicketDispatchState.Pending,
      pendingTransactionMap,
      pendingAccountSelectionDraftMap,
      pendingCategorySelectionDraftMap
    );

    if (Array.isArray(data.recentlyResolvedTicketIds)) {
      for (const [ticketId, timestamp] of data.recentlyResolvedTicketIds) {
        if (typeof ticketId === 'number' && typeof timestamp === 'number') {
          recentlyResolvedTicketIds.set(ticketId, timestamp);
        }
      }
    }

    const nextTicketSequentialId = computeNextTicketSequentialId(
      data.nextTicketSequentialId,
      pendingTransactionMap,
      pendingAccountSelectionDraftMap,
      pendingCategorySelectionDraftMap
    );

    return {
      pendingTransactionMap,
      pendingAccountSelectionDraftMap,
      pendingCategorySelectionDraftMap,
      dispatchStateMap,
      recentlyResolvedTicketIds,
      nextTicketSequentialId,
      partialRecovery: false,
    };
  } catch (error) {
    applicationLogger.error(
      `Failed to load pending transactions from '${storageFilePath}': ${error instanceof Error ? error.message : String(error)}`
    );
    try {
      if (fs.existsSync(storageFilePath)) {
        fs.copyFileSync(storageFilePath, `${storageFilePath}.corrupted.${Date.now()}`);
      }
    } catch {}
    // Preserve entries revived before the failure and fail closed on unparsed
    // dispatch states (UNKNOWN) so interrupted/uncertain tickets cannot be
    // double-committed while revived IDs stay protected from collisions.
    backfillMissingDispatchStates(
      dispatchStateMap,
      TicketDispatchState.Unknown,
      pendingTransactionMap,
      pendingAccountSelectionDraftMap,
      pendingCategorySelectionDraftMap
    );
    const nextTicketSequentialId = computeNextTicketSequentialId(
      undefined,
      pendingTransactionMap,
      pendingAccountSelectionDraftMap,
      pendingCategorySelectionDraftMap
    );
    return {
      pendingTransactionMap,
      pendingAccountSelectionDraftMap,
      pendingCategorySelectionDraftMap,
      dispatchStateMap,
      recentlyResolvedTicketIds,
      nextTicketSequentialId,
      partialRecovery: true,
    };
  }
}

/**
 * Persists the pending snapshot atomically via `writeJsonFileAtomically`,
 * logging and swallowing failures so in-memory operation can continue.
 */
export function savePendingSnapshotToDisk(
  storageFilePath: string,
  snapshot: PendingTransactionStorageSnapshot
): void {
  try {
    writeJsonFileAtomically(storageFilePath, snapshot);
  } catch (error) {
    applicationLogger.error(
      `Failed to persist pending transactions to '${storageFilePath}': ${error instanceof Error ? error.message : String(error)}`
    );
  }
}
