import ts from 'typescript';
import { missingTargetFromCheck, parseMissingTargetText, sameTargetError, type TargetError } from './qa-target-error.ts';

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
  if (['click','hover'].includes(operation) && Number.isFinite(input.x) && Number.isFinite(input.y)
    && input.selector === undefined && input.ref === undefined) return [];
  if (operation === 'drag') return [input.from, input.to].flatMap(value => {
    if (typeof value === 'string') return [/^@?(?:f\d+)?[ea]\d+$/.test(value) ? undefined : value];
    if (!value || typeof value !== 'object' || Array.isArray(value) || 'ref' in value) return [undefined];
    const { selector, x, y } = value as Record<string, unknown>;
    if (selector === undefined && Number.isFinite(x) && Number.isFinite(y)) return [];
    return [selector];
  });
  if (operation === 'fill' && Array.isArray(input.fields)) return input.fields.map(field =>
    field && typeof field === 'object' && !Array.isArray(field) && !('ref' in field) ? field.selector : undefined);
  if (['click','fill','type','select','hover','upload'].includes(operation)) return [input.selector];
  if (['press','scroll','eval'].includes(operation) && input.selector !== undefined) return [input.selector];
  return [];
}

/** Guard the native Locator implementation; calculations remain in the original block. */
export function guardedExecute(code: string, expectedError?: TargetError): string {
  const tree = ts.createSourceFile('execute.js', code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const only = tree.statements.length === 1 ? tree.statements[0] : undefined;
  const body = only && ts.isExpressionStatement(only) ? `return (${only.expression.getText(tree)});` : code;
  return `const __qaReplayGuard = (() => {
    const selectors = ${actionSelectors.toString()};
    const check = ${targetCountCheck.toString()};
    const missingTarget = ${missingTargetFromCheck.toString()};
    const parseMissingTarget = ${parseMissingTargetText.toString()};
    const sameTarget = ${sameTargetError.toString()};
    const expectedError = ${JSON.stringify(expectedError) ?? 'undefined'};
    const withCoordinateClickPauses = ${withCoordinateClickPauses.toString()};
    let failure = '';
    const stop = reason => { failure = ${JSON.stringify(targetFailure)} + reason; throw new Error(failure); };
    const invokeAction = async action => {
      if (failure) throw new Error(failure);
      try { return await action(); }
      catch (error) {
        const missing = parseMissingTarget(String(error?.message ?? error));
        if (missing && !sameTarget(expectedError, missing)) stop('unexpected native target error: ' + JSON.stringify(missing));
        throw error;
      }
    };
    const confirm = async (locator, timeout, allowExpected = true) => {
      if (failure) throw new Error(failure);
      if (locator._ref || typeof locator._selector !== 'string' || !locator._selector.trim()) {
        stop('locator has no valid selector');
      }
      let result;
      try { result = await check(locator, timeout); }
      catch (error) { stop('could not check locator ' + locator._selector + ': ' + String(error)); }
      if (result !== 1) {
        const missing = missingTarget(result, locator._selector);
        if (allowExpected && missing && sameTarget(expectedError, missing)) {
          // A matching native failure is catchable. Unexpected guard failures remain sticky.
          throw new Error(missing.kind === 'not_found'
            ? 'No element matches selector "' + locator._selector + '"'
            : 'selector ' + JSON.stringify(locator._selector) + ' matches ' + missing.count + ' elements; it must match one.');
        }
        stop(result + ': ' + locator._selector);
      }
    };
    const prototype = Object.getPrototypeOf(page.locator(':root'));
    const methods = ['click','dblclick','fill','clear','type','pressSequentially','press','selectOption','check','uncheck','setChecked','hover','dragTo','setInputFiles','tap','focus','blur','dispatchEvent','scrollIntoViewIfNeeded'];
    for (const name of methods) {
      const original = prototype[name];
      if (typeof original !== 'function') continue;
      prototype[name] = async function (...args) {
        const timeout = args.at(-1)?.timeout;
        await confirm(this, timeout, name !== 'dragTo');
        if (name === 'dragTo' && args[0]) await confirm(args[0], timeout, false);
        return invokeAction(() => original.apply(this, args));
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
        return invokeAction(() => original.call(this, selector, ...args));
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
          if (typeof selector !== 'string' || !selector.trim()) stop('browse action has no valid selector');
          const allowExpected = targets.length === 1 && name !== 'drag'
            && !(name === 'fill' && Array.isArray(args.fields));
          await confirm(page.locator(selector), args.timeout, allowExpected);
        }
        const result = await invokeAction(() => original.call(this, args));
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
      const mouseAction = node.name.text === 'mouse' && ts.isPropertyAccessExpression(method)
        && ['click', 'dblclick', 'move', 'down', 'up'].includes(method.name.text)
        && ts.isCallExpression(method.parent) && method.parent.expression === method;
      if (!mouseAction) reason = 'execute uses unverified coordinate or keyboard addressing';
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return reason;
}
