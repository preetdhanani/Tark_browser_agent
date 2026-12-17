export const SW_MAX_BYTES = 1_100_000;

const kb = (bytes) => `${(bytes / 1024).toFixed(1)} KB`;

export function checkWorkerSizeBudget(bytes, maxBytes = SW_MAX_BYTES) {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return { ok: false, detail: 'missing worker', problems: ['background/sw.js is missing or empty'] };
  }
  const size = kb(bytes);
  const budget = kb(maxBytes);
  const detail = `${size} of ${budget}`;
  if (bytes > maxBytes) return { ok: false, detail, problems: [`background/sw.js is ${size}, above the ${budget} worker size budget`] };
  return { ok: true, detail, problems: [] };
}
