/**
 * routerRig - the background router (the service worker's message and port handling) loaded in Node
 * over fakeChrome, with a fake model injected through runtimeRegistry.
 *
 * About 16 router tests (backgroundFreshOnOpen, backgroundTabAdoption, sessionIsolation ...) each
 * build a hand-written `global.chrome` of 60 to 190 lines, capture the listeners by hand and import
 * the router once per file. This rig replaces that: fakeChrome is the chrome (it has the real call
 * shapes, so a test cannot pass on a lazy mock), `connect()` opens a side panel port, `send()` is a
 * side panel sendMessage round trip, `clickIcon()` is the toolbar click, and the model is injected,
 * so a test can drive a real task through the router without the network.
 *
 * Example:
 *   import { routerRig } from './helpers/routerRig.ts';
 *   import { act, shopPages, shopPlan } from './helpers/shopPages.ts';
 *
 *   const rig = await routerRig({ tabs: [{ id: 100, url: 'https://shop.test/items' }], pages: shopPages(),
 *     llm: { plan: [shopPlan()], policy: [act.finish('done')] } });
 *   t.after(rig.cleanup);
 *   const panel = rig.connect(100);                       // the side panel of tab 100 connects
 *   await rig.startTask(100, 'Find the price');           // START_TASK through the router, autoApprove true
 *   await rig.waitForStatus(100, 'idle');                 // the run is over
 *   panel.lastState().history;                            // what the panel was shown
 *
 * THE ROUTER PATH. ROUTER_MODULE below is the ONE place that names the router file. Stage 5c moves it
 * to src/background/background.ts: change that line and every test that uses this rig follows.
 *
 * One router per rig. Each rig imports the router again with a cache-busting query, so it gets its own
 * `sessions` map and registers its listeners on ITS fakeChrome (the listeners of an earlier rig are on
 * a killed chrome and never run). What is shared by all rigs in a process, because the router imports
 * them as singletons, is Logger, Storage and runtimeRegistry. The rig therefore leaves no run behind
 * (cleanup stops every session it knows, which also stops the router's keepalive interval and the
 * pause timer of the runner) and puts runtimeRegistry back as it found it.
 *
 * The model. The router creates its AgentRunner itself, the first time a panel connects, the icon is
 * clicked or a message names a tab, so a test cannot hand it a port. The MCP client does not talk to
 * a port at all: it calls the provider over HTTP (callProviderWithTools), so the rig answers THAT.
 * The rig installs a fetch in place of the real one for the time of the test, and every request the
 * client makes is answered with the next scripted tool call, as a provider answers a tool-calling
 * round. The wire format is the provider's own (OpenAI-shaped tool_calls), so the test exercises the
 * real request the extension would send.
 *
 * The rig's runtime.llm is still the port of rig.llm, injected through runtimeRegistry.set, so a
 * model call that does not go over HTTP would show up there. Every model call goes over HTTP.
 *
 * What the rig cannot see: the router keeps its sessions (and so the AgentRunner objects) in a module
 * variable. A test reads a run through the router like the panel does: panel.lastState() (the pushed
 * STATE_UPDATE), state(tabId) (GET_AGENT_STATE), or the fake chrome (fc.callsTo, fc.tabs).
 */

import { existsSync } from 'node:fs';
import { fakeChrome } from './fakeChrome.ts';
import type { FakeChrome, FakeChromeOptions, FakePort, TabInit } from './fakeChrome.ts';
import { createFakeStorage } from './fakeStorageSession.ts';
import type { FakeStorage } from './fakeStorageSession.ts';
import { fakeDom } from './fakeDom.ts';
import type { FakeDom, PageSpec } from './fakeDom.ts';
import { fakeLlm } from './fakeLlm.ts';
import type { FakeLlm, ReplyEntry } from './fakeLlm.ts';
import { runtimeRegistry } from '../../src/background/runner/runtimeRegistry.ts';
import type { LlmPort, RunRuntime } from '../../src/background/runner/runtimeRegistry.ts';
import type { AgentRunnerState } from '../../src/background/runner/AgentRunner.ts';
import { isJsonObject } from '../../src/shared/json.ts';
import type { JsonObject, JsonValue } from '../../src/shared/json.ts';

