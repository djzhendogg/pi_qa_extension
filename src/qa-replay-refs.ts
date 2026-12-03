import { browseResultTexts } from './qa-diagnostics.ts';
import type { BrowseResult, RecordedCall } from './qa-trajectory.ts';

export interface ResolvedRef {
  ref: string;
  selector: string;
  snapshot_tool_call_id: string;
}

export function compactSnapshotSelectors(call: RecordedCall, result: BrowseResult): Map<string, string> {
  const { within, diff, delta } = call.input;
  const selectors = new Map<string, string>();
  if (result.isError || diff || delta) return selectors;
  if (within !== undefined && (typeof within !== 'string' || !within.trim() || /^@?(?:f\d+)?[ea]\d+$/.test(within))) return selectors;

  const matches = new Map<string, Array<string | undefined>>();
  const refCounts = new Map<string, number>();
  const scope = within ? within + ' >> ' : '';
  let frameIndent: number | undefined;
  for (const raw of browseResultTexts(result).join('\n').split('\n')) {
    const entry = /^(\s*)(?:- )?([a-z][a-z0-9-]*)(?: "((?:\\.|[^"\\])*)")?((?: \[(?:[^\]"\\]|\\.|"(?:\\.|[^"\\])*")*\])*)(?::.*)?$/.exec(raw.trimEnd());
    if (!entry) continue;
    const [, indent, role, escapedName = '', details] = entry;
    // A selector built from a child frame's role and name needs a frame locator.
    if (frameIndent !== undefined && indent.length > frameIndent) continue;
    frameIndent = undefined;
    if (role === 'iframe' || role === 'frame') {
      frameIndent = indent.length;
      continue;
    }
    const recordedRef = /(?:^|\] )\[ref=((?:f\d+)?[ea]\d+)(?=\s|\])/.exec(details.trimStart())?.[1];
    if (recordedRef?.startsWith('f')) continue;
    if (recordedRef) refCounts.set(recordedRef, (refCounts.get(recordedRef) ?? 0) + 1);
    const name = escapedName.replace(/\\(["\\])/g, '$1').replace(/[\u200b\u00ad]/g, '').trim().replace(/\s+/g, ' ');
    const selector = `${scope}internal:role=${role}[name=${JSON.stringify(name)}s]`;
    const refs = matches.get(selector) ?? [];
    refs.push(recordedRef);
    matches.set(selector, refs);
  }
  for (const [selector, refs] of matches) {
    refs.forEach((ref, index) => {
      if (ref && refCounts.get(ref) === 1) selectors.set(ref, refs.length > 1 ? `${selector} >> nth=${index}` : selector);
    });
  }
  return selectors;
}
