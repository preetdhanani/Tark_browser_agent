import { BOT_CHECK_PATTERN, HIGH_RISK_ACTION_PATTERN } from '../../../shared/safetyPatterns.ts';
import { frameSubmitRefusal, isSpaceActivationControl, resolveKey } from '../../browser/input.ts';
import type { ActionPayload, ApprovedClickFacts } from '../../browser/input.ts';
import { TOOL_MAP } from '../tools.ts';
import { elementIdOf, safeOriginOf } from './args.ts';
import { pictureToViewport } from './coordinates.ts';
import { CONFIRM_DECLINED_TEXT, botCheckRefusal, coordinateClickRefusal, sensitiveActionDecision } from './refusals.ts';
import { fieldHoldsTypedText, fieldReadBack, isRedactedFieldText, linkNotOpenedNote, parseScrollMeasurement, scrollResultText } from './toolText.ts';
import type { ToolHandler } from './types.ts';

export const click: ToolHandler = async (input, ctx) => {
  const { args, tabId, rt } = input;
  const reasonSuffix = typeof args.reason === 'string' && args.reason ? `: ${args.reason}` : '';
  const argElementId = elementIdOf(args);
  const refusal = coordinateClickRefusal(args, 'click');
  if (refusal) return { text: refusal, isError: true };
  const blocked = await ctx.assertTabAccessible(tabId, rt);
  if (blocked) return blocked;
  const button = args?.button === 'right' ? 'right' : 'left';
  const rawClickCount = typeof args?.click_count === 'number' ? args.click_count : Number.NaN;
  const clickCount = Number.isInteger(rawClickCount) && rawClickCount >= 1 && rawClickCount <= 3 ? rawClickCount : 1;
  if (argElementId === undefined) {
    return await ctx.clickAtCoordinates(tabId, args, rt);
  }
  const target = ctx.elementLines.get(tabId)?.get(Number(argElementId)) || '';
  if (BOT_CHECK_PATTERN.test(target)) return { text: botCheckRefusal(argElementId, target), isError: true };
  const { refusal: gateRefusal, sec } = await ctx.gateElementAction(tabId, 'click', args, target);
  if (gateRefusal) return { text: `Error: ${gateRefusal}`, isError: true };
  const approvedClick: ApprovedClickFacts | undefined = sec ? {
    what: sec.label || target || '',
    isSubmitControl: sec.isSubmitControl === true,
    formActionHost: sec.formTarget?.formActionHost || '',
    formHasMaskedField: sec.formHasMaskedField === true,
    formSubmitLabel: sec.formSubmitLabel || '',
  } : undefined;
  const clickAction: ActionPayload = { action: 'click', element_id: argElementId };
  if (approvedClick) clickAction.approvedClick = approvedClick;
  if (button !== 'left') clickAction.button = button;
  if (clickCount !== 1) clickAction.click_count = clickCount;
  const outcome = await ctx.run(tabId, clickAction, rt);
  if (!outcome.ok) return outcome.result;
  ctx.lastTyped.delete(tabId);
  const verb = button === 'right' ? 'Right-clicked' : clickCount === 2 ? 'Double-clicked' : clickCount === 3 ? 'Triple-clicked' : 'Clicked';
  return await ctx.afterInteractiveAction(
    tabId,
    rt,
    `${verb} element [${String(argElementId)}]${reasonSuffix}`,
    outcome.exec,
    button === 'left' ? linkNotOpenedNote(target) : ''
  );
};

export const hover: ToolHandler = async (input, ctx) => {
  const { args, tabId, rt } = input;
  const reasonSuffix = typeof args.reason === 'string' && args.reason ? `: ${args.reason}` : '';
  const argElementId = elementIdOf(args);
  const refusal = coordinateClickRefusal(args, 'hover');
  if (refusal) return { text: refusal, isError: true };
  const blocked = await ctx.assertTabAccessible(tabId, rt);
  if (blocked) return blocked;
  if (argElementId === undefined) {
    return await ctx.hoverAtCoordinates(tabId, args, rt);
  }
  const target = ctx.elementLines.get(tabId)?.get(Number(argElementId)) || '';
  if (BOT_CHECK_PATTERN.test(target)) return { text: botCheckRefusal(argElementId, target), isError: true };
  const outcome = await ctx.run(tabId, { action: 'hover', element_id: argElementId }, rt);
  if (!outcome.ok) return outcome.result;
  return await ctx.afterInteractiveAction(
    tabId,
    rt,
    `Hovered over element [${String(argElementId)}]${reasonSuffix}`,
    outcome.exec
  );
};