/** The router module, relative to the repository root. */
export const ROUTER_MODULE = 'src/background/background.ts';

const ROUTER_URL = new URL(`../../${ROUTER_MODULE}`, import.meta.url);

let loads = 0;

/**
 * One scripted reply as the provider answers a tool-calling round.
 *
 * The rig's script is written in the old graph vocabulary: a JSON object with an "action" field
 * ("click", "finish", "scroll", ...). The MCP client speaks in TOOLS: "click" with an element_id,
 * "finish" with an answer, "read_page" and so on. This maps one onto the other, so a test can
 * keep writing the replies it always wrote.
 *
 * A reply that is not an action object at all (plain text) becomes the model's text, which the
 * client takes as the final answer of the run.
 */
interface ToolCallSpec {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

interface ChatCompletionMessage {
  role: 'assistant';
  content: string;
  tool_calls?: Array<ToolCallSpec>;
}

interface ChatCompletionChoice {
  index: number;
  message: ChatCompletionMessage;
  finish_reason: 'stop' | 'tool_calls';
}

interface ChatCompletionReply {
  choices: Array<ChatCompletionChoice>;
}

const TOOL_NAME_OF = new Map<string, string>([
  ['click', 'click'],
  ['type', 'type'],
  ['scroll', 'scroll'],
  ['navigate', 'navigate'],
  ['go_back', 'go_back'],
  ['goForward', 'go_forward'],
  ['wait', 'wait'],
  ['read_page_text', 'read_page'],
  ['finish', 'finish'],
  ['update_plan', 'update_plan'],
  ['read_page', 'read_page'],
  ['get_page_elements', 'get_page_elements'],
  ['find', 'find'],
  ['find_element', 'find'],
]);

function isJsonValueLike(value: unknown): value is JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJsonValueLike);
  if (isJsonObject(value)) return Object.values(value).every((v) => v === undefined || isJsonValueLike(v));
  return false;
}

function toToolCallReply(text: string): ChatCompletionReply {
  let parsed: JsonObject | null = null;
  try {
    const raw: unknown = JSON.parse(text);
    if (isJsonObject(raw)) parsed = raw;
  } catch {
    parsed = null;
  }
  if (!parsed) {
    return { choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }] };
  }

  // A plan reply has no "action" field: it carries the sites of the plan. The tools name that
  // update_plan, with a flat list of steps.
  if (parsed.action === undefined && Array.isArray(parsed.sites)) {
    const steps = parsed.sites.map((site) =>
      isJsonObject(site) ? String(site.goal ?? site.name ?? 'Do the task') : 'Do the task'
    );
    return {
      choices: [{
        index: 0,
        message: {
          role: 'assistant',
          content: '',
          tool_calls: [{ id: 'call_update_plan_1', type: 'function', function: { name: 'update_plan', arguments: JSON.stringify({ plan: steps }) } }],
        },
        finish_reason: 'tool_calls',
      }],
    };
  }

  const action = String(parsed.action ?? '');
  const args: JsonObject = { ...parsed };
  delete args.action;

  const name = TOOL_NAME_OF.get(action);
  if (!name) {
    // An action the tools do not have: the run ends with the text of the reply, so a test that
    // scripts an unknown action sees it instead of a silent hang.
    return { choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }] };
  }

  // The tools name their fields differently in a few places.
  if (name === 'go_back' || name === 'go_forward') {
    if (parsed.reason !== undefined) args.reason = parsed.reason;
  }
  if (name === 'find' && parsed.query === undefined) {
    const query = parsed.text ?? parsed.reason;
    if (query !== undefined) args.query = String(query);
  }
  if (name === 'update_plan' && parsed.plan === undefined) {
    args.plan = parsed.steps ?? [];
  }
  if (name === 'finish' && parsed.answer === undefined) {
    args.answer = parsed.summary ?? '';
  }
  // The finish tool requires how the run went; the old action shape never said it.
  if (name === 'finish' && parsed.outcome === undefined) {
    args.outcome = 'done';
  }
  if (name === 'wait' && parsed.amount === undefined) {
    args.amount = 1;
  }

  return {
    choices: [{
      index: 0,
      message: {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: `call_${name}_1`, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
      },
      finish_reason: 'tool_calls',
    }],
  };
}

