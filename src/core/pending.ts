import type { SupportedMessengerChannel } from '../gateway/index.js';
import { TicketDispatchState } from '../brain/constants.js';
import { applicationLogger } from '../lib/logger.js';
import { ClarificationDraftStore } from './clarificationDraftStore.js';
import {
  loadPendingSnapshotFromDisk,
  savePendingSnapshotToDisk,
} from './pendingStorage.js';
import type {
  AccountSelectionDraftUpdate,
  CategorySelectionDraftUpdate,
  PendingAccountSelectionDraft,
  PendingCategorySelectionDraft,
  PendingTransactionDispatchState,
  PendingTransactionItem,
  PendingTransactionStorageSnapshot,
} from './pendingTypes.js';

export * from './pendingTypes.js';
export * from './pendingRecordBuilder.js';

/**
 * Manages in-memory pending transactions, TTL expiration, interactive clarification drafts,
 * and reconciliation states across messaging channels.
 */
export class PendingTransactionService {
  private nextTicketSequentialId: number = 1;
  private readonly pendingTransactionMap: Map<number, PendingTransactionItem> = new Map();
  private readonly clarificationDraftStore = new ClarificationDraftStore();
  private readonly dispatchStateMap: Map<number, PendingTransactionDispatchState> = new Map();
  private readonly recentlyResolvedTicketIds: Map<number, number> = new Map();
  private readonly recentlyResolvedMessageIds: Map<string, number> = new Map();
  private readonly defaultTimeToLiveMilliseconds: number;
  private readonly recentResolvedTtlMilliseconds: number = 5 * 60 * 1000; // 5 minutes

  constructor(
    private readonly storageFilePath?: string,
    defaultTimeToLiveMilliseconds: number = 24 * 60 * 60 * 1000 // 24 hours (1 day)
  ) {
    this.defaultTimeToLiveMilliseconds = defaultTimeToLiveMilliseconds;
    if (this.storageFilePath) {
      this.loadFromStorage();
    }
  }

  /**
   * Registers a new pending transaction and assigns a sequential ticket ID (#1, #2, etc.)
   */
  public addPendingTransaction(
    itemData: Omit<PendingTransactionItem, 'ticketId' | 'createdAt' | 'expiresAt'>
  ): PendingTransactionItem {
    this.purgeExpiredTransactions();

    if (this.pendingTransactionMap.size === 0 && this.clarificationDraftStore.accountDraftCount === 0 && this.clarificationDraftStore.categoryDraftCount === 0) {
      this.nextTicketSequentialId = 1;
    }

    const ticketId = this.nextTicketSequentialId++;
    this.recentlyResolvedTicketIds.delete(ticketId);
    const createdAt = new Date();
    const expiresAt = new Date(createdAt.getTime() + this.defaultTimeToLiveMilliseconds);

    const pendingItem: PendingTransactionItem = {
      ...itemData,
      ticketId,
      createdAt,
      expiresAt,
    };

    this.pendingTransactionMap.set(ticketId, pendingItem);
    this.dispatchStateMap.set(ticketId, TicketDispatchState.Pending);
    this.saveToStorage();
    return pendingItem;
  }

  /**
   * Registers a user-originated transaction batch that is waiting for an account choice.
   */
  public addPendingAccountSelectionDraft(
    itemData: Omit<PendingAccountSelectionDraft, 'ticketId' | 'createdAt' | 'expiresAt'>
  ): PendingAccountSelectionDraft {
    this.purgeExpiredTransactions();

    if (this.pendingTransactionMap.size === 0 && this.clarificationDraftStore.accountDraftCount === 0 && this.clarificationDraftStore.categoryDraftCount === 0) {
      this.nextTicketSequentialId = 1;
    }

    const ticketId = this.nextTicketSequentialId++;
    const createdAt = new Date();
    const expiresAt = new Date(createdAt.getTime() + this.defaultTimeToLiveMilliseconds);
    const sourceReferenceInstant = itemData.sourceReferenceInstant
      ? new Date(itemData.sourceReferenceInstant)
      : createdAt;
    const pendingDraft: PendingAccountSelectionDraft = {
      ...itemData,
      records: itemData.records.map(record => ({ ...record })),
      candidateAccounts: itemData.candidateAccounts.map(candidate => ({ ...candidate })),
      sourceReferenceInstant,
      ticketId,
      createdAt,
      expiresAt,
    };

    this.clarificationDraftStore.addAccountSelectionDraft(pendingDraft);
    this.dispatchStateMap.set(ticketId, TicketDispatchState.Pending);
    this.saveToStorage();
    return pendingDraft;
  }

