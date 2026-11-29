import fs from 'fs';
import path from 'path';
import {
  StandardLogLevel,
  StandardLogScope,
  StructuredErrorPayload,
  StructuredLogEntry,
  TokenUsageMetrics,
  LogContext,
} from './loggerTypes.js';

export * from './loggerTypes.js';

const LOG_DIRECTORY_PATH = path.resolve(process.cwd(), 'logs');

/**
 * Ensures the logs directory exists
 */
function ensureLogDirectoryExists(): void {
  if (!fs.existsSync(LOG_DIRECTORY_PATH)) {
    fs.mkdirSync(LOG_DIRECTORY_PATH, { recursive: true });
  }
}

/**
 * Gets the filepath for the current day's log file (e.g. logs/app-2026-09-06.log)
 */
function getCurrentLogFilePath(): string {
  ensureLogDirectoryExists();
  const currentDate = new Date();
  const year = currentDate.getFullYear();
  const month = String(currentDate.getMonth() + 1).padStart(2, '0');
  const day = String(currentDate.getDate()).padStart(2, '0');
  const dateString = `${year}-${month}-${day}`;
  return path.join(LOG_DIRECTORY_PATH, `app-${dateString}.log`);
}

/**
 * Redacts known sensitive patterns (tokens, passwords, authorization headers, keys) from log strings
 */
export function redactSensitiveData(rawText: string): string {
  if (!rawText || typeof rawText !== 'string') {
    return String(rawText || '');
  }

  return rawText
    // Telegram Bot Token pattern: e.g. 123456789:ABCdefGHIjklMNOpqrsTUVwxyz123456789
    .replace(/(?:bot)?(\d{8,10}:[A-Za-z0-9_-]{35})/gi, '[REDACTED_TELEGRAM_TOKEN]')
    // Authorization: Bearer <token>
    .replace(/(bearer\s+)[A-Za-z0-9_.-]+/gi, '$1[REDACTED_TOKEN]')
    // Common credential key-value patterns: token=..., password=..., secret=..., access_token=...
    .replace(
      /((?:access_token|password|secret|token|api_key|apiKey|bot_token)\s*[:=]\s*["']?)([^"'\s,;]+)(["']?)/gi,
      '$1[REDACTED]$3'
    );
}

/**
 * Checks whether a property key matches known sensitive financial identifiers
 */
export function isSensitivePropertyKey(propertyKeyName: string): boolean {
  if (!propertyKeyName || typeof propertyKeyName !== 'string') {
    return false;
  }
  const normalizedKeyName = propertyKeyName.toLowerCase().replace(/[^a-z0-9]/g, '');
  const sensitiveKeyList = [
    'bankaccountnumber',
    'bankaccount',
    'accountnumber',
    'accountno',
    'accno',
    'customerpan',
    'merchantpan',
    'pan',
    'sourceoffund',
    'cardnumber',
    'cardpan',
  ];
  return sensitiveKeyList.includes(normalizedKeyName);
}

/**
 * Checks whether a property key represents non-sensitive metadata (e.g. amounts, timestamps, transaction IDs)
 * that must be preserved without digit pattern masking.
 */
export function isExemptPropertyKey(propertyKeyName: string): boolean {
  if (!propertyKeyName || typeof propertyKeyName !== 'string') {
    return false;
  }
  const normalizedKeyName = propertyKeyName.toLowerCase().replace(/[^a-z0-9]/g, '');
  const exemptKeyList = [
    'amount',
    'balance',
    'spentamount',
    'limitamount',
    'currentbalance',
    'rawcurrentbalance',
    'total',
    'succeeded',
    'failed',
    'id',
    'accountid',
    'transactionid',
    'recordid',
    'categoryid',
    'parentcategoryid',
    'categoryname',
    'name',
    'timestamp',
    'mtimems',
    'executiondurationmilliseconds',
    'duration',
    'durationms',
    'date',
    'recorddate',
    'time',
    'currency',
    'currencycode',
  ];
  return exemptKeyList.includes(normalizedKeyName);
}

