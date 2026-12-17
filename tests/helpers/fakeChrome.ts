/**
 * fakeChrome - one composable fake of the chrome.* surface, for Node tests.
 *
 * Declare only what a test needs. Everything else THROWS when the code under test touches it, with
 * a message that says how to declare it, so a missing API can never give a false green. (Each
 * such throw is also kept in fc.violations, in case the code under test swallows exceptions.)
 *
 * Example:
 *   import { fakeChrome } from './helpers/fakeChrome.ts';
 *   import { createFakeStorage } from './helpers/fakeStorageSession.ts';
 *
 *   const store = createFakeStorage();               // shared: a restarted worker gets the same store
 *   const fc = fakeChrome({
 *     tabs: { list: [{ id: 101, url: 'https://example.com/', windowId: 1 }] },
 *     tabGroups: true,
 *     storage: store,
 *     runtime: true,
 *     dom: { 101: { GET_DOM_SNAPSHOT: { success: true, data: { title: 'T', elements: [] } } } },
 *     debugger: { commands: { 'Page.captureScreenshot': { data: 'AAAA' } } },
 *   });
 *   globalThis.chrome = fc.chrome;                    // or: const restore = fc.install();
 *   await import('../src/background/background.ts');
 *   fc.tabs.add({ id: 300, openerTabId: 101 });       // the user opens a tab: state + tabs.onCreated
 *   await fc.runtime.send({ action: 'START_TASK' });  // a side panel sendMessage round trip
 *   fc.callsTo('tabs.group');                         // [{ api: 'tabs.group', args: [...] }]
 *   fc.chrome.tabs.captureVisibleTab;                 // throws: ... was not declared for this test - add it to
 *                                                     //   fakeChrome({ tabs: { methods: { captureVisibleTab: ... } } })
 *
 * Declaring a namespace gives its built-in behaviours (in-memory, with events, both call styles):
 *   tabs, tabGroups (+ tabs.group/ungroup), windows, storage (local + session + onChanged),
 *   runtime, sidePanel, scripting, debugger, alarms, declarativeNetRequest, action.
 *   `dom` is not a chrome.* API: it is the CONTENT-SCRIPT side, i.e. per-tab message handlers that
 *   answer chrome.tabs.sendMessage. There is no fake DOM here.
 *   chrome.runtime always exists with just id and lastError; the rest of runtime needs runtime: true.
 *   `sidePanel: false` means "this browser has no such API": chrome.sidePanel is undefined (no throw).
 *   `'sidePanel' in chrome` never throws: it says whether the namespace is declared.
 *
 * Timing: events and callbacks arrive a moment after the call that caused them, like Chrome.
 *   `await fc.settle()` before you assert on them. Actions you do through the handles (fc.tabs.add,
 *   fc.alarms.fire, fc.fire(...)) call the listeners at once.
 *
 * Worker restart: fc.kill() the old one (its queued work never runs, its ports disconnect), then
 *   make a NEW fakeChrome({ storage: sameStore, ... }). Storage data survives; listeners, the call
 *   log, tabs and alarms belong to each fake, so the test declares them again.
 *
 * Scripted results (scripting.executeScript, debugger commands, dom handlers, methods: {...}):
 *   a value      returned on every call (JSON-cloned for messages, CDP and script results)
 *   an Error     the call fails: rejected promise, or lastError inside the callback
 *   an array     one entry per call, in order. When it runs out, the call THROWS a clear error
 *   a function   called with the call's arguments; returns a value or an Error (or a promise of one)
 *   A function that throws is a bug in the test: the throw reaches the caller untouched.
 *
 * What is a Chrome failure and what is a test mistake:
 *   Failures Chrome itself would report (no tab with that id, quota exceeded, no receiving end, an
 *   Error you scripted) reject the promise or set chrome.runtime.lastError in the callback.
 *   Test mistakes (undeclared API, unscripted call, exhausted script, unknown option) throw
 *   synchronously.
 */

import { ChromeError, FakeEvent, FakeStorage, Host, asyncApi, jsonCloneObject, snapshot, snapshotValue, syncApi } from './fakeStorageSession.ts';
import type { Call, EventListenerResult, FakeStorageOptions, StorageAreaLike, StorageChanges } from './fakeStorageSession.ts';
import type { DomMessageResponse } from './fakeDom.ts';
import { isJsonObject } from '../../src/shared/json.ts';
import type { JsonObject, JsonValue } from '../../src/shared/json.ts';

// ---------------------------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------------------------

export type ScriptedAtom = JsonValue | Error | DomMessageResponse | undefined;
export type ScriptedValue = ScriptedAtom | Promise<ScriptedAtom>;
export type ScriptedFn = (...args: Array<unknown>) => ScriptedValue;
export type ScriptedEntry = ScriptedValue | ScriptedFn;
/** A scripted result: a value, an Error, an array of those (one per call) or a function. */
export type Scripted = ScriptedEntry | Array<ScriptedEntry>;

export interface ScriptedMap {
  [key: string]: Scripted;
}

export interface TabMutedInfo {
  muted: boolean;
  reason: string;
}

export interface Tab {
  id: number;
  index: number;
  windowId: number;
  groupId: number;
  active: boolean;
  highlighted: boolean;
  pinned: boolean;
  incognito: boolean;
  discarded: boolean;
  autoDiscardable: boolean;
  audible: boolean;
  status: string;
  url: string;
  title: string;
  pendingUrl?: string;
  openerTabId?: number;
  mutedInfo?: TabMutedInfo;
}
export type TabInit = Partial<Tab>;

export interface TabChangeInfo {
  status?: string;
  url?: string;
  title?: string;
  groupId?: number;
  pinned?: boolean;
  autoDiscardable?: boolean;
  mutedInfo?: TabMutedInfo;
}

export interface WindowState {
  id: number;
  focused: boolean;
  type: string;
  state: string;
  incognito: boolean;
  alwaysOnTop: boolean;
  left: number;
  top: number;
  width: number;
  height: number;
}
export type WindowInit = Partial<WindowState>;

export interface WindowView extends WindowState {
  tabs?: Array<Tab>;
}

export interface GroupState {
  id: number;
  windowId: number;
  title: string;
  color: string;
  collapsed: boolean;
}
export type GroupInit = Partial<GroupState>;

export interface DnrRule {
  id: number;
  [key: string]: JsonValue | undefined;
}

export interface SidePanelTabOptions {
  enabled: boolean;
  path?: string;
}

export interface SidePanelBehavior {
  openPanelOnActionClick: boolean;
}

export interface SidePanelOpenCall {
  tabId?: number;
  windowId?: number;
}

export interface AlarmState {
  name: string;
  scheduledTime: number;
  periodInMinutes?: number;
}

/** Options every namespace accepts. */
export interface Extras {
  /** Extra or replacement methods: { captureVisibleTab: 'data:image/png;base64,AAAA' } (a value, an Error, an array or a function). */
  methods?: ScriptedMap;
  /** Extra events, e.g. ['onMoved']. Fire them with fc.fire('tabs.onMoved', ...). */
  events?: Array<string>;
}
export interface TabsOptions extends Extras {
  /** Tabs that exist at the start: any Chrome Tab fields, the rest gets Chrome-like defaults. */
  list?: Array<TabInit>;
  /** 'instant' (default): a navigation finishes by itself (status loading, then complete). 'manual': it stays loading until fc.tabs.completeLoad(id). */
  navigation?: 'instant' | 'manual';
}
export interface TabGroupsOptions extends Extras {
  list?: Array<GroupInit>;
}
export interface WindowsOptions extends Extras {
  list?: Array<WindowInit>;
}
export interface RuntimeOptions extends Extras {
  /** Extension id. Default: 32 letters, like a real one. */
  id?: string;
  manifest?: JsonObject;
  platform?: JsonObject;
  /** Answers to chrome.runtime.sendMessage calls made BY the code under test. Default: no receiving end. */
  sendMessage?: Scripted;
}
export interface SidePanelOptions extends Extras {
  /** Outcomes of chrome.sidePanel.open: an Error refuses, anything else lets it open. Default: it opens. */
  open?: Scripted;
}
export interface ScriptingOptions extends Extras {
  /** Results of chrome.scripting.executeScript. A plain value becomes [{ frameId: 0, result: value }]; an array entry is the full results array. */
  executeScript?: Scripted;
}
export interface DebuggerOptions extends Extras {
  /** Outcomes of chrome.debugger.attach: an Error refuses (e.g. new Error('Cannot attach to this target.')), anything else lets it attach. */
  attach?: Scripted;
  /** CDP results per method. A function gets (params, target). */
  commands?: ScriptedMap;
  /** Fallback for CDP methods without an entry in commands. A function gets (method, params, target). */
  sendCommand?: Scripted;
}
export type AlarmsOptions = Extras;
export interface DnrOptions extends Extras {
  dynamicRules?: Array<DnrRule>;
  sessionRules?: Array<DnrRule>;
}
export type ActionOptions = Extras;

/** Per-tab content-script handlers: a function for every message, or a map from message.action to a scripted result. */
export type DomHandler = ((message: unknown, sender: unknown) => ScriptedValue) | ScriptedMap;

export interface FakeChromeOptions {
  tabs?: TabsOptions | boolean;
  tabGroups?: TabGroupsOptions | boolean;
  windows?: WindowsOptions | boolean;
  storage?: FakeStorage | FakeStorageOptions | boolean;
  runtime?: RuntimeOptions | boolean;
  sidePanel?: SidePanelOptions | boolean;
  scripting?: ScriptingOptions | boolean;
  debugger?: DebuggerOptions | boolean;
  alarms?: AlarmsOptions | boolean;
  declarativeNetRequest?: DnrOptions | boolean;
  action?: ActionOptions | boolean;
  /** Content-script side: { [tabId]: handler }. Needs tabs. */
  dom?: Record<number, DomHandler> | boolean;
}

type Fn = (...args: Array<unknown>) => ScriptedValue;
type How = 'sync' | 'later';

// ---------------------------------------------------------------------------------------------
// Constants and small helpers
// ---------------------------------------------------------------------------------------------

const NEW_TAB_URL = 'chrome://newtab/';
const NO_RECEIVER = 'Could not establish connection. Receiving end does not exist.';
const PORT_CLOSED = 'The message port closed before a response was received.';
const GROUP_COLORS = ['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange'];
/** Keys that tools probe on any object (await, JSON.stringify, assert diffs, test frameworks). They never throw. */
const PROBES = new Set(['then', 'toJSON', 'inspect', 'asymmetricMatch', '$$typeof', 'nodeType', 'tagName', '_isMockFunction', '__esModule']);
const INSPECT = Symbol.for('nodejs.util.inspect.custom');
const NAMESPACES = ['tabs', 'tabGroups', 'windows', 'storage', 'runtime', 'sidePanel', 'scripting', 'debugger', 'alarms', 'declarativeNetRequest', 'action'];

function invalid(api: string, detail = 'No matching signature.'): TypeError {
  return new TypeError(`Error in invocation of ${api}: ${detail}`);
}

function checkKeys(api: string, value: unknown, allowed: ReadonlyArray<string>): JsonObject {
  if (!isJsonObject(value)) throw invalid(api, 'expected an object');
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw invalid(api, `Unexpected property: '${key}'.`);
  }
  return value;
}

function intArg(api: string, value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) throw invalid(api);
  return value;
}

function idList(api: string, value: unknown): Array<number> {
  const list = Array.isArray(value) ? value : [value];
  if (list.length === 0) throw invalid(api, 'at least one id is required.');
  return list.map((id) => intArg(api, id));
}

function globToRegExp(glob: string): RegExp {
  return new RegExp(`^${glob.replaceAll(/[.+?^${}()|[\]\\]/g, String.raw`\$&`).replaceAll('*', '.*')}$`, 's');
}

/** chrome.tabs.query url match patterns: <all_urls> and scheme://host/path with * wildcards. */
function matchesPattern(pattern: string, url: string): boolean {
  if (pattern === '<all_urls>') return /^(https?|file|ftp|wss?):/i.test(url);
  const parts = /^(\*|[a-z-]+):\/\/([^/]*)(\/.*)$/i.exec(pattern);
  if (!parts) throw invalid('tabs.query', `Invalid url pattern '${pattern}'`);
  const [, scheme = '', host = '', path = ''] = parts;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const protocol = parsed.protocol.slice(0, -1);
  if (scheme === '*' ? protocol !== 'http' && protocol !== 'https' : scheme.toLowerCase() !== protocol) return false;
  const hostname = parsed.hostname.toLowerCase();
  const wanted = host.toLowerCase();
  if (wanted !== '*') {
    if (wanted.startsWith('*.')) {
      if (hostname !== wanted.slice(2) && !hostname.endsWith(wanted.slice(1))) return false;
    } else if (hostname !== wanted) return false;
  }
  return globToRegExp(path).test(parsed.pathname + parsed.search);
}

// ---------------------------------------------------------------------------------------------
// Scripted results
// ---------------------------------------------------------------------------------------------