  public addPendingCategorySelectionDraft(
    itemData: Omit<PendingCategorySelectionDraft, 'ticketId' | 'createdAt' | 'expiresAt'>
  ): PendingCategorySelectionDraft {
    this.purgeExpiredTransactions();

    if (this.pendingTransactionMap.size === 0 && this.clarificationDraftStore.accountDraftCount === 0 && this.clarificationDraftStore.categoryDraftCount === 0) {
      this.nextTicketSequentialId = 1;
    }

    const ticketId = this.nextTicketSequentialId++;
    const createdAt = new Date();
    const expiresAt = new Date(createdAt.getTime() + this.defaultTimeToLiveMilliseconds);
    const sourceReferenceInstant = itemData.sourceReferenceInstant
      ? new Date(itemData.sourceReferenceInstant)
      : createdAt;
    const pendingDraft: PendingCategorySelectionDraft = {
      ...itemData,
      records: itemData.records.map(record => ({ ...record })),
      candidateCategories: itemData.candidateCategories.map(candidate => ({ ...candidate })),
      sourceReferenceInstant,
      ticketId,
      createdAt,
      expiresAt,
    };

    this.clarificationDraftStore.addCategorySelectionDraft(pendingDraft);
    this.dispatchStateMap.set(ticketId, TicketDispatchState.Pending);
    this.saveToStorage();
    return pendingDraft;
  }

  public getPendingCategorySelectionDraft(ticketId: number): PendingCategorySelectionDraft | undefined {
    this.purgeExpiredTransactions();
    return this.clarificationDraftStore.getCategorySelectionDraft(ticketId);
  }

  public getAllPendingCategorySelectionDrafts(): PendingCategorySelectionDraft[] {
    this.purgeExpiredTransactions();
    return this.clarificationDraftStore.getAllCategorySelectionDrafts();
  }

  public getLatestPendingCategorySelectionDraft(
    channel: SupportedMessengerChannel,
    chatIdentifier: string,
    senderIdentifier: string
  ): PendingCategorySelectionDraft | undefined {
    this.purgeExpiredTransactions();
    return this.clarificationDraftStore.getLatestCategorySelectionDraft(
      channel,
      chatIdentifier,
      senderIdentifier
    );
  }

  public claimPendingCategorySelectionDraft(ticketId: number): PendingCategorySelectionDraft | undefined {
    this.purgeExpiredTransactions();
    const draft = this.clarificationDraftStore.getCategorySelectionDraft(ticketId);
    if (!draft || this.dispatchStateMap.get(ticketId) !== TicketDispatchState.Pending) {
      return undefined;
    }

    this.dispatchStateMap.set(ticketId, TicketDispatchState.Processing);
    this.saveToStorage();
    return draft;
  }

  public releaseProcessingCategorySelectionDraft(ticketId: number): void {
    if (
      this.clarificationDraftStore.hasCategorySelectionDraft(ticketId) &&
      this.dispatchStateMap.get(ticketId) === TicketDispatchState.Processing
    ) {
      this.dispatchStateMap.set(ticketId, TicketDispatchState.Pending);
      this.saveToStorage();
    }
  }

