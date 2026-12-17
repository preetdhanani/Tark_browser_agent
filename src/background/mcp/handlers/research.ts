import { finishOutcomeOf } from '../historyEntries.ts';
import { finishTableOf } from './toolText.ts';
import type { ToolHandler, ToolOutcome } from './types.ts';

export const finish: ToolHandler = async (input) => {
  const { args } = input;
  const table = finishTableOf(args.table);
  if (typeof table === 'string') return { text: table, isError: true };
  const answerText = typeof args.answer === 'string' ? args.answer : String(args.answer ?? '');
  const outcome: ToolOutcome = {
    text: `TASK_COMPLETE: ${answerText}`,
    outcome: finishOutcomeOf(args.outcome),
  };
  if (table) outcome.table = table;
  return outcome;
};

export const webSearch: ToolHandler = async (input, ctx) => {
  return await ctx.research('web_search', input.args);
};

export const fetchUrl: ToolHandler = async (input, ctx) => {
  return await ctx.research('fetch_url', input.args);
};
