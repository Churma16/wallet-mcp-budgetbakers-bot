import { describe, it, expect, vi, beforeEach } from 'vitest';
import axios from 'axios';
import {
  OcrFirstAiProvider,
  HttpOcrServiceClient,
  OcrServiceClient,
  createFinancialAiProvider,
} from '../src/brain/providers/index.js';
import { FinancialAiProvider, ExtractedFinancialIntent } from '../src/brain/types.js';
import { loadEnvironmentConfiguration } from '../src/config/environmentConfig.js';

function createMockInnerProvider(): FinancialAiProvider {
  const sampleIntent: ExtractedFinancialIntent = {
    action: 'clarification',
    message: 'mocked',
  };

  return {
    providerName: 'mock-provider',
    getPrimaryModel: vi.fn().mockReturnValue('mock-model'),
    processTextMessage: vi.fn().mockResolvedValue(sampleIntent),
    processImageMessage: vi.fn().mockResolvedValue(sampleIntent),
    processEmailTransactionMessage: vi.fn().mockResolvedValue({ isTransaction: false }),
  };
}

describe('OcrFirstAiProvider (Decorator)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('routes image through OCR and calls innerProvider.processTextMessage on success', async () => {
    const inner = createMockInnerProvider();
    const ocrClient: OcrServiceClient = {
      extractText: vi.fn().mockResolvedValue('INDOMARET\nTOTAL Rp25.000'),
    };
    const decorator = new OcrFirstAiProvider(inner, ocrClient, true);

    await decorator.processImageMessage(
      Buffer.from('fake-img'),
      'image/jpeg',
      'bayar pakai gopay',
      [],
      []
    );

    expect(ocrClient.extractText).toHaveBeenCalledTimes(1);
    expect(inner.processTextMessage).toHaveBeenCalledTimes(1);
    const promptArg = (inner.processTextMessage as any).mock.calls[0][0] as string;
    expect(promptArg).toContain('User caption: bayar pakai gopay');
    expect(promptArg).toContain('INDOMARET\nTOTAL Rp25.000');
    expect(inner.processImageMessage).not.toHaveBeenCalled();
  });

  it('falls back to innerProvider.processImageMessage when OCR fails and fallbackToVision is true', async () => {
    const inner = createMockInnerProvider();
    const ocrClient: OcrServiceClient = {
      extractText: vi.fn().mockRejectedValue(new Error('ECONNREFUSED')),
    };
    const decorator = new OcrFirstAiProvider(inner, ocrClient, true);

    await decorator.processImageMessage(Buffer.from('fake-img'), 'image/jpeg', '', [], []);

    expect(inner.processTextMessage).not.toHaveBeenCalled();
    expect(inner.processImageMessage).toHaveBeenCalledTimes(1);
  });

  it('falls back to Vision when OCR returns empty text and fallbackToVision is true', async () => {
    const inner = createMockInnerProvider();
    const ocrClient: OcrServiceClient = {
      extractText: vi.fn().mockResolvedValue('   '),
    };
    const decorator = new OcrFirstAiProvider(inner, ocrClient, true);

    await decorator.processImageMessage(Buffer.from('fake-img'), 'image/png', '', [], []);

    expect(inner.processTextMessage).not.toHaveBeenCalled();
    expect(inner.processImageMessage).toHaveBeenCalledTimes(1);
  });

  it('throws and skips Vision fallback when fallbackToVision is false', async () => {
    const inner = createMockInnerProvider();
    const ocrClient: OcrServiceClient = {
      extractText: vi.fn().mockResolvedValue(''),
    };
    const decorator = new OcrFirstAiProvider(inner, ocrClient, false);

    await expect(
      decorator.processImageMessage(Buffer.from('fake-img'), 'image/jpeg', '', [], [])
    ).rejects.toThrow(/OCR_FALLBACK_TO_VISION is disabled/);
    expect(inner.processImageMessage).not.toHaveBeenCalled();
  });

  it('delegates processTextMessage and getPrimaryModel directly to innerProvider', async () => {
    const inner = createMockInnerProvider();
    const ocrClient: OcrServiceClient = { extractText: vi.fn() };
    const decorator = new OcrFirstAiProvider(inner, ocrClient, true);

    expect(decorator.getPrimaryModel()).toBe('mock-model');
    await decorator.processTextMessage('kopi 15k', [], []);
    expect(inner.processTextMessage).toHaveBeenCalledWith('kopi 15k', [], [], undefined, undefined);
  });

  it('HttpOcrServiceClient posts multipart form-data to /ocr and trims text', async () => {
    const postSpy = vi.spyOn(axios, 'post').mockResolvedValue({
      data: { text: '  TOTAL 50.000  ' },
    });

    const client = new HttpOcrServiceClient('http://rapidocr:8000/', 5000);
    const text = await client.extractText(Buffer.from('img-bytes'), 'image/png');

    expect(text).toBe('TOTAL 50.000');
    expect(postSpy).toHaveBeenCalledWith(
      'http://rapidocr:8000/ocr',
      expect.any(FormData),
      { timeout: 5000 }
    );
  });

  it('createFinancialAiProvider wraps with OcrFirstAiProvider only when ocrEnabled is true', () => {
    const baseConfig = loadEnvironmentConfiguration();

    const defaultProvider = createFinancialAiProvider({
      ...baseConfig,
      aiProviders: ['gemini'],
      ocrEnabled: false,
    });
    expect(defaultProvider).not.toBeInstanceOf(OcrFirstAiProvider);

    const ocrProvider = createFinancialAiProvider({
      ...baseConfig,
      aiProviders: ['gemini'],
      ocrEnabled: true,
      ocrServiceUrl: 'http://rapidocr:8000',
      ocrTimeoutMilliseconds: 10000,
      ocrFallbackToVision: true,
    });
    expect(ocrProvider).toBeInstanceOf(OcrFirstAiProvider);
  });
});
