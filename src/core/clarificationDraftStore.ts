import type { SupportedMessengerChannel } from '../gateway/index.js';
import type {
  AccountSelectionDraftUpdate,
  CategorySelectionDraftUpdate,
  PendingAccountSelectionDraft,
  PendingCategorySelectionDraft,
} from './pendingTypes.js';

/**
 * Stores interactive account/category clarification drafts and answers
 * lookups and updates against them. Ticket allocation, dispatch state, TTL
 * purge, and persistence stay with `PendingTransactionService`, which owns
 * this store as a collaborator.
 */
export class ClarificationDraftStore {
  private readonly pendingAccountSelectionDraftMap: Map<number, PendingAccountSelectionDraft> =
    new Map();
  private readonly pendingCategorySelectionDraftMap: Map<number, PendingCategorySelectionDraft> =
    new Map();

  public get accountDraftCount(): number {
    return this.pendingAccountSelectionDraftMap.size;
  }

  public get categoryDraftCount(): number {
    return this.pendingCategorySelectionDraftMap.size;
  }

  public get totalDraftCount(): number {
    return this.accountDraftCount + this.categoryDraftCount;
  }

  public addAccountSelectionDraft(draft: PendingAccountSelectionDraft): void {
    this.pendingAccountSelectionDraftMap.set(draft.ticketId, draft);
  }

  public addCategorySelectionDraft(draft: PendingCategorySelectionDraft): void {
    this.pendingCategorySelectionDraftMap.set(draft.ticketId, draft);
  }

  public getAccountSelectionDraft(
    ticketId: number
  ): PendingAccountSelectionDraft | undefined {
    return this.pendingAccountSelectionDraftMap.get(ticketId);
  }

  public getCategorySelectionDraft(
    ticketId: number
  ): PendingCategorySelectionDraft | undefined {
    return this.pendingCategorySelectionDraftMap.get(ticketId);
  }

  public hasAccountSelectionDraft(ticketId: number): boolean {
    return this.pendingAccountSelectionDraftMap.has(ticketId);
  }

  public hasCategorySelectionDraft(ticketId: number): boolean {
    return this.pendingCategorySelectionDraftMap.has(ticketId);
  }

  public getAllAccountSelectionDrafts(): PendingAccountSelectionDraft[] {
    return Array.from(this.pendingAccountSelectionDraftMap.values());
  }

  public getAllCategorySelectionDrafts(): PendingCategorySelectionDraft[] {
    return Array.from(this.pendingCategorySelectionDraftMap.values());
  }

  public getLatestAccountSelectionDraft(
    channel: SupportedMessengerChannel,
    chatIdentifier: string,
    senderIdentifier: string
  ): PendingAccountSelectionDraft | undefined {
    const drafts = Array.from(this.pendingAccountSelectionDraftMap.values());

    for (let index = drafts.length - 1; index >= 0; index--) {
      const draft = drafts[index];
      if (
        draft.channel === channel &&
        draft.chatIdentifier === chatIdentifier &&
        draft.senderIdentifier === senderIdentifier
      ) {
        return draft;
      }
    }

    return undefined;
  }

  public getLatestCategorySelectionDraft(
    channel: SupportedMessengerChannel,
    chatIdentifier: string,
    senderIdentifier: string
  ): PendingCategorySelectionDraft | undefined {
    const drafts = Array.from(this.pendingCategorySelectionDraftMap.values());

    for (let index = drafts.length - 1; index >= 0; index--) {
      const draft = drafts[index];
      if (
        draft.channel === channel &&
        draft.chatIdentifier === chatIdentifier &&
        draft.senderIdentifier === senderIdentifier
      ) {
        return draft;
      }
    }

    return undefined;
  }

  public updateAccountSelectionDraft(
    ticketId: number,
    update: AccountSelectionDraftUpdate
  ): PendingAccountSelectionDraft | undefined {
    const draft = this.pendingAccountSelectionDraftMap.get(ticketId);
    if (!draft) {
      return undefined;
    }

    const updatedDraft: PendingAccountSelectionDraft = {
      ...draft,
      ...update,
      records: update.records
        ? update.records.map(record => ({ ...record }))
        : draft.records,
      candidateAccounts: update.candidateAccounts
        ? update.candidateAccounts.map(candidate => ({ ...candidate }))
        : draft.candidateAccounts,
    };

    this.pendingAccountSelectionDraftMap.set(ticketId, updatedDraft);
    return updatedDraft;
  }

  public updateCategorySelectionDraft(
    ticketId: number,
    update: CategorySelectionDraftUpdate
  ): PendingCategorySelectionDraft | undefined {
    const draft = this.pendingCategorySelectionDraftMap.get(ticketId);
    if (!draft) {
      return undefined;
    }

    const updatedDraft: PendingCategorySelectionDraft = {
      ...draft,
      ...update,
      records: update.records
        ? update.records.map(record => ({ ...record }))
        : draft.records,
      candidateCategories: update.candidateCategories
        ? update.candidateCategories.map(candidate => ({ ...candidate }))
        : draft.candidateCategories,
    };

    this.pendingCategorySelectionDraftMap.set(ticketId, updatedDraft);
    return updatedDraft;
  }

  public hasAccountSelectionDrafts(
    channel?: SupportedMessengerChannel,
    chatIdentifier?: string,
    senderIdentifier?: string
  ): boolean {
    if (!channel || !chatIdentifier || !senderIdentifier) {
      return this.pendingAccountSelectionDraftMap.size > 0;
    }

    return Array.from(this.pendingAccountSelectionDraftMap.values()).some(draft =>
      draft.channel === channel &&
      draft.chatIdentifier === chatIdentifier &&
      draft.senderIdentifier === senderIdentifier
    );
  }

  public hasCategorySelectionDrafts(
    channel?: SupportedMessengerChannel,
    chatIdentifier?: string,
    senderIdentifier?: string
  ): boolean {
    if (!channel || !chatIdentifier || !senderIdentifier) {
      return this.pendingCategorySelectionDraftMap.size > 0;
    }

    return Array.from(this.pendingCategorySelectionDraftMap.values()).some(draft =>
      draft.channel === channel &&
      draft.chatIdentifier === chatIdentifier &&
      draft.senderIdentifier === senderIdentifier
    );
  }

  /**
   * Removes any draft held under `ticketId` from both draft maps.
   */
  public deleteDraft(ticketId: number): void {
    this.pendingAccountSelectionDraftMap.delete(ticketId);
    this.pendingCategorySelectionDraftMap.delete(ticketId);
  }

  /**
   * Adopts draft maps recovered from a storage snapshot.
   */
  public restoreFromSnapshot(
    accountDrafts: Map<number, PendingAccountSelectionDraft>,
    categoryDrafts: Map<number, PendingCategorySelectionDraft>
  ): void {
    this.pendingAccountSelectionDraftMap.clear();
    for (const [ticketId, draft] of accountDrafts) {
      this.pendingAccountSelectionDraftMap.set(ticketId, draft);
    }
    this.pendingCategorySelectionDraftMap.clear();
    for (const [ticketId, draft] of categoryDrafts) {
      this.pendingCategorySelectionDraftMap.set(ticketId, draft);
    }
  }
}
