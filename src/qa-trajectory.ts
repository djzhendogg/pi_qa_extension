import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { browseOperation } from './qa-browse-trace.ts';
import { outputTab, type CatalogTool, type Observation } from './qa-diagnostics.ts';
import type { ResolvedRef } from './qa-replay-refs.ts';
import { recordedTargetError, type TargetError } from './qa-target-error.ts';

export type Tab = string | number;
export interface RecordedCall {
  type: 'call'; run_id: string; subtask_id: string | null; toolCallId: string;
  toolName: string; operation: string; input: Record<string, unknown>;
  logical_tab: string | null;
  tab_bindings?: Record<string, string>;
}
export interface BrowseResult {
  content: readonly { type: string; text?: string; [key: string]: unknown }[];
  isError: boolean; details?: unknown; structuredContent?: unknown; usage?: unknown;
}
export interface RecordedResult {
  type: 'result'; toolCallId: string; isError: boolean; result: BrowseResult;
  logical_tab: string | null;
  target_error?: TargetError;
}
export interface Trajectory {
  run_id: string;
  calls: Array<RecordedCall & {
    outcome: RecordedResult;
    resolved_ref?: ResolvedRef;
    resolved_fields?: Record<number, ResolvedRef>;
  }>;
  report: Record<string, unknown>;
}

/** Full fidelity journal, deliberately independent of the confidence evidence. */
export class QaTrajectory {
  readonly path: string;
  private tabs = new Map<string, string>();
  private pending = new Map<string, RecordedCall>();
  private ended = false;
  constructor(root: string, private runId: string) {
    this.path = join(root, runId, 'trajectory', 'trajectory.jsonl');
    mkdirSync(join(root, runId, 'trajectory'), { recursive: true });
    writeFileSync(this.path, JSON.stringify({ type: 'header', schema_version: 1, run_id: runId }) + '\n', { flag: 'wx' });
  }
  private append(value: unknown): void { appendFileSync(this.path, JSON.stringify(value) + '\n'); }
  private alias(tab: unknown): string | null {
    if (typeof tab !== 'string' && typeof tab !== 'number') return null;
    const key = String(tab);
    if (!this.tabs.has(key)) this.tabs.set(key, `T${new Set(this.tabs.values()).size + 1}`);
    return this.tabs.get(key)!;
  }
  begin(event: { toolCallId: string; toolName: string; input: Record<string, unknown>; parentToolCallId?: string }, subtask: string | null, tools: readonly CatalogTool[]): void {
    const operation = browseOperation(event.toolName, tools);
    // Nested calls are part of their outer Pi call, not additional replay units.
    if (!operation || event.parentToolCallId || this.ended) return;
    const bindings: Record<string, string> = {};
    for (const key of ['tab', 'windowOf']) {
      const alias = this.alias(event.input[key]);
      if (alias) bindings[key] = alias;
    }
    if (Array.isArray(event.input.tabs)) event.input.tabs.forEach((tab, i) => {
      const alias = this.alias(tab);
      if (alias) bindings[`tabs.${i}`] = alias;
    });
    const call: RecordedCall = { type: 'call', run_id: this.runId, subtask_id: subtask,
      toolCallId: event.toolCallId, toolName: event.toolName, operation,
      input: structuredClone(event.input), logical_tab: bindings.tab ?? null, tab_bindings: bindings };
    this.append(call); // Must reach the journal before the tool executes.
    this.pending.set(event.toolCallId, call);
  }
  observe(event: Observation & { toolCallId: string; usage?: unknown }): void {
    const call = this.pending.get(event.toolCallId);
    if (!call || call.toolName !== event.toolName || this.ended) return;
    const { content, details, structuredContent, isError, usage } = event;
    const logical_tab = call.logical_tab ?? this.alias(outputTab(event));
    if (logical_tab && call.operation === 'tabs' && call.input.action === 'new' && typeof call.input.id === 'string') {
      this.tabs.set(call.input.id, logical_tab);
    }
    const result = { content, details, structuredContent, isError, usage } as BrowseResult;
    this.append({ type: 'result', toolCallId: event.toolCallId, isError, result, logical_tab,
      target_error: recordedTargetError(result) });
    this.pending.delete(event.toolCallId);
  }
  end(report: unknown): void {
    if (this.ended) return;
    this.append({ type: 'end', report });
    this.ended = true;
  }
}
