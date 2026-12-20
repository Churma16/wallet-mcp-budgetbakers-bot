import { describe, expect, it, vi } from 'vitest';
import { createTelegramAccountClarificationInlineKeyboard } from '../src/gateway/telegramMenu.js';
import { TelegramMessagingAdapter } from '../src/gateway/telegram.js';
import { PendingTransactionService } from '../src/core/pending.js';
import { AccountClarificationHandler } from '../src/core/handlers/accountClarificationHandler.js';
import { createTestMessageDispatcher } from './fixtures/testContext.js';
import { setActiveLanguage } from '../src/i18n/index.js';

function createMockWalletCache() {
  const accounts = [
    { id: 'acc-cash', name: 'Cash', currency: 'IDR' },
    { id: 'acc-jago', name: 'Jago', currency: 'IDR' },
  ];
  const categories = [{ id: 'cat-food', name: 'Food & Drinks', isAssignable: true }];
  return {
    getAccounts: () => accounts,
    getCategories: () => categories,
    getLabels: () => [],
  } as any;
}

describe('Account Clarification Inline Buttons', () => {
  it('builds 2-column account selection keyboard with localized cancel button', () => {
    const accounts = [
      { id: 'acc-1', name: 'Cash' },
      { id: 'acc-2', name: 'Jago' },
      { id: 'acc-3', name: 'Mandiri' },
    ];

    const idKeyboard = createTelegramAccountClarificationInlineKeyboard(12, accounts, 'id');
    expect(idKeyboard.inline_keyboard).toEqual([
      [
        { text: 'Cash', callback_data: 'ac:s:12:acc-1' },
        { text: 'Jago', callback_data: 'ac:s:12:acc-2' },
      ],
      [{ text: 'Mandiri', callback_data: 'ac:s:12:acc-3' }],
      [{ text: '❌ Batal', callback_data: 'ac:c:12' }],
    ]);

    const enKeyboard = createTelegramAccountClarificationInlineKeyboard(12, accounts, 'en');
    expect(enKeyboard.inline_keyboard[2]).toEqual([
      { text: '❌ Cancel', callback_data: 'ac:c:12' },
    ]);
  });

  it('sends inline keyboard on Telegram when wallet is not found and omits it on WhatsApp', async () => {
    const sentMessages: Array<{ channel: string; text: string; options?: any }> = [];
    const gateway: any = {
      sendMessage: vi.fn(async (channel: string, _chatId: string, text: string, options?: any) => {
        sentMessages.push({ channel, text, options });
      }),
    };
    const walletCache = createMockWalletCache();
    const pendingService = new PendingTransactionService();
    const mcpClient: any = { createRecords: vi.fn() };
    const handler = new AccountClarificationHandler(pendingService, mcpClient, walletCache, gateway);

    await handler.createPendingAccountSelectionDraft(
      {
        channel: 'telegram',
        messageType: 'text',
        senderIdentifier: 'user-1',
        chatIdentifier: 'chat-1',
        textPayload: 'beli kopi 25rb pake dompet xyz',
      },
      [{ accountId: 'dompet xyz', amount: -25000, note: 'Beli Kopi', categoryId: 'cat-food' }],
      [{ recordIndex: 0, accountHint: 'dompet xyz', reason: 'NOT_FOUND', candidates: [] }],
      walletCache.getAccounts(),
      walletCache.getCategories()
    );

    expect(sentMessages[0].channel).toBe('telegram');
    expect(sentMessages[0].options?.replyMarkup?.inline_keyboard).toEqual([
      [
        { text: 'Cash', callback_data: 'ac:s:1:acc-cash' },
        { text: 'Jago', callback_data: 'ac:s:1:acc-jago' },
      ],
      [{ text: '❌ Batal', callback_data: 'ac:c:1' }],
    ]);

    await handler.createPendingAccountSelectionDraft(
      {
        channel: 'whatsapp',
        messageType: 'text',
        senderIdentifier: 'user-1',
        chatIdentifier: 'chat-1',
        textPayload: 'beli kopi 25rb',
      },
      [{ accountId: '', amount: -25000, note: 'Beli Kopi', categoryId: 'cat-food' }],
      [{ recordIndex: 0, accountHint: '', reason: 'NOT_FOUND', candidates: [] }],
      walletCache.getAccounts(),
      walletCache.getCategories()
    );

    expect(sentMessages[1].channel).toBe('whatsapp');
    expect(sentMessages[1].options).toBeUndefined();
  });

  it('routes Telegram ac:s and ac:c callbacks through dispatcher to record or cancel draft', async () => {
    setActiveLanguage('id');
    try {
      const sentMessages: Array<{ channel: string; text: string; options?: any }> = [];
      const gateway: any = {
        sendMessage: vi.fn(async (channel: string, _chatId: string, text: string, options?: any) => {
          sentMessages.push({ channel, text, options });
        }),
        sendTypingPresence: vi.fn(async () => {}),
      };
      const walletCache = createMockWalletCache();
      const pendingService = new PendingTransactionService();
      const mcpClient: any = {
        createRecords: vi.fn().mockResolvedValue({ results: [{ id: 'rec-1' }] }),
        ensureLabelsExist: vi.fn().mockResolvedValue([]),
      };
      const accountClarificationHandler = new AccountClarificationHandler(
        pendingService,
        mcpClient,
        walletCache,
        gateway
      );
      const dispatcher = createTestMessageDispatcher({
        messagingGateway: gateway,
        pendingTransactionManager: pendingService,
        walletCacheService: walletCache,
        walletMcpClient: mcpClient,
        accountClarificationHandler,
      });

      // Create draft #1
      await accountClarificationHandler.createPendingAccountSelectionDraft(
        {
          channel: 'telegram',
          messageType: 'text',
          senderIdentifier: '123456789',
          chatIdentifier: '123456789',
          textPayload: 'beli kopi 25rb',
        },
        [{ accountId: '', amount: -25000, note: 'Beli Kopi', categoryId: 'cat-food' }],
        [{ recordIndex: 0, accountHint: '', reason: 'NOT_FOUND', candidates: [] }],
        walletCache.getAccounts(),
        walletCache.getCategories()
      );

      // Create draft #2
      await accountClarificationHandler.createPendingAccountSelectionDraft(
        {
          channel: 'telegram',
          messageType: 'text',
          senderIdentifier: '123456789',
          chatIdentifier: '123456789',
          textPayload: 'beli teh 10rb',
        },
        [{ accountId: '', amount: -10000, note: 'Beli Teh', categoryId: 'cat-food' }],
        [{ recordIndex: 0, accountHint: '', reason: 'NOT_FOUND', candidates: [] }],
        walletCache.getAccounts(),
        walletCache.getCategories()
      );

      const adapter = new TelegramMessagingAdapter(
        '123456:ABCDEF',
        '123456789',
        event => dispatcher.handleIncomingUserMessage(event)
      );
      const handlers: Record<string, (ctx: any) => Promise<void>> = {};
      adapter.setupBotHandlers({
        use: vi.fn(),
        on: vi.fn((ev: string, h: any) => {
          handlers[ev] = h;
        }),
        catch: vi.fn(),
      } as any);

      // Tap button for draft #1 -> Jago
      const editReplyMarkup1 = vi.fn().mockResolvedValue({});
      await handlers['callback_query:data']({
        callbackQuery: { data: 'ac:s:1:acc-jago', message: { message_id: 101 } },
        chat: { id: 123456789 },
        from: { id: 123456789 },
        answerCallbackQuery: vi.fn().mockResolvedValue({}),
        editMessageReplyMarkup: editReplyMarkup1,
      });

      expect(editReplyMarkup1).toHaveBeenCalledWith({ reply_markup: undefined });
      expect(mcpClient.createRecords).toHaveBeenCalledWith([
        expect.objectContaining({ accountId: 'acc-jago', amount: -25000, note: 'Beli Kopi' }),
      ]);
      expect(pendingService.getPendingAccountSelectionDraft(1)).toBeUndefined();

      // Tap cancel button for draft #2
      const editReplyMarkup2 = vi.fn().mockResolvedValue({});
      await handlers['callback_query:data']({
        callbackQuery: { data: 'ac:c:2', message: { message_id: 102 } },
        chat: { id: 123456789 },
        from: { id: 123456789 },
        answerCallbackQuery: vi.fn().mockResolvedValue({}),
        editMessageReplyMarkup: editReplyMarkup2,
      });

      expect(editReplyMarkup2).toHaveBeenCalledWith({ reply_markup: undefined });
      expect(pendingService.getPendingAccountSelectionDraft(2)).toBeUndefined();
      expect(sentMessages.some(m => m.text.includes('#2 dibatalkan'))).toBe(true);

      // Tap expired draft button #999 (select & cancel)
      await handlers['callback_query:data']({
        callbackQuery: { data: 'ac:s:999:acc-cash', message: { message_id: 103 } },
        chat: { id: 123456789 },
        from: { id: 123456789 },
        answerCallbackQuery: vi.fn().mockResolvedValue({}),
        editMessageReplyMarkup: vi.fn().mockResolvedValue({}),
      });
      expect(sentMessages.some(m => m.text.includes('#999 tidak ditemukan'))).toBe(true);

      const msgCountBeforeExpiredCancel = sentMessages.length;
      await handlers['callback_query:data']({
        callbackQuery: { data: 'ac:c:999', message: { message_id: 104 } },
        chat: { id: 123456789 },
        from: { id: 123456789 },
        answerCallbackQuery: vi.fn().mockResolvedValue({}),
        editMessageReplyMarkup: vi.fn().mockResolvedValue({}),
      });
      expect(sentMessages.length).toBe(msgCountBeforeExpiredCancel + 1);
      expect(sentMessages[msgCountBeforeExpiredCancel].text).toContain('#999 tidak ditemukan');

      // Create draft #3 and test invalid accountId & UNKNOWN state
      await accountClarificationHandler.createPendingAccountSelectionDraft(
        {
          channel: 'telegram',
          messageType: 'text',
          senderIdentifier: '123456789',
          chatIdentifier: '123456789',
          textPayload: 'beli snack 15rb',
        },
        [{ accountId: '', amount: -15000, note: 'Beli Snack', categoryId: 'cat-food' }],
        [{ recordIndex: 0, accountHint: '', reason: 'NOT_FOUND', candidates: [] }],
        walletCache.getAccounts(),
        walletCache.getCategories()
      );

      const draft3TicketId = pendingService.getLatestPendingAccountSelectionDraft(
        'telegram',
        '123456789',
        '123456789'
      )!.ticketId;

      await handlers['callback_query:data']({
        callbackQuery: { data: `ac:s:${draft3TicketId}:unknown-acc`, message: { message_id: 105 } },
        chat: { id: 123456789 },
        from: { id: 123456789 },
        answerCallbackQuery: vi.fn().mockResolvedValue({}),
        editMessageReplyMarkup: vi.fn().mockResolvedValue({}),
      });
      expect(pendingService.getPendingAccountSelectionDraftState(draft3TicketId)).toBe('PENDING');
      expect(
        sentMessages.some(m => m.text.includes(`Pilihan akun tidak valid untuk draft #${draft3TicketId}`))
      ).toBe(true);

      pendingService.claimPendingAccountSelectionDraft(draft3TicketId);
      pendingService.markPendingAccountSelectionDraftUnknown(draft3TicketId);
      await handlers['callback_query:data']({
        callbackQuery: { data: `ac:s:${draft3TicketId}:acc-cash`, message: { message_id: 106 } },
        chat: { id: 123456789 },
        from: { id: 123456789 },
        answerCallbackQuery: vi.fn().mockResolvedValue({}),
        editMessageReplyMarkup: vi.fn().mockResolvedValue({}),
      });
      expect(mcpClient.createRecords).toHaveBeenCalledTimes(1);
      expect(pendingService.getPendingAccountSelectionDraftState(draft3TicketId)).toBe('UNKNOWN');
    } finally {
      setActiveLanguage('id');
    }
  });
});
