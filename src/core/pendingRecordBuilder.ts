import type { CreateRecordInputPayload } from '../wallet/types.js';
import { WalletMcpRequestError, type WalletCacheService } from '../wallet/index.js';
import type { PendingTransactionItem } from './pendingTypes.js';

/**
 * Builds standard Wallet MCP record payload(s) from a pending transaction candidate item.
 */
export function buildRecordsForPendingItem(
  item: PendingTransactionItem,
  walletCacheService?: WalletCacheService
): CreateRecordInputPayload[] {
  if (item.transactionType === 'TRANSFER') {
    const feeRecords: CreateRecordInputPayload[] = [];
    if (item.adminFee && item.adminFee > 0) {
      let feeCategoryId: string | undefined;
      if (walletCacheService) {
        const cat = walletCacheService.getCategories().find(c => {
          if (c.isAssignable === false || c.group?.id === 'system_categories') return false;
          const name = c.name.toLowerCase();
          return name === 'financial expenses' || name === 'biaya admin' || name.includes('admin') || name.includes('bank fee');
        });
        if (cat) feeCategoryId = cat.id;
      }

      feeRecords.push({
        accountId: item.matchedAccountId,
        amount: -Math.abs(item.adminFee),
        recordDate: item.recordDate,
        categoryId: feeCategoryId,
        note: `Biaya admin transfer ke ${item.destinationAccountNameHint || 'akun lain'}`,
        counterParty: item.bankDisplayName || 'Biaya Admin Bank',
      });
    }

    if (item.transfer?.pairingMode === 'existing') {
      return [
        {
          accountId: item.matchedAccountId,
          amount: -Math.abs(item.amount),
          recordDate: item.recordDate,
          note: item.note || `Transfer ke ${item.destinationAccountNameHint || 'akun lain'}`,
          counterParty: item.destinationAccountNameHint || '',
          transfer: item.transfer,
        },
        ...feeRecords,
      ];
    }

    if (!item.matchedDestinationAccountId) {
      throw new WalletMcpRequestError(
        'Transfer destination account was not resolved before dispatch',
        'DEFINITIVE_FAILURE'
      );
    }
    return [
      {
        accountId: item.matchedAccountId,
        amount: -Math.abs(item.amount),
        recordDate: item.recordDate,
        note: item.note || `Transfer ke ${item.destinationAccountNameHint || 'akun lain'}`,
        counterParty: item.destinationAccountNameHint || '',
        transfer: {
          pairingMode: 'new',
          accountId: item.matchedDestinationAccountId,
        },
      },
      ...feeRecords,
    ];
  }

  const finalAmount = item.transactionType === 'EXPENSE'
    ? -Math.abs(item.amount)
    : Math.abs(item.amount);

  let resolvedCategoryId = item.matchedCategoryId?.trim() || undefined;
  if (!resolvedCategoryId && item.matchedCategoryName && walletCacheService) {
    const matchedCategory = walletCacheService
      .getCategories()
      .find(c => c.name.toLowerCase() === item.matchedCategoryName?.trim().toLowerCase());
    if (matchedCategory) {
      resolvedCategoryId = matchedCategory.id;
    }
  }

  if (resolvedCategoryId && walletCacheService) {
    const category = walletCacheService
      .getCategories()
      .find(c => c.id === resolvedCategoryId);
    if (category && (category.isAssignable === false || category.group?.id === 'system_categories')) {
      resolvedCategoryId = undefined;
    }
  }

  return [
    {
      accountId: item.matchedAccountId,
      categoryId: resolvedCategoryId,
      amount: finalAmount,
      recordDate: item.recordDate,
      note: item.note,
      counterParty: item.counterParty,
      labels: item.labels,
    },
  ];
}