/** Turn a Scripted into a function (see the header comment for the rules). */
function scripted(host: Host, label: string, script: Scripted): Fn {
  if (typeof script === 'function') return script;
  if (Array.isArray(script)) {
    const queue: Array<ScriptedEntry> = [];
    for (const item of script) queue.push(item);
    let calls = 0;
    return (...args: Array<unknown>) => {
      calls++;
      if (queue.length === 0) {
        const size = script.length;
        throw host.violation(
          `fakeChrome: ${label} was called ${calls} times but only ${size} result${size === 1 ? ' was' : 's were'} scripted - add more entries to the array, or use a function`
        );
      }
      const entry = queue.shift();
      return typeof entry === 'function' ? entry(...args) : entry;
    };
  }
  return () => script;
}

/** Like scripted(), for options where an Error refuses and anything else means "go ahead". Handlers must be synchronous. */
function gate(host: Host, label: string, script: Scripted): Fn {
  const next = scripted(host, label, script);
  return (...args: Array<unknown>) => {
    const out = next(...args);
    if (out instanceof Promise) throw host.violation(`fakeChrome: ${label} outcomes must be synchronous (got a promise)`);
    return out instanceof Error ? out : undefined;
  };
}

function isJsonValueLike(value: unknown): value is JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJsonValueLike);
  if (isJsonObject(value)) return Object.values(value).every((v) => v === undefined || isJsonValueLike(v));
  return false;
}

function cloneToJson(value: unknown): JsonValue | undefined {
  if (value === undefined) return undefined;
  const text = JSON.stringify(value);
  if (text === undefined) return undefined;
  const parsed: unknown = JSON.parse(text);
  return isJsonValueLike(parsed) ? parsed : undefined;
}

/** A reply to a message (tabs.sendMessage or runtime.sendMessage): undefined means nobody answered. */
function reply(value: ScriptedValue): ScriptedValue {
  if (value instanceof Error) return value;
  if (value === undefined) return new ChromeError(PORT_CLOSED);
  return cloneToJson(value);
}

function afterwards(value: ScriptedValue, fn: (v: ScriptedValue) => ScriptedValue): ScriptedValue {
  return value instanceof Promise ? value.then((resolved: unknown) => fn(toScriptedValue(resolved))) : fn(value);
}

function isDomMessageLike(value: unknown): value is DomMessageResponse {
  return typeof value === 'object' && value !== null && 'success' in value && typeof value.success === 'boolean';
}

