import { Bot, Context, GrammyError, HttpError } from 'grammy';
import axios from 'axios';
import { applicationLogger } from '../lib/logger.js';
import { calculateExponentialBackoff } from '../lib/resilience.js';
import { PrometheusMetricsRegistry } from '../observability/index.js';
import {
  AdapterConnectionState,
  MediaRejectionStage,
  MessagingAdapter,
  SendTextMessageOptions,
  SentMessageReceipt,
  SupportedMessengerChannel,
  TelegramSafeguardConfiguration,
  UserMessageCallback,
} from './types.js';
import {
  handleMediaDownloadFailure,
  isMediaPayloadSizeLimitExceeded,
  isMediaSizeExceeded,
  rejectOversizedMedia,
} from './mediaPolicy.js';
import {
  createTelegramGuideInlineKeyboard,
  createTelegramMainReplyKeyboard,
  createTelegramRescanInlineKeyboard,
  getTelegramBotCommands,
  getTelegramGuideTopicContent,
} from './telegramMenu.js';
import {
  getTelegramSettingsMenuContent,
  TelegramSettingsMenuPage,
} from './telegramSettingsMenu.js';
import {
  RuntimeSettingsManager,
  TIMEZONE_ALIAS_MAP,
} from '../config/runtimeSettingsManager.js';
import { isValidIanaTimezone } from '../config/environmentConfig.js';
import {
  escapeHtmlEntities,
  formatTelegramHtml,
} from './formatters/telegramFormatter.js';
import { handleReconciliationPagination } from '../core/reconciliation/reconciliationCardFormatter.js';
import { reconciliationSessionStore } from '../core/reconciliation/reconciliationSessionStore.js';
import { handleHistoryPagination } from '../core/history/historyPaginationFormatter.js';
import { handleSummaryRangeCallback } from '../core/summary/summaryRangeHandler.js';
import { handleBudgetCallback } from '../core/budget/budgetCallbackHandler.js';
import type { TransactionHistoryService, TransactionSummaryService, WalletMcpClientService } from '../wallet/index.js';
import { getActiveLanguage, getDictionary, SupportedLanguage } from '../i18n/index.js';

export type { TelegramSafeguardConfiguration };
export { escapeHtmlEntities, formatTelegramHtml };

export const MEDIA_GROUP_DEBOUNCE_MS = 2000;

function isValidCurrencyCode(rawCode: string): boolean {
  const normalized = rawCode.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(normalized)) {
    return false;
  }
  if (typeof Intl.supportedValuesOf === 'function') {
    try {
      return Intl.supportedValuesOf('currency').includes(normalized);
    } catch {
      // Fallback to 3-letter format check
    }
  }
  return true;
}

function resolveValidTimezoneInput(rawInput: string): string | null {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return null;
  }
  const aliasMatch = TIMEZONE_ALIAS_MAP[trimmed.toUpperCase()];
  if (aliasMatch) {
    return aliasMatch;
  }
  return isValidIanaTimezone(trimmed) ? trimmed : null;
}

type SettingPropertyUpdater = (value: string, manager: RuntimeSettingsManager) => Promise<void>;

const SETTING_PROPERTY_UPDATERS: Record<string, SettingPropertyUpdater> = {
  category: async (val, mgr) => {
    if (val === 'ask' || val === 'auto') {
      await mgr.updateSetting('categoryResolutionMode', val);
    }
  },
  auto_record: async (val, mgr) => {
    if (val === 'on' || val === 'off') {
      await mgr.updateSetting('autoRecordEnriched', val === 'on');
    }
  },
  ai_model: async (val, mgr) => {
    await mgr.updateSetting('aiModel', val);
  },
  language: async (val, mgr) => {
    if (val === 'id' || val === 'en') {
      await mgr.updateSetting('appLanguage', val);
    }
  },
  currency: async (val, mgr) => {
    const normalized = val.trim().toUpperCase();
    if (isValidCurrencyCode(normalized)) {
      await mgr.updateSetting('defaultCurrency', normalized);
    }
  },
  timezone: async (val, mgr) => {
    const resolvedTimezone = resolveValidTimezoneInput(val);
    if (resolvedTimezone) {
      await mgr.updateSetting('appTimezone', resolvedTimezone);
    }
  },
  ai_timeout: async (val, mgr) => {
    const seconds = Number.parseInt(val, 10);
    if (!Number.isNaN(seconds) && seconds > 0) {
      await mgr.updateSetting('aiRequestTimeoutSeconds', seconds);
    }
  },
  email_lookback: async (val, mgr) => {
    const minutes = Number.parseInt(val, 10);
    if (!Number.isNaN(minutes) && minutes > 0) {
      await mgr.updateSetting('emailLookbackMinutes', minutes);
    }
  },
  queue_interval: async (val, mgr) => {
    const ms = Number.parseInt(val, 10);
    if (!Number.isNaN(ms) && ms > 0) {
      await mgr.updateSetting('whatsappMessageQueueIntervalMs', ms);
    }
  },
  log_retention: async (val, mgr) => {
    const days = Number.parseInt(val, 10);
    if (!Number.isNaN(days) && days > 0) {
      await mgr.updateSetting('logRetentionDays', days);
    }
  },
};

interface StaticSettingsActionResult {
  targetPage?: TelegramSettingsMenuPage;
  feedbackAlert?: string;
  handled?: boolean;
}

type StaticSettingsActionHandler = (
  ctx: Context,
  manager: RuntimeSettingsManager,
  dictionary: ReturnType<typeof getDictionary>['telegramSettings']
) => Promise<StaticSettingsActionResult>;