  public updatePendingCategorySelectionDraft(
    ticketId: number,
    update: CategorySelectionDraftUpdate
  ): PendingCategorySelectionDraft | undefined {
    const updatedDraft = this.clarificationDraftStore.updateCategorySelectionDraft(ticketId, update);
    if (updatedDraft) {
      this.saveToStorage();
    }
    return updatedDraft;
  }

  public markPendingCategorySelectionDraftUnknown(ticketId: number): void {
    if (this.clarificationDraftStore.hasCategorySelectionDraft(ticketId)) {
      this.dispatchStateMap.set(ticketId, TicketDispatchState.Unknown);
      this.saveToStorage();
    }
  }

  public getPendingCategorySelectionDraftState(
    ticketId: number
  ): PendingTransactionDispatchState | undefined {
    this.purgeExpiredTransactions();
    if (!this.clarificationDraftStore.hasCategorySelectionDraft(ticketId)) {
      return undefined;
    }
    return this.dispatchStateMap.get(ticketId);
  }

  public hasPendingCategorySelectionDrafts(
    channel?: SupportedMessengerChannel,
    chatIdentifier?: string,
    senderIdentifier?: string
  ): boolean {
    this.purgeExpiredTransactions();
    return this.clarificationDraftStore.hasCategorySelectionDrafts(
      channel,
      chatIdentifier,
      senderIdentifier
    );
  }

  public resolvePendingCategorySelectionDraft(
    ticketId: number
  ): PendingCategorySelectionDraft | undefined {
    const draft = this.clarificationDraftStore.getCategorySelectionDraft(ticketId);
    if (draft) {
      this.recentlyResolvedTicketIds.set(ticketId, Date.now());
      this.removeTicketMetadata(ticketId);
    }
    return draft;
  }

  public rejectPendingCategorySelectionDraft(
    ticketId: number
  ): PendingCategorySelectionDraft | undefined {
    const draft = this.clarificationDraftStore.getCategorySelectionDraft(ticketId);
    if (!draft || this.dispatchStateMap.get(ticketId) !== TicketDispatchState.Pending) {
      return undefined;
    }

    this.removeTicketMetadata(ticketId);
    return draft;
  }

  /**
   * Retrieves a pending transaction by its ticket ID.
   * This includes PROCESSING and UNKNOWN tickets for inspection/status reporting.
   */
  public getPendingTransaction(ticketId: number): PendingTransactionItem | undefined {
    this.purgeExpiredTransactions();
    return this.pendingTransactionMap.get(ticketId);
  }

  public getPendingAccountSelectionDraft(ticketId: number): PendingAccountSelectionDraft | undefined {
    this.purgeExpiredTransactions();
    return this.clarificationDraftStore.getAccountSelectionDraft(ticketId);
  }

  /**
   * Retrieves all currently active pending transactions regardless of dispatch state.
   */
  public getAllPendingTransactions(): PendingTransactionItem[] {
    this.purgeExpiredTransactions();
    return Array.from(this.pendingTransactionMap.values());
  }

  public getAllPendingAccountSelectionDrafts(): PendingAccountSelectionDraft[] {
    this.purgeExpiredTransactions();
    return this.clarificationDraftStore.getAllAccountSelectionDrafts();
  }

  /**
   * Retrieves the most recently created pending transaction.
   */
  public getLatestPendingTransaction(): PendingTransactionItem | undefined {
    this.purgeExpiredTransactions();
    const items = Array.from(this.pendingTransactionMap.values());
    if (items.length === 0) {
      return undefined;
    }
    return items[items.length - 1];
  }

  /**
   * Retrieves the oldest created pending transaction with PENDING status (FIFO).
   */
  public getOldestPendingTransaction(): PendingTransactionItem | undefined {
    this.purgeExpiredTransactions();
    for (const [ticketId, item] of this.pendingTransactionMap.entries()) {
      if (this.dispatchStateMap.get(ticketId) === TicketDispatchState.Pending) {
        return item;
      }
    }
    return undefined;
  }

