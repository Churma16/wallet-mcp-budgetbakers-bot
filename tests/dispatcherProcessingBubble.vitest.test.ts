import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestMessageDispatcher } from './fixtures/testContext.js';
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

  it('deletes the processing bubble even if a handler throws after grace period', async () => {
    const deletedMessageIds: string[] = [];

    const gateway = {
      sendTypingPresence: vi.fn(async () => {}),
      clearTypingPresence: vi.fn(async () => {}),
      sendMessage: vi.fn(async () => ({ messageId: 'bubble-err-1' })),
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
    expect(deletedMessageIds).toEqual([]);

    rejectAi(new Error('AI timeout'));
    await runPromise;

    expect(deletedMessageIds).toEqual(['bubble-err-1']);
  });
});
