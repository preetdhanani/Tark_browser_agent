import { Logger } from '../../shared/logger.ts';

export const ORIGIN_STRIP_RULE_BASE = 9000;

export const ORIGIN_STRIP_RULE_LIMIT = 50;

const registered = new Map<string, number>();
const pending = new Map<string, Promise<void>>();
let nextOffset = 0;

function stripOriginOf(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin;
  } catch (error) {
    Logger.debug('ApiClients', `[ORIGIN_HEADER] Ignoring unparseable URL: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

export function resetOriginStripCache(): void {
  registered.clear();
  pending.clear();
  nextOffset = 0;
}

export async function ensureExtensionOriginStripped(url: string): Promise<void> {
  const origin = stripOriginOf(url);
  if (!origin) return;
  if (
    typeof chrome === 'undefined'
    || !('declarativeNetRequest' in chrome)
    || !('runtime' in chrome)
    || !chrome.declarativeNetRequest?.updateSessionRules
    || !chrome.runtime?.id
  ) {
    return;
  }

  const inflight = pending.get(origin);
  if (inflight) {
    await inflight;
    return;
  }
  if (registered.has(origin)) return;

  let ruleId: number;
  if (registered.size >= ORIGIN_STRIP_RULE_LIMIT) {
    const oldest = registered.entries().next();
    if (oldest.done) return;
    registered.delete(oldest.value[0]);
    ruleId = oldest.value[1];
  } else {
    ruleId = ORIGIN_STRIP_RULE_BASE + nextOffset;
    nextOffset += 1;
  }
  registered.set(origin, ruleId);

  const rule: chrome.declarativeNetRequest.Rule = {
    id: ruleId,
    priority: 1,
    action: {
      type: 'modifyHeaders',
      requestHeaders: [
        {
          header: 'origin',
          operation: 'remove'
        }
      ]
    },
    condition: {
      urlFilter: `|${origin}/`,
      initiatorDomains: [chrome.runtime.id],
      resourceTypes: ['xmlhttprequest', 'other']
    }
  };

  const work = (async () => {
    try {
      await chrome.declarativeNetRequest.updateSessionRules({
        removeRuleIds: [ruleId],
        addRules: [rule]
      });
    } catch (error) {
      if (registered.get(origin) === ruleId) {
        registered.delete(origin);
      }
      Logger.debug('ApiClients', `[ORIGIN_HEADER] Skipped session rule for ${origin}: ${error instanceof Error ? error.message : String(error)}`);
    }
  })().finally(() => {
    if (pending.get(origin) === work) {
      pending.delete(origin);
    }
  });
  pending.set(origin, work);
  await work;
}