  public getLatestPendingAccountSelectionDraft(
    channel: SupportedMessengerChannel,
    chatIdentifier: string,
    senderIdentifier: string
  ): PendingAccountSelectionDraft | undefined {
    this.purgeExpiredTransactions();
    return this.clarificationDraftStore.getLatestAccountSelectionDraft(
      channel,
      chatIdentifier,
      senderIdentifier
    );
  }

  /**
   * Atomically claims one PENDING ticket before external I/O.
   * A second concurrent confirmation cannot claim the same ticket.
   */
  public claimPendingTransaction(ticketId: number): PendingTransactionItem | undefined {
    this.purgeExpiredTransactions();
    const item = this.pendingTransactionMap.get(ticketId);
    if (!item || this.dispatchStateMap.get(ticketId) !== TicketDispatchState.Pending) {
      return undefined;
    }

    this.dispatchStateMap.set(ticketId, TicketDispatchState.Processing);
    this.saveToStorage();
    return item;
  }

  public claimPendingAccountSelectionDraft(ticketId: number): PendingAccountSelectionDraft | undefined {
    this.purgeExpiredTransactions();
    const draft = this.clarificationDraftStore.getAccountSelectionDraft(ticketId);
    if (!draft || this.dispatchStateMap.get(ticketId) !== TicketDispatchState.Pending) {
      return undefined;
    }

    this.dispatchStateMap.set(ticketId, TicketDispatchState.Processing);
    this.saveToStorage();
    return draft;
  }

  /**
   * Atomically claims all currently PENDING tickets.
   */
  public claimAllPendingTransactions(): PendingTransactionItem[] {
    this.purgeExpiredTransactions();
    const claimedItems: PendingTransactionItem[] = [];

    for (const [ticketId, item] of this.pendingTransactionMap.entries()) {
      if (this.dispatchStateMap.get(ticketId) === TicketDispatchState.Pending) {
        this.dispatchStateMap.set(ticketId, TicketDispatchState.Processing);
        claimedItems.push(item);
      }
    }

    if (claimedItems.length > 0) {
      this.saveToStorage();
    }

    return claimedItems;
  }

  /**
   * Atomically claims the newest PENDING ticket.
   */
  public claimLatestPendingTransaction(): PendingTransactionItem | undefined {
    this.purgeExpiredTransactions();
    const entries = Array.from(this.pendingTransactionMap.entries());

    for (let index = entries.length - 1; index >= 0; index--) {
      const [ticketId, item] = entries[index];
      if (this.dispatchStateMap.get(ticketId) === TicketDispatchState.Pending) {
        this.dispatchStateMap.set(ticketId, TicketDispatchState.Processing);
        this.saveToStorage();
        return item;
      }
    }

    return undefined;
  }

  /**
   * Atomically claims the oldest PENDING ticket (FIFO).
   * Used for bare confirmations ('Ya' / 'Catat') so sequential confirmations
   * process chronologically without race collisions.
   */
  public claimOldestPendingTransaction(): PendingTransactionItem | undefined {
    this.purgeExpiredTransactions();
    for (const [ticketId, item] of this.pendingTransactionMap.entries()) {
      if (this.dispatchStateMap.get(ticketId) === TicketDispatchState.Pending) {
        this.dispatchStateMap.set(ticketId, TicketDispatchState.Processing);
        this.saveToStorage();
        return item;
      }
    }

    return undefined;
  }

  /**
   * Returns a PROCESSING ticket to PENDING after a definitive non-commit failure.
   */
  public releaseProcessingTransaction(ticketId: number): void {
    if (
      this.pendingTransactionMap.has(ticketId) &&
      this.dispatchStateMap.get(ticketId) === TicketDispatchState.Processing
    ) {
      this.dispatchStateMap.set(ticketId, TicketDispatchState.Pending);
      this.saveToStorage();
    }
  }

