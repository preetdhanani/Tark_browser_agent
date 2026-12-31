import { SAME_PICTURE_NOTE, TarkMCPServer, finishTableOf } from './server.ts';
import type { ImageContent } from './server.ts';
import type { ContentBlock } from '../llm/types.ts';
import { TARK_TOOLS, offeredToolDefs } from './tools.ts';
import type { ToolDef } from './tools.ts';
import { coordinateSpaceOf } from '../llm/coordinates.ts';
import type { CoordinateSpace } from '../llm/coordinates.ts';
import { Storage } from '../../shared/storage.ts';
import type { Settings } from '../../shared/storage.ts';
import type { JsonObject } from '../../shared/json.ts';
import { Logger } from '../../shared/logger.ts';
import { estimatePromptTokens } from '../../shared/tokens.ts';
import { createRunTelemetry } from '../runner/runTelemetry.ts';
import type { RunTelemetry } from '../runner/runTelemetry.ts';
import { extractReadableAnswer } from '../../shared/answerText.ts';
import { describeStep } from '../../shared/stepText.ts';
import { ProgressTracker, REFLECTION_TEXT, STALL_END_TEXT, STALL_FALLBACK_TEXT, STALL_TEXT, stepKey } from './progress.ts';
import { userAbortReason } from '../llm/deadline.ts';
import { ProviderError, providerNotice } from '../llm/errors.ts';
import { visionSupport } from '../llm/vision.ts';
import { normalizeEffort } from '../llm/effort.ts';
import type { EffortLevel } from '../llm/effort.ts';
import type { StreamStage, ToolReply } from '../llm/index.ts';
import { agentResponseEntry, errorEntry, executionResultEntry, elementRowLabel, finishEntry, finishOutcomeOf, mapToolToAction, screenshotResultEntry, summarizeToolResult, userGoalEntry } from './historyEntries.ts';
import type { FinishFile, FinishOutcome } from './historyEntries.ts';
import { chainBlock, nextTurnNumber, restorableRecords } from './chatChain.ts';
import { capReasoning, phasePreview } from '../../shared/thinkingSummary.ts';
import { sourceOf, untrustedTitle, wrapUntrusted } from './untrusted.ts';
import type { PendingApproval } from '../runner/AgentRunner.ts';
import type { RunRuntime } from '../runner/runtimeRegistry.ts';
import type { HistoryEntry, RunStatus } from '../types.ts';
import { KEPT_PICTURES, callUsage, capReplayReasoning, carriesPicture, fitHistoryToBudget, formatRunState, mergeConsecutiveUserMessages, messageSummary, pictureBlocks, shrinkHistoryOnOverflow, stripPictures, systemPromptText, trimPictures, withRunState } from './conversationBudget.ts';
import type { CallUsage, Message, ToolCall } from './conversationBudget.ts';
import { buildFinishFiles, clickToolFor, isTransientProviderError, loggableArguments, looksLikeContextOverflow, looksLikeImageRejection, normalizeToolName, parseToolArguments, PROVIDER_RETRY_DELAYS_MS, readErrorShape, saveRecords, toolArguments } from './modelTransport.ts';
import { modelScheduler, schedulerTargetOf } from '../runner/runScheduler.ts';

export {
  ATTACHED_FILE_RULE,
  COMPACTED_PREFIX,
  COMPACT_AT,
  COMPACT_KEEP,
  KEPT_PICTURES,
  KEPT_REASONING_ROUNDS,
  MAX_REPLAY_REASONING_CHARS,
  RUN_STATE_PREFIX,
  SOFT_BUDGET_CAP_TOKENS,
  TRIMMED_PICTURE_TEXT,
  TRIMMED_STEPS_NOTE,
  UNSEEN_PICTURE_TEXT,
  callUsage,
  capReplayReasoning,
  carriesPicture,
  compactToolResults,
  fitHistoryToBudget,
  formatRunState,
  idleRequestTokens,
  mergeConsecutiveUserMessages,
  messageSummary,
  pictureBlocks,
  stripPictures,
  systemPromptText,
  trimPictures,
  trimReasoning,
  withRunState,
} from './conversationBudget.ts';

export type {
  CallUsage,
  CompactToolResultsResult,
  FitHistoryResult,
  Message,
  MessageSummary,
  SystemPromptInput,
  ToolCall,
} from './conversationBudget.ts';

export {
  FILES_MAX,
  FILES_MAX_CHARS,
  PROVIDER_RETRY_DELAYS_MS,
  RECORDS_MAX,
  RECORDS_MAX_CHARS,
  buildFinishFiles,
  clickToolFor,
  isTransientProviderError,
  jsonProblem,
  loggableArguments,
  looksLikeContextOverflow,
  looksLikeImageRejection,
  mimeOf,
  normalizeToolName,
  parseToolArguments,
  recordFields,
  recordsCsv,
  saveRecords,
  toolArguments,
} from './modelTransport.ts';

export type {
  ErrorShape,
  ParseToolArgumentsResult,
  RecordFieldsResult,
  SaveRecordsResult,
} from './modelTransport.ts';

export interface RunRecorder {
  readonly history: Array<HistoryEntry>;
  readonly planSteps: Array<{ text: string; status: string }>;
  readonly autoApprovePlan: boolean;
  recordEntry(entry: HistoryEntry): void;
  setRunStatus(status: RunStatus, pauseReason?: 'user' | null): void;
  setPlanSteps(steps: Array<{ text: string; status: string }>): void;
  setPendingApproval(value: PendingApproval | null): void;

  resolvePendingApproval(status: RunStatus, pauseReason?: 'user' | null): void;

  endRun(status: 'idle' | 'stopped' | 'error', row: HistoryEntry | null): boolean;

  noteUsage?(usage: CallUsage): void;

  noteRunData?(data: { records?: Array<JsonObject>; pageUrl?: string }): void;

  readonly contextWindowTokens?: number;
}

const PLAN_APPROVED_TEXT = 'Plan approved. Execute the plan step by step.';
const PLAN_REJECTED_TEXT = 'Plan rejected by the user. Stop now: do not run any action.';
const PLAN_PAUSED_TEXT = 'The run was paused while the plan waited for approval. Call update_plan again to ask the user to approve it.';

export const PLAN_FIRST_TEXT = 'Error: manual approval is on. Call update_plan with your plan first: no other tool runs until the user approves it.';

const REASONING_LOG_CHARS = 4000;

const MAX_CONSECUTIVE_EMPTY_RETRIES = 2;
const MAX_TOTAL_EMPTY_RETRIES = 4;

