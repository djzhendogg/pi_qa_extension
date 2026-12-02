import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { BrowseResult } from './qa-trajectory.ts';

/** A transport failure is never a returned Browse error and is never retried. */
export class BrowseTransport {
  private child: ChildProcessWithoutNullStreams;
  private serial = 0;
  private pending = new Map<number, { resolve(value: any): void; reject(error: Error): void; timer: NodeJS.Timeout }>();
  private failure: Error | undefined;
  private stderr = '';
  constructor(command = 'browse', args = ['mcp'], private timeout = 120_000) {
    this.child = spawn(command, args, { stdio: 'pipe', windowsHide: true, shell: false });
    this.child.stderr.on('data', chunk => { this.stderr = (this.stderr + chunk).slice(-4000); });
    this.child.on('error', error => this.fail(error));
    this.child.on('exit', (code, signal) => this.fail(new Error(`Browse exited (${code ?? signal}): ${this.stderr}`)));
    this.child.stdin.on('error', error => this.fail(error));
    createInterface({ input: this.child.stdout }).on('line', line => {
      try {
        const reply = JSON.parse(line);
        if (typeof reply.id !== 'number') return;
        const entry = this.pending.get(reply.id);
        if (!entry) return;
        clearTimeout(entry.timer);
        this.pending.delete(reply.id);
        if (reply.error) entry.reject(new Error(`Browse protocol error: ${JSON.stringify(reply.error)}`));
        else if (!('result' in reply)) entry.reject(new Error('Browse response has no result'));
        else entry.resolve(reply.result);
      } catch { this.fail(new Error('Invalid Browse JSON-RPC response')); }
    });
  }
  private fail(error: Error): void {
    this.failure ??= error;
    for (const entry of this.pending.values()) { clearTimeout(entry.timer); entry.reject(this.failure); }
    this.pending.clear();
  }
  private send(value: unknown): void { this.child.stdin.write(JSON.stringify(value) + '\n'); }
  private request(method: string, params: unknown, onSubmitted?: () => void): Promise<any> {
    if (this.failure) return Promise.reject(this.failure);
    const id = ++this.serial;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.fail(new Error(`Browse response not received within ${this.timeout}ms`)), this.timeout);
      this.pending.set(id, { resolve, reject, timer });
      this.send({ jsonrpc: '2.0', id, method, params });
      onSubmitted?.();
    });
  }
  async initialize(): Promise<Set<string>> {
    await this.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'qa-replay', version: '1' } });
    this.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    const names = new Set<string>();
    let cursor: string | undefined;
    do {
      const result = await this.request('tools/list', cursor ? { cursor } : {});
      if (!Array.isArray(result.tools)) throw new Error('Invalid Browse tool catalog');
      for (const tool of result.tools) names.add(tool.name);
      cursor = result.nextCursor;
    } while (cursor);
    return names;
  }
  async call(name: string, input: Record<string, unknown>, onSubmitted?: () => void): Promise<BrowseResult> {
    const result = await this.request('tools/call', { name, arguments: input }, onSubmitted);
    if (!result || !Array.isArray(result.content) || (result.isError !== undefined && typeof result.isError !== 'boolean')) {
      throw new Error('Invalid Browse tool response');
    }
    return { ...result, isError: result.isError ?? false };
  }
  close(): void { this.child.stdin.end(); this.child.kill(); }
}