  public releaseProcessingAccountSelectionDraft(ticketId: number): void {
    if (
      this.clarificationDraftStore.hasAccountSelectionDraft(ticketId) &&
      this.dispatchStateMap.get(ticketId) === TicketDispatchState.Processing
    ) {
      this.dispatchStateMap.set(ticketId, TicketDispatchState.Pending);
      this.saveToStorage();
    }
  }

  public updatePendingAccountSelectionDraft(
    ticketId: number,
    update: AccountSelectionDraftUpdate
  ): PendingAccountSelectionDraft | undefined {
    const updatedDraft = this.clarificationDraftStore.updateAccountSelectionDraft(ticketId, update);
    if (updatedDraft) {
      this.saveToStorage();
    }
    return updatedDraft;
  }

  /**
   * Enriches or updates an existing PENDING transaction with additional multi-source evidence
   * (e.g. merging bank debit with merchant itemized receipt) without altering its ticket ID or lifecycle.
   */
  public enrichPendingTransaction(
    ticketId: number,
    update: Partial<PendingTransactionItem>
  ): PendingTransactionItem | undefined {
    const existingItem = this.pendingTransactionMap.get(ticketId);
    if (!existingItem || this.dispatchStateMap.get(ticketId) !== TicketDispatchState.Pending) {
      return undefined;
    }

    const mergedReferenceNumbers = Array.from(
      new Set([
        ...(existingItem.referenceNumbers || []),
        ...(existingItem.referenceNumber ? [existingItem.referenceNumber] : []),
        ...(update.referenceNumbers || []),
        ...(update.referenceNumber ? [update.referenceNumber] : []),
      ])
    ).filter(Boolean);

    const mergedEvidenceSources = Array.from(
      new Set([
        ...(existingItem.evidenceSources || []),
        ...(update.evidenceSources || []),
      ])
    ).filter(Boolean);

    const updatedItem: PendingTransactionItem = {
      ...existingItem,
      ...update,
      ticketId: existingItem.ticketId,
      createdAt: existingItem.createdAt,
      expiresAt: existingItem.expiresAt,
      isBankSyncedAccount: update.isBankSyncedAccount ?? existingItem.isBankSyncedAccount,
      clarificationPrompt: update.clarificationPrompt ?? existingItem.clarificationPrompt,
      referenceNumbers: mergedReferenceNumbers.length > 0 ? mergedReferenceNumbers : undefined,
      referenceNumber: update.referenceNumber || existingItem.referenceNumber || mergedReferenceNumbers[0],
      evidenceSources: mergedEvidenceSources.length > 0 ? mergedEvidenceSources : undefined,
    };

    this.pendingTransactionMap.set(ticketId, updatedItem);
    this.saveToStorage();
    return updatedItem;
  }

  /**
   * Updates or associates outbound broadcast notification message IDs with a pending ticket.
   */
  public updateNotificationMessageIds(
    ticketId: number,
    messageIds: Record<string, string>
  ): void {
    const existingItem = this.pendingTransactionMap.get(ticketId);
    if (!existingItem) {
      return;
    }

    existingItem.notificationMessageIds = {
      ...(existingItem.notificationMessageIds || {}),
      ...messageIds,
    };
    this.saveToStorage();
  }


  /**
   * Marks a ticket UNKNOWN when the server-side commit outcome cannot be determined safely.
   * UNKNOWN tickets are intentionally not claimable for automatic retry.
   */
  public markPendingTransactionUnknown(ticketId: number): void {
    if (this.pendingTransactionMap.has(ticketId)) {
      this.dispatchStateMap.set(ticketId, TicketDispatchState.Unknown);
      this.saveToStorage();
    }
  }

  public markPendingAccountSelectionDraftUnknown(ticketId: number): void {
    if (this.clarificationDraftStore.hasAccountSelectionDraft(ticketId)) {
      this.dispatchStateMap.set(ticketId, TicketDispatchState.Unknown);
      this.saveToStorage();
    }
  }

