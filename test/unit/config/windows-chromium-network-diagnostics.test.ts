// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';

import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import {
  diagnoseUnsafeOriginConsole,
  ownedExtensionResourcePath,
  requireLiveSuccess,
} from '../../../validation/windows/chrome-install.ts';
import {
  beginChromiumNetworkDiagnostics,
  isObservedReplayHostTransition,
  matchReplayHostConsoleRows,
  observeReplayConsoleIdentity,
} from '../../../validation/windows/chromium-network-diagnostics.ts';
import { countUnexpectedLiveErrors } from '../../../validation/windows/live-rendering.ts';

const id = 'a'.repeat(32);
const watch = 'https://www.youtube.com/watch?v=private&token=secret';
const watchSha = createHash('sha256').update(watch).digest('hex');
const owned = `chrome-extension://${id}/page-script.js`;

class FakeSession extends EventEmitter {
  calls: string[] = [];
  detachCount = 0;
  send(method: string): Promise<unknown> {
    this.calls.push(method);
    return Promise.resolve({});
  }
  detach(): Promise<void> {
    this.detachCount++;
    return Promise.resolve();
  }
}

function options(session: FakeSession) {
  return {
    createSession: async () => session,
    extensionId: id,
    classifyUrl: (url: string) => ({
      ownedResourcePath: ownedExtensionResourcePath(url, id),
      watchDocumentSha256: url === watch ? watchSha : null,
    }),
    classifyWarning: (text: string) => diagnoseUnsafeOriginConsole(text, '', id),
  };
}

function request(
  session: FakeSession,
  requestId: string,
  url: string,
  frameId: string,
  loaderId: string
) {
  session.emit('Network.requestWillBeSent', {
    requestId,
    frameId,
    loaderId,
    request: { url },
    type: url === watch ? 'Document' : 'Script',
  });
}

function response(
  session: FakeSession,
  requestId: string,
  loaderId: string,
  status: number,
  hasExtraInfo = true
) {
  session.emit('Network.responseReceived', {
    requestId,
    loaderId,
    hasExtraInfo,
    response: { status },
  });
}

function warning(session: FakeSession, requestId?: string) {
  session.emit('Log.entryAdded', {
    entry: {
      source: 'security',
      level: 'warning',
      text: `Unsafe attempt to load URL ${owned} from frame with URL ${watch}. Domains, protocols and ports must match.`,
      ...(requestId === undefined ? {} : { networkRequestId: requestId }),
    },
  });
}

afterEach(() => vi.useRealTimers());

