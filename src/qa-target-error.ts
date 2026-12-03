import type { BrowseResult } from './qa-trajectory.ts';

export interface TargetError { kind: 'not_found'; selector: string }

// Also embedded in Browse execute. Keep this parser independent of module scope.
export function parseMissingTargetText(text: string): TargetError | undefined {
  const match = /^(?:Error:\s*)?No element matches selector:?\s+([^\r\n]+?)(?:\s+(?:\(waited\s+\d+\s*ms\)|waited\s+\d+\s*ms))?\s*$/i.exec(text.trim());
  if (!match) return;
  let selector = match[1].trim();
  if ((selector.startsWith('"') && selector.endsWith('"')) || (selector.startsWith("'") && selector.endsWith("'"))) selector = selector.slice(1, -1);
  if (selector) return { kind: 'not_found', selector };
}

/** Recognize only Browse's explicit missing-selector diagnostic, never arbitrary timeouts. */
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
  return expected?.kind === actual.kind && expected.selector === actual.selector;
}

// Embedded into Browse execute; keep this independent of module scope.
export function missingTargetFromCheck(value: unknown, selector: string): TargetError | undefined {
  if (typeof value === 'string' && /^selector matched 0(?: after waiting up to \d+ ms)?, expected exactly one$/.test(value)) {
    return { kind: 'not_found', selector };
  }
}
