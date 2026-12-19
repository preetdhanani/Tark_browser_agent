
import { isJsonObject } from '../../shared/json.ts';
import { OLLAMA_SHOW_TIMEOUT_MS } from './effort.ts';
import { ensureExtensionOriginStripped } from './originHeader.ts';
import { baseUrlOf, providerOf } from './settings.ts';
import { Logger } from '../../shared/logger.ts';
import type { LlmSettings } from './types.ts';

export type VisionSupport = 'yes' | 'no' | 'unknown';

const visionCache = new Map<string, VisionSupport>();

export function visionCacheKey(settings: LlmSettings, model = settings.model || ''): string {
  return `${providerOf(settings)}|${baseUrlOf(settings) || 'default'}|${model}`;
}

export function clearVisionCache(): void {
  visionCache.clear();
}

export async function visionSupport(settings: LlmSettings, signal?: AbortSignal): Promise<VisionSupport> {
  const provider = providerOf(settings);
  if (provider !== 'ollama') return 'unknown';

  const model = settings.model || '';
  if (!model) return 'unknown';
  const key = visionCacheKey(settings, model);
  const cached = visionCache.get(key);
  if (cached) return cached;
  if (signal?.aborted) return 'unknown';

  const support = await probeOllamaVision(settings, model, signal);
  if (!signal?.aborted) visionCache.set(key, support);
  return support;
}

async function probeOllamaVision(settings: LlmSettings, model: string, signal?: AbortSignal): Promise<VisionSupport> {
  if (signal?.aborted) return 'unknown';
  const baseUrl = (baseUrlOf(settings) || 'http://localhost:11434').replace(/\/$/, '');
  const timeout = AbortSignal.timeout(OLLAMA_SHOW_TIMEOUT_MS);
  try {
    const showUrl = `${baseUrl}/api/show`;
    await ensureExtensionOriginStripped(showUrl);
    const res = await fetch(showUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout
    });
    if (!res.ok) {
      Logger.warn('ApiClients', `[VISION] Ollama /api/show for ${model} returned HTTP ${res.status}`);
      return 'unknown';
    }
    const data: unknown = await res.json();
    if (!isJsonObject(data) || !Array.isArray(data.capabilities)) {
      return 'unknown';
    }
    const support: VisionSupport = data.capabilities.includes('vision') ? 'yes' : 'no';
    Logger.debug('ApiClients', `[VISION] ${model}: ${support} (capabilities: ${data.capabilities.join(', ')})`);
    return support;
  } catch (error) {
    Logger.warn('ApiClients', `[VISION] Could not probe ${model}: ${error instanceof Error ? error.message : String(error)}`);
    return 'unknown';
  }
}
