import type { JsonObject } from '../../../shared/json.ts';
import type { ActionPayload } from '../../browser/input.ts';
import type { CoordinateFrame } from '../../browser/screenshotFrame.ts';
import type { ScreenshotDeps } from '../../browser/screenshot.ts';
import type { FramePort } from '../../browser/frames.ts';
import type { CoordinateSpace } from '../../llm/coordinates.ts';
import type { ActionConfirmationRequest, ExecResult, RunRuntime } from '../../runner/runtimeRegistry.ts';
import type { FinishOutcome } from '../historyEntries.ts';

export interface TextContent {
  type: 'text';
  text: string;
}

export interface ImageContent {
  type: 'image';
  data: string;
  mediaType: 'image/jpeg' | 'image/png';
  imageId: string;
  imageWidth: number;
  imageHeight: number;
  tabId?: number;
  url?: string;
  shotKey?: string;
}

export interface CallToolResult {
  content: Array<TextContent | ImageContent>;
  isError?: boolean;
}

export interface FinishTable {
  columns: Array<string>;
  rows: Array<Array<string>>;
}

export interface ToolOutcome {
  text: string;
  image?: ImageContent;
  table?: FinishTable;
  outcome?: FinishOutcome;
  isError?: boolean;
  label?: string;
}

export interface FormTarget {
  formActionHost?: string;
  formMethod?: 'get';
}

export interface ElementSecurity {
  tag?: string;
  type?: string;
  role?: string;
  fieldKind?: string;
  isSubmitControl?: boolean;
  formTarget?: FormTarget;
  formHasMaskedField?: boolean;
  formSubmitLabel?: string;
  label?: string;
  text?: string;
}

export interface GateResult {
  refusal: string | null;
  sec: ElementSecurity | null;
}

export interface RunActionOutcome {
  ok: boolean;
  result: ToolOutcome;
  exec?: ExecResult;
}

export interface ToolHandlerInput {
  name: string;
  args: JsonObject;
  tabId: number;
  rt: RunRuntime;
  availableTools?: Array<string>;
  signal?: AbortSignal;
}

export interface ToolHandlerContext {
  assertTabAccessible(tabId: number, rt: RunRuntime): Promise<ToolOutcome | null>;
  run(tabId: number, action: ActionPayload, rt: RunRuntime): Promise<RunActionOutcome>;
  afterInteractiveAction(
    tabId: number,
    rt: RunRuntime,
    message: string,
    exec: ExecResult | undefined,
    noNavNote?: string,
    attachScreenshot?: boolean,
    forceScreenshot?: boolean
  ): Promise<ToolOutcome>;
  gateElementAction(tabId: number, tool: 'click' | 'type', args: JsonObject, label: string): Promise<GateResult>;
  takeScreenshot(tabId: number, signal?: AbortSignal): Promise<ToolOutcome>;
  clickAtCoordinates(tabId: number, args: JsonObject, rt: RunRuntime): Promise<ToolOutcome>;
  hoverAtCoordinates(tabId: number, args: JsonObject, rt: RunRuntime): Promise<ToolOutcome>;
  arrivedPageText(tabId: number, rt: RunRuntime): Promise<string>;
  attachFreshScreenshot(tabId: number, result: ToolOutcome, note: string, backgroundNote?: string, forceScreenshot?: boolean): Promise<ToolOutcome>;
  dialogNote(tabId: number): string;
  backgroundTabNote(tabId: number): string;
  dropTabState(tabId: number): void;
  clearPageCache(tabId: number): void;
  tabInScope(tabId: number, rt: RunRuntime): Promise<boolean>;
  elementLines: Map<number, Map<number, string>>;
  docIds: Map<number, string>;
  staleDocIds?: Map<number, string>;
  lastTyped: Set<number>;
  lastTextHash: Map<number, string>;
  focusSecurity(tabId: number): Promise<ElementSecurity | null>;
  requestConfirmation(req: ActionConfirmationRequest): Promise<boolean>;
  originApproved(origin: string): boolean;
  research(name: string, args: JsonObject): Promise<ToolOutcome>;
  frames: Map<number, CoordinateFrame>;
  lastShotKey: Map<number, string>;
  lastObservedTextHash: Map<number, string>;
  readonly visionUnavailable: boolean;
  readonly coordinateSpace: CoordinateSpace;
  framePort: FramePort;
  screenshotDepsFor(tabId: number, signal?: AbortSignal): ScreenshotDeps;
  handlePendingChildTab(tabId: number, rt: RunRuntime, message: string): Promise<ToolOutcome | null>;
  observed(tabId: number, text: string, exec: ExecResult | undefined, attachScreenshot?: boolean): Promise<ToolOutcome>;
  pagePreview(targetTabId?: number, signal?: AbortSignal): Promise<string>;
  savedRecords(): Array<JsonObject>;
}

export type ToolHandler = (input: ToolHandlerInput, ctx: ToolHandlerContext) => Promise<ToolOutcome>;