const STATIC_SETTINGS_ACTIONS: Record<string, StaticSettingsActionHandler> = {
  'settings:home': async () => ({ targetPage: 'home' }),
  'settings:action:close': async (ctx, _mgr, dict) => {
    try {
      await ctx.deleteMessage();
    } catch {
      await ctx.editMessageText(dict.closeMenuNotice, { parse_mode: 'HTML' });
    }
    await ctx.answerCallbackQuery();
    return { handled: true };
  },
  'settings:action:reset': async (_ctx, mgr, dict) => {
    await mgr.resetToDefaults();
    return { targetPage: 'home', feedbackAlert: dict.resetAlert };
  },
  'settings:toggle:auto_record_enriched': async (_ctx, mgr, dict) => {
    const currentAutoRecord = mgr.getSetting('autoRecordEnriched');
    await mgr.updateSetting('autoRecordEnriched', !currentAutoRecord);
    return { targetPage: 'home', feedbackAlert: dict.savedAlert };
  },
  'settings:toggle:debug': async (_ctx, mgr, dict) => {
    const currentDebug = mgr.getSetting('debugLoggingEnabled');
    await mgr.updateSetting('debugLoggingEnabled', !currentDebug);
    return { targetPage: 'advanced', feedbackAlert: dict.savedAlert };
  },
  'settings:toggle:ai_fallback': async (_ctx, mgr, dict) => {
    const currentFallbacks = mgr.getSetting('aiFallbackModels');
    const hasFallbacks = Array.isArray(currentFallbacks) && currentFallbacks.length > 0;
    await mgr.updateSetting(
      'aiFallbackModels',
      hasFallbacks ? [] : ['gemini-3.6-flash', 'gemini-3.8-flash']
    );
    return { targetPage: 'ai_model', feedbackAlert: dict.savedAlert };
  },
};

/**
 * Messaging adapter integrating the Telegram Bot API via Grammy, enforcing fail-closed
 * user authorization, long-polling resilience, interactive menus, and media download protections.
 */
export class TelegramMessagingAdapter implements MessagingAdapter {
  public readonly channelName: SupportedMessengerChannel = 'telegram';
  private botInstance: Bot | null = null;
  private isRunning: boolean = false;
  private readonly normalizedAllowedUserId: string;

  private readonly maxStartupAttempts: number;
  private readonly startupRetryBaseDelayMs: number;
  private readonly startupRetryMaxDelayMs: number;
  private readonly maxMediaDownloadBytes: number;
  private transactionHistoryService?: TransactionHistoryService;
  private transactionSummaryService?: TransactionSummaryService;
  private walletMcpClient?: WalletMcpClientService;
  private readonly mediaGroupDebounceMap = new Map<
    string,
    {
      chatId: string;
      senderIdentifier: string;
      captionText: string;
      replyToMessageId?: string;
      replyToMessageText?: string;
      buffers: Buffer[];
      timer: NodeJS.Timeout;
    }
  >();

  constructor(
    private readonly botToken: string,
    private readonly allowedUserId: string,
    private readonly onUserMessageReceived: UserMessageCallback,
    safeguardConfiguration?: TelegramSafeguardConfiguration
  ) {
    const rawAllowedUserId = (this.allowedUserId || '').trim().replace(/^@/, '');
    this.normalizedAllowedUserId = /^\d+$/.test(rawAllowedUserId) ? rawAllowedUserId : '';
    this.maxStartupAttempts = safeguardConfiguration?.maxStartupAttempts ?? 5;
    this.startupRetryBaseDelayMs = safeguardConfiguration?.startupRetryBaseDelayMs ?? 2000;
    this.startupRetryMaxDelayMs = safeguardConfiguration?.startupRetryMaxDelayMs ?? 15000;
    this.maxMediaDownloadBytes = safeguardConfiguration?.maxMediaDownloadBytes ?? (10 * 1024 * 1024);
    this.transactionHistoryService = safeguardConfiguration?.transactionHistoryService;
    this.transactionSummaryService = safeguardConfiguration?.transactionSummaryService;
    this.walletMcpClient = safeguardConfiguration?.walletMcpClient;
  }

  public setTransactionHistoryService(service: TransactionHistoryService): void {
    this.transactionHistoryService = service;
  }

  public setTransactionSummaryService(service: TransactionSummaryService): void {
    this.transactionSummaryService = service;
  }

  public setWalletMcpClient(client: WalletMcpClientService): void {
    this.walletMcpClient = client;
  }

  public isAuthorizedSender(senderUserId: string, _senderUsername?: string): boolean {
    if (!this.normalizedAllowedUserId) {
      return false;
    }

    const cleanSenderUserId = (senderUserId || '').trim();
    return cleanSenderUserId === this.normalizedAllowedUserId;
  }

  public async handleInboundMiddleware(ctx: Context, next: () => Promise<void>): Promise<void> {
    const senderUserId = ctx.from?.id ? String(ctx.from.id) : '';
    const senderUsername = ctx.from?.username ? ctx.from.username : undefined;

    if (!this.isAuthorizedSender(senderUserId, senderUsername)) {
      if (!this.normalizedAllowedUserId) {
        applicationLogger.warn(
          '[SECURITY] Telegram rejected message: TELEGRAM_ALLOWED_USER_ID is not configured or invalid. Fail-closed authorization active.',
          { scope: 'security' }
        );
      } else {
        applicationLogger.warn(
          `[SECURITY] Telegram ignored message from unauthorized user: ${senderUserId} (@${ctx.from?.username || 'unknown'})`,
          { scope: 'security' }
        );
      }

      if (ctx.callbackQuery) {
        try {
          await ctx.answerCallbackQuery({ text: 'Akses ditolak / Unauthorized', show_alert: true });
        } catch {
          // Ignore failure to answer unauthorized callback
        }
      }
      return;
    }

    await next();
  }

