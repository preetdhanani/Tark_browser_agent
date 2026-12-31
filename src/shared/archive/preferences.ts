export const pictureKey = 'sf:savePictures';

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1_048_576) return `${Math.ceil(bytes / 1024)} KB`;
  return `${(bytes / 1_048_576).toFixed(1)} MB`;
}

export async function storageStatus(): Promise<string> {
  const [estimate, durable, extended] = await Promise.all([
    navigator.storage.estimate(), navigator.storage.persisted(),
    chrome.permissions.contains({ permissions: ['unlimitedStorage'] })
  ]);
  const used = formatBytes(estimate.usage ?? 0);
  const quota = !extended && estimate.quota ? ` of ${formatBytes(estimate.quota)}` : '';
  return `Extension storage uses ${used}${quota}. ${extended ? 'Extra storage enabled.' : durable ? 'Persistent storage enabled.' : 'Chrome may reclaim space.'}`;
}