  /**
   * Reopens an UNKNOWN transaction or draft as PENDING after conservative reconciliation.
   * Never triggers an automatic write.
   */
  public reopenUnknownTransactionAsPending(ticketId: number): boolean {
    if (
      this.pendingTransactionMap.has(ticketId) &&
      this.dispatchStateMap.get(ticketId) === TicketDispatchState.Unknown
    ) {
      this.dispatchStateMap.set(ticketId, TicketDispatchState.Pending);
      this.saveToStorage();
      return true;
    }

    if (
      this.clarificationDraftStore.hasAccountSelectionDraft(ticketId) &&
      this.dispatchStateMap.get(ticketId) === TicketDispatchState.Unknown
    ) {
      this.dispatchStateMap.set(ticketId, TicketDispatchState.Pending);
      this.saveToStorage();
      return true;
    }
    if (
      this.clarificationDraftStore.hasCategorySelectionDraft(ticketId) &&
      this.dispatchStateMap.get(ticketId) === TicketDispatchState.Unknown
    ) {
      this.dispatchStateMap.set(ticketId, TicketDispatchState.Pending);
      this.saveToStorage();
      return true;
    }

    return false;
  }

  public getUncertainTransactions(): PendingTransactionItem[] {
    this.purgeExpiredTransactions();
    return Array.from(this.pendingTransactionMap.values()).filter(
      item => this.dispatchStateMap.get(item.ticketId) === TicketDispatchState.Unknown
    );
  }

  public getUncertainAccountSelectionDrafts(): PendingAccountSelectionDraft[] {
    this.purgeExpiredTransactions();
    return this.clarificationDraftStore.getAllAccountSelectionDrafts().filter(
      draft => this.dispatchStateMap.get(draft.ticketId) === TicketDispatchState.Unknown
    );
  }

  public hasUncertainTransactions(): boolean {
    this.purgeExpiredTransactions();
    return (
      this.getUncertainTransactions().length > 0 ||
      this.getUncertainAccountSelectionDrafts().length > 0
    );
  }

  public getPendingTransactionState(ticketId: number): PendingTransactionDispatchState | undefined {
    this.purgeExpiredTransactions();
    if (!this.pendingTransactionMap.has(ticketId)) {
      return undefined;
    }
    return this.dispatchStateMap.get(ticketId);
  }

  public getPendingAccountSelectionDraftState(
    ticketId: number
  ): PendingTransactionDispatchState | undefined {
    this.purgeExpiredTransactions();
    if (!this.clarificationDraftStore.hasAccountSelectionDraft(ticketId)) {
      return undefined;
    }
    return this.dispatchStateMap.get(ticketId);
  }

  /**
   * Checks if there are any active pending transactions in any dispatch state.
   */
  public hasPendingTransactions(): boolean {
    this.purgeExpiredTransactions();
    return this.pendingTransactionMap.size > 0;
  }

  public hasPendingAccountSelectionDrafts(
    channel?: SupportedMessengerChannel,
    chatIdentifier?: string,
    senderIdentifier?: string
  ): boolean {
    this.purgeExpiredTransactions();
    return this.clarificationDraftStore.hasAccountSelectionDrafts(
      channel,
      chatIdentifier,
      senderIdentifier
    );
  }

  /**
   * Resolves (confirms and removes) a pending transaction by its ticket ID.
   */
  public resolvePendingTransaction(ticketId: number): PendingTransactionItem | undefined {
    const item = this.pendingTransactionMap.get(ticketId);
    if (item) {
      this.recentlyResolvedTicketIds.set(ticketId, Date.now());
      if (item.notificationMessageIds) {
        for (const msgId of Object.values(item.notificationMessageIds)) {
          this.recentlyResolvedMessageIds.set(msgId, ticketId);
        }
      }
      this.removeTicketMetadata(ticketId);
    }
    return item;
  }