  public async startConnection(): Promise<void> {
    if (this.botInstance) {
      await this.stopConnection();
    }

    if (!this.botToken) {
      throw new Error('[error] TELEGRAM_BOT_TOKEN is not defined.');
    }

    this.botInstance = new Bot(this.botToken);
    this.setupBotHandlers(this.botInstance);

    // Verify Bot Credentials & Start Long Polling
    try {
      const botProfile = await this.executeWithStartupRetry(
        () => this.botInstance!.api.getMe(),
        'Telegram api.getMe()'
      );
      const safeBotUsername = String(botProfile.username || 'unknown').replace(/[^\w]/g, '');
      const safeBotFirstName = String(botProfile.first_name || 'Bot').replace(/[^\w\s]/g, '');
      applicationLogger.success(
        `Telegram Bot connected successfully as @${safeBotUsername} (${safeBotFirstName})`
      );

      // Register official bot commands menu
      try {
        const botCommands = getTelegramBotCommands(getActiveLanguage());
        await this.executeWithStartupRetry(
          () => this.botInstance!.api.setMyCommands(botCommands),
          'Telegram api.setMyCommands()'
        );
        applicationLogger.info(`[INFO] Registered ${botCommands.length} Telegram bot commands successfully.`);
      } catch (setCommandsError: unknown) {
        applicationLogger.warn(
          `[WARN] Failed to register Telegram bot commands: ${setCommandsError instanceof Error ? setCommandsError.message : String(setCommandsError)}`
        );
      }

      if (this.normalizedAllowedUserId) {
        applicationLogger.warn(
          `Telegram whitelist active. Only responding to: ${this.normalizedAllowedUserId}`,
          { scope: 'security' }
        );
      } else {
        applicationLogger.warn(
          'TELEGRAM_ALLOWED_USER_ID is not set in .env. Inbound Telegram messages will be rejected (fail-closed).'
        );
      }

      this.isRunning = true;
      PrometheusMetricsRegistry.getInstance().setChannelStatus('telegram', true);
      const onPollingStarted = (): void => {
        applicationLogger.info('Telegram Bot polling loop is running and listening for messages.');
      };
      void this.botInstance
        .start({
          onStart: onPollingStarted,
        })
        .catch((pollingError: unknown) => {
          applicationLogger.error(
            `Telegram Bot polling error: ${pollingError instanceof Error ? pollingError.message : String(pollingError)}`
          );
        });
    } catch (startError: unknown) {
      this.isRunning = false;
      PrometheusMetricsRegistry.getInstance().setChannelStatus('telegram', false);
      const rawStartErrorMessage = startError instanceof Error ? startError.message : String(startError);
      const sanitizedStartError = this.botToken
        ? rawStartErrorMessage.replaceAll(this.botToken, '[REDACTED_TELEGRAM_TOKEN]')
        : rawStartErrorMessage;
      applicationLogger.error(`Failed to connect to Telegram Bot API: ${sanitizedStartError}`);
      throw startError;
    }
  }

  public getMaxStartupAttempts(): number {
    return this.maxStartupAttempts;
  }

  public getStartupRetryBaseDelayMs(): number {
    return this.startupRetryBaseDelayMs;
  }

  public getStartupRetryMaxDelayMs(): number {
    return this.startupRetryMaxDelayMs;
  }

  public getMaxMediaDownloadBytes(): number {
    return this.maxMediaDownloadBytes;
  }

  public calculateBackoffDelayMilliseconds(attemptIndex: number): number {
    return calculateExponentialBackoff({
      attempt: attemptIndex,
      baseMs: this.startupRetryBaseDelayMs,
      maxMs: this.startupRetryMaxDelayMs,
      jitterMinMs: 500,
      jitterMaxMs: 1500,
    });
  }

  public isRetryableNetworkError(error: unknown): boolean {
    if (!error) {
      return false;
    }

    if (error instanceof GrammyError) {
      // 401 Unauthorized or 404 Not Found indicates invalid token or non-existent bot
      if (error.error_code === 401 || error.error_code === 404) {
        return false;
      }
      // Rate limits (429) or Telegram internal errors (5xx) are transient and retryable
      if (error.error_code === 429 || error.error_code >= 500) {
        return true;
      }
      return false;
    }

    if (error instanceof HttpError) {
      return true;
    }

    const errorCode = (error as { code?: string })?.code;
    const retryableNetworkCodes = [
      'ECONNRESET',
      'ETIMEDOUT',
      'EAI_AGAIN',
      'ENOTFOUND',
      'ECONNREFUSED',
      'EHOSTUNREACH',
      'EPIPE',
    ];
    if (errorCode && retryableNetworkCodes.includes(errorCode)) {
      return true;
    }

    const errorMessage = error instanceof Error ? error.message : String(error);
    const retryableSubstrings = [
      'network request for',
      'getaddrinfo',
      'eai_again',
      'econnreset',
      'etimedout',
      'enotfound',
      'socket hang up',
      'timeout',
    ];
    return retryableSubstrings.some(substring =>
      errorMessage.toLowerCase().includes(substring)
    );
  }

  public async executeWithStartupRetry<T>(
    operation: () => Promise<T>,
    operationDescription: string = 'Telegram Bot API initialization'
  ): Promise<T> {
    let lastEncounteredError: unknown;

    for (let attemptIndex = 0; attemptIndex < this.maxStartupAttempts; attemptIndex++) {
      try {
        return await operation();
      } catch (error: unknown) {
        lastEncounteredError = error;
        const isRetryable = this.isRetryableNetworkError(error);

        if (!isRetryable) {
          applicationLogger.error(
            `Non-retryable error encountered during ${operationDescription}: ${error instanceof Error ? error.message : String(error)}`
          );
          throw error;
        }

        const isLastAttempt = attemptIndex === this.maxStartupAttempts - 1;
        if (isLastAttempt) {
          applicationLogger.error(
            `All ${this.maxStartupAttempts} startup attempts exhausted for ${operationDescription}. Final error: ${error instanceof Error ? error.message : String(error)}`
          );
          break;
        }

        const delayMilliseconds = this.calculateBackoffDelayMilliseconds(attemptIndex);
        applicationLogger.warn(
          `[WARN] ${operationDescription} failed (attempt ${attemptIndex + 1}/${this.maxStartupAttempts}): ${error instanceof Error ? error.message : String(error)}. Retrying in ${(delayMilliseconds / 1000).toFixed(1)}s...`
        );

        await new Promise(resolve => setTimeout(resolve, delayMilliseconds));
      }
    }

    throw lastEncounteredError;
  }

  public getConnectionState(): AdapterConnectionState {
    return this.isRunning ? 'connected' : 'idle';
  }