const EMPTY_REPLY_NUDGE = 'Your last reply was empty. Immediately emit one tool call, or call finish with your answer. Do not answer with text alone.';
const EMPTY_LENGTH_NUDGE = 'Your last reply hit the output limit before it made a tool call. Keep reasoning very short and immediately emit one tool call, or call finish with your answer. Do not answer with text alone.';

export const STEP_LIMIT_TEXT = (steps: number) => `STEP LIMIT: you have used all ${steps} steps of this run. Call finish now with what you found so far, and say what is still missing.`;

export const TEXT_ANSWER_TEXT = 'You answered in text, not with a tool. If the task is done or you cannot go on, call finish with that answer and an outcome ("done", "partial" or "blocked"), and records_file or files if the user asked for a file. Otherwise call the next tool.';

export const FINISH_OUTCOME_TEXT = 'Error: finish needs an outcome. Use "done" if you did what the user asked, "partial" if you did only part of it or could not check your answer, or "blocked" if you could not do it. Call finish again with the same answer and the outcome.';

export const FINISH_ANSWER_TEXT = 'Error: finish needs an answer for the user. Call finish again with the same outcome and the answer: what you found or did, written for a person to read.';

export const NOT_RUN_TEXT = 'Not run: the run was paused before this call. Call it again if it is still needed.';

type ToolResult = { text: string; image?: ImageContent; table?: { columns: Array<string>; rows: Array<Array<string>> }; isError?: boolean; label?: string; outcome?: FinishOutcome; saved?: number };

interface ToolCallOutcome {
  done: boolean;
  interrupted?: boolean;
  failed?: boolean;
  pageChanged?: boolean;
  reflect?: boolean;
  stall?: 0 | 1 | 2;
  consumedReasoning?: boolean;
  content: string;
  image?: ImageContent;
  table?: { columns: Array<string>; rows: Array<Array<string>> };
}

export class TarkMCPClient {
  private server: TarkMCPServer;
  private runtime: RunRuntime;
  private runner: RunRecorder;
  private messageHistory: Array<Message> = [];
  private isRunning = false;
  private step = 0;
  private currentPageUrl = '';
  private currentPageTitle = '';

  private resolvedModel?: string;

  private systemInstructions = '';

  private loopGeneration = 0;

  private loopAbort: AbortController | null = null;

  private runAbort: AbortController | null = null;

  private turnReady = false;

  private pendingPrompt = '';

  private planApproved = false;

  private modelCalls = 0;

  private effort: EffortLevel = 'auto';

  private planApprovalResolve: ((approved: boolean) => void) | null = null;

  private progress = new ProgressTracker();

  private task = '';

  private records: Array<JsonObject> = [];

  private restoredFrom: number | null = null;

  private compactedKeys = new Set<string>();

  private stalledOut = false;

  private textNudged = false;

  private hadEarlierTurn = false;

  private consecutiveEmpty = 0;

  private totalEmpty = 0;

  private emptyNudge: string | null = null;

  private telemetry: RunTelemetry = createRunTelemetry();

  private blockShotKeys = new WeakMap<ContentBlock, string>();

  private get log() {
    return Logger.forSession(String(this.runtime.tabs.ownerTabId));
  }

  private lastPhase = 'Inspecting the page...';

  constructor(runtime: RunRuntime, runner: RunRecorder) {
    this.runtime = runtime;
    this.runner = runner;
    this.server = new TarkMCPServer();
    this.server.setRuntime(runtime);
    this.server.setRecordsProvider(() => this.records);
  }

  setScreenshotDeps(factory: Parameters<TarkMCPServer['setScreenshotDeps']>[0]) {
    this.server.setScreenshotDeps(factory);
  }

  async getScreenshot(imageId: string): Promise<{ data: string; mediaType: string } | null> {
    return this.server.getScreenshot(imageId);
  }

  releaseTranscript(): void {
    this.messageHistory = [];
    this.compactedKeys.clear();
    this.blockShotKeys = new WeakMap<ContentBlock, string>();
  }

  async startTask(userPrompt: string, { startPaused = false, effort = 'auto' }: { startPaused?: boolean; effort?: EffortLevel | string } = {}) {
    if (this.isRunning) return;
    this.isRunning = true;
    this.pendingPrompt = userPrompt;
    this.turnReady = false;
    this.runAbort = new AbortController();
    this.effort = normalizeEffort(effort);
    this.messageHistory = [];
    this.blockShotKeys = new WeakMap<ContentBlock, string>();
    this.step = 0;
    this.planApproved = false;
    this.modelCalls = 0;
    this.telemetry.reset();
    this.progress.reset();
    this.task = String(userPrompt || '').trim();

    const restored = restorableRecords(this.runner.history);
    this.records = restored ? restored.records : [];
    this.restoredFrom = restored ? restored.turn : null;
    if (restored) this.runner.noteRunData?.({ records: this.records });
    this.compactedKeys.clear();
    this.stalledOut = false;
    this.textNudged = false;
    this.hadEarlierTurn = false;
    this.consecutiveEmpty = 0;
    this.totalEmpty = 0;
    this.emptyNudge = null;
    this.lastPhase = 'Inspecting the page...';

    try {
      await this.beginTurn(userPrompt);
      if (startPaused || !this.isRunning) {
        this.isRunning = false;
        return;
      }
      await this.runLoop(this.newLoop());
    } catch (error) {

      this.log.error('MCP Client', 'Error starting the task', error);
      const errMsg = error instanceof Error ? error.message : String(error);
      if (this.isRunning) await this.onRunError(errMsg);
    }
  }

