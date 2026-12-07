// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { CDPSession, Page } from '@playwright/test';

import { isPublicImageUrl } from './live-rendering.ts';
import {
  installReplayImageProbe,
  readCompositorPixel,
  readReplayImageProbe,
  stopReplayImageProbe,
} from './replay-image-page.ts';
import type { ReplayImageDraw, ReplayImageSnapshot } from './replay-image-page.ts';

type Scope = { frame: string; loader: string };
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
  scope: Scope | null,
  requests: readonly ImageRequest[],
  networkOverflow: number
) {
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
      request.frame === scope?.frame &&
      request.loader === scope.loader &&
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
  private client: CDPSession | null = null;
  private initScript: string | null = null;
  private readonly page: Page;

  constructor(page: Page) {
    this.page = page;
  }

  async installBeforeNavigation(): Promise<void> {
    try {
      this.client = await this.page.context().newCDPSession(this.page);
      const client = this.client;
      client.on('Page.frameNavigated', ({ frame }) => {
        if (frame.parentId === undefined) this.scope = { frame: frame.id, loader: frame.loaderId };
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
        source: `(${installReplayImageProbe.toString()})(${isPublicImageUrl.toString()})`,
      });
      this.initScript = script.identifier;
    } catch {
      await this.close();
    }
  }

  async stop(): Promise<void> {
    await this.page.evaluate(stopReplayImageProbe).catch(() => {});
    await this.close();
  }

  async close(): Promise<void> {
    const client = this.client;
    this.client = null;
    if (client && this.initScript)
      await client
        .send('Page.removeScriptToEvaluateOnNewDocument', {
          identifier: this.initScript,
        })
        .catch(() => {});
    this.initScript = null;
    await client?.detach().catch(() => {});
    this.requests.clear();
    this.scope = null;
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
    const deadline = Date.now() + 20_000;
    const screenshot = `live-${index}-public-image.png`;
    let compositorAttempts = 0;
    let snapshot: ReplayImageSnapshot | null = null;
    let savedScreenshot: string | undefined;
    let reason = 'public-image-causal-probe-unavailable';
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
    if (client) {
      do {
        snapshot = await this.page.evaluate(readReplayImageProbe);
        if (!snapshot) break;
        const result = matchReplayImageRequest(
          snapshot,
          this.scope,
          [...this.requests.values()],
          this.networkOverflow
        );
        if (!result.draw) {
          reason = result.reason;
          if (snapshot.overflow || snapshot.dropped || this.networkOverflow) break;
        } else {
          const { draw, request, status } = result;
          const frame = this.scope;
          const capture = (style?: string) =>
            this.page.screenshot({
              scale: 'css',
              timeout: 3_000,
              ...(style ? { style } : {}),
            });
          if (!frame) break;
          const sample = await this.compositorSampler(client, frame, draw);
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
              this.scope,
              [...this.requests.values()],
              this.networkOverflow
            );
          if (
            !confirmed?.draw ||
            snapshot.document !== after?.document ||
            !joinsDraw(draw, confirmed.draw) ||
            confirmed.request !== request ||
            this.scope !== frame
          ) {
            reason = 'public-image-compositor-identity-unverified';
          } else if (!composition.matches) {
            reason = 'public-image-compositor-pixel-unverified';
          } else {
            const responseBody = await client
              .send('Network.getResponseBody', { requestId: request.id })
              .catch(() => null);
            const body =
              responseBody && responseBody.body.length <= (4 * MAX_BODY_BYTES) / 3 + 4
                ? Buffer.from(responseBody.body, responseBody.base64Encoded ? 'base64' : 'utf8')
                : null;
            if (
              body &&
              body.length > 0 &&
              body.length <= MAX_BODY_BYTES &&
              this.scope === frame &&
              !this.networkOverflow
            ) {
              const omittedScreenshot = `live-${index}-public-image-canvas-omitted.png`;
              const restoredScreenshot = `live-${index}-public-image-canvas-restored.png`;
              await Promise.all([
                writeFile(join(output, omittedScreenshot), hidden),
                writeFile(join(output, restoredScreenshot), restored),
              ]);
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
                finalSourceSha256: sha(request.final),
                requestIdSha256: sha(request.id),
                frameIdSha256: sha(request.frame),
                loaderIdSha256: sha(request.loader),
                responseBodySha256: sha(body),
                responseStatus: status,
                responseContentType: request.response?.mime,
                cacheProvenance: status === 304 ? 'revalidated' : (request.cache ?? 'not-observed'),
                redirects: request.hops.map(({ from, to, status }) => ({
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
