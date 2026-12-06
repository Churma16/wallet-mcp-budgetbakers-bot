import { GoogleGenAI } from '@google/genai';
import { WalletAccountItem, WalletCategoryItem } from '../../wallet/index.js';
import { GateEvaluationResult } from '../../email/index.js';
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
import { CategoryContextService } from '../category/categoryContext.js';
import {
  SystemInstructionCache,
  executeTextWorkflow,
  executeReceiptWorkflow,
  executeEmailTransactionWorkflow,
} from './providerWorkflow.js';
import {
  buildAccountClarificationQuestionPrompt,
  buildAccountClarificationReplyPrompt,
  buildCategoryClassificationPrompt,
  buildDateEditPrompt,
  parseDateEditResponse,
} from '../prompts/prompts.js';
import {
  parseClarificationQuestionResponse,
  parseClarificationProposalResponse,
  parseCategoryClassificationResponse,
} from './jsonExtraction.js';
import { executeGeminiGenerationWithFallback } from './geminiClient.js';
import {
  AiModelRoutingStrategy,
  ModelRoutingStrategy,
  createModelRoutingStrategy,
} from './routingStrategy.js';
import { RuntimeSettingsManager } from '../../config/index.js';
import {
  buildStatementSystemInstruction,
  buildStatementPrompt,
} from '../prompts/promptStatementTemplate.js';
import { parseStatementExtractionResponse } from '../parsers/statementParser.js';
import type { BankMutationItem } from '../../core/reconciliation/types.js';

/**
 * AI Provider implementation for Google Gemini SDK.
 *
 * Core Purpose & Responsibility:
 * Handles multimodal financial intent parsing, receipt image OCR extraction,
 * transactional email evaluation, and interactive clarification workflows using Google Gemini models.
 *
 * Architectural Role:
 * Implements the FinancialAiProvider interface for the Gemini platform, integrating with
 * Google GenAI client, system instruction cache, and candidate model fallback mechanisms.
 */
export class GeminiAiProvider implements FinancialAiProvider {
  public readonly providerName: string = 'gemini';

  private readonly googleGenAiClient: GoogleGenAI;
  private readonly candidateModelList: string[];
  private readonly systemInstructionCache: SystemInstructionCache;
  private readonly routingStrategy: ModelRoutingStrategy;

  constructor(
    apiKey: string,
    primaryModelName: string = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite',
    fallbackModelList: string[] = ['gemini-3.6-flash', 'gemini-3.8-flash'],
    private readonly requestTimeoutMilliseconds: number = 20000,
    private readonly categoryContextService?: CategoryContextService,
    routingStrategy: AiModelRoutingStrategy | ModelRoutingStrategy = AiModelRoutingStrategy.FALLBACK
  ) {
    this.googleGenAiClient = new GoogleGenAI({ apiKey });
    this.candidateModelList = Array.from(new Set([primaryModelName, ...fallbackModelList]));
    this.systemInstructionCache = new SystemInstructionCache(categoryContextService);
    this.routingStrategy = createModelRoutingStrategy(routingStrategy);
  }

  public getSystemInstruction(
    availableAccountList: WalletAccountItem[],
    availableCategoryList: WalletCategoryItem[],
    referenceDate: Date = new Date()
  ): string {
    return this.systemInstructionCache.getSystemInstruction(
      availableAccountList,
      availableCategoryList,
      referenceDate
    );
  }

  public getSystemInstructionCacheKey(): string {
    return this.systemInstructionCache.getCacheKey();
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
    return this.getEffectiveCandidateModels()[0] || 'gemini';
  }

  private getEffectiveTimeoutMs(): number {
    const runtimeManager = RuntimeSettingsManager.getInstance();
    const storedOverrides = runtimeManager.getStoredOverrides();
    if (storedOverrides.aiRequestTimeoutSeconds && storedOverrides.aiRequestTimeoutSeconds > 0) {
      return storedOverrides.aiRequestTimeoutSeconds * 1000;
    }
    return this.requestTimeoutMilliseconds;
  }

