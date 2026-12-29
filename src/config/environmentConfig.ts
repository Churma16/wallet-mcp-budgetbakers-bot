import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import { applicationLogger } from '../lib/logger.js';
import { digitsOnly } from '../lib/digits.js';
import {
  AiModelRoutingStrategy,
  parseAiModelRoutingStrategy,
} from '../brain/providers/routingStrategy.js';

const defaultEnvPath = process.env.ENV_FILE || path.join(process.cwd(), '.env');
if (fs.existsSync(defaultEnvPath)) {
  dotenv.config({ path: defaultEnvPath });
} else {
  dotenv.config();
}

export type SupportedAiProviderType = 'gemini' | 'openrouter' | 'groq' | 'ollama' | 'openai' | 'custom';

export interface ConfigurationValidationIssue {
  readonly variableName: string;
  readonly message: string;
  readonly hint?: string;
}

export interface ConfigurationValidationResult {
  readonly isValid: boolean;
  readonly errors: ConfigurationValidationIssue[];
  readonly warnings: ConfigurationValidationIssue[];
}

export const DEFAULT_APP_TIMEZONE = 'Asia/Jakarta';
export const DEFAULT_APP_CURRENCY = 'IDR';
export const DEFAULT_APP_LANGUAGE: 'id' | 'en' = 'id';
export const DEFAULT_WALLET_MCP_BASE_URL = 'https://mcp.wallet.budgetbakers.com';

/**
 * Checks whether a timezone string is a valid IANA timezone identifier.
 */
export function isValidIanaTimezone(timeZoneIdentifier?: string): boolean {
  if (!timeZoneIdentifier || typeof timeZoneIdentifier !== 'string') {
    return false;
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timeZoneIdentifier.trim() });
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves a safe IANA timezone identifier, falling back to DEFAULT_APP_TIMEZONE
 * if undefined, empty, or invalid.
 */
export function resolveSafeTimezone(timeZoneIdentifier?: string): string {
  const trimmed = timeZoneIdentifier?.trim();
  if (!trimmed) {
    return DEFAULT_APP_TIMEZONE;
  }
  return isValidIanaTimezone(trimmed) ? trimmed : DEFAULT_APP_TIMEZONE;
}

/**
 * Checks whether a network host string represents a loopback interface.
 */
export function isLoopbackHost(host?: string): boolean {
  if (!host || typeof host !== 'string') {
    return false;
  }
  const normalized = host.trim().toLowerCase();
  return (
    normalized === 'localhost' ||
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === '[::1]' ||
    /^127(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]\d|\d)){3}$/.test(normalized)
  );
}

export interface ApplicationEnvironmentConfiguration {
  aiProvider: SupportedAiProviderType;
  aiProviders: SupportedAiProviderType[];
  aiApiKey: string;
  aiBaseUrl: string;
  aiModel: string;
  aiFallbackModels: string[];
  aiRoutingStrategy: AiModelRoutingStrategy;
  aiRequestTimeoutMilliseconds: number;

  ocrEnabled: boolean;
  ocrServiceUrl: string;
  ocrTimeoutMilliseconds: number;
  ocrFallbackToVision: boolean;

  geminiApiKey: string;
  geminiModel: string;
  geminiFallbackModels: string[];
  geminiRequestTimeoutMilliseconds: number;

  walletMcpBaseUrl: string;
  walletMcpAccessToken: string;
  allowedPhoneNumber: string;
  allowedPhoneNumbers: string[];
  whatsappSessionPath: string;
  telegramBotToken: string;
  telegramAllowedUserId: string;
  enabledMessengerChannels: ('whatsapp' | 'telegram' | 'console')[];
  logRetentionDays: number;
  emailSyncEnabled: boolean;
  emailImapHost: string;
  emailImapPort: number;
  emailImapUser: string;
  emailImapPassword: string;
  emailLookbackMinutes: number;
  appLanguage: 'id' | 'en';
  defaultCurrency: string;
  appTimezone: string;
  whatsappMaxReconnectAttempts: number;
  whatsappReconnectMaxBackoffSeconds: number;
  whatsappMessageQueueIntervalMs: number;
  whatsappTypingPresenceCooldownMs: number;
  telegramMaxStartupAttempts: number;
  telegramStartupRetryDelayMs: number;
  maxMediaDownloadMb: number;
  categoryContextFilePath: string;
  dataStoragePath: string;
  pendingTransactionsStoragePath: string;
  pendingTransactionTtlMs: number;
  transactionMessageStoragePath: string;
  enrichmentPoolStoragePath: string;
  inboundNotificationStoragePath: string;
  inboundReferenceRegistryStoragePath: string;
  categoryResolutionMode: 'ask' | 'auto';
  autoRecordEnriched: boolean;
  notificationWebhookEnabled: boolean;
  notificationWebhookPort: number;
  notificationWebhookHost: string;
  notificationWebhookSecret: string;
  prometheusMetricsEnabled: boolean;
  prometheusMetricsPort: number;
  prometheusMetricsHost: string;
  notifyOnStartup: boolean;
}


