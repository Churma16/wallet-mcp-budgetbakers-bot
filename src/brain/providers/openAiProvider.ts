import { AxiosInstance } from 'axios';
import { WalletAccountItem, WalletCategoryItem } from '../../wallet/index.js';
import { GateEvaluationResult } from '../../email/index.js';
import { applicationLogger } from '../../lib/logger.js';
import {
  FinancialAiProvider,
  ExtractedFinancialIntent,
  ExtractedEmailTransactionData,
  TokenUsageStatistics,
  AccountClarificationQuestionContext,
  AccountClarificationProposal,
  CategoryClassificationProposal,
  DateEditInterpretationProposal,
  UnifiedClarificationCandidate,
  AiProcessingExecutionOptions,
  ModelFallbackProgressCallback,
} from '../types.js';
import type { BankMutationItem } from '../../core/reconciliation/types.js';
import {
  buildStatementSystemInstruction,
  buildStatementPrompt,
} from '../prompts/promptStatementTemplate.js';
import { parseStatementExtractionResponse } from '../parsers/statementParser.js';
import {
  isAiResponseParseError,
  parseClarificationQuestionResponse,
  parseClarificationProposalResponse,
  parseCategoryClassificationResponse,
} from './jsonExtraction.js';
import { CategoryContextService } from '../category/categoryContext.js';
import {
  buildAccountClarificationQuestionPrompt,
  buildAccountClarificationReplyPrompt,
  buildCategoryClassificationPrompt,
  buildDateEditPrompt,
  parseDateEditResponse,
} from '../prompts/prompts.js';
import {
  SystemInstructionCache,
  executeTextWorkflow,
  executeReceiptWorkflow,
  executeEmailTransactionWorkflow,
} from './providerWorkflow.js';
import {
  OpenAiCompatibleProviderConfiguration,
  createOpenAiHttpClient,
  executeChatCompletionWithFallback,
} from './openAiClient.js';
import {
  ModelRoutingStrategy,
  createModelRoutingStrategy,
} from './routingStrategy.js';
import { RuntimeSettingsManager } from '../../config/index.js';

export type { OpenAiCompatibleProviderConfiguration };

/**
 * AI Provider implementation for OpenAI-compatible REST APIs.
 *
 * Core Purpose & Responsibility:
 * Handles financial intent parsing, receipt vision extraction, email evaluation, and clarification
 * against OpenAI chat completion endpoints (e.g. Groq, DeepSeek, Ollama, OpenRouter).
 *
 * Architectural Role:
 * Implements the FinancialAiProvider interface using Axios HTTP client, supporting candidate model
 * fallbacks, system instruction compiling, and structured JSON extraction.
 */
export class OpenAiCompatibleAiProvider implements FinancialAiProvider {
  public readonly providerName: string;
  private readonly httpClient: AxiosInstance;
  private readonly candidateModelList: string[];
  private readonly requestTimeoutMilliseconds: number;
  private readonly categoryContextService?: CategoryContextService;
  private readonly systemInstructionCache: SystemInstructionCache;
  private readonly routingStrategy: ModelRoutingStrategy;

  constructor(configuration: OpenAiCompatibleProviderConfiguration) {
    this.providerName = configuration.providerName || 'openai-compatible';
    this.requestTimeoutMilliseconds = configuration.requestTimeoutMilliseconds || 25000;
    this.categoryContextService = configuration.categoryContextService;
    this.systemInstructionCache = new SystemInstructionCache(configuration.categoryContextService);
    this.routingStrategy = createModelRoutingStrategy(configuration.routingStrategy);
    this.candidateModelList = Array.from(
      new Set([configuration.primaryModelName, ...(configuration.fallbackModelList || [])])
    );
    this.httpClient = createOpenAiHttpClient(
      configuration.baseUrl,
      configuration.apiKey,
      this.requestTimeoutMilliseconds
    );
  }

  private getEffectiveCandidateModels(): string[] {
    const runtimeManager = RuntimeSettingsManager.getInstance();
    const storedOverrides = runtimeManager.getStoredOverrides();
    if (storedOverrides.aiModel) {
      const fallbacks = storedOverrides.aiFallbackModels && storedOverrides.aiFallbackModels.length > 0
        ? storedOverrides.aiFallbackModels
        : this.candidateModelList.slice(1);
      return Array.from(new Set([storedOverrides.aiModel, ...fallbacks]));
    }
    return this.candidateModelList;
  }

  public getPrimaryModel(): string {
    return this.getEffectiveCandidateModels()[0] || this.providerName;
  }