export interface RouterAgentState extends AgentRunnerState {
  logs?: Array<JsonValue>;
}

export interface RouterActionResponse extends Partial<RouterAgentState> {
  success?: boolean;
  error?: string;
  tabId?: number;
  tabUrl?: string;
  tabTitle?: string;
  data?: JsonValue;
}

export interface RouterSendMessage extends JsonObject {
  action: string;
  tabId?: number | null;
  payload?: JsonObject;
}

export interface HttpCallRecord {
  url: string;
  body: JsonValue;
}

export type SelfEventListener = (event: JsonObject) => void;

export interface RouterRigOptions {
  /** The tabs that exist at the start. Default: one tab, id 100, https://example.com/a, window 1. */
  tabs?: Array<TabInit>;
  /** Merged over the stored agent_settings. Default: a test model on openrouter. */
  settings?: JsonObject;
  /** Share a store between rigs (a restarted worker), or seed it. Default: a new one. */
  store?: FakeStorage;
  /** Pages for a fake content script on every initial tab (fakeDom). Without them no tab answers content script messages. */
  pages?: Array<PageSpec>;
  /** The model of every session: a fakeLlm, or the ordered queues of one (plan, policy, reflect). Default: a new empty fakeLlm. */
  llm?: FakeLlm | { plan?: Array<ReplyEntry>; policy?: Array<ReplyEntry>; reflect?: Array<ReplyEntry> };
  /** More chrome.* namespaces, merged over the defaults (tabs, tabGroups, storage, runtime, sidePanel, alarms, declarativeNetRequest, action, dom). */
  chrome?: Partial<FakeChromeOptions>;
}

/** A side panel that is connected to the router. */
export interface Panel {
  readonly tabId: number;
  readonly port: FakePort;
  /** Everything the router pushed to this panel, in order. */
  readonly received: Array<JsonValue | undefined>;
  /** The payload of the last STATE_UPDATE (the last message overall is not always one: LOG_ENTRY is pushed too). */
  lastState(): RouterAgentState | undefined;
  /** The payloads of all STATE_UPDATEs. */
  states(): Array<RouterAgentState>;
  disconnect(): void;
}

export interface RouterRig {
  readonly fc: FakeChrome;
  readonly store: FakeStorage;
  readonly llm: FakeLlm;
  /** The fake content script of the tabs, when `pages` was given. */
  readonly site: FakeDom | undefined;
  /** The router module as imported (everything it exports; the router exports nothing today). */
  readonly module: object;
  /** Every request the model fetch got, in order, with its parsed body (what the extension really sent). */
  readonly httpCalls: Array<HttpCallRecord>;

