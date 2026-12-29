import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  postProcessEmailTransactionResponse,
} from '../src/brain/index.js';
import { AiResponseParseError } from '../src/brain/index.js';
import { FallbackAiProvider } from '../src/brain/index.js';
import { EmailListenerService, DeadLetterQueueItem } from '../src/email/index.js';
import { EmailTransactionHandler } from '../src/core/index.js';
import { PendingTransactionService } from '../src/core/pending.js';
import { TransactionCorrelationEngine } from '../src/email/index.js';
import { BANK_EMAIL_RULES } from '../src/email/index.js';
import { GateEvaluationResult } from '../src/email/index.js';

describe('Email AI Error Propagation, Retry DLQ, and Idempotency', () => {
  const dummyGateResult: GateEvaluationResult = {
    passed: true,
    matchedBankRule: {
      bankKey: 'shopee',
      displayName: 'Shopee',
      senderDomains: ['shopee.co.id'],
      subjectKeywords: ['pembayaranmu berhasil dikonfirmasi'],
      blacklistKeywords: [],
      bodyRequiredPatterns: [],
      amountPriorityPatterns: [],
      referencePatterns: [],
      transferOrTopupKeywords: [],
      ruleCategory: 'MERCHANT_RECEIPT',
      accountNameHint: 'Cash',
    },
    candidateAmount: 38431,
    referenceNumber: '261029VNREYMEW',
    isTransferCandidate: false,
    originalDate: '2026-10-29T15:05:15.000Z',
  };

  describe('postProcessEmailTransactionResponse error handling', () => {
    it('throws AiResponseParseError when AI returns non-JSON text (e.g. guardrail output)', () => {
      expect(() => {
        postProcessEmailTransactionResponse(
          { responseText: 'User Safety: safe' },
          dummyGateResult,
          'Pembayaranmu Berhasil Dikonfirmasi',
          new Date('2026-10-29T15:05:15.000Z'),
          [],
          [],
          'OpenRouter'
        );
      }).toThrowError(AiResponseParseError);
    });

    it('throws AiResponseParseError when AI response is missing isTransaction boolean', () => {
      expect(() => {
        postProcessEmailTransactionResponse(
          { responseText: JSON.stringify({ amount: 38431, counterParty: 'Shopee' }) },
          dummyGateResult,
          'Pembayaranmu Berhasil Dikonfirmasi',
          new Date('2026-10-29T15:05:15.000Z'),
          [],
          [],
          'Gemini'
        );
      }).toThrowError(AiResponseParseError);
    });

    it('cleanly returns parsed non-transaction when AI legitimately decides isTransaction: false', () => {
      const result = postProcessEmailTransactionResponse(
        {
          responseText: JSON.stringify({
            isTransaction: false,
            explanation: 'Newsletter / Promo email',
          }),
        },
        dummyGateResult,
        'Shopee 11.11 Promo',
        new Date('2026-10-29T15:05:15.000Z'),
        [],
        [],
        'Gemini'
      );

      expect(result.isTransaction).toBe(false);
      expect(result.explanation).toContain('Newsletter / Promo');
    });

    it('cleanly parses valid transaction data when AI output conforms to schema', () => {
      const result = postProcessEmailTransactionResponse(
        {
          responseText: JSON.stringify({
            isTransaction: true,
            transactionType: 'EXPENSE',
            amount: 38431,
            counterParty: 'Nu Fit',
            accountNameHint: 'Jago Expense',
            matchedAccountId: 'acc-jago',
            matchedCategoryId: 'cat-clothes',
            matchedCategoryName: 'Clothes & shoes',
            note: '1x Nu Fit - Kaos Kaki Olahraga',
            recordDate: '2026-10-29T15:05:15.000Z',
            referenceNumber: '261029VNREYMEW',
          }),
        },
        dummyGateResult,
        'Pembayaranmu Berhasil Dikonfirmasi',
        new Date('2026-10-29T15:05:15.000Z'),
        [{ id: 'acc-jago', name: 'Jago Expense', currency: 'IDR' }],
        [{ id: 'cat-clothes', name: 'Clothes & shoes' }],
        'Gemini'
      );

      expect(result.isTransaction).toBe(true);
      expect(result.amount).toBe(38431);
      expect(result.counterParty).toBe('Nu Fit');
      expect(result.matchedCategoryId).toBe('cat-clothes');
    });
  });

  describe('FallbackAiProvider failover on parsing errors', () => {
    it('fails over to secondary provider when primary provider returns malformed output', async () => {
      const mockPrimary = {
        providerName: 'PrimaryBroken',
        processEmailTransactionMessage: vi.fn().mockRejectedValue(
          new AiResponseParseError('Failed to parse JSON response: User Safety: safe')
        ),
        processTextMessage: vi.fn(),
        processImageMessage: vi.fn(),
      };

      const mockSecondary = {
        providerName: 'SecondaryHealthy',
        processEmailTransactionMessage: vi.fn().mockResolvedValue({
          isTransaction: true,
          transactionType: 'EXPENSE',
          amount: 38431,
          counterParty: 'Nu Fit',
          accountNameHint: 'Jago Expense',
          matchedAccountId: 'acc-jago',
          note: '1x Nu Fit - Kaos Kaki Olahraga',
          recordDate: '2026-10-29T15:05:15.000Z',
        }),
        processTextMessage: vi.fn(),
        processImageMessage: vi.fn(),
      };

      const fallbackProvider = new FallbackAiProvider([mockPrimary as any, mockSecondary as any]);

      const result = await fallbackProvider.processEmailTransactionMessage(
        dummyGateResult,
        'Pembayaranmu Berhasil Dikonfirmasi',
        'info@mail.shopee.co.id',
        'Clean body text',
        new Date('2026-10-29T15:05:15.000Z'),
        [],
        []
      );

      expect(result.isTransaction).toBe(true);
      expect(result.counterParty).toBe('Nu Fit');
      expect(mockPrimary.processEmailTransactionMessage).toHaveBeenCalledTimes(1);
      expect(mockSecondary.processEmailTransactionMessage).toHaveBeenCalledTimes(1);
    });
  });

  describe('EmailListenerService Retry & Dead Letter Queue (DLQ)', () => {
    function buildRawEmail(messageId: string, subject: string, sender: string, body: string): Buffer {
      const rawEmail = [
        `From: ${sender}`,
        `To: user@example.com`,
        `Subject: ${subject}`,
        `Date: ${new Date().toUTCString()}`,
        `Message-ID: <${messageId}>`,
        'Content-Type: text/plain; charset=utf-8',
        '',
        body,
      ].join('\r\n');

      return Buffer.from(rawEmail, 'utf8');
    }

    it('retries transient failures and routes to DLQ after reaching max attempts', async () => {
      const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wallet-dlq-test-'));
      const recordedDlqItems: DeadLetterQueueItem[] = [];
      let callbackAttempts = 0;

      const messageId = 'failing-message-1@example.com';
      const rawEmail = buildRawEmail(
        messageId,
        'Notifikasi Transaksi',
        'notifications@bankmandiri.co.id',
        'Nominal: Rp 75.000\nNo. Referensi: REF-FAIL-99'
      );

      try {
        const service = new EmailListenerService(
          'imap.example.com',
          993,
          'user@example.com',
          'password',
          10,
          async () => {
            callbackAttempts += 1;
            throw new Error(`Persistent failure attempt ${callbackAttempts}`);
          },
          cacheDir,
          undefined,
          undefined,
          3, // max retry attempts
          dlqItem => {
            recordedDlqItems.push(dlqItem);
          }
        );

        // Attach fake IMAP client
        (service as any).imapClient = {
          usable: true,
          search: async () => [1],
          fetchOne: async () => ({
            source: rawEmail,
            internalDate: new Date(),
            envelope: { from: [{ address: 'notifications@bankmandiri.co.id' }], messageId: `<${messageId}>` },
          }),
        };

        // Scan 1: Attempt 1
        await service.scanRecentMessages();
        expect(callbackAttempts).toBe(1);
        expect(service.getFailedAttemptCount(messageId)).toBe(1);
        expect(service.isMessageAlreadyProcessed(messageId)).toBe(false);
        expect(service.getDeadLetterQueue()).toHaveLength(0);

        // Scan 2: Attempt 2
        await service.scanRecentMessages();
        expect(callbackAttempts).toBe(2);
        expect(service.getFailedAttemptCount(messageId)).toBe(2);
        expect(service.isMessageAlreadyProcessed(messageId)).toBe(false);
        expect(service.getDeadLetterQueue()).toHaveLength(0);

        // Scan 3: Attempt 3 (Reaches max attempts -> DLQ)
        await service.scanRecentMessages();
        expect(callbackAttempts).toBe(3);
        expect(service.isMessageAlreadyProcessed(messageId)).toBe(true);
        expect(service.getDeadLetterQueue()).toHaveLength(1);
        expect(recordedDlqItems).toHaveLength(1);
        expect(recordedDlqItems[0].messageId).toBe(`<${messageId}>`);
        expect(recordedDlqItems[0].attempts).toBe(3);
        expect(recordedDlqItems[0].lastError).toContain('Persistent failure attempt 3');

        // Scan 4: Terminal check -> Message is marked processed, no further callback calls
        await service.scanRecentMessages();
        expect(callbackAttempts).toBe(3); // Unchanged!
      } finally {
        fs.rmSync(cacheDir, { recursive: true, force: true });
      }
    });

    it('resets failure tracking when candidate succeeds on retry before max attempts', async () => {
      const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wallet-retry-recovery-'));
      let callbackAttempts = 0;

      const messageId = 'transient-recover@example.com';
      const rawEmail = buildRawEmail(
        messageId,
        'Notifikasi Transaksi',
        'notifications@bankmandiri.co.id',
        'Nominal: Rp 45.000\nNo. Referensi: REF-REC-12'
      );

      try {
        const service = new EmailListenerService(
          'imap.example.com',
          993,
          'user@example.com',
          'password',
          10,
          async () => {
            callbackAttempts += 1;
            if (callbackAttempts === 1) {
              throw new Error('Transient network timeout');
            }
          },
          cacheDir,
          undefined,
          undefined,
          3
        );

        (service as any).imapClient = {
          usable: true,
          search: async () => [1],
          fetchOne: async () => ({
            source: rawEmail,
            internalDate: new Date(),
            envelope: { from: [{ address: 'notifications@bankmandiri.co.id' }], messageId: `<${messageId}>` },
          }),
        };

        // Scan 1: Fails
        await service.scanRecentMessages();
        expect(callbackAttempts).toBe(1);
        expect(service.getFailedAttemptCount(messageId)).toBe(1);
        expect(service.isMessageAlreadyProcessed(messageId)).toBe(false);

        // Scan 2: Succeeds
        await service.scanRecentMessages();
        expect(callbackAttempts).toBe(2);
        expect(service.getFailedAttemptCount(messageId)).toBe(0); // Cleared!
        expect(service.isMessageAlreadyProcessed(messageId)).toBe(true); // Persisted!
        expect(service.getDeadLetterQueue()).toHaveLength(0); // Not in DLQ!
      } finally {
        fs.rmSync(cacheDir, { recursive: true, force: true });
      }
    });

    it('re-queues DLQ records for a fresh extraction attempt without duplicating tickets', async () => {
      const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wallet-dlq-requeue-'));
      const recordedDlqItems: DeadLetterQueueItem[] = [];
      let callbackAttempts = 0;

      const messageId = 'dlq-requeue@example.com';
      const rawEmail = buildRawEmail(
        messageId,
        'Notifikasi Transaksi',
        'notifications@bankmandiri.co.id',
        'Nominal: Rp 99.000\nNo. Referensi: REF-DLQ-77'
      );

      try {
        const service = new EmailListenerService(
          'imap.example.com',
          993,
          'user@example.com',
          'password',
          10,
          async () => {
            callbackAttempts += 1;
            if (callbackAttempts <= 3) {
              throw new Error('Transient timeout attempt');
            }
          },
          cacheDir,
          undefined,
          undefined,
          3,
          dlqItem => {
            recordedDlqItems.push(dlqItem);
          }
        );

        (service as any).imapClient = {
          usable: true,
          search: async () => [1],
          fetchOne: async () => ({
            source: rawEmail,
            internalDate: new Date(),
            envelope: { from: [{ address: 'notifications@bankmandiri.co.id' }], messageId: `<${messageId}>` },
          }),
        };

        for (let scan = 0; scan < 3; scan++) {
          await service.scanRecentMessages();
        }
        expect(service.getDeadLetterQueue()).toHaveLength(1);
        expect(recordedDlqItems).toHaveLength(1);
        expect(service.isMessageAlreadyProcessed(messageId)).toBe(true);

        const requeuedItems = service.retryDeadLetterQueue();
        expect(requeuedItems).toHaveLength(1);
        expect(requeuedItems[0].messageId).toBe(`<${messageId}>`);
        expect(service.getDeadLetterQueue()).toHaveLength(0);
        expect(service.getFailedAttemptCount(messageId)).toBe(0);
        expect(service.isMessageAlreadyProcessed(messageId)).toBe(false);

        await service.scanRecentMessages();
        expect(callbackAttempts).toBe(4);
        expect(service.isMessageAlreadyProcessed(messageId)).toBe(true);
        expect(service.getDeadLetterQueue()).toHaveLength(0);
      } finally {
        fs.rmSync(cacheDir, { recursive: true, force: true });
      }
    });

    it('returns zero when asked to retry an empty DLQ', () => {
      const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wallet-dlq-empty-'));
      try {
        const service = new EmailListenerService(
          'imap.example.com',
          993,
          'user@example.com',
          'password',
          10,
          async () => undefined,
          cacheDir
        );
        expect(service.retryDeadLetterQueue()).toEqual([]);
        expect(service.getOldestDeadLetterAgeMinutes()).toBeNull();
      } finally {
        fs.rmSync(cacheDir, { recursive: true, force: true });
      }
    });

    it('restores unprocessed DLQ items that the retry scan could not reach', () => {
      const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wallet-dlq-restore-'));
      try {
        const service = new EmailListenerService(
          'imap.example.com',
          993,
          'user@example.com',
          'password',
          10,
          async () => undefined,
          cacheDir
        );

        const dlqItem: DeadLetterQueueItem = {
          messageId: '<old-failure@example.com>',
          subject: 'Pembayaran Berhasil!',
          sender: 'noreply.livin@bankmandiri.co.id',
          date: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(),
          attempts: 3,
          lastError: 'Error: custom error (gemini-only): canceled',
          failedAt: new Date().toISOString(),
        };
        (service as any).deadLetterQueue = [dlqItem];

        expect(service.getOldestDeadLetterAgeMinutes()).toBeGreaterThanOrEqual(179);

        const requeued = service.retryDeadLetterQueue();
        expect(requeued).toHaveLength(1);
        expect(service.getDeadLetterQueue()).toHaveLength(0);

        // Scan could not reach the email (IMAP unavailable) -> put it back.
        const restored = service.restoreDeadLetterQueueItems(requeued);
        expect(restored).toBe(1);
        expect(service.getDeadLetterQueue()).toHaveLength(1);
        expect(service.getDeadLetterQueue()[0].messageId).toBe('<old-failure@example.com>');
      } finally {
        fs.rmSync(cacheDir, { recursive: true, force: true });
      }
    });

    it('does not restore a DLQ item that the retry scan already processed successfully', () => {
      const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wallet-dlq-processed-'));
      try {
        const service = new EmailListenerService(
          'imap.example.com',
          993,
          'user@example.com',
          'password',
          10,
          async () => undefined,
          cacheDir
        );

        const dlqItem: DeadLetterQueueItem = {
          messageId: '<success@example.com>',
          subject: 'Pembayaran Berhasil!',
          sender: 'noreply.livin@bankmandiri.co.id',
          date: new Date().toISOString(),
          attempts: 3,
          lastError: 'Error: custom error (gemini-only): canceled',
          failedAt: new Date().toISOString(),
        };
        (service as any).deadLetterQueue = [dlqItem];

        const requeued = service.retryDeadLetterQueue();
        service.markMessageAsProcessed('<success@example.com>');

        expect(service.restoreDeadLetterQueueItems(requeued)).toBe(0);
        expect(service.getDeadLetterQueue()).toHaveLength(0);
      } finally {
        fs.rmSync(cacheDir, { recursive: true, force: true });
      }
    });

    it('retries a DLQ email older than the scan window instead of dropping it at the cutoff', async () => {
      const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wallet-dlq-old-'));
      const detectedMessages: string[] = [];

      const messageId = 'old-failure@example.com';
      const threeHoursAgo = new Date(Date.now() - 3 * 60 * 60 * 1000);
      const rawEmail = [
        'From: noreply.livin@bankmandiri.co.id',
        'To: user@example.com',
        'Subject: Pembayaran Berhasil!',
        `Date: ${threeHoursAgo.toUTCString()}`,
        `Message-ID: <${messageId}>`,
        'Content-Type: text/plain; charset=utf-8',
        '',
        'Nominal: Rp 120.000\nNo. Referensi: REF-OLD-01',
      ].join('\r\n');

      try {
        const service = new EmailListenerService(
          'imap.example.com',
          993,
          'user@example.com',
          'password',
          10,
          async event => {
            detectedMessages.push(event.rawMessageId);
          },
          cacheDir
        );

        (service as any).deadLetterQueue = [
          {
            messageId: `<${messageId}>`,
            subject: 'Pembayaran Berhasil!',
            sender: 'noreply.livin@bankmandiri.co.id',
            date: threeHoursAgo.toISOString(),
            attempts: 3,
            lastError: 'Error: custom error (gemini-only): canceled',
            failedAt: new Date().toISOString(),
          },
        ];
        service.markMessageAsProcessed(`<${messageId}>`);

        service.retryDeadLetterQueue();
        expect(service.getOldestDeadLetterAgeMinutes()).toBeNull();

        (service as any).imapClient = {
          usable: true,
          search: async () => [1],
          fetchOne: async () => ({
            source: Buffer.from(rawEmail, 'utf8'),
            internalDate: threeHoursAgo,
            envelope: { from: [{ address: 'noreply.livin@bankmandiri.co.id' }], messageId: `<${messageId}>` },
          }),
        };

        await service.scanRecentMessages();

        expect(detectedMessages).toEqual([`<${messageId}>`]);
        expect(service.getDeadLetterQueue()).toHaveLength(0);
        expect(service.isMessageAlreadyProcessed(`<${messageId}>`)).toBe(true);
        expect((service as any).forcedRetryMessageIdSet.size).toBe(0);
      } finally {
        fs.rmSync(cacheDir, { recursive: true, force: true });
      }
    });

    it('keeps cutoff rejection for non-DLQ old emails and clears forced-retry markers on Gate 1 reject, restore, clear, and empty IDs', async () => {
      const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wallet-dlq-markers-'));
      const detectedMessages: string[] = [];
      const threeHoursAgo = new Date(Date.now() - 3 * 60 * 60 * 1000);

      const makeRawEmail = (id: string, body: string) =>
        [
          'From: noreply.livin@bankmandiri.co.id',
          'To: user@example.com',
          'Subject: Pembayaran Berhasil!',
          `Date: ${threeHoursAgo.toUTCString()}`,
          `Message-ID: <${id}>`,
          'Content-Type: text/plain; charset=utf-8',
          '',
          body,
        ].join('\r\n');

      const nonDlqId = 'non-dlq-old@example.com';
      const dupRefId = 'dlq-dup-ref@example.com';
      const restoreId = 'dlq-restore@example.com';
      const terminalId = 'dlq-terminal@example.com';

      try {
        const service = new EmailListenerService(
          'imap.example.com',
          993,
          'user@example.com',
          'password',
          10,
          async event => {
            detectedMessages.push(event.rawMessageId);
            if (event.rawMessageId === `<${terminalId}>` || event.rawMessageId === `<${restoreId}>`) {
              throw new Error('downstream failure');
            }
          },
          cacheDir
        );

        service.recordProcessedTransaction(undefined, 'REFDUP01');
        (service as any).deadLetterQueue = [
          {
            messageId: '',
            subject: 'Empty ID',
            sender: 'noreply.livin@bankmandiri.co.id',
            date: threeHoursAgo.toISOString(),
            attempts: 3,
            lastError: 'err',
            failedAt: new Date().toISOString(),
          },
          {
            messageId: `<${dupRefId}>`,
            subject: 'Pembayaran Berhasil!',
            sender: 'noreply.livin@bankmandiri.co.id',
            date: threeHoursAgo.toISOString(),
            attempts: 3,
            lastError: 'err',
            failedAt: new Date().toISOString(),
          },
          {
            messageId: `<${restoreId}>`,
            subject: 'Pembayaran Berhasil!',
            sender: 'noreply.livin@bankmandiri.co.id',
            date: threeHoursAgo.toISOString(),
            attempts: 3,
            lastError: 'err',
            failedAt: new Date().toISOString(),
          },
        ];

        const requeued = service.retryDeadLetterQueue();
        expect((service as any).forcedRetryMessageIdSet.has('')).toBe(false);
        expect((service as any).forcedRetryMessageIdSet.has(dupRefId)).toBe(true);
        expect((service as any).forcedRetryMessageIdSet.has(restoreId)).toBe(true);

        const emails = new Map<string, { id: string; raw: string }>([
          ['1', { id: nonDlqId, raw: makeRawEmail(nonDlqId, 'Nominal: Rp 50.000\nNo. Referensi: REF-NON-DLQ') }],
          ['2', { id: dupRefId, raw: makeRawEmail(dupRefId, 'Nominal: Rp 60.000\nNo. Referensi: REFDUP01') }],
          ['3', { id: restoreId, raw: makeRawEmail(restoreId, 'Nominal: Rp 70.000\nNo. Referensi: REF-RESTORE-01') }],
        ]);
        (service as any).imapClient = {
          usable: true,
          search: async () => [1, 2, 3],
          fetchOne: async (uid: string | number) => {
            const entry = emails.get(String(uid))!;
            return {
              source: Buffer.from(entry.raw, 'utf8'),
              internalDate: threeHoursAgo,
              envelope: { from: [{ address: 'noreply.livin@bankmandiri.co.id' }], messageId: `<${entry.id}>` },
            };
          },
        };

        await service.scanRecentMessages();

        // Non-DLQ old email stays rejected at Gate 1 cutoff; dup-ref DLQ email is rejected and cleared.
        expect(detectedMessages).toEqual([`<${restoreId}>`]);
        expect(service.isMessageAlreadyProcessed(`<${nonDlqId}>`)).toBe(true);
        expect((service as any).forcedRetryMessageIdSet.has(dupRefId)).toBe(false);

        // Restoring the failed retry puts it back in DLQ and clears its forced-retry marker,
        // preventing a later background poll from retrying it outside /retrydlq.
        expect(service.restoreDeadLetterQueueItems(requeued.filter(item => item.messageId))).toBe(1);
        expect((service as any).forcedRetryMessageIdSet.has(restoreId)).toBe(false);

        detectedMessages.length = 0;
        await service.scanRecentMessages();
        expect(detectedMessages).toEqual([]);
        expect(service.getDeadLetterQueue()).toHaveLength(1);

        // Terminal DLQ re-entry via maxRetryAttempts clears the forced-retry marker.
        (service as any).maxRetryAttempts = 1;
        (service as any).deadLetterQueue = [
          {
            messageId: `<${terminalId}>`,
            subject: 'Pembayaran Berhasil!',
            sender: 'noreply.livin@bankmandiri.co.id',
            date: threeHoursAgo.toISOString(),
            attempts: 1,
            lastError: 'err',
            failedAt: new Date().toISOString(),
          },
        ];
        service.retryDeadLetterQueue();
        expect((service as any).forcedRetryMessageIdSet.has(terminalId)).toBe(true);
        (service as any).imapClient = {
          usable: true,
          search: async () => [4],
          fetchOne: async () => ({
            source: Buffer.from(makeRawEmail(terminalId, 'Nominal: Rp 80.000\nNo. Referensi: REF-TERM-01'), 'utf8'),
            internalDate: threeHoursAgo,
            envelope: { from: [{ address: 'noreply.livin@bankmandiri.co.id' }], messageId: `<${terminalId}>` },
          }),
        };
        await service.scanRecentMessages();
        expect((service as any).forcedRetryMessageIdSet.has(terminalId)).toBe(false);
        expect(service.getDeadLetterQueue()).toHaveLength(1);

        // clearDeadLetterQueue wipes any remaining forced-retry markers.
        service.retryDeadLetterQueue();
        expect((service as any).forcedRetryMessageIdSet.has(terminalId)).toBe(true);
        service.clearDeadLetterQueue();
        expect((service as any).forcedRetryMessageIdSet.size).toBe(0);
      } finally {
        fs.rmSync(cacheDir, { recursive: true, force: true });
      }
    });

    it('persists cleared DLQ and processed marks across a service restart', () => {
      const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wallet-dlq-persist-'));
      try {
        const service = new EmailListenerService(
          'imap.example.com',
          993,
          'user@example.com',
          'password',
          10,
          async () => undefined,
          cacheDir
        );

        const messageId = '<persisted@example.com>';
        (service as any).deadLetterQueue = [
          {
            messageId,
            subject: 'Pembayaran Berhasil!',
            sender: 'noreply.livin@bankmandiri.co.id',
            date: new Date().toISOString(),
            attempts: 3,
            lastError: 'Error: custom error (gemini-only): canceled',
            failedAt: new Date().toISOString(),
          },
        ];
        service.markMessageAsProcessed(messageId);
        service.retryDeadLetterQueue();

        const restarted = new EmailListenerService(
          'imap.example.com',
          993,
          'user@example.com',
          'password',
          10,
          async () => undefined,
          cacheDir
        );

        expect(restarted.getDeadLetterQueue()).toHaveLength(0);
        expect(restarted.isMessageAlreadyProcessed(messageId)).toBe(false);
      } finally {
        fs.rmSync(cacheDir, { recursive: true, force: true });
      }
    });
  });

  describe('Idempotency on Retry', () => {
    function createMockWalletCache() {
      return {
        getAccounts: vi.fn().mockReturnValue([
          { id: 'acc-jago', name: 'Jago Expense', currency: 'IDR' },
          { id: 'acc-cash', name: 'Cash', currency: 'IDR' },
        ]),
        getCategories: vi.fn().mockReturnValue([
          { id: 'cat-clothes', name: 'Clothes & shoes' },
          { id: 'cat-general', name: 'Shopping' },
        ]),
        getLabels: vi.fn().mockReturnValue([]),
      };
    }

    it('merges seamlessly into pending transaction created in the meantime without duplicating tickets', async () => {
      const pendingService = new PendingTransactionService();
      const correlationService = new TransactionCorrelationEngine();
      const mockMessaging = {
        broadcastNotification: vi.fn().mockResolvedValue(undefined),
        sendMessage: vi.fn().mockResolvedValue(undefined),
      };

      const mockAiProvider = {
        providerName: 'mock-ai',
        processEmailTransactionMessage: vi.fn().mockResolvedValue({
          isTransaction: true,
          transactionType: 'EXPENSE',
          amount: 38431,
          counterParty: 'Nu Fit (Shopee)',
          accountNameHint: 'Cash',
          matchedAccountId: 'acc-cash',
          matchedCategoryId: 'cat-clothes',
          matchedCategoryName: 'Clothes & shoes',
          note: '1x Nu Fit - Kaos Kaki Olahraga',
          recordDate: '2026-10-29T15:05:15.000Z',
          referenceNumber: '261029VNREYMEW',
        }),
        processTextMessage: vi.fn(),
        processImageMessage: vi.fn(),
      };

      // Step 1: Bank debit card transaction arrived earlier and created pending ticket #1
      const initialPending = pendingService.addPendingTransaction({
        sourceType: 'EMAIL',
        bankDisplayName: 'Bank Jago',
        accountNameHint: 'Jago Expense',
        matchedAccountId: 'acc-jago',
        amount: -38431,
        currency: 'IDR',
        transactionType: 'EXPENSE',
        counterParty: 'Jago Debit Card',
        note: 'Transaksi kartu debit Jago sebesar Rp38.431',
        recordDate: '2026-10-29T15:05:13.000Z',
        matchedCategoryId: 'cat-general',
        matchedCategoryName: 'Shopping',
        referenceNumbers: [],
        evidenceSources: ['EMAIL_BANK'],
      });

      expect(pendingService.getAllPendingTransactions()).toHaveLength(1);
      expect(initialPending.ticketId).toBe(1);

      // Step 2: Shopee email retries after transient failure and runs through handler
      const handler = new EmailTransactionHandler(
        mockAiProvider as any,
        createMockWalletCache() as any,
        pendingService,
        mockMessaging as any,
        'IDR',
        correlationService
      );

      await handler.handleEmailTransactionDetected({
        gateResult: dummyGateResult,
        emailSubject: 'Pembayaranmu Berhasil Dikonfirmasi',
        emailSender: 'info@mail.shopee.co.id',
        emailDate: new Date('2026-10-29T15:05:15.000Z'),
        cleanedBodyText: 'Nu Fit Kaos Kaki Olahraga Rp 38.431',
        rawMessageId: '<shopee-261029VNREYMEW@mail.shopee.co.id>',
      });

      // Verification: Still exactly 1 pending transaction, successfully fused!
      const allPending = pendingService.getAllPendingTransactions();
      expect(allPending).toHaveLength(1);
      expect(allPending[0].ticketId).toBe(1);
      expect(allPending[0].counterParty).toBe('Nu Fit (Shopee)');
      expect(allPending[0].note).toBe('1x Nu Fit - Kaos Kaki Olahraga');
      expect(allPending[0].referenceNumbers).toContain('261029VNREYMEW');
      expect(mockMessaging.broadcastNotification).toHaveBeenCalledWith(
        expect.stringContaining('Diperbarui via 📩 Shopee'),
        expect.anything()
      );
    });

    it('attaches cleanly to existing Wallet record if user confirmed bank transaction earlier', async () => {
      const pendingService = new PendingTransactionService();
      const correlationService = new TransactionCorrelationEngine();
      const mockMessaging = {
        broadcastNotification: vi.fn().mockResolvedValue(undefined),
        sendMessage: vi.fn().mockResolvedValue(undefined),
      };

      const mockWalletClient = {
        fetchRecords: vi.fn().mockResolvedValue({
          records: [
            {
              id: 'rec-wallet-jago-99',
              amount: -38431,
              currency: 'IDR',
              recordType: 'expense',
              recordDate: '2026-10-29T15:05:13.000Z',
              accountId: 'acc-jago',
              note: 'Debit Card Jago',
            },
          ],
        }),
      };

      const mockAiProvider = {
        providerName: 'mock-ai',
        processEmailTransactionMessage: vi.fn().mockResolvedValue({
          isTransaction: true,
          transactionType: 'EXPENSE',
          amount: 38431,
          counterParty: 'Shopee',
          accountNameHint: 'Jago Expense',
          matchedAccountId: 'acc-jago',
          matchedCategoryId: 'cat-clothes',
          matchedCategoryName: 'Clothes & shoes',
          note: 'Kaos Kaki',
          recordDate: '2026-10-29T15:05:15.000Z',
          referenceNumber: '261029VNREYMEW',
        }),
        processTextMessage: vi.fn(),
        processImageMessage: vi.fn(),
      };

      const handler = new EmailTransactionHandler(
        mockAiProvider as any,
        createMockWalletCache() as any,
        pendingService,
        mockMessaging as any,
        'IDR',
        correlationService,
        undefined,
        mockWalletClient as any
      );

      await handler.handleEmailTransactionDetected({
        gateResult: dummyGateResult,
        emailSubject: 'Pembayaranmu Berhasil Dikonfirmasi',
        emailSender: 'info@mail.shopee.co.id',
        emailDate: new Date('2026-10-29T15:05:15.000Z'),
        cleanedBodyText: 'Shopee Rp 38.431',
        rawMessageId: '<shopee-261029VNREYMEW@mail.shopee.co.id>',
      });

      // No new pending item created
      expect(pendingService.getAllPendingTransactions()).toHaveLength(0);
      expect(mockMessaging.broadcastNotification).toHaveBeenCalledWith(
        expect.stringContaining('sudah tercatat di Wallet!')
      );
    });
  });
});
