import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { QaTrajectory } from '../src/qa-trajectory.ts';
import { recordedTargetError } from '../src/qa-target-error.ts';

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