  public async sendTextMessage(
    targetChatIdentifier: string,
    messageText: string,
    options?: SendTextMessageOptions
  ): Promise<SentMessageReceipt> {
    if (!this.botInstance) {
      throw new Error('[error] Telegram bot is not initialized');
    }

    if (options?.isHelpMenu) {
      const currentLanguage = getActiveLanguage();
      const formattedHtmlText = formatTelegramHtml(messageText);
      const replyKeyboard = createTelegramMainReplyKeyboard(currentLanguage);

      try {
        const sentMenu = await this.botInstance.api.sendMessage(targetChatIdentifier, formattedHtmlText, {
          parse_mode: 'HTML',
          reply_markup: replyKeyboard,
        });

        const guideOverview = getTelegramGuideTopicContent('home', currentLanguage);
        if (guideOverview) {
          await this.botInstance.api.sendMessage(targetChatIdentifier, guideOverview.text, {
            parse_mode: 'HTML',
            reply_markup: guideOverview.replyMarkup,
          });
        }

        return { messageId: String(sentMenu.message_id) };
      } catch (htmlSendError: unknown) {
        applicationLogger.warn(
          `Telegram HTML parse failed for help menu, falling back to plain text for chat ${targetChatIdentifier}: ${htmlSendError}`
        );

        const fallbackSent = await this.botInstance.api.sendMessage(targetChatIdentifier, messageText, {
          reply_markup: replyKeyboard,
        });
        return { messageId: String(fallbackSent.message_id) };
      }
    }

    const formattedHtmlText = formatTelegramHtml(messageText);
    const replyMarkup = options?.replyMarkup as any;

    try {
      const sentMessage = await this.botInstance.api.sendMessage(targetChatIdentifier, formattedHtmlText, {
        parse_mode: 'HTML',
        ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
      });

      applicationLogger.fileDetail('telegram', 'Dispatched Telegram HTML Message', {
        targetChatIdentifier,
        messageLength: messageText.length,
        preview: messageText.substring(0, 120),
      });

      return { messageId: String(sentMessage.message_id) };
    } catch (htmlSendError: unknown) {
      // Fallback: If HTML formatting throws parse error (e.g. unclosed tag), send plain text
      applicationLogger.warn(
        `Telegram HTML parse failed, falling back to plain text for chat ${targetChatIdentifier}: ${htmlSendError}`
      );

      try {
        const fallbackSent = await this.botInstance.api.sendMessage(targetChatIdentifier, messageText, {
          ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
        });
        applicationLogger.fileDetail('telegram', 'Dispatched Telegram Plain Text Message (Fallback)', {
          targetChatIdentifier,
          messageLength: messageText.length,
        });

        return { messageId: String(fallbackSent.message_id) };
      } catch (fallbackError: unknown) {
        applicationLogger.error(`Failed to send Telegram message to ${targetChatIdentifier}: ${fallbackError}`);
        throw fallbackError;
      }
    }
  }

  public async sendTypingPresence(targetChatIdentifier: string): Promise<void> {
    if (!this.botInstance) {
      return;
    }

    try {
      await this.botInstance.api.sendChatAction(targetChatIdentifier, 'typing');
    } catch (presenceError: unknown) {
      applicationLogger.fileDetail('warn', 'Failed to send Telegram typing action', {
        targetChatIdentifier,
        error: presenceError instanceof Error ? presenceError.message : String(presenceError),
      });
    }
  }

  public async clearTypingPresence(_targetChatIdentifier: string): Promise<void> {
    // Telegram automatically clears typing presence after 5 seconds or upon sending a message
  }

  public async sendBroadcastNotification(
    messageText: string,
    options?: SendTextMessageOptions
  ): Promise<SentMessageReceipt | void> {
    if (!this.normalizedAllowedUserId) {
      applicationLogger.warn('Cannot broadcast Telegram notification: TELEGRAM_ALLOWED_USER_ID is not configured.');
      return;
    }

    return options !== undefined
      ? await this.sendTextMessage(this.normalizedAllowedUserId, messageText, options)
      : await this.sendTextMessage(this.normalizedAllowedUserId, messageText);
  }

  public async editTextMessage(
    targetChatIdentifier: string,
    messageId: string,
    messageText: string,
    options?: SendTextMessageOptions
  ): Promise<boolean> {
    if (!this.botInstance) {
      return false;
    }

    const numericMessageId = Number(messageId);
    if (!Number.isFinite(numericMessageId)) {
      return false;
    }

    const formattedHtmlText = formatTelegramHtml(messageText);
    const replyMarkup = options?.replyMarkup as any;

    try {
      if (replyMarkup) {
        await this.botInstance.api.editMessageText(
          targetChatIdentifier,
          numericMessageId,
          formattedHtmlText,
          {
            parse_mode: 'HTML',
            reply_markup: replyMarkup,
          }
        );
      } else {
        await this.botInstance.api.editMessageText(
          targetChatIdentifier,
          numericMessageId,
          formattedHtmlText,
          { parse_mode: 'HTML' }
        );
      }
      return true;
    } catch (htmlEditError: unknown) {
      const errorMessage = htmlEditError instanceof Error ? htmlEditError.message : String(htmlEditError);
      if (errorMessage.includes('message is not modified')) {
        return true;
      }

      applicationLogger.warn(
        `Telegram HTML edit failed, trying plain text fallback for message ${messageId}: ${htmlEditError}`
      );

      try {
        if (replyMarkup) {
          await this.botInstance.api.editMessageText(
            targetChatIdentifier,
            numericMessageId,
            messageText,
            { reply_markup: replyMarkup }
          );
        } else {
          await this.botInstance.api.editMessageText(
            targetChatIdentifier,
            numericMessageId,
            messageText
          );
        }
        return true;
      } catch (fallbackEditError: unknown) {
        applicationLogger.warn(
          `Telegram plain text edit also failed for message ${messageId}: ${fallbackEditError}`
        );
        return false;
      }
    }
  }

  public async editBroadcastNotification(
    messageId: string,
    messageText: string,
    options?: SendTextMessageOptions
  ): Promise<boolean> {
    if (!this.normalizedAllowedUserId) {
      return false;
    }
    return options !== undefined
      ? this.editTextMessage(this.normalizedAllowedUserId, messageId, messageText, options)
      : this.editTextMessage(this.normalizedAllowedUserId, messageId, messageText);
  }

  public async deleteTextMessage(
    targetChatIdentifier: string,
    messageId: string
  ): Promise<boolean> {
    if (!this.botInstance) {
      return false;
    }

    const numericMessageId = Number(messageId);
    if (!Number.isFinite(numericMessageId)) {
      return false;
    }

    try {
      await this.botInstance.api.deleteMessage(targetChatIdentifier, numericMessageId);
      applicationLogger.fileDetail('telegram', 'Deleted Telegram Message', {
        targetChatIdentifier,
        messageId: numericMessageId,
      });
      return true;
    } catch (deleteError: unknown) {
      const errorMessage = deleteError instanceof Error ? deleteError.message : String(deleteError);
      applicationLogger.fileDetail('warn', 'Failed to delete Telegram message', {
        targetChatIdentifier,
        messageId: numericMessageId,
        error: errorMessage,
      });
      return false;
    }
  }

  public async clearMessageReplyMarkup(
    targetChatIdentifier: string,
    messageId: string
  ): Promise<boolean> {
    if (!this.botInstance) {
      return false;
    }

    const numericChatId = Number(targetChatIdentifier);
    const numericMessageId = Number(messageId);
    if (!Number.isFinite(numericChatId) || !Number.isFinite(numericMessageId)) {
      return false;
    }

    try {
      await this.botInstance.api.editMessageReplyMarkup(numericChatId, numericMessageId, {
        reply_markup: undefined,
      });
      return true;
    } catch {
      return false;
    }
  }

