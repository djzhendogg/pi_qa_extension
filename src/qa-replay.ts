import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { outputTab } from './qa-diagnostics.ts';
import { BrowseTransport } from './browse-transport.ts';
import type { BrowseResult, RecordedCall, RecordedResult, Trajectory, Tab } from './qa-trajectory.ts';
import { guardedExecute, actionSelectors, unsupportedScript, targetCheckScript, targetFailure, withCoordinateClickPauses } from './qa-replay-targets.ts';
import { captureReplayScreenshot, type FrameSelection } from './qa-replay-screenshot.ts';
import { compactSnapshotSelectors, type ResolvedRef } from './qa-replay-refs.ts';
import { missingTargetFromCheck, recordedTargetError, sameTargetError } from './qa-target-error.ts';

const snapshotHistoryLimit = 10;

type Snapshot = { id: string; selectors?: Map<string, string> };

function resolveSnapshotRef(history: Snapshot[] | undefined, ref: unknown): ResolvedRef | undefined {
  if (typeof ref !== 'string') return undefined;
  const key = ref.replace(/^@/, '');
  for (const snapshot of history ?? []) {
    const selector = snapshot.selectors?.get(key);
    if (selector) return { ref, selector, snapshot_tool_call_id: snapshot.id };
  }
}

function object(value: unknown): value is Record<string, any> { return !!value && typeof value === 'object' && !Array.isArray(value); }
export function readTrajectory(path: string): Trajectory {
  let events: any[];
  try {
    const text = readFileSync(path, 'utf8');
    if (!text.endsWith('\n')) throw new Error('truncated final record');
    events = text.trimEnd().split('\n').map(line => JSON.parse(line));
  } catch (error) { throw new Error(`Invalid or incomplete trajectory: ${String(error)}`); }
  const head = events.shift();
  const end = events.pop();
  if (!object(head) || head.type !== 'header' || head.schema_version !== 1 || typeof head.run_id !== 'string') throw new Error('Invalid trajectory header or unsupported version');
  if (!object(end) || end.type !== 'end' || !object(end.report) || end.report.run_id !== head.run_id) throw new Error('Incomplete trajectory: missing final report');
  const calls: RecordedCall[] = [];
  const starts = new Map<string, RecordedCall>();
  const results = new Map<string, RecordedResult>();
  const snapshots = new Map<string, Snapshot[]>();
  const resolvedRefs = new Map<string, ResolvedRef>();
  const resolvedFields = new Map<string, Record<number, ResolvedRef>>();
  for (const event of events) {
    if (!object(event) || typeof event.toolCallId !== 'string' || (event.logical_tab !== null && typeof event.logical_tab !== 'string')) throw new Error('Invalid trajectory record');
    if (event.type === 'call') {
      if (starts.has(event.toolCallId) || event.run_id !== head.run_id || !object(event.input)
        || typeof event.operation !== 'string' || !/^[a-z][a-z0-9_]*$/.test(event.operation)
        || typeof event.toolName !== 'string' || (event.subtask_id !== null && typeof event.subtask_id !== 'string')) throw new Error('Invalid or duplicate trajectory call');
      if (event.tab_bindings !== undefined && (!object(event.tab_bindings) || Object.entries(event.tab_bindings).some(([key, alias]) => {
        const value = key.startsWith('tabs.') && Array.isArray(event.input.tabs) ? event.input.tabs[Number(key.slice(5))] : event.input[key];
        return !/^(?:tab|windowOf|tabs\.\d+)$/.test(key) || typeof alias !== 'string' || !['string','number'].includes(typeof value);
      }))) throw new Error('Invalid trajectory tab bindings');
      starts.set(event.toolCallId, event as RecordedCall);
      calls.push(event as RecordedCall);
      const tab = event.logical_tab;
      const isSnapshot = event.operation === 'snapshot' || event.operation === 'aria_snapshot';
      if (isSnapshot && tab) {
        const history = snapshots.get(tab) ?? [];
        history.unshift({ id: event.toolCallId });
        if (history.length > snapshotHistoryLimit) history.pop();
        snapshots.set(tab, history);
      } else if (isSnapshot || ['navigate', 'close', 'close_tab', 'tab_close'].includes(event.operation)) {
        if (tab) snapshots.delete(tab);
        else snapshots.clear();
      } else if (['execute', 'session_new', 'session_use', 'session_reset', 'session_delete', 'session_adopt'].includes(event.operation)
        || event.operation === 'tabs' && event.input.action === 'close') snapshots.clear();
      const history = tab ? snapshots.get(tab) : undefined;
      const resolved = resolveSnapshotRef(history, event.input.ref);
      if (resolved) resolvedRefs.set(event.toolCallId, resolved);
      if (event.operation === 'fill' && Array.isArray(event.input.fields)) {
        const fields: Record<number, ResolvedRef> = {};
        event.input.fields.forEach((field, index) => {
          if (!object(field)) return;
          const target = resolveSnapshotRef(history, field.ref);
          if (target) fields[index] = target;
        });
        if (Object.keys(fields).length) resolvedFields.set(event.toolCallId, fields);
      }
    } else if (event.type === 'result') {
      if (!starts.has(event.toolCallId) || results.has(event.toolCallId) || typeof event.isError !== 'boolean'
        || !object(event.result) || !Array.isArray(event.result.content) || event.result.isError !== event.isError) throw new Error('Invalid trajectory result');
      const recorded = event as RecordedResult;
      recorded.target_error = recordedTargetError(recorded.result);
      results.set(recorded.toolCallId, recorded);
      const source = starts.get(event.toolCallId)!;
      const snapshot = source.logical_tab && snapshots.get(source.logical_tab)?.find(entry => entry.id === recorded.toolCallId);
      if (snapshot && recorded.logical_tab === source.logical_tab) {
        snapshot.selectors = compactSnapshotSelectors(source, recorded.result);
      }
    } else throw new Error('Unknown trajectory record');
  }
  if (calls.length !== results.size) throw new Error('Incomplete trajectory: call has no result');
  return { run_id: head.run_id, calls: calls.map(call => ({
    ...call, outcome: results.get(call.toolCallId)!, resolved_ref: resolvedRefs.get(call.toolCallId),
    resolved_fields: resolvedFields.get(call.toolCallId),
  })), report: end.report };
}

