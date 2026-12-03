import { browseResultTexts } from './qa-diagnostics.ts';
import { identifiableSelector } from './qa-replay-targets.ts';
import type { BrowseResult, RecordedCall } from './qa-trajectory.ts';

export interface ResolvedRef {
  ref: string;
  selector: string;
  snapshot_tool_call_id: string;
}

export function compactSnapshotSelectors(call: RecordedCall, result: BrowseResult): Map<string, string> {
  const { within, diff, delta, find, mode } = call.input;
  const selectors = new Map<string, string>();
  if (result.isError || diff || delta || find || mode === 'aria') return selectors;
  if (within !== undefined && (typeof within !== 'string' || !identifiableSelector(within))) return selectors;

  const counts = new Map<string, number>();
  const refs = new Set<string>();
  const text = browseResultTexts(result).join('\n');
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || /^(?:Tab:\s*|tab=)[^\s,]+$/i.test(line)) continue;
    // Compact output uses rendered role/name and escapes quotes and backslashes.
    // Skip snapshots with frame boundaries or omitted content that we cannot scope.
    if (/^(?:- )?(?:iframe|frame)\b/i.test(line) || /^(?:- )?(?:\.{3}|…)/.test(line)) return new Map();
    const entry = /^(?:- )?([a-z][a-z0-9-]*) "((?:\\["\\]|[^"\\])*)"(?: \[(.*)\])?$/.exec(line);
    if (!entry) return new Map();
    const [, role, name, details = ''] = entry;
    if (!name.trim()) continue;
    const normalizedName = name.replace(/[\u200b\u00ad]/g, '').trim().replace(/\s+/g, ' ');
    if (!normalizedName) continue;
    const selector = (within ? within + ' >> ' : '') + `internal:role=${role}[name="${normalizedName}"s]`;
    counts.set(selector, (counts.get(selector) ?? 0) + 1);
    const ref = /^ref=(e\d+)(?:\s|$)/.exec(details)?.[1];
    if (!ref) continue;
    if (refs.has(ref)) return new Map();
    refs.add(ref);
    selectors.set(ref, selector);
  }
  for (const [ref, selector] of selectors) {
    if (counts.get(selector) !== 1) selectors.delete(ref);
  }
  return selectors;
}
