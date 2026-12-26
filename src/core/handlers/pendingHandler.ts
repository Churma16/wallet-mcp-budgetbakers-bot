import { PendingTransactionService, PendingTransactionItem, buildRecordsForPendingItem } from '../pending.js';
import {
  WalletMcpClientService,
  WalletCacheService,
  WalletMcpRequestError,
  isWalletMcpDefinitiveFailure,
  isWalletMcpDispatchOutcomeUnknown,
  TransactionMessageStore,
  EnrichmentPoolService,
  isEligibleForEnrichmentPool,
} from '../../wallet/index.js';
import { MessagingGatewayService, IncomingUserMessageEvent } from '../../gateway/index.js';
import { EmailListenerService } from '../../email/index.js';
import {
  PendingConfirmationIntent,
  ReconciliationIntent,
  resolveSemanticAccountHint,
} from '../../brain/index.js';
import type { CreateRecordInputPayload } from '../../wallet/index.js';
import {
  formatPendingConfirmationSuccess,
  formatBulkPendingConfirmationSuccess,
  formatPendingCancellationMessage,
} from '../../wallet/formatters/humanResponseFormatter.js';
import { normalizeTransactionText } from '../../lib/textCasing.js';
import { getDictionary } from '../../i18n/index.js';
import { SupportedLanguage } from '../../i18n/types.js';
import { InboundReferenceRegistry } from '../referenceRegistry.js';
import {
  buildItemViewModelFromPendingItem,
  buildTransactionAttentionSummary,
} from '../../wallet/formatters/transactionStatusViewModel.js';
import {
  formatUncertainOutcomeResponse,
  formatReconciliationRecordedResponse,
  formatReconciliationAbsentResponse,
  formatReconciliationNotFoundResponse,
  formatReconciliationAmbiguousResponse,
} from '../../wallet/formatters/transactionStatusFormatter.js';
import { formatAccountSelectionPrompt } from '../../brain/clarification/accountClarificationFormatter.js';
import { inferCategoryFromText, FinancialAiProvider } from '../../brain/index.js';
import { isAutoCategoryToken } from '../../wallet/records/recordEditParser.js';
import type { CategoryContextService } from '../../brain/category/categoryContext.js';
import { applicationLogger } from '../../lib/logger.js';
import { recordTransactionMetrics } from '../../observability/index.js';

/**
 * Processes confirmation, rejection, and explicit reconciliation commands
 * for transactions held in the pending queue awaiting user approval.
 */
export class PendingActionHandler {
  constructor(
    private readonly pendingTransactionManager: PendingTransactionService,
    private readonly walletMcpClient: WalletMcpClientService,
    private readonly messagingGateway: MessagingGatewayService,
    private readonly emailListenerServiceGetter: () => EmailListenerService | null,
    private readonly walletCacheService?: WalletCacheService,
    private readonly transactionMessageStore?: TransactionMessageStore,
    private readonly categoryContextService?: CategoryContextService,
    private readonly financialAiProvider?: FinancialAiProvider,
    private readonly enrichmentPoolService?: EnrichmentPoolService
  ) {}

  /**
   * Handles user's confirmation or rejection intent for pending transactions.
   */
  public async handlePendingAction(
    event: IncomingUserMessageEvent,
    confirmationIntent: PendingConfirmationIntent,
    processingStartTimestamp: number
  ): Promise<boolean> {
    if (confirmationIntent.actionType === 'CONFIRM') {
      return await this.handleConfirmAction(event, confirmationIntent, processingStartTimestamp);
    }

    if (confirmationIntent.actionType === 'REJECT') {
      return await this.handleRejectAction(event, confirmationIntent, processingStartTimestamp);
    }

    return false;
  }