function toScriptedAtom(value: unknown): ScriptedAtom {
  if (value === undefined || value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (value instanceof Error) return value;
  if (typeof value === 'object') {
    if (isDomMessageLike(value)) return value;
    if (isJsonValueLike(value)) return value;
    return cloneToJson(value);
  }
  return undefined;
}

function toScriptedValue(value: unknown): ScriptedValue {
  if (value instanceof Promise) {
    return value.then((resolved: unknown) => toScriptedAtom(resolved));
  }
  return toScriptedAtom(value);
}

// ---------------------------------------------------------------------------------------------
// Ports
// ---------------------------------------------------------------------------------------------

export interface PortPair {
  client: FakePort;
  server: FakePort;
}

export class FakePort {
  name: string;
  /** Set on the end that onConnect listeners get. */
  sender: JsonObject | undefined;
  onMessage: FakeEvent<[JsonValue | undefined, FakePort]>;
  onDisconnect: FakeEvent<[FakePort]>;
  /** Test side: every message that has arrived at this end. */
  received: Array<JsonValue | undefined> = [];
  #host: Host;
  #peer: FakePort | undefined;
  #closed = false;

  constructor(host: Host, name: string, sender?: JsonObject) {
    this.name = name;
    this.sender = sender;
    this.#host = host;
    this.onMessage = new FakeEvent();
    this.onDisconnect = new FakeEvent();
  }

  /** Two connected ends: `client` (what runtime.connect returns) and `server` (what onConnect listeners get). */
  static pair(host: Host, name: string, sender?: JsonObject): PortPair {
    const client = new FakePort(host, name);
    const server = new FakePort(host, name, sender);
    client.#peer = server;
    server.#peer = client;
    return { client, server };
  }

  postMessage(message: unknown): void {
    if (this.#closed) throw new Error('Attempting to use a disconnected port object');
    const copy = cloneToJson(message);
    const peer = this.#peer;
    if (!peer) throw new Error('fakeChrome: port has no peer');
    this.#host.defer(() => {
      peer.received.push(copy);
      peer.onMessage.dispatch(copy, peer);
    });
  }

  disconnect(): void {
    if (this.#closed) return;
    const peer = this.#peer;
    if (!peer) throw new Error('fakeChrome: port has no peer');
    this.#closed = true;
    peer.#closed = true;
    this.#host.defer(() => peer.onDisconnect.dispatch(peer));
  }

  /** The owner of this end died: both ends close and the OTHER end hears onDisconnect right away. */
  sever(): void {
    if (this.#closed) return;
    const peer = this.#peer;
    if (!peer) throw new Error('fakeChrome: port has no peer');
    this.#closed = true;
    peer.#closed = true;
    peer.onDisconnect.dispatch(peer);
  }
}

// ---------------------------------------------------------------------------------------------
// The browser state behind tabs, tabGroups and windows
// ---------------------------------------------------------------------------------------------

interface Effects {
  fire(how: How, path: string, ...args: Array<unknown>): void;
  step(how: How, fn: () => void): void;
}

class World {
  readonly tabs: Array<Tab> = [];
  readonly windows = new Map<number, WindowState>();
  readonly groups = new Map<number, GroupState>();
  focusedWindowId: number | undefined;
  navigation: 'instant' | 'manual' = 'instant';
  #nextTabId = 1000;
  #nextWindowId = 1;
  #nextGroupId = 1;
  #history = new Map<number, { urls: Array<string>; index: number }>();
  #fx: Effects;

  constructor(fx: Effects) {
    this.#fx = fx;
  }

  // ----- lookups

  tab(id: number): Tab | undefined {
    return this.tabs.find((t) => t.id === id);
  }

  mustTab(id: number): Tab {
    const tab = this.tab(id);
    if (!tab) throw new ChromeError(`No tab with id: ${id}.`);
    return tab;
  }

  windowTabs(windowId: number): Array<Tab> {
    return this.tabs.filter((t) => t.windowId === windowId);
  }

  /** Tabs in Chrome's order: window by window, by index. */
  orderedTabs(): Array<Tab> {
    return [...this.windows.keys()].flatMap((id) => this.windowTabs(id));
  }

  mustGroup(id: number): GroupState {
    const group = this.groups.get(id);
    if (!group) throw new ChromeError(`No group with id: ${id}.`);
    return group;
  }

  /** WINDOW_ID_CURRENT (-2) means the focused window. */
  resolveWindow(id: number): WindowState {
    const windowId = id === -2 ? this.focusedWindowId : id;
    const found = windowId === undefined ? undefined : this.windows.get(windowId);
    if (!found) throw new ChromeError(`No window with id: ${id}.`);
    return found;
  }

  activeTab(): Tab | undefined {
    return this.tabs.find((t) => t.active && t.windowId === this.focusedWindowId);
  }

  // ----- windows

  ensureWindow(id: number): WindowState {
    let found = this.windows.get(id);
    if (!found) {
      found = { id, focused: false, type: 'normal', state: 'normal', incognito: false, alwaysOnTop: false, left: 0, top: 0, width: 1280, height: 800 };
      this.windows.set(id, found);
      this.#nextWindowId = Math.max(this.#nextWindowId, id + 1);
      if (this.focusedWindowId === undefined) this.#setFocus(id);
    }
    return found;
  }

  #anyWindowId(): number {
    return this.focusedWindowId ?? this.ensureWindow(this.#nextWindowId).id;
  }

  #setFocus(id: number): void {
    for (const w of this.windows.values()) w.focused = w.id === id;
    this.focusedWindowId = id;
  }

  seedWindow(init: WindowInit): WindowState {
    const id = init.id ?? this.#nextWindowId;
    if (this.windows.has(id)) throw new Error(`fakeChrome: window id ${id} already exists`);
    const found = this.ensureWindow(id);
    const { focused, ...rest } = init;
    Object.assign(found, rest);
    if (focused) this.#setFocus(id);
    return found;
  }

  createWindow(data: JsonObject, how: How): WindowState {
    const id = this.#nextWindowId++;
    const found = this.ensureWindow(id);
    if (typeof data.left === 'number') found.left = data.left;
    if (typeof data.top === 'number') found.top = data.top;
    if (typeof data.width === 'number') found.width = data.width;
    if (typeof data.height === 'number') found.height = data.height;
    if (typeof data.incognito === 'boolean') found.incognito = data.incognito;
    if (typeof data.type === 'string') found.type = data.type;
    if (typeof data.state === 'string') found.state = data.state;
    this.#fx.fire(how, 'windows.onCreated', snapshot(found));
    if (typeof data.tabId === 'number') {
      this.moveToWindow(this.mustTab(data.tabId), id, how);
    } else {
      const urls = data.url === undefined ? [NEW_TAB_URL] : Array.isArray(data.url) ? data.url : [data.url];
      urls.forEach((url, i) => this.createTab({ windowId: id, url: String(url), active: i === 0 }, how));
    }
    if (data.focused !== false) this.focusWindow(id, how);
    return found;
  }

  focusWindow(id: number, how: How): void {
    const found = this.resolveWindow(id);
    if (this.focusedWindowId === found.id) return;
    this.#setFocus(found.id);
    this.#fx.fire(how, 'windows.onFocusChanged', found.id);
  }

  removeWindow(id: number, how: How): void {
    const found = this.resolveWindow(id);
    for (const tab of this.windowTabs(found.id)) this.removeTab(tab.id, how, true);
    this.windows.delete(found.id);
    for (const group of Array.from(this.groups.values())) if (group.windowId === found.id) this.#dropGroup(group.id, how);
    this.#fx.fire(how, 'windows.onRemoved', found.id);
    if (this.focusedWindowId === found.id) {
      const next = [...this.windows.keys()][0];
      this.focusedWindowId = undefined;
      if (next !== undefined) this.#setFocus(next);
      this.#fx.fire(how, 'windows.onFocusChanged', next ?? -1);
    }
  }

  // ----- tabs

  reindex(windowId: number): void {
    this.windowTabs(windowId).forEach((t, i) => {
      t.index = i;
    });
  }

  /** A tab that already exists at setup time or was added by the user: committed, no events. */
  seedTab(init: TabInit): Tab {
    const windowId = init.windowId ?? this.#anyWindowId();
    this.ensureWindow(windowId);
    const id = init.id ?? this.#nextTabId;
    if (this.tab(id)) throw new Error(`fakeChrome: tab id ${id} already exists`);
    this.#nextTabId = Math.max(this.#nextTabId, id + 1);
    const tab: Tab = {
      index: 0,
      groupId: -1,
      active: false,
      highlighted: false,
      pinned: false,
      incognito: false,
      discarded: false,
      autoDiscardable: true,
      audible: false,
      status: 'complete',
      url: '',
      title: '',
      ...init,
      id,
      windowId,
    };
    tab.highlighted = init.highlighted ?? tab.active;
    this.tabs.push(tab);
    this.reindex(windowId);
    if (tab.url) this.#history.set(tab.id, { urls: [tab.url], index: 0 });
    if (tab.groupId !== -1 && !this.groups.has(tab.groupId)) {
      this.groups.set(tab.groupId, { id: tab.groupId, windowId, title: '', color: 'grey', collapsed: false });
      this.#nextGroupId = Math.max(this.#nextGroupId, tab.groupId + 1);
    }
    return tab;
  }

  /** A tab the user (or a page) opens while the code runs: it exists at once and tabs.onCreated fires. */
  addTab(init: TabInit, how: How): Tab {
    const wantActive = init.active === true;
    const tab = this.seedTab({ ...init, active: false });
    if (wantActive || this.windowTabs(tab.windowId).length === 1) this.#makeActive(tab);
    this.#fx.fire(how, 'tabs.onCreated', snapshot(tab));
    if (tab.active) this.#fx.fire(how, 'tabs.onActivated', { tabId: tab.id, windowId: tab.windowId });
    return tab;
  }

  /** After seeding: every window has exactly one active tab. */
  settleActive(): void {
    for (const id of this.windows.keys()) {
      const tabs = this.windowTabs(id);
      const active = tabs.filter((t) => t.active);
      if (active.length > 1) throw new Error(`fakeChrome: window ${id} has ${active.length} active tabs (${active.map((t) => t.id).join(', ')}); a window has exactly one`);
      const first = tabs[0];
      if (active.length === 0 && first) {
        first.active = true;
        first.highlighted = true;
      }
    }
  }

  /** chrome.tabs.create: the tab starts loading; the URL commits a moment later. */
  createTab(props: JsonObject, how: How): Tab {
    const window = typeof props.windowId === 'number' ? this.resolveWindow(props.windowId) : this.ensureWindow(this.#anyWindowId());
    const url = typeof props.url === 'string' ? props.url : NEW_TAB_URL;
    const wantActive = props.active !== false;
    const opener = typeof props.openerTabId === 'number' ? this.mustTab(props.openerTabId) : undefined;
    const init: TabInit = {
      windowId: window.id,
      url: '',
      pendingUrl: url,
      status: 'loading',
      pinned: props.pinned === true,
    };
    if (opener) init.openerTabId = opener.id;
    const tab = this.seedTab(init);
    if (typeof props.index === 'number') this.#moveInWindow(tab, props.index);
    const active = wantActive || this.windowTabs(window.id).length === 1;
    if (active) this.#makeActive(tab);
    this.#fx.fire(how, 'tabs.onCreated', snapshot(tab));
    if (active) this.#fx.fire(how, 'tabs.onActivated', { tabId: tab.id, windowId: window.id });
    this.#commit(tab, url, how);
    return tab;
  }

  #moveInWindow(tab: Tab, index: number): void {
    const others = this.windowTabs(tab.windowId).filter((t) => t !== tab);
    const before = others[Math.max(0, Math.min(index, others.length))];
    this.tabs.splice(this.tabs.indexOf(tab), 1);
    if (before) this.tabs.splice(this.tabs.indexOf(before), 0, tab);
    else this.tabs.push(tab);
    this.reindex(tab.windowId);
  }

  #makeActive(tab: Tab): void {
    for (const t of this.windowTabs(tab.windowId)) {
      t.active = t === tab;
      t.highlighted = t.active;
    }
  }

  activate(tab: Tab, how: How): void {
    if (tab.active) return;
    this.#makeActive(tab);
    this.#fx.fire(how, 'tabs.onActivated', { tabId: tab.id, windowId: tab.windowId });
  }

  /** Start a navigation: the URL commits and status goes loading (then complete, unless navigation is 'manual'). */
  navigate(tab: Tab, url: string, how: How): void {
    tab.pendingUrl = url;
    this.#recordHistory(tab.id, url);
    this.#commit(tab, url, how);
  }

  #recordHistory(tabId: number, url: string): void {
    if (!url) return;
    const entry = this.#history.get(tabId);
    if (!entry) {
      this.#history.set(tabId, { urls: [url], index: 0 });
      return;
    }
    if (entry.urls[entry.index] === url) return;
    entry.urls = entry.urls.slice(0, entry.index + 1);
    entry.urls.push(url);
    entry.index = entry.urls.length - 1;
  }

  goBack(tab: Tab, how: How): void {
    const entry = this.#history.get(tab.id);
    if (!entry || entry.index <= 0) return;
    entry.index -= 1;
    const url = entry.urls[entry.index];
    tab.pendingUrl = url;
    this.#commit(tab, url, how);
  }

  goForward(tab: Tab, how: How): void {
    const entry = this.#history.get(tab.id);
    if (!entry || entry.index >= entry.urls.length - 1) return;
    entry.index += 1;
    const url = entry.urls[entry.index];
    tab.pendingUrl = url;
    this.#commit(tab, url, how);
  }

  #commit(tab: Tab, url: string, how: How): void {
    this.#fx.step(how, () => {
      if (!this.tab(tab.id)) return;
      if (!this.#history.has(tab.id) && url) this.#history.set(tab.id, { urls: [url], index: 0 });
      tab.url = url;
      delete tab.pendingUrl;
      tab.status = 'loading';
      this.#fx.fire(how, 'tabs.onUpdated', tab.id, { status: 'loading', url }, snapshot(tab));
      if (this.navigation === 'instant') this.completeLoad(tab, {}, how);
    });
  }

  completeLoad(tab: Tab, details: { title?: string }, how: How): void {
    this.#fx.step(how, () => {
      if (!this.tab(tab.id)) return;
      tab.status = 'complete';
      const changeInfo: TabChangeInfo = { status: 'complete' };
      if (details.title !== undefined) {
        tab.title = details.title;
        changeInfo.title = details.title;
      }
      this.#fx.fire(how, 'tabs.onUpdated', tab.id, changeInfo, snapshot(tab));
    });
  }

  updateTab(tab: Tab, props: JsonObject, how: How): void {
    const changed: TabChangeInfo = {};
    if (typeof props.url === 'string') this.navigate(tab, props.url, how);
    if (props.active === true) this.activate(tab, how);
    if (typeof props.highlighted === 'boolean' && !tab.active) tab.highlighted = props.highlighted;
    if (typeof props.pinned === 'boolean' && tab.pinned !== props.pinned) {
      tab.pinned = props.pinned;
      changed.pinned = props.pinned;
    }
    if (typeof props.autoDiscardable === 'boolean' && tab.autoDiscardable !== props.autoDiscardable) {
      tab.autoDiscardable = props.autoDiscardable;
      changed.autoDiscardable = props.autoDiscardable;
    }
    if (typeof props.muted === 'boolean') {
      tab.mutedInfo = { muted: props.muted, reason: 'extension' };
      changed.mutedInfo = tab.mutedInfo;
    }
    if (typeof props.openerTabId === 'number') tab.openerTabId = props.openerTabId;
    if (Object.keys(changed).length > 0) this.#fx.fire(how, 'tabs.onUpdated', tab.id, changed, snapshot(tab));
  }

  /**
   * Chrome swaps a tab for another one (a prerendered or instant page): the new tab takes the old
   * one's place, window, index, group and active state, and only tabs.onReplaced fires (no
   * onRemoved, no onCreated).
   */
  replaceTab(oldId: number, init: TabInit, how: How): Tab {
    const old = this.mustTab(oldId);
    const id = init.id ?? this.#nextTabId;
    if (this.tab(id)) throw new Error(`fakeChrome: tab id ${id} already exists`);
    this.#nextTabId = Math.max(this.#nextTabId, id + 1);
    const tab: Tab = { ...old, ...init, id, windowId: old.windowId, index: old.index, groupId: old.groupId, active: old.active, highlighted: old.highlighted };
    this.tabs.splice(this.tabs.indexOf(old), 1, tab);
    const hist = this.#history.get(oldId);
    if (hist) {
      this.#history.delete(oldId);
      this.#history.set(id, hist);
    }
    this.#fx.fire(how, 'tabs.onReplaced', id, oldId);
    return tab;
  }

  removeTab(id: number, how: How, windowClosing = false): void {
    const tab = this.mustTab(id);
    this.tabs.splice(this.tabs.indexOf(tab), 1);
    this.#history.delete(id);
    this.reindex(tab.windowId);
    this.#fx.fire(how, 'tabs.onRemoved', id, { windowId: tab.windowId, isWindowClosing: windowClosing });
    if (tab.groupId !== -1) this.#dropGroupIfEmpty(tab.groupId, how);
    if (windowClosing) return;
    const rest = this.windowTabs(tab.windowId);
    const next = rest[Math.min(tab.index, rest.length - 1)];
    if (!next) this.removeWindow(tab.windowId, how);
    else if (tab.active) this.activate(next, how);
  }

  moveToWindow(tab: Tab, windowId: number, how: How): void {
    if (tab.windowId === windowId) return;
    const from = tab.windowId;
    const oldIndex = tab.index;
    const wasActive = tab.active;
    this.ensureWindow(windowId);
    tab.windowId = windowId;
    tab.active = false;
    tab.highlighted = false;
    this.tabs.splice(this.tabs.indexOf(tab), 1);
    this.tabs.push(tab);
    this.reindex(from);
    this.reindex(windowId);
    if (this.windowTabs(windowId).length === 1) this.#makeActive(tab);
    const rest = this.windowTabs(from);
    const next = rest[Math.min(oldIndex, rest.length - 1)];
    if (!next) this.removeWindow(from, how);
    else if (wasActive) this.activate(next, how);
  }

  // ----- groups

  seedGroup(init: GroupInit): GroupState {
    const id = init.id ?? this.#nextGroupId;
    if (this.groups.has(id)) throw new Error(`fakeChrome: tab group id ${id} already exists`);
    this.#nextGroupId = Math.max(this.#nextGroupId, id + 1);
    const windowId = init.windowId ?? this.#anyWindowId();
    this.ensureWindow(windowId);
    const group: GroupState = { title: '', color: 'grey', collapsed: false, ...init, id, windowId };
    this.groups.set(id, group);
    return group;
  }

  groupTabs(ids: Array<number>, groupId: number | undefined, createWindowId: number | undefined, how: How): number {
    const tabs = ids.map((id) => this.mustTab(id));
    let group: GroupState;
    if (groupId !== undefined) {
      group = this.mustGroup(groupId);
    } else {
      // Like Chrome: a NEW group lands in createProperties.windowId, or else the current (focused)
      // window, and the tabs move there with it - even from another window.
      const windowId = createWindowId !== undefined ? this.resolveWindow(createWindowId).id : this.#anyWindowId();
      group = this.seedGroup({ windowId });
      this.#fx.fire(how, 'tabGroups.onCreated', snapshot(group));
    }
    const previous = new Set<number>();
    for (const tab of tabs) {
      if (tab.groupId === group.id) continue;
      if (tab.groupId !== -1) previous.add(tab.groupId);
      this.moveToWindow(tab, group.windowId, how);
      tab.groupId = group.id;
      this.#fx.fire(how, 'tabs.onUpdated', tab.id, { groupId: group.id }, snapshot(tab));
    }
    for (const gid of previous) this.#dropGroupIfEmpty(gid, how);
    return group.id;
  }

  ungroupTabs(ids: Array<number>, how: How): void {
    const tabs = ids.map((id) => this.mustTab(id));
    const previous = new Set<number>();
    for (const tab of tabs) {
      if (tab.groupId === -1) continue;
      previous.add(tab.groupId);
      tab.groupId = -1;
      this.#fx.fire(how, 'tabs.onUpdated', tab.id, { groupId: -1 }, snapshot(tab));
    }
    for (const gid of previous) this.#dropGroupIfEmpty(gid, how);
  }

  updateGroup(id: number, props: JsonObject, how: How): GroupState {
    const group = this.mustGroup(id);
    if (props.color !== undefined && (typeof props.color !== 'string' || !GROUP_COLORS.includes(props.color))) {
      throw invalid('tabGroups.update', `color must be one of ${GROUP_COLORS.join(', ')}`);
    }
    if (typeof props.collapsed === 'boolean') group.collapsed = props.collapsed;
    if (typeof props.color === 'string') group.color = props.color;
    if (typeof props.title === 'string') group.title = props.title;
    this.#fx.fire(how, 'tabGroups.onUpdated', snapshot(group));
    return group;
  }

  /** The user removes a group: its tabs are ungrouped, the group is gone. */
  removeGroup(id: number, how: How): void {
    this.mustGroup(id);
    this.ungroupTabs(this.tabs.filter((t) => t.groupId === id).map((t) => t.id), how);
    this.#dropGroup(id, how);
  }

  #dropGroupIfEmpty(id: number, how: How): void {
    if (!this.tabs.some((t) => t.groupId === id)) this.#dropGroup(id, how);
  }

  #dropGroup(id: number, how: How): void {
    const group = this.groups.get(id);
    if (!group) return;
    this.groups.delete(id);
    this.#fx.fire(how, 'tabGroups.onRemoved', snapshot(group));
  }

  // ----- queries

  query(q: JsonObject): Array<Tab> {
    return this.orderedTabs().filter((tab) => this.#matches(tab, q));
  }

  #matches(tab: Tab, q: JsonObject): boolean {
    for (const [key, want] of Object.entries(q)) {
      if (want === undefined) continue;
      switch (key) {
        case 'active':
        case 'pinned':
        case 'highlighted':
        case 'discarded':
        case 'autoDiscardable':
        case 'audible':
        case 'status':
        case 'groupId':
        case 'index':
          if (tab[key] !== want) return false;
          break;
        case 'muted':
          if ((isJsonObject(tab.mutedInfo) ? tab.mutedInfo.muted === true : false) !== want) return false;
          break;
        case 'windowId':
          if (tab.windowId !== (want === -2 ? this.focusedWindowId : want)) return false;
          break;
        case 'currentWindow':
        case 'lastFocusedWindow':
          if ((tab.windowId === this.focusedWindowId) !== want) return false;
          break;
        case 'windowType':
          if (this.windows.get(tab.windowId)?.type !== want) return false;
          break;
        case 'title':
          if (!globToRegExp(String(want)).test(tab.title)) return false;
          break;
        case 'url':
          if (!(Array.isArray(want) ? want : [want]).some((p) => matchesPattern(String(p), tab.url))) return false;
          break;
        default:
          throw invalid('tabs.query', `fakeChrome does not implement the '${key}' filter; extend tests/helpers/fakeChrome.ts or replace it with fakeChrome({ tabs: { methods: { query: ... } } })`);
      }
    }
    return true;
  }
}

// ---------------------------------------------------------------------------------------------
// Content-script side
// ---------------------------------------------------------------------------------------------

