import type { CustomProvider } from '../../shared/storage.ts';
import { maxTokensOf } from './settings.ts';
import type { LlmSettings } from './types.ts';

export type NormalizedFinishReason = 'stop' | 'tool_calls' | 'length' | 'other';

export interface OpenAiCompletionPolicy {
  temperature?: number;
  maxTokens?: number;
  maxCompletionTokens?: number;
}

const LENGTH_REASONS = new Set(['length', 'max_tokens', 'max_output_tokens']);
const TOOL_CALL_REASONS = new Set(['tool_calls', 'tool_use']);
const STOP_REASONS = new Set(['stop', 'end_turn']);

export function normalizeFinishReason(raw?: string): NormalizedFinishReason | undefined {
  if (!raw) return undefined;
  const value = raw.trim().toLowerCase();
  if (LENGTH_REASONS.has(value)) return 'length';
  if (TOOL_CALL_REASONS.has(value)) return 'tool_calls';
  if (STOP_REASONS.has(value)) return 'stop';
  return 'other';
}

export function resolveOpenAiCompletionPolicy({ settings, custom, openaiReasoner, temperatureSet }: {
  providerId: string;
  settings: LlmSettings;
  custom?: CustomProvider;
  openaiReasoner: boolean;
  temperatureSet?: boolean;
}): OpenAiCompletionPolicy {
  if (openaiReasoner) return { maxCompletionTokens: maxTokensOf(settings) };
  if (custom?.protocol === 'openai') {
    const policy: OpenAiCompletionPolicy = {};
    const temperature = typeof settings.temperature === 'number' && Number.isFinite(settings.temperature) ? settings.temperature : undefined;
    if (temperature !== undefined && (temperatureSet === true || temperature !== 0.1)) {
      policy.temperature = temperature;
    }
    if (Number(settings.maxTokens) > 0) policy.maxTokens = Number(settings.maxTokens);
    return policy;
  }
  return { temperature: 0.1, maxTokens: maxTokensOf(settings) };
}