  /** A side panel sendMessage round trip: the response of the router. */
  send(message: RouterSendMessage, sender?: JsonObject): Promise<RouterActionResponse>;
  /** The side panel of a tab connects (port name tark_sidepanel[_fresh]:<tabId>) and the router's first push is awaited. */
  connect(tabId: number, options?: { fresh?: boolean }): Promise<Panel>;
  /** The toolbar icon is clicked on a tab (default: the first tab). */
  clickIcon(tab?: TabInit): Promise<void>;
  /** START_TASK through the router, and wait until the run has begun. autoApprove defaults to true here; the router also defaults it to true now, so the plan approves itself (pass autoApprove:false in the payload to hold at the plan). */
  startTask(tabId: number, prompt: string, payload?: JsonObject): Promise<RouterActionResponse>;
  /** GET_AGENT_STATE for a tab: the state the router reports. */
  state(tabId: number): Promise<RouterAgentState>;
  /** Poll GET_AGENT_STATE (no timer: one event loop turn between polls) until the status is one of `status`. Returns that state. Call it after startTask(), which returns once the run has begun; a status read straight after START_TASK can still be the old idle. */
  waitForStatus(tabId: number, status: string | Array<string>, options?: { maxPolls?: number }): Promise<RouterAgentState>;
  /** Use this model for the runner of one tab (also for a runner that already exists). */
  useLlm(tabId: number, port: LlmPort): void;
  /** The runtime the runner of a tab registered, when it exists. */
  runtime(tabId: number): RunRuntime | undefined;
  /** What the router registered with self.addEventListener (error, unhandledrejection), and a way to fire one. */
  readonly selfListeners: Map<string, Array<SelfEventListener>>;
  dispatchSelf(type: string, event: JsonObject): void;
  /** Wait until the fake chrome has nothing queued, and a few event loop turns for the router's own promises. */
  settle(): Promise<void>;
  /** Throws when fakeChrome, the fake page or the fake model met a test mistake. */
  assertClean(): void;
  /** Stops every run the router has, puts the globals and runtimeRegistry back. Use t.after(rig.cleanup). */
  cleanup(): Promise<void>;
}

function isRouterAgentState(value: unknown): value is RouterAgentState {
  return (
    isJsonObject(value) &&
    typeof value.status === 'string' &&
    typeof value.stepCount === 'number' &&
    typeof value.task === 'string' &&
    Array.isArray(value.history) &&
    Array.isArray(value.planSteps) &&
    typeof value.currentPhase === 'string' &&
    typeof value.stateVersion === 'number' &&
    typeof value.bootId === 'string' &&
    typeof value.chatId === 'string'
  );
}

function isRouterActionResponse(value: unknown): value is RouterActionResponse {
  return isJsonObject(value);
}