  private async handleConfirmAction(
    event: IncomingUserMessageEvent,
    confirmationIntent: PendingConfirmationIntent,
    processingStartTimestamp: number
  ): Promise<boolean> {
    const itemsToRecord = this.claimTargetTransactions(confirmationIntent);

    if (itemsToRecord.length === 0) {
      const outcomeMessage = this.formatConfirmFailureOutcomeMessage(confirmationIntent);
      await this.messagingGateway.sendMessage(
        event.channel,
        event.chatIdentifier,
        outcomeMessage
      );
      return true;
    }

    const activeEmailListener = this.emailListenerServiceGetter();
    const successfulTickets: number[] = [];
    const retryableFailedTickets: number[] = [];
    const uncertainTickets: number[] = [];

    // Apply inline custom overrides (category, note, tags) if provided
    let effectiveCustomNote = confirmationIntent.customNote;
    let effectiveCustomTags = confirmationIntent.customTags;

    let resolvedAsTransfer = false;
    if (
      this.walletCacheService &&
      confirmationIntent.transferSourceAccountHint &&
      confirmationIntent.transferDestinationAccountHint
    ) {
      const cachedAccounts = this.walletCacheService.getAccounts();
      const sourceResolution = resolveSemanticAccountHint(
        confirmationIntent.transferSourceAccountHint,
        cachedAccounts
      );
      const destResolution = resolveSemanticAccountHint(
        confirmationIntent.transferDestinationAccountHint,
        cachedAccounts
      );
      if (
        sourceResolution.status === 'RESOLVED' &&
        destResolution.status === 'RESOLVED' &&
        sourceResolution.id !== destResolution.id
      ) {
        resolvedAsTransfer = true;
        effectiveCustomNote = undefined;
        for (const item of itemsToRecord) {
          item.transactionType = 'TRANSFER';
          item.matchedAccountId = sourceResolution.id;
          item.accountNameHint = sourceResolution.name;
          item.bankDisplayName = sourceResolution.name;
          item.matchedDestinationAccountId = destResolution.id;
          item.destinationAccountNameHint = destResolution.name;
          item.matchedCategoryId = undefined;
          item.matchedCategoryName = undefined;
          item.transfer = undefined;
          item.note = `Transfer ${sourceResolution.name} ke ${destResolution.name}`;
        }
      }
    }

    const isAutoCategoryRequested = Boolean(
      confirmationIntent.isAutoCategory ||
      isAutoCategoryToken(confirmationIntent.customCategoryHint)
    );

    if (
      !resolvedAsTransfer &&
      this.walletCacheService &&
      (isAutoCategoryRequested ||
        confirmationIntent.customCategoryId ||
        confirmationIntent.customCategoryHint ||
        confirmationIntent.rawCustomInput ||
        confirmationIntent.customNote)
    ) {
      const fetchCategories = async (forceRefresh: boolean = false) => {
        if (typeof this.walletCacheService!.getOrFetchCategories === 'function') {
          try {
            return await this.walletCacheService!.getOrFetchCategories(forceRefresh);
          } catch (err) {
            applicationLogger.warn(
              `Failed to ${forceRefresh ? 'refresh' : 'fetch'} categories in pending confirmation: ${
                err instanceof Error ? err.message : String(err)
              }`
            );
          }
        }
        return this.walletCacheService!.getCategories();
      };

      let categories = await fetchCategories();

      if (confirmationIntent.customCategoryId) {
        let directCat = categories.find(c => c.id === confirmationIntent.customCategoryId);
        if (!directCat && typeof this.walletCacheService.getOrFetchCategories === 'function') {
          categories = await fetchCategories(true);
          directCat = categories.find(c => c.id === confirmationIntent.customCategoryId);
        }
        if (directCat) {
          for (const item of itemsToRecord) {
            item.matchedCategoryId = directCat.id;
            item.matchedCategoryName = directCat.name;
          }
        }
      } else if (isAutoCategoryRequested) {
        const textToClassify = [
          effectiveCustomNote || confirmationIntent.customNote,
          confirmationIntent.counterParty || itemsToRecord[0]?.counterParty,
          itemsToRecord[0]?.note,
        ]
          .filter(Boolean)
          .join(' ');

        const autoCategory = await inferCategoryFromText(
          textToClassify,
          categories,
          this.financialAiProvider,
          this.categoryContextService?.getConfiguration().categoryRules
        );

        if (autoCategory) {
          for (const item of itemsToRecord) {
            item.matchedCategoryId = autoCategory.id;
            item.matchedCategoryName = autoCategory.name;
          }
        }
      } else {
        const normalize = (text: string) =>
          text.toLowerCase().replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();

        const candidateHints: string[] = [];

        // 1. Raw custom input stripped of leading # and punctuation: e.g. "#makan nafsu" -> "makan nafsu"
        if (confirmationIntent.rawCustomInput) {
          const cleanRaw = normalize(confirmationIntent.rawCustomInput.replace(/^#+/, ''));
          if (cleanRaw) candidateHints.push(cleanRaw);
        }

        // 2. Combined tag + note: e.g. tag "makan" + note "nafsu" -> "makan nafsu"
        if (confirmationIntent.customCategoryHint && confirmationIntent.customNote) {
          const combined = normalize(
            `${confirmationIntent.customCategoryHint} ${confirmationIntent.customNote}`
          );
          if (!candidateHints.includes(combined)) candidateHints.push(combined);
        }

        // 3. Normalized category hint alone: e.g. "makan-nafsu" -> "makan nafsu", or "makan"
        if (confirmationIntent.customCategoryHint) {
          const normalizedHint = normalize(confirmationIntent.customCategoryHint);
          if (!candidateHints.includes(normalizedHint)) candidateHints.push(normalizedHint);
        }

        // 4. Custom note alone (e.g. "Ya 2: Makan Nafsu")
        if (confirmationIntent.customNote) {
          const normalizedNote = normalize(confirmationIntent.customNote);
          if (!candidateHints.includes(normalizedNote)) candidateHints.push(normalizedNote);
        }

        const matchCategory = (categoryList: typeof categories) => {
          // Priority A: EXACT match across all categories
          let found: (typeof categoryList)[0] | undefined;
          for (const hint of candidateHints) {
            found = categoryList.find(c => normalize(c.name) === hint);
            if (found) break;
          }

          // Priority B: If hint matches a full word boundary in category name
          if (!found) {
            for (const hint of candidateHints) {
              const escaped = hint.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
              const wordRegex = new RegExp(`(^|\\s)${escaped}(\\s|$)`, 'i');

              // Check if any current item category already satisfies the word boundary hint
              const alreadySatisfiedCat = itemsToRecord
                .map(item => categoryList.find(c => c.id === item.matchedCategoryId))
                .find(cat => cat && wordRegex.test(normalize(cat.name)));

              if (alreadySatisfiedCat) {
                found = alreadySatisfiedCat;
                break;
              }

              found = categoryList.find(c => wordRegex.test(normalize(c.name)));
              if (found) break;
            }
          }

          // Priority C: Substring match only for explicit category hints (not generic notes)
          if (!found && confirmationIntent.customCategoryHint) {
            const hint = normalize(confirmationIntent.customCategoryHint);
            const alreadySatisfiedCat = itemsToRecord
              .map(item => categoryList.find(c => c.id === item.matchedCategoryId))
              .find(cat => cat && normalize(cat.name).includes(hint));

            if (alreadySatisfiedCat) {
              found = alreadySatisfiedCat;
            } else {
              found = categoryList.find(c => normalize(c.name).includes(hint));
            }
          }

          return found;
        };

        let matchedCat = matchCategory(categories);
        if (
          !matchedCat &&
          confirmationIntent.customCategoryHint &&
          typeof this.walletCacheService.getOrFetchCategories === 'function'
        ) {
          categories = await fetchCategories(true);
          matchedCat = matchCategory(categories);
        }

        if (matchedCat) {
          for (const item of itemsToRecord) {
            item.matchedCategoryId = matchedCat.id;
            item.matchedCategoryName = matchedCat.name;
          }

          // If the entire custom input or combination matched the category (e.g. "#makan nafsu" or "Makan Nafsu"),
          // do not overwrite the item's note with a severed fragment like "nafsu" or the category name itself
          if (confirmationIntent.rawCustomInput) {
            const cleanRaw = normalize(confirmationIntent.rawCustomInput.replace(/^#+/, ''));
            if (
              cleanRaw === normalize(matchedCat.name) ||
              (confirmationIntent.customCategoryHint &&
                confirmationIntent.customNote &&
                normalize(`${confirmationIntent.customCategoryHint} ${confirmationIntent.customNote}`) ===
                  normalize(matchedCat.name))
            ) {
              effectiveCustomNote = undefined;
              effectiveCustomTags = undefined;
            }
          }
        } else if (
          confirmationIntent.customCategoryHint &&
          /(?:^|\s)(?:c|cat|kategori|category):/i.test(confirmationIntent.rawCustomInput || '')
        ) {
          for (const item of itemsToRecord) {
            this.pendingTransactionManager.releaseProcessingTransaction(item.ticketId);
          }
          await this.messagingGateway.sendMessage(
            event.channel,
            event.chatIdentifier,
            getDictionary().errors.recordEditCategoryNotFound(confirmationIntent.customCategoryHint)
          );
          return true;
        }
      }
    }

    if (effectiveCustomNote) {
      const normalizedCustomNote = normalizeTransactionText(effectiveCustomNote) || effectiveCustomNote;
      for (const item of itemsToRecord) {
        item.note = normalizedCustomNote;
      }
    }

    if (effectiveCustomTags && effectiveCustomTags.length > 0) {
      for (const item of itemsToRecord) {
        item.labels = effectiveCustomTags;
      }
    }

    if (confirmationIntent.counterParty) {
      const normalizedCounterParty =
        normalizeTransactionText(confirmationIntent.counterParty) || confirmationIntent.counterParty;
      for (const item of itemsToRecord) {
        item.counterParty = normalizedCounterParty;
      }
    }

    if (confirmationIntent.targetAccountHint && this.walletCacheService) {
      const cachedAccounts = this.walletCacheService.getAccounts();
      const normalize = (text: string) =>
        text.toLowerCase().replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
      const hint = normalize(confirmationIntent.targetAccountHint);
      const matchedAccount =
        cachedAccounts.find(acc => normalize(acc.name) === hint) ||
        cachedAccounts.find(acc => normalize(acc.name).includes(hint));
      if (matchedAccount) {
        for (const item of itemsToRecord) {
          item.matchedAccountId = matchedAccount.id;
          item.accountNameHint = matchedAccount.name;
        }
      }
    }

    applicationLogger.info(`Processing ${itemsToRecord.length} claimed transaction(s) individually...`, { scope: 'mcp' });

    const createdRecordIds = new Map<number, string>();

    for (const item of itemsToRecord) {
      let recordsForThisTransaction: CreateRecordInputPayload[] = [];
      try {
        recordsForThisTransaction = buildRecordsForPendingItem(item, this.walletCacheService);
        applicationLogger.info(`[Ticket #${item.ticketId}] Submitting transaction...`, { scope: 'mcp' });
        const createResult = await this.walletMcpClient.createRecords(recordsForThisTransaction);
        recordTransactionMetrics({
          channel: event.channel,
          records: recordsForThisTransaction,
          status: 'synced',
          categories: this.walletCacheService?.getCategories(),
          accounts: this.walletCacheService?.getAccounts(),
        });
        const createdId = createResult?.results?.[0]?.id;
        if (createdId) {
          createdRecordIds.set(item.ticketId, createdId);

          if (
            this.enrichmentPoolService &&
            isEligibleForEnrichmentPool({
              counterParty: item.counterParty,
              categoryName: item.matchedCategoryName,
              categoryId: item.matchedCategoryId,
              note: item.note,
            })
          ) {
            this.enrichmentPoolService.addCandidate({
              recordId: createdId,
              accountId: item.matchedAccountId,
              accountName: item.bankDisplayName || item.accountNameHint,
              amount: item.amount,
              currency: item.currency,
              recordDate: item.recordDate,
              counterParty: item.counterParty,
              note: item.note,
              categoryId: item.matchedCategoryId,
              categoryName: item.matchedCategoryName,
              labels: item.labels,
              notificationMessageIds: item.notificationMessageIds,
              channel: event.channel,
              sourceType: item.sourceType,
              evidenceSources: item.evidenceSources || (item.sourceType ? [item.sourceType] : undefined),
              referenceNumbers:
                item.referenceNumbers ||
                (item.referenceNumber ? [item.referenceNumber] : undefined),
            });
          }
        }

        const allRefs = Array.from(
          new Set([
            ...(item.referenceNumbers || []),
            ...(item.referenceNumber ? [item.referenceNumber] : []),
          ])
        ).filter(Boolean);

        if (createdId && allRefs.length > 0) {
          InboundReferenceRegistry.getInstance().recordReferences(allRefs, {
            recordId: createdId,
            amount: item.amount,
            currency: item.currency,
            accountId: item.matchedAccountId,
            source: item.sourceType === 'PUSH_NOTIFICATION' ? 'push' : 'email',
          });
        }

        if (activeEmailListener) {
          if (allRefs.length > 0) {
            for (const ref of allRefs) {
              activeEmailListener.recordProcessedTransaction(undefined, ref);
            }
          } else {
            activeEmailListener.recordProcessedTransaction(undefined, item.referenceNumber);
          }
        }

        this.pendingTransactionManager.resolvePendingTransaction(item.ticketId);
        successfulTickets.push(item.ticketId);
        applicationLogger.success(`[Ticket #${item.ticketId}] Successfully recorded.`);
      } catch (error) {
        if (recordsForThisTransaction.length > 0) {
          recordTransactionMetrics({
            channel: event.channel,
            records: recordsForThisTransaction,
            status: 'failed',
            categories: this.walletCacheService?.getCategories(),
            accounts: this.walletCacheService?.getAccounts(),
          });
        }
        const errorName = error instanceof Error ? error.name : 'UnknownError';
        const dispatchOutcome = isWalletMcpDefinitiveFailure(error)
          ? 'DEFINITIVE_FAILURE'
          : isWalletMcpDispatchOutcomeUnknown(error)
            ? 'UNKNOWN'
            : 'UNCLASSIFIED';

        applicationLogger.error(
          `[Ticket #${item.ticketId}] Failed to record (${errorName}; outcome=${dispatchOutcome}).`
        );
        applicationLogger.fileDetail('error', 'Pending Transaction Dispatch Failure', {
          ticketId: item.ticketId,
          dispatchOutcome,
          error,
        });

        if (isWalletMcpDefinitiveFailure(error)) {
          this.pendingTransactionManager.releaseProcessingTransaction(item.ticketId);
          retryableFailedTickets.push(item.ticketId);
        } else {
          this.pendingTransactionManager.markPendingTransactionUnknown(item.ticketId);
          uncertainTickets.push(item.ticketId);
          applicationLogger.warn(
            `[Ticket #${item.ticketId}] Dispatch outcome is unknown or unclassified; automatic retry disabled to prevent duplicates.`
          );
        }
      }
    }

    const processingDurationMs = Date.now() - processingStartTimestamp;
    await this.sendConfirmationOutcomeMessage(
      event,
      itemsToRecord,
      successfulTickets,
      retryableFailedTickets,
      uncertainTickets,
      createdRecordIds
    );

    applicationLogger.info(
      `[${event.channel.toUpperCase()}] Confirmation result: ${successfulTickets.length} succeeded, ` +
      `${retryableFailedTickets.length} retryable failure(s), ${uncertainTickets.length} unknown outcome(s) ` +
      `(${processingDurationMs}ms).`
    );

    return true;
  }

  private claimTargetTransactions(
    confirmationIntent: PendingConfirmationIntent
  ): PendingTransactionItem[] {
    if (confirmationIntent.targetScope === 'ALL') {
      return this.pendingTransactionManager.claimAllPendingTransactions();
    }

    if (typeof confirmationIntent.targetScope === 'number') {
      const item = this.pendingTransactionManager.claimPendingTransaction(confirmationIntent.targetScope);
      return item ? [item] : [];
    }

    const oldestItem = typeof (this.pendingTransactionManager as any).claimOldestPendingTransaction === 'function'
      ? this.pendingTransactionManager.claimOldestPendingTransaction()
      : this.pendingTransactionManager.claimLatestPendingTransaction();
    return oldestItem ? [oldestItem] : [];
  }

  private formatConfirmFailureOutcomeMessage(
    confirmationIntent: PendingConfirmationIntent,
    languageCode?: SupportedLanguage
  ): string {
    const dictionary = getDictionary(languageCode);
    if (typeof confirmationIntent.targetScope === 'number') {
      const ticketId = confirmationIntent.targetScope;
      if (this.pendingTransactionManager.isTicketProcessing(ticketId)) {
        return dictionary.confirmation.itemProcessing(ticketId);
      }
      if (this.pendingTransactionManager.wasTicketRecentlyResolved(ticketId)) {
        return dictionary.confirmation.itemAlreadyResolved(ticketId);
      }
      return dictionary.confirmation.itemNotFound(ticketId);
    }

    return dictionary.confirmation.noPendingItems;
  }

  private formatRejectFailureOutcomeMessage(
    confirmationIntent: PendingConfirmationIntent,
    languageCode?: SupportedLanguage
  ): string {
    const dictionary = getDictionary(languageCode);
    if (typeof confirmationIntent.targetScope === 'number') {
      const ticketId = confirmationIntent.targetScope;
      if (this.pendingTransactionManager.isTicketProcessing(ticketId)) {
        return dictionary.confirmation.itemProcessingCannotCancel(ticketId);
      }
      return dictionary.confirmation.cancellationNotFound(ticketId);
    }

    return dictionary.confirmation.noPendingItems;
  }

  private getTotalUncertainCount(): number {
    return this.pendingTransactionManager.getUncertainTransactions().length +
      this.pendingTransactionManager.getUncertainAccountSelectionDrafts().length;
  }

  public buildRecordsForPendingItem(item: PendingTransactionItem): CreateRecordInputPayload[] {
    return buildRecordsForPendingItem(item, this.walletCacheService);
  }

  private async sendConfirmationOutcomeMessage(
    event: IncomingUserMessageEvent,
    itemsToRecord: PendingTransactionItem[],
    successfulTickets: number[],
    retryableFailedTickets: number[],
    uncertainTickets: number[],
    createdRecordIds?: Map<number, string>
  ): Promise<void> {
    if (
      successfulTickets.length === itemsToRecord.length &&
      retryableFailedTickets.length === 0 &&
      uncertainTickets.length === 0
    ) {
      const successfulItems = itemsToRecord.filter(item => successfulTickets.includes(item.ticketId));
      for (const item of successfulItems) {
        if (item.notificationMessageIds && Object.keys(item.notificationMessageIds).length > 0) {
          if (typeof this.messagingGateway.clearNotificationReplyMarkup === 'function') {
            void this.messagingGateway.clearNotificationReplyMarkup(item.notificationMessageIds);
          }
        }
      }
      const replyMessage = successfulItems.length === 1
        ? formatPendingConfirmationSuccess(successfulItems[0])
        : formatBulkPendingConfirmationSuccess(successfulItems);
      const sendReceipt = await this.messagingGateway.sendMessage(event.channel, event.chatIdentifier, replyMessage);
      if (
        sendReceipt &&
        'messageId' in sendReceipt &&
        sendReceipt.messageId &&
        successfulItems.length === 1 &&
        this.transactionMessageStore &&
        createdRecordIds
      ) {
        const item = successfulItems[0];
        const recordId = createdRecordIds.get(item.ticketId);
        if (recordId) {
          this.transactionMessageStore.recordMessageMapping(sendReceipt.messageId, {
            recordId,
            accountId: item.matchedAccountId,
            accountName: item.bankDisplayName || item.accountNameHint,
            currency: item.currency,
            recordDate: item.recordDate,
            note: item.note,
            categoryId: item.matchedCategoryId,
            categoryName: item.matchedCategoryName,
            labels: item.labels,
            amount: item.amount,
            counterParty: item.counterParty,
            channel: event.channel,
            isTransfer: item.transactionType === 'TRANSFER',
            referenceNumbers:
              item.referenceNumbers ||
              (item.referenceNumber ? [item.referenceNumber] : undefined),
          });

          if (this.enrichmentPoolService) {
            const candidate = this.enrichmentPoolService.getCandidate(recordId);
            if (candidate) {
              const currentNotifIds = candidate.notificationMessageIds || {};
              currentNotifIds[event.channel] = sendReceipt.messageId;
              this.enrichmentPoolService.updateCandidate(recordId, {
                notificationMessageIds: currentNotifIds,
              });
            }
          }
        }
      }
      return;
    }

    if (
      uncertainTickets.length > 0 &&
      successfulTickets.length === 0 &&
      retryableFailedTickets.length === 0
    ) {
      const uncertainItems = itemsToRecord.filter(item => uncertainTickets.includes(item.ticketId));
      const viewModels = uncertainItems.map(item =>
        buildItemViewModelFromPendingItem(item, 'NEEDS_CHECK')
      );
      const replyMessage = formatUncertainOutcomeResponse(
        viewModels,
        undefined,
        this.getTotalUncertainCount()
      );
      await this.messagingGateway.sendMessage(event.channel, event.chatIdentifier, replyMessage);
      return;
    }

    const messageLines: string[] = [];

    if (successfulTickets.length > 0) {
      messageLines.push(
        `[INFO] ${successfulTickets.length}/${itemsToRecord.length} transaksi berhasil dicatat ke Wallet.`
      );
    }

    if (retryableFailedTickets.length > 0) {
      const ticketList = retryableFailedTickets.map(ticketId => `#${ticketId}`).join(', ');
      const retryCommands = retryableFailedTickets
        .map(ticketId => `"ya #${ticketId}"`)
        .join(' atau ');
      messageLines.push(
        `[ERROR] Gagal mencatat tiket ${ticketList}. Tiket tetap tersimpan dan aman untuk dicoba lagi.`
      );
      messageLines.push(`Gunakan ${retryCommands} untuk mencoba ulang tiket tersebut.`);
    }

    if (uncertainTickets.length > 0) {
      const uncertainItems = itemsToRecord.filter(item => uncertainTickets.includes(item.ticketId));
      const viewModels = uncertainItems.map(item =>
        buildItemViewModelFromPendingItem(item, 'NEEDS_CHECK')
      );
      messageLines.push(formatUncertainOutcomeResponse(
        viewModels,
        undefined,
        this.getTotalUncertainCount()
      ));
    }

    await this.messagingGateway.sendMessage(
      event.channel,
      event.chatIdentifier,
      messageLines.join('\n')
    );
  }

  private async handleRejectAction(
    event: IncomingUserMessageEvent,
    confirmationIntent: PendingConfirmationIntent,
    processingStartTimestamp: number
  ): Promise<boolean> {
    let rejectedItems: PendingTransactionItem[] = [];
    let protectedUncertainItems: PendingTransactionItem[] = [];
    const manager = this.pendingTransactionManager as Partial<PendingTransactionService>;
    const uncertainItems = typeof manager.getUncertainTransactions === 'function'
      ? manager.getUncertainTransactions()
      : [];

    if (confirmationIntent.targetScope === 'ALL') {
      protectedUncertainItems = uncertainItems;
      rejectedItems = this.pendingTransactionManager.rejectAllPendingTransactions();
    } else if (typeof confirmationIntent.targetScope === 'number') {
      protectedUncertainItems = uncertainItems.filter(
        item => item.ticketId === confirmationIntent.targetScope
      );
      if (protectedUncertainItems.length === 0) {
        const singleItem = this.pendingTransactionManager.rejectPendingTransaction(
          confirmationIntent.targetScope
        );
        if (singleItem) {
          rejectedItems.push(singleItem);
        }
      }
    } else {
      const manager = this.pendingTransactionManager as any;
      const targetItem = (typeof manager.getOldestPendingTransaction === 'function'
        ? manager.getOldestPendingTransaction()
        : undefined) ||
        (typeof manager.getLatestPendingTransaction === 'function'
          ? manager.getLatestPendingTransaction()
          : undefined);
      if (targetItem) {
        protectedUncertainItems = uncertainItems.filter(item => item.ticketId === targetItem.ticketId);
        if (protectedUncertainItems.length === 0) {
          const rejectedItem = this.pendingTransactionManager.rejectPendingTransaction(targetItem.ticketId);
          if (rejectedItem) {
            rejectedItems.push(rejectedItem);
          }
        }
      }
    }

    const itemsToSendMessage: PendingTransactionItem[] = [];

    for (const item of rejectedItems) {
      const targetMessageId =
        item.notificationMessageIds?.[event.channel] ||
        (rejectedItems.length === 1 ? event.replyToMessageId : undefined);

      let edited = false;
      if (targetMessageId && typeof this.messagingGateway.editMessage === 'function') {
        const cardText = formatPendingCancellationMessage(item);
        edited = await this.messagingGateway.editMessage(
          event.channel,
          event.chatIdentifier,
          targetMessageId,
          cardText
        );
        if (edited && typeof this.messagingGateway.clearNotificationReplyMarkup === 'function') {
          void this.messagingGateway.clearNotificationReplyMarkup({ [event.channel]: targetMessageId });
        }
      }

      if (!edited) {
        itemsToSendMessage.push(item);
      }
    }

    const replyMessages: string[] = [];
    if (itemsToSendMessage.length > 0) {
      replyMessages.push(formatPendingCancellationMessage(
        itemsToSendMessage.length === 1 ? itemsToSendMessage[0] : itemsToSendMessage
      ));
    }

    if (protectedUncertainItems.length > 0) {
      const viewModels = protectedUncertainItems.map(item =>
        buildItemViewModelFromPendingItem(item, 'NEEDS_CHECK')
      );
      replyMessages.push(formatUncertainOutcomeResponse(
        viewModels,
        undefined,
        this.getTotalUncertainCount()
      ));
    }

    if (replyMessages.length === 0) {
      if (rejectedItems.length > 0) {
        const processingDurationMs = Date.now() - processingStartTimestamp;
        applicationLogger.success(
          `[${event.channel.toUpperCase()}] Cancelled and updated ${rejectedItems.length} pending bubble(s) in place (${processingDurationMs}ms).`
        );
        return true;
      }

      const outcomeMessage = this.formatRejectFailureOutcomeMessage(confirmationIntent);
      await this.messagingGateway.sendMessage(
        event.channel,
        event.chatIdentifier,
        outcomeMessage
      );
      return true;
    }

    await this.messagingGateway.sendMessage(
      event.channel,
      event.chatIdentifier,
      replyMessages.join('\n\n')
    );

    if (rejectedItems.length > 0) {
      const processingDurationMs = Date.now() - processingStartTimestamp;
      applicationLogger.success(
        `[${event.channel.toUpperCase()}] Cancelled ${rejectedItems.length} pending transaction(s) (${processingDurationMs}ms).`
      );
    }

    if (protectedUncertainItems.length > 0) {
      const ticketList = protectedUncertainItems.map(item => `#${item.ticketId}`).join(', ');
      applicationLogger.info(
        `[${event.channel.toUpperCase()}] Ignored cancellation for UNKNOWN transaction(s) ${ticketList}; reconciliation is still required.`
      );
    }

    return true;
  }

  /**
   * Handles user reconciliation commands (e.g. "Sudah ada #3", "Belum ada #3", "Sudah ada", "Belum ada").
   */
  public async handleReconciliationAction(
    event: IncomingUserMessageEvent,
    intent: ReconciliationIntent,
    processingStartTimestamp: number
  ): Promise<boolean> {
    const uncertainTransactions = this.pendingTransactionManager.getUncertainTransactions();
    const uncertainDrafts = this.pendingTransactionManager.getUncertainAccountSelectionDrafts();
    const totalUncertainCount = uncertainTransactions.length + uncertainDrafts.length;

    if (intent.targetTicketId !== undefined) {
      const targetTicketId = intent.targetTicketId;
      const matchedTransaction = uncertainTransactions.find(item => item.ticketId === targetTicketId);
      const matchedDraft = uncertainDrafts.find(draft => draft.ticketId === targetTicketId);

      if (!matchedTransaction && !matchedDraft) {
        const notFoundMessage = formatReconciliationNotFoundResponse(targetTicketId);
        await this.messagingGateway.sendMessage(event.channel, event.chatIdentifier, notFoundMessage);
        return true;
      }

      if (intent.actionType === 'CONFIRM_RECORDED') {
        if (matchedTransaction) {
          this.pendingTransactionManager.resolvePendingTransaction(targetTicketId);
          const activeEmailListener = this.emailListenerServiceGetter();
          if (activeEmailListener) {
            activeEmailListener.recordProcessedTransaction(undefined, matchedTransaction.referenceNumber);
          }
        } else if (matchedDraft) {
          this.pendingTransactionManager.resolvePendingAccountSelectionDraft(targetTicketId);
        }

        const replyMessage = formatReconciliationRecordedResponse(targetTicketId);
        await this.messagingGateway.sendMessage(event.channel, event.chatIdentifier, replyMessage);
        const durationMs = Date.now() - processingStartTimestamp;
        applicationLogger.success(
          `[Ticket #${targetTicketId}] Reconciled as recorded in Wallet; local state closed (${durationMs}ms).`
        );
        return true;
      }

      if (intent.actionType === 'CONFIRM_ABSENT') {
        this.pendingTransactionManager.reopenUnknownTransactionAsPending(targetTicketId);
        const replyMessage = matchedDraft
          ? formatAccountSelectionPrompt(matchedDraft, [])
          : formatReconciliationAbsentResponse(targetTicketId);
        await this.messagingGateway.sendMessage(event.channel, event.chatIdentifier, replyMessage);
        const durationMs = Date.now() - processingStartTimestamp;
        applicationLogger.info(
          `[Ticket #${targetTicketId}] Reconciled as absent in Wallet; safely reset to PENDING (${durationMs}ms).`
        );
        return true;
      }
    } else {
      // Unnumbered reconciliation command
      if (totalUncertainCount === 0) {
        const notFoundMessage = formatReconciliationNotFoundResponse();
        await this.messagingGateway.sendMessage(event.channel, event.chatIdentifier, notFoundMessage);
        return true;
      }

      if (totalUncertainCount > 1) {
        // Ambiguous: multiple uncertain items exist
        const summary = buildTransactionAttentionSummary(this.pendingTransactionManager);
        const ambiguousMessage = formatReconciliationAmbiguousResponse(summary.needsCheckItems);
        await this.messagingGateway.sendMessage(event.channel, event.chatIdentifier, ambiguousMessage);
        return true;
      }

      // Exactly 1 uncertain item exists (totalUncertainCount === 1)
      const singleTransaction = uncertainTransactions[0];
      const singleDraft = uncertainDrafts[0];
      const singleTicketId = singleTransaction?.ticketId ?? singleDraft?.ticketId;

      if (intent.actionType === 'CONFIRM_RECORDED') {
        if (singleTransaction) {
          this.pendingTransactionManager.resolvePendingTransaction(singleTicketId);
          const activeEmailListener = this.emailListenerServiceGetter();
          if (activeEmailListener) {
            activeEmailListener.recordProcessedTransaction(undefined, singleTransaction.referenceNumber);
          }
        } else if (singleDraft) {
          this.pendingTransactionManager.resolvePendingAccountSelectionDraft(singleTicketId);
        }

        const replyMessage = formatReconciliationRecordedResponse();
        await this.messagingGateway.sendMessage(event.channel, event.chatIdentifier, replyMessage);
        const durationMs = Date.now() - processingStartTimestamp;
        applicationLogger.success(
          `[Ticket #${singleTicketId}] Reconciled as recorded via unnumbered reply (${durationMs}ms).`
        );
        return true;
      }

      if (intent.actionType === 'CONFIRM_ABSENT') {
        this.pendingTransactionManager.reopenUnknownTransactionAsPending(singleTicketId);
        const replyMessage = singleDraft
          ? formatAccountSelectionPrompt(singleDraft, [])
          : formatReconciliationAbsentResponse();
        await this.messagingGateway.sendMessage(event.channel, event.chatIdentifier, replyMessage);
        const durationMs = Date.now() - processingStartTimestamp;
        applicationLogger.info(
          `[Ticket #${singleTicketId}] Reconciled as absent via unnumbered reply; reset to PENDING (${durationMs}ms).`
        );
        return true;
      }

      return true;
    }

    return false;
  }
}