export interface ProviderConfigStrategy {
  getDefaultBaseUrl(): string;
  getDefaultModel(fallbackModel: string): string;
  getDefaultApiKey(fallbackApiKey: string): string;
}

export const PROVIDER_CONFIG_STRATEGIES: Record<SupportedAiProviderType, ProviderConfigStrategy> = {
  openrouter: {
    getDefaultBaseUrl: () => 'https://openrouter.ai/api/v1',
    getDefaultModel: () => 'openrouter/free',
    getDefaultApiKey: () => process.env.OPENROUTER_API_KEY || '',
  },
  groq: {
    getDefaultBaseUrl: () => 'https://api.groq.com/openai/v1',
    getDefaultModel: () => 'llama-3.3-70b-versatile',
    getDefaultApiKey: () => process.env.GROQ_API_KEY || '',
  },
  ollama: {
    getDefaultBaseUrl: () => 'http://localhost:11434/v1',
    getDefaultModel: () => 'llama3.2',
    getDefaultApiKey: () => 'ollama',
  },
  openai: {
    getDefaultBaseUrl: () => 'https://api.openai.com/v1',
    getDefaultModel: () => 'gpt-4o-mini',
    getDefaultApiKey: () => process.env.OPENAI_API_KEY || '',
  },
  gemini: {
    getDefaultBaseUrl: () => '',
    getDefaultModel: (fallbackModel: string) => fallbackModel,
    getDefaultApiKey: (fallbackApiKey: string) => fallbackApiKey,
  },
  custom: {
    getDefaultBaseUrl: () => process.env.AI_BASE_URL || '',
    getDefaultModel: (fallbackModel: string) => fallbackModel,
    getDefaultApiKey: () => process.env.AI_API_KEY || '',
  },
};

export function normalizePhoneNumber(
  rawNumber: string,
  defaultCurrency?: string,
  appTimezone?: string,
  appLanguage?: string
): string {
  const trimmedRawNumber = (rawNumber || '').split('@')[0].trim();
  if (!trimmedRawNumber) {
    return '';
  }

  const sanitizedDigits = digitsOnly(
    trimmedRawNumber.replace(/\(0(\d*)\)/g, '$1')
  );

  if (sanitizedDigits.startsWith('0')) {
    const isIndonesianRegionalContext =
      (defaultCurrency || '').toUpperCase() === 'IDR' ||
      /^Asia\/(Jakarta|Makassar|Jayapura|Pontianak)$/i.test(appTimezone || '') ||
      (appLanguage || '').toLowerCase() === 'id';

    if (sanitizedDigits.startsWith('08') && isIndonesianRegionalContext) {
      const internationalIndonesianDigits = `62${sanitizedDigits.slice(1)}`;
      applicationLogger.info(
        `Auto-converted domestic Indonesian prefix '08...' to international E.164 '${internationalIndonesianDigits}'`
      );
      return enforceE164LengthLimit(internationalIndonesianDigits, trimmedRawNumber);
    }

    throw new Error(
      `Invalid ALLOWED_PHONE_NUMBER: '${trimmedRawNumber}'. Phone numbers cannot start with '0' as WhatsApp requires full international E.164 format with country code (e.g. 14155552671 for US, 447911123456 for UK, 6281234567890 for ID).`
    );
  }

  return enforceE164LengthLimit(sanitizedDigits, trimmedRawNumber);
}

function enforceE164LengthLimit(digitsOnlyNumber: string, originalRawNumber: string): string {
  if (digitsOnlyNumber.length < 7 || digitsOnlyNumber.length > 15) {
    throw new Error(
      `Invalid ALLOWED_PHONE_NUMBER: '${originalRawNumber}'. The sanitized number '${digitsOnlyNumber}' must be between 7 and 15 digits to comply with the ITU-T E.164 standard.`
    );
  }
  return digitsOnlyNumber;
}

