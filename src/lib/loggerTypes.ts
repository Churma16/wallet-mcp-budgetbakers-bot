export type StandardLogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';

export type StandardLogScope =
  | 'telegram'
  | 'whatsapp'
  | 'mcp'
  | 'ai'
  | 'fastpath'
  | 'webhook'
  | 'email'
  | 'reconciliation'
  | 'security'
  | 'system';

export interface TokenUsageMetrics {
  input?: number;
  output?: number;
  thinking?: number;
  cached?: number;
  total: number;
}

export interface StructuredErrorPayload {
  name: string;
  message: string;
  code?: string | number;
  stack?: string;
}

export interface LogContext {
  scope?: StandardLogScope | string;
  correlationId?: string;
  durationMs?: number;
  tokens?: TokenUsageMetrics;
  status?: 'success' | 'failure' | 'timeout' | 'rejected' | 'skipped';
  data?: unknown;
  error?: unknown;
  [key: string]: unknown;
}

export interface StructuredLogEntry {
  timestamp: string;
  level: StandardLogLevel;
  scope: StandardLogScope | string;
  message: string;
  correlationId?: string;
  durationMs?: number;
  tokens?: TokenUsageMetrics;
  status?: 'success' | 'failure' | 'timeout' | 'rejected' | 'skipped';
  data?: unknown;
  error?: StructuredErrorPayload;
}