  private async beginTurn(userPrompt: string) {
    const signal = this.runAbort?.signal;
    const stopped = () => !this.isRunning || Boolean(signal?.aborted);

    const tabId = this.runtime.tabs.activeTabId ?? this.runtime.tabs.ownerTabId;
    const info = tabId ? await this.runtime.browser.tabInfo(tabId) : null;
    if (stopped()) return;
    this.currentPageTitle = info?.title || '';
    this.currentPageUrl = info?.url || '';

    const previewText = await this.server.pagePreview(undefined, signal);
    if (stopped()) return;
    this.runner.noteRunData?.({ pageUrl: this.currentPageUrl });

    const settings = await Storage.getSettings();
    if (stopped()) return;
    this.systemInstructions = (settings.systemInstructions || '').trim();

    this.researchEnabled = settings.research?.enabled !== false;

    this.coordinateSpace = coordinateSpaceOf(settings);
    this.server.setCoordinateSpace(this.coordinateSpace);

    if (await visionSupport(settings, signal).catch(() => 'unknown') === 'no') this.server.setVisionUnavailable();
    if (stopped()) return;

    let opening: ImageContent | undefined;
    if (tabId && !this.server.isVisionUnavailable() && !stopped()) {
      try {
        const shot = await this.callTool('take_screenshot', {}, undefined, signal);
        if (shot.image && !shot.isError) {
          opening = shot.image;
          this.server.pinScreenshot(opening.imageId);
        }
      } catch (error) {
        this.log.warn('MCP Client', 'Opening screenshot failed', { error: error instanceof Error ? error.message : String(error) });
      }
    }
    if (stopped()) return;

    const chain = chainBlock(this.runner.history, this.runner.contextWindowTokens);
    this.hadEarlierTurn = Boolean(chain);
    const previewBody = previewText.length > 2000
      ? `${previewText.slice(0, 2000)}\n[preview truncated at 2000 of ${previewText.length} chars - call read_page for the full text]`
      : previewText;
    const wrappedPreview = previewBody ? wrapUntrusted(sourceOf(this.currentPageUrl), previewBody) : '(empty)';
    const openingTitle = this.currentPageTitle ? `\n${untrustedTitle(this.currentPageUrl, this.currentPageTitle)}` : '';
    this.messageHistory.push(
      { role: 'system', content: this.buildSystemPrompt() },
      {
        role: 'user',
        content: `${chain ? `${chain}\n\n` : ''}TASK: ${userPrompt}\n\nCURRENT PAGE: ${this.currentPageUrl}${openingTitle}\n\nOPENING PAGE PREVIEW (partial opening text only - summary/dashboard widgets may omit rows or conflict with full lists; call read_page for full text or query_table to inspect/aggregate tables):\n${wrappedPreview}`
      }
    );
    if (opening) {
      this.messageHistory.push({ role: 'user', content: this.buildPictureBlocks([opening]) });
    }

    if (stopped()) return;
    const turn = nextTurnNumber(this.runner.history);
    this.runner.recordEntry(userGoalEntry(turn, userPrompt, opening));
    this.turnReady = true;
  }

  private buildSystemPrompt(): string {
    return systemPromptText({
      instructions: this.systemInstructions,
      tabId: this.runtime.tabs.activeTabId ?? this.runtime.tabs.ownerTabId,
      url: this.currentPageUrl,
      title: this.currentPageTitle,
      autoApprovePlan: this.runner.autoApprovePlan,
      research: this.researchEnabled,
      vision: !this.server.isVisionUnavailable(),
      space: this.coordinateSpace
    });
  }

  private newLoop(): number {
    this.loopAbort = new AbortController();
    this.loopGeneration += 1;
    return this.loopGeneration;
  }

  private isLive(generation: number): boolean {
    return this.isRunning && generation === this.loopGeneration;
  }

