import { describe, expect, it, vi } from 'vitest';
import { NotificationTransactionHandler } from '../src/core/index.js';
import { MessageDispatcher } from '../src/core/dispatcher.js';
import { PendingTransactionService } from '../src/core/pending.js';
import { TransactionCorrelationEngine } from '../src/email/index.js';
import { PrometheusMetricsRegistry } from '../src/observability/index.js';

describe('NotificationTransactionHandler', () => {
  function createMockAiProvider(isTransaction = true, amount = -15799) {
    return {
      providerName: 'mock-ai',
      processEmailTransactionMessage: vi.fn().mockResolvedValue({
        isTransaction,
        transactionType: 'EXPENSE',
        amount,
        counterParty: 'Tabucci Snack',
        accountNameHint: 'Jago',
        matchedAccountId: 'acc-jago',
        matchedCategoryId: 'cat-shopping',
        matchedCategoryName: 'Shopping',
        note: 'Sotong 50pcs',
        recordDate: '2026-10-31T00:54:00.000Z',
        referenceNumber: 'REF-123',
        explanation: 'Mocked parsed transaction',
      }),
      processTextMessage: vi.fn(),
      processImageMessage: vi.fn(),
    };
  }

  function createMockWalletCache() {
    return {
      getAccounts: vi.fn().mockReturnValue([
        { id: 'acc-jago', name: 'Jago', currency: 'IDR', isBankSynced: false },
        { id: 'acc-cash', name: 'Cash', currency: 'IDR' },
      ]),
      getCategories: vi.fn().mockReturnValue([
        { id: 'cat-shopping', name: 'Shopping' },
      ]),
      getLabels: vi.fn().mockReturnValue([]),
    };
  }

  function createMockMessaging() {
    return {
      broadcastNotification: vi.fn().mockResolvedValue(undefined),
      sendMessage: vi.fn().mockResolvedValue(undefined),
    };
  }

  it('skips non-transaction or blacklisted notifications at Gate 1', async () => {
    const aiProvider = createMockAiProvider();
    const walletCache = createMockWalletCache();
    const pendingManager = new PendingTransactionService();
    const messaging = createMockMessaging();

    const handler = new NotificationTransactionHandler(
      aiProvider as any,
      walletCache as any,
      pendingManager,
      messaging as any
    );

    await handler.handleNotificationReceived({
      packageName: 'com.jago',
      title: 'Kode OTP',
      text: 'Kode OTP Anda 123456',
    });

    expect(aiProvider.processEmailTransactionMessage).not.toHaveBeenCalled();
    expect(pendingManager.getAllPendingTransactions().length).toBe(0);
    expect(messaging.broadcastNotification).not.toHaveBeenCalled();
  });

  it('skips notifications when Gate 2 AI determines it is not a transaction', async () => {
    const aiProvider = createMockAiProvider(false);
    const walletCache = createMockWalletCache();
    const pendingManager = new PendingTransactionService();
    const messaging = createMockMessaging();

    const handler = new NotificationTransactionHandler(
      aiProvider as any,
      walletCache as any,
      pendingManager,
      messaging as any
    );

    await handler.handleNotificationReceived({
      packageName: 'com.jago',
      title: 'Informasi Akun',
      text: 'Saldo Anda aman bersama Bank Jago',
    });

    expect(aiProvider.processEmailTransactionMessage).toHaveBeenCalled();
    expect(pendingManager.getAllPendingTransactions().length).toBe(0);
    expect(messaging.broadcastNotification).not.toHaveBeenCalled();
  });

  it('creates pending ticket and broadcasts notification for valid transaction', async () => {
    const aiProvider = createMockAiProvider(true, -15799);
    const walletCache = createMockWalletCache();
    const pendingManager = new PendingTransactionService();
    const messaging = createMockMessaging();

    const handler = new NotificationTransactionHandler(
      aiProvider as any,
      walletCache as any,
      pendingManager,
      messaging as any
    );

    await handler.handleNotificationReceived({
      packageName: 'com.jago',
      title: 'Transaksi Berhasil',
      text: 'Pembayaran Rp 15.799 di Tabucci Snack berhasil',
      timestamp: 1730335000000,
    });

    expect(aiProvider.processEmailTransactionMessage).toHaveBeenCalled();
    const pendingItems = pendingManager.getAllPendingTransactions();
    expect(pendingItems.length).toBe(1);
    expect(pendingItems[0].sourceType).toBe('PUSH_NOTIFICATION');
    expect(pendingItems[0].amount).toBe(-15799);
    expect(pendingItems[0].counterParty).toBe('Tabucci Snack');
    expect(pendingItems[0].matchedAccountId).toBe('acc-jago');
    expect(messaging.broadcastNotification).toHaveBeenCalledTimes(1);
    expect(messaging.broadcastNotification).toHaveBeenCalledWith(
      expect.stringContaining('Rp 15.799'),
      expect.anything()
    );
  });

  it('fuses with existing pending ticket when matching transaction is detected', async () => {
    const aiProvider = createMockAiProvider(true, -15799);
    const walletCache = createMockWalletCache();
    const pendingManager = new PendingTransactionService();
    const messaging = createMockMessaging();

    // Pre-existing pending ticket from email
    const existingTicket = pendingManager.addPendingTransaction({
      sourceType: 'EMAIL',
      bankDisplayName: 'Bank Jago',
      accountNameHint: 'Jago',
      matchedAccountId: 'acc-jago',
      counterParty: 'Jago',
      amount: -15799,
      currency: 'IDR',
      transactionType: 'EXPENSE',
      note: 'Debit card transaction of Rp15.799',
      recordDate: '2026-10-31T00:54:00.000Z',
      evidenceSources: ['EMAIL_BANK'],
    });

    const handler = new NotificationTransactionHandler(
      aiProvider as any,
      walletCache as any,
      pendingManager,
      messaging as any
    );

    // Incoming push notification for same transaction
    await handler.handleNotificationReceived({
      packageName: 'com.jago',
      title: 'Transaksi Berhasil',
      text: 'Pembayaran Rp 15.799 di Tabucci Snack berhasil',
      timestamp: new Date('2026-10-31T00:54:30.000Z').getTime(),
    });

    // Should NOT create duplicate ticket! Still exactly 1 ticket
    const pendingItems = pendingManager.getAllPendingTransactions();
    expect(pendingItems.length).toBe(1);
    expect(pendingItems[0].ticketId).toBe(existingTicket.ticketId);
    expect(pendingItems[0].evidenceSources).toContain('EMAIL_BANK');
    expect(pendingItems[0].evidenceSources).toContain('PUSH_NOTIFICATION');
    expect(messaging.broadcastNotification).toHaveBeenCalledWith(
      expect.stringContaining('Diperbarui via 📩 com.jago'),
      expect.anything()
    );
  });

  it('skips duplicate and attaches when matching existing Wallet record is found', async () => {
    const aiProvider = createMockAiProvider(true, -15799);
    const walletCache = createMockWalletCache();
    const pendingManager = new PendingTransactionService();
    const messaging = createMockMessaging();

    const mockWalletMcpClient = {
      fetchRecords: vi.fn().mockResolvedValue({
        records: [
          {
            id: 'rec-existing-1',
            accountId: 'acc-jago',
            amount: -15799,
            recordType: 'expense',
            currency: 'IDR',
            recordDate: '2026-10-31T00:54:00.000Z',
            counterParty: 'Tabucci Snack',
          },
        ],
      }),
    };

    const handler = new NotificationTransactionHandler(
      aiProvider as any,
      walletCache as any,
      pendingManager,
      messaging as any,
      'IDR',
      undefined,
      mockWalletMcpClient as any
    );

    await handler.handleNotificationReceived({
      packageName: 'com.jago',
      title: 'Transaksi Berhasil',
      text: 'Pembayaran Rp 15.799 di Tabucci Snack berhasil',
      timestamp: new Date('2026-10-31T00:54:30.000Z').getTime(),
    });

    expect(mockWalletMcpClient.fetchRecords).toHaveBeenCalled();
    expect(pendingManager.getAllPendingTransactions().length).toBe(0);
    expect(messaging.broadcastNotification).toHaveBeenCalledWith(
      expect.stringContaining('Tabucci Snack')
    );
  });

  it('resolves destination account for transfer notification', async () => {
    const aiProvider = {
      providerName: 'mock-ai',
      processEmailTransactionMessage: vi.fn().mockResolvedValue({
        isTransaction: true,
        transactionType: 'TRANSFER',
        amount: -50000,
        counterParty: '',
        accountNameHint: 'Jago',
        matchedAccountId: 'acc-jago',
        destinationAccountNameHint: 'Cash',
        note: 'Pindah ke Cash',
        recordDate: '2026-10-31T00:54:00.000Z',
        explanation: 'Transfer',
      }),
      processTextMessage: vi.fn(),
      processImageMessage: vi.fn(),
    };
    const walletCache = createMockWalletCache();
    const pendingManager = new PendingTransactionService();
    const messaging = createMockMessaging();

    const handler = new NotificationTransactionHandler(
      aiProvider as any,
      walletCache as any,
      pendingManager,
      messaging as any
    );

    await handler.handleNotificationReceived({
      packageName: 'com.jago',
      title: 'Pindah Kantong',
      text: 'Pindah saldo Rp 50.000 ke Cash berhasil',
    });

    const pending = pendingManager.getAllPendingTransactions();
    expect(pending.length).toBe(1);
    expect(pending[0].matchedDestinationAccountId).toBe('acc-cash');
    expect(pending[0].destinationAccountNameHint).toBe('Cash');
  });

  it('broadcasts explicit test ping notification and bypasses AI when isTest is true', async () => {
    const aiProvider = createMockAiProvider();
    const walletCache = createMockWalletCache();
    const pendingManager = new PendingTransactionService();
    const messaging = createMockMessaging();

    const handler = new NotificationTransactionHandler(
      aiProvider as any,
      walletCache as any,
      pendingManager,
      messaging as any
    );

    await handler.handleNotificationReceived({
      packageName: 'com.jago',
      title: 'Test Ping (Wallet Forwarder)',
      text: 'Uji coba koneksi push notification',
      timestamp: 1730375400000,
      isTest: true,
    });

    expect(messaging.broadcastNotification).toHaveBeenCalledTimes(1);
    const broadcastArg = vi.mocked(messaging.broadcastNotification).mock.calls[0][0];
    expect(broadcastArg).toContain('🧪 *[TEST PING] Wallet Forwarder*');
    expect(broadcastArg).toContain('Koneksi Webhook Berhasil!');
    expect(broadcastArg).toContain('Tidak ada transaksi yang dicatat ke Wallet.');

    expect(aiProvider.processEmailTransactionMessage).not.toHaveBeenCalled();
    expect(pendingManager.getAllPendingTransactions().length).toBe(0);
  });

  it('broadcasts explicit test ping notification when package is codes.churma.walletforwarder', async () => {
    const aiProvider = createMockAiProvider();
    const walletCache = createMockWalletCache();
    const pendingManager = new PendingTransactionService();
    const messaging = createMockMessaging();

    const handler = new NotificationTransactionHandler(
      aiProvider as any,
      walletCache as any,
      pendingManager,
      messaging as any
    );

    await handler.handleNotificationReceived({
      packageName: 'codes.churma.walletforwarder',
      title: 'Pixel 8 Pro (Forwarder)',
      text: 'Connectivity check',
    });

    expect(messaging.broadcastNotification).toHaveBeenCalledTimes(1);
    const broadcastArg = vi.mocked(messaging.broadcastNotification).mock.calls[0][0];
    expect(broadcastArg).toContain('🧪 *[TEST PING] Wallet Forwarder*');
    expect(broadcastArg).toContain('Pixel 8 Pro (Forwarder)');

    expect(aiProvider.processEmailTransactionMessage).not.toHaveBeenCalled();
    expect(pendingManager.getAllPendingTransactions().length).toBe(0);
  });

  it('delegates handleNotificationReceived in MessageDispatcher seamlessly', async () => {
    const aiProvider = createMockAiProvider();
    const walletCache = createMockWalletCache();
    const pendingManager = new PendingTransactionService();
    const messaging = createMockMessaging();

    const mockContext = {
      config: { defaultCurrency: 'IDR' },
      brain: { provider: aiProvider, categoryContext: undefined, semanticBoundary: undefined },
      wallet: { cache: walletCache, client: undefined, recordPreparation: undefined, history: undefined, summary: undefined },
      pending: pendingManager,
      gateway: messaging,
      email: { correlation: new TransactionCorrelationEngine(), listener: null },
      webhook: null,
    };

    const dispatcher = new MessageDispatcher(mockContext as any);
    await dispatcher.handleNotificationReceived({
      packageName: 'codes.churma.walletforwarder',
      title: 'Dispatcher Test',
      text: 'Ping from dispatcher',
      isTest: true,
    });

    expect(messaging.broadcastNotification).toHaveBeenCalledTimes(1);
    expect(vi.mocked(messaging.broadcastNotification).mock.calls[0][0]).toContain('Dispatcher Test');
  });

  it('records forwarded notification metrics for live pushes and skips them on replay', async () => {
    PrometheusMetricsRegistry.resetInstance();
    const registry = PrometheusMetricsRegistry.getInstance();
    registry.setEnabled(true);

    const handler = new NotificationTransactionHandler(
      createMockAiProvider() as any,
      createMockWalletCache() as any,
      new PendingTransactionService(),
      createMockMessaging() as any
    );

    await handler.handleNotificationReceived({
      packageName: 'codes.churma.walletforwarder',
      title: 'Live Ping',
      text: 'Connectivity check',
      isTest: true,
    });

    await handler.handleNotificationReceived(
      {
        packageName: 'codes.churma.walletforwarder',
        title: 'Replay Ping',
        text: 'Connectivity check',
        isTest: true,
      },
      { isReplay: true }
    );

    const metricsOutput = registry.formatPrometheusMetrics();
    expect(metricsOutput).toContain('wallet_forwarded_notifications_total 1');
    expect(metricsOutput).not.toContain('wallet_last_forwarded_notification_timestamp_seconds 0');
    PrometheusMetricsRegistry.resetInstance();
  });
});