  public setupBotHandlers(bot: Bot): void {
    // 1. Security Whitelist Middleware
    bot.use(async (ctx, next) => {
      await this.handleInboundMiddleware(ctx, next);
    });

    // 2. Official Settings Bot Command
    if (typeof bot.command === 'function') {
      bot.command(['settings', 'pengaturan'], async ctx => {
        const rawArgs = typeof ctx.match === 'string' ? ctx.match : '';
        await this.handleSettingsCommand(ctx, rawArgs);
      });
    }

    // 3. Handle Interactive Callback Queries (Guide & Settings)
    bot.on('callback_query:data', async ctx => {
      const callbackData = ctx.callbackQuery.data;
      if (!callbackData) {
        await ctx.answerCallbackQuery();
        return;
      }

      if (callbackData.startsWith('guide:')) {
        const topic = callbackData.replace('guide:', '');
        const currentLanguage = getActiveLanguage();
        const guideContent = getTelegramGuideTopicContent(topic, currentLanguage);
        if (guideContent) {
          try {
            await ctx.editMessageText(guideContent.text, {
              parse_mode: 'HTML',
              reply_markup: guideContent.replyMarkup,
            });
          } catch (editError: unknown) {
            applicationLogger.fileDetail('telegram', 'Guide message edit unchanged or ignored', {
              error: editError instanceof Error ? editError.message : String(editError),
            });
          }
        }
        await ctx.answerCallbackQuery();
      } else if (callbackData.startsWith('settings:')) {
        await this.handleSettingsCallbackQuery(ctx, callbackData);
      } else if (callbackData.startsWith('rescan:')) {
        await ctx.answerCallbackQuery();
        const minutes = callbackData.replace('rescan:', '');
        const chatId = String(ctx.chat?.id);
        const senderIdentifier = ctx.from?.id ? String(ctx.from.id) : chatId;

        try {
          const currentLanguage = getActiveLanguage();
          const initiatedText = currentLanguage === 'en' ? '<i>Rescan initiated...</i>' : '<i>Rescan dimulai...</i>';
          await ctx.editMessageText(initiatedText, { parse_mode: 'HTML' });
        } catch {
          // ignore edit errors
        }

        await this.onUserMessageReceived({
          channel: 'telegram',
          messageType: 'text',
          chatIdentifier: chatId,
          senderIdentifier,
          textPayload: `/rescan ${minutes}m`,
        });
      } else if (callbackData.startsWith('delete:confirm:')) {
        await ctx.answerCallbackQuery();
        const targetMessageId = callbackData.replace('delete:confirm:', '');
        const chatId = String(ctx.chat?.id);
        const senderIdentifier = ctx.from?.id ? String(ctx.from.id) : chatId;

        try {
          const currentLanguage = getActiveLanguage();
          const deletingText = currentLanguage === 'en' ? '<i>Deleting transaction...</i>' : '<i>Menghapus transaksi...</i>';
          await ctx.editMessageText(deletingText, { parse_mode: 'HTML' });
        } catch {
          // ignore edit errors
        }

        await this.onUserMessageReceived({
          channel: 'telegram',
          messageType: 'text',
          chatIdentifier: chatId,
          senderIdentifier,
          textPayload: `/delete_confirm ${targetMessageId}`,
        });
      } else if (callbackData.startsWith('delete:cancel:')) {
        await ctx.answerCallbackQuery();
        const currentLanguage = getActiveLanguage();
        const cancelledText = getDictionary(currentLanguage).records.deleteCancelledText;
        try {
          await ctx.editMessageText(formatTelegramHtml(cancelledText), { parse_mode: 'HTML' });
        } catch {
          // ignore edit errors
        }
      } else if (callbackData.startsWith('pending:confirm:') || callbackData.startsWith('pending:reject:')) {
        await ctx.answerCallbackQuery();
        const isConfirm = callbackData.startsWith('pending:confirm:');
        const ticketId = callbackData.replace(isConfirm ? 'pending:confirm:' : 'pending:reject:', '');
        const chatId = String(ctx.chat?.id);
        const senderIdentifier = ctx.from?.id ? String(ctx.from.id) : chatId;

        try {
          await ctx.editMessageReplyMarkup({ reply_markup: undefined });
        } catch {
          // ignore edit errors
        }

        await this.onUserMessageReceived({
          channel: 'telegram',
          messageType: 'text',
          chatIdentifier: chatId,
          senderIdentifier,
          textPayload: `${isConfirm ? 'ya' : 'batal'} #${ticketId}`,
          replyToMessageId: ctx.callbackQuery.message ? String(ctx.callbackQuery.message.message_id) : undefined,
        });
      } else if (callbackData.startsWith('ac:')) {
        const chatId = String(ctx.chat?.id);
        const senderIdentifier = ctx.from?.id ? String(ctx.from.id) : chatId;
        const replyToMessageId = ctx.callbackQuery.message
          ? String(ctx.callbackQuery.message.message_id)
          : undefined;
        await ctx.answerCallbackQuery();

        if (callbackData.startsWith('ac:s:')) {
          const rest = callbackData.slice('ac:s:'.length);
          const colonIdx = rest.indexOf(':');
          if (colonIdx > 0) {
            const ticketId = rest.slice(0, colonIdx);
            const accountId = rest.slice(colonIdx + 1);
            try {
              await ctx.editMessageReplyMarkup({ reply_markup: undefined });
            } catch {
              // ignore edit errors
            }
            await this.onUserMessageReceived({
              channel: 'telegram',
              messageType: 'text',
              chatIdentifier: chatId,
              senderIdentifier,
              textPayload: `/acc_select ${ticketId} ${accountId}`,
              replyToMessageId,
            });
          }
        } else if (callbackData.startsWith('ac:c:')) {
          const ticketId = callbackData.slice('ac:c:'.length);
          try {
            await ctx.editMessageReplyMarkup({ reply_markup: undefined });
          } catch {
            // ignore edit errors
          }
          await this.onUserMessageReceived({
            channel: 'telegram',
            messageType: 'text',
            chatIdentifier: chatId,
            senderIdentifier,
            textPayload: `batal #${ticketId}`,
            replyToMessageId,
          });
        }
      } else if (callbackData.startsWith('recon:')) {
        if (callbackData === 'recon:noop') {
          await ctx.answerCallbackQuery();
          return;
        }

        if (callbackData === 'recon:cancel_prompt') {
          const chatId = String(ctx.chat?.id);
          const senderIdentifier = ctx.from?.id ? String(ctx.from.id) : chatId;
          await ctx.answerCallbackQuery({ text: 'Rekonsiliasi dibatalkan' });
          await this.onUserMessageReceived({
            channel: 'telegram',
            messageType: 'text',
            chatIdentifier: chatId,
            senderIdentifier,
            textPayload: '/recon_cancel',
            replyToMessageId: ctx.callbackQuery.message ? String(ctx.callbackQuery.message.message_id) : undefined,
          });
          return;
        }

        if (callbackData.startsWith('recon:select_acc:')) {
          const accountId = callbackData.slice('recon:select_acc:'.length);
          const chatId = String(ctx.chat?.id);
          const senderIdentifier = ctx.from?.id ? String(ctx.from.id) : chatId;
          await ctx.answerCallbackQuery();
          await this.onUserMessageReceived({
            channel: 'telegram',
            messageType: 'text',
            chatIdentifier: chatId,
            senderIdentifier,
            textPayload: `/recon_select ${accountId}`,
            replyToMessageId: ctx.callbackQuery.message ? String(ctx.callbackQuery.message.message_id) : undefined,
          });
          return;
        }

        if (callbackData.endsWith(':spawn_missing')) {
          const parts = callbackData.split(':');
          const sessionId = parts[1];
          const session = reconciliationSessionStore.getSession(sessionId);
          if (!session) {
            await ctx.answerCallbackQuery({
              text: 'Sesi rekonsiliasi telah berakhir. Silakan jalankan ulang /reconciliation.',
              show_alert: true,
            });
            return;
          }

          const chatId = String(ctx.chat?.id);
          const senderIdentifier = ctx.from?.id ? String(ctx.from.id) : chatId;

          await ctx.answerCallbackQuery({ text: 'Menampilkan transaksi terlewat...' });
          await this.onUserMessageReceived({
            channel: 'telegram',
            messageType: 'text',
            chatIdentifier: chatId,
            senderIdentifier,
            textPayload: `/recon_spawn ${sessionId}`,
          });
          return;
        }

        const paginationResult = handleReconciliationPagination(callbackData);
        if (paginationResult) {
          await ctx.answerCallbackQuery();
          try {
            await ctx.editMessageText(formatTelegramHtml(paginationResult.text), {
              parse_mode: 'HTML',
              reply_markup: paginationResult.replyMarkup as any,
            });
          } catch {
            // ignore unchanged edits or network drops
          }
        } else {
          await ctx.answerCallbackQuery({
            text: 'Sesi rekonsiliasi telah berakhir. Silakan jalankan ulang /reconciliation.',
            show_alert: true,
          });
        }
      } else if (callbackData.startsWith('hist:')) {
        if (callbackData === 'hist:noop' || callbackData.endsWith(':noop')) {
          await ctx.answerCallbackQuery();
          return;
        }

        const currentLanguage = getActiveLanguage();
        const paginationResult = await handleHistoryPagination(
          callbackData,
          this.transactionHistoryService,
          currentLanguage
        );

        if (paginationResult) {
          await ctx.answerCallbackQuery();
          try {
            await ctx.editMessageText(formatTelegramHtml(paginationResult.text), {
              parse_mode: 'HTML',
              reply_markup: paginationResult.replyMarkup as any,
            });
          } catch {
            // ignore unchanged edits or network drops
          }
        } else {
          await ctx.answerCallbackQuery({
            text: currentLanguage === 'en'
              ? 'History session has expired. Please run /history again.'
              : 'Sesi riwayat telah berakhir. Silakan jalankan ulang /riwayat.',
            show_alert: true,
          });
        }
      } else if (callbackData.startsWith('sum:range:')) {
        await ctx.answerCallbackQuery();
        if (this.transactionSummaryService) {
          const currentLanguage = getActiveLanguage();
          const summaryResult = await handleSummaryRangeCallback(
            callbackData,
            this.transactionSummaryService,
            currentLanguage
          );

          if (summaryResult) {
            try {
              await ctx.editMessageText(formatTelegramHtml(summaryResult.text), {
                parse_mode: 'HTML',
                reply_markup: summaryResult.replyMarkup,
              });
            } catch (editError: unknown) {
              applicationLogger.fileDetail('telegram', 'Summary range message edit unchanged or ignored', {
                error: editError instanceof Error ? editError.message : String(editError),
              });
            }
          }
        }
      } else if (callbackData.startsWith('bgt:')) {
        await ctx.answerCallbackQuery();
        if (this.walletMcpClient) {
          const currentLanguage = getActiveLanguage();
          const budgetResult = await handleBudgetCallback(
            callbackData,
            this.walletMcpClient,
            currentLanguage
          );

          if (budgetResult) {
            try {
              await ctx.editMessageText(formatTelegramHtml(budgetResult.text), {
                parse_mode: 'HTML',
                reply_markup: budgetResult.replyMarkup,
              });
            } catch (editError: unknown) {
              applicationLogger.fileDetail('telegram', 'Budget status message edit unchanged or ignored', {
                error: editError instanceof Error ? editError.message : String(editError),
              });
            }
          }
        }
      } else {
        await ctx.answerCallbackQuery();
      }
    });

    // 4. Handle Text Messages
    bot.on('message:text', async ctx => {
      const textContent = ctx.message.text?.trim();
      if (!textContent) {
        return;
      }

      const settingsCommandMatch = textContent.match(/^(?:\/)?(?:settings|pengaturan)(?:\s+(.*))?$/i);
      if (settingsCommandMatch) {
        await this.handleSettingsCommand(ctx, settingsCommandMatch[1] || '');
        return;
      }

      const chatId = String(ctx.chat.id);
      const senderIdentifier = ctx.from?.id ? String(ctx.from.id) : chatId;
      const replyTo = ctx.message.reply_to_message;
      const replyToMessageId = replyTo ? String(replyTo.message_id) : undefined;
      const replyToMessageText = replyTo?.text || replyTo?.caption || undefined;

      await this.onUserMessageReceived({
        channel: 'telegram',
        chatIdentifier: chatId,
        senderIdentifier,
        messageType: 'text',
        textPayload: textContent,
        replyToMessageId,
        replyToMessageText,
      });
    });

    // 4. Handle Photo Messages (e.g. Receipt Photo for Vision)
    bot.on('message:photo', async ctx => {
      const photoVariants = ctx.message.photo;
      if (!photoVariants || photoVariants.length === 0) {
        return;
      }

      const chatId = String(ctx.chat.id);
      const senderIdentifier = ctx.from?.id ? String(ctx.from.id) : chatId;
      const captionText = ctx.message.caption || '';
      const replyTo = ctx.message.reply_to_message;
      const replyToMessageId = replyTo ? String(replyTo.message_id) : undefined;
      const replyToMessageText = replyTo?.text || replyTo?.caption || undefined;

      try {
        // Pick the highest resolution photo variant (last in array)
        const highestResolutionPhoto = photoVariants[photoVariants.length - 1];

        if (
          highestResolutionPhoto.file_size &&
          isMediaSizeExceeded(highestResolutionPhoto.file_size, this.maxMediaDownloadBytes)
        ) {
          await this.rejectOversizedPhoto(
            chatId,
            senderIdentifier,
            highestResolutionPhoto.file_size,
            'declared_size'
          );
          return;
        }

        const fileMetadata = await ctx.api.getFile(highestResolutionPhoto.file_id);

        if (!fileMetadata.file_path) {
          throw new Error('Telegram file_path is unavailable');
        }

        if (
          fileMetadata.file_size &&
          isMediaSizeExceeded(fileMetadata.file_size, this.maxMediaDownloadBytes)
        ) {
          await this.rejectOversizedPhoto(
            chatId,
            senderIdentifier,
            fileMetadata.file_size,
            'metadata'
          );
          return;
        }

        const downloadFileUrl = `https://api.telegram.org/file/bot${this.botToken}/${fileMetadata.file_path}`;
        const fileDownloadResponse = await axios.get<ArrayBuffer>(downloadFileUrl, {
          responseType: 'arraybuffer',
          timeout: 30000,
          maxContentLength: this.maxMediaDownloadBytes,
          maxBodyLength: this.maxMediaDownloadBytes,
        });

        const imageBuffer = Buffer.from(fileDownloadResponse.data);

        if (isMediaSizeExceeded(imageBuffer.length, this.maxMediaDownloadBytes)) {
          await this.rejectOversizedPhoto(
            chatId,
            senderIdentifier,
            imageBuffer.length,
            'buffer'
          );
          return;
        }

        const mediaGroupId = ctx.message.media_group_id;
        if (!mediaGroupId) {
          await this.onUserMessageReceived({
            channel: 'telegram',
            chatIdentifier: chatId,
            senderIdentifier,
            messageType: 'image',
            textPayload: captionText,
            imageBuffer,
            imageBuffers: [imageBuffer],
            imageMimeType: 'image/jpeg',
            replyToMessageId,
            replyToMessageText,
          });
          return;
        }

        let groupEntry = this.mediaGroupDebounceMap.get(mediaGroupId);
        if (groupEntry) {
          clearTimeout(groupEntry.timer);
          if (!groupEntry.captionText && captionText) {
            groupEntry.captionText = captionText;
          }
          if (!groupEntry.replyToMessageId && replyToMessageId) {
            groupEntry.replyToMessageId = replyToMessageId;
            groupEntry.replyToMessageText = replyToMessageText;
          }
          groupEntry.buffers.push(imageBuffer);
        } else {
          groupEntry = {
            chatId,
            senderIdentifier,
            captionText,
            replyToMessageId,
            replyToMessageText,
            buffers: [imageBuffer],
            timer: setTimeout(() => {}, 0),
          };
          this.mediaGroupDebounceMap.set(mediaGroupId, groupEntry);
        }

        const activeGroup = groupEntry;
        activeGroup.timer = setTimeout(async () => {
          this.mediaGroupDebounceMap.delete(mediaGroupId);
          try {
            await this.onUserMessageReceived({
              channel: 'telegram',
              chatIdentifier: activeGroup.chatId,
              senderIdentifier: activeGroup.senderIdentifier,
              messageType: 'image',
              textPayload: activeGroup.captionText,
              imageBuffer: activeGroup.buffers[0],
              imageBuffers: activeGroup.buffers,
              imageMimeType: 'image/jpeg',
              replyToMessageId: activeGroup.replyToMessageId,
              replyToMessageText: activeGroup.replyToMessageText,
            });
          } catch (dispatchError: unknown) {
            applicationLogger.error(
              `[Telegram] Failed dispatching media group: ${dispatchError instanceof Error ? dispatchError.message : String(dispatchError)}`
            );
          }
        }, MEDIA_GROUP_DEBOUNCE_MS);
        return;
      } catch (downloadError: unknown) {
        if (isMediaPayloadSizeLimitExceeded(downloadError)) {
          await this.rejectOversizedPhoto(
            chatId,
            senderIdentifier,
            undefined,
            'download_stream',
            {
              error:
                downloadError instanceof Error
                  ? { name: downloadError.name, message: downloadError.message }
                  : String(downloadError),
            }
          );
          return;
        }

        await handleMediaDownloadFailure({
          channel: 'telegram',
          chatIdentifier: chatId,
          senderIdentifier,
          downloadError,
          sendTextMessage: async (targetChatIdentifier, messageText) => {
            await this.sendTextMessage(targetChatIdentifier, messageText);
          },
          redactToken: this.botToken,
        });
      }
    });

    // Global Telegram Error Handler
    bot.catch(botError => {
      applicationLogger.error(`Telegram Bot encountered an unhandled error: ${botError.message}`);
      applicationLogger.fileDetail('error', 'Telegram Bot Internal Error', {
        error: botError instanceof Error
          ? { name: botError.name, message: botError.message, stack: botError.stack }
          : String(botError),
      });
    });
  }

