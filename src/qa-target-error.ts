import type { BrowseResult } from './qa-trajectory.ts';

export type TargetError = { kind: 'not_found'; selector: string }
  | { kind: 'multiple_matches'; selector: string; count: number };

// Also embedded in Browse execute. Keep this parser independent of module scope.
export function parseMissingTargetText(text: string): TargetError | undefined {
  const multiple = /^(?:Error:\s*)?Selector\s+([^\r\n]+?)\s+(?:matched|matches)\s+(\d+)\s+elements; it must match one\.?$/i.exec(text.trim());
  const match = multiple ?? /^(?:Error:\s*)?No element matches selector:?\s+([^\r\n]+?)(?:\s+(?:\(waited\s+\d+\s*ms\)|waited\s+\d+\s*ms))?\s*$/i.exec(text.trim());
  if (!match) return;
  let selector = match[1].trim();
  if (selector.startsWith('"') && selector.endsWith('"')) {
    try { selector = JSON.parse(selector); }
    catch { selector = selector.slice(1, -1); }
  } else if (selector.startsWith("'") && selector.endsWith("'")) selector = selector.slice(1, -1);
  if (!selector) return;
  if (!multiple) return { kind: 'not_found', selector };
  const count = Number(multiple[2]);
  if (Number.isSafeInteger(count) && count > 1) return { kind: 'multiple_matches', selector, count };
}

/** Recognize only Browse's explicit selector diagnostics, never arbitrary timeouts. */
export function recordedTargetError(result: BrowseResult): TargetError | undefined {
  if (!result.isError) return;
  const found: TargetError[] = [];
  const visit = (text: string, depth = 0): void => {
    if (depth > 5) return;
    // Some Browse adapters wrap their content in a JSON text block.
    try {
      const value = JSON.parse(text);
      if (typeof value === 'string') { visit(value, depth + 1); return; }
      if (Array.isArray(value?.content)) {
        for (const block of value.content) if (block?.type === 'text' && typeof block.text === 'string') visit(block.text, depth + 1);
        return;
      }
    } catch { /* Native Browse diagnostics are plain text. */ }
    const error = parseMissingTargetText(text);
    if (error) found.push(error);
  };
  for (const block of result.content) if (block.type === 'text' && typeof block.text === 'string') visit(block.text);
  const first = found[0];
  if (first && found.every(error => sameTargetError(first, error))) return first;
}

export function sameTargetError(expected: TargetError | undefined, actual: TargetError): boolean {
  return expected?.kind === actual.kind && expected.selector === actual.selector
    && (expected.kind !== 'multiple_matches' || actual.kind === 'multiple_matches' && expected.count === actual.count);
}

// Embedded into Browse execute; keep this independent of module scope.
export function missingTargetFromCheck(value: unknown, selector: string): TargetError | undefined {
  if (typeof value !== 'string') return;
  const match = /^selector matched (\d+)(?: elements)?(?: after waiting up to \d+ ms)?, expected exactly one$/.exec(value.trim());
  if (!match) return;
  const count = Number(match[1]);
  if (count === 0) return { kind: 'not_found', selector };
  if (Number.isSafeInteger(count) && count > 1) return { kind: 'multiple_matches', selector, count };
}