  private async runLoop(generation: number): Promise<void> {
    try {
      while (this.isLive(generation)) {
        const settings = await Storage.getSettings();

        const maxSteps = Number(settings.maxSteps) > 0 ? Number(settings.maxSteps) : 250;
        this.maxStepsSeen = maxSteps;

        const finishOnly = this.step >= maxSteps ? 'limit' : this.stalledOut ? 'stall' : null;
        const atLimit = finishOnly !== null;
        this.atStepLimit = atLimit;
        if (finishOnly === 'limit') this.messageHistory.push({ role: 'user', content: STEP_LIMIT_TEXT(maxSteps) });
        if (finishOnly === 'stall') {
          this.messageHistory.push({ role: 'user', content: STALL_END_TEXT });
          this.log.event('agent', 'Agent', 'The run stalled twice: its last round may only finish', { step: this.step, note: STALL_END_TEXT });
        }
        const response = await this.callProviderWithTools(settings, atLimit, this.effort);
        if (!this.isLive(generation)) return;

        this.resolvedModel = response.resolvedModel;
        let pendingSpaceAfterRound: CoordinateSpace | null = null;
        if (coordinateSpaceOf(settings) === 'pixels' && response.resolvedModel && response.resolvedModel !== String(settings.model || '')) {
          const nextSpace = coordinateSpaceOf({ ...settings, model: response.resolvedModel });
          if (nextSpace !== this.coordinateSpace) {
            if (this.coordinateSpace === 'pixels' && nextSpace === 'per-mille') {
              this.applyCoordinateSpace(nextSpace);
            } else {
              pendingSpaceAfterRound = nextSpace;
            }
          }
        }

        const trimmedText = response.text?.trim() || '';

        const allowedToolNames = atLimit ? ['finish'] : this.offeredTools().map((t) => t.name);
        if (response.tool_calls?.length) {
          response.tool_calls = response.tool_calls.map((call) => ({
            ...call,
            function: { ...call.function, name: normalizeToolName(call.function.name, allowedToolNames) }
          }));
        }

        const calls = atLimit
          ? (response.tool_calls || []).filter((call) => call.function.name === 'finish')
          : response.tool_calls;

        if (atLimit && (!calls || calls.length === 0)) {
          const fallback = finishOnly === 'stall' ? STALL_FALLBACK_TEXT : `The run stopped at its limit of ${maxSteps} steps before the task was done.`;
          await this.onTaskComplete(response.text?.trim() || fallback, undefined, 'partial');
          return;
        }

        if (atLimit) response.tool_calls = calls;

        if (pendingSpaceAfterRound !== null && (!calls || calls.length === 0)) {
          this.applyCoordinateSpace(pendingSpaceAfterRound);
        }

        if (!this.isLive(generation)) return;

        if (calls && calls.length > 0) {
          this.consecutiveEmpty = 0;
          this.emptyNudge = null;
          const assistantMsg: Message = {
            role: 'assistant',
            content: response.text || '',
            tool_calls: calls,
          };
          const activeProvider = String(settings.provider || '');
          const hasOpaqueReasoning = Boolean(
            (response.reasoningDetails && response.reasoningDetails.length > 0)
            || (response.thinkingBlocks && response.thinkingBlocks.length > 0)
          );
          if (!hasOpaqueReasoning && activeProvider !== 'gemini' && activeProvider !== 'anthropic' && typeof response.reasoning === 'string' && response.reasoning.trim().length > 0) {
            assistantMsg.reasoning_content = capReplayReasoning(response.reasoning);
          }
          if (response.reasoningDetails) assistantMsg.reasoning_details = response.reasoningDetails;
          if (response.thinkingBlocks?.length) assistantMsg.thinkingBlocks = response.thinkingBlocks;
          this.messageHistory.push(assistantMsg);
          const results: Array<Message> = [];
          const pictures: Array<ImageContent> = [];
          let interrupted = false;
          let shortCircuit = false;
          let reflect = false;
          let stall: 0 | 1 | 2 = 0;
          let roundReasoning = capReasoning(response.reasoning || '');
          let hadToolSuccess = false;
          for (const toolCall of calls) {

            if (interrupted || !this.isLive(generation)) {
              interrupted = true;
              results.push({ role: 'tool', tool_call_id: toolCall.id, content: NOT_RUN_TEXT });
              continue;
            }
            if (shortCircuit) {
              results.push({
                role: 'tool',
                tool_call_id: toolCall.id,
                content: 'Skipped: an earlier tool call in this turn failed or changed the page or tab. Inspect the updated state before calling this tool.'
              });
              continue;
            }
            const outcome = await this.executeToolCall(toolCall, roundReasoning, allowedToolNames, pictures);
            if (outcome.consumedReasoning) roundReasoning = '';
            if (outcome.done) return;
            if (!outcome.failed) hadToolSuccess = true;
            results.push({ role: 'tool', tool_call_id: toolCall.id, content: outcome.content });
            if (outcome.image) pictures.push(outcome.image);
            if (outcome.interrupted) interrupted = true;
            if (outcome.failed || outcome.pageChanged) shortCircuit = true;
            if (outcome.reflect) reflect = true;
            if (outcome.stall && outcome.stall > stall) stall = outcome.stall;
          }
          if (hadToolSuccess) this.textNudged = false;
          if (pendingSpaceAfterRound !== null) {
            this.applyCoordinateSpace(pendingSpaceAfterRound);
          }
          if (!this.isLive(generation) && (generation !== this.loopGeneration || this.messageHistory.length === 0)) return;

          if (pictures.length > 0) results.push({ role: 'user', content: this.buildPictureBlocks(pictures) });

          if (stall === 2) {
            this.stalledOut = true;
          } else if (reflect) {
            results.push({ role: 'user', content: REFLECTION_TEXT });
            this.log.event('agent', 'Agent', 'Asked the model to reflect: its last steps changed nothing on the page', { step: this.step, note: REFLECTION_TEXT });
          } else if (stall === 1) {
            results.push({ role: 'user', content: STALL_TEXT });
            this.log.event('agent', 'Agent', 'Told the model it stalled: its last steps brought no new data and finished no plan step', { step: this.step, note: STALL_TEXT });
          }
          this.messageHistory.push(...results);
          if (pictures.length > 0) this.messageHistory = trimPictures(this.messageHistory, KEPT_PICTURES);
          if (interrupted) return;
        } else if (trimmedText) {
          this.consecutiveEmpty = 0;
          this.emptyNudge = null;

          const textMsg: Message = {
            role: 'assistant',
            content: response.text ?? '',
          };
          if (response.thinkingBlocks?.length) textMsg.thinkingBlocks = response.thinkingBlocks;
          this.messageHistory.push(textMsg);

          if (!atLimit && (this.step > 0 || this.hadEarlierTurn) && !this.textNudged) {
            this.textNudged = true;
            this.messageHistory.push({ role: 'user', content: TEXT_ANSWER_TEXT });
            this.log.event('agent', 'Agent', 'The model answered in text after its steps: asked it to finish with an outcome', { step: this.step, note: TEXT_ANSWER_TEXT });
            continue;
          }
          await this.onTaskComplete(response.text ?? '');
          return;
        } else {
          const nextConsecutive = this.consecutiveEmpty + 1;
          if (nextConsecutive > MAX_CONSECUTIVE_EMPTY_RETRIES || this.totalEmpty + 1 > MAX_TOTAL_EMPTY_RETRIES) {
            await this.onRunError('The model returned neither a tool call nor text.');
            return;
          }
          this.consecutiveEmpty = nextConsecutive;
          this.totalEmpty += 1;
          this.telemetry.recordEmptyRetry();
          const hitOutputLimit = response.finishReason === 'length';
          this.setPhase(hitOutputLimit
            ? `Model hit output limit while thinking; retrying (${nextConsecutive} of ${MAX_CONSECUTIVE_EMPTY_RETRIES})...`
            : `Model returned an empty reply; retrying (${nextConsecutive} of ${MAX_CONSECUTIVE_EMPTY_RETRIES})...`);
          this.emptyNudge = hitOutputLimit ? EMPTY_LENGTH_NUDGE : EMPTY_REPLY_NUDGE;
          this.log.event('agent', 'Agent', hitOutputLimit
            ? 'The model hit its output limit before calling a tool: retrying with a shorter-reasoning nudge'
            : 'The model returned an empty reply: retrying with a tool-call nudge', { step: this.step, attempt: nextConsecutive, total: this.totalEmpty, finishReason: response.finishReason ?? null, rawFinishReason: response.rawFinishReason ?? null });
          continue;
        }
      }
    } catch (error) {

      if (!this.isLive(generation)) return;
      this.log.error('MCP Client', 'Error in tool loop', error);
      const errMsg = error instanceof Error ? error.message : String(error);
      const notice = error instanceof Error ? providerNotice(error) : undefined;
      const advice = error instanceof ProviderError && error.issue === 'insufficient_balance'
        ? 'Check your provider balance or select another model.'
        : 'Try again later or select another model.';
      await this.onRunError(notice ? `${notice}. ${advice}` : errMsg);
    }
  }

