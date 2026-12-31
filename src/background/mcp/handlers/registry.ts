import { TOOL_NAMES } from '../tools.ts';
import { click, hover, pressKey, scroll, typeText } from './interaction.ts';
import { goBack, goForward, closeTab, listTabs, navigate, openTab, switchTab, wait } from './navigation.ts';
import { find, getPageElements, readPage, takeScreenshot } from './reading.ts';
import { fetchUrl, finish, webSearch } from './research.ts';
import { queryTable } from './table.ts';
import type { ToolHandler, ToolHandlerContext, ToolHandlerInput, ToolOutcome } from './types.ts';

export const TOOL_HANDLERS: ReadonlyMap<string, ToolHandler> = new Map<string, ToolHandler>([
  ['read_page', readPage],
  ['query_table', queryTable],
  ['get_page_elements', getPageElements],
  ['find', find],
  ['take_screenshot', takeScreenshot],
  ['click', click],
  ['hover', hover],
  ['type', typeText],
  ['press_key', pressKey],
  ['scroll', scroll],
  ['navigate', navigate],
  ['open_tab', openTab],
  ['list_tabs', listTabs],
  ['switch_tab', switchTab],
  ['close_tab', closeTab],
  ['wait', wait],
  ['go_back', goBack],
  ['go_forward', goForward],
  ['web_search', webSearch],
  ['fetch_url', fetchUrl],
  ['finish', finish],
]);

export async function dispatchToolHandler(input: ToolHandlerInput, ctx: ToolHandlerContext): Promise<ToolOutcome> {
  const handler = TOOL_HANDLERS.get(input.name);
  if (!handler) {
    const listed = (input.availableTools && input.availableTools.length ? input.availableTools : TOOL_NAMES).join(', ');
    return { text: `Unknown tool: ${input.name}. Available tools: ${listed}. Call one of these exact tool names.`, isError: true };
  }
  return await handler(input, ctx);
}
