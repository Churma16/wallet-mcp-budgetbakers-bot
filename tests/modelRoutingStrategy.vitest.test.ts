import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  AiModelRoutingStrategy,
  PriorityFallbackRoutingStrategy,
  RoundRobinRoutingStrategy,
  parseAiModelRoutingStrategy,
  createModelRoutingStrategy,
  GeminiAiProvider,
  OpenAiCompatibleAiProvider,
  FallbackAiProvider,
} from '../src/brain/providers/index.js';
import * as geminiClient from '../src/brain/providers/geminiClient.js';
import * as openAiClient from '../src/brain/providers/openAiClient.js';
import { RuntimeSettingsManager } from '../src/config/index.js';
import { loadEnvironmentConfiguration } from '../src/config/environmentConfig.js';

describe('AI Model Routing Strategy', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(RuntimeSettingsManager, 'getInstance').mockReturnValue({
      getStoredOverrides: () => ({}),
    } as any);
  });

  it('PriorityFallbackRoutingStrategy always preserves candidate order', () => {
    const strategy = new PriorityFallbackRoutingStrategy();
    const models = ['model-a', 'model-b', 'model-c'];

    expect(strategy.strategy).toBe(AiModelRoutingStrategy.FALLBACK);
    expect(strategy.orderCandidates(models)).toEqual(['model-a', 'model-b', 'model-c']);
    expect(strategy.orderCandidates(models)).toEqual(['model-a', 'model-b', 'model-c']);
  });

  it('RoundRobinRoutingStrategy rotates starting model and wraps circularly', () => {
    const strategy = new RoundRobinRoutingStrategy();
    const models = ['model-a', 'model-b', 'model-c'];

    expect(strategy.strategy).toBe(AiModelRoutingStrategy.ROUND_ROBIN);
    expect(strategy.orderCandidates(models)).toEqual(['model-a', 'model-b', 'model-c']);
    expect(strategy.orderCandidates(models)).toEqual(['model-b', 'model-c', 'model-a']);
    expect(strategy.orderCandidates(models)).toEqual(['model-c', 'model-a', 'model-b']);
    expect(strategy.orderCandidates(models)).toEqual(['model-a', 'model-b', 'model-c']);
  });

  it('RoundRobinRoutingStrategy handles empty and single-element model lists', () => {
    const strategy = new RoundRobinRoutingStrategy();

    expect(strategy.orderCandidates([])).toEqual([]);
    expect(strategy.orderCandidates(['only-model'])).toEqual(['only-model']);
    expect(strategy.orderCandidates(['only-model'])).toEqual(['only-model']);
  });

  it('parseAiModelRoutingStrategy parses valid values and defaults unknown values to fallback', () => {
    expect(parseAiModelRoutingStrategy(undefined)).toBe(AiModelRoutingStrategy.FALLBACK);
    expect(parseAiModelRoutingStrategy('')).toBe(AiModelRoutingStrategy.FALLBACK);
    expect(parseAiModelRoutingStrategy('fallback')).toBe(AiModelRoutingStrategy.FALLBACK);
    expect(parseAiModelRoutingStrategy('round-robin')).toBe(AiModelRoutingStrategy.ROUND_ROBIN);
    expect(parseAiModelRoutingStrategy('  ROUND-ROBIN  ')).toBe(AiModelRoutingStrategy.ROUND_ROBIN);
    expect(parseAiModelRoutingStrategy('random-unknown')).toBe(AiModelRoutingStrategy.FALLBACK);
  });

  it('createModelRoutingStrategy returns matching strategy implementation', () => {
    expect(createModelRoutingStrategy(AiModelRoutingStrategy.FALLBACK)).toBeInstanceOf(
      PriorityFallbackRoutingStrategy
    );
    expect(createModelRoutingStrategy(AiModelRoutingStrategy.ROUND_ROBIN)).toBeInstanceOf(
      RoundRobinRoutingStrategy
    );
  });

  it('GeminiAiProvider rotates candidate models per request in round-robin mode without advancing on getPrimaryModel()', async () => {
    const seenCandidateOrders: string[][] = [];
    vi.spyOn(geminiClient, 'executeGeminiGenerationWithFallback').mockImplementation(async options => {
      seenCandidateOrders.push([...options.candidateModelList]);
      return {
        responseText: JSON.stringify({ action: 'clarification', message: 'ok' }),
      };
    });

    const provider = new GeminiAiProvider(
      'fake-key',
      'gemini-a',
      ['gemini-b', 'gemini-c'],
      10000,
      undefined,
      AiModelRoutingStrategy.ROUND_ROBIN
    );

    // Read-only getter must not advance the round-robin cursor
    expect(provider.getPrimaryModel()).toBe('gemini-a');
    expect(provider.getPrimaryModel()).toBe('gemini-a');

    await provider.processTextMessage('kopi 20k', [], []);
    await provider.processTextMessage('makan 30k', [], []);
    await provider.processTextMessage('parkir 5k', [], []);

    expect(seenCandidateOrders).toEqual([
      ['gemini-a', 'gemini-b', 'gemini-c'],
      ['gemini-b', 'gemini-c', 'gemini-a'],
      ['gemini-c', 'gemini-a', 'gemini-b'],
    ]);
  });

  it('OpenAiCompatibleAiProvider rotates candidate models per request in round-robin mode', async () => {
    const seenCandidateOrders: string[][] = [];
    vi.spyOn(openAiClient, 'executeChatCompletionWithFallback').mockImplementation(
      async (_client, candidateModelList) => {
        seenCandidateOrders.push([...candidateModelList]);
        return {
          responseText: JSON.stringify({ action: 'clarification', message: 'ok' }),
        };
      }
    );

    const provider = new OpenAiCompatibleAiProvider({
      providerName: 'openrouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'fake-key',
      primaryModelName: 'model-1',
      fallbackModelList: ['model-2', 'model-3'],
      routingStrategy: AiModelRoutingStrategy.ROUND_ROBIN,
    });

    expect(provider.getPrimaryModel()).toBe('model-1');

    await provider.processTextMessage('kopi 20k', [], []);
    await provider.processTextMessage('makan 30k', [], []);

    expect(seenCandidateOrders).toEqual([
      ['model-1', 'model-2', 'model-3'],
      ['model-2', 'model-3', 'model-1'],
    ]);
  });

  it('FallbackAiProvider rotates providers across requests in round-robin mode and falls back circularly on error', async () => {
    const callSequence: string[] = [];
    const makeProvider = (name: string, shouldFail = false) => ({
      providerName: name,
      getPrimaryModel: () => `${name}-model`,
      processTextMessage: vi.fn(async () => {
        callSequence.push(name);
        if (shouldFail) {
          throw new Error('429 Too Many Requests');
        }
        return { action: 'clarification', message: `from-${name}` } as any;
      }),
      processImageMessage: vi.fn(),
      processEmailTransactionMessage: vi.fn(),
    });

    const gemini = makeProvider('gemini', false);
    const openrouter = makeProvider('openrouter', true);
    const groq = makeProvider('groq', false);

    const fallbackProvider = new FallbackAiProvider(
      [gemini as any, openrouter as any, groq as any],
      AiModelRoutingStrategy.ROUND_ROBIN
    );

    // Read-only getter must not advance cursor
    expect(fallbackProvider.getPrimaryModel()).toBe('gemini-model');

    // Request 1: starts at gemini -> succeeds
    const r1 = await fallbackProvider.processTextMessage('kopi 15k', [], []);
    expect((r1 as any).message).toBe('from-gemini');

    // Request 2: starts at openrouter -> fails 429 -> circularly falls back to groq
    const r2 = await fallbackProvider.processTextMessage('makan 30k', [], []);
    expect((r2 as any).message).toBe('from-groq');

    // Request 3: starts at groq -> succeeds
    const r3 = await fallbackProvider.processTextMessage('parkir 5k', [], []);
    expect((r3 as any).message).toBe('from-groq');

    expect(callSequence).toEqual(['gemini', 'openrouter', 'groq', 'groq']);
  });

  it('FallbackAiProvider.processStatementImages fails over when round-robin picks a provider without processStatementImages', async () => {
    const openrouterWithoutStatements = {
      providerName: 'openrouter',
      processTextMessage: vi.fn(),
      processImageMessage: vi.fn(),
      processEmailTransactionMessage: vi.fn(),
    };
    const geminiWithStatements = {
      providerName: 'gemini',
      processTextMessage: vi.fn(),
      processImageMessage: vi.fn(),
      processEmailTransactionMessage: vi.fn(),
      processStatementImages: vi.fn(async () => [{ amount: -10000, description: 'QRIS' } as any]),
    };

    const fallbackProvider = new FallbackAiProvider(
      [openrouterWithoutStatements as any, geminiWithStatements as any],
      AiModelRoutingStrategy.ROUND_ROBIN
    );

    const mutations = await fallbackProvider.processStatementImages(
      [Buffer.from('img')],
      'image/jpeg',
      ''
    );

    expect(geminiWithStatements.processStatementImages).toHaveBeenCalledTimes(1);
    expect(mutations).toHaveLength(1);

    // When the statement-capable provider fails with 429, propagate the original 429 error
    // instead of masking it with a capability error from non-statement providers.
    const failingGemini = {
      ...geminiWithStatements,
      processStatementImages: vi.fn(async () => {
        throw new Error('429 Too Many Requests');
      }),
    };
    const failingFallback = new FallbackAiProvider(
      [failingGemini as any, openrouterWithoutStatements as any],
      AiModelRoutingStrategy.ROUND_ROBIN
    );
    await expect(
      failingFallback.processStatementImages([Buffer.from('img')], 'image/jpeg', '')
    ).rejects.toThrow(/429 Too Many Requests/);
  });

  it('loadEnvironmentConfiguration resolves GEMINI_MODELS single-line pool alias into primary + fallback models', () => {
    const prevModels = process.env.GEMINI_MODELS;
    const prevModel = process.env.GEMINI_MODEL;
    const prevFallbacks = process.env.GEMINI_FALLBACK_MODELS;
    try {
      process.env.GEMINI_MODELS =
        'gemini-4-hydrogen, gemini-3.6-flash, gemma-4-26b-a4b-it, gemini-4-hydrogen';
      process.env.GEMINI_MODEL = 'ignored-primary';
      process.env.GEMINI_FALLBACK_MODELS = 'ignored-fallback';

      const cfg = loadEnvironmentConfiguration();
      expect(cfg.geminiModel).toBe('gemini-4-hydrogen');
      expect(cfg.geminiFallbackModels).toEqual(['gemini-3.6-flash', 'gemma-4-26b-a4b-it']);
    } finally {
      if (prevModels === undefined) delete process.env.GEMINI_MODELS;
      else process.env.GEMINI_MODELS = prevModels;
      if (prevModel === undefined) delete process.env.GEMINI_MODEL;
      else process.env.GEMINI_MODEL = prevModel;
      if (prevFallbacks === undefined) delete process.env.GEMINI_FALLBACK_MODELS;
      else process.env.GEMINI_FALLBACK_MODELS = prevFallbacks;
    }
  });
});