  private getEffectiveTimeoutMs(): number {
    const runtimeManager = RuntimeSettingsManager.getInstance();
    const storedOverrides = runtimeManager.getStoredOverrides();
    if (storedOverrides.aiRequestTimeoutSeconds && storedOverrides.aiRequestTimeoutSeconds > 0) {
      return storedOverrides.aiRequestTimeoutSeconds * 1000;
    }
    return this.requestTimeoutMilliseconds;
  }

  private executeChatCompletion(
    messages: Array<Record<string, unknown>>,
    requestContextDescription?: string,
    enforceJsonResponseFormat: boolean = true,
    onFallbackAttempt?: ModelFallbackProgressCallback,
    operation?: string,
    executionOptions?: Pick<AiProcessingExecutionOptions, 'onModelAttempt' | 'onModelResolved'>
  ) {
    return executeChatCompletionWithFallback(
      this.httpClient,
      this.routingStrategy.orderCandidates(this.getEffectiveCandidateModels()),
      this.providerName,
      this.getEffectiveTimeoutMs(),
      messages,
      requestContextDescription,
      enforceJsonResponseFormat,
      onFallbackAttempt,
      operation,
      executionOptions
    );
  }

  public async processTextMessage(
    userMessageText: string,
    availableAccountList: WalletAccountItem[],
    availableCategoryList: WalletCategoryItem[],
    referenceInstant: Date = new Date(),
    options?: AiProcessingExecutionOptions
  ): Promise<ExtractedFinancialIntent> {
    return executeTextWorkflow(
      {
        userMessageText,
        availableAccountList,
        availableCategoryList,
        referenceInstant,
        systemInstructionCache: this.systemInstructionCache,
        providerLabel: this.providerName,
      },
      (prepared) => {
        const messages = [
          { role: 'system', content: prepared.systemInstruction },
          { role: 'user', content: prepared.promptText },
        ];
        return this.executeChatCompletion(
          messages,
          prepared.requestContextDescription,
          true,
          options?.onFallback,
          'intent_text'
        );
      }
    );
  }

  public async processImageMessage(
    imageBuffer: Buffer,
    mimeType: string,
    optionalCaption: string,
    availableAccountList: WalletAccountItem[],
    availableCategoryList: WalletCategoryItem[],
    referenceInstant: Date = new Date(),
    options?: AiProcessingExecutionOptions
  ): Promise<ExtractedFinancialIntent> {
    try {
      return await executeReceiptWorkflow(
        {
          imageBuffer,
          mimeType,
          optionalCaption,
          availableAccountList,
          availableCategoryList,
          referenceInstant,
          categoryContextService: this.categoryContextService,
          providerLabel: this.providerName,
        },
        (prepared) => {
          const base64ImageUrl = `data:${mimeType};base64,${imageBuffer.toString('base64')}`;
          const messages = [
            { role: 'system', content: prepared.systemInstruction },
            {
              role: 'user',
              content: [
                { type: 'text', text: prepared.promptText },
                {
                  type: 'image_url',
                  image_url: { url: base64ImageUrl },
                },
              ],
            },
          ];
          return this.executeChatCompletion(
            messages,
            prepared.requestContextDescription,
            true,
            options?.onFallback,
            'receipt_ocr'
          );
        }
      );
    } catch (visionError: any) {
      if (isAiResponseParseError(visionError)) {
        throw visionError;
      }
      const errorMessage = visionError?.message || String(visionError);
      if (
        errorMessage.toLowerCase().includes('vision') ||
        errorMessage.toLowerCase().includes('image') ||
        errorMessage.toLowerCase().includes('multimodal') ||
        errorMessage.includes('400')
      ) {
        applicationLogger.warn(
          `Active model does not support image OCR: ${errorMessage}. Returning informative message.`
        );
        return {
          action: 'GENERAL_REPLY',
          explanation: `Model '${this.candidateModelList[0]}' yang Anda gunakan saat ini belum mendukung pembacaan gambar / foto struk. Silakan gunakan model multimodal (contoh: openrouter/free di OpenRouter atau aktifkan AI_PROVIDER=gemini).`,
        };
      }
      throw visionError;
    }
  }