  private async rejectOversizedPhoto(
    chatIdentifier: string,
    senderIdentifier: string,
    actualBytes: number | undefined,
    rejectionStage: MediaRejectionStage,
    additionalMetadata?: Record<string, unknown>
  ): Promise<void> {
    await rejectOversizedMedia({
      channel: 'telegram',
      chatIdentifier,
      senderIdentifier,
      maxMediaDownloadBytes: this.maxMediaDownloadBytes,
      actualBytes,
      rejectionStage,
      sendTextMessage: async (targetChatIdentifier, messageText) => {
        await this.sendTextMessage(targetChatIdentifier, messageText);
      },
      additionalMetadata,
    });
  }

  public async handleSettingsCommand(ctx: Context, rawArguments: string = ''): Promise<void> {
    const currentLanguage = getActiveLanguage();
    const trimmedArgs = rawArguments.trim();

    if (!trimmedArgs) {
      const menuContent = getTelegramSettingsMenuContent('home', currentLanguage);
      await ctx.reply(menuContent.text, {
        parse_mode: 'HTML',
        reply_markup: menuContent.replyMarkup,
      });
      return;
    }

    const dictionary = getDictionary(currentLanguage).telegramSettings;
    const [rawSubcommand, ...valueTokens] = trimmedArgs.split(/\s+/);
    const subcommand = (rawSubcommand || '').toLowerCase();
    const rawValue = valueTokens.join(' ').trim();
    const settingsManager = RuntimeSettingsManager.getInstance();

    if ((subcommand === 'timezone' || subcommand === 'tz') && rawValue) {
      const resolvedTimezone = resolveValidTimezoneInput(rawValue);
      if (!resolvedTimezone) {
        await ctx.reply(dictionary.commandInvalidTimezone(escapeHtmlEntities(rawValue)), {
          parse_mode: 'HTML',
        });
        return;
      }

      await settingsManager.updateSetting('appTimezone', resolvedTimezone);
      await ctx.reply(
        dictionary.commandUpdatedSetting(dictionary.summaryLabels.timezone, resolvedTimezone),
        { parse_mode: 'HTML' }
      );
      return;
    }

    if ((subcommand === 'currency' || subcommand === 'curr') && rawValue) {
      const normalizedCurrency = rawValue.toUpperCase();
      if (!isValidCurrencyCode(normalizedCurrency)) {
        await ctx.reply(dictionary.commandInvalidCurrency(escapeHtmlEntities(rawValue)), {
          parse_mode: 'HTML',
        });
        return;
      }

      await settingsManager.updateSetting('defaultCurrency', normalizedCurrency);
      await ctx.reply(
        dictionary.commandUpdatedSetting(dictionary.summaryLabels.currency, normalizedCurrency),
        { parse_mode: 'HTML' }
      );
      return;
    }

    await ctx.reply(dictionary.commandUsageHint, { parse_mode: 'HTML' });
  }

