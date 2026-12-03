import { writeFileSync, existsSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { BrowseTransport } from './browse-transport.ts';
import { emptyReplayReport, readTrajectory, replay } from './qa-replay.ts';
import type { Tab } from './qa-trajectory.ts';

const usage = 'Usage: qa-replay <trajectory.jsonl> [--tab ID] [--report replay.json] [--browse-command browse] [--browse-arg ARG ...] [--transport-timeout-ms 120000]';

export async function main(argv = process.argv.slice(2)): Promise<number> {
  if (argv.includes('--help')) {
    process.stdout.write(usage + '\n');
    return 0;
  }
  const report = emptyReplayReport();
  let destination = resolve('qa-replay-report.json');
  let transport: BrowseTransport | undefined;
  let mayWriteReport = true;
  try {
    const path = argv[0];
    if (!path || path.startsWith('--')) throw new Error(usage);
    let command = 'browse';
    const args: string[] = [];
    let timeout = 120_000;
    let tab: Tab | undefined;
    for (let i = 1; i < argv.length; i += 2) {
      const key = argv[i], value = argv[i + 1];
      if (value === undefined) throw new Error(`Missing value for ${key}`);
      if (key === '--report') destination = resolve(value);
      else if (key === '--tab') {
        if (!value.trim() || value.startsWith('--')) throw new Error('Missing value for --tab');
        tab = /^(0|[1-9]\d*)$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : value;
      }
      else if (key === '--browse-command') command = value;
      else if (key === '--browse-arg') args.push(value);
      else if (key === '--transport-timeout-ms' && /^\d+$/.test(value) && Number(value) > 0) timeout = Number(value);
      else throw new Error(`Unknown or invalid option ${key}`);
    }
    const source = resolve(path);
    const sameFile = existsSync(destination) && existsSync(source)
      && statSync(destination).dev === statSync(source).dev && statSync(destination).ino === statSync(source).ino;
    if (destination === source || sameFile) {
      mayWriteReport = false;
      throw new Error('Report path must differ from trajectory path');
    }
    const trajectory = readTrajectory(source); // Validate completely before opening Browse.
    transport = new BrowseTransport(command, args.length ? args : ['mcp'], timeout);
    await replay(trajectory, transport, report, dirname(destination), tab);
  } catch (error) {
    report.exit_code = 2;
    report.stop_reason = error instanceof Error ? error.message : String(error);
  } finally { transport?.close(); }
  if (!mayWriteReport) { process.stderr.write(report.stop_reason + '\n'); return 2; }
  try { writeFileSync(destination, JSON.stringify(report, null, 2) + '\n'); }
  catch (error) { process.stderr.write(`Could not write replay report: ${String(error)}\n`); return 2; }
  process.stdout.write(`Replay exit ${report.exit_code}; report: ${destination}\n`);
  if (report.stop_reason) process.stderr.write(report.stop_reason + '\n');
  return report.exit_code;
}