interface DomAnswer {
  present: boolean;
  value?: ScriptedValue;
}

class DomRegistry {
  #host: Host;
  #handlers = new Map<number, DomHandler>();
  #invokers = new Map<string, Fn>();

  constructor(host: Host) {
    this.#host = host;
  }

  set(tabId: number, handler: DomHandler): void {
    this.remove(tabId);
    this.#handlers.set(tabId, handler);
  }

  on(tabId: number, action: string, script: Scripted): void {
    const current = this.#handlers.get(tabId);
    if (typeof current === 'function') throw new Error(`fakeChrome: dom handler for tab ${tabId} is a function; use fc.dom.set(${tabId}, {...}) to switch to per-action handlers`);
    this.#invokers.delete(`${tabId}:${action}`);
    this.#handlers.set(tabId, { ...(current ?? {}), [action]: script });
  }

  remove(tabId: number): void {
    this.#handlers.delete(tabId);
    for (const key of Array.from(this.#invokers.keys())) if (key.startsWith(`${tabId}:`)) this.#invokers.delete(key);
  }

  has(tabId: number): boolean {
    return this.#handlers.has(tabId);
  }

  /** The raw answer of the content script on tabId, or undefined when no content script is there. */
  answer(tabId: number, message: unknown, sender: JsonObject): DomAnswer {
    const handler = this.#handlers.get(tabId);
    if (handler === undefined) return { present: false };
    if (typeof handler === 'function') return { present: true, value: handler(message, sender) };
    const action = isJsonObject(message) ? (typeof message.action === 'string' ? message.action : typeof message.type === 'string' ? message.type : undefined) : undefined;
    if (action === undefined || !Object.hasOwn(handler, action)) {
      const what = action === undefined ? 'a message without action/type' : `action '${action}'`;
      throw this.#host.violation(`fakeChrome: the dom handler for tab ${tabId} has no answer for ${what} - add it to fakeChrome({ dom: { ${tabId}: { ${action ?? 'ACTION'}: ... } } })`);
    }
    const key = `${tabId}:${action}`;
    let invoke = this.#invokers.get(key);
    if (!invoke) {
      invoke = scripted(this.#host, `the dom handler for '${action}' on tab ${tabId}`, handler[action]);
      this.#invokers.set(key, invoke);
    }
    return { present: true, value: invoke(message, sender) };
  }
}

// ---------------------------------------------------------------------------------------------
// Namespace builders
// ---------------------------------------------------------------------------------------------

interface EventSlot {
  dispatch(...args: Array<unknown>): Array<EventListenerResult>;
  clear(): void;
}

interface Ctx {
  host: Host;
  world: World;
  events: Map<string, EventSlot>;
  event<A extends Array<unknown> = Array<unknown>>(path: string): FakeEvent<A>;
  runtimeId: string;
  dom: DomRegistry | undefined;
  /** Whether the test declared tabs: without it, APIs that take a tab id do not check that the tab exists. */
  hasTabs: boolean;
  /** The worker's end of every port; kill() severs them so the other side hears onDisconnect. */
  workerPorts: Array<FakePort>;
}

interface Built<A extends object = object, H = undefined> {
  api: A;
  handle?: H;
}

/** Methods that return synchronously in Chrome (a scripted replacement must not become a promise). */
const SYNC_METHODS = new Set(['runtime.getURL', 'runtime.getManifest', 'runtime.connect']);

/** The options object of a namespace (`true` means all defaults). Unknown keys throw, so a typo cannot pass silently. */
function options<T extends object>(ns: string, value: T | boolean | undefined, known: Array<string>): Partial<T> {
  if (typeof value !== 'object' || value === null) return {};
  const allowed = new Set([...known, 'methods', 'events']);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new Error(`fakeChrome: unknown option "${key}" in fakeChrome({ ${ns}: {...} }); known options: ${[...allowed].join(', ')}`);
  }
  return value;
}

/** Add the test's extra methods and events, and let it replace built-in methods. */
function extend<T extends object>(ctx: Ctx, ns: string, api: T, opts: Extras): void {
  for (const [name, script] of Object.entries(opts.methods ?? {})) {
    const path = `${ns}.${name}`;
    const next = scripted(ctx.host, `chrome.${path}`, script);
    // Each call gets its own copy, so code under test cannot change what a later call returns.
    const fn = (...args: Array<unknown>) =>
      afterwards(next(...args), (out) => (out instanceof Error ? out : toScriptedValue(snapshotValue(out))));
    const method = SYNC_METHODS.has(path) ? syncApi(ctx.host, path, fn) : asyncApi(ctx.host, path, fn);
    Object.defineProperty(api, name, { value: method, enumerable: true, writable: true, configurable: true });
  }
  for (const name of opts.events ?? []) {
    Object.defineProperty(api, name, { value: ctx.event(`${ns}.${name}`), enumerable: true, writable: true, configurable: true });
  }
}

export interface FakeTabsApi {
  TAB_ID_NONE: number;
  TAB_INDEX_NONE: number;
  onCreated: FakeEvent<[Tab]>;
  onUpdated: FakeEvent<[number, TabChangeInfo, Tab]>;
  onRemoved: FakeEvent<[number, { windowId: number; isWindowClosing: boolean }]>;
  onActivated: FakeEvent<[{ tabId: number; windowId: number }]>;
  onReplaced: FakeEvent<[number, number]>;
  onAttached: FakeEvent<[number, { newWindowId: number; newPosition: number }]>;
  get: (...args: Array<unknown>) => Promise<Tab> | undefined;
  query: (...args: Array<unknown>) => Promise<Array<Tab>> | undefined;
  create: (...args: Array<unknown>) => Promise<Tab> | undefined;
  update: (...args: Array<unknown>) => Promise<Tab> | undefined;
  remove: (...args: Array<unknown>) => Promise<void> | undefined;
  reload: (...args: Array<unknown>) => Promise<void> | undefined;
  goBack: (...args: Array<unknown>) => Promise<void> | undefined;
  goForward: (...args: Array<unknown>) => Promise<void> | undefined;
  group: (...args: Array<unknown>) => Promise<number> | undefined;
  ungroup: (...args: Array<unknown>) => Promise<void> | undefined;
  sendMessage?: (...args: Array<unknown>) => Promise<ScriptedValue> | undefined;
}

function buildTabs(ctx: Ctx, opts: TabsOptions): Built<FakeTabsApi, TabsHandle> {
  const { host, world } = ctx;
  const call = <R>(name: string, impl: (...args: Array<unknown>) => R) => asyncApi<R>(host, `tabs.${name}`, impl);
  const api: FakeTabsApi = {
    TAB_ID_NONE: -1,
    TAB_INDEX_NONE: -1,
    onCreated: ctx.event<[Tab]>('tabs.onCreated'),
    onUpdated: ctx.event<[number, TabChangeInfo, Tab]>('tabs.onUpdated'),
    onRemoved: ctx.event<[number, { windowId: number; isWindowClosing: boolean }]>('tabs.onRemoved'),
    onActivated: ctx.event<[{ tabId: number; windowId: number }]>('tabs.onActivated'),
    onReplaced: ctx.event<[number, number]>('tabs.onReplaced'),
    onAttached: ctx.event<[number, { newWindowId: number; newPosition: number }]>('tabs.onAttached'),
    get: call('get', (tabId: unknown) => snapshot(world.mustTab(intArg('tabs.get', tabId)))),
    query: call('query', (q: unknown = {}) => {
      if (!isJsonObject(q)) throw invalid('tabs.query');
      return world.query(q).map((t) => snapshot(t));
    }),
    create: call('create', (props: unknown = {}) => {
      const p = checkKeys('tabs.create', props, ['url', 'active', 'pinned', 'index', 'windowId', 'openerTabId', 'selected']);
      return snapshot(world.createTab(p, 'later'));
    }),
    update: call('update', (first: unknown, second?: unknown) => {
      const bare = isJsonObject(first);
      const tab = bare ? world.activeTab() : world.mustTab(intArg('tabs.update', first));
      if (!tab) throw new ChromeError('No active tab to update.');
      const props = checkKeys('tabs.update', bare ? first : second, ['url', 'active', 'highlighted', 'pinned', 'muted', 'openerTabId', 'autoDiscardable', 'selected']);
      world.updateTab(tab, props, 'later');
      return snapshot(tab);
    }),
    remove: call('remove', (ids: unknown) => {
      const list = idList('tabs.remove', ids);
      list.forEach((id) => world.mustTab(id));
      list.forEach((id) => world.removeTab(id, 'later'));
    }),
    reload: call('reload', (tabId?: unknown) => {
      const tab = typeof tabId === 'number' ? world.mustTab(tabId) : world.activeTab();
      if (!tab) throw new ChromeError('No active tab to reload.');
      world.navigate(tab, tab.url, 'later');
    }),
    goBack: call('goBack', (tabId?: unknown) => {
      const tab = typeof tabId === 'number' ? world.mustTab(tabId) : world.activeTab();
      if (!tab) throw new ChromeError('No active tab to go back.');
      world.goBack(tab, 'later');
    }),
    goForward: call('goForward', (tabId?: unknown) => {
      const tab = typeof tabId === 'number' ? world.mustTab(tabId) : world.activeTab();
      if (!tab) throw new ChromeError('No active tab to go forward.');
      world.goForward(tab, 'later');
    }),
    group: call('group', (details: unknown) => {
      const o = checkKeys('tabs.group', details, ['tabIds', 'groupId', 'createProperties']);
      const create = o.createProperties === undefined ? {} : checkKeys('tabs.group', o.createProperties, ['windowId']);
      return world.groupTabs(
        idList('tabs.group', o.tabIds),
        o.groupId === undefined ? undefined : intArg('tabs.group', o.groupId),
        create.windowId === undefined ? undefined : intArg('tabs.group', create.windowId),
        'later'
      );
    }),
    ungroup: call('ungroup', (ids: unknown) => world.ungroupTabs(idList('tabs.ungroup', ids), 'later')),
  };
  if (ctx.dom) {
    const dom = ctx.dom;
    api.sendMessage = call('sendMessage', (tabId: unknown, message: unknown, sendOptions?: unknown) => {
      const id = intArg('tabs.sendMessage', tabId);
      if (sendOptions !== undefined) checkKeys('tabs.sendMessage', sendOptions, ['frameId', 'documentId']);
      world.mustTab(id);
      const answer = dom.answer(id, cloneToJson(message), { id: ctx.runtimeId });
      if (!answer.present) throw new ChromeError(NO_RECEIVER);
      return afterwards(answer.value, reply);
    });
  }
  extend(ctx, 'tabs', api, opts);

  const handle: TabsHandle = {
    /** Copies of every tab, in Chrome's order. */
    list: () => world.orderedTabs().map((t) => snapshot(t)),
    get: (id: number) => {
      const tab = world.tab(id);
      return tab ? snapshot(tab) : undefined;
    },
    /** The user (or a page) opens a tab: it exists at once and tabs.onCreated fires. active defaults to false. */
    add: (init: TabInit = {}) => snapshot(world.addTab(init, 'sync')),
    /** The user closes a tab: tabs.onRemoved fires, and a group or window that becomes empty goes too. */
    close: (id: number) => world.removeTab(id, 'sync'),
    /** Chrome replaces a tab with a new one (prerender, instant pages): only tabs.onReplaced(newId, oldId) fires. */
    replace: (oldId: number, init: TabInit = {}) => snapshot(world.replaceTab(oldId, init, 'sync')),
    /** The user navigates: the URL commits, tabs.onUpdated fires with loading and (unless navigation is manual) complete. */
    navigate: (id: number, url: string) => world.navigate(world.mustTab(id), url, 'sync'),
    /** Finish a load that navigation: 'manual' left loading. */
    completeLoad: (id: number, details: { title?: string } = {}) => world.completeLoad(world.mustTab(id), details, 'sync'),
    /** Change fields (title, audible, status...) and fire tabs.onUpdated with exactly those as changeInfo. */
    patch: (id: number, changes: JsonObject) => {
      const tab = world.mustTab(id);
      Object.assign(tab, changes);
      ctx.events.get('tabs.onUpdated')?.dispatch(id, jsonCloneObject(changes), snapshot(tab));
    },
    /** The user switches to a tab. */
    activate: (id: number) => world.activate(world.mustTab(id), 'sync'),
  };
  return { api, handle };
}

export interface FakeTabGroupsApi {
  TAB_GROUP_ID_NONE: number;
  onCreated: FakeEvent<[GroupState]>;
  onUpdated: FakeEvent<[GroupState]>;
  onRemoved: FakeEvent<[GroupState]>;
  get: (...args: Array<unknown>) => Promise<GroupState> | undefined;
  update: (...args: Array<unknown>) => Promise<GroupState> | undefined;
  query: (...args: Array<unknown>) => Promise<Array<GroupState>> | undefined;
}

function buildTabGroups(ctx: Ctx, opts: TabGroupsOptions): Built<FakeTabGroupsApi, TabGroupsHandle> {
  const { host, world } = ctx;
  const call = <R>(name: string, impl: (...args: Array<unknown>) => R) => asyncApi<R>(host, `tabGroups.${name}`, impl);
  const api: FakeTabGroupsApi = {
    TAB_GROUP_ID_NONE: -1,
    onCreated: ctx.event<[GroupState]>('tabGroups.onCreated'),
    onUpdated: ctx.event<[GroupState]>('tabGroups.onUpdated'),
    onRemoved: ctx.event<[GroupState]>('tabGroups.onRemoved'),
    get: call('get', (groupId: unknown) => snapshot(world.mustGroup(intArg('tabGroups.get', groupId)))),
    update: call('update', (groupId: unknown, props: unknown) =>
      snapshot(world.updateGroup(intArg('tabGroups.update', groupId), checkKeys('tabGroups.update', props, ['collapsed', 'color', 'title']), 'later'))
    ),
    query: call('query', (q: unknown = {}) => {
      const filter = checkKeys('tabGroups.query', q, ['collapsed', 'color', 'title', 'windowId']);
      const matched: Array<GroupState> = [];
      for (const g of world.groups.values()) {
        if (filter.collapsed !== undefined && g.collapsed !== filter.collapsed) continue;
        if (filter.color !== undefined && g.color !== filter.color) continue;
        if (filter.title !== undefined && !globToRegExp(String(filter.title)).test(g.title)) continue;
        if (filter.windowId !== undefined && g.windowId !== (filter.windowId === -2 ? world.focusedWindowId : filter.windowId)) continue;
        matched.push(snapshot(g));
      }
      return matched;
    }),
  };
  extend(ctx, 'tabGroups', api, opts);
  const handle: TabGroupsHandle = {
    list: () => [...world.groups.values()].map((g) => snapshot(g)),
    get: (id: number) => {
      const group = world.groups.get(id);
      return group ? snapshot(group) : undefined;
    },
    /** A group that exists (created by the user): tabGroups.onCreated fires. */
    add: (init: GroupInit = {}) => {
      const group = world.seedGroup(init);
      ctx.events.get('tabGroups.onCreated')?.dispatch(snapshot(group));
      return snapshot(group);
    },
    /** The user removes a group: its tabs are ungrouped (tabs.onUpdated) and tabGroups.onRemoved fires. */
    remove: (id: number) => world.removeGroup(id, 'sync'),
  };
  return { api, handle };
}

export interface FakeWindowsApi {
  WINDOW_ID_NONE: number;
  WINDOW_ID_CURRENT: number;
  onCreated: FakeEvent<[WindowState]>;
  onRemoved: FakeEvent<[number]>;
  onFocusChanged: FakeEvent<[number]>;
  get: (...args: Array<unknown>) => Promise<WindowView> | undefined;
  getCurrent: (...args: Array<unknown>) => Promise<WindowView> | undefined;
  getLastFocused: (...args: Array<unknown>) => Promise<WindowView> | undefined;
  getAll: (...args: Array<unknown>) => Promise<Array<WindowView>> | undefined;
  create: (...args: Array<unknown>) => Promise<WindowView> | undefined;
  update: (...args: Array<unknown>) => Promise<WindowView> | undefined;
  remove: (...args: Array<unknown>) => Promise<void> | undefined;
}

function buildWindows(ctx: Ctx, opts: WindowsOptions): Built<FakeWindowsApi, WindowsHandle> {
  const { host, world } = ctx;
  const call = <R>(name: string, impl: (...args: Array<unknown>) => R) => asyncApi<R>(host, `windows.${name}`, impl);
  const view = (w: WindowState, populate: unknown): WindowView => {
    const base: WindowView = snapshot(w);
    if (populate === true) base.tabs = world.windowTabs(w.id).map((t) => snapshot(t));
    return base;
  };
  const populateOf = (getInfo: unknown) => (getInfo === undefined ? undefined : checkKeys('windows.get', getInfo, ['populate', 'windowTypes']).populate);
  const api: FakeWindowsApi = {
    WINDOW_ID_NONE: -1,
    WINDOW_ID_CURRENT: -2,
    onCreated: ctx.event<[WindowState]>('windows.onCreated'),
    onRemoved: ctx.event<[number]>('windows.onRemoved'),
    onFocusChanged: ctx.event<[number]>('windows.onFocusChanged'),
    get: call('get', (windowId: unknown, getInfo?: unknown) => view(world.resolveWindow(intArg('windows.get', windowId)), populateOf(getInfo))),
    getCurrent: call('getCurrent', (getInfo?: unknown) => view(world.resolveWindow(-2), populateOf(getInfo))),
    getLastFocused: call('getLastFocused', (getInfo?: unknown) => view(world.resolveWindow(-2), populateOf(getInfo))),
    getAll: call('getAll', (getInfo?: unknown) => [...world.windows.values()].map((w) => view(w, populateOf(getInfo)))),
    create: call('create', (data: unknown = {}) => {
      const d = checkKeys('windows.create', data, ['url', 'tabId', 'left', 'top', 'width', 'height', 'focused', 'incognito', 'type', 'state', 'setSelfAsOpener']);
      return view(world.createWindow(d, 'later'), true);
    }),
    update: call('update', (windowId: unknown, info: unknown) => {
      const found = world.resolveWindow(intArg('windows.update', windowId));
      const u = checkKeys('windows.update', info, ['focused', 'left', 'top', 'width', 'height', 'state', 'drawAttention']);
      if (typeof u.left === 'number') found.left = u.left;
      if (typeof u.top === 'number') found.top = u.top;
      if (typeof u.width === 'number') found.width = u.width;
      if (typeof u.height === 'number') found.height = u.height;
      if (typeof u.state === 'string') found.state = u.state;
      if (u.focused === true) world.focusWindow(found.id, 'later');
      return view(found, false);
    }),
    remove: call('remove', (windowId: unknown) => world.removeWindow(intArg('windows.remove', windowId), 'later')),
  };
  extend(ctx, 'windows', api, opts);
  const handle: WindowsHandle = {
    list: () => [...world.windows.values()].map((w) => snapshot(w)),
    get: (id: number) => {
      const found = world.windows.get(id);
      return found ? snapshot(found) : undefined;
    },
    get focusedId() {
      return world.focusedWindowId;
    },
    /** A window that exists (opened by the user): windows.onCreated fires. */
    add: (init: WindowInit = {}) => {
      const found = world.seedWindow(init);
      ctx.events.get('windows.onCreated')?.dispatch(snapshot(found));
      return snapshot(found);
    },
    /** The user focuses a window: windows.onFocusChanged fires. */
    focus: (id: number) => world.focusWindow(id, 'sync'),
    /** The user closes a window and all its tabs. */
    close: (id: number) => world.removeWindow(id, 'sync'),
  };
  return { api, handle };
}

export interface FakeRuntimeApi {
  id: string;
  readonly lastError: { message: string } | undefined;
  onMessage?: FakeEvent<[JsonValue | undefined, JsonObject, (response?: JsonValue) => void]>;
  onConnect?: FakeEvent<[FakePort]>;
  onInstalled?: FakeEvent<[JsonObject]>;
  onStartup?: FakeEvent<[]>;
  getURL?: (...args: Array<unknown>) => string;
  getManifest?: (...args: Array<unknown>) => JsonObject;
  getPlatformInfo?: (...args: Array<unknown>) => Promise<JsonObject> | undefined;
  sendMessage?: (...args: Array<unknown>) => Promise<ScriptedValue> | undefined;
  connect?: (...args: Array<unknown>) => FakePort;
}

function buildRuntime(ctx: Ctx, opts: RuntimeOptions, declared: boolean): Built<FakeRuntimeApi, RuntimeHandle> {
  const { host } = ctx;
  const api: FakeRuntimeApi = {
    id: ctx.runtimeId,
    get lastError() {
      return host.errors.lastError;
    },
  };
  if (!declared) return { api };
  const outgoingPorts: Array<FakePort> = [];
  const sync = <R>(name: string, impl: (...args: Array<unknown>) => R) => syncApi<R>(host, `runtime.${name}`, impl);
  const call = <R>(name: string, impl: (...args: Array<unknown>) => R) => asyncApi<R>(host, `runtime.${name}`, impl);
  const outgoing = opts.sendMessage === undefined ? undefined : scripted(host, 'chrome.runtime.sendMessage', opts.sendMessage);
  const onMessage = ctx.event<[JsonValue | undefined, JsonObject, (response?: JsonValue) => void]>('runtime.onMessage');
  const onConnect = ctx.event<[FakePort]>('runtime.onConnect');
  Object.assign(api, {
    onMessage,
    onConnect,
    onInstalled: ctx.event<[JsonObject]>('runtime.onInstalled'),
    onStartup: ctx.event<[]>('runtime.onStartup'),
    getURL: sync('getURL', (path: unknown) => `chrome-extension://${ctx.runtimeId}/${String(path).replace(/^\//, '')}`),
    getManifest: sync('getManifest', () => snapshot(opts.manifest ?? { manifest_version: 3, name: 'fake extension', version: '0.0.0' })),
    getPlatformInfo: call('getPlatformInfo', () => snapshot(opts.platform ?? { os: 'mac', arch: 'arm64', nacl_arch: 'arm64' })),
    sendMessage: call('sendMessage', (...args: Array<unknown>) => {
      if (typeof args[0] === 'string' && args.length >= 2) args.shift();
      if (!outgoing) throw new ChromeError(NO_RECEIVER);
      return afterwards(outgoing(cloneToJson(args[0]), args[1]), reply);
    }),
    connect: sync('connect', (...args: Array<unknown>) => {
      if (typeof args[0] === 'string') args.shift();
      const info = args[0] === undefined ? {} : checkKeys('runtime.connect', args[0], ['name', 'includeTlsChannelId']);
      const { client, server } = FakePort.pair(host, typeof info.name === 'string' ? info.name : '');
      outgoingPorts.push(server);
      ctx.workerPorts.push(client);
      return client;
    }),
  });
  extend(ctx, 'runtime', api, opts);

  const handle: RuntimeHandle = {
    /**
     * Another extension page (the side panel) calls chrome.runtime.sendMessage(message): the onMessage listeners run
     * with (message, sender, sendResponse). Resolves with the response. Rejects like Chrome when nobody answers.
     */
    send: (message: unknown, sender: JsonObject = { id: ctx.runtimeId }, timeoutMs = 5000): Promise<JsonValue | undefined> =>
      new Promise((resolve, reject) => {
        let answered = false;
        const timer = setTimeout(
          () => reject(new Error(`fakeChrome: an onMessage listener returned true but never called sendResponse within ${timeoutMs} ms`)),
          timeoutMs
        );
        const sendResponse = (value?: unknown) => {
          if (answered) return;
          answered = true;
          clearTimeout(timer);
          resolve(cloneToJson(value));
        };
        if (!onMessage.hasListeners()) {
          clearTimeout(timer);
          reject(new Error(NO_RECEIVER));
          return;
        }
        let results: Array<EventListenerResult>;
        try {
          results = onMessage.dispatch(cloneToJson(message), sender, sendResponse);
        } catch (error) {
          clearTimeout(timer);
          reject(error);
          return;
        }
        if (!answered && !results.includes(true)) {
          clearTimeout(timer);
          reject(new Error(PORT_CLOSED));
        }
      }),
    /** A page (the side panel) connects: onConnect listeners get the server end, you get the client end. */
    connect: (info: { name?: string } = {}, sender: JsonObject = { id: ctx.runtimeId }): FakePort => {
      const { client, server } = FakePort.pair(host, info.name ?? '', sender);
      ctx.workerPorts.push(server);
      onConnect.dispatch(server);
      return client;
    },
    /** The far ends of ports the code under test opened with chrome.runtime.connect. */
    outgoingPorts,
  };
  return { api, handle };
}

export interface FakeSidePanelApi {
  setOptions: (...args: Array<unknown>) => Promise<void> | undefined;
  getOptions: (...args: Array<unknown>) => Promise<SidePanelTabOptions> | undefined;
  setPanelBehavior: (...args: Array<unknown>) => Promise<void> | undefined;
  getPanelBehavior: (...args: Array<unknown>) => Promise<SidePanelBehavior> | undefined;
  open: (...args: Array<unknown>) => Promise<ScriptedValue> | undefined;
}

function buildSidePanel(ctx: Ctx, opts: SidePanelOptions): Built<FakeSidePanelApi, SidePanelHandle> {
  const { host } = ctx;
  const call = <R>(name: string, impl: (...args: Array<unknown>) => R) => asyncApi<R>(host, `sidePanel.${name}`, impl);
  const optionsByTab = new Map<number | 'default', Partial<SidePanelTabOptions>>();
  const opened: Array<SidePanelOpenCall> = [];
  const behavior: SidePanelBehavior = { openPanelOnActionClick: false };
  const openGate = opts.open === undefined ? undefined : gate(host, 'chrome.sidePanel.open', opts.open);
  const mergedOptions = (tabId?: number): SidePanelTabOptions => {
    const merged: SidePanelTabOptions = { enabled: true };
    const defaults = optionsByTab.get('default');
    if (defaults) Object.assign(merged, defaults);
    if (tabId !== undefined) {
      const perTab = optionsByTab.get(tabId);
      if (perTab) Object.assign(merged, perTab);
    }
    return snapshot(merged);
  };
  const api: FakeSidePanelApi = {
    setOptions: call('setOptions', (o: unknown) => {
      const p = checkKeys('sidePanel.setOptions', o, ['tabId', 'path', 'enabled']);
      const key = typeof p.tabId === 'number' ? p.tabId : 'default';
      const entry: Partial<SidePanelTabOptions> = { ...(optionsByTab.get(key) ?? {}) };
      if (typeof p.enabled === 'boolean') entry.enabled = p.enabled;
      if (typeof p.path === 'string') entry.path = p.path;
      optionsByTab.set(key, entry);
    }),
    getOptions: call('getOptions', (o: unknown = {}) => {
      const p = checkKeys('sidePanel.getOptions', o, ['tabId']);
      return mergedOptions(typeof p.tabId === 'number' ? p.tabId : undefined);
    }),
    setPanelBehavior: call('setPanelBehavior', (b: unknown) => {
      const p = checkKeys('sidePanel.setPanelBehavior', b, ['openPanelOnActionClick']);
      if (typeof p.openPanelOnActionClick === 'boolean') behavior.openPanelOnActionClick = p.openPanelOnActionClick;
    }),
    getPanelBehavior: call('getPanelBehavior', () => snapshot(behavior)),
    open: call('open', (o: unknown) => {
      const p = checkKeys('sidePanel.open', o, ['tabId', 'windowId']);
      if (p.tabId === undefined && p.windowId === undefined) throw new ChromeError('At least one of tabId or windowId must be provided.');
      const refused = openGate?.(p);
      if (refused) return refused;
      const callEntry: SidePanelOpenCall = {};
      if (typeof p.tabId === 'number') callEntry.tabId = p.tabId;
      if (typeof p.windowId === 'number') callEntry.windowId = p.windowId;
      opened.push(snapshot(callEntry));
      return undefined;
    }),
  };
  extend(ctx, 'sidePanel', api, opts);
  const handle: SidePanelHandle = {
    /** What setOptions stored for a tab (or the default entry), merged like getOptions does. */
    optionsFor: (tabId?: number) => mergedOptions(tabId),
    get behavior() {
      return snapshot(behavior);
    },
    /** Every successful sidePanel.open({ tabId | windowId }). */
    opened,
  };
  return { api, handle };
}

export interface FakeScriptingApi {
  executeScript: (...args: Array<unknown>) => Promise<ScriptedValue> | undefined;
}

function buildScripting(ctx: Ctx, opts: ScriptingOptions): Built<FakeScriptingApi> {
  const { host, world } = ctx;
  const results: Fn =
    opts.executeScript === undefined
      ? () => {
          throw host.violation(
            'fakeChrome: chrome.scripting.executeScript was called but no results are scripted - ' +
              'add fakeChrome({ scripting: { executeScript: [...] } }) (a value, an Error, an array of these, or a function)'
          );
        }
      : scripted(host, 'chrome.scripting.executeScript', opts.executeScript);
  const api: FakeScriptingApi = {
    executeScript: asyncApi(host, 'scripting.executeScript', (injection: unknown) => {
      const inj = checkKeys('scripting.executeScript', injection, ['target', 'func', 'args', 'files', 'world', 'injectImmediately']);
      const target = checkKeys('scripting.executeScript', inj.target, ['tabId', 'frameIds', 'documentIds', 'allFrames']);
      const tabId = intArg('scripting.executeScript', target.tabId);
      if (ctx.hasTabs) world.mustTab(tabId);
      return afterwards(results(inj), (out) => {
        if (out instanceof Error) return out;
        return Array.isArray(out) ? cloneToJson(out) : [{ frameId: 0, documentId: 'FAKEDOCUMENT00000000000000000000', result: cloneToJson(out) }];
      });
    }),
  };
  extend(ctx, 'scripting', api, opts);
  return { api };
}

export interface FakeDebuggerApi {
  onEvent: FakeEvent<[{ tabId: number }, string, JsonValue | undefined]>;
  onDetach: FakeEvent<[{ tabId: number }, string]>;
  attach: (...args: Array<unknown>) => Promise<ScriptedValue> | undefined;
  detach: (...args: Array<unknown>) => Promise<void> | undefined;
  getTargets: (...args: Array<unknown>) => Promise<ScriptedValue> | undefined;
  sendCommand: (...args: Array<unknown>) => Promise<ScriptedValue> | undefined;
}

function buildDebugger(ctx: Ctx, opts: DebuggerOptions): Built<FakeDebuggerApi, DebuggerHandle> {
  const { host } = ctx;
  const call = <R>(name: string, impl: (...args: Array<unknown>) => R) => asyncApi<R>(host, `debugger.${name}`, impl);
  const attached = new Map<number, string>();
  const attachGate = opts.attach === undefined ? undefined : gate(host, 'chrome.debugger.attach', opts.attach);
  const commands = new Map<string, Fn>();
  for (const [method, script] of Object.entries(opts.commands ?? {})) commands.set(method, scripted(host, `chrome.debugger.sendCommand('${method}')`, script));
  const fallback = opts.sendCommand === undefined ? undefined : scripted(host, 'chrome.debugger.sendCommand', opts.sendCommand);
  const tabOf = (api: string, target: unknown): number => {
    const t = checkKeys(`debugger.${api}`, target, ['tabId', 'extensionId', 'targetId']);
    if (typeof t.tabId !== 'number') throw invalid(`debugger.${api}`, 'fakeChrome only supports a { tabId } debuggee');
    return t.tabId;
  };
  const notAttached = (tabId: number) => new ChromeError(`Debugger is not attached to the tab with id: ${tabId}.`);
  const onEvent = ctx.event<[{ tabId: number }, string, JsonValue | undefined]>('debugger.onEvent');
  const onDetach = ctx.event<[{ tabId: number }, string]>('debugger.onDetach');
  const api: FakeDebuggerApi = {
    onEvent,
    onDetach,
    attach: call('attach', (target: unknown, requiredVersion: unknown) => {
      const tabId = tabOf('attach', target);
      if (typeof requiredVersion !== 'string') throw invalid('debugger.attach');
      const refused = attachGate?.(target, requiredVersion);
      if (refused) return refused;
      if (attached.has(tabId)) throw new ChromeError(`Another debugger is already attached to the tab with id: ${tabId}.`);
      attached.set(tabId, requiredVersion);
      return undefined;
    }),
    detach: call('detach', (target: unknown) => {
      const tabId = tabOf('detach', target);
      if (!attached.delete(tabId)) throw notAttached(tabId);
    }),
    getTargets: call('getTargets', () => {
      const targets: Array<{ tabId: number; attached: boolean; type: string }> = [];
      for (const [tabId] of attached.entries()) {
        targets.push({ tabId, attached: true, type: 'page' });
      }
      return afterwards(targets, (res) => cloneToJson(res));
    }),
    sendCommand: call('sendCommand', (target: unknown, method: unknown, params?: unknown) => {
      const tabId = tabOf('sendCommand', target);
      if (typeof method !== 'string') throw invalid('debugger.sendCommand');
      if (!attached.has(tabId)) throw notAttached(tabId);
      const command = commands.get(method);
      if (!command && !fallback) {
        throw host.violation(
          `fakeChrome: chrome.debugger.sendCommand('${method}') has no scripted result - add it to fakeChrome({ debugger: { commands: { '${method}': ... } } })`
        );
      }
      const out = command ? command(params, target) : fallback?.(method, params, target);
      return afterwards(out, (result) => (result instanceof Error ? result : result === undefined ? {} : cloneToJson(result)));
    }),
  };
  extend(ctx, 'debugger', api, opts);
  const handle: DebuggerHandle = {
    /** Tab ids that currently have the debugger attached. */
    get attached() {
      return [...attached.keys()];
    },
    /** The browser ends the session (DevTools opened, the tab closed, the user pressed Cancel): debugger.onDetach fires. */
    detach: (tabId: number, reason = 'target_closed') => {
      if (!attached.delete(tabId)) throw new Error(`fakeChrome: the debugger is not attached to tab ${tabId}`);
      onDetach.dispatch({ tabId }, reason);
    },
    /** A CDP event from the page: debugger.onEvent fires. */
    event: (tabId: number, method: string, params: unknown = {}) => {
      if (!attached.has(tabId)) throw new Error(`fakeChrome: the debugger is not attached to tab ${tabId}`);
      onEvent.dispatch({ tabId }, method, cloneToJson(params));
    },
  };
  return { api, handle };
}

export interface FakeAlarmsApi {
  onAlarm: FakeEvent<[AlarmState]>;
  create: (...args: Array<unknown>) => Promise<void> | undefined;
  get: (...args: Array<unknown>) => Promise<AlarmState | undefined> | undefined;
  getAll: (...args: Array<unknown>) => Promise<Array<AlarmState>> | undefined;
  clear: (...args: Array<unknown>) => Promise<boolean> | undefined;
  clearAll: (...args: Array<unknown>) => Promise<boolean> | undefined;
}

function buildAlarms(ctx: Ctx, opts: AlarmsOptions): Built<FakeAlarmsApi, AlarmsHandle> {
  const { host } = ctx;
  const call = <R>(name: string, impl: (...args: Array<unknown>) => R) => asyncApi<R>(host, `alarms.${name}`, impl);
  const alarms = new Map<string, AlarmState>();
  const onAlarm = ctx.event<[AlarmState]>('alarms.onAlarm');
  const api: FakeAlarmsApi = {
    onAlarm,
    create: call('create', (...args: Array<unknown>) => {
      const name = typeof args[0] === 'string' ? args[0] : '';
      const info = checkKeys('alarms.create', typeof args[0] === 'string' ? args[1] : args[0], ['when', 'delayInMinutes', 'periodInMinutes']);
      if (info.when !== undefined && info.delayInMinutes !== undefined) throw new ChromeError('Cannot set both when and delayInMinutes.');
      if (info.when === undefined && info.delayInMinutes === undefined && info.periodInMinutes === undefined) {
        throw new ChromeError('Must set at least one of when, delayInMinutes, or periodInMinutes.');
      }
      const first = typeof info.when === 'number' ? info.when : Date.now() + 60_000 * Number(info.delayInMinutes ?? info.periodInMinutes);
      const alarm: AlarmState = { name, scheduledTime: first };
      if (info.periodInMinutes !== undefined) alarm.periodInMinutes = Number(info.periodInMinutes);
      alarms.set(name, alarm);
    }),
    get: call('get', (name: unknown = '') => {
      const found = alarms.get(String(name));
      return found ? snapshot(found) : undefined;
    }),
    getAll: call('getAll', () => [...alarms.values()].map((a) => snapshot(a))),
    clear: call('clear', (name: unknown = '') => alarms.delete(String(name))),
    clearAll: call('clearAll', () => {
      const had = alarms.size > 0;
      alarms.clear();
      return had;
    }),
  };
  extend(ctx, 'alarms', api, opts);
  const handle: AlarmsHandle = {
    list: () => [...alarms.values()].map((a) => snapshot(a)),
    /** The alarm goes off: alarms.onAlarm fires. A one-shot alarm is removed first; a repeating one moves to its next time. */
    fire: (name = '') => {
      const found = alarms.get(name);
      if (!found) throw new Error(`fakeChrome: there is no alarm named ${JSON.stringify(name)} to fire (alarms: ${[...alarms.keys()].map((k) => JSON.stringify(k)).join(', ') || 'none'})`);
      const fired = snapshot(found);
      if (found.periodInMinutes === undefined) alarms.delete(name);
      else found.scheduledTime += 60_000 * found.periodInMinutes;
      onAlarm.dispatch(fired);
    },
  };
  return { api, handle };
}

export interface FakeDnrApi {
  updateDynamicRules: (...args: Array<unknown>) => Promise<void> | undefined;
  getDynamicRules: (...args: Array<unknown>) => Promise<Array<DnrRule>> | undefined;
  updateSessionRules: (...args: Array<unknown>) => Promise<void> | undefined;
  getSessionRules: (...args: Array<unknown>) => Promise<Array<DnrRule>> | undefined;
}

function isDnrRule(value: unknown): value is DnrRule {
  return isJsonObject(value) && typeof value.id === 'number';
}

function cloneDnrRule(rule: DnrRule): DnrRule {
  const cloned = jsonCloneObject(rule);
  const id = typeof cloned.id === 'number' ? cloned.id : rule.id;
  return { ...cloned, id };
}

function buildDnr(ctx: Ctx, opts: DnrOptions): Built<FakeDnrApi, DnrHandle> {
  const { host } = ctx;
  const sets = { dynamic: new Map<number, DnrRule>(), session: new Map<number, DnrRule>() };
  for (const [kind, rules] of [['dynamic', opts.dynamicRules], ['session', opts.sessionRules]] as const) {
    for (const rule of rules ?? []) sets[kind].set(Number(rule.id), cloneDnrRule(rule));
  }
  const rulesOf = (kind: 'dynamic' | 'session') => [...sets[kind].values()].sort((a, b) => Number(a.id) - Number(b.id));
  const update = (kind: 'dynamic' | 'session') => (details: unknown) => {
    const name = `declarativeNetRequest.update${kind === 'dynamic' ? 'Dynamic' : 'Session'}Rules`;
    const o = checkKeys(name, details, ['addRules', 'removeRuleIds']);
    const next = new Map(sets[kind]);
    const removeIds = Array.isArray(o.removeRuleIds) ? o.removeRuleIds : [];
    for (const id of removeIds) next.delete(intArg(name, id));
    const addRules = Array.isArray(o.addRules) ? o.addRules : [];
    for (const rawRule of addRules) {
      if (!isJsonObject(rawRule)) throw invalid(name, 'rule must be an object');
      const id = rawRule.id;
      if (typeof id !== 'number' || !Number.isInteger(id) || id < 1) throw new ChromeError(`Rule with id ${String(id)} must have an integer id of at least 1.`);
      if (next.has(id)) throw new ChromeError(`Rule with id ${id} does not have a unique ID.`);
      if (isDnrRule(rawRule)) next.set(id, cloneDnrRule(rawRule));
    }
    sets[kind] = next;
  };
  const get = (kind: 'dynamic' | 'session') => (filter: unknown = {}) => {
    const rawIds = checkKeys('declarativeNetRequest.getRules', filter, ['ruleIds']).ruleIds;
    const ids = Array.isArray(rawIds) ? rawIds.filter((id): id is number => typeof id === 'number') : undefined;
    return rulesOf(kind).filter((r) => !ids || ids.includes(Number(r.id))).map((r) => cloneDnrRule(r));
  };
  const call = <R>(name: string, impl: (...args: Array<unknown>) => R) => asyncApi<R>(host, `declarativeNetRequest.${name}`, impl);
  const api: FakeDnrApi = {
    updateDynamicRules: call('updateDynamicRules', update('dynamic')),
    getDynamicRules: call('getDynamicRules', get('dynamic')),
    updateSessionRules: call('updateSessionRules', update('session')),
    getSessionRules: call('getSessionRules', get('session')),
  };
  extend(ctx, 'declarativeNetRequest', api, opts);
  const handle: DnrHandle = {
    dynamicRules: () => rulesOf('dynamic').map((r) => cloneDnrRule(r)),
    sessionRules: () => rulesOf('session').map((r) => cloneDnrRule(r)),
  };
  return { api, handle };
}

export interface FakeActionApi {
  onClicked: FakeEvent<[TabInit]>;
  setBadgeText: (...args: Array<unknown>) => Promise<void> | undefined;
  getBadgeText: (...args: Array<unknown>) => Promise<string> | undefined;
  setBadgeBackgroundColor: (...args: Array<unknown>) => Promise<void> | undefined;
  setTitle: (...args: Array<unknown>) => Promise<void> | undefined;
}

interface ActionSlot {
  d: JsonObject;
  key: number | 'default';
}

function buildAction(ctx: Ctx, opts: ActionOptions): Built<FakeActionApi, ActionHandle> {
  const { host, world } = ctx;
  const call = <R>(name: string, impl: (...args: Array<unknown>) => R) => asyncApi<R>(host, `action.${name}`, impl);
  const texts = new Map<number | 'default', string>();
  const colors = new Map<number | 'default', JsonValue | undefined>();
  const titles = new Map<number | 'default', string>();
  const slot = (api: string, details: unknown, keys: Array<string>): ActionSlot => {
    const d = checkKeys(`action.${api}`, details, ['tabId', ...keys]);
    const key: number | 'default' = typeof d.tabId === 'number' ? d.tabId : 'default';
    return { d, key };
  };
  const onClicked = ctx.event<[TabInit]>('action.onClicked');
  const api: FakeActionApi = {
    onClicked,
    setBadgeText: call('setBadgeText', (details: unknown) => {
      const { d, key } = slot('setBadgeText', details, ['text']);
      texts.set(key, String(d.text ?? ''));
    }),
    getBadgeText: call('getBadgeText', (details: unknown = {}) => {
      const { key } = slot('getBadgeText', details, []);
      return texts.get(key) ?? texts.get('default') ?? '';
    }),
    setBadgeBackgroundColor: call('setBadgeBackgroundColor', (details: unknown) => {
      const { d, key } = slot('setBadgeBackgroundColor', details, ['color']);
      colors.set(key, cloneToJson(d.color));
    }),
    setTitle: call('setTitle', (details: unknown) => {
      const { d, key } = slot('setTitle', details, ['title']);
      titles.set(key, String(d.title ?? ''));
    }),
  };
  extend(ctx, 'action', api, opts);
  const handle: ActionHandle = {
    /** What setBadgeText stored for a tab (or the default entry). */
    badgeText: (tabId?: number) => (tabId === undefined ? texts.get('default') : (texts.get(tabId) ?? texts.get('default'))) ?? '',
    badgeColor: (tabId?: number) => (tabId === undefined ? colors.get('default') : (colors.get(tabId) ?? colors.get('default'))),
    title: (tabId?: number) => (tabId === undefined ? titles.get('default') : (titles.get(tabId) ?? titles.get('default'))),
    /** The user clicks the toolbar icon: action.onClicked fires with the tab (default: the active tab). */
    click: (tab?: TabInit) => {
      const clicked = tab ?? world.activeTab();
      if (!clicked) throw new Error('fakeChrome: fc.action.click() needs a tab, and there is no active tab (declare tabs, or pass one)');
      onClicked.dispatch(snapshot(clicked));
    },
  };
  return { api, handle };
}

// ---------------------------------------------------------------------------------------------
// The strict proxy
// ---------------------------------------------------------------------------------------------

function hintFor(ns: string, key: string): string {
  if (ns === 'tabs' && key === 'sendMessage') return 'add the content-script side with fakeChrome({ dom: { <tabId>: { <ACTION>: <reply> } } })';
  if (/^on[A-Z]/.test(key)) return `add it to fakeChrome({ ${ns}: { events: ['${key}'] } })`;
  return `add it to fakeChrome({ ${ns}: { methods: { ${key}: <result, Error, array or function> } } })`;
}

/** Reading anything that is not there throws, except symbols and the keys tools probe (then, toJSON...). */
function strict<T extends object>(host: Host, target: T, path: string, hint: (key: string) => string, absent?: Set<string>): T {
  const shown = Object.keys(target).join(', ');
  Object.defineProperty(target, INSPECT, { enumerable: false, value: () => `FakeChrome ${path} { ${shown} }` });
  return new Proxy(target, {
    get(t, key, receiver: unknown) {
      if (typeof key === 'symbol' || key in t) {
        let current: object | null = t;
        while (current !== null) {
          const desc = Object.getOwnPropertyDescriptor(current, key);
          if (desc !== undefined) {
            const raw: unknown = desc.get ? desc.get.call(receiver) : desc.value;
            return raw;
          }
          const proto: unknown = Object.getPrototypeOf(current);
          current = typeof proto === 'object' ? proto : null;
        }
        return undefined;
      }
      if (PROBES.has(key) || absent?.has(key)) return undefined;
      throw host.violation(`fakeChrome: ${path}.${key} was not declared for this test - ${hint(key)}`);
    },
  });
}

// ---------------------------------------------------------------------------------------------
// fakeChrome()
// ---------------------------------------------------------------------------------------------

export interface FakeStorageApi {
  local: StorageAreaLike;
  session: StorageAreaLike;
  onChanged: FakeEvent<[StorageChanges, 'session' | 'local']>;
}

export interface FakeChromeApi {
  tabs: FakeTabsApi;
  tabGroups: FakeTabGroupsApi;
  windows: FakeWindowsApi;
  storage: FakeStorageApi;
  runtime: FakeRuntimeApi;
  sidePanel: FakeSidePanelApi;
  scripting: FakeScriptingApi;
  debugger: FakeDebuggerApi;
  alarms: FakeAlarmsApi;
  declarativeNetRequest: FakeDnrApi;
  action: FakeActionApi;
}

export interface FakeChrome {
  /** The fake chrome object. Install it: globalThis.chrome = fc.chrome (or fc.install()). */
  readonly chrome: FakeChromeApi;
  /** Every chrome.* call the code made, in order: { api: 'tabs.group', args: [...] } (callbacks are not in args). Includes addListener/removeListener. */
  readonly calls: Array<Call>;
  /** The calls to one API, e.g. callsTo('tabs.group'). */
  callsTo(api: string): Array<Call>;
  /** Forget the calls so far (the same array object, emptied). */
  resetCalls(): void;
  /** Test mistakes the fake threw (undeclared API, exhausted script...), even if the code under test swallowed the throw. */
  readonly violations: Array<Error>;
  /** Throws if the fake ever threw a test mistake. */
  assertClean(): void;
  /** lastError messages that a callback never looked at (Chrome logs "Unchecked runtime.lastError" for them). */
  readonly uncheckedLastErrors: Array<string>;
  /** Call the listeners of an event now: fire('tabs.onCreated', tab). Returns what they returned. */
  fire(event: string, ...args: Array<unknown>): Array<EventListenerResult>;
  /** Resolves once every callback and event the fake queued has run. */
  settle(): Promise<void>;
  /** Set globalThis.chrome. Returns a function that puts back what was there. */
  install(): () => void;
  /**
   * The worker died. Its listeners are dropped, what it had queued (callbacks, promise results,
   * events) never runs, its ports disconnect (the other end hears onDisconnect), and any further
   * chrome.* call on it throws. Data in a shared store stays. Model a restart with a new
   * fakeChrome over the same store.
   */
  kill(): void;
  readonly tabs: TabsHandle;
  readonly tabGroups: TabGroupsHandle;
  readonly windows: WindowsHandle;
  readonly storage: FakeStorage;
  readonly runtime: RuntimeHandle;
  readonly sidePanel: SidePanelHandle;
  readonly debugger: DebuggerHandle;
  readonly alarms: AlarmsHandle;
  readonly declarativeNetRequest: DnrHandle;
  readonly action: ActionHandle;
  readonly dom: DomHandle;
}

export interface TabsHandle {
  list(): Array<Tab>;
  get(id: number): Tab | undefined;
  add(init?: TabInit): Tab;
  close(id: number): void;
  replace(oldId: number, init?: TabInit): Tab;
  navigate(id: number, url: string): void;
  completeLoad(id: number, details?: { title?: string }): void;
  patch(id: number, changes: JsonObject): void;
  activate(id: number): void;
}
export interface TabGroupsHandle {
  list(): Array<GroupState>;
  get(id: number): GroupState | undefined;
  add(init?: GroupInit): GroupState;
  remove(id: number): void;
}
export interface WindowsHandle {
  list(): Array<WindowState>;
  get(id: number): WindowState | undefined;
  readonly focusedId: number | undefined;
  add(init?: WindowInit): WindowState;
  focus(id: number): void;
  close(id: number): void;
}
export interface RuntimeHandle {
  send(message: unknown, sender?: JsonObject, timeoutMs?: number): Promise<JsonValue | undefined>;
  connect(info?: { name?: string }, sender?: JsonObject): FakePort;
  readonly outgoingPorts: Array<FakePort>;
}
export interface SidePanelHandle {
  optionsFor(tabId?: number): SidePanelTabOptions;
  readonly behavior: SidePanelBehavior;
  readonly opened: Array<SidePanelOpenCall>;
}
export interface DebuggerHandle {
  readonly attached: Array<number>;
  detach(tabId: number, reason?: string): void;
  event(tabId: number, method: string, params?: unknown): void;
}
export interface AlarmsHandle {
  list(): Array<AlarmState>;
  fire(name?: string): void;
}
export interface DnrHandle {
  dynamicRules(): Array<DnrRule>;
  sessionRules(): Array<DnrRule>;
}
export interface ActionHandle {
  badgeText(tabId?: number): string;
  badgeColor(tabId?: number): JsonValue | undefined;
  title(tabId?: number): string | undefined;
  click(tab?: TabInit): void;
}
export interface DomHandle {
  /** Content script on tabId answers with one function, or per message.action with scripted results. */
  set(tabId: number, handler: DomHandler): void;
  /** Add or replace the answer to one action on a tab. */
  on(tabId: number, action: string, script: Scripted): void;
  /** No content script on that tab any more (the page navigated): sendMessage fails with "Receiving end does not exist". */
  remove(tabId: number): void;
  has(tabId: number): boolean;
}

export function fakeChrome(input: FakeChromeOptions = {}): FakeChrome {
  const known = [...NAMESPACES, 'dom'];
  for (const key of Object.keys(input)) {
    if (!known.includes(key)) throw new Error(`fakeChrome: unknown namespace "${key}" in fakeChrome({...}); known: ${known.join(', ')}`);
  }
  const optionEntries = new Map<string, unknown>(Object.entries(input));
  const wants = (name: string): boolean => Boolean(optionEntries.get(name));
  const isDisabled = (name: string): boolean => optionEntries.get(name) === false;
  if (wants('dom') && !wants('tabs')) throw new Error('fakeChrome: dom needs tabs declared too (chrome.tabs.sendMessage delivers to it) - add tabs: true');
  if (isDisabled('runtime')) throw new Error('fakeChrome: chrome.runtime always exists (it carries lastError), so runtime: false is not supported');

  const host = new Host();
  const events = new Map<string, EventSlot>();
  const fx: Effects = {
    fire(how, path, ...args) {
      const event = events.get(path);
      if (!event) return;
      if (how === 'sync') event.dispatch(...args);
      else {
        host.defer(() => {
          event.dispatch(...args);
        });
      }
    },
    step(how, fn) {
      if (how === 'sync') fn();
      else host.defer(fn);
    },
  };
  const world = new World(fx);
  const ctx: Ctx = {
    host,
    world,
    events,
    event<A extends Array<unknown> = Array<unknown>>(path: string): FakeEvent<A> {
      const event = new FakeEvent<A>(path, host);
      events.set(path, event);
      return event;
    },
    runtimeId: 'abcdefghijklmnopabcdefghijklmnop',
    dom: undefined,
    hasTabs: wants('tabs'),
    workerPorts: [],
  };

  // The browser state at the start: windows, then groups, then tabs (so a tab can name a window and a group that exist).
  const runtimeOptions = options<RuntimeOptions>('runtime', input.runtime, ['id', 'manifest', 'platform', 'sendMessage']);
  const windowsOptions = options<WindowsOptions>('windows', input.windows, ['list']);
  const groupsOptions = options<TabGroupsOptions>('tabGroups', input.tabGroups, ['list']);
  const tabsOptions = options<TabsOptions>('tabs', input.tabs, ['list', 'navigation']);
  if (runtimeOptions.id !== undefined) ctx.runtimeId = runtimeOptions.id;
  for (const w of windowsOptions.list ?? []) world.seedWindow(w);
  for (const g of groupsOptions.list ?? []) world.seedGroup(g);
  for (const t of tabsOptions.list ?? []) world.seedTab(t);
  world.settleActive();
  if (tabsOptions.navigation !== undefined) world.navigation = tabsOptions.navigation;

  let domHandle: DomHandle | undefined;
  if (wants('dom')) {
    const dom = new DomRegistry(host);
    ctx.dom = dom;
    if (typeof input.dom === 'object' && input.dom !== null) {
      for (const [id, handler] of Object.entries(input.dom)) dom.set(Number(id), handler);
    }
    domHandle = {
      set: (tabId: number, handler: DomHandler) => dom.set(tabId, handler),
      on: (tabId: number, action: string, script: Scripted) => dom.on(tabId, action, script),
      remove: (tabId: number) => dom.remove(tabId),
      has: (tabId: number) => dom.has(tabId),
    };
  }

  const absent = new Set<string>();
  const declaredMap = new Map<string, object>();
  const nsHint = (key: string): string =>
    NAMESPACES.includes(key)
      ? `add it with fakeChrome({ ${key}: true })`
      : `fakeChrome has no chrome.${key} at all; add it to tests/helpers/fakeChrome.ts first`;
  const missingNs = (key: string): never => {
    throw host.violation(`fakeChrome: chrome.${key} was not declared for this test - ${nsHint(key)}`);
  };
  const undeclaredTarget = (key: string): never => {
    throw new Error(`fakeChrome: chrome.${key} was not declared`);
  };

  const runtimeBuilt = buildRuntime(ctx, runtimeOptions, wants('runtime'));
  const runtimeProxy = strict(
    host,
    runtimeBuilt.api,
    'chrome.runtime',
    (key) => (wants('runtime') ? hintFor('runtime', key) : 'chrome.runtime only has id and lastError here - declare the rest with fakeChrome({ runtime: true })')
  );
  declaredMap.set('runtime', runtimeProxy);

  interface DeclaredNamespace<A, H> {
    api: A | undefined;
    handle: H | undefined;
  }

  function declareNs<A extends object, H>(name: string, make: () => Built<A, H>): DeclaredNamespace<A, H> {
    if (isDisabled(name)) {
      absent.add(name);
      return { api: undefined, handle: undefined };
    }
    if (!wants(name)) return { api: undefined, handle: undefined };
    const built = make();
    const proxy = strict(host, built.api, `chrome.${name}`, (key) => hintFor(name, key));
    declaredMap.set(name, proxy);
    return { api: proxy, handle: built.handle };
  }

  const tabsBuilt = declareNs('tabs', () => buildTabs(ctx, tabsOptions));
  const tabGroupsBuilt = declareNs('tabGroups', () => buildTabGroups(ctx, groupsOptions));
  const windowsBuilt = declareNs('windows', () => buildWindows(ctx, windowsOptions));
  const sidePanelBuilt = declareNs('sidePanel', () => buildSidePanel(ctx, options<SidePanelOptions>('sidePanel', input.sidePanel, ['open'])));
  const scriptingBuilt = declareNs('scripting', () => buildScripting(ctx, options<ScriptingOptions>('scripting', input.scripting, ['executeScript'])));
  const debuggerBuilt = declareNs('debugger', () => buildDebugger(ctx, options<DebuggerOptions>('debugger', input.debugger, ['attach', 'commands', 'sendCommand'])));
  const alarmsBuilt = declareNs('alarms', () => buildAlarms(ctx, options<AlarmsOptions>('alarms', input.alarms, [])));
  const dnrBuilt = declareNs('declarativeNetRequest', () => buildDnr(ctx, options<DnrOptions>('declarativeNetRequest', input.declarativeNetRequest, ['dynamicRules', 'sessionRules'])));
  const actionBuilt = declareNs('action', () => buildAction(ctx, options<ActionOptions>('action', input.action, [])));

  // storage: local + session over a FakeStorage (the one given, or a private one), plus chrome.storage.onChanged.
  let store: FakeStorage | undefined;
  let connection: ReturnType<FakeStorage['connect']> | undefined;
  let storageProxy: FakeStorageApi | undefined;
  const storageInput = input.storage;
  if (storageInput === false) {
    absent.add('storage');
  } else if (storageInput) {
    const opened = storageInput instanceof FakeStorage ? storageInput : new FakeStorage(storageInput === true ? {} : storageInput);
    const connected = opened.connect(host);
    store = opened;
    connection = connected;
    const areaHint = () => 'fakeStorageSession implements get, set, remove, clear, getBytesInUse, getKeys, setAccessLevel, onChanged and QUOTA_BYTES';
    events.set('storage.onChanged', connected.onChanged);
    events.set('storage.local.onChanged', connected.local.onChanged);
    events.set('storage.session.onChanged', connected.session.onChanged);
    storageProxy = strict(
      host,
      {
        local: strict(host, connected.local, 'chrome.storage.local', areaHint),
        session: strict(host, connected.session, 'chrome.storage.session', areaHint),
        onChanged: connected.onChanged,
      },
      'chrome.storage',
      (key) =>
        key === 'sync' || key === 'managed'
          ? `only local and session exist in fakeChrome (fakeStorageSession.ts has no ${key} area)`
          : 'fakeChrome implements storage.local, storage.session and storage.onChanged only'
    );
    declaredMap.set('storage', storageProxy);
  }

  const chromeTarget: FakeChromeApi = {
    get runtime() { return runtimeProxy; },
    get tabs() { return tabsBuilt.api ?? undeclaredTarget('tabs'); },
    get tabGroups() { return tabGroupsBuilt.api ?? undeclaredTarget('tabGroups'); },
    get windows() { return windowsBuilt.api ?? undeclaredTarget('windows'); },
    get storage() { return storageProxy ?? undeclaredTarget('storage'); },
    get sidePanel() { return sidePanelBuilt.api ?? undeclaredTarget('sidePanel'); },
    get scripting() { return scriptingBuilt.api ?? undeclaredTarget('scripting'); },
    get debugger() { return debuggerBuilt.api ?? undeclaredTarget('debugger'); },
    get alarms() { return alarmsBuilt.api ?? undeclaredTarget('alarms'); },
    get declarativeNetRequest() { return dnrBuilt.api ?? undeclaredTarget('declarativeNetRequest'); },
    get action() { return actionBuilt.api ?? undeclaredTarget('action'); },
  };
  const inspectChrome = () => `FakeChrome chrome { ${Array.from(declaredMap.keys()).join(', ')} }`;
  Object.defineProperty(chromeTarget, INSPECT, { enumerable: false, configurable: true, value: inspectChrome });
  const chrome = new Proxy(chromeTarget, {
    get(_t, key, receiver: unknown) {
      if (key === INSPECT) return inspectChrome;
      if (typeof key === 'symbol' || key in Object.prototype) {
        const desc = Object.getOwnPropertyDescriptor(Object.prototype, key);
        if (!desc) return undefined;
        const raw: unknown = desc.get ? desc.get.call(receiver) : desc.value;
        return raw;
      }
      const present = declaredMap.get(key);
      if (present !== undefined) return present;
      if (PROBES.has(key) || absent.has(key)) return undefined;
      return missingNs(key);
    },
    has(_t, key) {
      return typeof key === 'string' && (declaredMap.has(key) || key in Object.prototype);
    },
    ownKeys() {
      return [...Array.from(declaredMap.keys()), INSPECT];
    },
    getOwnPropertyDescriptor(t, key) {
      if (typeof key === 'string') {
        const present = declaredMap.get(key);
        if (present !== undefined) return { configurable: true, enumerable: true, value: present };
        return undefined;
      }
      return Object.getOwnPropertyDescriptor(t, key);
    },
    set(_t, key, nextValue: unknown) {
      if (typeof key === 'string' && typeof nextValue === 'object' && nextValue !== null) {
        declaredMap.set(key, nextValue);
        return true;
      }
      return false;
    },
  });

  /** A handle exists only for a declared namespace; asking for another one says how to declare it. */
  function requireHandle<T>(name: string, found: T | undefined): T {
    if (found === undefined) throw new Error(`fakeChrome: fc.${name} is not available because ${name} was not declared - add ${name}: true to fakeChrome({...})`);
    return found;
  }

  return {
    chrome,
    calls: host.calls,
    callsTo: (api: string) => host.calls.filter((c) => c.api === api),
    resetCalls: () => {
      host.calls.length = 0;
    },
    violations: host.violations,
    assertClean: () => {
      if (host.violations.length > 0) {
        throw new Error(`fakeChrome: ${host.violations.length} test mistake(s) were thrown to the code under test:\n${host.violations.map((v) => `  - ${v.message}`).join('\n')}`);
      }
    },
    get uncheckedLastErrors() {
      return host.errors.unchecked;
    },
    fire: (event: string, ...args: Array<unknown>) => {
      const target = events.get(event);
      if (!target) throw new Error(`fakeChrome: no event "${event}" is declared (declared events: ${[...events.keys()].sort().join(', ') || 'none'})`);
      return target.dispatch(...args);
    },
    settle: () => host.settle(),
    install: () => {
      const prevDesc = Object.getOwnPropertyDescriptor(globalThis, 'chrome');
      Object.defineProperty(globalThis, 'chrome', {
        value: chrome,
        writable: true,
        configurable: true,
        enumerable: true,
      });
      return () => {
        if (prevDesc) Object.defineProperty(globalThis, 'chrome', prevDesc);
        else Reflect.deleteProperty(globalThis, 'chrome');
      };
    },
    kill: () => {
      if (host.dead) return;
      for (const port of ctx.workerPorts) port.sever(); // the other end hears onDisconnect, like a panel does when the worker stops
      connection?.kill();
      for (const event of events.values()) event.clear();
      host.kill();
    },
    get storage() {
      if (!store) throw new Error('fakeChrome: fc.storage is not available because storage was not declared - add storage: true (or a createFakeStorage() store) to fakeChrome({...})');
      return store;
    },
    get tabs() { return requireHandle('tabs', tabsBuilt.handle); },
    get tabGroups() { return requireHandle('tabGroups', tabGroupsBuilt.handle); },
    get windows() { return requireHandle('windows', windowsBuilt.handle); },
    get runtime() { return requireHandle('runtime', wants('runtime') ? runtimeBuilt.handle : undefined); },
    get sidePanel() { return requireHandle('sidePanel', sidePanelBuilt.handle); },
    get debugger() { return requireHandle('debugger', debuggerBuilt.handle); },
    get alarms() { return requireHandle('alarms', alarmsBuilt.handle); },
    get declarativeNetRequest() { return requireHandle('declarativeNetRequest', dnrBuilt.handle); },
    get action() { return requireHandle('action', actionBuilt.handle); },
    get dom() { return requireHandle('dom', domHandle); },
  };
}
