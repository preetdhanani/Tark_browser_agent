import type { JsonPrimitive, JsonValue } from '../../shared/json.ts';

export interface SchemaProperty {
  type: 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'object';
  description?: string;
  enum?: Array<string>;
  default?: JsonPrimitive;
  minimum?: number;
  maximum?: number;
  pattern?: string;
  items?: SchemaProperty;
  properties?: SchemaPropertyMap;
  required?: Array<string>;
  additionalProperties?: boolean;
  [key: string]: JsonValue | undefined;
}

export interface SchemaPropertyMap {
  [name: string]: SchemaProperty;
}

export interface ToolInputSchema {
  type: 'object';
  properties: SchemaPropertyMap;
  required?: Array<string>;
  additionalProperties?: boolean;
  [key: string]: JsonValue | undefined;
}

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: ToolInputSchema;
  requires_approval?: boolean;
}

export const REASON_TEXT = 'One or two sentences: what the last result told you, and why this step comes next.';

export const TARK_TOOLS: Array<ToolDef> = [
  {
    name: 'update_plan',
    description: 'The plan of a multi-step task, and its progress. Call it with plan (the steps) before you start; simple tasks (one action, summarize the page) can skip it. Call it again with done (the numbers of the finished steps) whenever a step is finished: with the same plan, or without plan, the steps are only marked, nothing is asked again. A plan with other steps replaces the old one.',
    inputSchema: {
      type: 'object',
      properties: {
        plan: {
          type: 'array',
          items: { type: 'string' },
          description: 'Ordered list of steps to accomplish the task. Leave it out to only mark steps done.'
        },
        done: {
          type: 'array',
          items: { type: 'integer', minimum: 1 },
          description: 'The numbers (1 for the first) of the steps that are finished now'
        },
        reason: { type: 'string', description: REASON_TEXT }
      },
      required: ['reason'],
      additionalProperties: false
    }
  },

  {
    name: 'read_page',
    description: 'Read the text of the whole page, in parts of about 8000 characters (configurable with max_chars up to 24000): the result says "part i of M" and how to get the next part. Use it FIRST to understand the page. Panels that scroll on their own are included, not only what is in view. The links of each part are listed under its text with their full addresses ("Links in this part:"). Give element_id (from get_page_elements or find) to read only that element, for example one code cell or one search result. A code editor draws only the lines near the view; the result says so when it does.',
    inputSchema: {
      type: 'object',
      properties: {
        part: { type: 'integer', minimum: 1, description: 'Which part to read, 1 for the start (the default). The result names the next part.' },
        max_chars: { type: 'integer', minimum: 500, maximum: 24_000, description: 'Maximum characters per part (default 8000, clamped 500-24000).' },
        element_id: { type: 'number', minimum: 1, description: 'Positive integer ID from get_page_elements or find to read only that element (never a text query)' },
        reason: { type: 'string', description: REASON_TEXT }
      },
      required: ['reason'],
      additionalProperties: false
    }
  },
  {
    name: 'query_table',
    description: 'Inspect, filter, group, aggregate (count, sum, avg, min, max), sort, and project rows from HTML tables / ARIA grids on the current page (source="page", default) or records collected with save_data (source="saved"). On multi-table pages, call without table or query options first to list all tables [1..N] with their columns, loaded rows, and pagination hints; then pass table to query a specific one.',
    inputSchema: {
      type: 'object',
      properties: {
        source: { type: 'string', enum: ['page', 'saved'], default: 'page', description: 'Where to read rows from: "page" (default) for DOM tables/grids or "saved" for save_data records.' },
        table: { type: 'integer', minimum: 1, description: '1-based table index from the table list when source="page" has multiple tables.' },
        columns: { type: 'array', items: { type: 'string' }, description: 'Optional list of column names to project in the output.' },
        filter: {
          type: 'array',
          description: 'Optional AND-combined row filter conditions.',
          items: {
            type: 'object',
            properties: {
              column: { type: 'string', description: 'Column header name (case-insensitive).' },
              op: { type: 'string', enum: ['eq', 'neq', 'contains', 'gt', 'gte', 'lt', 'lte', 'empty', 'not_empty'], description: 'Comparison operator.' },
              value: { type: 'string', description: 'Comparison value (omit for empty and not_empty).' }
            },
            required: ['column', 'op'],
            additionalProperties: false
          }
        },
        group_by: { type: 'string', description: 'Optional column name to group rows by before aggregating.' },
        aggregate: {
          type: 'array',
          description: 'Optional aggregations computed after filtering.',
          items: {
            type: 'object',
            properties: {
              op: { type: 'string', enum: ['count', 'sum', 'avg', 'min', 'max'], description: 'Aggregate operation.' },
              column: { type: 'string', description: 'Column to aggregate (required for sum, avg, min, max; optional for count).' },
              as: { type: 'string', description: 'Optional output column name.' }
            },
            required: ['op'],
            additionalProperties: false
          }
        },
        sort_by: { type: 'string', description: 'Optional column name to sort output rows by.' },
        sort_dir: { type: 'string', enum: ['asc', 'desc'], default: 'asc', description: 'Sort direction: "asc" (default) or "desc".' },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 25, description: 'Maximum rows to return (clamped 1-100, default 25).' },
        reason: { type: 'string', description: REASON_TEXT }
      },
      required: ['reason'],
      additionalProperties: false
    }
  },
  {
    name: 'get_page_elements',
    description: 'Get interactive elements (links, buttons, inputs) with numeric IDs [1], [2], [3]... for clicking/typing.',
    inputSchema: { type: 'object', properties: { reason: { type: 'string', description: REASON_TEXT } }, required: ['reason'], additionalProperties: false }
  },
  {
    name: 'find',
    description: 'Search ALL elements of the page (also far below the first screen) by the words on them. Returns up to 8 matches with ids that click, type, scroll and read_page take. Use it when the element list is long or the target is not in it.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'The words to look for (e.g., "download", "email", "Cell 14")' },
        reason: { type: 'string', description: REASON_TEXT }
      },
      required: ['query', 'reason'],
      additionalProperties: false
    }
  },
  {
    name: 'take_screenshot',
    description: 'Take a picture of the visible page and look at it. Use when the text alone does not tell you what you need: is a control disabled, is something covering the page, what does the layout look like, where is a target that has no text. The picture is the visible viewport, not the whole page.',
    inputSchema: {
      type: 'object',
      properties: {
        reason: { type: 'string', description: REASON_TEXT }
      },
      required: ['reason'],
      additionalProperties: false
    }
  },

  {
    name: 'click',
    description: 'Click an element by its ID from get_page_elements or find, or at pixel coordinates read off a take_screenshot picture. Pass either element_id OR x and y, never both. Use IDs for links, buttons, checkboxes, tabs. Use coordinates only for a target you read off a screenshot. Set click_count=2 to double-click (inline edit), click_count=3 to triple-click, or button="right" for a context menu.',
    inputSchema: {
      type: 'object',
      properties: {
        element_id: { type: 'number', minimum: 1, description: 'Positive integer element ID from get_page_elements or find (never a text query)' },
        x: { type: 'number', description: 'The x pixel in the picture from take_screenshot' },
        y: { type: 'number', description: 'The y pixel in the picture from take_screenshot' },
        button: { type: 'string', enum: ['left', 'right'], default: 'left', description: 'Mouse button: left (default) or right (context menu)' },
        click_count: { type: 'integer', minimum: 1, maximum: 3, default: 1, description: 'Number of clicks: 1 (default), 2 to double-click, 3 to triple-click' },
        reason: { type: 'string', description: REASON_TEXT }
      },
      required: ['reason'],
      additionalProperties: false
    }
  },
  {
    name: 'hover',
    description: 'Move the mouse pointer over an element by its ID from get_page_elements or find, or at pixel coordinates read off a take_screenshot picture, without clicking. Pass either element_id OR x and y, never both. Use to open hover menus, reveal hover-only buttons, or trigger tooltips.',
    inputSchema: {
      type: 'object',
      properties: {
        element_id: { type: 'number', minimum: 1, description: 'Positive integer element ID from get_page_elements or find to hover over (never a text query)' },
        x: { type: 'number', description: 'The x pixel in the picture from take_screenshot' },
        y: { type: 'number', description: 'The y pixel in the picture from take_screenshot' },
        reason: { type: 'string', description: REASON_TEXT }
      },
      required: ['reason'],
      additionalProperties: false
    }
  },
  {
    name: 'type',
    description: 'Type text into a field, select an option in a <select> dropdown, or set a date/time/color picker. By default mode="replace" selects everything first and replaces it (pass text="" to clear a text field); mode="append" moves to the end and adds text, or on <select multiple> adds an option without clearing existing selections; mode="insert" types at the current cursor/selection without selecting all. With element_id it clicks that field first. Without element_id it types into the focused element. Set submit=true to press Enter after typing. The result reads the field back.',
    inputSchema: { 
      type: 'object', 
      properties: { 
        element_id: { type: 'number', minimum: 1, description: 'Positive integer field ID from get_page_elements or find (never a text query). Leave it out to type into the focused element' },
        text: { type: 'string' },
        mode: { type: 'string', enum: ['replace', 'append', 'insert'], default: 'replace', description: 'replace (default) the whole text or pick one option, append at the end (or add an option on <select multiple>), or insert at the current cursor' },
        submit: { type: 'boolean', default: false },
        reason: { type: 'string', description: REASON_TEXT }
      }, 
      required: ['text', 'reason'],
      additionalProperties: false 
    }
  },
  {
    name: 'press_key',
    description: 'Press one real key on the focused element, optionally with modifiers. Use it for editors and shortcuts: key "select_all" selects everything (Cmd+A on a Mac, Ctrl+A elsewhere), "Enter" with modifiers ["shift"] runs a notebook cell, "Escape" closes a dialog, "Tab" moves focus. key is a key name (Enter, Tab, Escape, Backspace, Delete, Insert, ArrowUp, ArrowDown, ArrowLeft, ArrowRight, Home, End, PageUp, PageDown, Space, F1-F12), a single character such as "a", or "select_all".',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'A key name, a single character, or "select_all"' },
        modifiers: { type: 'array', items: { type: 'string', enum: ['ctrl', 'shift', 'alt', 'meta'] }, description: 'Keys held while pressing, e.g. ["shift"] or ["ctrl"]' },
        reason: { type: 'string', description: REASON_TEXT }
      },
      required: ['key', 'reason'],
      additionalProperties: false
    }
  },
  {
    name: 'scroll',
    description: 'Scroll with the mouse wheel, or jump to the top or bottom. Use direction "up" or "down" (optionally with pages 1-5) to move by screens, or "top"/"bottom" to jump straight to an edge. Without element_id or x,y it scrolls the biggest scrolling area in view (the page, or the main panel of an app whose page does not scroll). Give element_id to scroll the area that holds that element, or x and y from a take_screenshot picture to scroll the area under that point. The result says what moved and how far, or "Did not move" with the reason.',
    inputSchema: {
      type: 'object',
      properties: {
        direction: { type: 'string', enum: ['up', 'down', 'top', 'bottom'], description: 'Scroll "up" or "down", or jump directly to the "top" or "bottom".' },
        pages: { type: 'integer', minimum: 1, maximum: 5, description: 'Number of screens to scroll for "up" or "down" (default 1, max 5). Ignored for "top" and "bottom".' },
        element_id: { type: 'number', minimum: 1, description: 'Positive integer element ID from get_page_elements or find inside the area to scroll (never a text query)' },
        x: { type: 'number', description: 'The x pixel in the picture from take_screenshot, inside the area to scroll' },
        y: { type: 'number', description: 'The y pixel in the picture from take_screenshot, inside the area to scroll' },
        reason: { type: 'string', description: REASON_TEXT }
      },
      required: ['direction', 'reason'],
      additionalProperties: false
    }
  },
  {
    name: 'navigate',
    description: 'Navigate the current active tab to a new URL (replaces the current page). Must be full https:// or http:// URL. Use open_tab instead when you want to check another page without losing the current tab\'s state.',
    inputSchema: { 
      type: 'object', 
      properties: { 
        url: { type: 'string', pattern: '^https?://' },
        reason: { type: 'string', description: REASON_TEXT }
      }, 
      required: ['url', 'reason'],
      additionalProperties: false 
    }
  },
  {
    name: 'open_tab',
    description: 'Open a URL in a new background tab inside Tark\'s tab group and make it your active tab, WITHOUT overwriting or reloading the current tab. Use this whenever you need to check another page while keeping your main working tab (editor, form, scroll position, open menus) intact. For repeated items, reuse one temporary tab with navigate or close finished tabs with close_tab; opening an already-open URL switches to that tab instead of duplicating it. Must be full https:// or http:// URL. Returns the new tab ID and the start of its page text.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', pattern: '^https?://', description: 'The full http:// or https:// URL to open in a new tab' },
        reason: { type: 'string', description: REASON_TEXT }
      },
      required: ['url', 'reason'],
      additionalProperties: false
    }
  },
  {
    name: 'list_tabs',
    description: 'List all open tabs in this task\'s Tark tab group, showing each tab\'s ID, title, URL, and which tab is currently active and which is the main working tab.',
    inputSchema: {
      type: 'object',
      properties: {
        reason: { type: 'string', description: REASON_TEXT }
      },
      required: ['reason'],
      additionalProperties: false
    }
  },
  {
    name: 'switch_tab',
    description: 'Switch your active target to another open tab in this task\'s Tark tab group by its tab_id (from open_tab or list_tabs), WITHOUT reloading it. Your next tools will act on that tab.',
    inputSchema: {
      type: 'object',
      properties: {
        tab_id: { type: 'integer', minimum: 1, description: 'The numeric tab ID to switch to (from open_tab or list_tabs)' },
        reason: { type: 'string', description: REASON_TEXT }
      },
      required: ['tab_id', 'reason'],
      additionalProperties: false
    }
  },
  {
    name: 'close_tab',
    description: 'Close a temporary tab in this task\'s Tark tab group when you are done checking it, and switch back to the main working tab (or another open tab in the group). You cannot close the main working tab.',
    inputSchema: {
      type: 'object',
      properties: {
        tab_id: { type: 'integer', minimum: 1, description: 'The tab ID to close. Leave it out to close the current active tab (if it is not the main tab).' },
        reason: { type: 'string', description: REASON_TEXT }
      },
      required: ['reason'],
      additionalProperties: false
    }
  },
  {
    name: 'wait',
    description: 'Wait for page to load, element to appear, or action to complete (1-30 seconds).',
    inputSchema: { 
      type: 'object', 
      properties: { 
        amount: { type: 'number', minimum: 1, maximum: 30 },
        reason: { type: 'string', description: REASON_TEXT }
      }, 
      required: ['amount', 'reason'],
      additionalProperties: false 
    }
  },
  {
    name: 'go_back',
    description: 'Go back in browser history.',
    inputSchema: { type: 'object', properties: { reason: { type: 'string', description: REASON_TEXT } }, required: ['reason'], additionalProperties: false }
  },
  {
    name: 'go_forward',
    description: 'Go forward in browser history.',
    inputSchema: { type: 'object', properties: { reason: { type: 'string', description: REASON_TEXT } }, required: ['reason'], additionalProperties: false }
  },

  {
    name: 'web_search',
    description: 'Search the web from the background, WITHOUT touching the user\'s tab (the tab stays where it is). Returns up to 8 results, each a title, its URL and a snippet. Use it to find the official source of a fact (a download URL, a version, a command) before you write it. Snippets can be old or wrong: read the page itself with fetch_url before you rely on it.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What to search for, as you would type it into a search engine' },
        max_results: { type: 'integer', minimum: 1, maximum: 8, description: 'How many results to return (default 6)' },
        reason: { type: 'string', description: REASON_TEXT }
      },
      required: ['query', 'reason'],
      additionalProperties: false
    }
  },
  {
    name: 'fetch_url',
    description: 'Read one web address from the background, WITHOUT touching the user\'s tab, and without the user\'s cookies or logins. Works for web pages (as text), JSON APIs, raw files and scripts (for example an install.sh or a GitHub releases API URL). A long text comes in parts: the result says "part i of M"; read more with part. Give query to get only the lines that contain one of its words (for example "linux amd64"). Redirects are followed and the final URL is reported.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', pattern: '^https?://', description: 'The full http:// or https:// address to read' },
        part: { type: 'integer', minimum: 1, description: 'Which part to read, 1 for the start (the default)' },
        query: { type: 'string', description: 'Only the lines that contain one of these words' },
        reason: { type: 'string', description: REASON_TEXT }
      },
      required: ['url', 'reason'],
      additionalProperties: false
    }
  },

  {
    name: 'save_data',
    description: 'Save records you found (for example one per item of a list: {"name": ..., "date": ..., "url": ...}) to the run\'s collected data. Saved records are kept for the whole run, whatever is read later, and every round shows how many you have. Save as soon as you read them; finish can write them into a file with records_file.',
    inputSchema: {
      type: 'object',
      properties: {
        records: {
          type: 'array',
          items: { type: 'object' },
          description: 'The records, each an object with the same fields. Copy values exactly as the page shows them.'
        },
        reason: { type: 'string', description: REASON_TEXT }
      },
      required: ['records', 'reason'],
      additionalProperties: false
    }
  },

  {
    name: 'finish',
    description: 'End the task with a final answer for the user. Call it when the task is done, and also when you cannot go on: then say in the answer what worked, what did not, and why.',
    inputSchema: {
      type: 'object',
      properties: {
        answer: { type: 'string', description: 'Complete answer addressing the user\'s task' },
        outcome: {
          type: 'string',
          enum: ['done', 'partial', 'blocked'],
          description: 'How the task went, said honestly. "done": you did what the user asked. "partial": you did only part of it, or your answer is a guess you could not check. "blocked": you could not do it (a button that does nothing, a login, a bot check, an error you could not get past).'
        },
        table: { type: 'object', description: 'A table to show alongside the answer, for quick comparison of prices, sites, or any rows the model found. Shape: {"columns": ["Header"], "rows": [["cell", "..."]]}, every cell a string.' },
        records_file: { type: 'string', description: 'When the user asks for a file of the data: a file name ending in .json or .csv. The records saved with save_data are written into it, and the user gets it as a download.' },
        files: {
          type: 'array',
          description: 'Small files you write yourself (at most 3, 20 KB in all), for the user to download. For collected records use records_file instead.',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', description: 'The file name, for example notes.md or data.json' },
              content: { type: 'string', description: 'The whole content of the file' }
            },
            required: ['name', 'content'],
            additionalProperties: false
          }
        }
      },
      required: ['answer', 'outcome'],
      additionalProperties: false
    }
  }
];

export const RESEARCH_TOOL_NAMES: ReadonlySet<string> = new Set(['web_search', 'fetch_url']);

export function offeredToolDefs({ research, vision }: { research: boolean; vision: boolean }): Array<ToolDef> {
  return TARK_TOOLS.filter((tool) => (research || !RESEARCH_TOOL_NAMES.has(tool.name)) && (vision || tool.name !== 'take_screenshot'));
}

export const TOOL_NAMES = TARK_TOOLS.map(t => t.name);
export const TOOL_MAP = new Map(TARK_TOOLS.map(t => [t.name, t]));