describe('native Chromium warning and policy diagnostics', () => {
  it.each([
    { resourceId: 'tracked', corsMessages: 1, linked: true },
    { resourceId: 'other', corsMessages: 1, linked: false },
    { resourceId: 'tracked', corsMessages: 2, linked: false },
    { resourceId: 'tracked', corsMessages: 1, linked: false, early: true },
    { resourceId: 'tracked', corsMessages: 1, linked: false, away: true },
    { resourceId: 'tracked', corsMessages: 1, linked: false, otherTrace: 'blocked' },
    { resourceId: 'tracked', corsMessages: 1, linked: false, otherTrace: 'omitted' },
  ])('correlates bounded discarded terminal evidence %#', async (control) => {
    const session = new FakeSession();
    const capture = await beginChromiumNetworkDiagnostics(options(session));
    const source = 'https://www.youtube.com/measurement/follow_on/123/?private=source';
    const relay = 'https://private-host.invalid/private-path';
    const destination = 'https://www.google.com/pagead/1p-user-list/123/?private=destination';
    const redirect = (url: string, previous: string, requestId = 'tracked') =>
      session.emit('Network.requestWillBeSent', {
        requestId,
        frameId: 'watch-frame',
        loaderId: 'watch-loader',
        request: { url },
        redirectResponse: { url: previous, status: 302 },
      });
    const logCors = () => {
      for (let index = 0; index < control.corsMessages; index++) {
        session.emit('Log.entryAdded', {
          entry: {
            source: 'javascript',
            level: 'error',
            text: `Access to fetch at '${destination}' (redirected from '${source}') from origin 'https://www.youtube.com' has been blocked by CORS policy: No 'Access-Control-Allow-Origin' header is present on the requested resource.`,
          },
        });
      }
    };
    if ('early' in control) logCors();
    session.emit('Page.frameNavigated', {
      frame: { id: 'watch-frame', loaderId: 'watch-loader', url: watch },
    });
    request(session, 'tracked', source, 'watch-frame', 'watch-loader');
    redirect(relay, source);
    redirect(destination, relay);
    session.emit('Network.loadingFailed', {
      requestId: 'tracked',
      corsErrorStatus: { corsError: 'MissingAllowOriginHeader' },
      errorText: 'net::ERR_FAILED',
    });
    session.emit('Log.entryAdded', {
      entry: {
        networkRequestId: control.resourceId,
        source: 'network',
        level: 'error',
        text: 'Failed to load resource: net::ERR_FAILED',
        url: destination,
      },
    });
    if ('away' in control) {
      session.emit('Page.frameNavigated', {
        frame: { id: 'watch-frame', loaderId: 'other-loader', url: 'https://example.invalid/' },
      });
    }
    if (!('early' in control)) logCors();
    if ('otherTrace' in control) {
      request(session, 'competitor', source, 'watch-frame', 'watch-loader');
      if (control.otherTrace === 'blocked') {
        session.emit('Network.responseReceivedExtraInfo', {
          requestId: 'competitor',
          statusCode: 302,
          headers: { Location: destination },
        });
        session.emit('Network.loadingFailed', {
          requestId: 'competitor',
          corsErrorStatus: { corsError: 'MissingAllowOriginHeader' },
          errorText: 'net::ERR_FAILED',
        });
      } else {
        redirect(relay, source, 'competitor');
        for (let index = 0; index < 3; index++) redirect(relay, relay, 'competitor');
        redirect(destination, relay, 'competitor');
      }
    }
    const result = await capture.finish();
    expect(result.adRedirects).toHaveLength(
      'otherTrace' in control && control.otherTrace === 'blocked' ? 1 : 0
    );
    expect(result.discardedAdTraces).toMatchObject([
      {
        terminal: 'missing-allow-origin',
        resourceErrorLinked: control.resourceId === 'tracked',
        matchingCorsMessages: 'early' in control || 'away' in control ? 0 : control.corsMessages,
        uniqueObservedTerminalPair: control.linked,
      },
      ...('otherTrace' in control && control.otherTrace === 'omitted' ? [{ omittedHops: 1 }] : []),
    ]);
    expect(JSON.stringify(result)).not.toMatch(/private-host|private-path|private=/);
  });

  it('retains bounded same-ID hops after dropping a chain from the strict join', async () => {
    const session = new FakeSession();
    const capture = await beginChromiumNetworkDiagnostics(options(session));
    const source = 'https://www.youtube.com/measurement/follow_on/123/?private=source';
    const relay = 'https://private-host.invalid/private-path?private=relay';
    const destination = 'https://www.google.com/pagead/1p-user-list/123/?private=destination';
    const hop = (id: string, url: string, previous: string) =>
      session.emit('Network.requestWillBeSent', {
        requestId: id,
        frameId: 'watch-frame',
        loaderId: 'watch-loader',
        request: { url },
        redirectResponse: { url: previous, status: 302 },
      });
    session.emit('Page.frameNavigated', {
      frame: { id: 'watch-frame', loaderId: 'watch-loader', url: watch },
    });
    request(session, 'tracked', source, 'watch-frame', 'watch-loader');
    hop('tracked', relay, source);
    hop('different-request', destination, relay);
    hop('tracked', destination, relay);
    request(session, 'tracked', destination, 'watch-frame', 'watch-loader');
    hop('tracked', destination, relay);

    request(session, 'long-chain', source, 'watch-frame', 'watch-loader');
    hop('long-chain', relay, source);
    for (let index = 0; index < 5; index++) hop('long-chain', relay, relay);
    request(session, 'long-chain', destination, 'watch-frame', 'watch-loader');
    const result = await capture.finish();
    expect(result.adRedirects).toEqual([]);
    expect(result.discardedAdTraces).toMatchObject([
      {
        watchDocumentSha256: watchSha,
        rejectionReason: 'outside-destination-route',
        continuityLost: true,
        omittedHops: 1,
        hops: [
          {
            route: 'other',
            redirectStatus: 302,
            previousWasSource: true,
            frameMatches: true,
            loaderMatches: true,
            destinationSha256: null,
          },
          {
            route: 'destination',
            redirectStatus: 302,
            previousWasSource: false,
            campaignMatches: true,
            destinationSha256: createHash('sha256').update(destination).digest('hex'),
          },
          { route: 'destination', redirectResponsePresent: false, redirectStatus: null },
        ],
      },
      {
        continuityLost: true,
        omittedHops: 3,
        hops: Array.from({ length: 4 }, () => ({ route: 'other' })),
      },
    ]);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toMatch(/private-host|private-path|private=/);
    expect(serialized).not.toContain(createHash('sha256').update(relay).digest('hex'));
  });

  it('counts absent and rejected ad chains separately without recording raw values', async () => {
    const session = new FakeSession();
    const capture = await beginChromiumNetworkDiagnostics(options(session));
    const source = 'https://www.youtube.com/measurement/follow_on/123/?query=private';
    const destination = 'https://www.google.com/pagead/1p-user-list/123/?query=private';
    capture.observePageAdRequest(source, 'request');
    capture.observePageAdRequest(destination, 'request');
    capture.observePageAdRequest(destination, 'failed');
    capture.observePageAdRequest(watch, 'request');
    request(session, 'worker', source, '', '');
    request(session, 'orphan', destination, 'frame', 'loader');
    request(session, '', source, 'frame', 'loader');
    request(session, 'malformed', source + 'a'.repeat(2048), 'frame', 'loader');
    session.emit('Network.requestWillBeSent', {
      requestId: 'redirected-source',
      frameId: 'frame',
      loaderId: 'loader',
      request: { url: source },
      redirectResponse: { status: 301, url: watch },
    });
    session.emit('Log.entryAdded', {
      entry: {
        source: 'network',
        level: 'error',
        workerId: 'private-worker',
        text: 'Failed to load resource: net::ERR_FAILED',
        url: destination,
      },
    });
    const pad = 'x'.repeat(1930);
    session.emit('Log.entryAdded', {
      entry: {
        source: 'javascript',
        level: 'error',
        text: `Access to fetch at '${destination}${pad}' (redirected from '${source}${pad}') from origin 'https://www.youtube.com' has been blocked by CORS policy: No 'Access-Control-Allow-Origin' header is present on the requested resource.`,
      },
    });
    const result = await capture.finish();
    expect(result.adRedirects).toEqual([]);
    expect(result.pageAdObservation).toEqual({
      sourceRequests: 1,
      destinationRequests: 1,
      sourceFailures: 0,
      destinationFailures: 1,
    });
    expect(result.adObservation).toMatchObject({
      cdpSourceRequests: 4,
      cdpDestinationRequests: 1,
      sourceMissingFrame: 1,
      sourceMissingLoader: 1,
      rejectedRequestId: 1,
      rejectedRequestUrl: 1,
      sourceAlreadyRedirected: 1,
      sourceAdmitted: 0,
      destinationWithoutSource: 1,
      cdpCorsLogAccepted: 0,
      cdpCorsOversizeHint: 1,
      cdpResourceErrorHint: 1,
      cdpAdLogWithWorkerId: 1,
    });
    expect(JSON.stringify(result)).not.toMatch(/query=private|private-worker/);
  });

  it('keeps independent page counts when the CDP session cannot start', async () => {
    const capture = await beginChromiumNetworkDiagnostics({
      ...options(new FakeSession()),
      createSession: () => Promise.reject(new Error('no CDP session')),
    });
    const source = 'https://www.youtube.com/measurement/follow_on/123/';
    capture.observePageAdRequest(source, 'request');
    const result = await capture.finish();
    capture.observePageAdRequest(source, 'request');
    expect(result).toMatchObject({
      status: 'unavailable',
      adObservation: null,
      pageAdObservation: { sourceRequests: 1 },
    });
  });

  it('distinguishes an observed ad hop from a CORS block before the hop', async () => {
    const session = new FakeSession();
    const capture = await beginChromiumNetworkDiagnostics(options(session));
    const source = 'https://www.youtube.com/measurement/follow_on/123/?private=source-secret';
    const destination = 'https://www.google.com/pagead/1p-user-list/123/?private=target-secret';
    const fail = (requestId: string, url: string) => {
      session.emit('Network.loadingFailed', {
        requestId,
        corsErrorStatus: { corsError: 'MissingAllowOriginHeader' },
        errorText: 'net::ERR_FAILED',
      });
      session.emit('Log.entryAdded', {
        entry: {
          networkRequestId: requestId,
          source: 'network',
          level: 'error',
          text: 'Failed to load resource: net::ERR_FAILED',
          url,
        },
      });
    };
    session.emit('Page.frameNavigated', { frame: { id: 'main', loaderId: 'current', url: watch } });
    request(session, 'followed', source, 'main', 'current');
    session.emit('Network.requestWillBeSent', {
      requestId: 'followed',
      frameId: 'main',
      loaderId: 'current',
      request: { url: destination },
      redirectResponse: { url: source, status: 302 },
    });
    fail('followed', destination);
    const corsLog = (from: string, to: string) => {
      session.emit('Log.entryAdded', {
        entry: {
          source: 'javascript',
          level: 'error',
          text: `Access to fetch at '${to}' (redirected from '${from}') from origin 'https://www.youtube.com' has been blocked by CORS policy: No 'Access-Control-Allow-Origin' header is present on the requested resource.`,
        },
      });
    };
    corsLog(source, destination);
    const otherSource = source + '-duplicate';
    const otherDestination = destination + '-duplicate';
    request(session, 'duplicate-logs', otherSource, 'main', 'current');
    session.emit('Network.requestWillBeSent', {
      requestId: 'duplicate-logs',
      frameId: 'main',
      loaderId: 'current',
      request: { url: otherDestination },
      redirectResponse: { url: otherSource, status: 302 },
    });
    fail('duplicate-logs', otherDestination);
    corsLog(otherSource, otherDestination);
    corsLog(otherSource, otherDestination);
    request(session, 'blocked', source, 'main', 'current');
    session.emit('Network.responseReceivedExtraInfo', {
      requestId: 'blocked',
      statusCode: 302,
      headers: { Location: destination, 'Set-Cookie': 'private-cookie' },
    });
    fail('blocked', source);

    request(session, 'wrong-loader', source, 'main', 'old');
    session.emit('Network.requestWillBeSent', {
      requestId: 'wrong-loader',
      frameId: 'main',
      loaderId: 'current',
      request: { url: destination },
      redirectResponse: { url: source, status: 302 },
    });
    fail('wrong-loader', destination);
    request(session, 'ambiguous', source, 'main', 'old');
    for (const statusCode of [302, 200]) {
      session.emit('Network.responseReceivedExtraInfo', {
        requestId: 'ambiguous',
        statusCode,
        headers: { Location: destination },
      });
    }
    fail('ambiguous', source);
    request(session, 'duplicate-location', source, 'main', 'current');
    session.emit('Network.responseReceivedExtraInfo', {
      requestId: 'duplicate-location',
      statusCode: 302,
      headers: { Location: `${destination}\nhttps://outside.invalid/next` },
    });
    fail('duplicate-location', source);
    request(session, 'unrelated', source.replace('/123/', '/1234/nested/'), 'main', 'current');
    fail('unrelated', destination);

    const result = await capture.finish();
    expect(result.adRedirects).toMatchObject([
      {
        redirect: 'followed',
        watchDocumentSha256: watchSha,
        missingAllowOrigin: true,
        resourceErrorLinked: true,
        uniqueCorsConsoleUrlPair: true,
      },
      {
        redirect: 'followed',
        watchDocumentSha256: watchSha,
        resourceErrorLinked: true,
        uniqueCorsConsoleUrlPair: false,
      },
      {
        redirect: 'blocked-at-302',
        destinationUrlSha256: createHash('sha256').update(destination).digest('hex'),
        watchDocumentSha256: watchSha,
        resourceErrorLinked: true,
      },
      {
        redirect: 'unconfirmed',
        destinationUrlSha256: null,
        watchDocumentSha256: null,
      },
      {
        redirect: 'unconfirmed',
        destinationUrlSha256: null,
        watchDocumentSha256: watchSha,
        uniqueCorsConsoleUrlPair: false,
      },
    ]);
    expect(JSON.stringify(result)).not.toMatch(
      /source-secret|target-secret|private-cookie|www\.google\.com/
    );
  });

  it('joins only an exact CDP request ID and preserves frame/loader ownership', async () => {
    const session = new FakeSession();
    const capture = await beginChromiumNetworkDiagnostics(options(session));
    expect(session.calls).toEqual(['Log.enable', 'Network.enable', 'Page.enable']);
    request(session, 'doc-main', watch, 'main', 'loader-main');
    response(session, 'doc-main', 'loader-main', 200);
    session.emit('Page.frameNavigated', {
      frame: {
        id: 'main',
        loaderId: 'loader-main',
        url: watch,
      },
    });
    request(session, 'same-url-other-frame', owned, 'child', 'loader-child');
    response(session, 'same-url-other-frame', 'loader-child', 200);
    session.emit('Network.loadingFinished', { requestId: 'same-url-other-frame' });
    warning(session, 'same-url-other-frame');
    request(session, 'main-owned', owned, 'main', 'loader-main');
    response(session, 'main-owned', 'loader-main', 200);
    session.emit('Network.loadingFinished', { requestId: 'main-owned' });
    warning(session, 'main-owned');
    warning(session);
    const result = await capture.finish();
    expect(result).toMatchObject({ status: 'ready', cleanup: 'detached' });
    expect(result.warnings).toMatchObject([
      { join: 'linked-success', committedMainFrame: false },
      { join: 'linked-success', committedMainFrame: true },
      { join: 'unknown', networkRequestIdPresent: false, committedMainFrame: null },
    ]);
    expect(session.detachCount).toBe(1);
    for (const event of [
      'Log.entryAdded',
      'Network.requestWillBeSent',
      'Network.responseReceived',
      'Network.responseReceivedExtraInfo',
      'Network.loadingFailed',
      'Network.loadingFinished',
      'Page.frameNavigated',
    ])
      expect(session.listenerCount(event)).toBe(0);
    expect(JSON.stringify(result)).not.toMatch(/private|secret|chrome-extension:\/\/a{32}/u);
  });

  it('distinguishes a denied linked request from unrelated successful requests', async () => {
    const session = new FakeSession();
    const capture = await beginChromiumNetworkDiagnostics(options(session));
    request(session, 'denied', owned, 'main', 'loader');
    session.emit('Network.loadingFailed', {
      requestId: 'denied',
      blockedReason: 'csp',
      errorText: 'private failure text',
    });
    request(session, 'success', owned, 'main', 'loader');
    response(session, 'success', 'loader', 200);
    session.emit('Network.loadingFinished', { requestId: 'success' });
    warning(session, 'denied');
    warning(session, 'missing');
    const result = await capture.finish();
    expect(result.warnings).toMatchObject([{ join: 'linked-failure' }, { join: 'unknown' }]);
    expect(result.requests).toMatchObject([
      { outcome: 'failed', blockedReason: 'csp' },
      { outcome: 'finished', responseStatus: 200 },
    ]);
    expect(JSON.stringify(result)).not.toContain('private failure text');
  });

  it('uses only actual extra-info headers for the committed document', async () => {
    const session = new FakeSession();
    const capture = await beginChromiumNetworkDiagnostics(options(session));
    request(session, 'doc', watch, 'main', 'loader');
    session.emit('Network.responseReceivedExtraInfo', {
      requestId: 'doc',
      statusCode: 200,
      headers: {
        'Connection-Allowlist': `chrome-extension://${id}`,
        'Reporting-Endpoints': 'bad="https://private.example/?token=secret"',
        'Set-Cookie': 'secret-cookie',
      },
    });
    response(session, 'doc', 'loader', 200, true);
    session.emit('Page.frameNavigated', { frame: { id: 'main', loaderId: 'loader', url: watch } });
    const result = await capture.finish();
    const committed = (result.committedDocuments as Array<Record<string, unknown>>)[0];
    expect(committed?.headerCompleteness).toBe('complete-actual');
    const policy = committed?.policy as Record<string, Record<string, unknown>>;
    expect(policy['connection-allowlist']).toMatchObject({
      presence: 'present',
      source: 'Network.responseReceivedExtraInfo',
      ownedOriginMention: true,
    });
    expect(policy['connection-allowlist-report-only']).toMatchObject({ presence: 'absent' });
    expect(policy['reporting-endpoints']).toMatchObject({
      presence: 'present',
      ownedOriginMention: null,
    });
    expect(JSON.stringify(result)).not.toMatch(/secret|private.example|Set-Cookie/u);
  });

  it('keeps missing extra-info, redirects, and mismatched status unknown', async () => {
    const session = new FakeSession();
    const capture = await beginChromiumNetworkDiagnostics(options(session));
    request(session, 'missing', watch, 'main', 'one');
    response(session, 'missing', 'one', 200, true);
    session.emit('Page.frameNavigated', { frame: { id: 'main', loaderId: 'one', url: watch } });
    request(session, 'redirected', watch, 'main', 'two');
    session.emit('Network.responseReceivedExtraInfo', {
      requestId: 'redirected',
      statusCode: 301,
      headers: { 'Connection-Allowlist': `chrome-extension://${id}` },
    });
    request(session, 'redirected', watch, 'main', 'two');
    response(session, 'redirected', 'two', 200);
    session.emit('Page.frameNavigated', { frame: { id: 'main', loaderId: 'two', url: watch } });
    request(session, 'mismatch', watch, 'main', 'three');
    session.emit('Network.responseReceivedExtraInfo', {
      requestId: 'mismatch',
      statusCode: 304,
      headers: {},
    });
    response(session, 'mismatch', 'three', 200);
    session.emit('Page.frameNavigated', { frame: { id: 'main', loaderId: 'three', url: watch } });
    const result = await capture.finish();
    expect(
      (result.committedDocuments as Array<Record<string, unknown>>).map(
        (item) => item.headerCompleteness
      )
    ).toEqual(['unknown', 'unknown', 'unknown']);
  });

  it('does not call a redirected warning successful from the final hop', async () => {
    const session = new FakeSession();
    const capture = await beginChromiumNetworkDiagnostics(options(session));
    request(session, 'reused', owned, 'main', 'loader');
    warning(session, 'reused');
    request(session, 'reused', owned, 'main', 'loader');
    response(session, 'reused', 'loader', 200);
    session.emit('Network.loadingFinished', { requestId: 'reused' });
    const result = await capture.finish();
    expect(result.warnings).toMatchObject([{ join: 'unknown', committedMainFrame: null }]);
    expect(result.requests).toMatchObject([{ redirectCount: 1, responseStatus: 200 }]);
  });

  it('bounds setup and detach, and cannot mutate a finished snapshot', async () => {
    vi.useFakeTimers();
    const pending = beginChromiumNetworkDiagnostics({
      ...options(new FakeSession()),
      createSession: () => new Promise(() => {}),
    });
    await vi.advanceTimersByTimeAsync(3_000);
    const unavailable = await pending;
    expect(await unavailable.finish()).toMatchObject({
      status: 'unavailable',
      cleanup: 'no-session',
    });
    const session = new FakeSession();
    session.detach = () => new Promise(() => {});
    const capture = await beginChromiumNetworkDiagnostics(options(session));
    warning(session);
    const finishing = capture.finish();
    warning(session);
    await vi.advanceTimersByTimeAsync(3_000);
    const result = await finishing;
    warning(session);
    expect(result).toMatchObject({ cleanup: 'unverified' });
    expect(result.warnings).toHaveLength(1);
    expect(session.listenerCount('Log.entryAdded')).toBe(0);
  });

  it('does not change the live console-error verdict', () => {
    expect(() =>
      requireLiveSuccess([
        {
          status: 'passed',
          canvasAttached: true,
          renderedMessages: 1,
          pageErrorTypes: [],
          unexpectedConsoleErrors: 1,
          nativeNetworkDiagnostics: { status: 'ready', warnings: [{ join: 'linked-success' }] },
        },
      ])
    ).toThrow('did not prove installed application rendering');
  });
});

