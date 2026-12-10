// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import type { CDPSession, Page } from '@playwright/test';

import { isPublicImageUrl } from './live-rendering.ts';
import {
  installReplayImageProbe,
  readCompositorPixel,
  readReplayImageProbe,
  replayWatchId,
  stopReplayImageProbe,
} from './replay-image-page.ts';
import type { ReplayImageDraw, ReplayImageSnapshot } from './replay-image-page.ts';

type Scope = { frame: string; loader: string };
type ReplayImageOwner = Scope & { document: number; watch: string };
type ImageRequest = Scope & {
  id: string;
  started: number;
  offset: number;
  initial: string;
  final: string;
  hops: { from: string; to: string; status: number; extra: boolean }[];
  statuses: number[];
  response?: { mime: string; status: number; extra: boolean };
  cache?: 'browser' | 'disk' | 'prefetch';
  serviceWorker?: boolean;
  ended?: number;
  invalid?: boolean;
};

const MAX_REQUESTS = 512;
const MAX_REDIRECTS = 4;
const MAX_BODY_BYTES = 2_097_152;
const CLOCK_TOLERANCE_MS = 5;
const MAX_COMPOSITOR_ATTEMPTS = 6;
const CANVAS = '#yt-live-chat-overlay canvas';
const sha = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');

function joinsDraw(a: ReplayImageDraw, b: ReplayImageDraw): boolean {
  return (
    a.image.id === b.image.id &&
    a.image.generation === b.image.generation &&
    a.canvasId === b.canvasId &&
    a.videoId === b.videoId &&
    a.epoch === b.epoch &&
    a.watch === b.watch &&
    a.lineage === b.lineage &&
    a.derivedId === b.derivedId &&
    a.backing.x === b.backing.x &&
    a.backing.y === b.backing.y &&
    a.viewport.x === b.viewport.x &&
    a.viewport.y === b.viewport.y &&
    a.rgba.every((channel, index) => channel === b.rgba[index])
  );
}

export function matchReplayImageRequest(
  snapshot: ReplayImageSnapshot,
  owner: ReplayImageOwner | null,
  requests: readonly ImageRequest[],
  networkOverflow: number
) {
  if (!owner || snapshot.watch !== owner.watch || snapshot.document !== owner.document)
    return { reason: 'public-image-watch-scope-unverified' };
  if (snapshot.overflow || networkOverflow) return { reason: 'public-image-capture-overflow' };
  if (snapshot.dropped) return { reason: 'public-image-evidence-dropped' };
  const draw = snapshot.draw;
  if (!draw) return { reason: 'public-image-no-surviving-draw' };
  const image = draw.image;
  const { loaded, final } = image;
  if (
    draw.watch !== snapshot.watch ||
    draw.epoch !== snapshot.epoch ||
    image.watch !== draw.watch ||
    image.epoch !== draw.epoch ||
    draw.canvasId !== snapshot.canvasId ||
    draw.videoId !== snapshot.videoId ||
    !draw.watch ||
    loaded === undefined ||
    !final ||
    loaded < image.start
  )
    return { reason: 'public-image-stale-owner' };

  const generations = snapshot.generations.filter(
    (other) =>
      other.epoch === image.epoch &&
      other.watch === image.watch &&
      other.requested === image.requested &&
      other.start <= loaded + CLOCK_TOLERANCE_MS &&
      (other.loaded ?? Infinity) >= image.start - CLOCK_TOLERANCE_MS
  );
  if (
    generations.length !== 1 ||
    !generations.some(
      (generation) => generation.id === image.id && generation.generation === image.generation
    )
  )
    return { reason: 'public-image-ambiguous-generation' };

  // Even an incomplete/failed peer within this interval makes the association ambiguous.
  const matches = requests.filter(
    (request) =>
      request.frame === owner.frame &&
      request.loader === owner.loader &&
      request.initial === image.requested &&
      request.started <= snapshot.document + loaded + CLOCK_TOLERANCE_MS &&
      (request.ended ?? Infinity) >= snapshot.document + image.start - CLOCK_TOLERANCE_MS
  );
  const request = matches.length === 1 ? matches[0] : undefined;
  if (!request) return { reason: 'public-image-missing-or-ambiguous-request' };

  const { response, ended } = request;
  if (
    request.invalid ||
    request.started < snapshot.document + image.start - CLOCK_TOLERANCE_MS ||
    request.serviceWorker ||
    !response ||
    !/^image\//u.test(response.mime) ||
    ended === undefined ||
    ended < request.started ||
    ended > snapshot.document + loaded + CLOCK_TOLERANCE_MS ||
    !isPublicImageUrl(request.final) ||
    (final !== request.initial && final !== request.final)
  )
    return { reason: 'public-image-response-provenance-unverified' };

  let url = request.initial;
  let extra = 0;
  for (const hop of request.hops) {
    if (
      hop.from !== url ||
      hop.status < 300 ||
      hop.status >= 400 ||
      (hop.extra && request.statuses[extra++] !== hop.status)
    )
      return { reason: 'public-image-redirect-provenance-unverified' };
    url = hop.to;
  }
  if (url !== request.final || request.statuses.length !== extra + Number(response.extra))
    return { reason: 'public-image-response-metadata-incomplete' };
  const status = response.extra ? request.statuses[extra] : response.status;
  if (
    status === undefined ||
    response.status < 200 ||
    response.status >= 300 ||
    (status !== 304 && status !== response.status)
  )
    return { reason: 'public-image-response-status-unverified' };
  return { draw, request, status };
}

