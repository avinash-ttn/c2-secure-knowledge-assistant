import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { config } from '../config.js';

/**
 * The chat model is chosen with LLM_PROVIDER. With `none`, the agent still works
 * end to end in an extractive mode (no generation), which is handy before a key
 * is available. Switching provider needs no code change.
 */
let cached: BaseChatModel | null | undefined;

export async function getChatModel(): Promise<BaseChatModel | null> {
  if (cached !== undefined) return cached;
  switch (config.LLM_PROVIDER) {
    case 'anthropic': {
      if (!config.ANTHROPIC_API_KEY) throw new Error('LLM_PROVIDER=anthropic needs ANTHROPIC_API_KEY');
      const { ChatAnthropic } = await import('@langchain/anthropic');
      // Current Claude models (e.g. claude-haiku-5-5) use adaptive thinking: temperature/top_p/top_k
      // must not be sent, and thinking tokens count toward maxTokens, so leave generous room.
      cached = new ChatAnthropic({ apiKey: config.ANTHROPIC_API_KEY, model: config.ANTHROPIC_MODEL, maxTokens: 4000 });
      break;
    }
    case 'openai': {
      if (!config.OPENAI_API_KEY) throw new Error('LLM_PROVIDER=openai needs OPENAI_API_KEY');
      const { ChatOpenAI } = await import('@langchain/openai');
      cached = new ChatOpenAI({ apiKey: config.OPENAI_API_KEY, model: config.OPENAI_MODEL });
      break;
    }
    case 'ollama': {
      const { ChatOllama } = await import('@langchain/ollama');
      cached = new ChatOllama({ baseUrl: config.OLLAMA_BASE_URL, model: config.OLLAMA_MODEL, temperature: 0 });
      break;
    }
    default:
      cached = null;
  }
  return cached;
}

export function llmLabel(): string {
  switch (config.LLM_PROVIDER) {
    case 'anthropic': return `anthropic:${config.ANTHROPIC_MODEL}`;
    case 'openai': return `openai:${config.OPENAI_MODEL}`;
    case 'ollama': return `ollama:${config.OLLAMA_MODEL}`;
    default: return 'none (extractive mode)';
  }
}