  private syncBotCommandsForLanguage(languageCode: SupportedLanguage): void {
    const setMyCommands = this.botInstance?.api?.setMyCommands;
    if (typeof setMyCommands !== 'function') {
      return;
    }

    const updatedCommands = getTelegramBotCommands(languageCode);
    void Promise.resolve(setMyCommands.call(this.botInstance!.api, updatedCommands)).catch(
      (syncError: unknown) => {
        applicationLogger.warn(
          `[WARN] Failed to refresh Telegram bot commands for language ${languageCode}: ${syncError instanceof Error ? syncError.message : String(syncError)}`
        );
      }
    );
  }

  public async handleSettingsCallbackQuery(ctx: Context, callbackData: string): Promise<void> {
    const senderUserId = ctx.from?.id ? String(ctx.from.id) : '';
    if (!this.isAuthorizedSender(senderUserId, ctx.from?.username)) {
      try {
        await ctx.answerCallbackQuery({ text: 'Akses ditolak / Unauthorized', show_alert: true });
      } catch {
        // Ignore failure
      }
      return;
    }

    const settingsManager = RuntimeSettingsManager.getInstance();
    const currentLanguage = getActiveLanguage();
    const dictionary = getDictionary(currentLanguage).telegramSettings;

    let targetPage: TelegramSettingsMenuPage = 'home';
    let feedbackAlert: string | undefined;

    try {
      const staticAction = STATIC_SETTINGS_ACTIONS[callbackData];
      if (staticAction) {
        const actionResult = await staticAction(ctx, settingsManager, dictionary);
        if (actionResult.handled) {
          return;
        }
        targetPage = actionResult.targetPage || 'home';
        feedbackAlert = actionResult.feedbackAlert;
      } else if (callbackData.startsWith('settings:page:')) {
        targetPage = callbackData.replace('settings:page:', '') as TelegramSettingsMenuPage;
      } else if (callbackData.startsWith('settings:set:')) {
        const settingPayload = callbackData.replace('settings:set:', '');
        const firstColonIndex = settingPayload.indexOf(':');
        if (firstColonIndex > 0) {
          const settingKey = settingPayload.slice(0, firstColonIndex);
          const settingValue = settingPayload.slice(firstColonIndex + 1);
          const updater = SETTING_PROPERTY_UPDATERS[settingKey];
          if (updater) {
            await updater(settingValue, settingsManager);
            targetPage = settingKey as TelegramSettingsMenuPage;
            feedbackAlert = dictionary.savedAlert;
          }
        }
      }

      const activeLanguage = getActiveLanguage();
      if (callbackData.startsWith('settings:set:language:') || callbackData === 'settings:action:reset') {
        this.syncBotCommandsForLanguage(activeLanguage);
      }
      const menuContent = getTelegramSettingsMenuContent(targetPage, activeLanguage, settingsManager);

      try {
        await ctx.editMessageText(menuContent.text, {
          parse_mode: 'HTML',
          reply_markup: menuContent.replyMarkup,
        });
      } catch (editError: unknown) {
        const errorMsg = editError instanceof Error ? editError.message : String(editError);
        if (!errorMsg.includes('message is not modified')) {
          applicationLogger.warn(`Failed to edit settings menu message: ${errorMsg}`);
        }
      }

      await ctx.answerCallbackQuery(feedbackAlert ? { text: feedbackAlert } : undefined);
    } catch (handlerError: unknown) {
      applicationLogger.error(`Error handling settings callback query: ${handlerError}`);
      try {
        await ctx.answerCallbackQuery({ text: 'Error updating setting' });
      } catch {
        // Ignore
      }
    }
  }

  public async stopConnection(): Promise<void> {
    for (const item of this.mediaGroupDebounceMap.values()) {
      clearTimeout(item.timer);
    }
    this.mediaGroupDebounceMap.clear();

    if (this.botInstance && this.isRunning) {
      try {
        await this.botInstance.stop();
      } catch (stopError: unknown) {
        applicationLogger.warn(`Error stopping Telegram bot: ${stopError}`);
      }
      this.isRunning = false;
      this.botInstance = null;
      PrometheusMetricsRegistry.getInstance().setChannelStatus('telegram', false);
    }
  }
}
