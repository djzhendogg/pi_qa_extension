import { setTimeout as delay } from 'node:timers/promises';
import type { BrowseTransport } from './browse-transport.ts';
import type { BrowseResult, Tab } from './qa-trajectory.ts';

type FallbackReason = 'navigation' | 'stability_timeout' | 'inspection_unavailable';
export type FrameSelection = { frame: 'stable' } | { frame: 'initial'; fallback_reason: FallbackReason };

// Inspect on both sides of the capture so a navigation during it cannot qualify
// the resulting image as a stable frame of the checkpoint document.
function sampleScript(initial: boolean, expected?: string): string {
  return `
    const inspect = async () => {
      try {
        return await page.evaluate(() => ({
          key: JSON.stringify([location.href, performance.timeOrigin]),
          ready: document.readyState === 'complete' && document.fonts?.status !== 'loading',
        }));
      } catch {
        return null;
      }
    };
    const before = await inspect();
    if (!${initial}) {
      if (!before) return { checkpoint: 'inspection_unavailable' };
      if (before.key !== ${JSON.stringify(expected)}) return { checkpoint: 'navigation' };
      if (!before.ready) return { checkpoint: 'loading' };
    }
    const image = await page.screenshot({ type: 'png' });
    const after = await inspect();
    if (!before || !after) return { checkpoint: 'inspection_unavailable', image };
    if (before.key !== after.key) return { checkpoint: 'navigation', image };
    return { checkpoint: 'sample', key: before.key, ready: before.ready && after.ready, image };
  `;
}

function sampleMetadata(result: BrowseResult): { checkpoint?: string; key?: string; ready?: boolean } {
  // Browse execute includes the tab header and may append warnings and page details.
  const json = result.content.find(block => block.type === 'text')?.text
    ?.split('\n').find(line => line.startsWith('{"checkpoint":'));
  try { return json ? JSON.parse(json) : {}; }
  catch { return {}; }
}

function pngBytes(result: BrowseResult): Buffer {
  if (result.isError) throw new Error('Browse returned a screenshot error');
  const data = result.content.find(block => block.type === 'image' && block.mimeType === 'image/png')?.data;
  if (typeof data !== 'string' || data.length > 45_000_000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
    throw new Error('Browse did not return a usable PNG image');
  }
  const bytes = Buffer.from(data, 'base64');
  if (bytes.length > 32 * 1024 * 1024 || bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') {
    throw new Error('Browse did not return a usable PNG image');
  }
  return bytes;
}

export async function captureReplayScreenshot(transport: BrowseTransport, tab: Tab, canInspect: boolean):
  Promise<{ bytes: Buffer; selection: FrameSelection } | { reason: string }> {
  const first = canInspect
    ? await transport.call('execute', { tab, code: sampleScript(true) })
    : await transport.call('screenshot', { tab, format: 'png' });
  let initial: Buffer;
  try { initial = pngBytes(first); }
  catch (error) { return { reason: error instanceof Error ? error.message : String(error) }; }

  const fallback = (reason: FallbackReason) => ({
    bytes: initial, selection: { frame: 'initial', fallback_reason: reason } as const,
  });
  const firstMeta = sampleMetadata(first);
  if (firstMeta.checkpoint === 'navigation') return fallback('navigation');
  if (firstMeta.checkpoint !== 'sample' || !firstMeta.key) return fallback('inspection_unavailable');

  const started = performance.now();
  const deadline = started + 1_500;
  let previous = firstMeta.ready ? initial : undefined;
  let stableSince = started;
  while (performance.now() < deadline) {
    await delay(Math.min(100, Math.max(0, deadline - performance.now())));
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) break;
    const result = await transport.call('execute', { tab, code: sampleScript(false, firstMeta.key), timeoutMs: remaining });
    const observed = performance.now();
    if (observed >= deadline) break;
    if (result.isError) return fallback('inspection_unavailable');
    const meta = sampleMetadata(result);
    if (meta.checkpoint === 'navigation') return fallback('navigation');
    if (meta.checkpoint === 'loading' || (meta.checkpoint === 'sample' && !meta.ready)) {
      previous = undefined;
      continue;
    }
    if (meta.checkpoint !== 'sample') return fallback('inspection_unavailable');
    let bytes: Buffer;
    try { bytes = pngBytes(result); }
    catch { return fallback('inspection_unavailable'); }
    if (!previous?.equals(bytes)) stableSince = observed;
    else if (observed - stableSince >= 250) return { bytes, selection: { frame: 'stable' } };
    previous = bytes;
  }
  return fallback('stability_timeout');
}