  public resolvePendingAccountSelectionDraft(
    ticketId: number
  ): PendingAccountSelectionDraft | undefined {
    const draft = this.clarificationDraftStore.getAccountSelectionDraft(ticketId);
    if (draft) {
      this.recentlyResolvedTicketIds.set(ticketId, Date.now());
      this.removeTicketMetadata(ticketId);
    }
    return draft;
  }

  /**
   * Resolves (confirms and removes) all currently pending transactions.
   */
  public resolveAllPendingTransactions(): PendingTransactionItem[] {
    const items = Array.from(this.pendingTransactionMap.values());
    const now = Date.now();
    for (const ticketId of this.pendingTransactionMap.keys()) {
      this.recentlyResolvedTicketIds.set(ticketId, now);
      this.removeTicketMetadata(ticketId, false);
    }
    if (items.length > 0) {
      this.saveToStorage();
    }
    return items;
  }

  /**
   * Rejects a PENDING transaction. PROCESSING and UNKNOWN tickets are preserved.
   */
  public rejectPendingTransaction(ticketId: number): PendingTransactionItem | undefined {
    const item = this.pendingTransactionMap.get(ticketId);
    if (!item || this.dispatchStateMap.get(ticketId) !== TicketDispatchState.Pending) {
      return undefined;
    }

    this.recentlyResolvedTicketIds.set(ticketId, Date.now());
    if (item.notificationMessageIds) {
      for (const msgId of Object.values(item.notificationMessageIds)) {
        this.recentlyResolvedMessageIds.set(msgId, ticketId);
      }
    }
    this.removeTicketMetadata(ticketId);
    return item;
  }

  public rejectPendingAccountSelectionDraft(
    ticketId: number
  ): PendingAccountSelectionDraft | undefined {
    const draft = this.clarificationDraftStore.getAccountSelectionDraft(ticketId);
    if (!draft || this.dispatchStateMap.get(ticketId) !== TicketDispatchState.Pending) {
      return undefined;
    }

    this.removeTicketMetadata(ticketId);
    return draft;
  }

  /**
   * Rejects all PENDING transactions while preserving PROCESSING and UNKNOWN tickets.
   */
  public rejectAllPendingTransactions(): PendingTransactionItem[] {
    const rejectedItems: PendingTransactionItem[] = [];

    for (const [ticketId, item] of Array.from(this.pendingTransactionMap.entries())) {
      if (this.dispatchStateMap.get(ticketId) === TicketDispatchState.Pending) {
        rejectedItems.push(item);
        this.removeTicketMetadata(ticketId, false);
      }
    }

    if (rejectedItems.length > 0) {
      this.saveToStorage();
    }

    return rejectedItems;
  }

  /**
   * Removes expired PENDING tickets. PROCESSING/UNKNOWN tickets are retained so uncertain
   * dispatch outcomes never disappear silently before they can be reconciled.
   */
  public purgeExpiredTransactions(): void {
    const currentTime = Date.now();
    let hasChanges = false;
    for (const [ticketId, item] of this.pendingTransactionMap.entries()) {
      if (
        item.expiresAt.getTime() < currentTime &&
        this.dispatchStateMap.get(ticketId) === TicketDispatchState.Pending
      ) {
        this.removeTicketMetadata(ticketId, false);
        hasChanges = true;
      }
    }

    for (const draft of this.clarificationDraftStore.getAllAccountSelectionDrafts()) {
      const ticketId = draft.ticketId;
      if (
        draft.expiresAt.getTime() < currentTime &&
        this.dispatchStateMap.get(ticketId) === TicketDispatchState.Pending
      ) {
        this.removeTicketMetadata(ticketId, false);
        hasChanges = true;
      }
    }
    for (const draft of this.clarificationDraftStore.getAllCategorySelectionDrafts()) {
      const ticketId = draft.ticketId;
      if (
        draft.expiresAt.getTime() < currentTime &&
        this.dispatchStateMap.get(ticketId) === TicketDispatchState.Pending
      ) {
        this.removeTicketMetadata(ticketId, false);
        hasChanges = true;
      }
    }

    for (const [ticketId, timestamp] of this.recentlyResolvedTicketIds.entries()) {
      if (currentTime - timestamp > this.recentResolvedTtlMilliseconds) {
        this.recentlyResolvedTicketIds.delete(ticketId);
        for (const [msgId, tid] of this.recentlyResolvedMessageIds.entries()) {
          if (tid === ticketId) {
            this.recentlyResolvedMessageIds.delete(msgId);
          }
        }
        hasChanges = true;
      }
    }

    if (hasChanges) {
      this.saveToStorage();
    }
  }