export interface ReplayReport {
  schema_version: 1; run_id: string | null; exit_code: 0 | 1 | 2;
  verified_verdict: null; original_subtasks: unknown;
  steps: Array<Record<string, any>>; divergences: Array<{ toolCallId: string; subtask_id: string | null }>;
  first_divergence: { toolCallId: string; subtask_id: string | null } | null;
  last_responded_toolCallId: string | null; stop_reason: string | null;
  baseline_screenshot: (ReplayScreenshot & { source: 'working_tab' | 'blank_tab' }) | null;
  checkpoint_screenshots: CheckpointScreenshot[];
}

type ReplayScreenshot = ({ status: 'saved'; path: string } & FrameSelection) |
  { status: 'skipped' | 'failed'; reason: string };
type CheckpointScreenshot = ReplayScreenshot & { subtask_id: string };

// These page operations may have neither an input tab nor a tab in their recorded response.
const pageOperations = new Set([
  'execute', 'navigate', 'snapshot', 'aria_snapshot', 'click', 'fill', 'type', 'press', 'select',
  'hover', 'drag', 'scroll', 'wait_for', 'dialog', 'upload', 'eval', 'screenshot', 'screenshot_diff',
  'network', 'console', 'recording', 'emulate', 'webmcp', 'handoff', 'demonstrate', 'close', 'close_tab', 'tab_close',
]);

export function emptyReplayReport(): ReplayReport {
  return { schema_version: 1, run_id: null, exit_code: 2, verified_verdict: null, original_subtasks: [], steps: [],
    divergences: [], first_divergence: null, last_responded_toolCallId: null, stop_reason: null,
    baseline_screenshot: null, checkpoint_screenshots: [] };
}

function checkpointBoundaries(trajectory: Trajectory): Map<number, string[]> {
  const lastCall = new Map<string, number>();
  for (const [index, call] of trajectory.calls.entries()) {
    if (call.subtask_id !== null) lastCall.set(call.subtask_id, index + 1);
  }
  const boundaries = new Map<number, string[]>();
  const results = trajectory.report.subtask_results;
  if (!Array.isArray(results)) return boundaries;
  let boundary = 0;
  for (const result of results) {
    if (!object(result) || typeof result.subtask_id !== 'string') continue;
    // A subtask with no Browse calls ends at the previous browser boundary.
    boundary = Math.max(boundary, lastCall.get(result.subtask_id) ?? boundary);
    const ids = boundaries.get(boundary) ?? [];
    ids.push(result.subtask_id);
    boundaries.set(boundary, ids);
  }
  return boundaries;
}

