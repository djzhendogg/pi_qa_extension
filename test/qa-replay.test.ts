import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test, type TestContext } from 'node:test';
import { readTrajectory } from '../src/qa-replay.ts';
import { invokeReplay } from './helpers/replay.ts';

const ok = (value: unknown = true) => ({ content: [{ type: 'text', text: JSON.stringify(value) }], isError: false });
type Step = { operation?: string; input?: Record<string, unknown>; isError?: boolean; errorText?: string; logical_tab?: string | null; subtask_id?: string };
function fixture(t: TestContext, steps: Step[]) {
  const dir = mkdtempSync(join(process.cwd(), '.qa-test-replay-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'trajectory.jsonl');
  const events: unknown[] = [{ type: 'header', schema_version: 1, run_id: 'run' }];
  steps.forEach((s, i) => {
    const operation = s.operation ?? 'snapshot';
    events.push({ type: 'call', run_id: 'run', subtask_id: s.subtask_id ?? 'S1', toolCallId: `call-${i}`, toolName: `mcp__browse__${operation}`, operation, input: s.input ?? { tab: 7 }, logical_tab: s.logical_tab === undefined ? 'T1' : s.logical_tab });
    events.push({ type: 'result', toolCallId: `call-${i}`, isError: s.isError ?? false, result: { ...ok(), ...(s.errorText ? { content: [{ type: 'text', text: s.errorText }] } : {}), isError: s.isError ?? false }, logical_tab: s.logical_tab === undefined ? 'T1' : s.logical_tab });
  });
  events.push({ type: 'end', report: { run_id: 'run', subtask_results: [{ subtask_id: 'S1', observation: 'Original observed page', status: 'passed' }] } });
  writeFileSync(path, events.map(e => JSON.stringify(e)).join('\n') + '\n');
  return { dir, path, events };
}

test('each recorded missing selector permits continuation through repeated corrections', t => {
  const f = fixture(t, [
    ...['#Missing', '.WrongName:text-is("some text")'].map(selector => ({ operation: 'click',
      input: { tab: 7, selector, timeout: 0 }, isError: true,
      errorText: `No element matches selector "${selector}" (waited 9999 ms)` })),
    { operation: 'click', input: { tab: 7, selector: '#Save' } },
  ]);
  const r = invokeReplay(f.path, f.dir);
  assert.equal(r.status, 0, r.report.stop_reason);
  assert.deepEqual(r.report.steps.map((s: { execution: string }) => s.execution), ['expected_target_error', 'expected_target_error', 'responded']);
  assert.deepEqual(r.calls.filter(c => c.name === 'click').map(c => c.args.selector), ['#Save']);
  assert.equal('replayed' in r.report.steps[0], false);
  assert.equal(r.report.steps[0].target_error.source, 'target_check');
  assert.equal(r.report.divergences.length, 0);
  assert.equal(r.report.checkpoint_screenshots.length, 1);
});

for (const operation of ['click', 'execute']) {
  test(`replay recognizes a recorded multiple-match error in ${operation}`, t => {
    const input = operation === 'click' ? { tab: 7, selector: '#Ambiguous:has-text("2")' }
      : { tab: 7, code: 'await page.locator(\'#Ambiguous:has-text("2")\').click();' };
    const f = fixture(t, [{ operation, input, isError: true,
      errorText: String.raw`selector "#Ambiguous:has-text(\"2\")" matches 2 elements; it must match one.` }, {}]);
    const r = invokeReplay(f.path, f.dir);
    assert.equal(r.status, 0, r.report.stop_reason);
    assert.equal(r.report.steps[0].execution, 'expected_target_error');
    assert.equal(r.calls.some(c => c.name === 'click'), false);
  });
}

for (const errorText of ['No element matches selector "#Other" (waited 9999 ms)',
  'No element matches selector: #Missing (waited 100 ms',
  'No element matches selector: #Missing waited 100 ms)',
  'Element is not visible: #Missing', 'selector matched 2, expected exactly one',
  'Business error mentioning No element matches selector "#Missing"']) {
  test(`unexpected missing target stops instead of matching ${errorText}`, t => {
    const f = fixture(t, [{ operation: 'click', input: { tab: 7, selector: '#Missing', timeout: 0 },
      isError: true, errorText }, {}]);
    const r = invokeReplay(f.path, f.dir);
    assert.equal(r.status, 2);
    assert.equal(r.report.steps.length, 1);
    assert.equal(r.calls.some(c => c.name === 'click'), false);
  });
}

test('a formerly missing target is executed if it now exists and reports a status divergence', t => {
  const f = fixture(t, [{ operation: 'click', input: { tab: 7, selector: '#Save' },
    isError: true, errorText: 'No element matches selector "#Save" (waited 9999 ms)' }, {}]);
  const r = invokeReplay(f.path, f.dir);
  assert.equal(r.status, 1);
  assert.equal(r.report.steps[0].execution, 'responded');
  assert.equal(r.report.steps[1].execution, 'responded');
});

for (const caught of [false, true]) {
  test(`execute retains prior effects and ${caught ? 'catches' : 'returns'} an expected target error`, t => {
    const action = 'await page.locator("#Missing").click({timeout:0});';
    const f = fixture(t, [{ operation: 'execute', input: { tab: 7,
      code: `await page.locator("#Save").click(); ${caught ? `try { ${action} } catch (error) { if (!error.message.startsWith("No element matches selector")) throw error; await page.locator("#Recovered").click(); throw error; }` : action}` },
      isError: true, errorText: 'No element matches selector "#Missing" (waited 9999 ms)' },
      { operation: 'execute', input: { tab: 7, code: 'return selected;' } }]);
    const r = invokeReplay(f.path, f.dir);
    assert.equal(r.status, 0, r.report.stop_reason);
    assert.deepEqual(JSON.parse(r.report.steps[1].replayed.content[0].text), caught ? ['#Save', '#Recovered'] : ['#Save']);
    assert.equal(r.report.steps[0].execution, 'expected_target_error');
  });
}

test('an unexpected missing target in execute is fatal even if caught', t => {
  const f = fixture(t, [{ operation: 'execute', input: { tab: 7,
    code: 'try { await page.locator("#WrongName").click({timeout:0}); } catch {}' }, isError: true,
    errorText: 'No element matches selector "#Missing" (waited 9999 ms)' }, {}]);
  const r = invokeReplay(f.path, f.dir);
  assert.equal(r.status, 2);
  assert.equal(r.report.steps.length, 1);
});

test('a native target disappearance after preflight cannot be swallowed before the expected error', t => {
  const f = fixture(t, [{ operation: 'execute', input: { tab: 7,
    code: 'try { await page.locator("#Vanish").click({timeout:0}); } catch {} await page.locator("#Missing").click({timeout:0});' },
    isError: true, errorText: 'No element matches selector "#Missing" (waited 9999 ms)' }, {}]);
  const r = invokeReplay(f.path, f.dir);
  assert.equal(r.status, 2);
  assert.equal(r.report.steps.length, 1);
});

for (const selector of [' #Missing ', '#Missing waited 100 ms']) {
  test(`execute guard preserves the exact missing selector ${JSON.stringify(selector)}`, t => {
    const f = fixture(t, [{ operation: 'execute', input: { tab: 7,
      code: `await page.locator(${JSON.stringify(selector)}).click({timeout:0});` },
      isError: true, errorText: `No element matches selector "${selector}" (waited 9999 ms)` }, {}]);
    const r = invokeReplay(f.path, f.dir);
    assert.equal(r.status, 0, r.report.stop_reason);
    assert.equal(r.report.steps[1].execution, 'responded');
  });
}

for (const operation of ['fill', 'drag', 'execute']) {
  test(`a matching error cannot skip a potentially partial ${operation} batch`, t => {
    const input = operation === 'fill' ? { fields: [
      { selector: '#Save', value: 'changed' }, { selector: '#Missing', value: 'value' },
    ] } : operation === 'drag' ? { from: '#Save', to: '#Missing' } : {
      code: 'await browse.drag({from:"#Save",to:"#Missing",timeout:0});',
    };
    const f = fixture(t, [{ operation, input: { tab: 7, timeout: 0, ...input }, isError: true,
      errorText: 'No element matches selector "#Missing" (waited 9999 ms)' }, {}]);
    const r = invokeReplay(f.path, f.dir);
    assert.equal(r.status, 2);
    assert.equal(r.report.steps.length, 1);
  });
}

test('a checkpoint after only expected target errors captures the checked working tab', t => {
  const f = fixture(t, [{ operation: 'click', input: { tab: 7, selector: '#Missing', timeout: 0 },
    isError: true, errorText: 'No element matches selector "#Missing" (waited 9999 ms)' }]);
  const r = invokeReplay(f.path, f.dir);
  assert.equal(r.status, 0, r.report.stop_reason);
  assert.equal(r.report.checkpoint_screenshots[0].status, 'saved');
  assert.equal(r.report.baseline_screenshot.source, 'working_tab');
});

for (const errorText of ['No element matches selector "#Other" (waited 10000 ms)', 'Element is not visible: #Missing']) {
  test(`a returned error must match the recorded missing target: ${errorText}`, t => {
    const f = fixture(t, [{ operation: 'execute', input: { tab: 7, code: `throw new Error(${JSON.stringify(errorText)});` },
      isError: true, errorText: 'No element matches selector "#Missing" (waited 9999 ms)' }, {}]);
    const r = invokeReplay(f.path, f.dir);
    assert.equal(r.status, 2);
    assert.equal(r.report.steps.length, 1);
    assert.equal(r.report.steps[0].replayed.isError, true);
  });
}

test('--tab binds the primary tab while keeping other logical tabs separate', t => {
  const f = fixture(t, [{}, { logical_tab: 'T2', input: { tab: 8 } }, {}]);
  const r = invokeReplay(f.path, f.dir, { NO_EXECUTE: '1' }, ['--tab', '42']);
  assert.equal(r.status, 0, r.report.stop_reason);
  assert.deepEqual(r.calls.map(c => [c.name, c.args.tab]), [
    ['snapshot', 42], ['tabs', undefined], ['snapshot', 100], ['snapshot', 42],
  ]);
});

test('--tab targets implicit page actions and screenshots from the first checkpoint', t => {
  const f = fixture(t, [{ operation: 'execute', input: { code: 'return true;' }, logical_tab: null }]);
  (f.events.at(-1) as any).report.subtask_results.unshift({ subtask_id: 'S0', status: 'passed' });
  writeFileSync(f.path, f.events.map(e => JSON.stringify(e)).join('\n') + '\n');
  const r = invokeReplay(f.path, f.dir, { EXECUTE_ONLY: '1' }, ['--tab', 'caller-tab']);
  assert.equal(r.status, 0, r.report.stop_reason);
  assert.equal(r.report.baseline_screenshot.source, 'working_tab');
  assert.equal(r.report.checkpoint_screenshots[0].status, 'saved');
  assert.ok(r.calls.every(c => c.name === 'execute' && c.args.tab === 'caller-tab'));
});

for (const opener of ['navigate', 'new', 'new-with-url']) {
  test(`--tab reuses a named tab for the recorded opener: ${opener}`, t => {
    const url = 'https://example.com/start';
    const f = fixture(t, [
      { operation: opener === 'navigate' ? 'navigate' : 'tabs', logical_tab: null,
        input: opener === 'navigate' ? { url } : { action: 'new', ...(opener === 'new-with-url' ? { url } : {}) } },
      {},
    ]);
    (f.events[2] as any).logical_tab = 'T1';
    writeFileSync(f.path, f.events.map(e => JSON.stringify(e)).join('\n') + '\n');
    const r = invokeReplay(f.path, f.dir, { NO_EXECUTE: '1' }, ['--tab', 'caller-tab']);
    assert.equal(r.status, 0, r.report.stop_reason);
    if (opener === 'new') assert.equal(r.report.steps[0].execution, 'reused_tab');
    assert.deepEqual(r.calls.map(c => [c.name, c.args]), [
      ...(opener === 'new' ? [] : [['navigate', { url, tab: 'caller-tab' }]]),
      ['snapshot', { tab: 'caller-tab' }],
    ]);
  });
}

test('CLI gives the working page time to load before capturing baseline', t => {
  const f = fixture(t, [
    { operation: 'tabs', input: { action: 'new' } },
    { operation: 'navigate', input: { tab: 7, url: 'https://example.com' } },
    {},
    { subtask_id: 'S2', logical_tab: 'T2', input: { tab: 8 } },
  ]);
  (f.events[1] as any).logical_tab = null;
  (f.events[2] as any).result = ok({ tab: 7 });
  (f.events.at(-1) as any).report.subtask_results.push({ subtask_id: 'S2', status: 'failed' });
  writeFileSync(f.path, f.events.map(e => JSON.stringify(e)).join('\n') + '\n');
  const r = invokeReplay(f.path, f.dir, { CHECKPOINT_SCREENSHOTS: '1', NO_EXECUTE: '1' });
  assert.equal(r.status, 0, r.report.stop_reason);
  assert.deepEqual(r.calls.map(c => [c.name, c.args.tab]), [
    ['tabs', undefined], ['navigate', 100], ['screenshot', 100], ['snapshot', 100], ['screenshot', 100],
    ['tabs', undefined], ['snapshot', 101], ['screenshot', 101],
  ]);
  assert.ok(r.calls[2].receivedAt - r.calls[1].receivedAt >= 1_950, 'baseline capture must wait for startup');
  assert.equal(r.report.baseline_screenshot.status, 'saved');
  assert.equal(r.report.baseline_screenshot.source, 'working_tab');
  assert.equal(basename(r.report.baseline_screenshot.path), 'baseline.png');
  assert.equal(readFileSync(r.report.baseline_screenshot.path).subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.deepEqual(r.report.checkpoint_screenshots.map((s: { subtask_id: string; status: string }) => [s.subtask_id, s.status]), [
    ['S1', 'saved'], ['S2', 'saved'],
  ]);
  for (const screenshot of r.report.checkpoint_screenshots) {
    assert.equal(readFileSync(screenshot.path).subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  }
  assert.equal(r.report.steps.length, 4);
});

test('CLI captures and closes a temporary blank baseline when the first checkpoint has no working page', t => {
  const f = fixture(t, []);
  const r = invokeReplay(f.path, f.dir, { CHECKPOINT_SCREENSHOTS: '1', NO_EXECUTE: '1' });
  assert.equal(r.status, 0, r.report.stop_reason);
  assert.equal(r.report.baseline_screenshot.status, 'saved');
  assert.equal(r.report.baseline_screenshot.source, 'blank_tab');
  assert.deepEqual(r.calls.map(c => [c.name, c.args.action, c.args.tab]), [
    ['tabs', 'new', undefined], ['screenshot', undefined, 100], ['tabs', 'close', 100],
  ]);
  assert.equal(r.report.checkpoint_screenshots[0].status, 'skipped');
});

test('CLI captures through execute when Browse exposes no standalone screenshot tool', t => {
  const f = fixture(t, [{}]);
  const r = invokeReplay(f.path, f.dir, { EXECUTE_ONLY: '1' });
  assert.equal(r.status, 0, r.report.stop_reason);
  assert.equal(r.report.checkpoint_screenshots[0].status, 'saved');
  assert.equal(readFileSync(r.report.checkpoint_screenshots[0].path).subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
});

test('a returned screenshot error is reported without changing replay status', t => {
  const f = fixture(t, [{}]);
  const r = invokeReplay(f.path, f.dir, { CHECKPOINT_SCREENSHOTS: 'error', NO_EXECUTE: '1' });
  assert.equal(r.status, 0, r.report.stop_reason);
  assert.equal(r.report.checkpoint_screenshots[0].status, 'failed');
  assert.equal(r.report.checkpoint_screenshots[0].path, undefined);
});

for (const [mode, reason] of [['loading', undefined], ['navigate', 'navigation'], ['timeout', 'stability_timeout']] as const) {
  test(`replay checkpoint selects the right frame when the page is ${mode}`, t => {
    const f = fixture(t, [{ operation: 'navigate', input: { tab: 7, url: 'https://example.com' } }, {}, { subtask_id: 'S2' }]);
    const r = invokeReplay(f.path, f.dir, { CHECKPOINT_PAGE_CHANGE: mode });
    assert.equal(r.status, 0, r.report.stop_reason);
    const screenshot = r.report.checkpoint_screenshots[0];
    assert.equal(screenshot.frame, reason ? 'initial' : 'stable');
    assert.equal(screenshot.fallback_reason, reason);
    const expected = reason
      ? 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR1sAAAAASUVORK5CYII='
      : 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADUlEQVR4nGNg+M/wHwAEAQH/bWuvTQAAAABJRU5ErkJggg==';
    assert.equal(readFileSync(screenshot.path).toString('base64'), expected);
    assert.equal(r.calls.at(-1)?.name, 'snapshot', 'next subtask starts after the checkpoint capture');
  });
}

test('public CLI continues after returned errors once, compares only status and maps fresh tabs', t => {
  const f = fixture(t, [{}, { input: { tab: 7, error: true }, isError: true },
    { operation: 'execute', input: { tab: 7, code: 'return false;' } }, {}]);
  const r = invokeReplay(f.path, f.dir);
  assert.equal(r.status, 0);
  assert.equal(r.report.steps.length, 4);
  assert.equal(r.calls.filter(c => c.name === 'snapshot').length, 3);
  assert.ok(r.calls.filter(c => c.args.tab !== undefined).every(c => c.args.tab === 100));
  assert.equal(r.report.verified_verdict, null);
  assert.equal(r.report.original_subtasks[0].observation, 'Original observed page');
  assert.equal(r.report.steps[2].replayed.isError, false);
});

test('status mismatches in both directions continue to the final call', t => {
  const f = fixture(t, [{ input: { tab: 7, error: true } }, { isError: true }, {}]);
  const r = invokeReplay(f.path, f.dir);
  assert.equal(r.status, 1);
  assert.deepEqual(r.report.divergences.map((d: { toolCallId: string }) => d.toolCallId), ['call-0', 'call-1']);
  assert.equal(r.report.first_divergence.toolCallId, 'call-0');
  assert.equal(r.report.steps[2].execution, 'responded');
});

for (const input of [{ tab: 7, ref: 'e12' }, { tab: 7, selector: 'role=button[name="Missing"]', timeout: 0 }, { tab: 7, selector: 'role=button[name="WrongName"]', timeout: 0 }, { tab: 7, selector: 'role=button[name="Ambiguous"]' }]) {
  test(`unconfirmed target stops before action: ${JSON.stringify(input)}`, t => {
    const f = fixture(t, [{ operation: 'click', input }]);
    const r = invokeReplay(f.path, f.dir);
    assert.equal(r.status, 2);
    assert.equal(r.calls.some(c => c.name === 'click'), false);
    assert.equal(r.report.steps[0].execution, 'not_executed');
    assert.ok(r.report.stop_reason);
    assert.equal('replayed' in r.report.steps[0], false);
  });
}

test('replays the unique input inside the first filter in both action APIs', t => {
  const selector = '.filter-item >> nth=0 >> input';
  const f = fixture(t, [
    { operation: 'fill', input: { tab: 7, selector, text: '10' } },
    { operation: 'execute', input: { tab: 7, code: `
      await page.locator('.filter-item').first().locator('input').fill('20');
      return selected;
    ` } },
  ]);
  const r = invokeReplay(f.path, f.dir);
  assert.equal(r.status, 0, r.report.stop_reason);
  assert.equal(r.calls.find(c => c.name === 'fill').args.selector, selector);
  assert.deepEqual(JSON.parse(r.report.steps[1].replayed.content[0].text), ['20']);
});

test('rejects multiple inputs inside a positional container before filling', t => {
  const f = fixture(t, [{ operation: 'fill', input: {
    tab: 7, selector: '.Ambiguous >> nth=0 >> input', text: '10',
  } }]);
  const r = invokeReplay(f.path, f.dir);
  assert.equal(r.status, 2);
  assert.match(r.report.stop_reason, /matched 2/);
  assert.equal(r.calls.some(c => c.name === 'fill'), false);
});

test('replays exact CSS attributes and class selectors across Browse action APIs', t => {
  const f = fixture(t, [
    { operation: 'click', input: { tab: 7, selector: "span[title='text']" } },
    { operation: 'click', input: { tab: 7, selector: '.frame-menu-icon' } },
    { operation: 'execute', input: { tab: 7, code: `
      await page.click('css=#menu > span.frame-menu-icon.active');
      await page.locator('input[placeholder="Search"]').fill('text');
      await page.locator('img[alt="Orders"]').click();
      await page.locator('label[for=orders]').click();
      await browse.click({selector:'button[aria-labelledby="order-name"]'});
      await page.locator('internal:attr=[title="Details"s]').click();
    ` } },
  ]);
  const r = invokeReplay(f.path, f.dir);
  assert.equal(r.status, 0, r.report.stop_reason);
  assert.equal(r.report.steps[2].replayed.isError, false);
});

test('accepts a plain selector when the live count is one in both action APIs', t => {
  const f = fixture(t, [
    { operation: 'click', input: { tab: 7, selector: 'button' } },
    { operation: 'execute', input: { tab: 7, code: 'await page.locator("input").fill("value"); return selected;' } },
  ]);
  const r = invokeReplay(f.path, f.dir);
  assert.equal(r.status, 0, r.report.stop_reason);
  assert.deepEqual(JSON.parse(r.report.steps[1].replayed.content[0].text), ['button', 'value']);
});

for (const selector of ['.Ambiguous', '.LateAmbiguous']) {
  test(`replay refuses unconfirmed CSS target ${selector}`, t => {
    const f = fixture(t, [{ operation: 'click', input: { tab: 7, selector } }]);
    const r = invokeReplay(f.path, f.dir);
    assert.equal(r.status, 2, r.report.stop_reason);
    assert.equal(r.calls.some(c => c.name === 'click'), false);
    if (selector.endsWith('Ambiguous')) assert.match(r.report.stop_reason, /matched 2/);
  });
}

for (const executeOnly of [false, true]) {
  test(`waits for late targets before dispatching actions once (execute-only: ${executeOnly})`, t => {
    const f = fixture(t, [
      { operation: 'click', input: { tab: 7, selector: '#LateMenu' } },
      { operation: 'execute', input: { tab: 7, code: `
        await page.locator('#LateRow').click();
        await page.click('#LateDetails');
        await browse.click({ selector: '#LateApply' });
        return selected;
      ` } },
    ]);
    const r = invokeReplay(f.path, f.dir, executeOnly ? { EXECUTE_ONLY: '1' } : {});
    assert.equal(r.status, 0, r.report.stop_reason);
    const selected = JSON.parse(r.report.steps[1].replayed.content[0].text);
    assert.deepEqual(selected, ['#LateMenu', '#LateRow', '#LateDetails >> nth=0', '#LateApply']);
  });
}

for (const executeOnly of [false, true]) {
  test(`replays coordinate clicks between recorded waits (execute-only: ${executeOnly})`, t => {
    const before = { selector: '#menu', state: 'visible', timeout: 350 };
    const after = { selector: '#spinner', state: 'hidden', timeout: 800 };
    const point = { x: 0, y: 80.5, button: 'right' };
    const f = fixture(t, [
      { operation: 'wait_for', input: { tab: 7, ...before } },
      { operation: 'click', input: { tab: 7, ...point } },
      { operation: 'wait_for', input: { tab: 7, ...after } },
      { operation: 'execute', input: { tab: 7, code: 'return selected;' } },
    ]);
    const r = invokeReplay(f.path, f.dir, executeOnly ? { EXECUTE_ONLY: '1' } : {});
    assert.equal(r.status, 0, r.report.stop_reason);
    assert.deepEqual(JSON.parse(r.report.steps[3].replayed.content[0].text), [{ tab: 100, ...point }]);
    const clickIndex = r.calls.findIndex(c => executeOnly
      ? c.name === 'execute' && c.args.code.startsWith('return await browse["click"]')
      : c.name === 'click');
    assert.ok(clickIndex > 0);
    const clickedAt = r.calls[clickIndex].receivedAt;
    assert.ok(clickedAt - r.calls[clickIndex - 1].receivedAt >= 1950, 'pause before coordinate click');
    assert.ok(r.calls[clickIndex + 1].receivedAt - clickedAt >= 1950, 'pause after coordinate click');
    if (!executeOnly) {
      assert.deepEqual(r.calls.filter(c => ['click', 'wait_for'].includes(c.name)).map(c => [c.name, c.args]), [
        ['wait_for', { tab: 100, ...before }], ['click', { tab: 100, ...point }], ['wait_for', { tab: 100, ...after }],
      ]);
    }
  });
}

test('preserves awaited code around coordinate clicks inside execute', t => {
  const f = fixture(t, [{ operation: 'execute', input: { tab: 7, code: `
    await new Promise(resolve => setTimeout(() => { selected.push('ready'); resolve(); }, 5));
    await page.mouse.click(10, 20);
    await browse.click({ x: 0, y: 30 });
    await page.mouse.dblclick(20, 40);
    await browse.click({ selector: '#save' });
    await new Promise(resolve => setTimeout(() => { selected.push('done'); resolve(); }, 5));
    return selected;
  ` } }]);
  const r = invokeReplay(f.path, f.dir, { TRACE_CLICK_PAUSES: '1' });
  assert.equal(r.status, 0, r.report.stop_reason);
  assert.deepEqual(JSON.parse(r.report.steps[0].replayed.content[0].text), [
    'ready',
    'waited 2s', { x: 10, y: 20 }, 'waited 2s',
    'waited 2s', { x: 0, y: 30 }, 'waited 2s',
    'waited 2s', { x: 20, y: 40, clickCount: 2 }, 'waited 2s',
    '#save', 'done',
  ]);
});

test('replays coordinate hover and drag inside execute without click pauses', t => {
  const f = fixture(t, [{ operation: 'execute', input: { tab: 7, code: `
    await browse.hover({ x: 0, y: 30 });
    await browse.drag({ from: { x: 0, y: 30 }, to: { x: 14.5, y: 80 } });
    await page.mouse.move(10, 20);
    await page.mouse.down();
    await page.mouse.move(80, 90, { steps: 5 });
    await page.mouse.up();
    return selected;
  ` } }]);
  const r = invokeReplay(f.path, f.dir, { TRACE_CLICK_PAUSES: '1' });
  assert.equal(r.status, 0, r.report.stop_reason);
  assert.deepEqual(JSON.parse(r.report.steps[0].replayed.content[0].text), [
    { x: 0, y: 30 }, { x: 0, y: 30 }, { x: 14.5, y: 80 },
    ['move', 10, 20, {}], 'down', ['move', 80, 90, { steps: 5 }], 'up',
  ]);
});

test('stops at the target deadline and never dispatches a missing action', t => {
  const f = fixture(t, [{ operation: 'click', input: { tab: 7, selector: '#Missing', timeout: 30 } }]);
  const r = invokeReplay(f.path, f.dir);
  assert.equal(r.status, 2);
  assert.match(r.report.stop_reason, /matched 0 after waiting up to 30 ms/);
  assert.equal(r.calls.some(c => c.name === 'click'), false);
});

for (const code of [
  'const oldTab = 7; await browse.navigate({tab:oldTab,url:"https://example.com"}); return true;',
  'const oldTab = 7; await browse.tabs({action:"close",tab:oldTab}); return true;',
  'await page.click(\'role=button[name="Ambiguous"]\'); return true;',
]) {
  test(`execute cannot bypass tab or ambiguity checks: ${code}`, t => {
    const f = fixture(t, [{ operation: 'execute', input: { tab: 7, code } }]);
    const r = invokeReplay(f.path, f.dir);
    assert.equal(r.status, 2);
    assert.equal(r.report.steps[0].execution, 'target_resolution_stopped');
  });
}

test('returned error while opening a tab still permits recorded recovery', t => {
  const f = fixture(t, [{ operation: 'navigate', input: { url: 'https://example.com', error: true }, logical_tab: null },
    { operation: 'navigate', input: { tab: 7, url: 'https://example.com/recover' } }, {}]);
  (f.events[2] as any).logical_tab = 'T1';
  writeFileSync(f.path, f.events.map(e => JSON.stringify(e)).join('\n') + '\n');
  const r = invokeReplay(f.path, f.dir);
  assert.equal(r.status, 1, r.report.stop_reason);
  assert.equal(r.report.steps[2].execution, 'responded');
});

test('tab arrays, chosen ids and window references never reuse source physical handles', t => {
  const f = fixture(t, [{ operation: 'tabs', input: { action: 'new', id: 'case-tab' }, logical_tab: null },
    { input: { tab: 'case-tab' } },
    { operation: 'tabs', input: { action: 'new', windowOf: 'case-tab' }, logical_tab: null },
    { operation: 'tabs', input: { action: 'close', tabs: ['case-tab', 7] }, logical_tab: null }]);
  (f.events[2] as any).logical_tab = 'T1';
  (f.events[2] as any).result = ok({ tab: 7 });
  (f.events[5] as any).tab_bindings = { windowOf: 'T1' };
  (f.events[6] as any).logical_tab = 'T2';
  (f.events[7] as any).tab_bindings = { 'tabs.0': 'T1', 'tabs.1': 'T1' };
  writeFileSync(f.path, f.events.map(e => JSON.stringify(e)).join('\n') + '\n');
  const r = invokeReplay(f.path, f.dir);
  assert.equal(r.status, 0, r.report.stop_reason);
  const opened = r.calls.find(c => c.name === 'tabs' && c.args.id);
  assert.notEqual(opened.args.id, 'case-tab');
  assert.equal(r.calls.find(c => c.args.windowOf).args.windowOf, 100);
  assert.deepEqual(r.calls.find(c => c.args.action === 'close').args.tabs, [100, 100]);
});

test('report path cannot overwrite its input trajectory', t => {
  const f = fixture(t, [{}]);
  const original = readFileSync(f.path, 'utf8');
  const child = spawnSync(process.execPath, [resolve('bin/qa-replay.mjs'), f.path, '--report', f.path], { encoding: 'utf8', timeout: 10000 });
  assert.equal(child.status, 2);
  assert.equal(readFileSync(f.path, 'utf8'), original);
});

test('default Browse execute-only catalog can replay direct operations', t => {
  const f = fixture(t, [{}, { operation: 'click', input: { tab: 7, selector: 'role=button[name="Save"]' } }]);
  const r = invokeReplay(f.path, f.dir, { EXECUTE_ONLY: '1' });
  assert.equal(r.status, 0);
  assert.equal(r.report.steps[1].execution, 'responded');
});

test('computed JS values are recalculated in each invocation; literals remain literal', t => {
  const f = fixture(t, [{ operation: 'execute', input: { tab: 7,
    code: 'await page.getByRole("button", {name:"Create",exact:true}).click(); const id = await page.evaluate(() => 0); await page.goto("/orders/" + id); return selected.at(-1);' } },
    { operation: 'navigate', input: { tab: 7, url: 'https://example.com/orders/4711' } }]);
  for (const id of ['7211', '8922']) {
    const r = invokeReplay(f.path, f.dir, { CREATED_ID: id });
    assert.equal(r.status, 0);
    assert.equal(r.report.steps[0].replayed.content[0].text, JSON.stringify('/orders/' + id));
    assert.equal(r.calls.find(c => c.name === 'navigate').args.url, 'https://example.com/orders/4711');
  }
});

test('execute runtime target checks stop an ambiguous computed locator before clicking', t => {
  const f = fixture(t, [{ operation: 'execute', input: { tab: 7,
    code: 'const label = "Ambiguous"; await page.getByRole("button", {name:label,exact:true}).click(); return selected;' } }]);
  const r = invokeReplay(f.path, f.dir);
  assert.equal(r.status, 2);
  assert.match(r.report.stop_reason, /exactly one/);
  assert.equal(r.report.steps[0].execution, 'target_resolution_stopped');
  assert.equal(r.report.last_responded_toolCallId, 'call-0');
});

test('unavailable tool stops before submission and does not invent a lost response', t => {
  const f = fixture(t, [{ operation: 'execute', input: { code: 'return true;' }, logical_tab: null }]);
  const r = invokeReplay(f.path, f.dir, { NO_EXECUTE: '1' });
  assert.equal(r.status, 2);
  assert.equal(r.report.steps[0].execution, 'not_executed');
  assert.equal(r.report.last_responded_toolCallId, null);
  assert.equal('replayed' in r.report.steps[0], false);
});

test('execute can use native browse calls and words ref and tab inside business text', t => {
  const f = fixture(t, [{ operation: 'execute', input: { tab: 7,
    code: 'await browse.click({selector:"role=button[name=\\"Save\\"]"}); return "ref tab: text";' } }]);
  const r = invokeReplay(f.path, f.dir);
  assert.equal(r.status, 0);
});

test('waits complete before the next statement and returned wait timeouts allow recovery', t => {
  const f = fixture(t, [{ operation: 'execute', input: { tab: 7,
    code: 'let ready = false; const completion = new Promise(resolve => setTimeout(() => { ready = true; resolve(); }, 5)); await completion; if (!ready) throw new Error("not ready"); return ready;' } },
    { operation: 'wait_for', input: { tab: 7, text: 'Ready', timeout: 1, error: true }, isError: true }, {}]);
  const r = invokeReplay(f.path, f.dir);
  assert.equal(r.status, 0);
  assert.equal(r.report.steps[2].execution, 'responded');
});

test('focused key presses and both drag endpoints retain the native Browse contract', t => {
  const f = fixture(t, [{ operation: 'press', input: { tab: 7, key: 'Enter' } },
    { operation: 'drag', input: { tab: 7, from: { selector: '#source' }, to: 'testid=destination' } },
    { operation: 'execute', input: { tab: 7, code: 'await browse.press({key:"Escape"}); await browse.drag({from:"#source",to:"#destination"}); await browse.wait_for({selector:"#Missing",state:"visible",timeout:500}); return true;' } }]);
  const r = invokeReplay(f.path, f.dir);
  assert.equal(r.status, 0, r.report.stop_reason);
  assert.equal(r.calls.find(c => c.name === 'press').args.key, 'Enter');
  assert.deepEqual(r.calls.find(c => c.name === 'drag').args.from, { selector: '#source' });
});

test('execute preserves native expression returns, directive prologues and local variable scope', t => {
  const f = fixture(t, [{ operation: 'execute', input: { tab: 7, code: '40 + 2;' } },
    { operation: 'execute', input: { tab: 7, code: '"use strict"; undeclaredQaValue = 2;' }, isError: true },
    { operation: 'execute', input: { tab: 7, code: 'var __qaReplayGuard = 1; return 7;' } }]);
  const r = invokeReplay(f.path, f.dir);
  assert.equal(r.status, 0, r.report.stop_reason);
  assert.equal(r.report.steps[0].replayed.content[0].text, '42');
  assert.equal(r.report.steps[2].replayed.content[0].text, '7');
});

test('selector and scope survive a new tab; execute returns and errors retain separate boundaries', t => {
  const code = 'await page.getByRole("button", {name:"Save",exact:true}).click(); throw new Error("after action");';
  const f = fixture(t, [{ operation: 'click', input: { tab: 7, selector: '#order-4711 >> role=button[name="Open"]' } },
    { operation: 'execute', input: { tab: 7, code }, isError: true },
    { operation: 'execute', input: { tab: 7, code: 'return 99;' } }]);
  const r = invokeReplay(f.path, f.dir);
  assert.equal(r.status, 0);
  assert.equal(r.calls.find(c => c.name === 'click').args.selector, '#order-4711 >> role=button[name="Open"]');
  assert.match(r.report.steps[1].replayed.content[0].text, /after action/);
  assert.equal(r.report.steps[2].replayed.content[0].text, '99');
  assert.equal(r.report.steps[1].input.code, code);
});

test('resolves a recorded compact ref in its own tab and dispatches a selector', t => {
  const f = fixture(t, [
    { operation: 'snapshot', input: { tab: 7, within: '#filters' } },
    { operation: 'snapshot', input: { tab: 8 }, logical_tab: 'T2' },
    { operation: 'click', input: { tab: 7, ref: '@e14' } },
  ]);
  (f.events[2] as any).result.content[0].text = JSON.stringify({
    content: [{ type: 'text', text: 'Tab: 7\n- button "text" [ref=e14]' }],
  });
  (f.events[4] as any).result.content[0].text = '- button "different" [ref=e14]';
  writeFileSync(f.path, f.events.map(e => JSON.stringify(e)).join('\n') + '\n');
  const r = invokeReplay(f.path, f.dir);
  assert.equal(r.status, 0, r.report.stop_reason);
  const selector = '#filters >> internal:role=button[name="text"s]';
  assert.deepEqual(r.calls.find(c => c.name === 'click').args, { tab: 100, selector });
  assert.deepEqual(r.report.steps[2].resolved_target, { ref: '@e14', selector, snapshot_tool_call_id: 'call-0' });
});

test('resolves a compact ref after eval from the latest snapshot of the same tab', t => {
  const f = fixture(t, [
    { operation: 'snapshot', input: { tab: 7 } },
    { operation: 'snapshot', input: { tab: 7 } },
    { operation: 'snapshot', input: { tab: 8 }, logical_tab: 'T2' },
    { operation: 'eval', input: { tab: 7, expression: 'document.title' } },
    { operation: 'click', input: { tab: 7, ref: 'e14' } },
  ]);
  (f.events[2] as any).result.content[0].text = '- button "Old" [ref=e14]';
  (f.events[4] as any).result.content[0].text = '- button "Current" [ref=e14]';
  (f.events[6] as any).result.content[0].text = '- button "Other tab" [ref=e14]';
  writeFileSync(f.path, f.events.map(e => JSON.stringify(e)).join('\n') + '\n');

  assert.deepEqual(readTrajectory(f.path).calls[4].resolved_ref, {
    ref: 'e14', selector: 'internal:role=button[name="Current"s]', snapshot_tool_call_id: 'call-1',
  });
});

test('resolves a compact ref in the tenth snapshot but skips the eleventh', t => {
  const f = fixture(t, [
    ...Array.from({ length: 11 }, () => ({ operation: 'snapshot', input: { tab: 7 } })),
    { operation: 'click', input: { tab: 7, ref: 'e14' } },
    { operation: 'click', input: { tab: 7, ref: 'e11' } },
  ]);
  for (let index = 0; index < 11; index++) {
    (f.events[2 * index + 2] as any).result.content[0].text = '- button "Unrelated" [ref=e99]';
  }
  (f.events[2] as any).result.content[0].text = '- button "Expired" [ref=e11]';
  (f.events[4] as any).result.content[0].text = '- button "In range" [ref=e14]';
  writeFileSync(f.path, f.events.map(e => JSON.stringify(e)).join('\n') + '\n');

  const { calls } = readTrajectory(f.path);
  assert.deepEqual(calls[11].resolved_ref, {
    ref: 'e14', selector: 'internal:role=button[name="In range"s]', snapshot_tool_call_id: 'call-1',
  });
  assert.equal(calls[12].resolved_ref, undefined);
});

for (const executeOnly of [false, true]) {
  test(`replays eval with a verified selector in place of its ref (execute-only: ${executeOnly})`, t => {
    const expression = '(element, suffix) => element.textContent + suffix';
    const f = fixture(t, [{}, { operation: 'eval', input: { tab: 7, ref: 'e14', expression, arg: '!' } }]);
    (f.events[2] as any).result.content[0].text = '- button "Save" [ref=e14]';
    writeFileSync(f.path, f.events.map(e => JSON.stringify(e)).join('\n') + '\n');

    const r = invokeReplay(f.path, f.dir, executeOnly ? { EXECUTE_ONLY: '1' } : {});
    assert.equal(r.status, 0, r.report.stop_reason);
    const selector = 'internal:role=button[name="Save"s]';
    assert.deepEqual(JSON.parse(r.report.steps[1].replayed.content[0].text), { tab: 100, expression, arg: '!', selector });
    assert.deepEqual(r.report.steps[1].resolved_target, { ref: 'e14', selector, snapshot_tool_call_id: 'call-0' });
  });
}

test('resolves refs in find output and ARIA while skipping unrelated lines and iframe descendants', t => {
  const f = fixture(t, [
    { operation: 'snapshot', input: { tab: 7, find: 'Save' } },
    { operation: 'aria_snapshot', input: { tab: 7 } },
    ...['e14', 'e15', 'a4', 'f1a3'].map(ref => ({ operation: 'click', input: { tab: 7, ref } })),
  ]);
  (f.events[2] as any).result.content[0].text = [
    '2 matching snapshot lines:', '...', '- table', '  | Column | Value |',
    '- button "Save" [ref=e14]', '- button "Save" [ref=e15]',
  ].join('\n');
  (f.events[4] as any).result.content[0].text = [
    '- main:', '  - iframe "Embedded" [src=example.com] [ref=a2]:',
    '    - button "Close" [ref=f1a3]', '    - ...', '  - button "Close" [active] [ref=a4]:',
  ].join('\n');
  writeFileSync(f.path, f.events.map(e => JSON.stringify(e)).join('\n') + '\n');

  assert.deepEqual(readTrajectory(f.path).calls.slice(2).map(call => call.resolved_ref?.selector), [
    'internal:role=button[name="Save"s] >> nth=0', 'internal:role=button[name="Save"s] >> nth=1',
    'internal:role=button[name="Close"s]', undefined,
  ]);
});

test('rewrites nested fill refs and records their resolved selectors by field index', t => {
  const f = fixture(t, [{}, { operation: 'fill', input: { tab: 7, fields: [
    { ref: 'e14', value: 'Example' }, { selector: 'input[type=checkbox]', checked: false },
  ] } }]);
  (f.events[2] as any).result.content[0].text = '- textbox "Name" [ref=e14]';
  writeFileSync(f.path, f.events.map(e => JSON.stringify(e)).join('\n') + '\n');
  const r = invokeReplay(f.path, f.dir);
  assert.equal(r.status, 0, r.report.stop_reason);
  const selector = 'internal:role=textbox[name="Name"s]';
  assert.deepEqual(r.report.steps[1].resolved_fields, { 0: { ref: 'e14', selector, snapshot_tool_call_id: 'call-0' } });
  assert.deepEqual(r.calls.find(c => c.name === 'fill').args.fields, [
    { selector, value: 'Example' }, { selector: 'input[type=checkbox]', checked: false },
  ]);
});

test('checks every fill target before submitting a batch', t => {
  const f = fixture(t, [{ operation: 'fill', input: { tab: 7, fields: [
    { selector: '#name', value: 'Example' }, { selector: '#Ambiguous', checked: false },
  ] } }]);
  const r = invokeReplay(f.path, f.dir);
  assert.equal(r.status, 2);
  assert.match(r.report.stop_reason, /matched 2/);
  assert.equal(r.calls.some(c => c.name === 'fill'), false);
});

test('replays coordinate hover and both point and mixed drag endpoints', t => {
  const from = { x: 0, y: 30 };
  const to = { x: 14.5, y: 80 };
  const f = fixture(t, [
    { operation: 'hover', input: { tab: 7, ...from } },
    { operation: 'drag', input: { tab: 7, from, to } },
    { operation: 'drag', input: { tab: 7, from, to: { selector: 'article' } } },
  ]);
  const r = invokeReplay(f.path, f.dir);
  assert.equal(r.status, 0, r.report.stop_reason);
  assert.deepEqual(r.calls.filter(c => c.name === 'hover' || c.name === 'drag').map(c => c.args), [
    { tab: 100, ...from }, { tab: 100, from, to }, { tab: 100, from, to: { selector: 'article' } },
  ]);
});

test('submits wait and screenshot without a selector count preflight', t => {
  const f = fixture(t, [
    { operation: 'wait_for', input: { tab: 7, selector: '#Missing', state: 'hidden' } },
    { operation: 'screenshot', input: { tab: 7, selector: '#Missing' } },
  ]);
  const r = invokeReplay(f.path, f.dir, { CHECKPOINT_SCREENSHOTS: '1' });
  assert.equal(r.status, 0, r.report.stop_reason);
  assert.deepEqual(r.calls.filter(c => c.args.selector === '#Missing').map(c => c.name), ['wait_for', 'screenshot']);
  assert.equal(r.calls.some(c => c.name === 'execute' && c.args.code.includes('#Missing')), false);
});

for (const scenario of ['navigated', 'late', 'delta', 'iframe', 'ambiguous replay']) {
  test(`stops before clicking a compact ref with ${scenario} evidence`, t => {
    const snapshot: Step = { operation: 'snapshot', input: { tab: 7 } };
    const click: Step = { operation: 'click', input: { tab: 7, ref: 'e14' } };
    const extra: Step[] = scenario === 'navigated' ? [{ operation: 'navigate', input: { tab: 7, url: 'https://example.com' } }] : [];
    if (scenario === 'delta') snapshot.input!.delta = true;
    const f = fixture(t, [snapshot, ...extra, click]);
    (f.events[2] as any).result.content[0].text = scenario === 'ambiguous replay' ? '- button "Ambiguous" [ref=e14]'
      : scenario === 'iframe' ? '- iframe "embedded"\n  - button "text" [ref=e14]'
      : '- button "text" [ref=e14]';
    if (scenario === 'late') [f.events[2], f.events[3]] = [f.events[3], f.events[2]];
    writeFileSync(f.path, f.events.map(e => JSON.stringify(e)).join('\n') + '\n');
    const r = invokeReplay(f.path, f.dir);
    assert.equal(r.status, 2, r.report.stop_reason);
    assert.equal(r.calls.some(c => c.name === 'click'), false);
    assert.match(r.report.stop_reason, scenario === 'ambiguous replay' ? /matched 2/ : /unconfirmed target.*e14/i);
  });
}

test('old refs inside execute are rejected before the block is submitted', t => {
  const f = fixture(t, [{ operation: 'execute', input: { tab: 7, code: 'await ref("e12").click(); return true;' } }]);
  const r = invokeReplay(f.path, f.dir);
  assert.equal(r.status, 2);
  assert.equal(r.calls.filter(c => c.name === 'execute').length, 0);
  assert.match(r.report.stop_reason, /ref/i);
});

test('response loss after a divergence takes exit-code priority and has no invented isError', t => {
  const f = fixture(t, [{ isError: true }, { input: { tab: 7, disconnect: true } }, {}]);
  const r = invokeReplay(f.path, f.dir);
  assert.equal(r.status, 2);
  assert.equal(r.report.divergences.length, 1);
  assert.equal(r.report.last_responded_toolCallId, 'call-0');
  assert.equal(r.report.steps[1].execution, 'response_not_received');
  assert.equal('replayed' in r.report.steps[1], false);
});

for (const corruption of ['truncated', 'missing-result', 'duplicate', 'version']) {
  test(`invalid journal is rejected before Browse starts: ${corruption}`, t => {
    const f = fixture(t, [{}]);
    if (corruption === 'truncated') writeFileSync(f.path, readFileSync(f.path, 'utf8') + '{');
    else {
      const events = f.events as any[];
      if (corruption === 'missing-result') events.splice(2, 1);
      if (corruption === 'duplicate') events.splice(2, 0, events[1]);
      if (corruption === 'version') events[0].schema_version = 2;
      writeFileSync(f.path, events.map(e => JSON.stringify(e)).join('\n') + '\n');
    }
    const r = invokeReplay(f.path, f.dir);
    assert.equal(r.status, 2);
    assert.equal(r.calls.length, 0);
    assert.match(r.report.stop_reason, /trajectory|record|journal|version/i);
  });
}