export const APPLICATION_CONFIG_ENV_KEYS: readonly string[] = [
  'AI_PROVIDER',
  'AI_API_KEY',
  'AI_BASE_URL',
  'AI_MODEL',
  'AI_FALLBACK_MODELS',
  'AI_ROUTING_STRATEGY',
  'AI_TIMEOUT_SECONDS',
  'OCR_ENABLED',
  'OCR_SERVICE_URL',
  'OCR_TIMEOUT_MS',
  'OCR_FALLBACK_TO_VISION',
  'GEMINI_API_KEY',
  'GEMINI_MODELS',
  'GEMINI_MODEL',
  'GEMINI_FALLBACK_MODELS',
  'GEMINI_TIMEOUT_SECONDS',
  'OPENROUTER_API_KEY',
  'GROQ_API_KEY',
  'OPENAI_API_KEY',
  'WALLET_MCP_BASE_URL',
  'WALLET_MCP_ACCESS_TOKEN',
  'ALLOWED_PHONE_NUMBER',
  'OWNER_PHONE_NUMBER',
  'WHATSAPP_SESSION_PATH',
  'TELEGRAM_BOT_TOKEN',
  'TELEGRAM_ALLOWED_USER_ID',
  'ENABLED_MESSENGER_CHANNELS',
  'LOG_RETENTION_DAYS',
  'EMAIL_SYNC_ENABLED',
  'EMAIL_IMAP_HOST',
  'EMAIL_IMAP_PORT',
  'EMAIL_IMAP_USER',
  'EMAIL_IMAP_PASSWORD',
  'EMAIL_LOOKBACK_MINUTES',
  'APP_LANGUAGE',
  'BOT_LANGUAGE',
  'DEFAULT_CURRENCY',
  'APP_TIMEZONE',
  'WHATSAPP_MAX_RECONNECT_ATTEMPTS',
  'WHATSAPP_RECONNECT_MAX_BACKOFF_SECONDS',
  'WHATSAPP_MESSAGE_QUEUE_INTERVAL_MS',
  'WHATSAPP_TYPING_PRESENCE_COOLDOWN_MS',
  'TELEGRAM_MAX_STARTUP_ATTEMPTS',
  'TELEGRAM_STARTUP_RETRY_DELAY_MS',
  'MAX_MEDIA_DOWNLOAD_MB',
  'CATEGORY_CONTEXT_PATH',
  'CUSTOM_CATEGORY_CONTEXT_PATH',
  'DATA_STORAGE_PATH',
  'DATA_DIR',
  'PENDING_TRANSACTIONS_STORAGE_PATH',
  'PENDING_TRANSACTION_TTL_HOURS',
  'TRANSACTION_MESSAGE_STORAGE_PATH',
  'ENRICHMENT_POOL_STORAGE_PATH',
  'INBOUND_NOTIFICATION_STORAGE_PATH',
  'CATEGORY_RESOLUTION_MODE',
  'AUTO_RECORD_ENRICHED',
  'NOTIFICATION_WEBHOOK_ENABLED',
  'NOTIFICATION_WEBHOOK_PORT',
  'NOTIFICATION_WEBHOOK_HOST',
  'NOTIFICATION_WEBHOOK_SECRET',
  'PROMETHEUS_METRICS_ENABLED',
  'PROMETHEUS_METRICS_PORT',
  'PROMETHEUS_METRICS_HOST',
  'NOTIFY_ON_STARTUP',
];

export interface LoadEnvironmentConfigurationOptions {
  envPath?: string;
  isolateEnv?: boolean;
}

