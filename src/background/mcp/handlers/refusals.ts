import type { JsonObject, JsonValue } from '../../../shared/json.ts';
import { MASKED_FIELD_KINDS } from '../../../shared/maskedFields.ts';
import { HIGH_RISK_ACTION_PATTERN, MASKED_CLICK_REFUSAL, MASKED_TYPE_REFUSAL } from '../../../shared/safetyPatterns.ts';
import type { ElementSecurity } from './types.ts';

export const CONFIRM_DECLINED_TEXT = 'Refused: the user declined this action. Do not try to work around the decision, and do not repeat it. Say what you could not do and finish, or take a different path that needs no such action.';

const GATE_REASON = 'This action can submit a form, start a payment or change account data. Tark asks you before it acts.';

export interface SensitiveActionDecision {
  refuse?: string;
  confirm?: { variant: 'purchase' | 'submit'; actionSummary: string; reason: string };
}

export function sensitiveActionDecision(input: {
  tool: 'click' | 'type' | 'press_key';
  sec: ElementSecurity | null | undefined;
  label?: string;
  submitting?: boolean;
  requiresApproval?: boolean;
}): SensitiveActionDecision {
  const sec = input.sec ?? null;
  if (sec?.fieldKind && MASKED_FIELD_KINDS.has(sec.fieldKind)) {
    return { refuse: input.tool === 'type' ? MASKED_TYPE_REFUSAL : MASKED_CLICK_REFUSAL };
  }
  const name = `${input.label || ''} ${sec?.label || ''} ${sec?.text || ''}`.trim();
  const summaryTarget = sec?.label || sec?.text || input.label || 'the element';
  const verb = input.tool === 'type' ? 'Type into' : input.tool === 'press_key' ? 'Press key on' : 'Click';
  const confirm = (variant: 'purchase' | 'submit', actionSummary: string): SensitiveActionDecision =>
    ({ confirm: { variant, actionSummary, reason: GATE_REASON } });
  if (input.requiresApproval) {
    return confirm('submit', `${verb} ${summaryTarget}`);
  }
  if (HIGH_RISK_ACTION_PATTERN.test(name)) {
    const money = /\b(pay|purchase|buy now|checkout|place order|submit order|transfer)\b/i.test(name);
    return confirm(money ? 'purchase' : 'submit', `${verb} ${summaryTarget}`);
  }
  const submitting = (input.tool === 'type' || input.tool === 'press_key') && input.submitting === true;
  const submitLabel = String(sec?.formSubmitLabel || '');
  const implicitSubmitIsHighRisk = submitting && Boolean(submitLabel) && HIGH_RISK_ACTION_PATTERN.test(submitLabel);
  const riskyForm = Boolean(sec?.isSubmitControl || submitting)
    && Boolean(sec && (sec.formHasMaskedField || sec.formTarget?.formActionHost || implicitSubmitIsHighRisk));
  if (riskyForm) {
    const money = implicitSubmitIsHighRisk && /\b(pay|purchase|buy now|checkout|place order|submit order|transfer)\b/i.test(submitLabel);
    return confirm(money ? 'purchase' : 'submit', `${verb} ${summaryTarget}${submitting ? ' and submit the form' : ''}`);
  }
  return {};
}

export function coordinateClickRefusal(args: JsonObject, tool: 'click' | 'hover' = 'click'): string | null {
  const hasX = args?.x !== undefined && args?.x !== null;
  const hasY = args?.y !== undefined && args?.y !== null;
  const hasId = args?.element_id !== undefined && args?.element_id !== null;
  if (hasId && (hasX || hasY)) {
    return `Error: ${tool} accepts either element_id OR x and y, never both. Pass only element_id (from get_page_elements or find), or only x and y (from take_screenshot).`;
  }
  if (hasId) return null;
  if (hasX && hasY) return null;
  if (hasX || hasY) {
    return `Error: a coordinate ${tool} needs both x and y. Give both, or use element_id from get_page_elements or find.`;
  }
  return `Error: ${tool} needs either an element_id from get_page_elements or find, or both x and y read off a take_screenshot picture.`;
}

export function botCheckRefusal(elementId: JsonValue | undefined, label: string): string {
  return `Refused: element [${String(elementId)}] is a bot check (${label.trim().slice(0, 80)}). Tark never clicks or solves bot checks or CAPTCHAs. Call finish now and tell the user the page is behind a bot check that a person has to pass.`;
}

export function botCheckPointRefusal(what: string): string {
  return `Refused: that point is on a bot check (${what.trim().slice(0, 80)}). Tark never clicks or solves bot checks or CAPTCHAs. Call finish now and tell the user the page is behind a bot check that a person has to pass.`;
}