  private async callProviderWithTools(settings: Settings, finishOnly = false, effort: EffortLevel = this.effort): Promise<ToolReply> {
    const signal = this.loopAbort?.signal;
    let timeoutRetried = false;
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.callProviderOnce(settings, finishOnly, effort);
      } catch (error) {
        const info = readErrorShape(error);
        const msg = error instanceof Error ? error.message : (info.message || String(error));
        if (info.name === 'ProviderTimeoutError' && !timeoutRetried && !signal?.aborted) {
          timeoutRetried = true;
          this.log.warn('MCP Client', `${msg} Trying once more.`);
          this.telemetry.recordProviderRetry();
          continue;
        }
        const baseDelay = PROVIDER_RETRY_DELAYS_MS[attempt];
        if (baseDelay === undefined || signal?.aborted || !isTransientProviderError(error)) throw error;
        const hinted = typeof info.retryAfterMs === 'number' && Number.isFinite(info.retryAfterMs) && info.retryAfterMs > 0 ? info.retryAfterMs : 0;
        const delay = Math.min(Math.max(baseDelay, hinted), 60_000);
        this.log.warn('MCP Client', `The provider failed (${msg}); retry ${attempt + 1} of ${PROVIDER_RETRY_DELAYS_MS.length} in ${delay / 1000}s`);
        this.telemetry.recordProviderRetry();
        const previousPhase = this.lastPhase;
        const notice = error instanceof Error ? providerNotice(error) : undefined;
        this.setPhase(`${notice ?? 'Model request failed'}; retrying (${attempt + 1}/${PROVIDER_RETRY_DELAYS_MS.length}) in ${Math.round(delay / 1000)}s...`);
        await this.runtime.clock.sleep(delay, signal);
        if (signal?.aborted) throw error;
        this.setPhase(previousPhase);
      }
    }
  }

  private async callProviderOnce(settings: Settings, finishOnly: boolean, effort: EffortLevel): Promise<ToolReply> {
    this.modelCalls += 1;
    const round = this.modelCalls;
    const model = String(settings.model || '');
    const started = Date.now();
    const request = {
      messageCount: this.messageHistory.length,
      messages: this.messageHistory.map(messageSummary),
      tools: (finishOnly ? TARK_TOOLS.filter((tool) => tool.name === 'finish') : this.offeredTools()).map((tool) => tool.name)
    };

    this.log.event('llm', 'Model', `Model call ${round} started (${model})`, { round, provider: settings.provider, model, messageCount: request.messageCount, tools: request.tools });
    const target = schedulerTargetOf(settings.provider, settings);
    let previousPhase = this.lastPhase;
    let queued = false;
    try {
      const reply = await modelScheduler.runWithSlot({
        key: target.key,
        limit: target.limit,
        signal: this.loopAbort?.signal,
        onQueued: (aheadCount) => {
          previousPhase = this.lastPhase;
          queued = true;
          this.setPhase(`Waiting for model slot (${aheadCount} ahead)...`);
        }
      }, async () => {
        if (queued) {
          this.setPhase(previousPhase);
          queued = false;
        }
        this.emitLivePhase('Waiting for model...');
        let lastStage: StreamStage | null = null;
        let lastStageAt = 0;
        const onStage = (stage: StreamStage) => {
          if (!this.isRunning || this.loopAbort?.signal.aborted) return;
          const now = Date.now();
          if (stage === lastStage && now - lastStageAt < 1500) return;
          lastStage = stage;
          lastStageAt = now;
          const secs = Math.floor((now - started) / 1000);
          const label = stage === 'thinking' ? 'Thinking...' : stage === 'tool' ? 'Preparing action...' : 'Writing reply...';
          this.emitLivePhase(secs > 0 ? `${label} ${secs}s` : label);
        };
        return await this.requestModel(settings, finishOnly, effort, onStage);
      });
      const calls = reply.tool_calls || [];
      const said = calls.length
        ? `chose ${calls.map((call) => call.function.name).join(', ')}`
        : 'answered in text';
      const eventMeta: JsonObject = {
        round,
        provider: settings.provider,
        model,
        durationMs: Date.now() - started,
        request: {
          messageCount: request.messageCount,
          messages: request.messages.map((m) => {
            const out: JsonObject = { role: m.role, chars: m.chars, text: m.text };
            if (m.pictures !== undefined) out.pictures = m.pictures;
            if (m.tool_calls !== undefined) out.tool_calls = m.tool_calls;
            if (m.tool_call_id !== undefined) out.tool_call_id = m.tool_call_id;
            return out;
          }),
          tools: request.tools,
        },
        effort: {
          chosen: this.effort,
          round: effort,
          sent: reply.effortSent ? { dialect: reply.effortSent.dialect, level: reply.effortSent.level, source: reply.effortSent.source, fields: reply.effortSent.fields } : null,
        },
        response: calls.length
          ? { tool_calls: calls.map((call) => ({ id: call.id, name: call.function.name, arguments: loggableArguments(call.function.name, toolArguments(call.function.arguments)) })) }
          : { text: reply.text || '' },
        finishReason: reply.finishReason ?? null,
        rawFinishReason: reply.rawFinishReason ?? null,
        reasoningChars: reply.reasoning?.length || 0
      };
      if (reply.resolvedModel) eventMeta.resolvedModel = reply.resolvedModel;
      if (reply.reasoning) eventMeta.reasoning = reply.reasoning.slice(0, REASONING_LOG_CHARS);
      if (reply.usage) eventMeta.usage = { promptTokens: reply.usage.promptTokens, outputTokens: reply.usage.outputTokens };
      this.log.event('llm', 'Model', `Model call ${round} (${model}): ${said}`, eventMeta);
      return reply;
    } catch (error) {
      if (queued) this.setPhase(previousPhase);
      const msg = error instanceof Error ? error.message : String(error);
      if (!this.loopAbort?.signal.aborted) {
        this.log.event('llm', 'Model', `Model call ${round} (${model}) failed: ${msg.slice(0, 200)}`, {
          round, provider: settings.provider, model, durationMs: Date.now() - started, request, error: msg
        }, 'WARN');
      }
      throw error;
    }
  }

  private async requestModel(settings: Settings, finishOnly: boolean, effort: EffortLevel, onStage?: (stage: StreamStage) => void): Promise<ToolReply> {
    const { callProviderWithTools } = await import('../llm/index.ts');
    let tools = finishOnly ? TARK_TOOLS.filter((tool) => tool.name === 'finish') : this.offeredTools();
    const signal = this.loopAbort?.signal;

    let request = this.requestHistory(this.messageHistory, tools);
    for (let attempt = 0; ; attempt++) {
      try {
        const reply = await callProviderWithTools(settings.provider, settings, request.messages, '', {
          tools,
          toolChoice: 'auto',
          signal,
          effort,
          onStage
        });
        if (this.isRunning) this.runner.noteUsage?.(callUsage(reply, { messages: request.messages, tools }, String(settings.provider || '')));
        return reply;
      } catch (error) {
        if (signal?.aborted) throw error;
        const info = readErrorShape(error);
        const errMsg = error instanceof Error ? error.message : (info.message || String(error));
        if (looksLikeContextOverflow(info)) {
          if (attempt === 0) {
            const reduced = shrinkHistoryOnOverflow(request.fitted, tools, this.runner.contextWindowTokens);
            const retry = this.requestHistory(reduced, tools);
            if (estimatePromptTokens(retry.messages) < estimatePromptTokens(request.messages)) {
              this.log.warn('MCP Client', `Context window exceeded (${errMsg}). Retrying once with a shorter history.`);
              this.messageHistory = reduced;
              request = retry;
              continue;
            }
          }
          throw new Error(`The request exceeds the model's context window. Shorten the task or choose a model with a larger context window. ${errMsg}`, { cause: error });
        }
        if (attempt > 0 || !request.messages.some(carriesPicture)) throw error;
        const screeningOutage = error instanceof ProviderError && error.issue === 'screening_unavailable';
        if (!screeningOutage && !looksLikeImageRejection(errMsg)) throw error;

        this.log.info('MCP Client', 'Retrying with page text only', { reason: errMsg });
        this.emitLivePhase('Retrying with page text only...');
        this.server.setVisionUnavailable();
        this.messageHistory = stripPictures(this.messageHistory);
        this.messageHistory[0] = { role: 'system', content: this.buildSystemPrompt() };
        if (!finishOnly) tools = this.offeredTools();
        request = this.requestHistory(this.messageHistory, tools);
      }
    }
  }

  private requestHistory(history: Array<Message>, tools: Array<ToolDef>) {
    const fitted = fitHistoryToBudget(history, tools, this.runner.contextWindowTokens);
    this.compactedKeys = fitted.compacted;
    const messages = withRunState(fitted.history, this.runStateText());
    if (this.emptyNudge) messages.push({ role: 'user', content: this.emptyNudge });
    const merged = mergeConsecutiveUserMessages(messages);
    const opening = merged.find((message) => message.role === 'user');
    if (opening && Array.isArray(opening.content) && carriesPicture(opening)) {
      const text = this.hadEarlierTurn
        ? 'Opening screenshot of the current screen is attached. Inspect it before planning or acting on the page.'
        : 'Opening screenshot of the current screen is attached. Inspect it carefully first before making your plan and choosing your first action.';
      opening.content = [...opening.content, { type: 'text', text }];
    }
    return { fitted: fitted.history, messages: merged };
  }

  private setPhase(text: string): void {
    this.lastPhase = text;
    this.runtime.emit?.setPhase?.(text);
  }

  private emitLivePhase(text: string): void {
    this.runtime.emit?.setPhase?.(text);
  }

  runStateText(): string {
    const activeTabId = this.runtime.tabs.activeTabId ?? this.runtime.tabs.ownerTabId;
    return formatRunState({
      task: this.task,
      planSteps: this.runner.planSteps,
      records: this.records,
      step: this.step,
      maxSteps: this.maxStepsSeen,
      sinceProgress: this.progress.stepsSinceProgress,
      restoredFrom: this.restoredFrom,
      activeTabId,
      ownerTabId: this.runtime.tabs.ownerTabId,
      pageUrl: this.currentPageUrl,
      pageTitle: this.currentPageTitle,
      openTabCount: this.runtime.tabs.sessionTabs?.size ?? 1
    });
  }

  private maxStepsSeen = 250;

  private offeredTools(): Array<ToolDef> {
    const tools = offeredToolDefs({ research: this.researchEnabled, vision: !this.server.isVisionUnavailable() });
    return tools.map((tool) => (
      tool.name === 'click' || tool.name === 'hover' || tool.name === 'scroll'
        ? clickToolFor(tool, this.coordinateSpace)
        : tool
    ));
  }

  private researchEnabled = true;

  private atStepLimit = false;

  private coordinateSpace: CoordinateSpace = 'pixels';

  private applyCoordinateSpace(space: CoordinateSpace): void {
    this.coordinateSpace = space;
    this.server.setCoordinateSpace(space);
    if (this.messageHistory[0]?.role === 'system') {
      this.messageHistory[0] = { role: 'system', content: this.buildSystemPrompt() };
    }
  }

  private buildPictureBlocks(pictures: Array<ImageContent>): Array<ContentBlock> {
    const blocks = pictureBlocks(pictures, this.coordinateSpace);
    let picIndex = 0;
    for (const block of blocks) {
      if (block.type !== 'image_url') continue;
      const picture = pictures[picIndex++];
      if (picture?.shotKey) this.blockShotKeys.set(block, picture.shotKey);
    }
    return blocks;
  }

  private hasLiveMatchingPicture(image: ImageContent, pendingPictures: Array<ImageContent>): boolean {
    const tools = this.atStepLimit ? TARK_TOOLS.filter((tool) => tool.name === 'finish') : this.offeredTools();
    const pendingMsg: Array<Message> = pendingPictures.length > 0
      ? [{ role: 'user', content: this.buildPictureBlocks(pendingPictures) }]
      : [];
    const fitted = fitHistoryToBudget([...this.messageHistory, ...pendingMsg], tools, this.runner.contextWindowTokens);
    const targetUrl = `data:${image.mediaType};base64,${image.data}`;
    for (const msg of fitted.history) {
      if (!carriesPicture(msg) || !Array.isArray(msg.content)) continue;
      for (const block of msg.content) {
        if (block.type !== 'image_url') continue;
        const blockKey = this.blockShotKeys.get(block);
        if (image.shotKey && blockKey) {
          if (blockKey === image.shotKey) return true;
        } else if (block.image_url.url === targetUrl) {
          return true;
        }
      }
    }
    return false;
  }

  private async executeToolCall(toolCall: ToolCall, reasoning = '', availableTools?: Array<string>, pendingPictures: Array<ImageContent> = []): Promise<ToolCallOutcome> {
    const started = Date.now();
    try {
      return await this.executeToolCallInner(toolCall, reasoning, availableTools, started, pendingPictures);
    } finally {
      this.telemetry.recordStepLatency(Date.now() - started);
    }
  }

  private async executeToolCallInner(toolCall: ToolCall, reasoning: string, availableTools: Array<string> | undefined, started: number, pendingPictures: Array<ImageContent>): Promise<ToolCallOutcome> {
    const name = toolCall.function.name;
    this.step += 1;
    const parsedArgs = parseToolArguments(toolCall.function.arguments);
    if (!parsedArgs.ok) {
      const errText = `Error: invalid JSON arguments for ${name} (${parsedArgs.error}). Call ${name} again with valid JSON.`;
      this.log.event('tool', 'Agent', `${name} - failed: ${errText.slice(0, 160)}`, {
        step: this.step,
        tool: name,
        arguments: {},
        result: { ok: false, text: errText },
        durationMs: Date.now() - started
      }, 'WARN');
      return { done: false, failed: true, content: errText };
    }
    const args = toolArguments(toolCall.function.arguments);
    const tabId = this.runtime.tabs.activeTabId ?? this.runtime.tabs.ownerTabId;
    const urlBefore = this.currentPageUrl;
    const preElementLabel = args.element_id !== undefined && args.element_id !== null
      ? this.server.elementLabel(tabId, args.element_id)
      : '';
    const sentence = describeStep(name, args, preElementLabel);

    interface StepLogExtra {
      page?: { url: string };
      picture?: { width: number; height: number; mediaType: string };
    }
    const logStep = (ok: boolean, text: string, extra?: StepLogExtra) => {
      const meta: JsonObject = {
        step: this.step,
        tool: name,
        arguments: loggableArguments(name, args),
        result: { ok, text },
        durationMs: Date.now() - started,
      };
      if (extra?.page) meta.page = extra.page;
      if (extra?.picture) meta.picture = extra.picture;
      this.log.event('tool', 'Agent', ok ? sentence : `${sentence} - failed: ${text.replace(/^Error:\s*/, '').slice(0, 160)}`, meta, ok ? 'INFO' : 'WARN');
    };

    if (name === 'finish' && !finishOutcomeOf(args.outcome)) {
      if (this.atStepLimit) {
        args.outcome = 'partial';
      } else {
        logStep(false, FINISH_OUTCOME_TEXT);
        return { done: false, failed: true, content: FINISH_OUTCOME_TEXT };
      }
    }

    if (name === 'finish' && !(typeof args.answer === 'string' && args.answer.trim())) {
      if (this.atStepLimit) {
        args.answer = 'The run ended without an answer.';
      } else {
        logStep(false, FINISH_ANSWER_TEXT);
        return { done: false, failed: true, content: FINISH_ANSWER_TEXT };
      }
    }

    let files: Array<FinishFile> = [];
    if (name === 'finish') {
      const built = this.finishFiles(args);
      if (typeof built === 'string') {
        if (!this.atStepLimit) {
          logStep(false, built);
          return { done: false, failed: true, content: built };
        }
        args.answer = `${String(args.answer || '')}\n\n(The file could not be made: ${built.replace(/^Error:\s*/, '')})`;
      } else {
        files = built;
      }
    }

    let table: { columns: Array<string>; rows: Array<Array<string>> } | undefined;
    if (name === 'finish') {
      const checked = finishTableOf(args.table);
      if (typeof checked === 'string') {
        if (!this.atStepLimit) {
          logStep(false, checked);
          return { done: false, failed: true, content: checked };
        }
        args.answer = `${String(args.answer || '')}\n\n(The table was left out: it did not have the shape { columns, rows } of strings.)`;
        delete args.table;
      } else if (checked) {
        table = checked;
      }
    }

    const action = mapToolToAction(name, args);
    const consumedReasoning = Boolean(action && reasoning);
    if (action) {
      const entry = agentResponseEntry(this.step, String(args.reason || ''), action, JSON.stringify(toolCall), reasoning);
      if (entry.type === 'agent_response') {
        if (this.resolvedModel) entry.resolvedModel = this.resolvedModel;
        if (toolCall.id) entry.callId = toolCall.id;
      }
      this.runner.recordEntry(entry);
    }
    const livePhase = phasePreview(String(args.reason || reasoning || sentence));
    if (livePhase) this.setPhase(livePhase);

    if (name === 'update_plan') {
      const { content, moved } = await this.updatePlan(args);
      const ok = !content.startsWith('Error') && content !== PLAN_REJECTED_TEXT;
      logStep(ok, content);
      if (!ok) return { done: false, failed: true, consumedReasoning, content };
      const guard = this.progress.record(name, args, content, { taskProgress: moved, tabId: tabId ?? undefined });
      return { done: false, stall: guard.stall, consumedReasoning, content };
    }

    if (!this.runner.autoApprovePlan && !this.planApproved) {
      this.runner.recordEntry(executionResultEntry(this.step, false, PLAN_FIRST_TEXT));
      logStep(false, PLAN_FIRST_TEXT);
      return { done: false, failed: true, consumedReasoning, content: PLAN_FIRST_TEXT };
    }

    if (name === 'take_screenshot' && this.server.isVisionUnavailable()) {
      const text = 'Error: this model cannot see pictures, so the screenshot was not taken. Use read_page instead.';
      this.runner.recordEntry(executionResultEntry(this.step, false, text));
      logStep(false, text);
      return { done: false, failed: true, consumedReasoning, content: text };
    }

    const result = name === 'save_data' ? this.saveData(args) : await this.callTool(name, args, availableTools);

    if (name === 'save_data') this.runner.noteRunData?.({ records: this.records });

    if (!this.isRunning) return { done: false, interrupted: true, consumedReasoning, content: result.text || NOT_RUN_TEXT, image: result.image };

    let resultText = result.text || '';
    let attachedImage = result.image;
    if (
      name === 'take_screenshot'
      && attachedImage
      && resultText.startsWith(SAME_PICTURE_NOTE)
      && this.hasLiveMatchingPicture(attachedImage, pendingPictures)
    ) {
      attachedImage = undefined;
      resultText = `${SAME_PICTURE_NOTE} Already visible in the screenshot above, so it was not re-attached.${resultText.slice(SAME_PICTURE_NOTE.length)}`;
    }
    const ok = !result.isError;
    const afterTabId = this.runtime.tabs.activeTabId ?? this.runtime.tabs.ownerTabId;
    const afterInfo = afterTabId ? await this.runtime.browser.tabInfo(afterTabId).catch(() => null) : null;
    const pageUrl = afterInfo?.url || '';
    if (afterInfo) {
      if (afterInfo.url) this.currentPageUrl = afterInfo.url;
      if (afterInfo.title) this.currentPageTitle = afterInfo.title;
    }
    const logMeta: StepLogExtra = {
      page: { url: pageUrl || this.currentPageUrl },
    };
    if (result.image) {
      logMeta.picture = { width: result.image.imageWidth, height: result.image.imageHeight, mediaType: result.image.mediaType };
    }
    logStep(ok, resultText, logMeta);
    if (name === 'take_screenshot') {
      this.runner.recordEntry(screenshotResultEntry(this.step, ok, summarizeToolResult(resultText), result.image));
    } else {

      const label = preElementLabel ? elementRowLabel(preElementLabel) : (result.label || '');
      const row = executionResultEntry(this.step, ok, summarizeToolResult(resultText), undefined, label || undefined);
      if (result.image && row.type === 'execution_result') {
        const { imageId, imageWidth, imageHeight } = result.image;
        Object.assign(row, { imageId, imageWidth, imageHeight });
      }
      this.runner.recordEntry(row);
    }

    if (resultText.startsWith('TASK_COMPLETE:')) {
      await this.onTaskComplete(resultText.slice('TASK_COMPLETE:'.length).trim(), table, result.outcome, files);
      return { done: true, consumedReasoning, content: resultText, image: attachedImage, table };
    }

    this.runner.noteRunData?.({ records: this.records, pageUrl });
    const guard = this.progress.record(name, args, resultText, {
      url: pageUrl,
      tabId: afterTabId ?? undefined,
      taskProgress: name === 'save_data' && result.saved !== undefined && result.saved > 0,
      neutral: this.compactedKeys.has(stepKey(name, args))
    });
    if (guard.hint) {
      this.log.event('agent', 'Agent', `Repeat hint after ${sentence}`, { step: this.step, tool: name, repeats: guard.repeats, hint: guard.hint });
    }
    const content = guard.hint ? `${resultText}\n${guard.hint}` : resultText;
    const pageChanged = name !== 'save_data' && (afterTabId !== tabId || (Boolean(pageUrl) && Boolean(urlBefore) && pageUrl !== urlBefore));
    return { done: false, failed: !ok, pageChanged, reflect: guard.reflect, stall: guard.stall, consumedReasoning, content, image: attachedImage, table: result.table };
  }

  private saveData(args: JsonObject): ToolResult {
    return saveRecords(this.records, args);
  }

  private finishFiles(args: JsonObject): Array<FinishFile> | string {
    return buildFinishFiles(args, this.records);
  }

  private async callTool(name: string, args: JsonObject, availableTools?: Array<string>, signal?: AbortSignal): Promise<ToolResult> {

    return await this.server.callTool(name, args, availableTools, signal);
  }

  private async handlePlanApproval(plan: Array<string>): Promise<string> {
    this.runner.setPlanSteps(plan.map((text) => ({ text, status: 'pending' })));

    if (this.runner.autoApprovePlan) return PLAN_APPROVED_TEXT;
    if (plan.length === 0) return 'Error: the plan is empty. Call update_plan with the steps you will take, so the user can approve them.';

    this.runner.setPendingApproval({ plan: plan.slice() });
    this.runner.setRunStatus('paused');
    const approved = await new Promise<boolean>((resolve) => {
      this.planApprovalResolve = resolve;
    });
    this.planApprovalResolve = null;

    if (!this.isRunning) {
      this.runner.setPendingApproval(null);
      return PLAN_PAUSED_TEXT;
    }

    if (!approved) {
      this.isRunning = false;
      this.runner.endRun('stopped', finishEntry('Plan cancelled. No actions were run.'));
      return PLAN_REJECTED_TEXT;
    }
    this.planApproved = true;
    this.runner.resolvePendingApproval('running');
    return PLAN_APPROVED_TEXT;
  }

  private async updatePlan(args: JsonObject): Promise<{ content: string; moved: boolean }> {

    const given = Array.isArray(args.plan) ? args.plan.map((t) => String(t ?? '').trim()).filter(Boolean) : [];
    const plan = given.length ? given : null;
    const done = Array.isArray(args.done) ? args.done.map(Number).filter((n: number) => Number.isInteger(n) && n >= 1) : [];
    const current = this.runner.planSteps;
    const sameTexts = plan === null || (plan.length === current.length && plan.every((t: string, i: number) => t === current[i]?.text));
    if (plan === null && !current.length) return { content: 'Error: there is no plan yet. Call update_plan with plan (the steps) first.', moved: false };
    if (plan === null && !done.length) return { content: 'Error: update_plan needs plan (the steps), done (the numbers of finished steps), or both.', moved: false };

    let content: string;
    let moved = false;
    const approvedBefore = this.runner.autoApprovePlan || this.planApproved;
    if (!sameTexts || !current.length || !approvedBefore) {
      content = await this.handlePlanApproval(plan ?? current.map((st) => st.text));
      if (content !== PLAN_APPROVED_TEXT) return { content, moved: false };
      moved = !sameTexts || !current.length;
    } else {
      content = 'Plan updated.';
    }
    const steps = this.runner.planSteps.map((st) => ({ ...st }));
    const outOfRange = done.filter((n: number) => n > steps.length);
    for (const n of done) {
      if (n <= steps.length && steps[n - 1].status !== 'completed') {
        steps[n - 1] = { ...steps[n - 1], status: 'completed' };
        moved = true;
      }
    }
    this.runner.setPlanSteps(steps);
    const finished = steps.filter((st) => st.status === 'completed').length;
    const note = outOfRange.length ? ` There is no step ${outOfRange.join(', ')}: the plan has ${steps.length}.` : '';
    return { content: `${content} ${finished} of ${steps.length} steps done.${note}`, moved };
  }

  handleApprovePlan(approved: boolean) {
    const resolve = this.planApprovalResolve;
    this.planApprovalResolve = null;
    resolve?.(approved);
  }

  private async onTaskComplete(answer: string, table?: { columns: Array<string>; rows: Array<Array<string>> }, outcome?: FinishOutcome, files: Array<FinishFile> = []) {
    this.isRunning = false;

    if (outcome === 'done' && this.runner.planSteps.some((st) => st.status !== 'completed')) {
      this.runner.setPlanSteps(this.runner.planSteps.map((st) => ({ ...st, status: 'completed' })));
    }

    const readable = extractReadableAnswer(answer);
    const finishMeta: JsonObject = {
      steps: this.step,
      modelCalls: this.modelCalls,
      answer: readable.text,
    };
    if (outcome) finishMeta.outcome = outcome;
    if (table) finishMeta.table = table;
    if (files.length) finishMeta.files = files.map((f) => ({ name: f.name, chars: f.content.length }));
    finishMeta.telemetry = this.telemetry.summary();
    this.log.event('agent', 'Agent', `Finished after ${this.step} step${this.step === 1 ? '' : 's'}: ${readable.text.replaceAll(/\s+/g, ' ').slice(0, 160)}`, finishMeta);
    this.runner.endRun('idle', finishEntry(readable.text, readable.evidence, table, outcome, files));
  }

  private async onRunError(message: string) {
    this.isRunning = false;
    this.log.event('agent', 'Agent', `The run failed: ${message.slice(0, 200)}`, { steps: this.step, modelCalls: this.modelCalls, error: message, telemetry: this.telemetry.summary() }, 'ERROR');
    this.runner.endRun('error', errorEntry(message));
  }

  stop() {
    this.isRunning = false;
    this.runAbort?.abort(userAbortReason('user_pause_or_stop'));
    this.loopAbort?.abort(userAbortReason('user_pause_or_stop'));
    this.planApprovalResolve?.(false);
    this.planApprovalResolve = null;
  }

  resume() {
    if (this.isRunning) return;
    this.isRunning = true;
    this.runAbort = new AbortController();
    if (!this.turnReady) {
      void this.resumeFromSetup();
      return;
    }
    void this.runLoop(this.newLoop());
  }

  private async resumeFromSetup(): Promise<void> {
    try {
      this.messageHistory = [];
      await this.beginTurn(this.pendingPrompt);
      if (!this.isRunning || !this.turnReady) return;
      await this.runLoop(this.newLoop());
    } catch (error) {
      this.log.error('MCP Client', 'Error resuming the task', error);
      const errMsg = error instanceof Error ? error.message : String(error);
      if (this.isRunning) await this.onRunError(errMsg);
    }
  }
}