export async function replay(trajectory: Trajectory, transport: BrowseTransport, report: ReplayReport, reportDir: string, preparedTab?: Tab): Promise<void> {
  report.run_id = trajectory.run_id;
  report.original_subtasks = trajectory.report.subtask_results ?? [];
  const tabs = new Map<string, Tab>();
  if (preparedTab !== undefined) tabs.set('T1', preparedTab);
  const replayId = randomUUID();
  const names = new Map<string, string>();
  const freshName = (kind: string, value: unknown): string => {
    const key = `${kind}:${String(value)}`;
    if (!names.has(key)) names.set(key, `qa-replay-${replayId}-${names.size + 1}`);
    return names.get(key)!;
  };
  const tools = await transport.initialize();
  const invoke = async (operation: string, input: Record<string, unknown>, onSubmitted?: () => void) => {
    if (tools.has(operation)) return transport.call(operation, input, onSubmitted);
    // Browse's default MCP catalog exposes only execute, tabs and status.
    if (tools.has('execute') && operation !== 'execute') {
      return transport.call('execute', { ...(input.tab !== undefined ? { tab: input.tab } : {}), code: `return await browse[${JSON.stringify(operation)}](${JSON.stringify(input)});` }, onSubmitted);
    }
    throw new Error(`Browse tool unavailable: ${operation}`);
  };
  const boundaries = checkpointBoundaries(trajectory);
  const canCapture = tools.has('screenshot') || tools.has('execute');
  let workingTab: Tab | undefined = preparedTab;
  let screenshotDir: string | undefined;
  const saveScreenshot = async (tab: Tab | undefined, filename: string): Promise<ReplayScreenshot> => {
    if (tab === undefined) return { status: 'skipped', reason: 'No working replay tab is known' };
    if (!canCapture) return { status: 'skipped', reason: 'Browse screenshot tool is unavailable' };
    const capture = await captureReplayScreenshot(transport, tab, tools.has('execute'));
    if ('reason' in capture) return { status: 'failed', reason: capture.reason };
    try {
      screenshotDir ??= mkdtempSync(join(reportDir, 'qa-replay-screenshots-'));
      const path = join(screenshotDir, filename);
      writeFileSync(path, capture.bytes, { flag: 'wx' });
      return { status: 'saved', path, ...capture.selection };
    } catch (error) {
      return { status: 'failed', reason: error instanceof Error ? error.message : String(error) };
    }
  };
  const captureBaseline = async (tab?: Tab) => {
    let source: 'working_tab' | 'blank_tab' = tab === undefined ? 'blank_tab' : 'working_tab';
    try {
      if (tab !== undefined) {
        if (canCapture) await delay(2_000);
        report.baseline_screenshot = { source, ...await saveScreenshot(tab, 'baseline.png') };
        if (report.baseline_screenshot.status !== 'failed') return;
      }
      if (!canCapture || !tools.has('tabs')) {
        report.baseline_screenshot ??= { source, status: 'skipped', reason: 'Browse cannot capture a blank baseline' };
        return;
      }
      source = 'blank_tab';
      const opened = await transport.call('tabs', { action: 'new', id: freshName('baseline', 'blank') });
      const blank = resultTab(opened);
      if (opened.isError || blank === undefined) {
        report.baseline_screenshot = { source, status: 'failed', reason: 'Browse could not open a temporary baseline tab' };
        return;
      }
      try {
        report.baseline_screenshot = { source, ...await saveScreenshot(blank, 'baseline.png') };
      } finally {
        await transport.call('tabs', { action: 'close', tab: blank });
      }
    } catch (error) {
      report.baseline_screenshot ??= { source, status: 'failed', reason: String(error) };
      throw error;
    }
  };
  const captureCheckpoints = async (afterCalls: number) => {
    for (const subtask_id of boundaries.get(afterCalls) ?? []) {
      if (report.baseline_screenshot === null) await captureBaseline(preparedTab === undefined ? undefined : workingTab);
      const entries = report.checkpoint_screenshots;
      const filename = `checkpoint-${String(entries.length + 1).padStart(3, '0')}.png`;
      try {
        entries.push({ subtask_id, ...await saveScreenshot(workingTab, filename) });
      } catch (error) {
        entries.push({ subtask_id, status: 'failed', reason: String(error) });
        throw error;
      }
    }
  };
  await captureCheckpoints(0);
  calls: for (const [index, call] of trajectory.calls.entries()) {
    const step: Record<string, any> = { toolCallId: call.toolCallId, subtask_id: call.subtask_id,
      toolName: call.toolName, input: call.input, logical_tab: call.logical_tab ?? call.outcome.logical_tab,
      recorded: call.outcome.result, execution: 'not_executed' };
    report.steps.push(step);
    const expectedError = call.outcome.target_error;
    let input = structuredClone(call.input);
    if (call.operation !== 'click' && call.operation !== 'hover' && ('x' in input || 'y' in input)) {
      throw new Error(`Unconfirmed target for ${call.toolCallId}: coordinates have no verified locator`);
    }
    if (call.operation === 'fill' && Array.isArray(input.fields)) {
      input.fields.forEach((field, index) => {
        if (!object(field) || !('ref' in field)) return;
        const resolved = call.resolved_fields?.[index];
        if (!resolved) {
          throw new Error(`Unconfirmed target for ${call.toolCallId} fields[${index}]: ref ${String(field.ref)} has no verified locator in recorded snapshot history`);
        }
        delete field.ref;
        field.selector = resolved.selector;
      });
      delete input.ref;
      if (call.resolved_fields) step.resolved_fields = call.resolved_fields;
    } else if ('ref' in input) {
      const resolved = call.resolved_ref;
      if (!resolved || call.operation === 'drag'
        || (!['wait_for', 'screenshot'].includes(call.operation) && !actionSelectors(call.operation, { ...input, selector: resolved.selector }).length)) {
        throw new Error(`Unconfirmed target for ${call.toolCallId}: ref ${String(input.ref)} has no verified locator in recorded snapshot history`);
      }
      delete input.ref;
      input.selector = resolved.selector;
      step.resolved_target = resolved;
    }
    if (call.operation === 'execute') {
      const code = input.code ?? input.script;
      if (typeof code !== 'string') throw new Error('execute has no JavaScript block');
      const unsupported = unsupportedScript(code);
      if (unsupported) throw new Error(`${call.toolCallId}: ${unsupported}`);
    }
    const selectors = actionSelectors(call.operation, input).map(selector => {
      if (typeof selector !== 'string' || !selector.trim()) {
        throw new Error(`Unconfirmed target for ${call.toolCallId}: expected a selector or supported coordinates`);
      }
      return selector;
    });
    const resolveTab = async (alias: string): Promise<Tab> => {
      if (!tabs.has(alias)) {
        const opened = await invoke('tabs', { action: 'new' });
        const tab = resultTab(opened);
        if (opened.isError || tab === undefined) throw new Error(`Could not create fresh logical tab ${alias}`);
        tabs.set(alias, tab);
      }
      return tabs.get(alias)!;
    };
    const bindings: Record<string, string> = { ...call.tab_bindings, ...(call.logical_tab ? { tab: call.logical_tab } : {}) };
    for (const key of ['tab', 'windowOf']) {
      if (bindings[key]) input[key] = await resolveTab(bindings[key]);
      else if (key in input) throw new Error(`Physical ${key} has no logical mapping`);
    }
    if (Array.isArray(input.tabs)) {
      const mapped: Tab[] = [];
      for (let i = 0; i < input.tabs.length; i++) {
        const alias = bindings[`tabs.${i}`];
        if (!alias) throw new Error('Physical tab array entry has no logical mapping');
        mapped.push(await resolveTab(alias));
      }
      input.tabs = mapped;
    }
    let operation = call.operation;
    const outputAlias = call.outcome.logical_tab;
    if (preparedTab !== undefined && operation === 'tabs' && input.action === 'new' && outputAlias === 'T1') {
      if (typeof input.url !== 'string' || !input.url) {
        step.execution = 'reused_tab';
        workingTab = preparedTab;
        await captureCheckpoints(index + 1);
        continue;
      }
      operation = 'navigate';
      input = { tab: preparedTab, url: input.url };
    } else if (preparedTab !== undefined && input.tab === undefined && pageOperations.has(operation)) {
      const implicitTab = outputAlias ? tabs.get(outputAlias) : workingTab;
      if (implicitTab !== undefined) input.tab = implicitTab;
    }
    if (operation === 'tabs') {
      if (input.id !== undefined) input.id = freshName('id', input.id);
      if (input.group !== undefined) input.group = freshName('group', input.group);
    }
    for (const selector of selectors) {
      if (!tools.has('execute')) throw new Error('Browse execute unavailable for target verification');
      const check = await transport.call('execute', { tab: input.tab,
        code: targetCheckScript(selector, input.timeout) });
      const result = resultValue(check);
      if (check.isError || result !== 1) {
        const actualError = !check.isError ? missingTargetFromCheck(result, selector) : undefined;
        // Multi-target operations may have changed state before the recorded error.
        const singleAction = selectors.length === 1 && call.operation !== 'drag'
          && !(call.operation === 'fill' && Array.isArray(input.fields));
        if (singleAction && actualError && sameTargetError(expectedError, actualError)) {
          step.execution = 'expected_target_error';
          step.target_error = { ...actualError, source: 'target_check' };
          step.target_response = check;
          if (typeof input.tab === 'string' || typeof input.tab === 'number') {
            workingTab = input.tab;
            if (report.baseline_screenshot === null) await captureBaseline(workingTab);
          }
          await captureCheckpoints(index + 1);
          continue calls;
        }
        throw new Error(`Unconfirmed target for ${call.toolCallId} (${selector}): ${String(result)}`);
      }
    }
    if (call.operation === 'execute') {
      const key = typeof input.code === 'string' ? 'code' : 'script';
      input[key] = guardedExecute(input[key] as string, expectedError);
    }
    const submit = () => invoke(operation, input, () => { step.execution = 'response_not_received'; });
    const result = operation === 'click' && selectors.length === 0
      ? await withCoordinateClickPauses(submit)
      : await submit();
    report.last_responded_toolCallId = call.toolCallId;
    if (result.isError && JSON.stringify(result.content).includes(targetFailure)) {
      step.target_response = result;
      step.execution = 'target_resolution_stopped';
      throw new Error(`${call.toolCallId}: ${JSON.stringify(result.content)}`);
    }
    step.execution = 'responded';
    step.replayed = result;
    const actualError = recordedTargetError(result);
    if (actualError) {
      step.target_error = { ...actualError, source: 'browse' };
      if (!sameTargetError(expectedError, actualError)) {
        throw new Error(`Unexpected target error for ${call.toolCallId}: ${actualError.selector}`);
      }
      step.execution = 'expected_target_error';
      if (typeof input.tab === 'string' || typeof input.tab === 'number') {
        workingTab = input.tab;
        if (report.baseline_screenshot === null) await captureBaseline(workingTab);
      }
    } else if (expectedError && result.isError) {
      throw new Error(`Target error mismatch for ${call.toolCallId}: expected missing selector ${expectedError.selector}`);
    }
    if (result.isError !== call.outcome.isError) {
      const divergence = { toolCallId: call.toolCallId, subtask_id: call.subtask_id };
      report.divergences.push(divergence);
      report.first_divergence ??= divergence;
    }
    if (outputAlias && !tabs.has(outputAlias)) {
      const tab = resultTab(result);
      if (tab !== undefined) tabs.set(outputAlias, tab);
      else if (!result.isError) throw new Error(`Browse did not return the tab for ${outputAlias}`);
    }
    if (!result.isError && call.operation === 'tabs' && input.action === 'close') {
      if (workingTab === input.tab || (Array.isArray(input.tabs) && input.tabs.includes(workingTab)) || input.group !== undefined) {
        workingTab = undefined;
      }
    } else if (!result.isError && call.operation !== 'status' && (call.operation !== 'tabs' || input.action === 'new')) {
      const observedTab = outputTab({ ...result, toolName: call.toolName, input });
      workingTab = observedTab ?? workingTab;
      const pageObserved = call.operation !== 'tabs' || (typeof input.url === 'string' && /^https?:\/\//i.test(input.url));
      if (report.baseline_screenshot === null && observedTab !== undefined && pageObserved) await captureBaseline(observedTab);
    }
    if (boundaries.has(index + 1)) await captureCheckpoints(index + 1);
  }
  report.exit_code = report.divergences.length ? 1 : 0;
}

function resultValue(result: BrowseResult): unknown {
  if (object(result.structuredContent) && 'result' in result.structuredContent) return result.structuredContent.result;
  const text = result.content.filter(b => b.type === 'text').map(b => b.text ?? '').join('\n').replace(/^(?:Tab:\s*|tab=)[^\n]*\n/i, '');
  try { return JSON.parse(text); } catch { return text; }
}
function resultTab(result: BrowseResult): Tab | undefined {
  return outputTab({ ...result, toolName: '', input: {} });
}
