import axios, { AxiosInstance } from 'axios';
import { CategoryContextService } from '../category/categoryContext.js';
import { AiProcessingExecutionOptions, ModelFallbackProgressCallback, TokenUsageStatistics } from '../types.js';
import { applicationLogger, formatConciseErrorMessage } from '../../lib/logger.js';
import { isRecoverableModelExecutionError } from './providerWorkflow.js';
import { PrometheusMetricsRegistry, AiTraceBuffer, extractDecisionSummary } from '../../observability/index.js';
import type { AiModelRoutingStrategy, ModelRoutingStrategy } from './routingStrategy.js';

export interface OpenAiCompatibleProviderConfiguration {
  providerName?: string;
  baseUrl: string;
  apiKey: string;
  primaryModelName: string;
  fallbackModelList?: string[];
  requestTimeoutMilliseconds?: number;
  categoryContextService?: CategoryContextService;
  routingStrategy?: AiModelRoutingStrategy | ModelRoutingStrategy;
}

export interface ChatCompletionResponsePayload {
  choices?: Array<{
    message?: {
      content?: string;
      reasoning?: string;
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
}

export interface GenerationExecutionResult {
  responseText: string;
  tokenUsage?: TokenUsageStatistics;
}

export function extractInputSampleFromMessages(messages: Array<Record<string, unknown>>): string | undefined {
  if (!Array.isArray(messages)) return undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg && msg.role === 'user') {
      if (typeof msg.content === 'string') {
        return msg.content;
      }
      if (Array.isArray(msg.content)) {
        for (const part of msg.content) {
          if (part && typeof part === 'object' && typeof (part as any).text === 'string' && (part as any).text.trim().length > 0) {
            return (part as any).text;
          }
        }
      }
    }
  }
  return undefined;
}

export function trimTrailingSlashes(inputUrl: string): string {
  let endIndex = inputUrl.length;
  while (endIndex > 0 && inputUrl[endIndex - 1] === '/') {
    endIndex--;
  }
  return inputUrl.slice(0, endIndex);
}

export function createOpenAiHttpClient(
  baseUrl: string,
  apiKey: string,
  requestTimeoutMilliseconds: number
): AxiosInstance {
  const authorizationHeaders: Record<string, string> = {
    'Content-Type': 'application/json',
    'HTTP-Referer': 'https://github.com/wallet_mcp',
    'X-Title': 'Wallet MCP Bookkeeper',
  };

  if (apiKey && apiKey.trim().length > 0) {
    authorizationHeaders.Authorization = `Bearer ${apiKey.trim()}`;
  }

  return axios.create({
    baseURL: trimTrailingSlashes(baseUrl),
    headers: authorizationHeaders,
    timeout: requestTimeoutMilliseconds,
  });
}

