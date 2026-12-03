import ts from 'typescript';

/** Selectors identify the target or a positioned container with a typed descendant. */
export function identifiableSelector(selector: string): boolean {
  // Split selector chains outside quoted values.
  const chain: string[] = [];
  let start = 0, quote = '', brackets = 0;
  for (let i = 0; i < selector.length; i++) {
    const c = selector[i];
    if (quote) { if (c === '\\') i++; else if (c === quote) quote = ''; continue; }
    if (c === '"' || c === "'") quote = c;
    else if (c === '[') brackets++;
    else if (c === ']') brackets--;
    else if (!brackets && selector.slice(i, i + 2) === '>>') { chain.push(selector.slice(start, i).trim()); start = i + 2; i++; }
  }
  chain.push(selector.slice(start).trim());
  while (chain.length > 1 && /^visible=(?:true|false)$/.test(chain.at(-1)!)) chain.pop();
  if (chain.length >= 3 && /^(?:css=)?[a-z][a-z0-9-]*$/i.test(chain.at(-1)!)
    && /^nth=-?\d+$/.test(chain.at(-2)!) && identifiableSelector(chain.at(-3)!)) return true;
  while (chain.length > 1 && /^(?:nth=-?\d+|visible=(?:true|false))$/.test(chain.at(-1)!)) chain.pop();
  const target = chain.at(-1) ?? '';
  if (/^(?:internal:)?role=/.test(target)) return /\[name=(?:"(?:\\.|[^"\\])+"|'(?:\\.|[^'\\])+')s?\]/.test(target);
  if (/^internal:(?:text|label)=/.test(target)) return /^internal:(?:text|label)=(?:"(?:\\.|[^"\\])+"|'(?:\\.|[^'\\])+')s$/.test(target);
  if (/^(?:text|label|testid)=\S/.test(target)) return true;
  if (/^internal:testid=/.test(target)) return /\[data-testid=(?:"(?:\\.|[^"\\])+"|'(?:\\.|[^'\\])+')s\]/.test(target);
  if (/^internal:attr=/.test(target)) return /^internal:attr=\[(?:title|placeholder|alt)=(?:"(?:\\.|[^"\\])+"|'(?:\\.|[^'\\])+')s\]$/.test(target);

  // Only positive identity on the final CSS compound counts. Attribute values
  // and pseudo-class arguments can themselves contain selector-like text.
  const css = target.replace(/^css=/, '');
  if (/^[\w:-]+=/.test(css)) return false;
  const tokens = /\\.|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\[(?:\\.|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\]"'\\])*\]|\/\*[\s\S]*?\*\/|\|\||[.#][\w-]+|[\s\S]/g;
  const exactAttribute = /^\[\s*(?:id|data-[\w-]+|href|aria-label|aria-labelledby|name|title|placeholder|alt|for)\s*=\s*(?:"(?:\\.|[^"\\])+"|'(?:\\.|[^'\\])+'|-?[_a-zA-Z][\w-]*)\s*\]$/;
  let depth = 0;
  let identity = false;
  for (const [token] of css.matchAll(tokens)) {
    if (token === '(') depth++;
    else if (token === ')') depth--;
    else if (depth === 0) {
      if (token === ',' || token === '[' || token === ']') return false;
      if (token === '||' || /^[\s>+~]$/.test(token)) identity = false;
      else if (/^[.#][\w-]+$/.test(token) || exactAttribute.test(token)) identity = true;
    }
  }
  return depth === 0 && identity;
}
export const targetFailure = 'QA_REPLAY_UNCONFIRMED_TARGET:';

// Shared by top-level preflights and the in-script guard. This only retries reads.
async function targetCountCheck(locator: { count(): Promise<number> }, timeout: unknown): Promise<1 | string> {
  const limit = typeof timeout === 'number' && timeout >= 0 ? Math.min(timeout, 5000) : 5000;
  const deadline = Date.now() + limit;
  for (;;) {
    const count = await locator.count();
    if (count === 1) return 1;
    const remaining = deadline - Date.now();
    if (count !== 0 || remaining <= 0) {
      const waited = count === 0 ? ' after waiting up to ' + limit + ' ms' : '';
      return 'selector matched ' + count + waited + ', expected exactly one';
    }
    await new Promise(resolve => setTimeout(resolve, Math.min(100, remaining)));
  }
}

export function targetCheckScript(selector: string, timeout: unknown): string {
  return 'return await (' + targetCountCheck.toString() + ')(page.locator(' + JSON.stringify(selector)
    + '), ' + (JSON.stringify(timeout) ?? 'undefined') + ');';
}

// Also embedded in Browse execute, where only standard JavaScript timers are available.
export async function withCoordinateClickPauses<T>(click: () => Promise<T>): Promise<T> {
  const pauseMs = 2_000;
  await new Promise(resolve => setTimeout(resolve, pauseMs));
  try {
    return await click();
  } finally {
    await new Promise(resolve => setTimeout(resolve, pauseMs));
  }
}

export function actionSelectors(operation: string, input: Record<string, unknown>): unknown[] {
  if (operation === 'click' && Number.isFinite(input.x) && Number.isFinite(input.y)
    && input.selector === undefined && input.ref === undefined) return [];
  if (operation === 'drag') return [input.from, input.to].map(value =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? 'ref' in value || 'x' in value || 'y' in value ? undefined : (value as Record<string, unknown>).selector
      : value);
  if (['click','fill','type','select','hover','upload'].includes(operation)) return [input.selector];
  if (['press','scroll'].includes(operation) && input.selector !== undefined) return [input.selector];
  return [];
}

/** Guard the native Locator implementation; calculations remain in the original block. */
export function guardedExecute(code: string): string {
  const tree = ts.createSourceFile('execute.js', code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const only = tree.statements.length === 1 ? tree.statements[0] : undefined;
  const body = only && ts.isExpressionStatement(only) ? `return (${only.expression.getText(tree)});` : code;
  return `const __qaReplayGuard = (() => {
    const identifiable = ${identifiableSelector.toString()};
    const selectors = ${actionSelectors.toString()};
    const check = ${targetCountCheck.toString()};
    const withCoordinateClickPauses = ${withCoordinateClickPauses.toString()};
    let failure = '';
    const stop = reason => { failure = ${JSON.stringify(targetFailure)} + reason; throw new Error(failure); };
    const confirm = async (locator, timeout) => {
      if (locator._ref || typeof locator._selector !== 'string' || !identifiable(locator._selector)) {
        stop('locator has no verifiable identity');
      }
      let result;
      try { result = await check(locator, timeout); }
      catch (error) { stop('could not check locator ' + locator._selector + ': ' + String(error)); }
      if (result !== 1) stop(result + ': ' + locator._selector);
    };
    const prototype = Object.getPrototypeOf(page.locator(':root'));
    const methods = ['click','dblclick','fill','clear','type','pressSequentially','press','selectOption','check','uncheck','setChecked','hover','dragTo','setInputFiles','tap','focus','blur','dispatchEvent','scrollIntoViewIfNeeded'];
    for (const name of methods) {
      const original = prototype[name];
      if (typeof original !== 'function') continue;
      prototype[name] = async function (...args) {
        const timeout = args.at(-1)?.timeout;
        await confirm(this, timeout);
        if (name === 'dragTo' && args[0]) await confirm(args[0], timeout);
        return original.apply(this, args);
      };
    }
    const pagePrototype = Object.getPrototypeOf(page);
    const pageMethods = pagePrototype === Object.prototype ? page : pagePrototype;
    for (const name of ['click','dblclick','fill','type','press','selectOption','check','uncheck','setChecked','hover','tap','focus','setInputFiles']) {
      const original = pageMethods[name];
      if (typeof original !== 'function') continue;
      pageMethods[name] = async function (selector, ...args) {
        if (typeof selector !== 'string') stop('page action has no verifiable locator');
        await confirm(this.locator(selector), args.at(-1)?.timeout);
        return original.call(this, selector, ...args);
      };
    }
    // Browse's Mouse.dblclick delegates to Mouse.click, so both share one pair of pauses.
    const mousePrototype = page.mouse && Object.getPrototypeOf(page.mouse);
    const mouse = mousePrototype?.click ? mousePrototype : page.mouse;
    if (typeof mouse?.click === 'function') {
      const click = mouse.click;
      mouse.click = function (...args) {
        return withCoordinateClickPauses(() => click.apply(this, args));
      };
    }
    const allowedTabs = new Set(page._tab === undefined ? [] : [String(page._tab)]);
    for (const name of Object.keys(browse)) {
      const original = browse[name];
      if (typeof original !== 'function') continue;
      browse[name] = async function (args = {}) {
        if (args.tab !== undefined && !allowedTabs.has(String(args.tab))) stop('browse operation targets an unmapped physical tab');
        if (args.windowOf !== undefined && !allowedTabs.has(String(args.windowOf))) stop('browse operation has an unmapped window reference');
        if (args.id !== undefined || args.group !== undefined || args.tabs !== undefined) stop('browse operation has unsupported tab addressing');
        if (args.ref) stop('browse operation uses an unresolved snapshot ref');
        const targets = selectors(name, args);
        if (name === 'click' && targets.length === 0) {
          return withCoordinateClickPauses(() => original.call(this, args));
        }
        for (const selector of targets) {
          if (typeof selector !== 'string') stop('browse action has no verifiable locator');
          await confirm(page.locator(selector), args.timeout);
        }
        const result = await original.call(this, args);
        if ((name === 'tabs' && args.action === 'new' || name === 'navigate') && result && result.tab !== undefined) allowedTabs.add(String(result.tab));
        return result;
      };
    }
    return () => { if (failure) throw new Error(failure); };
  })();
  try { return await (async () => {\n${body}\n})(); } finally { __qaReplayGuard(); }`;
}

export function unsupportedScript(code: string): string | undefined {
  // Parse rather than inspecting strings/comments: business text may contain "ref".
  const tree = ts.createSourceFile('execute.js', code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  let reason: string | undefined;
  function visit(node: ts.Node): void {
    if (ts.isIdentifier(node) && ['ref', '_ref'].includes(node.text)
      || ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression) && ['ref', '_ref'].includes(node.argumentExpression.text)) {
      reason = 'execute uses a snapshot ref without an executable verified locator';
    }
    if (ts.isIdentifier(node) && ['pageFor', 'getPage'].includes(node.text)
      || ts.isPropertyAssignment(node) && node.name.getText(tree).replace(/["']/g, '') === 'tab'
        && (ts.isNumericLiteral(node.initializer) || ts.isStringLiteral(node.initializer))) {
      reason = 'execute contains explicit physical tab addressing; use the supplied page';
    }
    if (ts.isPropertyAccessExpression(node) && ['mouse', 'keyboard', 'touchscreen'].includes(node.name.text)) {
      const method = node.parent;
      const mouseClick = node.name.text === 'mouse' && ts.isPropertyAccessExpression(method)
        && ['click', 'dblclick'].includes(method.name.text)
        && ts.isCallExpression(method.parent) && method.parent.expression === method;
      if (!mouseClick) reason = 'execute uses unverified coordinate or keyboard addressing';
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return reason;
}
