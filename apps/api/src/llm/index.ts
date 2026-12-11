// The model provider the settings choose.
import type { Config } from '../config.js';
import { anthropicLlm } from './anthropic.js';
import { geminiLlm } from './gemini.js';
import { groqLlm } from './groq.js';
import { LlmError, type Llm } from './types.js';

/** The setting that holds the chosen provider's key, and its value. */
export function providerKey(config: Config): { name: string; value: string | undefined } {
  if (config.llmProvider === 'anthropic') return { name: 'ANTHROPIC_API_KEY', value: config.anthropicApiKey };
  if (config.llmProvider === 'gemini') return { name: 'GEMINI_API_KEY', value: config.geminiApiKey };
  if (config.llmProvider === 'groq') return { name: 'GROQ_API_KEY', value: config.groqApiKey };
  return { name: 'ANTHROPIC_API_KEY, GROQ_API_KEY or GEMINI_API_KEY', value: undefined };
}

export function createLlm(config: Config): Llm {
  if (config.llmProvider === 'anthropic') return anthropicLlm(config);
  if (config.llmProvider === 'gemini') return geminiLlm(config);
  if (config.llmProvider === 'groq') return groqLlm(config);
  const missing = async (): Promise<never> => {
    throw new LlmError(
      'missing_key',
      `No API key is set, so questions cannot be answered. Set ${providerKey(config).name} and restart the server.`,
    );
  };
  return { rewrite: missing, draft: missing, approve: missing };
}
