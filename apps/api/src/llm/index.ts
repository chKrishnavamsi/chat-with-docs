// The model provider the settings choose.
import type { Config } from '../config.js';
import { anthropicLlm } from './anthropic.js';
import { geminiLlm } from './gemini.js';
import { LlmError, type Llm } from './types.js';

export function createLlm(config: Config): Llm {
  if (config.llmProvider === 'anthropic') return anthropicLlm(config);
  if (config.llmProvider === 'gemini') return geminiLlm(config);
  const missing = async (): Promise<never> => {
    throw new LlmError(
      'missing_key',
      'No API key is set, so questions cannot be answered. Set ANTHROPIC_API_KEY or GEMINI_API_KEY and restart the server.',
    );
  };
  return { rewrite: missing, draft: missing, approve: missing };
}
