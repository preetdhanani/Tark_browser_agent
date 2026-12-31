import test from 'node:test';
import assert from 'node:assert/strict';
import { TOOL_HANDLERS, dispatchToolHandler } from '../../src/background/mcp/handlers/registry.ts';
import type { ToolHandlerContext } from '../../src/background/mcp/handlers/types.ts';
import { TOOL_NAMES } from '../../src/background/mcp/tools.ts';
import type { RunRuntime } from '../../src/background/runner/runtimeRegistry.ts';
import { DEFAULT_SETTINGS } from '../../src/shared/storage.ts';

const CLIENT_SIDE_TOOLS = new Set(['update_plan', 'save_data']);

function notCalled(): never {
  throw new Error('the registry must not call the handler context for an unknown tool');
}

function stubRuntime(): RunRuntime {
  return {
    threadId: 'registry-test',
    ownerTabId: 101,
    bootId: 'boot-1',
    control: {
      pauseRequested: false,
      stopRequested: false,
      stepSignal: () => new AbortController().signal,
      abortStep: notCalled,
      isUserAbort: notCalled,
      snapshot: notCalled,
    },
    tabs: { activeTabId: 101, ownerTabId: 101 },
    windowId: 1,
    tarkGroupIds: new Map(),
    resumedAfterRestart: false,
    settings: async () => DEFAULT_SETTINGS,
    llm: { complete: notCalled },
    browser: {
      tabInfo: notCalled,
      snapshot: notCalled,
      navigate: notCalled,
      reload: notCalled,
      goBack: notCalled,
      goForward: notCalled,
      waitForTabComplete: notCalled,
      waitDomQuiet: notCalled,
      cdp: { ensureAttached: notCalled },
      clearBadges: notCalled,
      isTabInScope: notCalled,
    },
    emit: { enterNode: () => {}, setPhase: () => {} },
    clock: { now: () => 0, sleep: async () => {} },
  };
}

function stubContext(): ToolHandlerContext {
  return {
    assertTabAccessible: notCalled,
    run: notCalled,
    afterInteractiveAction: notCalled,
    gateElementAction: notCalled,
    takeScreenshot: notCalled,
    clickAtCoordinates: notCalled,
    hoverAtCoordinates: notCalled,
    arrivedPageText: notCalled,
    attachFreshScreenshot: notCalled,
    dialogNote: notCalled,
    backgroundTabNote: notCalled,
    dropTabState: notCalled,
    clearPageCache: notCalled,
    tabInScope: notCalled,
    elementLines: new Map(),
    docIds: new Map(),
    lastTyped: new Set(),
    lastTextHash: new Map(),
    focusSecurity: notCalled,
    requestConfirmation: notCalled,
    originApproved: notCalled,
    research: notCalled,
    frames: new Map(),
    lastShotKey: new Map(),
    lastObservedTextHash: new Map(),
    visionUnavailable: false,
    coordinateSpace: 'pixels',
    framePort: { inAllFrames: notCalled, injectAgent: notCalled, send: notCalled },
    screenshotDepsFor: notCalled,
    handlePendingChildTab: notCalled,
    observed: notCalled,
    pagePreview: notCalled,
    savedRecords: notCalled,
  };
}

test('every server-dispatched tool has a handler, and no client-side tool has one', () => {
  const expected = TOOL_NAMES.filter((name) => !CLIENT_SIDE_TOOLS.has(name)).sort();
  assert.deepEqual([...TOOL_HANDLERS.keys()].sort(), expected);
  for (const name of expected) {
    assert.equal(typeof TOOL_HANDLERS.get(name), 'function', `${name} is offered but has no handler`);
  }
});

test('an unknown tool is refused and names the tools it could have called', async () => {
  const input = { name: 'teleport', args: {}, tabId: 1, rt: stubRuntime() };
  const result = await dispatchToolHandler(input, stubContext());
  assert.equal(result.isError, true);
  assert.equal(result.text, `Unknown tool: teleport. Available tools: ${TOOL_NAMES.join(', ')}. Call one of these exact tool names.`);
});

test('an unknown tool lists the offered tools when the caller narrows them', async () => {
  const input = { name: 'teleport', args: {}, tabId: 1, rt: stubRuntime(), availableTools: ['read_page', 'click'] };
  const result = await dispatchToolHandler(input, stubContext());
  assert.equal(result.isError, true);
  assert.equal(result.text, 'Unknown tool: teleport. Available tools: read_page, click. Call one of these exact tool names.');
});
