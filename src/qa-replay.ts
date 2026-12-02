import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { outputTab } from './qa-diagnostics.ts';
import { BrowseTransport } from './browse-transport.ts';
import type { BrowseResult, RecordedCall, RecordedResult, Trajectory, Tab } from './qa-trajectory.ts';
import { guardedExecute, identifiableSelector, actionSelectors, unsupportedScript, targetCheckScript, targetFailure } from './qa-replay-targets.ts';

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
    } else if (event.type === 'result') {
      if (!starts.has(event.toolCallId) || results.has(event.toolCallId) || typeof event.isError !== 'boolean'
        || !object(event.result) || !Array.isArray(event.result.content) || event.result.isError !== event.isError) throw new Error('Invalid trajectory result');
      results.set(event.toolCallId, event as RecordedResult);
    } else throw new Error('Unknown trajectory record');
  }
  if (calls.length !== results.size) throw new Error('Incomplete trajectory: call has no result');
  return { run_id: head.run_id, calls: calls.map(call => ({ ...call, outcome: results.get(call.toolCallId)! })), report: end.report };
}

export interface ReplayReport {
  schema_version: 1; run_id: string | null; exit_code: 0 | 1 | 2;
  verified_verdict: null; original_subtasks: unknown;
  steps: Array<Record<string, any>>; divergences: Array<{ toolCallId: string; subtask_id: string | null }>;
  first_divergence: { toolCallId: string; subtask_id: string | null } | null;
  last_responded_toolCallId: string | null; stop_reason: string | null;
  checkpoint_screenshots: CheckpointScreenshot[];
}

type CheckpointScreenshot = { subtask_id: string } & (
  { status: 'saved'; path: string } |
  { status: 'skipped' | 'failed'; reason: string }
);

export function emptyReplayReport(): ReplayReport {
  return { schema_version: 1, run_id: null, exit_code: 2, verified_verdict: null, original_subtasks: [], steps: [],
    divergences: [], first_divergence: null, last_responded_toolCallId: null, stop_reason: null, checkpoint_screenshots: [] };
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

function pngBytes(result: BrowseResult): Buffer {
  const image = result.content.find(block => block.type === 'image' && block.mimeType === 'image/png');
  const data = image?.data;
  if (typeof data !== 'string' || data.length > 45_000_000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
    throw new Error('Browse did not return a usable PNG image');
  }
  const bytes = Buffer.from(data, 'base64');
  if (bytes.length > 32 * 1024 * 1024 || bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') {
    throw new Error('Browse did not return a usable PNG image');
  }
  return bytes;
}

export async function replay(trajectory: Trajectory, transport: BrowseTransport, report: ReplayReport, reportDir: string): Promise<void> {
  report.run_id = trajectory.run_id;
  report.original_subtasks = trajectory.report.subtask_results ?? [];
  const tabs = new Map<string, Tab>();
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
  let workingTab: Tab | undefined;
  let screenshotDir: string | undefined;
  const captureCheckpoints = async (afterCalls: number) => {
    for (const subtask_id of boundaries.get(afterCalls) ?? []) {
      const entries = report.checkpoint_screenshots;
      if (workingTab === undefined || (!tools.has('screenshot') && !tools.has('execute'))) {
        const reason = workingTab === undefined ? 'No working replay tab is known' : 'Browse screenshot tool is unavailable';
        entries.push({ subtask_id, status: 'skipped', reason });
        continue;
      }
      let result: BrowseResult;
      try {
        result = tools.has('screenshot')
          ? await transport.call('screenshot', { tab: workingTab, format: 'png' })
          : await transport.call('execute', { tab: workingTab, code: 'return await page.screenshot({ type: "png" });' });
      } catch (error) {
        entries.push({ subtask_id, status: 'failed', reason: String(error) });
        throw error;
      }
      try {
        if (result.isError) throw new Error('Browse returned a screenshot error');
        const bytes = pngBytes(result);
        screenshotDir ??= mkdtempSync(join(reportDir, 'qa-replay-screenshots-'));
        const path = join(screenshotDir, `checkpoint-${String(entries.length + 1).padStart(3, '0')}.png`);
        writeFileSync(path, bytes, { flag: 'wx' });
        entries.push({ subtask_id, status: 'saved', path });
      } catch (error) {
        entries.push({ subtask_id, status: 'failed', reason: error instanceof Error ? error.message : String(error) });
      }
    }
  };
  await captureCheckpoints(0);
  for (const [index, call] of trajectory.calls.entries()) {
    const step: Record<string, any> = { toolCallId: call.toolCallId, subtask_id: call.subtask_id,
      toolName: call.toolName, input: call.input, logical_tab: call.logical_tab ?? call.outcome.logical_tab,
      recorded: call.outcome.result, execution: 'not_executed' };
    report.steps.push(step);
    const input = structuredClone(call.input);
    if ('ref' in input || 'x' in input || 'y' in input) throw new Error(`Unconfirmed target for ${call.toolCallId}: ref or coordinates have no verified locator`);
    if (call.operation === 'execute') {
      const code = input.code ?? input.script;
      if (typeof code !== 'string') throw new Error('execute has no JavaScript block');
      const unsupported = unsupportedScript(code);
      if (unsupported) throw new Error(`${call.toolCallId}: ${unsupported}`);
    }
    const selectors = actionSelectors(call.operation, input).map(selector => {
      if (typeof selector !== 'string' || !identifiableSelector(selector)) {
        throw new Error(`Unconfirmed target for ${call.toolCallId}: selector has no verifiable identity`);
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
    if (call.operation === 'tabs') {
      if (input.id !== undefined) input.id = freshName('id', input.id);
      if (input.group !== undefined) input.group = freshName('group', input.group);
    }
    for (const selector of selectors) {
      if (!tools.has('execute')) throw new Error('Browse execute unavailable for target verification');
      const check = await transport.call('execute', { tab: input.tab,
        code: targetCheckScript(selector, input.timeout) });
      const result = resultValue(check);
      if (check.isError || result !== 1) {
        throw new Error(`Unconfirmed target for ${call.toolCallId} (${selector}): ${String(result)}`);
      }
    }
    if (call.operation === 'execute') {
      const key = typeof input.code === 'string' ? 'code' : 'script';
      input[key] = guardedExecute(input[key] as string);
    }
    const result = await invoke(call.operation, input, () => { step.execution = 'response_not_received'; });
    report.last_responded_toolCallId = call.toolCallId;
    if (result.isError && JSON.stringify(result.content).includes(targetFailure)) {
      step.target_response = result;
      step.execution = 'target_resolution_stopped';
      throw new Error(`${call.toolCallId}: ${JSON.stringify(result.content)}`);
    }
    step.execution = 'responded';
    step.replayed = result;
    if (result.isError !== call.outcome.isError) {
      const divergence = { toolCallId: call.toolCallId, subtask_id: call.subtask_id };
      report.divergences.push(divergence);
      report.first_divergence ??= divergence;
    }
    const outputAlias = call.outcome.logical_tab;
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
      workingTab = outputTab({ ...result, toolName: call.toolName, input }) ?? workingTab;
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
