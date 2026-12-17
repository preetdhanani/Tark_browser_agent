import type { JsonObject, JsonValue } from '../../shared/json.ts';
import type { TokenUsage } from './types.ts';

export interface OpenAiUsagePayload {
  usage?: {
    prompt_tokens?: number | null;
    completion_tokens?: number | null;
  } | null;
}

export interface OllamaUsagePayload {
  prompt_eval_count?: number | null;
  eval_count?: number | null;
}

export interface MessageUsageInput {
  promptTokens?: number;
  outputTokens?: number;
  usage?: {
    promptTokens?: number | null;
    outputTokens?: number | null;
    prompt_tokens?: number | null;
    completion_tokens?: number | null;
    input_tokens?: number | null;
    output_tokens?: number | null;
  } | null;
  usage_metadata?: {
    input_tokens?: number | null;
    output_tokens?: number | null;
  } | null;
}

function countOf(value: JsonValue | undefined): number | null {
  const n = Number(value);
  return value !== null && value !== undefined && value !== '' && Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

export function usageOfOpenAI(data: OpenAiUsagePayload | JsonObject | null | undefined): TokenUsage | undefined {
  const usage = data?.usage;
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return undefined;
  const prompt = countOf(usage.prompt_tokens);
  if (prompt === null) return undefined;
  return { promptTokens: prompt, outputTokens: countOf(usage.completion_tokens) ?? 0 };
}

export function usageOfOllama(data: OllamaUsagePayload | JsonObject | null | undefined): TokenUsage | undefined {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return undefined;
  const prompt = countOf(data.prompt_eval_count);
  if (prompt === null) return undefined;
  return { promptTokens: prompt, outputTokens: countOf(data.eval_count) ?? 0 };
}

export function usageOfMessage(message: MessageUsageInput | JsonObject | null | undefined): TokenUsage | undefined {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return undefined;
  if (typeof message.promptTokens === 'number') {
    return { promptTokens: message.promptTokens, outputTokens: typeof message.outputTokens === 'number' ? message.outputTokens : 0 };
  }
  const usage = message.usage && typeof message.usage === 'object' && !Array.isArray(message.usage) ? message.usage : undefined;
  if (usage && typeof usage.promptTokens === 'number') {
    return { promptTokens: usage.promptTokens, outputTokens: typeof usage.outputTokens === 'number' ? usage.outputTokens : 0 };
  }
  const meta = message.usage_metadata && typeof message.usage_metadata === 'object' && !Array.isArray(message.usage_metadata) ? message.usage_metadata : undefined;
  const prompt = countOf(meta?.input_tokens ?? usage?.promptTokens ?? usage?.prompt_tokens ?? usage?.input_tokens);
  if (prompt === null) return undefined;
  return { promptTokens: prompt, outputTokens: countOf(meta?.output_tokens ?? usage?.outputTokens ?? usage?.completion_tokens ?? usage?.output_tokens) ?? 0 };
}