export const typeText: ToolHandler = async (input, ctx) => {
  const { args, tabId, rt } = input;
  const reasonSuffix = typeof args.reason === 'string' && args.reason ? `: ${args.reason}` : '';
  const argElementId = elementIdOf(args);
  const blocked = await ctx.assertTabAccessible(tabId, rt);
  if (blocked) return blocked;
  const hasId = argElementId !== undefined;
  const field = hasId ? ctx.elementLines.get(tabId)?.get(Number(argElementId)) || '' : '';
  if (BOT_CHECK_PATTERN.test(field)) return { text: botCheckRefusal(argElementId, field), isError: true };
  if (hasId) {
    const { refusal: gateRefusal } = await ctx.gateElementAction(tabId, 'type', args, field);
    if (gateRefusal) return { text: `Error: ${gateRefusal}`, isError: true };
  }
  const mode = args.mode === 'append' ? 'append' : args.mode === 'insert' ? 'insert' : 'replace';
  const textValue = typeof args.text === 'string' || typeof args.text === 'number' || typeof args.text === 'boolean' || args.text === null
    ? args.text
    : String(args.text ?? '');
  const typeAction: ActionPayload = {
    action: 'type',
    text: textValue,
    submit: args.submit === true,
    mode,
  };
  if (hasId) typeAction.element_id = argElementId;
  const outcome = await ctx.run(tabId, typeAction, rt);
  if (!outcome.ok) return outcome.result;
  ctx.lastTyped.add(tabId);
  const where = hasId ? `element [${String(argElementId)}]` : `the focused element${outcome.exec?.label ? ` (${outcome.exec.label})` : ''}`;
  const how = mode === 'append' ? 'Appended to' : 'Typed into';
  const modeNote = mode === 'replace' ? ' (replaced its content)' : mode === 'insert' ? ' (at cursor)' : '';
  const typedStr = String(args.text ?? '');
  const readBack = outcome.exec?.via === 'cdp' ? fieldReadBack(outcome.exec?.fieldText, typedStr) : '';
  const silentTypeFailure = outcome.exec?.via === 'cdp'
    && typeof outcome.exec.fieldText === 'string'
    && !isRedactedFieldText(outcome.exec.fieldText)
    && !fieldHoldsTypedText(outcome.exec.fieldText, typedStr)
    && outcome.exec.effectDetail?.textChanged !== true;
  return await ctx.afterInteractiveAction(
    tabId,
    rt,
    `${how} ${where}${modeNote}${args.submit ? ' and pressed Enter' : ''}${reasonSuffix}${readBack}`,
    outcome.exec,
    '',
    Boolean(args.submit) || silentTypeFailure,
    silentTypeFailure
  );
};