/** Compare actual A/B/A compositor pixels against a source-over draw. */
export function matchReplayCompositor(
  canvas: number[],
  visible: number[],
  omitted: number[],
  restored: number[]
) {
  const alpha = (canvas[3] ?? 0) / 255;
  const expected = omitted
    .slice(0, 3)
    .map((channel, i) => Math.round(alpha * (canvas[i] ?? 0) + (1 - alpha) * channel));
  const agrees = (pixel: number[]) =>
    pixel[3] === 255 &&
    expected.length === 3 &&
    expected.every((channel, i) => Math.abs((pixel[i] ?? Infinity) - channel) <= 2);
  return {
    matches: omitted[3] === 255 && agrees(visible) && agrees(restored) && !agrees(omitted),
    expected,
  };
}

export class ReplayImageObserver {
  private readonly requests = new Map<string, ImageRequest>();
  private networkOverflow = 0;
  private scope: Scope | null = null;
  private owner: ReplayImageOwner | null = null;
  private expired = false;
  private client: CDPSession | null = null;
  private initScript: string | null = null;
  private readonly page: Page;
  private readonly expectedWatch: string | null;

  constructor(page: Page, watchUrl: string) {
    this.page = page;
    this.expectedWatch = replayWatchId(watchUrl);
  }

  async installBeforeNavigation(): Promise<void> {
    const watch = this.expectedWatch;
    if (!watch) return;
    try {
      this.client = await this.page.context().newCDPSession(this.page);
      const client = this.client;
      client.on('Page.frameNavigated', ({ frame }) => {
        if (frame.parentId !== undefined || this.expired) return;
        const committedWatch = replayWatchId(frame.url);
        if (this.scope) {
          if (
            committedWatch !== watch ||
            frame.id !== this.scope.frame ||
            frame.loaderId !== this.scope.loader
          )
            this.expireScope();
        } else if (committedWatch !== null && committedWatch !== watch) {
          this.expireScope();
        } else if (committedWatch === watch && frame.id && frame.loaderId) {
          this.scope = { frame: frame.id, loader: frame.loaderId };
        }
      });
      client.on('Page.navigatedWithinDocument', ({ frameId, url }) => {
        if (frameId === this.scope?.frame && replayWatchId(url) !== watch) this.expireScope();
      });
      client.on('Network.requestWillBeSent', (event) => {
        const {
          requestId,
          request,
          frameId,
          loaderId,
          wallTime,
          timestamp,
          redirectResponse,
          redirectHasExtraInfo,
        } = event;
        const current = this.requests.get(requestId);
        if (current) {
          if (
            !redirectResponse ||
            current.frame !== frameId ||
            current.loader !== loaderId ||
            current.hops.length >= MAX_REDIRECTS ||
            request.url.length > 2048
          ) {
            current.invalid = true;
          } else {
            current.hops.push({
              from: redirectResponse.url,
              to: request.url,
              status: redirectResponse.status,
              extra: redirectHasExtraInfo,
            });
            current.final = request.url;
          }
        } else if (event.type === 'Image' && frameId && isPublicImageUrl(request.url)) {
          if (this.requests.size >= MAX_REQUESTS || request.url.length > 2048) {
            this.networkOverflow++;
          } else {
            this.requests.set(requestId, {
              id: requestId,
              initial: request.url,
              final: request.url,
              frame: frameId,
              loader: loaderId,
              started: wallTime * 1000,
              offset: wallTime - timestamp,
              hops: [],
              statuses: [],
              invalid: Boolean(redirectResponse),
            });
          }
        }
      });
      client.on('Network.requestServedFromCache', ({ requestId }) => {
        const request = this.requests.get(requestId);
        if (request) request.cache = 'browser';
      });
      client.on('Network.responseReceivedExtraInfo', ({ requestId, statusCode }) => {
        const request = this.requests.get(requestId);
        if (!request) return;
        if (request.statuses.length > MAX_REDIRECTS) request.invalid = true;
        else request.statuses.push(statusCode);
      });
      client.on('Network.responseReceived', (event) => {
        const request = this.requests.get(event.requestId);
        if (!request) return;
        const { frameId, loaderId, response, hasExtraInfo } = event;
        if (
          frameId !== request.frame ||
          loaderId !== request.loader ||
          response.url !== request.final ||
          request.response
        ) {
          request.invalid = true;
          return;
        }
        request.response = {
          mime: response.mimeType,
          status: response.status,
          extra: hasExtraInfo,
        };
        if (response.fromDiskCache) request.cache = 'disk';
        if (response.fromPrefetchCache) request.cache = 'prefetch';
        request.serviceWorker = Boolean(response.fromServiceWorker);
      });
      client.on('Network.loadingFinished', ({ requestId, timestamp }) => {
        const request = this.requests.get(requestId);
        if (request) request.ended = (request.offset + timestamp) * 1000;
      });
      client.on('Network.loadingFailed', ({ requestId }) => {
        const request = this.requests.get(requestId);
        if (request) request.invalid = true;
      });
      await client.send('Page.enable');
      await client.send('Network.enable', {
        maxResourceBufferSize: MAX_BODY_BYTES,
        maxTotalBufferSize: 16 * MAX_BODY_BYTES,
      });
      const script = await client.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `(${installReplayImageProbe.toString()})(${JSON.stringify(watch)}, ${replayWatchId.toString()}, ${isPublicImageUrl.toString()})`,
      });
      this.initScript = script.identifier;
    } catch {
      await this.close();
    }
  }

  async bindInitialDocument(): Promise<void> {
    if (this.owner || this.expired) return;
    const { client, scope, expectedWatch: watch } = this;
    if (!client || !scope || !watch) {
      if (client) this.expireScope();
      return;
    }
    const document = await this.page.evaluate(() => performance.timeOrigin).catch(() => null);
    if (
      document === null ||
      !Number.isFinite(document) ||
      this.scope !== scope ||
      replayWatchId(this.page.url()) !== watch
    ) {
      this.expireScope();
      return;
    }
    this.owner = { ...scope, document, watch };
    await this.removeInitScript();
  }

  private expireScope(): void {
    if (this.expired) return;
    this.expired = true;
    this.scope = null;
    this.owner = null;
    void this.removeInitScript();
    void this.page.evaluate(stopReplayImageProbe).catch(() => {});
  }

  private async removeInitScript(): Promise<void> {
    if (!this.client || !this.initScript) return;
    try {
      await this.client.send('Page.removeScriptToEvaluateOnNewDocument', {
        identifier: this.initScript,
      });
      this.initScript = null;
    } catch {
      // Keep the identifier for cleanup if removal fails while binding.
    }
  }

  async stop(): Promise<void> {
    await this.page.evaluate(stopReplayImageProbe).catch(() => {});
    await this.close();
  }

  async close(): Promise<void> {
    const client = this.client;
    await this.removeInitScript();
    this.client = null;
    this.initScript = null;
    await client?.detach().catch(() => {});
    this.requests.clear();
    this.scope = null;
    this.owner = null;
  }

  private async compositorSampler(client: CDPSession, frame: Scope, draw: ReplayImageDraw) {
    const { executionContextId } = await client.send('Page.createIsolatedWorld', {
      frameId: frame.frame,
      worldName: 'overlay-replay-image-validation',
    });
    // Public screenshot bytes stay outside the site's main JavaScript world.
    return async (png: Buffer): Promise<number[]> => {
      const { result, exceptionDetails } = await client.send('Runtime.evaluate', {
        contextId: executionContextId,
        expression: `(${readCompositorPixel.toString()})(${JSON.stringify({
          ...draw.viewport,
          png: png.toString('base64'),
        })})`,
        awaitPromise: true,
        returnByValue: true,
      });
      const pixel: unknown = result.value;
      return !exceptionDetails &&
        Array.isArray(pixel) &&
        pixel.every((value) => typeof value === 'number')
        ? pixel
        : [];
    };
  }

  async observe(output: string, index: number) {
    const client = this.client;
    const owner = this.owner;
    const deadline = Date.now() + 20_000;
    const screenshot = `live-${index}-public-image.png`;
    let compositorAttempts = 0;
    let snapshot: ReplayImageSnapshot | null = null;
    let savedScreenshot: string | undefined;
    let reason =
      client && !owner
        ? 'public-image-watch-scope-unverified'
        : 'public-image-causal-probe-unavailable';
    let compositorReason: string | undefined;
    const counts = () => ({
      drawCount: snapshot?.draws ?? 0,
      droppedEvidence: snapshot?.dropped ?? 0,
      pageOverflow: snapshot?.overflow ?? 0,
      imageRequestCount: this.requests.size,
      networkOverflow: this.networkOverflow,
      compositorAttempts,
      ...(compositorReason && { compositorReason }),
    });
    if (client && owner) {
      do {
        snapshot = await this.page.evaluate(readReplayImageProbe);
        if (this.owner !== owner) {
          reason = 'public-image-watch-scope-unverified';
          break;
        }
        if (!snapshot) break;
        const result = matchReplayImageRequest(
          snapshot,
          this.owner,
          [...this.requests.values()],
          this.networkOverflow
        );
        if (!result.draw) {
          reason = result.reason;
          if (
            result.reason === 'public-image-watch-scope-unverified' ||
            snapshot.overflow ||
            snapshot.dropped ||
            this.networkOverflow
          )
            break;
        } else {
          const { draw, request, status } = result;
          const capture = (style?: string) =>
            this.page.screenshot({
              scale: 'css',
              timeout: 3_000,
              ...(style ? { style } : {}),
            });
          const sample = await this.compositorSampler(client, owner, draw);
          const png = await capture();
          compositorAttempts++;
          await writeFile(join(output, screenshot), png);
          savedScreenshot = screenshot;
          // Screenshot-scoped CSS removes the candidate canvas from composition only.
          // The A/B/A samples also cover a translucent draw over the visible background.
          const hidden = await capture(CANVAS + ' { visibility: hidden !important; }');
          const restored = await capture();
          const [rgba = [], coveredRgba = [], restoredRgba = []] = await Promise.all(
            [png, hidden, restored].map((capture) => sample(capture).catch(() => []))
          );
          const composition = matchReplayCompositor(draw.rgba, rgba, coveredRgba, restoredRgba);
          const after = await this.page.evaluate(readReplayImageProbe);
          const confirmed =
            after &&
            matchReplayImageRequest(
              after,
              this.owner,
              [...this.requests.values()],
              this.networkOverflow
            );
          if (
            !after ||
            !confirmed?.draw ||
            snapshot.document !== after.document ||
            !joinsDraw(draw, confirmed.draw) ||
            confirmed.request !== request ||
            this.owner !== owner
          ) {
            reason = 'public-image-compositor-identity-unverified';
          } else if (!composition.matches) {
            reason = 'public-image-compositor-pixel-unverified';
          } else {
            const matchedRequest = structuredClone(request);
            const responseBody = await client
              .send('Network.getResponseBody', { requestId: matchedRequest.id })
              .catch(() => null);
            const body =
              responseBody && responseBody.body.length <= (4 * MAX_BODY_BYTES) / 3 + 4
                ? Buffer.from(responseBody.body, responseBody.base64Encoded ? 'base64' : 'utf8')
                : null;
            if (this.owner !== owner) {
              reason = 'public-image-watch-scope-unverified';
              break;
            }
            if (body && body.length > 0 && body.length <= MAX_BODY_BYTES) {
              const omittedScreenshot = `live-${index}-public-image-canvas-omitted.png`;
              const restoredScreenshot = `live-${index}-public-image-canvas-restored.png`;
              await Promise.all([
                writeFile(join(output, omittedScreenshot), hidden),
                writeFile(join(output, restoredScreenshot), restored),
              ]);
              if (this.owner !== owner) {
                reason = 'public-image-watch-scope-unverified';
                break;
              }
              // CDP can report a peer or revise the selected request during the awaited reads.
              const finalMatch = matchReplayImageRequest(
                after,
                owner,
                [...this.requests.values()],
                this.networkOverflow
              );
              if (
                finalMatch.request !== request ||
                finalMatch.status !== status ||
                !isDeepStrictEqual(finalMatch.request, matchedRequest)
              ) {
                reason = finalMatch.reason ?? 'public-image-response-provenance-unverified';
                compositorReason = reason;
                break;
              }
              return {
                status: 'passed',
                productVerdict: 'visible-public-image-observed',
                probeCapability: 'causal-compositor-observed',
                probeRealm: 'page-main',
                screenshot,
                screenshotSha256: sha(png),
                compositorRgba: rgba,
                canvasRgba: draw.rgba,
                expectedCompositorRgb: composition.expected,
                canvasOmittedRgba: coveredRgba,
                restoredCompositorRgba: restoredRgba,
                omittedScreenshot,
                restoredScreenshot,
                canvasOmittedSha256: sha(hidden),
                restoredCompositorSha256: sha(restored),
                viewport: draw.viewport,
                documentTimeOrigin: snapshot.document,
                watchSha256: sha(draw.watch),
                epoch: draw.epoch,
                canvasOwner: draw.canvasId,
                mediaOwner: draw.videoId,
                imageId: draw.image.id,
                imageGeneration: draw.image.generation,
                lineage: draw.lineage,
                derivedId: draw.derivedId,
                drawIds: [draw.id, confirmed.draw.id],
                sourceSha256: sha(draw.image.requested),
                finalSourceSha256: sha(matchedRequest.final),
                requestIdSha256: sha(matchedRequest.id),
                frameIdSha256: sha(matchedRequest.frame),
                loaderIdSha256: sha(matchedRequest.loader),
                responseBodySha256: sha(body),
                responseStatus: status,
                responseContentType: matchedRequest.response?.mime,
                cacheProvenance:
                  status === 304 ? 'revalidated' : (matchedRequest.cache ?? 'not-observed'),
                redirects: matchedRequest.hops.map(({ from, to, status }) => ({
                  fromSha256: sha(from),
                  toSha256: sha(to),
                  status,
                })),
                ...counts(),
              };
            }
            reason = 'public-image-response-body-unverified';
          }
          compositorReason = reason;
          if (compositorAttempts >= MAX_COMPOSITOR_ATTEMPTS) break;
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
      } while (Date.now() < deadline);
    }
    return {
      status: 'unverified',
      reason,
      productVerdict: 'unverified',
      probeRealm: 'page-main',
      ...(savedScreenshot ? { screenshot: savedScreenshot } : {}),
      ...counts(),
    };
  }
}