export async function routerRig(options: RouterRigOptions = {}): Promise<RouterRig> {
  if (!existsSync(ROUTER_URL)) throw new Error(`routerRig: ROUTER_MODULE "${ROUTER_MODULE}" does not exist - fix the constant at the top of tests/helpers/routerRig.ts`);

  const store = options.store ?? createFakeStorage();
  const settingsKey = 'agent_settings';
  if ((await store.connect().local.get(settingsKey))[settingsKey] === undefined) {
    await store.connect().local.set({
      [settingsKey]: { provider: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', model: 'test-model', apiKey: 'test-key', maxSteps: 20, actionDelayMs: 1, ...options.settings },
    });
  }

  const llm = options.llm && 'port' in options.llm ? options.llm : fakeLlm();
  const queues = options.llm && !('port' in options.llm) ? options.llm : {};
  // The MCP loop is ONE sequence of tool calls, so the queues of the old graph (plan, policy,
  // reflect) are read as one script, in that order. A test that scripts a plan and a policy keeps
  // writing both; the plan reply is translated into an update_plan tool call.
  const flatScript: Array<ReplyEntry> = [
    ...(queues.plan ?? []),
    ...(queues.policy ?? []),
    ...(queues.reflect ?? []),
  ];
  const defaultPort: LlmPort = llm.port({ queues: { mcp: flatScript } });
  const portByTab = new Map<number, LlmPort>();

  const initialTabs = options.tabs ?? [{ id: 100, url: 'https://example.com/a', windowId: 1, active: true }];
  const site = options.pages ? fakeDom({ pages: options.pages }) : undefined;
  const fc = fakeChrome({
    tabs: { list: initialTabs },
    tabGroups: true,
    storage: store,
    runtime: true,
    sidePanel: true,
    alarms: true,
    scripting: { executeScript: [{ result: { width: 1280, height: 720, devicePixelRatio: 1, scrollX: 0, scrollY: 0, scale: 1 } }] },
    declarativeNetRequest: true,
    action: true,
    dom: true,
    ...options.chrome,
  });
  if (site) {
    for (const tab of initialTabs) if (typeof tab.id === 'number') site.attach(fc, tab.id);
    if ('tabs' in fc.chrome) {
      fc.chrome.tabs.onCreated.addListener((tab) => {
        if (typeof tab.id === 'number') site.attach(fc, tab.id);
      });
    }
  }
  const selfListeners = new Map<string, Array<SelfEventListener>>();
  const fakeSelf = {
    addEventListener: (type: string, listener: SelfEventListener) => {
      selfListeners.set(type, [...(selfListeners.get(type) ?? []), listener]);
    },
  };
  const previousSelfDesc = Object.getOwnPropertyDescriptor(globalThis, 'self');
  Object.defineProperty(globalThis, 'self', {
    value: fakeSelf,
    writable: true,
    configurable: true,
    enumerable: true,
  });
  const restoreChrome = fc.install();

  // The model: every runtime a runner registers gets the rig's port.
  const originalSet = runtimeRegistry.set.bind(runtimeRegistry);
  const knownTabs = new Set<number>(initialTabs.flatMap((tab) => (typeof tab.id === 'number' ? [tab.id] : [])));
  runtimeRegistry.set = (rt: RunRuntime) => {
    rt.llm = portByTab.get(rt.ownerTabId) ?? defaultPort;
    knownTabs.add(rt.ownerTabId);
    originalSet(rt);
  };

  // The model over the wire. The MCP client calls the provider with fetch, so the rig puts a fetch
  // in its place and answers every request with the next scripted reply, as a provider answers a
  // tool-calling round. The replies come from the SAME fakeLlm the port uses, so the script is
  // written once and rig.llm.assertDrained() still means "the model was asked exactly as often as
  // the test expected". The reply of the rig is a JSON action string (the old graph vocabulary),
  // so it is translated here into the MCP tool call the client expects.
  const httpCalls: Array<HttpCallRecord> = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const raw = typeof init?.body === 'string' ? init.body : '';
    let body: JsonValue = null;
    try {
      if (raw) {
        const parsed: unknown = JSON.parse(raw);
        body = isJsonValueLike(parsed) ? parsed : raw;
      }
    } catch {
      body = raw;
    }
    httpCalls.push({ url, body });

    // The port answers with the next reply of the queue, and records the call. A scripted error is
    // a failed request, the way a provider that answers with an error status does.
    let text: string;
    try {
      const reply = await defaultPort.complete({
        node: 'mcp',
        role: 'policy',
        system: '',
        messages: [],
        schema: null,
        signal: new AbortController().signal,
      });
      text = reply.text;
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'the model failed';
      return new Response(JSON.stringify({ error: { message } }), { status: 500, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify(toToolCallReply(text)), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  let restored = false;
  const restore = () => {
    if (restored) return;
    restored = true;
    runtimeRegistry.set = originalSet;
    globalThis.fetch = realFetch;
    restoreChrome();
    if (previousSelfDesc) Object.defineProperty(globalThis, 'self', previousSelfDesc);
    else Reflect.deleteProperty(globalThis, 'self');
  };

  let module: object;
  try {
    const imported: unknown = await import(`${ROUTER_URL.href}?routerRig=${++loads}`);
    if (typeof imported !== 'object' || imported === null) {
      throw new Error('routerRig: router module did not evaluate to an object');
    }
    module = imported;
  } catch (error) {
    restore();
    throw error;
  }

  const turns = async (count: number) => {
    for (let i = 0; i < count; i++) await new Promise((resolve) => { setImmediate(resolve); });
  };
  const settle = async () => {
    await fc.settle();
    await turns(3);
    await fc.settle();
  };

  const send: RouterRig['send'] = async (message, sender) => {
    const reply = await fc.runtime.send(message, sender);
    if (!isRouterActionResponse(reply)) {
      throw new Error(`routerRig: unexpected response to ${message.action}`);
    }
    return reply;
  };
  const panels: Array<Panel> = [];

  const rig: RouterRig = {
    fc,
    store,
    llm,
    site,
    module,
    httpCalls,

    send,
    connect: async (tabId, connectOptions = {}) => {
      knownTabs.add(tabId);
      const port = fc.runtime.connect({ name: `${connectOptions.fresh ? 'tark_sidepanel_fresh' : 'tark_sidepanel'}:${tabId}` });
      const states = (): Array<RouterAgentState> => {
        const list: Array<RouterAgentState> = [];
        for (const msg of port.received) {
          if (isJsonObject(msg) && msg.type === 'STATE_UPDATE' && isRouterAgentState(msg.payload)) {
            list.push(msg.payload);
          }
        }
        return list;
      };
      const panel: Panel = {
        tabId,
        port,
        received: port.received,
        lastState: () => states().at(-1),
        states,
        disconnect: () => port.disconnect(),
      };
      panels.push(panel);
      // The router answers a connect with the state after its session has restored, so wait for that first push.
      for (let polls = 0; polls < 10_000 && states().length === 0; polls++) await turns(1);
      await settle();
      return panel;
    },
    clickIcon: async (tab) => {
      fc.action.click(tab);
      await settle();
    },
    startTask: async (tabId, prompt, payload = {}) => {
      knownTabs.add(tabId);
      const response = await send({ action: 'START_TASK', tabId, payload: { prompt, autoApprove: true, ...payload } });
      if (response.success) {
        // The router answers before the run has begun (it does not await startTask), so the status is still the old
        // 'idle' for a few turns. The runner sets the task and 'running' in one synchronous block, so once the task
        // shows, any status read is a real one and waitForStatus() cannot return too early.
        for (let polls = 0; polls < 50_000; polls++) {
          if ((await rig.state(tabId)).task === prompt.trim()) break;
          await turns(1);
        }
      }
      await settle();
      return response;
    },
    state: async (tabId) => {
      knownTabs.add(tabId);
      const reply = await fc.runtime.send({ action: 'GET_AGENT_STATE', tabId });
      if (!isRouterAgentState(reply)) {
        throw new Error(`routerRig: GET_AGENT_STATE for tab ${tabId} did not return a RouterAgentState`);
      }
      return reply;
    },
    waitForStatus: async (tabId, status, waitOptions = {}) => {
      const wanted = Array.isArray(status) ? status : [status];
      const maxPolls = waitOptions.maxPolls ?? 50_000;
      for (let polls = 0; polls < maxPolls; polls++) {
        const state = await rig.state(tabId);
        if (wanted.includes(state.status)) {
          await settle();
          return state;
        }
        await turns(1);
      }
      throw new Error(`routerRig: tab ${tabId} never reached status ${wanted.join(' or ')} (last: ${String((await rig.state(tabId)).status)})`);
    },
    useLlm: (tabId, port) => {
      portByTab.set(tabId, port);
      const rt = runtimeRegistry.get(String(tabId));
      if (rt) rt.llm = port;
    },
    runtime: (tabId) => runtimeRegistry.get(String(tabId)),
    selfListeners,
    dispatchSelf: (type, event) => {
      for (const listener of selfListeners.get(type) ?? []) listener(event);
    },
    settle,
    assertClean: () => {
      fc.assertClean();
      site?.assertClean();
      llm.assertClean();
    },
    cleanup: async () => {
      // STOP_TASK for every tab that has a runner: a running or paused run is aborted, which also ends the router's keepalive interval and the runner's pause timer.
      for (const tabId of knownTabs) {
        if (!runtimeRegistry.get(String(tabId))) continue;
        try {
          await send({ action: 'STOP_TASK', tabId });
        } catch {
          // The listener is gone or the chrome was killed by the test: nothing left to stop.
        }
      }
      await settle();
      for (const panel of panels) {
        try {
          panel.disconnect();
        } catch {
          // Already closed.
        }
      }
      for (const tabId of knownTabs) runtimeRegistry.delete(String(tabId));
      restore();
      fc.kill();
    },
  };
  return rig;
}
