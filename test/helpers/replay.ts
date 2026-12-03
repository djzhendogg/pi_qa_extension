import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

export function invokeReplay(path: string, dir: string, extraEnv: Record<string, string> = {}, extraArgs: string[] = []) {
  const output = join(dir, 'replay.json');
  const calls = join(dir, 'calls.jsonl');
  const child = spawnSync(process.execPath, [resolve('bin/qa-replay.mjs'), path, '--report', output,
    '--browse-command', process.execPath, '--browse-arg', resolve('test/fixtures/browse-mcp.mjs'), ...extraArgs], {
    encoding: 'utf8', env: { ...process.env, BROWSE_CALLS: calls, ...extraEnv }, timeout: 15000,
  });
  assert.equal(child.error, undefined);
  assert.ok(existsSync(output), child.stderr);
  return { status: child.status, report: JSON.parse(readFileSync(output, 'utf8')),
    calls: existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [] };
}
