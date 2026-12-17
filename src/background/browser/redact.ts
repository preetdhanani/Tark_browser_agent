
import { isJsonObject } from '../../shared/json.ts';
import type { JsonObject, JsonValue } from '../../shared/json.ts';

export const SENSITIVE_KEYS: ReadonlyArray<string> = [
  'password',
  'token',
  'authorization',
  'cookie',
  'secret',
  'apikey',
  'ssn',
  'card',
  'cvv'
];

function isRedactArray<T>(
  value: T
): value is T & ReadonlyArray<JsonValue | undefined> {
  return Array.isArray(value);
}

function redactValue(
  obj: unknown,
  sensitiveKeys: ReadonlyArray<string>
): JsonValue | undefined {
  if (typeof obj === 'string') return redactString(obj, sensitiveKeys);
  if (obj === null || obj === undefined || typeof obj === 'number' || typeof obj === 'boolean') return obj;
  if (typeof obj !== 'object') return String(obj);
  if (isRedactArray(obj)) {
    return obj.map((item) => redactValue(item, sensitiveKeys) ?? null);
  }
  if (!isJsonObject(obj)) return undefined;

  const copy: JsonObject = {};
  for (const [k, v] of Object.entries(obj)) {
    const isSensitive = sensitiveKeys.some((s) => k.toLowerCase().includes(s));
    if (isSensitive) {
      copy[k] = '[REDACTED]';
    } else {
      copy[k] = redactValue(v, sensitiveKeys);
    }
  }
  return copy;
}

export function redactObject<T>(obj: T, sensitiveKeys?: ReadonlyArray<string>): T;
export function redactObject(
  obj: unknown,
  sensitiveKeys: ReadonlyArray<string> = SENSITIVE_KEYS
): JsonValue | undefined {
  return redactValue(obj, sensitiveKeys);
}

function redactString(input: string, sensitiveKeys: ReadonlyArray<string>): string {
  let str = input;
  for (const key of sensitiveKeys) {
    const regex = new RegExp(`("${key}"\\s*:\\s*")([^"]+)(")`, 'gi');
    str = str.replaceAll(regex, '$1[REDACTED]$3');
    const flexible = key.split('').join('[-_]?');
    const plain = new RegExp(
      `((?:${flexible})\\s*["']?\\s*[=:]\\s*["']?)([^&;\\r\\n"']+)`,
      'gi',
    );
    str = str.replaceAll(plain, '$1[REDACTED]');
  }
  str = str.replaceAll(
    /(bearer\s+)[A-Za-z0-9\-_+=/.]{8,}/gi,
    '$1[REDACTED]',
  );
  str = str.replaceAll(
    /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?/g,
    '[REDACTED]',
  );
  return str;
}

export function redactSensitiveData<T>(data: T, sensitiveKeys?: ReadonlyArray<string>): T;
export function redactSensitiveData(
  data: unknown,
  sensitiveKeys: ReadonlyArray<string> = SENSITIVE_KEYS
): JsonValue | undefined {
  if (!data) {
    return typeof data === 'string' || typeof data === 'number' || typeof data === 'boolean' || data === null || data === undefined
      ? data
      : undefined;
  }

  if (typeof data === 'string') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      return redactString(data, sensitiveKeys);
    }
    return JSON.stringify(redactValue(parsed, sensitiveKeys));
  }

  if (typeof data === 'object') {
    return redactValue(data, sensitiveKeys);
  }

  return typeof data === 'number' || typeof data === 'boolean' ? data : String(data);
}

const SENSITIVE_URL_PARAMS: ReadonlySet<string> = new Set([
  'key', 'auth', 'sig', 'signature', 'session', 'sessionid', 'sid', 'code', 'otp', 'pin', 'jwt', 'credential', 'credentials'
]);

function isSensitiveUrlParam(name: string, sensitiveKeys: ReadonlyArray<string>): boolean {
  let decoded: string;
  try {
    decoded = decodeURIComponent(name);
  } catch {
    decoded = name;
  }
  const norm = decoded.toLowerCase().replaceAll(/[-_.\s]/g, '');
  if (!norm) return false;
  return SENSITIVE_URL_PARAMS.has(norm) || norm.endsWith('apikey') || sensitiveKeys.some((s) => norm.includes(s));
}

export function redactUrl(url: string, sensitiveKeys: ReadonlyArray<string> = SENSITIVE_KEYS): string {
  if (!url) return url;
  const firstSep = url.search(/[?#]/);
  if (firstSep < 0) return url;
  const head = url.slice(0, firstSep);
  const tail = url.slice(firstSep).replaceAll(
    /([?&#;])([^=&#;]+)=([^&#;]*)/g,
    (whole, sep: string, name: string, value: string) =>
      value && isSensitiveUrlParam(name, sensitiveKeys) ? `${sep}${name}=[REDACTED]` : whole
  );
  return head + tail;
}