export async function executeChatCompletionWithFallback(
  httpClient: AxiosInstance,
  candidateModelList: string[],
  providerName: string,
  requestTimeoutMilliseconds: number,
  messages: Array<Record<string, unknown>>,
  requestContextDescription?: string,
  enforceJsonResponseFormat: boolean = true,
  onFallbackAttempt?: ModelFallbackProgressCallback,
  operation: string = 'unknown',
  executionOptions?: Pick<AiProcessingExecutionOptions, 'onModelAttempt' | 'onModelResolved'>
): Promise<GenerationExecutionResult> {
  let lastEncounteredError: unknown = null;

  for (let modelIndex = 0; modelIndex < candidateModelList.length; modelIndex++) {
    const currentCandidateModel = candidateModelList[modelIndex];
    if (modelIndex === 0) {
      executionOptions?.onModelAttempt?.(currentCandidateModel);
    }
    const startExecutionTimestamp = Date.now();

    applicationLogger.fileDetail('ai', `Dispatched ${providerName} Request [${currentCandidateModel}]`, {
      provider: providerName,
      model: currentCandidateModel,
      context: requestContextDescription || 'General message processing',
      messagesSummary: `Total messages: ${messages.length}`,
    });

    const heartbeatTimer = setInterval(() => {
      const elapsedExecutionSeconds = Math.round((Date.now() - startExecutionTimestamp) / 1000);
      applicationLogger.info(
        `Waiting for ${providerName} [${currentCandidateModel}] response... (${elapsedExecutionSeconds}s elapsed)`,
        { scope: 'ai' }
      );
    }, 5000);

    const abortController = new AbortController();
    let didClientTimeout = false;
    const timeoutTimer = setTimeout(() => {
      didClientTimeout = true;
      abortController.abort();
    }, requestTimeoutMilliseconds);

    try {
      const requestPayload: Record<string, unknown> = {
        model: currentCandidateModel,
        messages,
        temperature: 0.1,
        max_tokens: 8192,
      };

      if (enforceJsonResponseFormat) {
        requestPayload.response_format = { type: 'json_object' };
      }

      let response;
      try {
        response = await httpClient.post<ChatCompletionResponsePayload>(
          '/chat/completions',
          requestPayload,
          { signal: abortController.signal }
        );
      } catch (postError: any) {
        const status = postError?.response?.status;
        const rawErrorMessage = postError?.response?.data?.error?.message || postError?.message || '';
        if (
          status === 400 &&
          enforceJsonResponseFormat &&
          (rawErrorMessage.includes('response_format') || rawErrorMessage.includes('json_object'))
        ) {
          applicationLogger.warn(
            `Model '${currentCandidateModel}' does not support response_format: json_object. Retrying without parameter...`
          );
          return await executeChatCompletionWithFallback(
            httpClient,
            candidateModelList,
            providerName,
            requestTimeoutMilliseconds,
            messages,
            requestContextDescription,
            false,
            onFallbackAttempt,
            operation,
            executionOptions
          );
        }
        throw postError;
      }

      const executionDurationMilliseconds = Date.now() - startExecutionTimestamp;
      const responseData = response.data;
      const rawContent = responseData.choices?.[0]?.message?.content || '';

      const usageData = responseData.usage;
      const promptTokens = usageData?.prompt_tokens ?? 0;
      const candidatesTokens = usageData?.completion_tokens ?? 0;
      const totalTokens = usageData?.total_tokens ?? (promptTokens + candidatesTokens);

      applicationLogger.info(
        `${providerName} [${currentCandidateModel}] responded in ${executionDurationMilliseconds}ms | Tokens: ${totalTokens} (Prompt: ${promptTokens}, Output: ${candidatesTokens})`,
        {
          scope: 'ai',
          durationMs: executionDurationMilliseconds,
          tokens: { input: promptTokens, output: candidatesTokens, total: totalTokens },
        }
      );

      const tokenUsage: TokenUsageStatistics = { promptTokens, candidatesTokens, totalTokens };

      const metrics = PrometheusMetricsRegistry.getInstance();
      const normalizedProvider = (providerName || 'openai').toLowerCase();
      const durationSeconds = executionDurationMilliseconds / 1000;
      const role: 'primary' | 'fallback' = modelIndex === 0 ? 'primary' : 'fallback';
      metrics.recordRequest(normalizedProvider, 'success');
      metrics.recordModelAttempt(currentCandidateModel, role, 'success');
      metrics.recordResolution(currentCandidateModel, modelIndex);
      metrics.recordDuration(normalizedProvider, durationSeconds, operation);
      metrics.recordModelDuration(currentCandidateModel, durationSeconds);
      if (promptTokens > 0) metrics.recordTokens(normalizedProvider, 'input', promptTokens, 'text', operation);
      if (candidatesTokens > 0) metrics.recordTokens(normalizedProvider, 'output', candidatesTokens, 'text', operation);

      AiTraceBuffer.getInstance().record({
        operation,
        provider: normalizedProvider,
        model: currentCandidateModel,
        role: modelIndex === 0 ? 'primary' : 'fallback',
        durationMs: executionDurationMilliseconds,
        inputTokens: promptTokens,
        outputTokens: candidatesTokens,
        thinkingTokens: 0,
        cachedTokens: 0,
        totalTokens,
        status: 'success',
        inputSample: extractInputSampleFromMessages(messages),
        decision: extractDecisionSummary(rawContent),
      });

      applicationLogger.fileDetail('ai', `Received ${providerName} Response [${currentCandidateModel}] (${executionDurationMilliseconds}ms)`, {
        model: currentCandidateModel,
        latencyMilliseconds: executionDurationMilliseconds,
        tokenUsage,
        rawResponse: rawContent,
      });

      executionOptions?.onModelResolved?.(currentCandidateModel);
      return { responseText: rawContent, tokenUsage };
    } catch (error: any) {
      lastEncounteredError = error;
      const executionDurationMilliseconds = Date.now() - startExecutionTimestamp;
      const rawErrorMessage = error?.response?.data?.error?.message || error?.message || String(error);
      const errorMessage = didClientTimeout
        ? `Request timed out after ${requestTimeoutMilliseconds}ms (client timeout, upstream may still be processing)`
        : rawErrorMessage;
      const didAxiosTimeout = error?.code === 'ECONNABORTED' || error?.code === 'ETIMEDOUT';
      const isRecoverableModelError =
        didClientTimeout || didAxiosTimeout || isRecoverableModelExecutionError(error);
      const hasNextFallbackModel = modelIndex + 1 < candidateModelList.length;

      AiTraceBuffer.getInstance().record({
        operation,
        provider: (providerName || 'openai').toLowerCase(),
        model: currentCandidateModel,
        role: modelIndex === 0 ? 'primary' : 'fallback',
        durationMs: executionDurationMilliseconds,
        inputTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        cachedTokens: 0,
        totalTokens: 0,
        status: 'error',
        errorMessage,
        inputSample: extractInputSampleFromMessages(messages),
      });

      applicationLogger.fileDetail('error', `${providerName} Model Execution Failed [${currentCandidateModel}] (${executionDurationMilliseconds}ms)`, {
        model: currentCandidateModel,
        duration: `${executionDurationMilliseconds}ms`,
        errorMessage,
        isRecoverable: isRecoverableModelError,
        hasNextFallback: hasNextFallbackModel,
      });

      if (isRecoverableModelError && hasNextFallbackModel) {
        const nextCandidateModel = candidateModelList[modelIndex + 1];
        const conciseErrorSummary = formatConciseErrorMessage(errorMessage);
        const metrics = PrometheusMetricsRegistry.getInstance();
        const normalizedProvider = (providerName || 'openai').toLowerCase();
        const role: 'primary' | 'fallback' = modelIndex === 0 ? 'primary' : 'fallback';
        metrics.recordRequest(normalizedProvider, 'fallback');
        metrics.recordFallback(currentCandidateModel, nextCandidateModel);
        metrics.recordModelAttempt(currentCandidateModel, role, 'error');
        metrics.recordModelDuration(currentCandidateModel, executionDurationMilliseconds / 1000);
        metrics.recordFallbackTransition(currentCandidateModel, nextCandidateModel, conciseErrorSummary);
        applicationLogger.warn(
          `Model '${currentCandidateModel}' failed (${conciseErrorSummary}). Retrying with fallback model '${nextCandidateModel}'...`
        );

        if (onFallbackAttempt) {
          try {
            await onFallbackAttempt({
              currentModel: currentCandidateModel,
              nextModel: nextCandidateModel,
              attemptIndex: modelIndex + 1,
              totalCandidates: candidateModelList.length,
              reason: conciseErrorSummary,
            });
          } catch (callbackError: unknown) {
            applicationLogger.warn(
              `[OpenAI Fallback] onFallbackAttempt callback failed: ${callbackError}`
            );
          }
        }
        continue;
      }

      const metrics = PrometheusMetricsRegistry.getInstance();
      const normalizedProvider = (providerName || 'openai').toLowerCase();
      const role: 'primary' | 'fallback' = modelIndex === 0 ? 'primary' : 'fallback';
      metrics.recordRequest(normalizedProvider, 'error');
      metrics.recordModelAttempt(currentCandidateModel, role, 'error');
      metrics.recordModelDuration(currentCandidateModel, executionDurationMilliseconds / 1000);
      metrics.recordResolution('none', 'exhausted');
      throw new Error(`${providerName} error (${currentCandidateModel}): ${errorMessage}`);
    } finally {
      clearInterval(heartbeatTimer);
      clearTimeout(timeoutTimer);
    }
  }

  throw lastEncounteredError || new Error(`All candidate models failed for provider ${providerName}`);
}
