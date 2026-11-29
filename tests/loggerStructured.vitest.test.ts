import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import {
  applicationLogger,
  buildStructuredEntry,
  normalizeLogContext,
  purgeExpiredLogFiles,
  installConsoleInterceptors,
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

    it('preserves array data payload when combined with custom context attributes', () => {
      const context = {
        data: ['rec_1', 'rec_2'],
        source: 'webhook',
        scope: 'mcp',
      };

      const normalized = normalizeLogContext(context);
      expect(normalized?.scope).toBe('mcp');
      expect(normalized?.data).toEqual({
        payload: ['rec_1', 'rec_2'],
        source: 'webhook',
      });
    });

    it('preserves primitive string data payload when combined with custom context attributes', () => {
      const context = {
        data: 'RAW_DATA_PAYLOAD',
        channel: 'telegram',
      };

      const normalized = normalizeLogContext(context);
      expect(normalized?.data).toEqual({
        payload: 'RAW_DATA_PAYLOAD',
        channel: 'telegram',
      });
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

      const jsonLine = JSON.stringify(entry);
      expect(jsonLine).not.toContain('\n');
    });

    it('handles non-Error error objects and primitives in context', () => {
      const customErrObj = { name: 'CustomError', message: 'Custom failure message', code: 504 };
      const entryFromObj = buildStructuredEntry('error', 'Service failure', {
        error: customErrObj,
      });

      expect(entryFromObj.error?.name).toBe('CustomError');
      expect(entryFromObj.error?.message).toBe('Custom failure message');
      expect(entryFromObj.error?.code).toBe(504);

      const entryFromStr = buildStructuredEntry('fatal', 'Crash failure', {
        error: 'Raw error string',
      });
      expect(entryFromStr.error?.name).toBe('Error');
      expect(entryFromStr.error?.message).toBe('Raw error string');
      expect(entryFromStr.status).toBe('failure');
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

  describe('applicationLogger API methods', () => {
    it('logs debug, warn, error, fatal, and success levels', () => {
      const marker = `LOGGER_METHODS_${Math.random().toString(36).slice(2, 8)}`;

      applicationLogger.debug(`Debug event [${marker}]`, { scope: 'system' });
      applicationLogger.warn(`Warning event [${marker}]`, { scope: 'security' });
      applicationLogger.error(`Error event [${marker}]`, new Error('Simulated failure'));
      applicationLogger.fatal(`Fatal event [${marker}]`, { scope: 'system' });
      applicationLogger.success(`Success event [${marker}]`, { durationMs: 200 });

      const fileContent = fs.readFileSync(todayLogFilePath, 'utf-8');
      expect(fileContent).toContain(`Debug event [${marker}]`);
      expect(fileContent).toContain(`Warning event [${marker}]`);
      expect(fileContent).toContain(`Error event [${marker}]`);
      expect(fileContent).toContain(`Fatal event [${marker}]`);
      expect(fileContent).toContain(`Success event [${marker}]`);
    });

    it('supports standard scoped logging: telegram, ai, mcp, security', () => {
      const marker = `SCOPED_${Math.random().toString(36).slice(2, 8)}`;

      applicationLogger.info(`Telegram message received [${marker}]`, { scope: 'telegram' });
      applicationLogger.info(`AI reasoning completed [${marker}]`, { scope: 'ai' });
      applicationLogger.info(`MCP tool dispatched [${marker}]`, { scope: 'mcp' });
      applicationLogger.warn(`Security blocked access [${marker}]`, { scope: 'security' });

      const fileContent = fs.readFileSync(todayLogFilePath, 'utf-8');
      expect(fileContent).toContain(`Telegram message received [${marker}]`);
      expect(fileContent).toContain(`AI reasoning completed [${marker}]`);
      expect(fileContent).toContain(`MCP tool dispatched [${marker}]`);
      expect(fileContent).toContain(`Security blocked access [${marker}]`);
    });

    it('supports fileDetail with various log level tags', () => {
      const marker = `FILE_DETAIL_${Math.random().toString(36).slice(2, 8)}`;

      applicationLogger.fileDetail('warn', `Warning detail [${marker}]`, { warningCode: 'W1' });
      applicationLogger.fileDetail('info', `Info detail [${marker}]`, { infoCode: 'I1' });
      applicationLogger.fileDetail('fatal', `Fatal detail [${marker}]`, { fatalCode: 'F1' });
      applicationLogger.fileDetail('error', `Error detail [${marker}]`, { errorCode: 'E1' });
      applicationLogger.fileDetail('custom_scope', `Custom detail [${marker}]`, { custom: true });

      const fileContent = fs.readFileSync(todayLogFilePath, 'utf-8');
      expect(fileContent).toContain(`Warning detail [${marker}]`);
      expect(fileContent).toContain(`Info detail [${marker}]`);
      expect(fileContent).toContain(`Fatal detail [${marker}]`);
      expect(fileContent).toContain(`Error detail [${marker}]`);
      expect(fileContent).toContain(`Custom detail [${marker}]`);
    });

    it('supports applicationLogger.structured directly writing entries', () => {
      const marker = `DIRECT_STRUCTURED_${Math.random().toString(36).slice(2, 8)}`;

      applicationLogger.structured({
        timestamp: new Date().toISOString(),
        level: 'info',
        scope: 'webhook',
        message: `Direct structured entry [${marker}]`,
        correlationId: 'req-dir-1',
        durationMs: 95,
        status: 'success',
        data: { package: 'com.bca' },
      });

      const fileContent = fs.readFileSync(todayLogFilePath, 'utf-8');
      expect(fileContent).toContain(`Direct structured entry [${marker}]`);
      expect(fileContent).toContain('"package":"com.bca"');
    });

    it('flushes cleanly via flushSync without throwing', () => {
      expect(() => applicationLogger.flushSync()).not.toThrow();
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

      const parsedEntry = JSON.parse(targetLine!) as StructuredLogEntry;
      expect(parsedEntry.scope).toBe('fastpath');
      expect(parsedEntry.correlationId).toBe(marker);
      expect(parsedEntry.durationMs).toBe(145);
      expect(parsedEntry.tokens?.total).toBe(0);
      expect(parsedEntry.status).toBe('success');
      expect((parsedEntry.data as Record<string, unknown>).queryType).toBe('CHECK_BALANCE');
    });
  });

  describe('purgeExpiredLogFiles and installConsoleInterceptors', () => {
    it('purges log files older than retention days', () => {
      const oldDate = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
      const oldYear = oldDate.getFullYear();
      const oldMonth = String(oldDate.getMonth() + 1).padStart(2, '0');
      const oldDay = String(oldDate.getDate()).padStart(2, '0');
      const oldLogFilePath = path.join(logDir, `app-${oldYear}-${oldMonth}-${oldDay}.log`);

      fs.writeFileSync(oldLogFilePath, '{"old":true}\n', 'utf-8');
      // Set access and modification time to 10 days ago
      const tenDaysAgoTime = (Date.now() - 10 * 24 * 60 * 60 * 1000) / 1000;
      fs.utimesSync(oldLogFilePath, tenDaysAgoTime, tenDaysAgoTime);

      expect(fs.existsSync(oldLogFilePath)).toBe(true);
      purgeExpiredLogFiles(7);
      expect(fs.existsSync(oldLogFilePath)).toBe(false);
    });

    it('intercepts signal protocol logs when console interceptors installed', () => {
      installConsoleInterceptors();
      // Should be idempotent
      installConsoleInterceptors();

      const interceptMarker = `INTERCEPT_${Math.random().toString(36).slice(2, 8)}`;
      console.info(`Closing session: ${interceptMarker}`, { sessionId: '123' });
      console.warn(`Closing open session in favor of incoming prekey bundle: ${interceptMarker}`);
      console.info(`Standard normal info message [${interceptMarker}]`);

      const fileContent = fs.readFileSync(todayLogFilePath, 'utf-8');
      expect(fileContent).toContain('Signal Protocol: Closing session');
      expect(fileContent).toContain('Signal Protocol: Closing open session in favor of incoming prekey bundle');
    });
  });
});
