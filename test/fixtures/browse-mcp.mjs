// Controlled replacement for the external Browse process, not for replay logic.
import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';
import vm from 'node:vm';
let nextTab = 100;
let created = Number(process.env.CREATED_ID || 7000);
const selected = [];
const image = { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR1sAAAAASUVORK5CYII=' };
const readyImage = { ...image, data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADUlEQVR4nGNg+M/wHwAEAQH/bWuvTQAAAABJRU5ErkJggg==' };
let pageChange;
let captures = 0;
const counts = new Map();
class Locator {
  constructor(selector) { this._selector = selector; }
  async count() {
    const selector = this._selector;
    if (selector.includes('Missing') || selector.includes('WrongName')) return 0;
    if (selector.includes('Late')) {
      const attempts = (counts.get(selector) ?? 0) + 1;
      counts.set(selector, attempts);
      if (attempts < 3) return 0;
    }
    return selector.endsWith('nth=0') ? 1 : selector.includes('Ambiguous') ? 2 : 1;
  }
  async click() {
    if (this._selector.includes('Vanish')) throw new Error(`No element matches selector "${this._selector}" (waited 0 ms)`);
    return click(this._selector);
  }
  async fill(value) { selected.push(value); }
  async waitFor() { await Promise.resolve(); }
  locator(child) { return locator(this._selector + ' >> ' + child); }
  first() { return locator(this._selector + ' >> nth=0'); }
  async getAttribute() { return '/orders/' + created; }
}
function locator(selector) { return new Locator(selector); }
function click(target) {
  if (typeof target === 'string' && target.includes('Late') && (counts.get(target.replace(/ >> nth=0$/, '')) ?? 0) < 3) {
    throw new Error('Clicked before the target appeared');
  }
  selected.push(target);
  return true;
}
class Mouse {
  async click(x, y, options = {}) { return click({ x, y, ...options }); }
  async dblclick(x, y, options = {}) { return this.click(x, y, { ...options, clickCount: 2 }); }
  async move(x, y, options = {}) { selected.push(['move', x, y, options]); }
  async down() { selected.push('down'); }
  async up() { selected.push('up'); }
}
class Page {
  mouse = new Mouse();
  constructor() { this._tab = 100; }
  locator(selector) { return locator(selector); }
  async click(selector) { return this.locator(selector).first().click(); }
  getByRole(role, options = {}) { return locator(`internal:role=${role}[name=${JSON.stringify(options.name)}s]`); }
  getByTestId(id) { return locator(`internal:testid=[data-testid=${JSON.stringify(id)}s]`); }
  async evaluate(fn) {
    if (typeof fn !== 'function' || !String(fn).includes('document.readyState')) return created;
    const advanced = pageChange === 'navigate' && captures > 0;
    const loading = (pageChange === 'loading' && captures === 0) || pageChange === 'timeout';
    return vm.runInNewContext(`(${fn})()`, {
      location: { href: advanced ? 'https://example.com/next' : 'https://example.com/checkpoint' },
      performance: { timeOrigin: advanced ? 2 : 1 },
      document: { readyState: loading ? 'loading' : 'complete' },
    });
  }
  async goto(url) { selected.push(url); }
  async screenshot() { return captures++ && pageChange ? readyImage : image; }
}
const page = new Page();
const prototypes = [Page.prototype, Locator.prototype, Mouse.prototype].map(prototype => [prototype, Object.getOwnPropertyDescriptors(prototype)]);
function scriptTimeout(callback, ms, ...args) {
  if (process.env.TRACE_CLICK_PAUSES && ms === 2000) {
    return setTimeout(() => { selected.push('waited 2s'); callback(...args); }, 1);
  }
  return setTimeout(callback, ms, ...args);
}
for await (const line of createInterface({ input: process.stdin })) {
  const req = JSON.parse(line);
  if (!('id' in req)) continue;
  let result = {};
  if (req.method === 'initialize') result = { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } };
  if (req.method === 'tools/list') {
    const names = process.env.NO_EXECUTE ? ['tabs','snapshot','navigate'] : process.env.EXECUTE_ONLY ? ['tabs','execute'] : ['tabs','execute','snapshot','click','navigate','wait_for','fill','press','drag','hover','eval'];
    if (process.env.CHECKPOINT_SCREENSHOTS) names.push('screenshot');
    result = { tools: names.map(name => ({ name, inputSchema: { type: 'object' } })) };
  }
  if (req.method === 'tools/call') {
    const { name, arguments: args } = req.params;
    appendFileSync(process.env.BROWSE_CALLS, JSON.stringify({ name, args, receivedAt: performance.now() }) + '\n');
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
          async eval(input) { return input; },
          async click(input) { return click(input.selector ?? input); },
          async hover(input) { selected.push(input); return true; },
          async press(input) { selected.push(input.key); return true; },
          async drag(input) { selected.push(input.from, input.to); return true; },
          async navigate(input) { selected.push(input.tab); return input; },
          async tabs(input) { selected.push(input.tab); return input; },
          async wait_for() { return 'condition met'; },
        }, selected, created, ref() { throw new Error('stale ref executed'); }, setTimeout: scriptTimeout });
      } else if (args.error) throw new Error('returned Browse timeout');
      else if (name === 'navigate') value = { tab: args.tab ?? nextTab++, url: args.url };
      else if (name === 'eval') value = args;
      else {
        if (name === 'snapshot') {
          pageChange = process.env.CHECKPOINT_PAGE_CHANGE;
          captures = 0;
        }
        if (name === 'click') click(args.selector ?? args);
        value = { tab: args.tab, selected: args.selector, waited: name === 'wait_for' };
      }
      const attachment = value?.image ?? value;
      const images = attachment?.type === 'image' ? [attachment] : [];
      const body = JSON.stringify(value, (_key, item) => item === attachment && images.length ? { type: 'image' } : item) ?? 'undefined';
      const text = value?.checkpoint ? `tab: ${args.tab}\n\n${body}\n\nPage: fixture` : body;
      result = { content: [{ type: 'text', text }, ...images], isError: false };
    } catch (error) { result = { content: [{ type: 'text', text: error.message }], isError: true }; }
    finally {
      if (name === 'execute') {
        for (const [prototype, descriptors] of prototypes) Object.defineProperties(prototype, descriptors);
      }
    }
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }) + '\n');
}