  private executeGeneration(options: {
    contents: any;
    systemInstruction: string;
    requestContextDescription?: string;
    onFallbackAttempt?: ModelFallbackProgressCallback;
    onModelAttempt?: (modelName: string) => void;
    onModelResolved?: (modelName: string) => void;
    modality?: 'text' | 'receipt';
    operation?: string;
  }) {
    return executeGeminiGenerationWithFallback({
      googleGenAiClient: this.googleGenAiClient,
      candidateModelList: this.routingStrategy.orderCandidates(this.getEffectiveCandidateModels()),
      requestTimeoutMilliseconds: this.getEffectiveTimeoutMs(),
      contents: options.contents,
      systemInstruction: options.systemInstruction,
      requestContextDescription: options.requestContextDescription || 'Gemini financial processing',
      onFallbackAttempt: options.onFallbackAttempt,
      onModelAttempt: options.onModelAttempt,
      onModelResolved: options.onModelResolved,
      modality: options.modality,
      operation: options.operation,
    });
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
        providerLabel: 'Gemini',
      },
      (prepared) =>
        this.executeGeneration({
          contents: [
            {
              role: 'user',
              parts: [{ text: prepared.promptText }],
            },
          ],
          systemInstruction: prepared.systemInstruction,
          requestContextDescription: prepared.requestContextDescription,
          onFallbackAttempt: options?.onFallback,
          modality: 'text',
          operation: 'intent_text',
        })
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
    return executeReceiptWorkflow(
      {
        imageBuffer,
        mimeType,
        optionalCaption,
        availableAccountList,
        availableCategoryList,
        referenceInstant,
        categoryContextService: this.categoryContextService,
        providerLabel: 'Gemini',
      },
      (prepared) =>
        this.executeGeneration({
          contents: [
            {
              role: 'user',
              parts: [
                { text: prepared.promptText },
                {
                  inlineData: {
                    data: imageBuffer.toString('base64'),
                    mimeType,
                  },
                },
              ],
            },
          ],
          systemInstruction: prepared.systemInstruction,
          requestContextDescription: prepared.requestContextDescription,
          onFallbackAttempt: options?.onFallback,
          modality: 'receipt',
          operation: 'receipt_ocr',
        })
    );
  }

  public async processStatementImages(
    imageBuffers: Buffer[],
    mimeType: string,
    optionalCaption: string,
    options?: AiProcessingExecutionOptions
  ): Promise<BankMutationItem[]> {
    const systemInstruction = buildStatementSystemInstruction();
    const promptText = buildStatementPrompt(optionalCaption);

    const parts: Array<{ text: string } | { inlineData: { data: string; mimeType: string } }> = [
      { text: promptText },
    ];

    for (const buffer of imageBuffers) {
      parts.push({
        inlineData: {
          data: buffer.toString('base64'),
          mimeType: mimeType || 'image/jpeg',
        },
      });
    }

    const result = await this.executeGeneration({
      contents: [
        {
          role: 'user',
          parts,
        },
      ],
      systemInstruction,
      requestContextDescription: `Statement extraction (${imageBuffers.length} images, caption: "${optionalCaption}")`,
      onFallbackAttempt: options?.onFallback,
      onModelAttempt: options?.onModelAttempt,
      onModelResolved: options?.onModelResolved,
      modality: 'receipt',
      operation: 'statement_ocr',
    });

    return parseStatementExtractionResponse(result.responseText);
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
        providerLabel: 'Gemini',
      },
      (prepared) =>
        this.executeGeneration({
          contents: [{ role: 'user', parts: [{ text: prepared.promptText }] }],
          systemInstruction: prepared.systemInstruction,
          requestContextDescription: prepared.requestContextDescription,
          modality: 'text',
          operation: 'email_transaction',
        })
    );
  }

  public async generateAccountClarificationQuestion(
    context: AccountClarificationQuestionContext
  ): Promise<{ question: string; tokenUsage?: TokenUsageStatistics }> {
    const { systemInstruction, promptText } = buildAccountClarificationQuestionPrompt(context);
    const result = await this.executeGeneration({
      contents: [{ role: 'user', parts: [{ text: promptText }] }],
      systemInstruction,
      requestContextDescription: `Account clarification question for draft #${context.ticketId}`,
      modality: 'text',
      operation: 'clarification_question',
    });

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
      context
    );
    const result = await this.executeGeneration({
      contents: [{ role: 'user', parts: [{ text: promptText }] }],
      systemInstruction,
      requestContextDescription: `Account clarification interpretation for draft #${context?.ticketId ?? 'unknown'}`,
      modality: 'text',
      operation: 'clarification_reply',
    });

    return parseClarificationProposalResponse(result.responseText, result.tokenUsage);
  }

  public async classifyCategory(
    text: string,
    availableCategoryList: WalletCategoryItem[]
  ): Promise<CategoryClassificationProposal> {
    const { systemInstruction, promptText } = buildCategoryClassificationPrompt(text, availableCategoryList);
    const result = await this.executeGeneration({
      contents: [{ role: 'user', parts: [{ text: promptText }] }],
      systemInstruction,
      requestContextDescription: `Category classification for "${text.slice(0, 30)}"`,
      modality: 'text',
      operation: 'category_classify',
    });

    return parseCategoryClassificationResponse(result.responseText, result.tokenUsage);
  }

  public async interpretRecordDateEdit(
    inputHint: string,
    existingDateIso: string,
    referenceDate: Date = new Date(),
    timezone: string = 'Asia/Jakarta'
  ): Promise<DateEditInterpretationProposal | null> {
    const { systemInstruction, promptText } = buildDateEditPrompt(inputHint, existingDateIso, referenceDate, timezone);
    const result = await this.executeGeneration({
      contents: [{ role: 'user', parts: [{ text: promptText }] }],
      systemInstruction,
      requestContextDescription: `Date/time edit interpretation for "${inputHint.slice(0, 30)}"`,
      modality: 'text',
      operation: 'date_edit_interpret',
    });

    return parseDateEditResponse(result.responseText, result.tokenUsage);
  }
}
