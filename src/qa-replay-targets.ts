import ts from 'typescript';

/** Selectors themselves carry the target's checkable identity. Broad CSS is insufficient. */
export function identifiableSelector(selector: string): boolean {
  // Split selector chains outside quoted values; identity must describe the target,
  // not merely some ancestor. Keep an explicit positional suffix after identity.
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
  while (chain.length > 1 && /^(?:nth=-?\d+|visible=(?:true|false))$/.test(chain.at(-1)!)) chain.pop();
  let target = chain.at(-1) ?? '';
  if (/^(?:internal:)?role=/.test(target)) return /\[name=(?:"(?:\\.|[^"\\])+"|'(?:\\.|[^'\\])+')s?\]/.test(target);
  if (/^internal:(?:text|label)=/.test(target)) return /^internal:(?:text|label)=(?:"(?:\\.|[^"\\])+"|'(?:\\.|[^'\\])+')s$/.test(target);
  if (/^(?:text|label|testid)=\S/.test(target)) return true;
  if (/^internal:testid=/.test(target)) return /\[data-testid=(?:"(?:\\.|[^"\\])+"|'(?:\\.|[^'\\])+')s\]/.test(target);
  // CSS descendant/combinator selectors also need identity on the leaf compound.
  start = 0; quote = ''; brackets = 0;
  for (let i = 0; i < target.length; i++) {
    const c = target[i];
    if (quote) { if (c === '\\') i++; else if (c === quote) quote = ''; continue; }
    if (c === '"' || c === "'") quote = c;
    else if (c === '[' || c === '(') brackets++;
    else if (c === ']' || c === ')') brackets--;
    else if (!brackets && /[\s>+~]/.test(c)) start = i + 1;
  }
  target = target.slice(start);
  return /^(?:[\w*-]+)?#[\w-]+/.test(target)
    || /\[(?:id|data-[\w-]+|href|aria-label|name)\s*=\s*(?:"(?:\\.|[^"\\])+"|'(?:\\.|[^'\\])+')\]/.test(target);
}
export const targetFailure = 'QA_REPLAY_UNCONFIRMED_TARGET:';

export function actionSelectors(operation: string, input: Record<string, unknown>): unknown[] {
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
    let failure = '';
    const stop = reason => { failure = ${JSON.stringify(targetFailure)} + reason; throw new Error(failure); };
    const prototype = Object.getPrototypeOf(page.locator(':root'));
    const methods = ['click','dblclick','fill','clear','type','pressSequentially','press','selectOption','check','uncheck','setChecked','hover','dragTo','setInputFiles','tap','focus','blur','dispatchEvent','scrollIntoViewIfNeeded'];
    for (const name of methods) {
      const original = prototype[name];
      if (typeof original !== 'function') continue;
      prototype[name] = async function (...args) {
        if (this._ref || !identifiable(this._selector || '')) stop('locator has no verifiable identity');
        if (await this.count() !== 1) stop('locator must match exactly one target: ' + this._selector);
        if (name === 'dragTo' && args[0]) {
          if (args[0]._ref || !identifiable(args[0]._selector || '') || await args[0].count() !== 1) stop('drag destination is unconfirmed');
        }
        return original.apply(this, args);
      };
    }
    const pagePrototype = Object.getPrototypeOf(page);
    const pageMethods = pagePrototype === Object.prototype ? page : pagePrototype;
    for (const name of ['click','dblclick','fill','type','press','selectOption','check','uncheck','setChecked','hover','tap','focus','setInputFiles']) {
      const original = pageMethods[name];
      if (typeof original !== 'function') continue;
      pageMethods[name] = async function (selector, ...args) {
        if (!identifiable(selector || '')) stop('page action has no verifiable locator');
        if (await this.locator(selector).count() !== 1) stop('page locator must match exactly one target');
        return original.call(this, selector, ...args);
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
        for (const selector of selectors(name, args)) {
          if (typeof selector !== 'string' || !identifiable(selector)) stop('browse action has no verifiable locator');
          if (await page.locator(selector).count() !== 1) stop('browse locator must match exactly one target');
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
      reason = 'execute uses unverified coordinate or keyboard addressing';
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return reason;
}