describe('observed Replay host console pair', () => {
  const replay = 'https://www.youtube.com/watch?v=k0ILMhbWHNQ';
  const live = 'https://www.youtube.com/watch?v=4xDzrJKXOOY';
  const liveSha = createHash('sha256').update(live).digest('hex');
  const source = 'https://www.youtube.com/measurement/follow_on/123/?private=source';
  const relay = 'https://relay.invalid/private-path';
  const destination = 'https://www.google.com/pagead/1p-user-list/123/?private=destination';
  const corsText = `Access to fetch at '${destination}' (redirected from '${source}') from origin 'https://www.youtube.com' has been blocked by CORS policy: No 'Access-Control-Allow-Origin' header is present on the requested resource.`;
  const resourceError = 'Failed to load resource: net::ERR_FAILED';
  const scriptUrl = 'https://www.youtube.com/s/desktop/static/watch.js';
  const scriptHash = 'd72048e77889067b8badf9ed22c48198536acb5222c0f02973ad322da9f57bbc';

  async function replayCapture(control: string) {
    const session = new FakeSession();
    const capture = await beginChromiumNetworkDiagnostics({
      ...options(session),
      matchReplayHostConsole: control !== 'disabled',
      classifyUrl: (url) => ({
        ownedResourcePath: null,
        watchDocumentSha256: url === live ? liveSha : null,
      }),
    });
    const frameId = 'live-frame';
    const loaderId = 'live-loader';
    const commit = (loader = loaderId) =>
      session.emit('Page.frameNavigated', {
        frame: { id: frameId, loaderId: loader, url: live },
      });
    commit();
    session.emit('Debugger.scriptParsed', {
      scriptId: 'host-script',
      url: scriptUrl,
      hash: control === 'wrong-hash' ? '0'.repeat(64) : scriptHash,
      hasSourceURL: control === 'alias',
      isLiveEdit: control === 'live-edit',
      executionContextAuxData: { frameId: control === 'wrong-frame' ? 'foreign' : frameId },
    });
    const initialRequest = {
      requestId: 'tracked',
      frameId,
      loaderId: control === 'wrong-loader' ? 'foreign' : loaderId,
      request: { url: source },
      initiator: {
        type: 'script',
        stack: {
          callFrames: [
            { scriptId: 'host-script', url: scriptUrl, lineNumber: 1440, columnNumber: 384 },
            {
              scriptId: 'host-script',
              url: scriptUrl,
              lineNumber: 4714,
              columnNumber: control === 'wrong-caller' ? 355 : 354,
            },
          ],
        },
      },
    };
    session.emit('Network.requestWillBeSent', initialRequest);
    const redirect = (url: string, previous: string) =>
      session.emit('Network.requestWillBeSent', {
        requestId: 'tracked',
        frameId,
        loaderId,
        request: { url },
        redirectResponse: { url: previous, status: 302 },
      });
    if (control !== 'one-hop') redirect(relay, source);
    redirect(destination, control === 'broken-chain' || control === 'one-hop' ? source : relay);
    if (control === 'extra-hop') redirect(destination, destination);
    session.emit('Network.loadingFailed', {
      requestId: 'tracked',
      errorText: 'net::ERR_FAILED',
      corsErrorStatus: { corsError: 'MissingAllowOriginHeader' },
    });
    const resource = () =>
      session.emit('Log.entryAdded', {
        entry: {
          source: 'network',
          level: 'error',
          networkRequestId: 'tracked',
          url: destination,
          text: resourceError,
          ...(control === 'worker-resource' ? { workerId: 'other-worker' } : {}),
        },
      });
    const cors = () =>
      session.emit('Log.entryAdded', {
        entry: {
          source: 'javascript',
          level: 'error',
          text: corsText,
          url: control === 'foreign-native-console' ? scriptUrl : live,
          ...(control === 'worker-cors' ? { workerId: 'other-worker' } : {}),
        },
      });
    resource();
    if (control === 'repeated-watch') commit('different-live-loader');
    cors();
    if (control === 'duplicate-resource') resource();
    if (control === 'duplicate-cors') cors();
    if (control === 'overflow') for (let index = 0; index < 16; index++) cors();
    if (control === 'competing-source' || control === 'unadmitted-source') {
      session.emit('Network.requestWillBeSent', {
        ...initialRequest,
        requestId: 'competing',
        ...(control === 'unadmitted-source' ? { loaderId: '' } : {}),
      });
    }
    return capture.finish();
  }

  it('identifies only the two matching page rows and retains other errors', async () => {
    expect(isObservedReplayHostTransition(replay, live)).toBe(true);
    expect(isObservedReplayHostTransition(live, replay)).toBe(false);
    const result = await replayCapture('exact');
    expect(result.replayHostPair).not.toBeNull();
    expect(JSON.stringify(result)).not.toMatch(/relay.invalid|private-path|private=/u);
    const row = (text: string, location: string, fromWorker = false) => ({
      type: 'error',
      text,
      url: location,
      replayIdentity: observeReplayConsoleIdentity(text, location, fromWorker),
      currentDocumentSha256: liveSha,
      navigation: 'next-watch',
      sourcePhase: 'navigation-transition',
    });
    const cors = row(corsText, live);
    const resource = row(resourceError, destination);
    const unrelated = row('custom application error', 'chrome-extension://aaa/window.js');
    expect(
      matchReplayHostConsoleRows(
        [row(corsText, 'chrome-extension://aaa/window.js'), resource],
        result.replayHostPair,
        0
      )
    ).toEqual([]);
    const workerResource = row(resourceError, destination, true);
    expect(matchReplayHostConsoleRows([cors, workerResource], result.replayHostPair, 0)).toEqual(
      []
    );
    expect(
      matchReplayHostConsoleRows([cors, workerResource, resource], result.replayHostPair, 0)
    ).toEqual([0, 2]);
    const entries = [cors, unrelated, resource];
    expect(matchReplayHostConsoleRows(entries, result.replayHostPair, 0)).toEqual([0, 2]);
    expect(countUnexpectedLiveErrors(entries, false)).toBe(3);
    expect(matchReplayHostConsoleRows(entries, result.replayHostPair, 1)).toEqual([]);
    expect(matchReplayHostConsoleRows([cors], result.replayHostPair, 0)).toEqual([]);
    expect(matchReplayHostConsoleRows([...entries, resource], result.replayHostPair, 0)).toEqual(
      []
    );
    expect(
      matchReplayHostConsoleRows(
        [cors, { ...resource, navigation: 'initial-watch' }],
        result.replayHostPair,
        0
      )
    ).toEqual([]);
    expect(
      matchReplayHostConsoleRows(
        [cors, { ...resource, currentDocumentSha256: watchSha }],
        result.replayHostPair,
        0
      )
    ).toEqual([]);
    expect(
      matchReplayHostConsoleRows(
        [cors, row(resourceError, destination + '&wrong=true')],
        result.replayHostPair,
        0
      )
    ).toEqual([]);
    expect(
      matchReplayHostConsoleRows(
        [cors, { ...resource, sourcePhase: 'chat-diagnostics' }],
        result.replayHostPair,
        0
      )
    ).toEqual([]);
  });

  it.each([
    'disabled',
    'wrong-hash',
    'wrong-frame',
    'wrong-loader',
    'wrong-caller',
    'alias',
    'live-edit',
    'one-hop',
    'extra-hop',
    'broken-chain',
    'duplicate-resource',
    'duplicate-cors',
    'overflow',
    'repeated-watch',
    'competing-source',
    'unadmitted-source',
    'worker-cors',
    'worker-resource',
    'foreign-native-console',
  ])('keeps console errors unexpected when the native evidence is %s', async (control) => {
    expect((await replayCapture(control)).replayHostPair).toBeNull();
  });
});