/**
 * Masks bank account numbers or PANs by preserving the first 4 and last 4 characters,
 * masking the middle segment with '****' (e.g., 507431877335 -> 5074****7335).
 */
export function maskSensitiveValue(rawValue: unknown): string {
  if (rawValue === null || rawValue === undefined) {
    return '';
  }
  const rawStringValue = String(rawValue).trim();
  if (!rawStringValue) {
    return rawStringValue;
  }

  // Preserve if already masked or redacted
  if (rawStringValue.includes('****') || rawStringValue.includes('[REDACTED')) {
    return rawStringValue;
  }

  const numericDigitsOnly = rawStringValue.replace(/\D/g, '');

  // If text contains words/labels alongside digits (e.g., "BCA 507431877335")
  if (/[a-zA-Z]/.test(rawStringValue) && numericDigitsOnly.length >= 8) {
    return maskAccountNumbersAndPansInString(rawStringValue);
  }

  if (numericDigitsOnly.length >= 8) {
    const prefixSegment = numericDigitsOnly.slice(0, 4);
    const suffixSegment = numericDigitsOnly.slice(-4);
    return `${prefixSegment}****${suffixSegment}`;
  }

  if (numericDigitsOnly.length >= 5) {
    const prefixSegment = numericDigitsOnly.slice(0, 2);
    const suffixSegment = numericDigitsOnly.slice(-2);
    return `${prefixSegment}****${suffixSegment}`;
  }

  return '****';
}

/**
 * Scans strings for sensitive key-value pairs and continuous 10-19 digit sequences (account numbers / PANs)
 * and obfuscates them while protecting WhatsApp JIDs, email addresses, and exempt values.
 */