  public isTicketProcessing(ticketId: number): boolean {
    return this.dispatchStateMap.get(ticketId) === TicketDispatchState.Processing;
  }

  public wasTicketRecentlyResolved(ticketId: number): boolean {
    this.purgeExpiredTransactions();
    return this.recentlyResolvedTicketIds.has(ticketId);
  }

  public getRecentlyResolvedTicketIdByMessageId(messageId: string): number | undefined {
    this.purgeExpiredTransactions();
    return this.recentlyResolvedMessageIds.get(messageId);
  }

  public getNextTicketSequentialId(): number {
    return this.nextTicketSequentialId;
  }

  private removeTicketMetadata(ticketId: number, shouldSave: boolean = true): void {
    this.pendingTransactionMap.delete(ticketId);
    this.clarificationDraftStore.deleteDraft(ticketId);
    this.dispatchStateMap.delete(ticketId);

    if (this.pendingTransactionMap.size === 0 && this.clarificationDraftStore.accountDraftCount === 0 && this.clarificationDraftStore.categoryDraftCount === 0) {
      this.nextTicketSequentialId = 1;
    }

    if (shouldSave) {
      this.saveToStorage();
    }
  }

  private loadFromStorage(): void {
    if (!this.storageFilePath) {
      return;
    }

    const loadedState = loadPendingSnapshotFromDisk(
      this.storageFilePath,
      this.defaultTimeToLiveMilliseconds
    );
    if (!loadedState) {
      return;
    }

    for (const [ticketId, item] of loadedState.pendingTransactionMap) {
      this.pendingTransactionMap.set(ticketId, item);
    }
    this.clarificationDraftStore.restoreFromSnapshot(
      loadedState.pendingAccountSelectionDraftMap,
      loadedState.pendingCategorySelectionDraftMap
    );
    for (const [ticketId, state] of loadedState.dispatchStateMap) {
      this.dispatchStateMap.set(ticketId, state);
    }
    for (const [ticketId, timestamp] of loadedState.recentlyResolvedTicketIds) {
      this.recentlyResolvedTicketIds.set(ticketId, timestamp);
    }
    if (loadedState.partialRecovery) {
      return;
    }
    this.nextTicketSequentialId = loadedState.nextTicketSequentialId;

    this.purgeExpiredTransactions();

    applicationLogger.info(
      `Restored ${this.pendingTransactionMap.size} pending transaction(s), ${this.clarificationDraftStore.accountDraftCount} account draft(s), and ${this.clarificationDraftStore.categoryDraftCount} category draft(s) from '${this.storageFilePath}'.`
    );
  }

  private saveToStorage(): void {
    if (!this.storageFilePath) {
      return;
    }

    const snapshot: PendingTransactionStorageSnapshot = {
      version: 1,
      nextTicketSequentialId: this.nextTicketSequentialId,
      pendingTransactions: Array.from(this.pendingTransactionMap.values()),
      pendingAccountSelectionDrafts: this.clarificationDraftStore.getAllAccountSelectionDrafts(),
      pendingCategorySelectionDrafts: this.clarificationDraftStore.getAllCategorySelectionDrafts(),
      dispatchStates: Array.from(this.dispatchStateMap.entries()),
      recentlyResolvedTicketIds: Array.from(this.recentlyResolvedTicketIds.entries()),
    };

    savePendingSnapshotToDisk(this.storageFilePath, snapshot);
  }
}