export const pressKey: ToolHandler = async (input, ctx) => {
  const { args, tabId, rt } = input;
  const reasonSuffix = typeof args.reason === 'string' && args.reason ? `: ${args.reason}` : '';
  const blocked = await ctx.assertTabAccessible(tabId, rt);
  if (blocked) return blocked;
  const keyStr = typeof args.key === 'string' ? args.key : String(args.key ?? '');
  const modifiers = Array.isArray(args.modifiers) ? args.modifiers.filter((m): m is string => typeof m === 'string') : undefined;
  const resolved = resolveKey(keyStr, modifiers);
  if ('error' in resolved) return { text: resolved.error, isError: true };
  const shortcut = Boolean(modifiers && modifiers.some((m) => m === 'ctrl' || m === 'meta' || m === 'alt'));
  const isEnter = resolved.key === 'Enter';
  const isSpace = !shortcut && (resolved.code === 'Space' || resolved.key === ' ');
  let confirmedByUser = false;
  if (isEnter || isSpace) {
    const focus = await ctx.focusSecurity(tabId);
    if (focus) {
      const focusTag = String(focus.tag || '').toLowerCase();
      if (focusTag === 'iframe' || focusTag === 'frame') {
        return { text: `Error: ${frameSubmitRefusal()}`, isError: true };
      }
      const nonSubmittingInput = new Set(['checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'image', 'range', 'color', 'hidden']);
      const enterImplicit = focus.isSubmitControl === true || (focusTag === 'input' && !nonSubmittingInput.has(String(focus.type || 'text').toLowerCase()));
      const enterRiskyText = HIGH_RISK_ACTION_PATTERN.test(`${focus.label || ''} ${focus.text || ''}`);
      const spaceActivates = isSpace && isSpaceActivationControl(focus);
      const enterActivates = isEnter && (enterImplicit || enterRiskyText);
      if (spaceActivates || enterActivates) {
        const decision = sensitiveActionDecision({
          tool: 'press_key',
          sec: focus,
          label: focus.label || focus.text || resolved.label,
          submitting: isEnter && enterImplicit,
          requiresApproval: TOOL_MAP.get('press_key')?.requires_approval === true,
        });
        if (decision.refuse) return { text: `Error: ${decision.refuse}`, isError: true };
        if (decision.confirm) {
          const info = await (rt.browser.tabInfo(tabId).catch(() => null));
          const pageUrl = info?.url || '';
          const targetOrigin = safeOriginOf(pageUrl);
          if (!ctx.originApproved(targetOrigin)) {
            const approved = await ctx.requestConfirmation({
              id: '',
              toolName: 'press_key',
              serializedArgs: JSON.stringify(args),
              tabId,
              frameUrl: pageUrl,
              targetOrigin,
              elementLabel: focus.label || focus.text || undefined,
              variant: decision.confirm.variant,
              actionSummary: decision.confirm.actionSummary,
              reason: decision.confirm.reason,
              pageUrl,
              detail: focus.formTarget?.formActionHost ? { formActionHost: focus.formTarget.formActionHost } : undefined,
            });
            if (!approved) return { text: `Error: ${CONFIRM_DECLINED_TEXT}`, isError: true };
          }
          confirmedByUser = true;
        }
      }
    }
  }
  const pressAction: ActionPayload = {
    action: 'press_key',
    key: keyStr,
    modifiers: modifiers ?? [],
  };
  if (confirmedByUser) pressAction.confirmedByUser = true;
  const outcome = await ctx.run(tabId, pressAction, rt);
  if (!outcome.ok) return outcome.result;
  const label = outcome.exec?.label || resolved.label;
  return await ctx.afterInteractiveAction(
    tabId,
    rt,
    `Pressed ${label}${reasonSuffix}`,
    outcome.exec
  );
};

export const scroll: ToolHandler = async (input, ctx) => {
  const { args, tabId, rt } = input;
  const reasonSentence = typeof args.reason === 'string' && args.reason ? ` Reason: ${args.reason}` : '';
  const argElementId = elementIdOf(args);
  const blocked = await ctx.assertTabAccessible(tabId, rt);
  if (blocked) return blocked;
  const rawDirection = args?.direction;
  const direction: 'up' | 'down' | 'top' | 'bottom' = rawDirection === 'up' || rawDirection === 'top' || rawDirection === 'bottom'
    ? rawDirection
    : 'down';
  const rawPages = Number(args?.pages);
  const pages = (direction === 'up' || direction === 'down') && Number.isInteger(rawPages) && rawPages >= 2
    ? Math.min(5, rawPages)
    : undefined;
  const action: ActionPayload = { action: 'scroll', direction };
  if (pages) action.pages = pages;
  const hasX = args?.x !== undefined && args?.x !== null;
  const hasY = args?.y !== undefined && args?.y !== null;
  if (argElementId !== undefined && (hasX || hasY)) {
    return {
      text: 'Error: scroll accepts either element_id OR x and y, never both. Pass only element_id (from get_page_elements or find), or only x and y (from take_screenshot).',
      isError: true
    };
  }
  if (argElementId !== undefined) {
    action.element_id = argElementId;
  } else if (hasX || hasY) {
    if (!(hasX && hasY)) return { text: 'Error: scroll at a point needs both x and y read off a take_screenshot picture.', isError: true };
    const mapped = pictureToViewport(ctx, tabId, args);
    if ('error' in mapped) return { text: mapped.error, isError: true };
    action.x = mapped.point.x;
    action.y = mapped.point.y;
  }
  const outcome = await ctx.run(tabId, action, rt);
  if (!outcome.ok) return outcome.result;
  const text = scrollResultText(direction, parseScrollMeasurement(outcome.exec?.result));
  return await ctx.observed(tabId, `${text}${reasonSentence}`, outcome.exec);
};
