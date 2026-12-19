import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestMessageDispatcher } from './fixtures/testContext.js';
import { PendingTransactionService } from '../src/core/pending.js';
import { IncomingUserMessageEvent } from '../src/gateway/index.js';
import { setActiveLanguage } from '../src/i18n/index.js';

function createTelegramTextEvent(textPayload: string): IncomingUserMessageEvent {
  return {
    channel: 'telegram',
    senderIdentifier: '1189814947',
    chatIdentifier: '1189814947',
    messageType: 'text',
    textPayload,
    replyToMessageId: '1910',
  };
}

describe('MessageDispatcher delayed processing bubble', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setActiveLanguage('id');
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends and deletes a processing bubble when an early-return handler takes longer than grace period', async () => {
    const sentMessages: string[] = [];
    const deletedMessageIds: string[] = [];

    const gateway = {
      sendTypingPresence: vi.fn(async () => {}),
      clearTypingPresence: vi.fn(async () => {}),
      sendMessage: vi.fn(async (_ch: string, _chat: string, text: string) => {
        sentMessages.push(text);
        return { messageId: `msg-${sentMessages.length}` };
      }),
      deleteMessage: vi.fn(async (_ch: string, _chat: string, messageId: string) => {
        deletedMessageIds.push(messageId);
        return true;
      }),
      editMessage: vi.fn(async () => true),
    };

    let resolveHandler!: () => void;
    const handlerPromise = new Promise<void>((resolve) => {
      resolveHandler = resolve;
    });

    const fastPathHandler = {
      handleFastPath: vi.fn(async () => {
        await handlerPromise;
        await gateway.sendMessage('telegram', '1189814947', '✅ Ticket #7 recorded');
        return true;
      }),
    };

    const dispatcher = createTestMessageDispatcher({
      messagingGateway: gateway,
      fastPathHandler,
      financialAiProvider: {
        providerName: 'mock',
        getPrimaryModel: () => 'gemini-2.5-flash',
        processTextMessage: vi.fn(async () => ({ action: 'GENERAL_REPLY' })),
      },
      walletCacheService: {
        getAccounts: () => [{ id: 'acc-1', name: 'Mandiri', currency: 'IDR' }],
        getCategories: () => [{ id: 'cat-1', name: 'Snacks' }],
      },
    });

    const runPromise = dispatcher.handleIncomingUserMessage({
      ...createTelegramTextEvent('cek saldo'),
      replyToMessageId: undefined,
    });

    await vi.advanceTimersByTimeAsync(2500);
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0]).toContain('⏳');
    expect(sentMessages[0]).not.toContain('gemini-2.5-flash');
    expect(deletedMessageIds).toEqual([]);

    resolveHandler();
    await runPromise;

    expect(sentMessages).toHaveLength(2);
    expect(deletedMessageIds).toEqual(['msg-1']);
  });

  it('does not send a processing bubble for fast-path replies finishing under grace period', async () => {
    const sentMessages: string[] = [];
    const deletedMessageIds: string[] = [];

    const gateway = {
      sendTypingPresence: vi.fn(async () => {}),
      clearTypingPresence: vi.fn(async () => {}),
      sendMessage: vi.fn(async (_ch: string, _chat: string, text: string) => {
        sentMessages.push(text);
        return { messageId: `msg-${sentMessages.length}` };
      }),
      deleteMessage: vi.fn(async (_ch: string, _chat: string, messageId: string) => {
        deletedMessageIds.push(messageId);
        return true;
      }),
    };

    const fastPathHandler = {
      handleFastPath: vi.fn(async () => {
        await gateway.sendMessage('telegram', '1189814947', 'Menu bantuan');
        return true;
      }),
    };

    const dispatcher = createTestMessageDispatcher({
      messagingGateway: gateway,
      fastPathHandler,
      walletCacheService: { getAccounts: () => [], getCategories: () => [] },
    });

    await dispatcher.handleIncomingUserMessage(createTelegramTextEvent('Hi'));
    await vi.advanceTimersByTimeAsync(5000);

    expect(sentMessages).toEqual(['Menu bantuan']);
    expect(deletedMessageIds).toEqual([]);
  });

  it('includes primaryModel on slow AI intent path and deletes the bubble even if AI throws', async () => {
    const sentMessages: string[] = [];
    const deletedMessageIds: string[] = [];

    const gateway = {
      sendTypingPresence: vi.fn(async () => {}),
      clearTypingPresence: vi.fn(async () => {}),
      sendMessage: vi.fn(async (_ch: string, _chat: string, text: string) => {
        sentMessages.push(text);
        return { messageId: 'bubble-err-1' };
      }),
      deleteMessage: vi.fn(async (_ch: string, _chat: string, messageId: string) => {
        deletedMessageIds.push(messageId);
        return true;
      }),
    };

    let rejectAi!: (err: Error) => void;

    const dispatcher = createTestMessageDispatcher({
      messagingGateway: gateway,
      financialAiProvider: {
        providerName: 'mock',
        getPrimaryModel: () => 'gemini-2.5-flash',
        processTextMessage: vi.fn(
          () =>
            new Promise<never>((_resolve, reject) => {
              rejectAi = reject;
            })
        ),
      },
      walletCacheService: { getAccounts: () => [], getCategories: () => [] },
    });

    const runPromise = dispatcher.handleIncomingUserMessage(
      createTelegramTextEvent('beli kopi 25rb')
    );

    await vi.advanceTimersByTimeAsync(2500);
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0]).toContain('gemini-2.5-flash');
    expect(deletedMessageIds).toEqual([]);

    rejectAi(new Error('AI timeout'));
    await runPromise;

    expect(deletedMessageIds).toEqual(['bubble-err-1']);
  });

  it('cleans up dispatcher tracker when /reconciliation with image takes over', async () => {
    const sentMessages: string[] = [];
    const gateway = {
      sendTypingPresence: vi.fn(async () => {}),
      clearTypingPresence: vi.fn(async () => {}),
      sendMessage: vi.fn(async (_ch: string, _chat: string, text: string) => {
        sentMessages.push(text);
        return { messageId: `msg-${sentMessages.length}` };
      }),
      deleteMessage: vi.fn(async () => true),
      editMessage: vi.fn(async () => true),
    };

    let resolveExtract!: (val: unknown[]) => void;
    const dispatcher = createTestMessageDispatcher({
      messagingGateway: gateway,
      financialAiProvider: {
        providerName: 'mock',
        getPrimaryModel: () => 'gemini-2.5-flash',
        processStatementImages: vi.fn(
          () =>
            new Promise((resolve) => {
              resolveExtract = resolve;
            })
        ),
      },
      walletCacheService: {
        getAccounts: () => [{ id: 'acc-1', name: 'Mandiri', currency: 'IDR' }],
        getCategories: () => [],
      },
    });

    const runPromise = dispatcher.handleIncomingUserMessage({
      channel: 'telegram',
      senderIdentifier: '1189814947',
      chatIdentifier: '1189814947',
      messageType: 'image',
      textPayload: '/reconciliation mandiri',
      imageBuffer: Buffer.from('img'),
    });

    await vi.advanceTimersByTimeAsync(3000);
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0]).toContain('rekonsiliasi mutasi');

    resolveExtract([]);
    await runPromise;
  });

  it('cleans up dispatcher tracker when /rescan runs longer than grace period', async () => {
    const sentMessages: string[] = [];
    const gateway = {
      sendTypingPresence: vi.fn(async () => {}),
      clearTypingPresence: vi.fn(async () => {}),
      sendMessage: vi.fn(async (_ch: string, _chat: string, text: string) => {
        sentMessages.push(text);
        return { messageId: `msg-${sentMessages.length}` };
      }),
      deleteMessage: vi.fn(async () => true),
      editMessage: vi.fn(async () => true),
    };

    let resolveRescan!: (val: unknown) => void;
    const dispatcher = createTestMessageDispatcher({
      messagingGateway: gateway,
      walletCacheService: { getAccounts: () => [], getCategories: () => [] },
    });
    vi.spyOn((dispatcher as any).inboundRescanService, 'rescanInbound').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRescan = resolve;
        })
    );

    const runPromise = dispatcher.handleIncomingUserMessage({
      ...createTelegramTextEvent('/rescan 30'),
      replyToMessageId: undefined,
    });

    await vi.advanceTimersByTimeAsync(3000);
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0]).toContain('rescan transaksi');

    resolveRescan({
      notificationsScanned: 0,
      emailsScanned: 0,
      dispatchedCount: 0,
      skippedCount: 0,
      pendingReconciledCount: 0,
    });
    await runPromise;
  });

  it('reproduces swipe-reply "N: print, 2x materai c: auto" with slow AI classifyCategory (>2.5s)', async () => {
    const sentMessages: string[] = [];
    const deletedMessageIds: string[] = [];

    const gateway = {
      sendTypingPresence: vi.fn(async () => {}),
      clearTypingPresence: vi.fn(async () => {}),
      sendMessage: vi.fn(async (_ch: string, _chat: string, text: string) => {
        sentMessages.push(text);
        return { messageId: `msg-${sentMessages.length}` };
      }),
      deleteMessage: vi.fn(async (_ch: string, _chat: string, messageId: string) => {
        deletedMessageIds.push(messageId);
        return true;
      }),
      editMessage: vi.fn(async () => true),
    };

    const pendingService = new PendingTransactionService();
    const ticket = pendingService.addPendingTransaction({
      sourceType: 'EMAIL',
      bankDisplayName: 'Mandiri',
      accountNameHint: 'Mandiri',
      counterParty: 'DELIMA TOKO -HO Pembay',
      amount: 25_000,
      transactionType: 'EXPENSE',
      matchedAccountId: 'acc-1',
      matchedCategoryId: 'cat-1',
      matchedCategoryName: 'Snacks',
      recordDate: '2026-12-19',
      currency: 'IDR',
    } as never);
    ticket.notificationMessageIds = { telegram: '1910' };

    let resolveClassify!: (val: { categoryId: string; categoryName: string; confidence: number }) => void;

    const dispatcher = createTestMessageDispatcher({
      messagingGateway: gateway,
      pendingTransactionManager: pendingService,
      financialAiProvider: {
        providerName: 'custom',
        getPrimaryModel: () => 'gemini-only',
        classifyCategory: vi.fn(
          () =>
            new Promise((resolve) => {
              resolveClassify = resolve;
            })
        ),
        processTextMessage: vi.fn(async () => ({ action: 'GENERAL_REPLY' })),
      },
      walletCacheService: {
        getAccounts: () => [{ id: 'acc-1', name: 'Mandiri', currency: 'IDR' }],
        getCategories: () => [
          { id: 'cat-1', name: 'Snacks' },
          { id: 'cat-2', name: 'Office Supplies' },
        ],
      },
      walletMcpClient: {
        createRecords: vi.fn(async () => ({ createdCount: 1 })),
        fetchBudgets: vi.fn(async () => []),
      },
    });

    const runPromise = dispatcher.handleIncomingUserMessage(
      createTelegramTextEvent('N: print, 2x materai c: auto')
    );

    await vi.advanceTimersByTimeAsync(2500);
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0]).toContain('⏳');
    expect(deletedMessageIds).toEqual([]);

    resolveClassify({ categoryId: 'cat-2', categoryName: 'Office Supplies', confidence: 0.9 });
    await runPromise;

    expect(sentMessages).toHaveLength(2);
    expect(deletedMessageIds).toEqual(['msg-1']);
  });
});