export function loadEnvironmentConfiguration(
  optionsOrPath?: string | LoadEnvironmentConfigurationOptions
): ApplicationEnvironmentConfiguration {
  const options: LoadEnvironmentConfigurationOptions =
    typeof optionsOrPath === 'string'
      ? { envPath: optionsOrPath, isolateEnv: true }
      : (optionsOrPath || {});

  if (options.envPath && fs.existsSync(options.envPath)) {
    if (options.isolateEnv ?? true) {
      for (const key of APPLICATION_CONFIG_ENV_KEYS) {
        delete process.env[key];
      }
    }
    const fileContent = fs.readFileSync(options.envPath, 'utf8');
    const parsedValues = dotenv.parse(fileContent);
    Object.assign(process.env, parsedValues);
  }

  const allowedProviderTypes: SupportedAiProviderType[] = ['gemini', 'openrouter', 'groq', 'ollama', 'openai', 'custom'];
  const rawAiProviderEnv = (process.env.AI_PROVIDER || 'gemini').toLowerCase().trim();

  const parsedProviders = rawAiProviderEnv
    .split(',')
    .map(providerItem => providerItem.trim().toLowerCase() as SupportedAiProviderType)
    .filter((providerItem): providerItem is SupportedAiProviderType => allowedProviderTypes.includes(providerItem));

  const aiProviders: SupportedAiProviderType[] = parsedProviders.length > 0
    ? Array.from(new Set(parsedProviders))
    : ['gemini'];

  const aiProvider: SupportedAiProviderType = aiProviders[0];

  const parseCsvList = (rawValue?: string): string[] =>
    (rawValue || '')
      .split(',')
      .map(item => item.trim())
      .filter(Boolean);

  const geminiApiKey = process.env.GEMINI_API_KEY || '';
  const parsedGeminiModels = Array.from(new Set(parseCsvList(process.env.GEMINI_MODELS)));
  const geminiModel = parsedGeminiModels[0] || process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
  const geminiFallbackModels = parsedGeminiModels.length > 0
    ? parsedGeminiModels.slice(1)
    : parseCsvList(process.env.GEMINI_FALLBACK_MODELS || 'gemini-3.6-flash,gemini-3.8-flash');
  const geminiRequestTimeoutSeconds = Number.parseInt(process.env.GEMINI_TIMEOUT_SECONDS || '20', 10) || 20;
  const geminiRequestTimeoutMilliseconds = geminiRequestTimeoutSeconds * 1000;

  // Resolve generic AI settings using Strategy Pattern
  const activeStrategy = PROVIDER_CONFIG_STRATEGIES[aiProvider] || PROVIDER_CONFIG_STRATEGIES.gemini;
  const defaultBaseUrl = activeStrategy.getDefaultBaseUrl();
  const defaultModel = activeStrategy.getDefaultModel(geminiModel);
  const defaultApiKey = activeStrategy.getDefaultApiKey(geminiApiKey);

  const aiBaseUrl = process.env.AI_BASE_URL || defaultBaseUrl;
  const aiApiKey = process.env.AI_API_KEY || defaultApiKey;
  const aiModel = process.env.AI_MODEL || defaultModel;
  const aiFallbackModels = parseCsvList(process.env.AI_FALLBACK_MODELS);
  const aiRoutingStrategy = parseAiModelRoutingStrategy(process.env.AI_ROUTING_STRATEGY);
  const defaultAiTimeoutSeconds = aiRoutingStrategy === AiModelRoutingStrategy.NINE_ROUTER
    ? '60'
    : (process.env.GEMINI_TIMEOUT_SECONDS || '25');
  const aiRequestTimeoutSeconds = Number.parseInt(
    process.env.AI_TIMEOUT_SECONDS || defaultAiTimeoutSeconds,
    10
  ) || (aiRoutingStrategy === AiModelRoutingStrategy.NINE_ROUTER ? 60 : 25);
  const aiRequestTimeoutMilliseconds = aiRequestTimeoutSeconds * 1000;

  const ocrEnabled = process.env.OCR_ENABLED === 'true';
  const ocrServiceUrl = process.env.OCR_SERVICE_URL?.trim() || '';
  const ocrTimeoutMilliseconds = Math.max(
    1000,
    Number.parseInt(process.env.OCR_TIMEOUT_MS || '15000', 10) || 15000
  );
  const ocrFallbackToVision = process.env.OCR_FALLBACK_TO_VISION !== 'false';

  const walletMcpBaseUrl = process.env.WALLET_MCP_BASE_URL || DEFAULT_WALLET_MCP_BASE_URL;
  const walletMcpAccessToken = process.env.WALLET_MCP_ACCESS_TOKEN || '';
  const whatsappSessionPath = process.env.WHATSAPP_SESSION_PATH || './auth_session';
  const logRetentionDays = Number.parseInt(process.env.LOG_RETENTION_DAYS || '7', 10) || 7;
  const emailSyncEnabled = process.env.EMAIL_SYNC_ENABLED === 'true';
  const emailImapHost = process.env.EMAIL_IMAP_HOST || 'imap.gmail.com';
  const emailImapPort = Number.parseInt(process.env.EMAIL_IMAP_PORT || '993', 10) || 993;
  const emailImapUser = process.env.EMAIL_IMAP_USER || '';
  const emailImapPassword = process.env.EMAIL_IMAP_PASSWORD || '';
  const emailLookbackMinutes = Number.parseInt(process.env.EMAIL_LOOKBACK_MINUTES || '10', 10) || 10;

  const telegramBotToken = process.env.TELEGRAM_BOT_TOKEN || '';
  const telegramAllowedUserId = (process.env.TELEGRAM_ALLOWED_USER_ID || '').trim();

  const rawLanguage = (process.env.APP_LANGUAGE || process.env.BOT_LANGUAGE || DEFAULT_APP_LANGUAGE).toLowerCase().trim();
  const appLanguage: 'id' | 'en' = rawLanguage === 'en' ? 'en' : 'id';
  const rawCurrency = (process.env.DEFAULT_CURRENCY || '').trim().toUpperCase();
  const defaultCurrency = rawCurrency.length > 0 ? rawCurrency : DEFAULT_APP_CURRENCY;
  const rawAppTimezone = process.env.APP_TIMEZONE?.trim();
  const appTimezone = rawAppTimezone && rawAppTimezone.length > 0 ? rawAppTimezone : DEFAULT_APP_TIMEZONE;

  const rawAllowedPhoneNumber = (process.env.ALLOWED_PHONE_NUMBER || process.env.OWNER_PHONE_NUMBER || '')
    .trim();
  const rawNumberList = rawAllowedPhoneNumber.split(',').map(item => item.trim()).filter(Boolean);
  const allowedPhoneNumbers = rawNumberList.map(rawNumber =>
    normalizePhoneNumber(rawNumber, defaultCurrency, appTimezone, appLanguage)
  );
  const allowedPhoneNumber = allowedPhoneNumbers[0] || '';

  // Resolve enabled messenger channels
  let enabledMessengerChannels: ('whatsapp' | 'telegram' | 'console')[] = [];
  if (process.env.ENABLED_MESSENGER_CHANNELS) {
    const rawChannels = process.env.ENABLED_MESSENGER_CHANNELS.split(',')
      .map(channel => channel.trim().toLowerCase())
      .filter(
        (channel): channel is 'whatsapp' | 'telegram' | 'console' =>
          channel === 'whatsapp' || channel === 'telegram' || channel === 'console'
      );
    enabledMessengerChannels = Array.from(new Set(rawChannels));
  } else {
    // Auto-detect based on provided credentials
    if (allowedPhoneNumber) {
      enabledMessengerChannels.push('whatsapp');
    }
    if (telegramBotToken) {
      enabledMessengerChannels.push('telegram');
    }
    if (enabledMessengerChannels.length === 0) {
      enabledMessengerChannels.push('whatsapp');
    }
  }

  const whatsappMaxReconnectAttempts = Number.parseInt(process.env.WHATSAPP_MAX_RECONNECT_ATTEMPTS || '6', 10) || 6;
  const whatsappReconnectMaxBackoffSeconds = Number.parseInt(process.env.WHATSAPP_RECONNECT_MAX_BACKOFF_SECONDS || '300', 10) || 300;
  const whatsappMessageQueueIntervalMs = Number.parseInt(process.env.WHATSAPP_MESSAGE_QUEUE_INTERVAL_MS || '1000', 10) || 1000;
  const parsedTypingCooldown = process.env.WHATSAPP_TYPING_PRESENCE_COOLDOWN_MS !== undefined
    ? Number.parseInt(process.env.WHATSAPP_TYPING_PRESENCE_COOLDOWN_MS, 10)
    : 2500;
  const whatsappTypingPresenceCooldownMs = Number.isNaN(parsedTypingCooldown) ? 2500 : parsedTypingCooldown;

  const telegramMaxStartupAttempts = Number.parseInt(process.env.TELEGRAM_MAX_STARTUP_ATTEMPTS || '5', 10) || 5;
  const telegramStartupRetryDelayMs = Number.parseInt(process.env.TELEGRAM_STARTUP_RETRY_DELAY_MS || '2000', 10) || 2000;

  const parsedMaxMediaDownloadMb = Number.parseInt(process.env.MAX_MEDIA_DOWNLOAD_MB || '10', 10);
  const maxMediaDownloadMb = Number.isNaN(parsedMaxMediaDownloadMb) || parsedMaxMediaDownloadMb <= 0
    ? 10
    : parsedMaxMediaDownloadMb;

  const categoryContextFilePath = (
    process.env.CATEGORY_CONTEXT_PATH ||
    process.env.CUSTOM_CATEGORY_CONTEXT_PATH ||
    'config/category-context.json'
  ).trim();

  const dataStoragePath = (
    process.env.DATA_STORAGE_PATH ||
    process.env.DATA_DIR ||
    './data'
  ).trim();

  const parsedPendingTransactionTtlHours = Number.parseInt(
    process.env.PENDING_TRANSACTION_TTL_HOURS || '72',
    10
  );
  const pendingTransactionTtlMs =
    (Number.isNaN(parsedPendingTransactionTtlHours) || parsedPendingTransactionTtlHours <= 0
      ? 72
      : parsedPendingTransactionTtlHours) *
    60 *
    60 *
    1000;

  const pendingTransactionsStoragePath = (
    process.env.PENDING_TRANSACTIONS_STORAGE_PATH ||
    path.join(dataStoragePath, 'pending_transactions.json')
  ).trim();

  const transactionMessageStoragePath = (
    process.env.TRANSACTION_MESSAGE_STORAGE_PATH ||
    path.join(dataStoragePath, 'transaction_message_mappings.json')
  ).trim();

  const enrichmentPoolStoragePath = (
    process.env.ENRICHMENT_POOL_STORAGE_PATH ||
    path.join(dataStoragePath, 'enrichment_pool.json')
  ).trim();

  const inboundNotificationStoragePath = (
    process.env.INBOUND_NOTIFICATION_STORAGE_PATH ||
    path.join(dataStoragePath, 'inbound_notifications.json')
  ).trim();

  const inboundReferenceRegistryStoragePath = (
    process.env.INBOUND_REFERENCE_REGISTRY_STORAGE_PATH ||
    path.join(dataStoragePath, 'inbound_references.json')
  ).trim();


  const rawCategoryResolutionMode = process.env.CATEGORY_RESOLUTION_MODE?.trim().toLowerCase();
  const categoryResolutionMode: 'ask' | 'auto' = rawCategoryResolutionMode === 'auto' ? 'auto' : 'ask';

  const autoRecordEnriched = process.env.AUTO_RECORD_ENRICHED === 'true';

  const notificationWebhookEnabled = process.env.NOTIFICATION_WEBHOOK_ENABLED === 'true';
  const parsedWebhookPort = Number.parseInt(process.env.NOTIFICATION_WEBHOOK_PORT || '3000', 10);
  const notificationWebhookPort = Number.isNaN(parsedWebhookPort) || parsedWebhookPort <= 0 ? 3000 : parsedWebhookPort;
  const notificationWebhookHost = (process.env.NOTIFICATION_WEBHOOK_HOST || '0.0.0.0').trim();
  const notificationWebhookSecret = (process.env.NOTIFICATION_WEBHOOK_SECRET || '').trim();

  const prometheusMetricsEnabled = process.env.PROMETHEUS_METRICS_ENABLED === 'true';
  const parsedMetricsPort = Number.parseInt(process.env.PROMETHEUS_METRICS_PORT || '', 10);
  const prometheusMetricsPort = Number.isNaN(parsedMetricsPort) || parsedMetricsPort <= 0
    ? notificationWebhookPort
    : parsedMetricsPort;
  const prometheusMetricsHost = (process.env.PROMETHEUS_METRICS_HOST || notificationWebhookHost || '0.0.0.0').trim();

  const notifyOnStartup = process.env.NODE_ENV === 'test'
    ? process.env.NOTIFY_ON_STARTUP === 'true'
    : process.env.NOTIFY_ON_STARTUP !== 'false';

  return {
    aiProvider,
    aiProviders,
    aiApiKey,
    aiBaseUrl,
    aiModel,
    aiFallbackModels,
    aiRoutingStrategy,
    aiRequestTimeoutMilliseconds,
    ocrEnabled,
    ocrServiceUrl,
    ocrTimeoutMilliseconds,
    ocrFallbackToVision,
    geminiApiKey,
    geminiModel,
    geminiFallbackModels,
    geminiRequestTimeoutMilliseconds,
    walletMcpBaseUrl,
    walletMcpAccessToken,
    allowedPhoneNumber,
    allowedPhoneNumbers,
    whatsappSessionPath,
    telegramBotToken,
    telegramAllowedUserId,
    enabledMessengerChannels,
    logRetentionDays,
    emailSyncEnabled,
    emailImapHost,
    emailImapPort,
    emailImapUser,
    emailImapPassword,
    emailLookbackMinutes,
    appLanguage,
    defaultCurrency,
    appTimezone,
    whatsappMaxReconnectAttempts,
    whatsappReconnectMaxBackoffSeconds,
    whatsappMessageQueueIntervalMs,
    whatsappTypingPresenceCooldownMs,
    telegramMaxStartupAttempts,
    telegramStartupRetryDelayMs,
    maxMediaDownloadMb,
    categoryContextFilePath,
    dataStoragePath,
    pendingTransactionsStoragePath,
    pendingTransactionTtlMs,
    transactionMessageStoragePath,
    enrichmentPoolStoragePath,
    inboundNotificationStoragePath,
    inboundReferenceRegistryStoragePath,
    categoryResolutionMode,
    autoRecordEnriched,
    notificationWebhookEnabled,
    notificationWebhookPort,
    notificationWebhookHost,
    notificationWebhookSecret,
    prometheusMetricsEnabled,
    prometheusMetricsPort,
    prometheusMetricsHost,
    notifyOnStartup,
  };
}

