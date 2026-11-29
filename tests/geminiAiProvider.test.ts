import { loadEnvironmentConfiguration } from '../src/config/environmentConfig.js';
import { WalletMcpClientService } from '../src/wallet/index.js';
import { GeminiAiProvider } from '../src/brain/index.js';
import { applicationLogger } from '../src/lib/logger.js';

async function runGeminiAiVerification(): Promise<void> {
  applicationLogger.info('Testing Gemini AI Provider & Transaction Parsing...');

  const environmentConfig = loadEnvironmentConfiguration();
  const walletMcpClient = new WalletMcpClientService(
    environmentConfig.walletMcpBaseUrl,
    environmentConfig.walletMcpAccessToken
  );

  const accountList = await walletMcpClient.fetchAccounts();
  const categoryList = await walletMcpClient.fetchCategories();

  const geminiAiProvider = new GeminiAiProvider(
    environmentConfig.geminiApiKey,
    environmentConfig.geminiModel,
    environmentConfig.geminiFallbackModels
  );

  const testUserMessage = 'Makan siang di bakso solo 35rb bayar pakai Gopay';
  console.log('');
  applicationLogger.info(`Simulated User Message: "${testUserMessage}"`, { scope: 'telegram' });

  const extractionResult = await geminiAiProvider.processTextMessage(
    testUserMessage,
    accountList,
    categoryList
  );

  console.log('');
  applicationLogger.success('Gemini Extraction Output:');
  console.log(JSON.stringify(extractionResult, null, 2));

  if (extractionResult.records && extractionResult.records.length > 0) {
    const matchedAccount = accountList.find(acc => acc.id === extractionResult.records![0].accountId);
    console.log('');
    applicationLogger.info(`Matched Account: ${matchedAccount?.name} (${matchedAccount?.id})`);
    applicationLogger.info(`Extracted Amount: ${extractionResult.records[0].amount} (Negative for expense: ${extractionResult.records[0].amount < 0})`);
  }
}

runGeminiAiVerification().catch(err => applicationLogger.error(String(err)));