  public async processStatementImages(
    imageBuffers: Buffer[],
    mimeType: string,
    optionalCaption: string,
    options?: AiProcessingExecutionOptions
  ): Promise<BankMutationItem[]> {
    if (imageBuffers.length === 0) {
      return [];
    }

    const resolvedMimeType = mimeType || 'image/jpeg';
    const systemInstruction = buildStatementSystemInstruction();
    const seenFingerprints = new Set<string>();
    const allMutations: BankMutationItem[] = [];
    let lastExtractedDate: string | undefined;

    for (let i = 0; i < imageBuffers.length; i++) {
      const promptText = buildStatementPrompt(optionalCaption, i > 0 ? lastExtractedDate : undefined);
      const messages = [
        { role: 'system', content: systemInstruction },
        {
          role: 'user',
          content: [
            { type: 'text', text: promptText },
            {
              type: 'image_url',
              image_url: { url: `data:${resolvedMimeType};base64,${imageBuffers[i].toString('base64')}` },
            },
          ],
        },
      ];

      const result = await this.executeChatCompletion(
        messages,
        `Statement extraction (image ${i + 1}/${imageBuffers.length}, caption: "${optionalCaption}")`,
        true,
        options?.onFallback,
        'statement_ocr',
        options
      );

      const parsed = parseStatementExtractionResponse(
        result.responseText,
        seenFingerprints,
        i > 0 ? lastExtractedDate : undefined
      );
      if (parsed.length > 0) {
        lastExtractedDate = parsed[parsed.length - 1].date;
      }
      for (const mutation of parsed) {
        allMutations.push(
          imageBuffers.length > 1 ? { ...mutation, id: `${mutation.id}_${i}` } : mutation
        );
      }
    }

    return allMutations;
  }

  public async processEmailTransactionMessage(
    gateResult: GateEvaluationResult,
    emailSubject: string,
    emailSender: string,
    emailBodyText: string,
    emailDate: Date,
    availableAccountList: WalletAccountItem[],
    availableCategoryList: WalletCategoryItem[]
  ): Promise<ExtractedEmailTransactionData> {
    return executeEmailTransactionWorkflow(
      {
        gateResult,
        emailSubject,
        emailSender,
        emailBodyText,
        emailDate,
        availableAccountList,
        availableCategoryList,
        categoryContextService: this.categoryContextService,
        providerLabel: this.providerName,
      },
      (prepared) => {
        const messages = [
          { role: 'system', content: prepared.systemInstruction },
          { role: 'user', content: prepared.promptText },
        ];
        return this.executeChatCompletion(
          messages,
          prepared.requestContextDescription,
          true,
          undefined,
          'email_transaction'
        );
      }
    );
  }

  public async generateAccountClarificationQuestion(
    context: AccountClarificationQuestionContext
  ): Promise<{ question: string; tokenUsage?: TokenUsageStatistics }> {
    const { systemInstruction, promptText } = buildAccountClarificationQuestionPrompt(context);
    const messages = [
      { role: 'system', content: systemInstruction },
      { role: 'user', content: promptText },
    ];
    const result = await this.executeChatCompletion(
      messages,
      `Account clarification question for draft #${context.ticketId}`,
      true,
      undefined,
      'clarification_question'
    );

    return parseClarificationQuestionResponse(result.responseText, result.tokenUsage);
  }

  public async interpretAccountClarificationReply(
    userReplyText: string,
    candidates: UnifiedClarificationCandidate[],
    context?: Partial<AccountClarificationQuestionContext>
  ): Promise<AccountClarificationProposal> {
    const { systemInstruction, promptText } = buildAccountClarificationReplyPrompt(
      userReplyText,
      candidates,
      context as any
    );
    const messages = [
      { role: 'system', content: systemInstruction },
      { role: 'user', content: promptText },
    ];
    const result = await this.executeChatCompletion(
      messages,
      `Account clarification interpretation for draft #${context?.ticketId ?? 'unknown'}`,
      true,
      undefined,
      'clarification_reply'
    );

    return parseClarificationProposalResponse(result.responseText, result.tokenUsage);
  }

  public async classifyCategory(
    text: string,
    availableCategoryList: WalletCategoryItem[]
  ): Promise<CategoryClassificationProposal> {
    const { systemInstruction, promptText } = buildCategoryClassificationPrompt(text, availableCategoryList);
    const messages = [
      { role: 'system', content: systemInstruction },
      { role: 'user', content: promptText },
    ];
    const result = await this.executeChatCompletion(
      messages,
      `Category classification for "${text.slice(0, 30)}"`,
      true,
      undefined,
      'category_classify'
    );

    return parseCategoryClassificationResponse(result.responseText, result.tokenUsage);
  }

  public async interpretRecordDateEdit(
    inputHint: string,
    existingDateIso: string,
    referenceDate: Date = new Date(),
    timezone: string = 'Asia/Jakarta'
  ): Promise<DateEditInterpretationProposal | null> {
    const { systemInstruction, promptText } = buildDateEditPrompt(inputHint, existingDateIso, referenceDate, timezone);
    const messages = [
      { role: 'system', content: systemInstruction },
      { role: 'user', content: promptText },
    ];
    const result = await this.executeChatCompletion(
      messages,
      `Date/time edit interpretation for "${inputHint.slice(0, 30)}"`,
      true,
      undefined,
      'date_edit_interpret'
    );

    return parseDateEditResponse(result.responseText, result.tokenUsage);
  }
}