export function validateApplicationConfiguration(
  config: ApplicationEnvironmentConfiguration
): ConfigurationValidationResult {
  const validationErrorList: ConfigurationValidationIssue[] = [];
  const validationWarningList: ConfigurationValidationIssue[] = [];

  // 1. AI Provider validation
  const isAiConfigured =
    (config.aiProvider === 'gemini' && Boolean(config.geminiApiKey)) ||
    config.aiProvider === 'ollama' ||
    Boolean(config.aiApiKey);

  if (!isAiConfigured) {
    if (config.aiProvider === 'gemini') {
      validationErrorList.push({
        variableName: 'GEMINI_API_KEY',
        message: 'GEMINI_API_KEY is not defined in .env file!',
        hint: 'Get your free API key at: https://aistudio.google.com',
      });
    } else {
      validationErrorList.push({
        variableName: 'AI_API_KEY',
        message: `API key for provider '${config.aiProvider}' (AI_API_KEY / ${config.aiProvider.toUpperCase()}_API_KEY) is not defined in .env file!`,
      });
    }
  }

  // 2. BudgetBakers Wallet MCP endpoint and token validation: the access token
  // is a bearer credential, so the endpoint must use TLS (http:// is exempt
  // only for loopback hosts used in local development), per MCP authorization
  // communication-security rules.
  let parsedWalletMcpEndpoint: URL | undefined;
  try {
    parsedWalletMcpEndpoint = new URL(config.walletMcpBaseUrl);
  } catch {
    // Unparseable values are rejected below as "not a valid URL".
  }

  const walletMcpEndpointUsesTls =
    parsedWalletMcpEndpoint !== undefined &&
    (parsedWalletMcpEndpoint.protocol === 'https:' ||
      (parsedWalletMcpEndpoint.protocol === 'http:' &&
        isLoopbackHost(parsedWalletMcpEndpoint.hostname)));

  if (!walletMcpEndpointUsesTls) {
    // Describe only the scheme and host: the raw value may carry credentials
    // or query tokens that must not reach application logs.
    const rejectedEndpointDescription = parsedWalletMcpEndpoint
      ? `'${parsedWalletMcpEndpoint.protocol}//${parsedWalletMcpEndpoint.host}' is not a TLS endpoint`
      : 'the configured value is not a valid URL';
    validationErrorList.push({
      variableName: 'WALLET_MCP_BASE_URL',
      message: `Invalid WALLET_MCP_BASE_URL: ${rejectedEndpointDescription}. The endpoint must use https:// (http:// is allowed only for loopback hosts) so the Wallet MCP access token is never sent in cleartext.`,
      hint: `Set WALLET_MCP_BASE_URL to ${DEFAULT_WALLET_MCP_BASE_URL}.`,
    });
  }

  if (!config.walletMcpAccessToken) {
    validationErrorList.push({
      variableName: 'WALLET_MCP_ACCESS_TOKEN',
      message: 'WALLET_MCP_ACCESS_TOKEN is not defined in .env file!',
      hint: 'Generate your personal access token at: https://web.budgetbakers.com/settings/mcp-server',
    });
  }

  // 2b. Optional OCR microservice validation (fail-closed when OCR_ENABLED=true)
  if (config.ocrEnabled) {
    if (!config.ocrServiceUrl) {
      validationErrorList.push({
        variableName: 'OCR_SERVICE_URL',
        message: 'OCR_SERVICE_URL is required when OCR_ENABLED=true.',
        hint: 'Set OCR_SERVICE_URL to your OCR microservice endpoint.',
      });
    } else {
      try {
        const parsedOcrUrl = new URL(config.ocrServiceUrl);
        if (parsedOcrUrl.protocol !== 'http:' && parsedOcrUrl.protocol !== 'https:') {
          throw new Error('Unsupported protocol');
        }
      } catch {
        validationErrorList.push({
          variableName: 'OCR_SERVICE_URL',
          message: `Invalid OCR_SERVICE_URL '${config.ocrServiceUrl}'. Expected a valid http:// or https:// URL.`,
        });
      }
    }
  }

  // 3. Messenger channels & whitelist authorization validation
  if (config.enabledMessengerChannels.length === 0) {
    validationErrorList.push({
      variableName: 'ENABLED_MESSENGER_CHANNELS',
      message: 'No messaging channels are enabled. Configure at least one channel in ENABLED_MESSENGER_CHANNELS.',
    });
  }

  const isWhatsAppEnabled = config.enabledMessengerChannels.includes('whatsapp');
  const isTelegramEnabled = config.enabledMessengerChannels.includes('telegram');
  const isConsoleEnabled = config.enabledMessengerChannels.includes('console');

  if (isWhatsAppEnabled && !config.allowedPhoneNumber) {
    validationErrorList.push({
      variableName: 'ALLOWED_PHONE_NUMBER',
      message: 'WhatsApp is enabled in configuration but ALLOWED_PHONE_NUMBER is not set.',
      hint: 'Configure your authorized WhatsApp phone number in international format (e.g. 6281234567890) in .env.',
    });
  }

  if (isTelegramEnabled) {
    if (!config.telegramBotToken) {
      validationErrorList.push({
        variableName: 'TELEGRAM_BOT_TOKEN',
        message: 'Telegram is enabled in configuration but TELEGRAM_BOT_TOKEN is not set.',
        hint: 'Generate your bot token from @BotFather in Telegram and set TELEGRAM_BOT_TOKEN in .env.',
      });
    }

    const rawTelegramAllowedUserId = config.telegramAllowedUserId || '';
    const trimmedTelegramUserId = rawTelegramAllowedUserId.trim();
    const canonicalTelegramAllowedUserId = trimmedTelegramUserId.replace(/^@/, '');

    if (!trimmedTelegramUserId) {
      validationErrorList.push({
        variableName: 'TELEGRAM_ALLOWED_USER_ID',
        message: 'Telegram is enabled in configuration but TELEGRAM_ALLOWED_USER_ID is not set.',
        hint: 'Get your Telegram user ID from @userinfobot or @raw_data_bot and set TELEGRAM_ALLOWED_USER_ID in .env.',
      });
    } else if (!canonicalTelegramAllowedUserId) {
      validationErrorList.push({
        variableName: 'TELEGRAM_ALLOWED_USER_ID',
        message: 'TELEGRAM_ALLOWED_USER_ID is empty or invalid. Configure a valid numeric Telegram user ID (e.g. 123456789).',
        hint: 'Configure a valid numeric Telegram user ID (e.g. 123456789) without spaces or isolated symbols.',
      });
    } else if (!/^\d+$/.test(canonicalTelegramAllowedUserId)) {
      validationErrorList.push({
        variableName: 'TELEGRAM_ALLOWED_USER_ID',
        message: 'TELEGRAM_ALLOWED_USER_ID must contain only numeric digits; usernames are not supported.',
        hint: 'Get your immutable numeric Telegram user ID from @userinfobot or @raw_data_bot and configure only digits.',
      });
    }
  }

  const canonicalTelegramAllowedUserId = (config.telegramAllowedUserId || '').trim().replace(/^@/, '');
  const hasValidTelegramAllowedUserId = /^\d+$/.test(canonicalTelegramAllowedUserId);
  const hasValidWhatsApp = isWhatsAppEnabled && Boolean(config.allowedPhoneNumber);
  const hasValidTelegram = isTelegramEnabled && Boolean(config.telegramBotToken) && hasValidTelegramAllowedUserId;
  const hasValidConsole = isConsoleEnabled;

  if (!hasValidWhatsApp && !hasValidTelegram && !hasValidConsole) {
    validationErrorList.push({
      variableName: 'CHANNELS',
      message: 'No messaging channels are properly configured! Configure either WhatsApp (ALLOWED_PHONE_NUMBER), Telegram (TELEGRAM_BOT_TOKEN, TELEGRAM_ALLOWED_USER_ID), or Console (ENABLED_MESSENGER_CHANNELS=console) in .env.',
    });
  }

  // 4. Timezone validation (fail closed on invalid IANA identifier)
  if (config.appTimezone && !isValidIanaTimezone(config.appTimezone)) {
    validationErrorList.push({
      variableName: 'APP_TIMEZONE',
      message: `APP_TIMEZONE '${config.appTimezone}' is not a valid IANA timezone identifier!`,
      hint: 'Specify a valid IANA timezone identifier (e.g. "Asia/Jakarta", "America/New_York", or "UTC").',
    });
  }

  // 5. Notification webhook validation
  if (config.notificationWebhookEnabled && !config.notificationWebhookSecret) {
    const isLoopback = isLoopbackHost(config.notificationWebhookHost);
    const isProduction = process.env.NODE_ENV === 'production';

    if (!isLoopback || isProduction) {
      validationErrorList.push({
        variableName: 'NOTIFICATION_WEBHOOK_SECRET',
        message: `NOTIFICATION_WEBHOOK_ENABLED is true, but NOTIFICATION_WEBHOOK_SECRET is empty while binding to ${!isLoopback ? `non-loopback host '${config.notificationWebhookHost || '0.0.0.0'}'` : 'production environment'}. The webhook must fail closed.`,
        hint: 'Set a secret Bearer token in NOTIFICATION_WEBHOOK_SECRET to protect the webhook endpoint.',
      });
    } else {
      validationWarningList.push({
        variableName: 'NOTIFICATION_WEBHOOK_SECRET',
        message: 'NOTIFICATION_WEBHOOK_ENABLED is true, but NOTIFICATION_WEBHOOK_SECRET is not set. Webhook will accept unauthenticated requests on loopback for local development.',
        hint: 'Set a secret Bearer token in NOTIFICATION_WEBHOOK_SECRET to protect the webhook endpoint.',
      });
    }
  }


  return {
    isValid: validationErrorList.length === 0,
    errors: validationErrorList,
    warnings: validationWarningList,
  };
}

