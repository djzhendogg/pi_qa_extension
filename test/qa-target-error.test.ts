import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { QaTrajectory } from '../src/qa-trajectory.ts';
import { missingTargetFromCheck, recordedTargetError, sameTargetError } from '../src/qa-target-error.ts';

test('recording preserves the full missing-selector error and stores normalized target metadata', t => {
  const dir = mkdtempSync(join(process.cwd(), '.qa-test-target-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const trajectory = new QaTrajectory(dir, 'run');
  const input = { tab: 7, selector: '.item:has(> span:text-is("some text"))' };
  trajectory.begin({ toolCallId: 'click', toolName: 'mcp__browse__click', input }, 'S1', []);
  const text = `No element matches selector "${input.selector}" (waited 9999 ms)`;
  const content = [{ type: 'text', text: JSON.stringify({ content: [{ type: 'text', text }] }) }];
  trajectory.observe({ toolCallId: 'click', toolName: 'mcp__browse__click', input, content, isError: true });
  trajectory.end({ run_id: 'run' });
  const records = readFileSync(trajectory.path, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(records[2].result.content, content);
  assert.deepEqual(records[2].target_error, { kind: 'not_found', selector: input.selector });
});

for (const text of ['No element matches selector: #Missing (waited 10000 ms)',
  'Error: No element matches selector "#Missing" (waited 9999 ms)',
  'No element matches selector: #Missing']) {
  test(`normalizes a missing target independently of duration: ${text}`, () => {
    assert.deepEqual(recordedTargetError({ isError: true, content: [{ type: 'text', text }] }),
      { kind: 'not_found', selector: '#Missing' });
    assert.equal(recordedTargetError({ isError: false, content: [{ type: 'text', text }] }), undefined);
  });
}

test('conflicting target diagnostics cannot authorize a skip', () => {
  assert.equal(recordedTargetError({ isError: true, content: ['#Missing', '#Other'].map(selector =>
    ({ type: 'text', text: `No element matches selector: ${selector}` })) }), undefined);
});

test('JSON-quoted selectors match the unescaped replay selector', () => {
  const selector = '.item:text-is("Missing")';
  const expected = recordedTargetError({ isError: true, content: [{ type: 'text',
    text: String.raw`No element matches selector ".item:text-is(\"Missing\")" (waited 100 ms)` }] });
  assert.deepEqual(expected, { kind: 'not_found', selector });
  assert.equal(sameTargetError(expected, { kind: 'not_found', selector }), true);
});

test('replay checks tolerate surrounding whitespace', () => {
  assert.deepEqual(missingTargetFromCheck('\nselector matched 0, expected exactly one\n', '#Missing'),
    { kind: 'not_found', selector: '#Missing' });
});

test('multiple-match diagnostics normalize wording and retain the match count', () => {
  const expected = recordedTargetError({ isError: true, content: [{ type: 'text',
    text: 'Selector "#Ambiguous" matched 2 elements; it must match one' }] });
  assert.deepEqual(expected, { kind: 'multiple_matches', selector: '#Ambiguous', count: 2 });
  const actual = missingTargetFromCheck('\nselector matched 2 elements, expected exactly one', '#Ambiguous');
  assert.deepEqual(actual, expected);
  assert.equal(sameTargetError(expected, actual!), true);
  assert.equal(sameTargetError(expected, missingTargetFromCheck('selector matched 3, expected exactly one', '#Ambiguous')!), false);
  assert.equal(sameTargetError(expected, { kind: 'not_found', selector: '#Ambiguous' }), false);
});

test('recorded Browse matches diagnostic decodes its quoted selector', () => {
  const expected = recordedTargetError({ isError: true, content: [{ type: 'text',
    text: String.raw`selector ".el-aination .el-pager li:has-text(\"2\")" matches 2 elements; it must match one.` }] });
  assert.deepEqual(expected, { kind: 'multiple_matches', selector: '.el-aination .el-pager li:has-text("2")', count: 2 });
});
