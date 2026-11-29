import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import {
  applicationLogger,
  buildStructuredEntry,
  normalizeLogContext,
  StructuredLogEntry,
} from '../src/lib/logger.js';

describe('Structured NDJSON Logger and Metadata Mapping', () => {
  const logDir = path.resolve(process.cwd(), 'logs');
  const currentDate = new Date();
  const yearString = currentDate.getFullYear();
  const monthString = String(currentDate.getMonth() + 1).padStart(2, '0');
  const dayString = String(currentDate.getDate()).padStart(2, '0');
  const todayLogFilePath = path.join(logDir, `app-${yearString}-${monthString}-${dayString}.log`);

  describe('normalizeLogContext', () => {
    it('normalizes undefined or null to undefined', () => {
      expect(normalizeLogContext(undefined)).toBeUndefined();
      expect(normalizeLogContext(null)).toBeUndefined();
    });

    it('wraps an Error into { error }', () => {
      const err = new Error('Test failure');
      const normalized = normalizeLogContext(err);
      expect(normalized?.error).toBe(err);
    });

    it('wraps primitives or arrays into { data }', () => {
      expect(normalizeLogContext('plain string')).toEqual({ data: 'plain string' });
      expect(normalizeLogContext([1, 2, 3])).toEqual({ data: [1, 2, 3] });
    });

    it('extracts known structured keys and preserves custom attributes in data', () => {
      const context = {
        scope: 'ai',
        correlationId: 'req-1234',
        durationMs: 450,
        tokens: { input: 100, output: 20, total: 120 },
        status: 'success',
        customField: 'customValue',
      };

      const normalized = normalizeLogContext(context);
      expect(normalized?.scope).toBe('ai');
      expect(normalized?.correlationId).toBe('req-1234');
      expect(normalized?.durationMs).toBe(450);
      expect(normalized?.tokens?.total).toBe(120);
      expect(normalized?.status).toBe('success');
      expect((normalized?.data as Record<string, unknown>)?.customField).toBe('customValue');
    });
  });

  describe('buildStructuredEntry', () => {
    it('creates a compliant 1-line structured log entry with UTC ISO timestamp', () => {
      const entry = buildStructuredEntry('info', 'Telegram message received', {
        scope: 'telegram',
        correlationId: 'tg-chat-991',
        data: { messageLength: 42 },
      });

      expect(entry.level).toBe('info');
      expect(entry.scope).toBe('telegram');
      expect(entry.message).toBe('Telegram message received');
      expect(entry.correlationId).toBe('tg-chat-991');
      expect(entry.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      expect(entry.data).toEqual({ messageLength: 42 });
    });

    it('serializes errors cleanly into error object with single-line stack trace', () => {
      const sampleError = new Error('Database connection failed');
      sampleError.stack = 'Error: Database connection failed\n    at Object.run (/app/src/db.ts:12:5)';

      const entry = buildStructuredEntry('error', 'Operation failed', {
        scope: 'mcp',
        error: sampleError,
      });

      expect(entry.level).toBe('error');
      expect(entry.status).toBe('failure');
      expect(entry.error?.name).toBe('Error');
      expect(entry.error?.message).toBe('Database connection failed');
      expect(entry.error?.stack).toContain('at Object.run');

      // Verify JSON serialization produces single line
      const jsonLine = JSON.stringify(entry);
      expect(jsonLine).not.toContain('\n');
    });

    it('masks bank accounts, PANs, and sensitive credentials in message and data payload', () => {
      const entry = buildStructuredEntry('info', 'Transferred to account 507431877335 with PAN 9360000801144353984', {
        scope: 'mcp',
        data: {
          recipientAccount: '1200012497769',
          telegramToken: '1234567890:ABCdefGHIjklMNOpqrsTUVwxyz123456789',
        },
      });

      expect(entry.message).toContain('5074****7335');
      expect(entry.message).toContain('9360****3984');
      expect(entry.message).not.toContain('507431877335');
      expect(entry.message).not.toContain('9360000801144353984');

      const dataRecord = entry.data as Record<string, unknown>;
      expect(dataRecord.recipientAccount).toBe('1200****7769');
      expect(dataRecord.telegramToken).toBe('[REDACTED_TELEGRAM_TOKEN]');
    });
  });

  describe('file logging integration and NDJSON compliance', () => {
    it('writes valid single-line NDJSON to the log file on disk', () => {
      const marker = `STRUCTURED_TEST_${Math.random().toString(36).slice(2, 8)}`;

      applicationLogger.info('Fast-path execution completed', {
        scope: 'fastpath',
        correlationId: marker,
        durationMs: 145,
        tokens: { total: 0 },
        status: 'success',
        data: { queryType: 'CHECK_BALANCE', accountCount: 3 },
      });

      expect(fs.existsSync(todayLogFilePath)).toBe(true);
      const fileContent = fs.readFileSync(todayLogFilePath, 'utf-8');
      const lines = fileContent.split('\n').filter(Boolean);

      const targetLine = lines.find(line => line.includes(marker));
      expect(targetLine).toBeDefined();

      // Strict validation: Must parse as JSON without error
      const parsedEntry = JSON.parse(targetLine!) as StructuredLogEntry;
      expect(parsedEntry.scope).toBe('fastpath');
      expect(parsedEntry.correlationId).toBe(marker);
      expect(parsedEntry.durationMs).toBe(145);
      expect(parsedEntry.tokens?.total).toBe(0);
      expect(parsedEntry.status).toBe('success');
      expect((parsedEntry.data as Record<string, unknown>).queryType).toBe('CHECK_BALANCE');
    });

    it('flushes cleanly via flushSync without throwing', () => {
      expect(() => applicationLogger.flushSync()).not.toThrow();
    });
  });
});
