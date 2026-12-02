// Controlled replacement for the external Browse process, not for replay logic.
import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';
import vm from 'node:vm';
let nextTab = 100;
let created = Number(process.env.CREATED_ID || 7000);
const selected = [];
const image = { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR1sAAAAASUVORK5CYII=' };
class Locator {
  constructor(selector) { this._selector = selector; }
  async count() { return this._selector.includes('Missing') || this._selector.includes('WrongName') ? 0 : this._selector.endsWith('nth=0') ? 1 : this._selector.includes('Ambiguous') ? 2 : 1; }
  async click() { selected.push(this._selector); return true; }
  async fill(value) { selected.push(value); }
  async waitFor() { await Promise.resolve(); }
  locator(child) { return locator(this._selector + ' >> ' + child); }
  first() { return locator(this._selector + ' >> nth=0'); }
  async getAttribute() { return '/orders/' + created; }
}
function locator(selector) { return new Locator(selector); }
class Page {
  constructor() { this._tab = 100; }
  locator(selector) { return locator(selector); }
  async click(selector) { return this.locator(selector).first().click(); }
  getByRole(role, options = {}) { return locator(`internal:role=${role}[name=${JSON.stringify(options.name)}s]`); }
  getByTestId(id) { return locator(`internal:testid=[data-testid=${JSON.stringify(id)}s]`); }
  async evaluate() { return created; }
  async goto(url) { selected.push(url); }
  async screenshot() { return image; }
}
const page = new Page();
for await (const line of createInterface({ input: process.stdin })) {
  const req = JSON.parse(line);
  if (!('id' in req)) continue;
  let result = {};
  if (req.method === 'initialize') result = { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } };
  if (req.method === 'tools/list') {
    const names = process.env.NO_EXECUTE ? ['tabs','snapshot'] : process.env.EXECUTE_ONLY ? ['tabs','execute'] : ['tabs','execute','snapshot','click','navigate','wait_for','fill','press','drag'];
    if (process.env.CHECKPOINT_SCREENSHOTS) names.push('screenshot');
    result = { tools: names.map(name => ({ name, inputSchema: { type: 'object' } })) };
  }
  if (req.method === 'tools/call') {
    const { name, arguments: args } = req.params;
    appendFileSync(process.env.BROWSE_CALLS, JSON.stringify({ name, args }) + '\n');
    if (args.disconnect) process.exit(0);
    let value;
    try {
      if (name === 'tabs') value = { tab: nextTab++ };
      else if (name === 'screenshot') {
        if (process.env.CHECKPOINT_SCREENSHOTS === 'error') throw new Error('Screenshot unavailable');
        value = image;
      }
      else if (name === 'execute') {
        value = await vm.runInNewContext(`(async () => { ${args.code} })()`, { page, browse: {
          async snapshot(input) { return { tab: input.tab }; },
          async click(input) { selected.push(input.selector); return true; },
          async press(input) { selected.push(input.key); return true; },
          async drag(input) { selected.push(input.from, input.to); return true; },
          async navigate(input) { selected.push(input.tab); return input; },
          async tabs(input) { selected.push(input.tab); return input; },
          async wait_for() { return 'condition met'; },
        }, selected, created, ref() { throw new Error('stale ref executed'); }, setTimeout });
      } else if (args.error) throw new Error('returned Browse timeout');
      else if (name === 'navigate') value = { tab: args.tab ?? nextTab++, url: args.url };
      else value = { tab: args.tab, selected: args.selector, waited: name === 'wait_for' };
      result = { content: value === image ? [image] : [{ type: 'text', text: JSON.stringify(value) ?? 'undefined' }], isError: false };
    } catch (error) { result = { content: [{ type: 'text', text: error.message }], isError: true }; }
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }) + '\n');
}
