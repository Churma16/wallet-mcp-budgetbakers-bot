import { describe, expect, it, vi } from 'vitest';
import { executeChatCompletionWithFallback } from '../src/brain/providers/openAiClient.js';
import { ModelFallbackEvent } from '../src/brain/types.js';

describe('executeChatCompletionWithFallback hook behavior', () => {
  it('does not invoke onFallbackAttempt when the primary model succeeds immediately', async () => {
    const mockPost = vi.fn().mockResolvedValue({
      data: {
        choices: [{ message: { content: JSON.stringify({ action: 'CREATE_RECORD' }) } }],
        usage: { prompt_tokens: 15, completion_tokens: 25, total_tokens: 40 },
      },
    });

    const mockHttpClient: any = { post: mockPost };
    const fallbackEvents: ModelFallbackEvent[] = [];

    const result = await executeChatCompletionWithFallback(
      mockHttpClient,
      ['meta-llama/llama-3.3-70b-instruct', 'qwen/qwen-2.5-72b-instruct'],
      'openrouter',
      5000,
      [{ role: 'user', content: 'beli kopi 25rb' }],
      'Test Context',
      true,
      async (event) => {
        fallbackEvents.push(event);
      }
    );

    expect(result.responseText).toContain('CREATE_RECORD');
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(fallbackEvents).toHaveLength(0);
  });

  it('invokes onFallbackAttempt with model names when primary candidate fails with 429', async () => {
    const rateLimitError: any = new Error('Rate limit exceeded (429)');
    rateLimitError.response = { status: 429, data: { error: { message: 'Too many requests' } } };

    const mockPost = vi
      .fn()
      .mockRejectedValueOnce(rateLimitError)
      .mockResolvedValueOnce({
        data: {
          choices: [{ message: { content: JSON.stringify({ action: 'CREATE_RECORD' }) } }],
        },
      });

    const mockHttpClient: any = { post: mockPost };
    const fallbackEvents: ModelFallbackEvent[] = [];

    const result = await executeChatCompletionWithFallback(
      mockHttpClient,
      ['meta-llama/llama-3.3-70b-instruct', 'qwen/qwen-2.5-72b-instruct', 'anthropic/claude-3.5-haiku'],
      'openrouter',
      5000,
      [{ role: 'user', content: 'makan 50k' }],
      'OpenRouter Fallback Test',
      true,
      async (event) => {
        fallbackEvents.push(event);
      }
    );

    expect(result.responseText).toContain('CREATE_RECORD');
    expect(mockPost).toHaveBeenCalledTimes(2);
    expect(fallbackEvents).toHaveLength(1);
    expect(fallbackEvents[0]).toEqual({
      currentModel: 'meta-llama/llama-3.3-70b-instruct',
      nextModel: 'qwen/qwen-2.5-72b-instruct',
      attemptIndex: 1,
      totalCandidates: 3,
      reason: expect.any(String),
    });
  });

  it('continues fallback execution even if onFallbackAttempt callback throws', async () => {
    const mockPost = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('503 Service Unavailable'), { response: { status: 503 } }))
      .mockResolvedValueOnce({
        data: {
          choices: [{ message: { content: JSON.stringify({ action: 'GENERAL_REPLY' }) } }],
        },
      });

    const mockHttpClient: any = { post: mockPost };

    const result = await executeChatCompletionWithFallback(
      mockHttpClient,
      ['model-primary', 'model-fallback'],
      'openai-compatible',
      5000,
      [{ role: 'user', content: 'halo' }],
      'Error Handling Test',
      true,
      () => {
        throw new Error('Callback failed');
      }
    );

    expect(result.responseText).toContain('GENERAL_REPLY');
    expect(mockPost).toHaveBeenCalledTimes(2);
  });

  it('falls back to the next candidate model when the client aborts with CanceledError', async () => {
    const canceledError: any = new Error('canceled');
    canceledError.name = 'CanceledError';
    canceledError.code = 'ERR_CANCELED';

    const mockPost = vi
      .fn()
      .mockRejectedValueOnce(canceledError)
      .mockResolvedValueOnce({
        data: {
          choices: [{ message: { content: JSON.stringify({ action: 'CREATE_RECORD' }) } }],
        },
      });

    const fallbackEvents: ModelFallbackEvent[] = [];

    const result = await executeChatCompletionWithFallback(
      { post: mockPost } as any,
      ['gemini-only', 'gemini-3-flash-preview'],
      'custom',
      5000,
      [{ role: 'user', content: 'bayar listrik 200rb' }],
      'Client Abort Fallback Test',
      true,
      async event => {
        fallbackEvents.push(event);
      }
    );

    expect(result.responseText).toContain('CREATE_RECORD');
    expect(mockPost).toHaveBeenCalledTimes(2);
    expect(fallbackEvents).toHaveLength(1);
    expect(fallbackEvents[0].nextModel).toBe('gemini-3-flash-preview');
  });

  it('reports a descriptive client timeout message and tries the fallback model', async () => {
    const abortError: any = new Error('canceled');
    abortError.name = 'CanceledError';
    abortError.code = 'ERR_CANCELED';

    const mockPost = vi.fn().mockImplementationOnce((_url: string, _payload: unknown, config: any) => {
      return new Promise((_resolve, reject) => {
        config.signal.addEventListener('abort', () => reject(abortError));
      });
    }).mockResolvedValueOnce({
      data: {
        choices: [{ message: { content: JSON.stringify({ action: 'GENERAL_REPLY' }) } }],
      },
    });

    const fallbackEvents: ModelFallbackEvent[] = [];

    const result = await executeChatCompletionWithFallback(
      { post: mockPost } as any,
      ['gemini-only', 'gemini-3-flash-preview'],
      'custom',
      20,
      [{ role: 'user', content: 'halo' }],
      'Client Timeout Fallback Test',
      true,
      async event => {
        fallbackEvents.push(event);
      }
    );

    expect(result.responseText).toContain('GENERAL_REPLY');
    expect(fallbackEvents).toHaveLength(1);
    expect(fallbackEvents[0].reason.toLowerCase()).toContain('timed out');
  });
});
