export interface PhaseBannerInput {
  pendingApproval?: boolean;
  pauseReasonText?: string;
  currentPhase?: string;
  stepCount?: number;
}

export function formatPhaseBannerText({
  pendingApproval,
  pauseReasonText,
  currentPhase,
  stepCount
}: PhaseBannerInput): string {
  if (pendingApproval) return 'Waiting for your approval';
  if (pauseReasonText) return pauseReasonText;
  if (currentPhase) return currentPhase;
  return `Processing step ${stepCount ?? 0}...`;
}

export function capPanelEntries<T>(entries: ReadonlyArray<T>, max: number): Array<T> {
  const limit = Math.floor(max);
  if (!Number.isFinite(limit) || limit <= 0) return [];
  if (entries.length <= limit) return entries.slice();
  return entries.slice(-limit);
}

export interface SessionLogEntry {
  id?: string;
  timestamp?: string;
}

export function matchesSessionLog(
  entry: SessionLogEntry | null | undefined,
  seenIds: ReadonlySet<string>
): boolean {
  if (!entry) return false;
  if (entry.id !== undefined && seenIds.has(entry.id)) return false;
  return true;
}