export function maskAccountNumbersAndPansInString(rawText: string): string {
  if (!rawText || typeof rawText !== 'string') {
    return String(rawText || '');
  }

  // 1. Key-value style matching for sensitive keys in strings or embedded JSON
  let processedText = rawText.replace(
    /((?:["']?(?:bankAccountNumber|bank_account_number|accountNumber|account_number|customerPan|customer_pan|merchantPan|merchant_pan|pan|sourceOfFund|source_of_fund|cardNumber|card_number|cardPan|card_pan)["']?)\s*[:=]\s*["']?)([^"'\r\n,;}]+)(["']?)/gi,
    (fullMatchedSubstring, prefixPattern, rawPropertyValue, suffixPattern) => {
      if (rawPropertyValue.includes('****') || rawPropertyValue.includes('[REDACTED')) {
        return fullMatchedSubstring;
      }
      return `${prefixPattern}${maskSensitiveValue(rawPropertyValue)}${suffixPattern}`;
    }
  );

  // 2. Continuous digit sequences between 10 and 19 characters (standard account numbers and PANs)
  // Negative lookahead (?![@][a-zA-Z0-9_.-]+) protects WhatsApp JIDs (e.g. 6281234567890@s.whatsapp.net) and emails
  const continuousDigitSequenceRegex = /(?<!\d)(\d{4})\d{2,11}(\d{4})(?!\d)(?![@][a-zA-Z0-9_.-]+)/g;

  processedText = processedText.replace(
    continuousDigitSequenceRegex,
    '$1****$2'
  );

  return processedText;
}

/**
 * Recursively sanitizes payloads (objects, arrays, errors, primitives) before logging or writing to disk.
 * Obfuscates bank account numbers and PANs while preserving non-sensitive data and handling circular references safely.
 */
export function sanitizeSensitiveLogPayload(
  payload: unknown,
  visitedObjectSet: WeakSet<object> = new WeakSet(),
  currentPropertyKey?: string
): unknown {
  // 1. Handle Null / Undefined / Non-object primitives
  if (payload === null || payload === undefined) {
    return payload;
  }

  if (typeof payload === 'boolean') {
    return payload;
  }

  if (typeof payload === 'number' || typeof payload === 'bigint') {
    if (currentPropertyKey && isSensitivePropertyKey(currentPropertyKey)) {
      return maskSensitiveValue(payload);
    }
    return payload;
  }

  if (typeof payload === 'string') {
    if (currentPropertyKey && isExemptPropertyKey(currentPropertyKey)) {
      return redactSensitiveData(payload);
    }
    if (currentPropertyKey && isSensitivePropertyKey(currentPropertyKey)) {
      return maskSensitiveValue(payload);
    }
    return maskAccountNumbersAndPansInString(redactSensitiveData(payload));
  }

  if (typeof payload === 'function') {
    return '[Function]';
  }

  // 2. Handle Object types (check circular references)
  if (typeof payload === 'object') {
    if (visitedObjectSet.has(payload)) {
      return '[CIRCULAR]';
    }
    visitedObjectSet.add(payload);

    // 2a. Handle Error instances
    if (payload instanceof Error) {
      const sanitizedErrorMessage = maskAccountNumbersAndPansInString(redactSensitiveData(payload.message));
      const sanitizedErrorObject = new Error(sanitizedErrorMessage);
      sanitizedErrorObject.name = payload.name;
      if (payload.stack) {
        sanitizedErrorObject.stack = maskAccountNumbersAndPansInString(redactSensitiveData(payload.stack));
      }

      const customPropertyKeyList = Object.keys(payload);
      for (const customPropertyKey of customPropertyKeyList) {
        if (customPropertyKey !== 'name' && customPropertyKey !== 'message' && customPropertyKey !== 'stack') {
          (sanitizedErrorObject as unknown as Record<string, unknown>)[customPropertyKey] = sanitizeSensitiveLogPayload(
            (payload as unknown as Record<string, unknown>)[customPropertyKey],
            visitedObjectSet,
            customPropertyKey
          );
        }
      }
      return sanitizedErrorObject;
    }

    // 2b. Handle Date instances
    if (payload instanceof Date) {
      return payload;
    }

    // 2c. Handle RegExp instances
    if (payload instanceof RegExp) {
      return payload;
    }

    // 2d. Handle Array instances
    if (Array.isArray(payload)) {
      return payload.map(arrayElementItem =>
        sanitizeSensitiveLogPayload(arrayElementItem, visitedObjectSet, currentPropertyKey)
      );
    }

    // 2e. Handle Plain Objects
    const sanitizedPlainObject: Record<string, unknown> = {};
    for (const [propertyKey, propertyValue] of Object.entries(payload)) {
      sanitizedPlainObject[propertyKey] = sanitizeSensitiveLogPayload(
        propertyValue,
        visitedObjectSet,
        propertyKey
      );
    }
    return sanitizedPlainObject;
  }

  return payload;
}

/**
 * Sanitizes an argument object, error, or primitive to prevent credential leaks and financial PII exposure.
 * Delegates to sanitizeSensitiveLogPayload.
 */
export function sanitizeLogArgument(argumentItem: unknown): unknown {
  return sanitizeSensitiveLogPayload(argumentItem);
}

/**
 * Asynchronous, non-blocking daily log file writer with stream rollover
 */
class LogFileWriter {
  private currentFilePath: string = '';
  private writeStream: fs.WriteStream | null = null;
  private readonly isTestEnvironment: boolean;

  constructor() {
    this.isTestEnvironment =
      process.env.NODE_ENV === 'test' ||
      Boolean(process.env.VITEST);
  }

  private getTodayFilePath(): string {
    return getCurrentLogFilePath();
  }

  private getStream(): fs.WriteStream {
    const todayPath = this.getTodayFilePath();
    if (this.writeStream && this.currentFilePath === todayPath && !this.writeStream.destroyed) {
      return this.writeStream;
    }

    if (this.writeStream) {
      try {
        this.writeStream.end();
      } catch {
        // Ignore stream close error on rollover
      }
    }

    this.currentFilePath = todayPath;
    this.writeStream = fs.createWriteStream(todayPath, {
      flags: 'a',
      encoding: 'utf8',
    });

    this.writeStream.on('error', (err) => {
      console.error(`[error] LogFileWriter stream error: ${err}`);
    });

    return this.writeStream;
  }

  public writeLine(line: string): void {
    if (this.isTestEnvironment) {
      try {
        fs.appendFileSync(this.getTodayFilePath(), line, 'utf8');
      } catch (err) {
        console.error(`[error] Failed to write log file in test mode: ${err}`);
      }
      return;
    }

    try {
      const stream = this.getStream();
      stream.write(line);
    } catch (err) {
      console.error(`[error] Failed to write to log stream: ${err}`);
    }
  }

  public flushSync(): void {
    if (this.writeStream && !this.writeStream.destroyed) {
      try {
        this.writeStream.end();
        this.writeStream = null;
      } catch {
        // Ignore flush cleanup error
      }
    }
  }
}

export const logFileWriter = new LogFileWriter();

/**
 * Normalizes loose log contexts, errors, or custom data payloads into structured LogContext
 */
export function normalizeLogContext(context?: unknown): LogContext | undefined {
  if (context === undefined || context === null) {
    return undefined;
  }
  if (context instanceof Error) {
    return { error: context };
  }
  if (typeof context !== 'object' || Array.isArray(context)) {
    return { data: context };
  }

  const record = context as Record<string, unknown>;
  const knownKeys = ['scope', 'correlationId', 'durationMs', 'tokens', 'status', 'data', 'error'];
  const hasKnownKey = knownKeys.some(key => key in record);

  if (hasKnownKey) {
    const customData: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(record)) {
      if (!knownKeys.includes(key)) {
        customData[key] = val;
      }
    }
    const mergedData =
      Object.keys(customData).length > 0
        ? typeof record.data === 'object' && record.data !== null && !Array.isArray(record.data)
          ? { ...(record.data as Record<string, unknown>), ...customData }
          : customData
        : record.data;

    return {
      scope: typeof record.scope === 'string' ? (record.scope as StandardLogScope) : undefined,
      correlationId: typeof record.correlationId === 'string' ? record.correlationId : undefined,
      durationMs: typeof record.durationMs === 'number' ? record.durationMs : undefined,
      tokens: record.tokens as TokenUsageMetrics | undefined,
      status: record.status as LogContext['status'],
      data: mergedData,
      error: record.error,
    };
  }

  return { data: record };
}

/**
 * Builds a standardized 1-line structured log entry with data sanitization
 */
export function buildStructuredEntry(
  level: StandardLogLevel,
  message: string,
  context?: unknown
): StructuredLogEntry {
  const timestamp = new Date().toISOString();
  const sanitizedMessage = maskAccountNumbersAndPansInString(redactSensitiveData(message));
  const normalized = normalizeLogContext(context);

  let scope = normalized?.scope || 'system';
  let durationMs = normalized?.durationMs;
  let tokens = normalized?.tokens;
  let status = normalized?.status;

  if (!status) {
    if (level === 'error' || level === 'fatal') {
      status = 'failure';
    }
  }

  let errorObj: StructuredErrorPayload | undefined;
  if (normalized?.error) {
    const rawErr = normalized.error;
    if (rawErr instanceof Error) {
      const sanitizedErr = sanitizeSensitiveLogPayload(rawErr) as Error;
      errorObj = {
        name: sanitizedErr.name,
        message: sanitizedErr.message,
        code: (sanitizedErr as unknown as { code?: string | number }).code,
        stack: sanitizedErr.stack,
      };
    } else if (typeof rawErr === 'object' && rawErr !== null) {
      const errRecord = sanitizeSensitiveLogPayload(rawErr) as Record<string, unknown>;
      errorObj = {
        name: String(errRecord.name || 'Error'),
        message: String(errRecord.message || ''),
        code: errRecord.code as string | number | undefined,
        stack: errRecord.stack ? String(errRecord.stack) : undefined,
      };
    } else {
      errorObj = {
        name: 'Error',
        message: String(rawErr),
      };
    }
  }

  const sanitizedData =
    normalized?.data !== undefined ? sanitizeSensitiveLogPayload(normalized.data) : undefined;

  const entry: StructuredLogEntry = {
    timestamp,
    level,
    scope,
    message: sanitizedMessage,
    ...(normalized?.correlationId ? { correlationId: normalized.correlationId } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(tokens !== undefined ? { tokens } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(sanitizedData !== undefined ? { data: sanitizedData } : {}),
    ...(errorObj ? { error: errorObj } : {}),
  };

  return entry;
}

/**
 * Dispatches log to stdout (concise readable) and daily log file (strict 1-line NDJSON)
 */
function logToFileAndConsole(
  level: StandardLogLevel,
  message: string,
  context?: unknown,
  isSuccess: boolean = false
): void {
  const entry = buildStructuredEntry(level, message, context);
  if (isSuccess && !entry.status) {
    entry.status = 'success';
  }

  const formattedTime = getFormattedTimestamp();
  const displayLevel = isSuccess ? 'success' : level;
  const scopeTag = entry.scope && entry.scope !== 'system' ? `[${entry.scope}] ` : '';
  const correlationTag = entry.correlationId ? `[${entry.correlationId}] ` : '';
  const durationTag = entry.durationMs !== undefined ? ` (${entry.durationMs}ms)` : '';

  const consoleLine = `${formattedTime} [${displayLevel}] ${scopeTag}${correlationTag}${entry.message}${durationTag}`;

  if (level === 'error' || level === 'fatal') {
    console.error(consoleLine);
  } else if (level === 'warn') {
    console.warn(consoleLine);
  } else {
    console.log(consoleLine);
  }

  logFileWriter.writeLine(JSON.stringify(entry) + '\n');
}

/**
 * Purges log files older than the specified retention days (default: 7 days)
 */
export function purgeExpiredLogFiles(retentionDays: number = 7): void {
  try {
    ensureLogDirectoryExists();
    const directoryFiles = fs.readdirSync(LOG_DIRECTORY_PATH);
    const expirationThresholdTimestamp = Date.now() - retentionDays * 24 * 60 * 60 * 1000;

    let purgedFileCount = 0;

    for (const fileName of directoryFiles) {
      if (!fileName.startsWith('app-') || !fileName.endsWith('.log')) {
        continue;
      }

      const filePath = path.join(LOG_DIRECTORY_PATH, fileName);
      const fileStats = fs.statSync(filePath);

      if (fileStats.mtimeMs < expirationThresholdTimestamp) {
        fs.unlinkSync(filePath);
        purgedFileCount++;
      }
    }

    if (purgedFileCount > 0) {
      console.log(`${getFormattedTimestamp()} [info] Purged ${purgedFileCount} log file(s) older than ${retentionDays} days.`);
    }
  } catch (purgeError: unknown) {
    console.error(`[error] Failed to purge expired log files: ${purgeError}`);
  }
}

/**
 * Utility helper to generate timestamp in [HH:mm:ss] format
 */
export function getFormattedTimestamp(): string {
  const currentDateTime = new Date();
  const formattedHours = String(currentDateTime.getHours()).padStart(2, '0');
  const formattedMinutes = String(currentDateTime.getMinutes()).padStart(2, '0');
  const formattedSeconds = String(currentDateTime.getSeconds()).padStart(2, '0');
  return `[${formattedHours}:${formattedMinutes}:${formattedSeconds}]`;
}

/**
 * Summarizes an error into a clean, concise, single-line string suitable for terminal display.
 * Strips raw JSON RPC dumps, URL links, and massive stack dumps.
 */
export function formatConciseErrorMessage(rawError: unknown): string {
  if (!rawError) {
    return 'Unknown error';
  }

  const rawErrorMessage = rawError instanceof Error ? rawError.message : String(rawError);
  const trimmedMessage = rawErrorMessage.trim();

  let jsonCandidateMatch: string | null = null;
  if (trimmedMessage.startsWith('{') && trimmedMessage.endsWith('}')) {
    jsonCandidateMatch = trimmedMessage;
  } else {
    const firstBraceIndex = trimmedMessage.indexOf('{');
    const lastBraceIndex = trimmedMessage.lastIndexOf('}');
    const embeddedErrorPropertyIndex = trimmedMessage.indexOf('"error"');
    if (
      firstBraceIndex !== -1 &&
      lastBraceIndex > firstBraceIndex &&
      embeddedErrorPropertyIndex > firstBraceIndex &&
      embeddedErrorPropertyIndex < lastBraceIndex
    ) {
      jsonCandidateMatch = trimmedMessage.slice(firstBraceIndex, lastBraceIndex + 1);
    }
  }

  if (jsonCandidateMatch) {
    try {
      const parsedJson = JSON.parse(jsonCandidateMatch);
      const errorObject = parsedJson.error || parsedJson;
      const statusCode = errorObject.code || errorObject.status;
      const statusText = errorObject.status;

      if (statusCode === 429 || statusText === 'RESOURCE_EXHAUSTED') {
        return 'Rate limit / Quota exceeded (429 RESOURCE_EXHAUSTED)';
      }
      if (statusCode === 503 || statusText === 'UNAVAILABLE') {
        return 'Model high demand / Temporarily unavailable (503 UNAVAILABLE)';
      }
      if (statusCode === 504 || statusText === 'DEADLINE_EXCEEDED') {
        return 'Gateway timeout / Deadline exceeded (504 DEADLINE_EXCEEDED)';
      }
      if (statusCode === 404 || statusText === 'NOT_FOUND') {
        return 'Model not found (404 NOT_FOUND)';
      }
      if (errorObject.message) {
        const firstLine = String(errorObject.message).split('\n')[0].trim();
        return `${statusCode ? `${statusCode}: ` : ''}${firstLine.length > 70 ? firstLine.slice(0, 67) + '...' : firstLine}`;
      }
      return `${statusCode || 'Error'}: ${statusText || 'API failure'}`;
    } catch {
      // Continue to pattern heuristics
    }
  }

  if (trimmedMessage.includes('RESOURCE_EXHAUSTED') || trimmedMessage.includes('429')) {
    return 'Rate limit / Quota exceeded (429)';
  }
  if (trimmedMessage.includes('503') || trimmedMessage.includes('UNAVAILABLE') || trimmedMessage.includes('high demand')) {
    return 'Model high demand / Temporarily unavailable (503)';
  }
  if (trimmedMessage.includes('504') || trimmedMessage.includes('DEADLINE_EXCEEDED')) {
    return 'Gateway timeout (504)';
  }
  if (trimmedMessage.toLowerCase().includes('time') || trimmedMessage.toLowerCase().includes('abort')) {
    return 'Request timed out';
  }
  if (trimmedMessage.includes('404') || trimmedMessage.includes('NOT_FOUND')) {
    return 'Model not found (404)';
  }

  const firstLine = trimmedMessage.split('\n')[0].trim();
  return firstLine.length > 80 ? `${firstLine.slice(0, 77)}...` : firstLine;
}

/**
 * Standardized application logger with dual-stream output:
 * - Terminal: Single-line concise format with [HH:mm:ss] timestamp and scoped tags
 * - Daily Log File: Strict 1-line NDJSON format with structured metadata and PII sanitization
 */
export const applicationLogger = {
  debug: (message: string, context?: unknown): void => {
    logToFileAndConsole('debug', message, context);
  },
  info: (message: string, context?: unknown): void => {
    logToFileAndConsole('info', message, context);
  },
  success: (message: string, context?: unknown): void => {
    logToFileAndConsole('info', message, context, true);
  },
  warn: (message: string, context?: unknown): void => {
    logToFileAndConsole('warn', message, context);
  },
  error: (message: string, context?: unknown): void => {
    logToFileAndConsole('error', message, context);
  },
  fatal: (message: string, context?: unknown): void => {
    logToFileAndConsole('fatal', message, context);
  },
  /** @deprecated Use applicationLogger.info(message, { scope: 'telegram' }) */
  chat: (message: string, context?: unknown): void => {
    logToFileAndConsole('info', message, { scope: 'telegram', ...(normalizeLogContext(context) || {}) });
  },
  /** @deprecated Use applicationLogger.info(message, { scope: 'ai' }) */
  ai: (message: string, context?: unknown): void => {
    logToFileAndConsole('info', message, { scope: 'ai', ...(normalizeLogContext(context) || {}) });
  },
  /** @deprecated Use applicationLogger.info(message, { scope: 'mcp' }) */
  mcp: (message: string, context?: unknown): void => {
    logToFileAndConsole('info', message, { scope: 'mcp', ...(normalizeLogContext(context) || {}) });
  },
  /** @deprecated Use applicationLogger.warn(message, { scope: 'security' }) */
  security: (message: string, context?: unknown): void => {
    logToFileAndConsole('warn', message, { scope: 'security', ...(normalizeLogContext(context) || {}) });
  },
  /**
   * Writes detailed debug information (payloads, state objects) directly to the log file
   * without cluttering the terminal output
   */
  fileDetail: (scopeOrLevel: string, summaryTitle: string, detailPayload?: unknown): void => {
    let level: StandardLogLevel = 'debug';
    let scope = (scopeOrLevel || 'system').toLowerCase();

    if (scope === 'error') {
      level = 'error';
      scope = 'system';
    } else if (scope === 'warn') {
      level = 'warn';
      scope = 'system';
    } else if (scope === 'info') {
      level = 'info';
      scope = 'system';
    } else if (scope === 'fatal') {
      level = 'fatal';
      scope = 'system';
    }

    const entry = buildStructuredEntry(level, summaryTitle, {
      scope,
      data: detailPayload,
    });

    logFileWriter.writeLine(JSON.stringify(entry) + '\n');
  },
  /**
   * Writes pre-structured log entry directly to daily NDJSON log file
   */
  structured: (entry: StructuredLogEntry): void => {
    const sanitizedEntry = sanitizeSensitiveLogPayload(entry) as StructuredLogEntry;
    logFileWriter.writeLine(JSON.stringify(sanitizedEntry) + '\n');
  },
  /**
   * Flushes active log file streams to disk synchronously
   */
  flushSync: (): void => {
    logFileWriter.flushSync();
  },
};

let consoleInterceptorsInstalled = false;

/**
 * Installs idempotent console interceptors that redirect verbose Signal Protocol
 * (libsignal) logs away from the terminal and into the daily log file.
 */
export function installConsoleInterceptors(): void {
  if (consoleInterceptorsInstalled) {
    return;
  }
  consoleInterceptorsInstalled = true;

  const originalConsoleInfo = console.info.bind(console);
  const originalConsoleWarn = console.warn.bind(console);

  console.info = (...args: unknown[]): void => {
    const firstArgument = typeof args[0] === 'string' ? args[0] : '';
    if (firstArgument.includes('Closing session:')) {
      applicationLogger.fileDetail('whatsapp', 'Signal Protocol: Closing session', args[1]);
      return;
    }
    originalConsoleInfo(...args);
  };

  console.warn = (...args: unknown[]): void => {
    const firstArgument = typeof args[0] === 'string' ? args[0] : '';
    if (firstArgument.includes('Closing open session in favor of incoming prekey bundle')) {
      applicationLogger.fileDetail('whatsapp', 'Signal Protocol: Closing open session in favor of incoming prekey bundle');
      return;
    }
    originalConsoleWarn(...args);
  };
}
