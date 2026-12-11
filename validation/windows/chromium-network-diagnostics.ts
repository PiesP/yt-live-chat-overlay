// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { createHash } from 'node:crypto';

type Session = {
  on(event: string, listener: (payload: unknown) => void): unknown;
  off(event: string, listener: (payload: unknown) => void): unknown;
  send(method: string): Promise<unknown>;
  detach(): Promise<void>;
};

type Identity = {
  ownedResourcePath: string | null;
  watchDocumentSha256: string | null;
};

type Options = {
  createSession: () => Promise<Session>;
  classifyUrl: (url: string) => Identity;
  classifyWarning: (text: string) => {
    ownedResourcePath: string | null;
    reportedFrameDocumentSha256: string | null;
  };
  extensionId: string;
  matchReplayHostConsole?: boolean;
};

type PolicyName =
  | 'connection-allowlist'
  | 'connection-allowlist-report-only'
  | 'reporting-endpoints';
type HeaderEvidence = {
  presence: 'present' | 'absent' | 'unknown';
  bytes: number | null;
  sha256: string | null;
  source: 'Network.responseReceivedExtraInfo' | null;
  ownedOriginMention: boolean | null;
};
type RequestEvidence = {
  id: string;
  path: string | null;
  watchSha: string | null;
  frameId: string | null;
  loaderId: string | null;
  redirectCount: number;
  responseStatus: number | null;
  responseHasExtraInfo: boolean | null;
  extraStatus: number | null;
  extraInfoCount: number;
  policy: Record<PolicyName, HeaderEvidence> | null;
  finished: boolean;
  failed: boolean;
  blockedReason: string | null;
};
type Commit = { frameId: string; loaderId: string; watchSha: string };
type Warning = {
  path: string;
  reportedWatchSha: string | null;
  requestId: string | null;
};
type AdRedirect = {
  campaign: string;
  source: string;
  frameId: string;
  loaderId: string;
  destination: string | null;
  extraInfoCount: number;
  advertisedDestination: string | null;
  replayHostCaller: boolean;
  missingAllowOrigin: boolean;
  resourceError: string | null;
};
type AdCorsMessage = { source: string; destination: string };
type ObservedAdCorsMessage = AdCorsMessage & {
  order: number;
  commit: Commit | null;
  replayHostDocumentLog: boolean;
};
type DiscardedAdHop = {
  route: 'source' | 'destination' | 'youtube-other' | 'google-other' | 'other' | 'unusable-url';
  redirectResponsePresent: boolean;
  redirectStatus: number | null;
  previousWasSource: boolean;
  frameMatches: boolean;
  loaderMatches: boolean;
  campaignMatches: boolean | null;
  destinationSha256: string | null;
  requestUrlSha256: string | null;
  previousUrlSha256: string | null;
};
type DiscardedAdTrace = {
  source: AdRedirect;
  rejectionReason: NonNullable<ReturnType<typeof adHopRejection>>;
  hops: DiscardedAdHop[];
  continuityLost: boolean;
  omittedHops: number;
  terminal: 'finished' | 'missing-allow-origin' | 'other-failure' | 'multiple' | null;
  resourceError: string | null;
  resourceErrors: number;
  replayHostResourceLog: boolean;
  terminalBeforeLaterHop: boolean;
  lastHopOrder: number;
};

const SETUP_MS = 3_000;
const CLEANUP_MS = 3_000;
const MAX_REQUESTS = 32;
const MAX_AD_REQUESTS = 16;
const MAX_DISCARDED_AD_HOPS = 4;
const MAX_WARNINGS = 16;
const MAX_COMMITS = 4;
const MAX_ID = 128;
const MAX_HEADER_BYTES = 4_096;
const POLICY_NAMES: PolicyName[] = [
  'connection-allowlist',
  'connection-allowlist-report-only',
  'reporting-endpoints',
];

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function boundedId(value: unknown): string | null {
  return typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_ID &&
    /^[\x21-\x7e]+$/u.test(value)
    ? value
    : null;
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function boundedStatus(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599
    ? value
    : null;
}

function adRouteHint(value: unknown): 'source' | 'destination' | null {
  if (typeof value !== 'string') return null;
  if (value.startsWith('https://www.youtube.com/measurement/follow_on/')) return 'source';
  if (value.startsWith('https://www.google.com/pagead/1p-user-list/')) return 'destination';
  return null;
}

function adRoute(value: unknown) {
  if (
    typeof value !== 'string' ||
    value.length > 2048 ||
    !adRouteHint(value) ||
    [...value].some((character) => character.charCodeAt(0) <= 32 || character.charCodeAt(0) === 127)
  )
    return null;
  try {
    const url = new URL(value);
    if (url.username || url.password || url.hash) return null;
    if (url.origin === 'https://www.youtube.com') {
      const campaign = /^\/measurement\/follow_on\/(\d{1,24})\/$/u.exec(url.pathname)?.[1];
      return campaign ? { kind: 'source' as const, campaign, sha: digest(url.href) } : null;
    }
    if (url.origin === 'https://www.google.com') {
      const campaign = /^\/pagead\/1p-user-list\/(\d{1,24})\/$/u.exec(url.pathname)?.[1];
      return campaign ? { kind: 'destination' as const, campaign, sha: digest(url.href) } : null;
    }
  } catch {
    // Unrecognized URLs are outside this diagnostic.
  }
  return null;
}

function boundedHttpsUrlSha256(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.hash
      ? digest(url.href)
      : null;
  } catch {
    return null;
  }
}

function discardedAdHop(
  event: Record<string, unknown> | null,
  url: unknown,
  ad: ReturnType<typeof adRoute>,
  source: AdRedirect
): DiscardedAdHop {
  let route: DiscardedAdHop['route'] = ad?.kind ?? 'unusable-url';
  if (!ad && typeof url === 'string' && url.length <= 2048) {
    try {
      const origin = new URL(url).origin;
      route =
        origin === 'https://www.youtube.com'
          ? 'youtube-other'
          : origin === 'https://www.google.com'
            ? 'google-other'
            : 'other';
    } catch {
      // Only retain the fact the URL could not be classified.
    }
  }
  const redirect = record(event?.redirectResponse);
  return {
    route,
    redirectResponsePresent: redirect !== null,
    redirectStatus: boundedStatus(redirect?.status),
    previousWasSource: adRoute(redirect?.url)?.sha === source.source,
    frameMatches: event?.frameId === source.frameId,
    loaderMatches: event?.loaderId === source.loaderId,
    campaignMatches: ad ? ad.campaign === source.campaign : null,
    destinationSha256: ad?.kind === 'destination' ? ad.sha : null,
    requestUrlSha256: boundedHttpsUrlSha256(url),
    previousUrlSha256: boundedHttpsUrlSha256(redirect?.url),
  };
}

function adHopRejection(source: AdRedirect, hop: DiscardedAdHop) {
  if (hop.route === 'unusable-url') return 'unusable-url';
  if (source.destination) return 'hop-after-accepted-destination';
  if (!hop.redirectResponsePresent) return 'missing-redirect-response';
  if (hop.route !== 'destination') return 'outside-destination-route';
  if (!hop.campaignMatches) return 'campaign-mismatch';
  if (hop.redirectStatus !== 302) return 'status-mismatch';
  if (!hop.previousWasSource) return 'source-url-mismatch';
  if (!hop.frameMatches || !hop.loaderMatches) return 'frame-or-loader-mismatch';
  return null;
}

function adCorsMessage(text: string): AdCorsMessage | null {
  const match =
    /^Access to fetch at '([^']+)' \(redirected from '([^']+)'\) from origin 'https:\/\/www\.youtube\.com\/?' has been blocked by CORS policy: No 'Access-Control-Allow-Origin' header is present on the requested resource\.$/u.exec(
      text
    );
  if (!match) return null;
  const destination = adRoute(match[1]);
  const source = adRoute(match[2]);
  return source?.kind === 'source' &&
    destination?.kind === 'destination' &&
    source.campaign === destination.campaign
    ? { source: source.sha, destination: destination.sha }
    : null;
}

// The same committed watch and two caller locations were observed with and without Overlay.
const replayHostWatchSha = '97eb6e134d82e9723154e7e5f739a6e169a71638d7a9235f33d93623873286e5';
const replayHostScriptSha = 'd72048e77889067b8badf9ed22c48198536acb5222c0f02973ad322da9f57bbc';
const replayHostCallerLocations = [
  [1440, 384],
  [4714, 354],
] as const;

type ReplayHostPair = AdCorsMessage & { watch: string };
type ReplayConsoleIdentity = {
  destination: string;
  source?: string;
};
export function observeReplayConsoleIdentity(
  text: string,
  location: string,
  fromWorker: boolean
): ReplayConsoleIdentity | null {
  if (fromWorker || text.length > 4096) return null;
  const cors = adCorsMessage(text);
  if (cors) return boundedHttpsUrlSha256(location) === replayHostWatchSha ? cors : null;
  if (text !== 'Failed to load resource: net::ERR_FAILED') return null;
  const url = adRoute(location);
  return url?.kind === 'destination' ? { destination: url.sha } : null;
}

export function matchReplayHostConsoleRows(
  entries: ReadonlyArray<{
    replayIdentity: ReturnType<typeof observeReplayConsoleIdentity>;
    currentDocumentSha256: string | null;
    navigation: string;
    sourcePhase: string | undefined;
  }>,
  pair: ReplayHostPair | null,
  overflow: number
): number[] {
  if (!pair || overflow !== 0) return [];
  const cors: number[] = [];
  const resource: number[] = [];
  entries.forEach((entry, index) => {
    const identity = entry.replayIdentity;
    if (!identity || identity.destination !== pair.destination) return;
    if (identity.source === pair.source) cors.push(index);
    if (identity.source === undefined) resource.push(index);
  });
  if (cors.length !== 1 || resource.length !== 1) return [];
  const indexes = [...cors, ...resource];
  return indexes.every((index) => {
    const entry = entries[index];
    return (
      entry?.currentDocumentSha256 === pair.watch &&
      entry.navigation === 'next-watch' &&
      entry.sourcePhase === 'navigation-transition'
    );
  })
    ? indexes
    : [];
}

/** Enable this dated witness only for the prepared public Replay-to-Live pair. */
export function isObservedReplayHostTransition(initial: string, next: string): boolean {
  return (
    initial === 'https://www.youtube.com/watch?v=k0ILMhbWHNQ' &&
    next === 'https://www.youtube.com/watch?v=4xDzrJKXOOY'
  );
}

function unknownHeader(): HeaderEvidence {
  return { presence: 'unknown', bytes: null, sha256: null, source: null, ownedOriginMention: null };
}

/** A deliberately narrow origin-list parser: unfamiliar policy syntax stays unknown. */
function originMention(value: string, extensionId: string): boolean | null {
  const tokens = value.split(/[\s,]+/u).filter(Boolean);
  if (tokens.length === 0 || tokens.length > 32) return null;
  for (const token of tokens) {
    if (!/^[a-z][a-z0-9+.-]*:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?\/?$/iu.test(token)) return null;
  }
  return tokens.some(
    (token) => token.toLowerCase().replace(/\/$/u, '') === `chrome-extension://${extensionId}`
  );
}

function policyHeaders(
  headers: unknown,
  extensionId: string
): Record<PolicyName, HeaderEvidence> | null {
  const values = record(headers);
  if (!values || Object.keys(values).length > 256) return null;
  const result = Object.fromEntries(POLICY_NAMES.map((name) => [name, unknownHeader()])) as Record<
    PolicyName,
    HeaderEvidence
  >;
  for (const name of POLICY_NAMES) {
    const matches = Object.entries(values).filter(([key]) => key.toLowerCase() === name);
    if (matches.length === 0) {
      result[name] = {
        presence: 'absent',
        bytes: null,
        sha256: null,
        source: 'Network.responseReceivedExtraInfo',
        ownedOriginMention: null,
      };
      continue;
    }
    if (matches.length !== 1 || typeof matches[0]?.[1] !== 'string') continue;
    const raw = matches[0][1];
    if (
      Buffer.byteLength(raw) > MAX_HEADER_BYTES ||
      [...raw].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
    )
      continue;
    result[name] = {
      presence: 'present',
      bytes: Buffer.byteLength(raw),
      sha256: digest(raw),
      source: 'Network.responseReceivedExtraInfo',
      ownedOriginMention: name === 'reporting-endpoints' ? null : originMention(raw, extensionId),
    };
  }
  return result;
}

function within<T>(
  promise: Promise<T>,
  milliseconds: number
): Promise<{ ok: true; value: T } | { ok: false }> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ ok: false }), Math.max(0, milliseconds));
    void promise.then(
      (value) => {
        clearTimeout(timer);
        resolve({ ok: true, value });
      },
      () => {
        clearTimeout(timer);
        resolve({ ok: false });
      }
    );
  });
}

export async function beginChromiumNetworkDiagnostics(options: Options): Promise<{
  finish: () => Promise<Record<string, unknown> & { replayHostPair: ReplayHostPair | null }>;
  observePageAdRequest: (url: string, event: 'request' | 'failed') => void;
}> {
  const requests = new Map<string, RequestEvidence>();
  const warnings: Warning[] = [];
  const commits: Commit[] = [];
  const adRedirects = new Map<string, AdRedirect>();
  const discardedAdTraces = new Map<string, DiscardedAdTrace>();
  const adCorsMessages: ObservedAdCorsMessage[] = [];
  const replayScripts = new Map<string, { url: string; commit: Commit }>();
  let replayDebuggerReady = false;
  let replayScriptOverflow = false;
  let watchCommitOverflow = false;
  const replaySourceObservations = new Map<string, number>();
  let replaySourceOverflow = false;
  const onReplayScript = (payload: unknown) => {
    if (!active) return;
    const event = record(payload);
    const id = boundedId(event?.scriptId);
    if (!id) return;
    replayScripts.delete(id);
    if (
      replayScriptOverflow ||
      !currentWatchCommit ||
      currentWatchCommit.watchSha !== replayHostWatchSha ||
      record(event?.executionContextAuxData)?.frameId !== currentWatchCommit.frameId ||
      event?.hash !== replayHostScriptSha ||
      event.hasSourceURL !== false ||
      event.isLiveEdit === true ||
      typeof event.url !== 'string' ||
      event.url.length > 2048 ||
      !/^https:\/\/www\.youtube\.com\/s\/(?:player|desktop)\/[A-Za-z0-9_./-]+\.js$/u.test(event.url)
    )
      return;
    if (replayScripts.size >= 128) {
      replayScriptOverflow = true;
      replayScripts.clear();
      return;
    }
    replayScripts.set(id, { url: event.url, commit: currentWatchCommit });
  };
  const hasReplayHostCaller = (event: Record<string, unknown> | null) => {
    if (
      !replayDebuggerReady ||
      replayScriptOverflow ||
      !currentWatchCommit ||
      event?.frameId !== currentWatchCommit.frameId ||
      event.loaderId !== currentWatchCommit.loaderId
    )
      return false;
    const initiator = record(event.initiator);
    const frames = record(initiator?.stack)?.callFrames;
    if (initiator?.type !== 'script' || !Array.isArray(frames) || frames.length < 2) return false;
    const first = record(frames[0]);
    const id = boundedId(first?.scriptId);
    const script = id ? replayScripts.get(id) : undefined;
    return (
      script?.commit === currentWatchCommit &&
      replayHostCallerLocations.every(([line, column], index) => {
        const frame = record(frames[index]);
        return (
          frame?.scriptId === id &&
          frame.url === script.url &&
          frame.lineNumber === line &&
          frame.columnNumber === column
        );
      })
    );
  };
  const pageAdObservation = {
    sourceRequests: 0,
    destinationRequests: 0,
    sourceFailures: 0,
    destinationFailures: 0,
  };
  const adObservation = {
    cdpSourceRequests: 0,
    cdpDestinationRequests: 0,
    rejectedRequestUrl: 0,
    rejectedRequestId: 0,
    sourceMissingFrame: 0,
    sourceMissingLoader: 0,
    sourceAlreadyRedirected: 0,
    sourceAdmitted: 0,
    destinationWithoutSource: 0,
    trackedRedirectRejected: 0,
    trackedRedirectFollowed: 0,
    cdpCorsLogHint: 0,
    cdpCorsOversizeHint: 0,
    cdpCorsLogAccepted: 0,
    cdpResourceErrorHint: 0,
    cdpAdLogWithWorkerId: 0,
  };
  const bump = (key: keyof typeof adObservation) => {
    adObservation[key] = Math.min(65_535, adObservation[key] + 1);
  };
  let requestOverflow = 0;
  let warningOverflow = 0;
  let adRedirectOverflow = 0;
  let discardedAdTraceOverflow = 0;
  let adCorsMessageOverflow = 0;
  let eventOrder = 0;
  let currentWatchCommit: Commit | null = null;
  let active = true;
  let finished = false;
  let state: 'ready' | 'unavailable' = 'unavailable';
  let session: Session | null = null;
  const listeners: Array<[string, (payload: unknown) => void]> = [];
  const listen = (event: string, listener: (payload: unknown) => void) => {
    session?.on(event, listener);
    listeners.push([event, listener]);
  };
  const discardAdEntry = (
    id: string,
    source: AdRedirect,
    hop: DiscardedAdHop,
    rejectionReason: DiscardedAdTrace['rejectionReason']
  ) => {
    adRedirects.delete(id);
    bump('trackedRedirectRejected');
    if (discardedAdTraces.has(id)) return;
    if (discardedAdTraces.size >= MAX_AD_REQUESTS) {
      discardedAdTraceOverflow = Math.min(65_535, discardedAdTraceOverflow + 1);
      return;
    }
    discardedAdTraces.set(id, {
      source,
      rejectionReason,
      hops: [hop],
      continuityLost: !hop.redirectResponsePresent,
      omittedHops: 0,
      terminal: null,
      resourceError: null,
      resourceErrors: 0,
      replayHostResourceLog: false,
      terminalBeforeLaterHop: false,
      lastHopOrder: eventOrder,
    });
  };
  const noteDiscardedTerminal = (
    id: string,
    outcome: 'finished' | 'missing-allow-origin' | 'other-failure'
  ) => {
    const trace = discardedAdTraces.get(id);
    if (trace) trace.terminal = trace.terminal === null ? outcome : 'multiple';
  };
  const onRequest = (payload: unknown) => {
    if (!active) return;
    eventOrder++;
    const event = record(payload);
    const request = record(event?.request);
    const id = boundedId(event?.requestId);
    const url = request?.url;
    const hint = adRouteHint(url);
    if (hint) bump(hint === 'source' ? 'cdpSourceRequests' : 'cdpDestinationRequests');
    const ad = hint ? adRoute(url) : null;
    if (hint && !ad) bump('rejectedRequestUrl');
    if (hint && !id) bump('rejectedRequestId');
    if (options.matchReplayHostConsole && ad?.kind === 'source') {
      const count = replaySourceObservations.get(ad.sha);
      if (count === undefined && replaySourceObservations.size >= MAX_AD_REQUESTS) {
        replaySourceOverflow = true;
      } else {
        replaySourceObservations.set(ad.sha, count === undefined ? 1 : 2);
      }
    }
    if (!id) return;
    const discarded = discardedAdTraces.get(id);
    if (discarded) {
      discarded.lastHopOrder = eventOrder;
      discarded.terminalBeforeLaterHop ||=
        discarded.terminal !== null || discarded.resourceErrors > 0;
      if (!discarded.continuityLost && discarded.hops.length < MAX_DISCARDED_AD_HOPS) {
        const hop = discardedAdHop(event, url, ad, discarded.source);
        discarded.hops.push(hop);
        discarded.continuityLost = !hop.redirectResponsePresent;
      } else {
        discarded.omittedHops = Math.min(65_535, discarded.omittedHops + 1);
        discarded.continuityLost ||= record(event?.redirectResponse) === null;
      }
    }
    const adEntry = adRedirects.get(id);
    if (typeof url !== 'string' || url.length > 2048) {
      if (adEntry)
        discardAdEntry(id, adEntry, discardedAdHop(event, url, ad, adEntry), 'unusable-url');
      return;
    }
    if (adEntry) {
      const hop = discardedAdHop(event, url, ad, adEntry);
      const rejection = adHopRejection(adEntry, hop);
      if (rejection) {
        discardAdEntry(id, adEntry, hop, rejection);
      } else {
        adEntry.destination = hop.destinationSha256;
        bump('trackedRedirectFollowed');
      }
    } else if (ad?.kind === 'destination') {
      bump('destinationWithoutSource');
    } else if (ad?.kind === 'source') {
      const frameId = boundedId(event?.frameId);
      const loaderId = boundedId(event?.loaderId);
      if (!frameId) bump('sourceMissingFrame');
      if (!loaderId) bump('sourceMissingLoader');
      if (event?.redirectResponse !== undefined) bump('sourceAlreadyRedirected');
      if (frameId && loaderId && event?.redirectResponse === undefined) {
        if (adRedirects.size >= MAX_AD_REQUESTS) {
          adRedirectOverflow = Math.min(65_535, adRedirectOverflow + 1);
        } else {
          bump('sourceAdmitted');
          adRedirects.set(id, {
            campaign: ad.campaign,
            source: ad.sha,
            frameId,
            loaderId,
            destination: null,
            extraInfoCount: 0,
            advertisedDestination: null,
            replayHostCaller: hasReplayHostCaller(event),
            missingAllowOrigin: false,
            resourceError: null,
          });
        }
      }
    }
    const identity = options.classifyUrl(url);
    const previous = requests.get(id);
    if (!identity.ownedResourcePath && !identity.watchDocumentSha256) {
      if (previous) {
        previous.path = null;
        previous.watchSha = null;
        previous.redirectCount = Math.min(255, previous.redirectCount + 1);
        previous.policy = null;
      }
      return;
    }
    if (!previous && requests.size >= MAX_REQUESTS) {
      requestOverflow = Math.min(65_535, requestOverflow + 1);
      return;
    }
    const redirected = previous !== undefined || event?.redirectResponse !== undefined;
    requests.set(id, {
      id,
      path: identity.ownedResourcePath,
      watchSha: identity.watchDocumentSha256,
      frameId: boundedId(event?.frameId),
      loaderId: boundedId(event?.loaderId),
      redirectCount: redirected ? Math.min(255, (previous?.redirectCount ?? 0) + 1) : 0,
      responseStatus: null,
      responseHasExtraInfo: null,
      extraStatus: null,
      extraInfoCount: 0,
      policy: null,
      finished: false,
      failed: false,
      blockedReason: null,
    });
  };
  const onResponse = (payload: unknown) => {
    if (!active) return;
    const event = record(payload);
    const entry = requests.get(boundedId(event?.requestId) ?? '');
    if (!entry) return;
    const response = record(event?.response);
    entry.responseStatus = boundedStatus(response?.status);
    entry.responseHasExtraInfo =
      typeof event?.hasExtraInfo === 'boolean' ? event.hasExtraInfo : null;
    // A different response loader cannot establish the request's document identity.
    if (boundedId(event?.loaderId) !== entry.loaderId) entry.loaderId = null;
  };
  const onExtraInfo = (payload: unknown) => {
    if (!active) return;
    const event = record(payload);
    const ad = adRedirects.get(boundedId(event?.requestId) ?? '');
    if (ad) {
      ad.extraInfoCount = Math.min(255, ad.extraInfoCount + 1);
      const headers = record(event?.headers);
      if (ad.extraInfoCount === 1 && event?.statusCode === 302 && headers) {
        const names = Object.keys(headers);
        const locations = names.filter((key) => key.toLowerCase() === 'location');
        const target = locations.length === 1 ? adRoute(headers[locations[0] ?? '']) : null;
        if (
          names.length <= 256 &&
          !names.some((key) => key.toLowerCase() === 'access-control-allow-origin') &&
          target?.kind === 'destination' &&
          target.campaign === ad.campaign
        ) {
          ad.advertisedDestination = target.sha;
        }
      }
    }
    const entry = requests.get(boundedId(event?.requestId) ?? '');
    if (!entry || !entry.watchSha) return;
    entry.extraInfoCount = Math.min(255, entry.extraInfoCount + 1);
    entry.extraStatus = boundedStatus(event?.statusCode);
    // CDP extra-info events have no redirect-hop index. Multiple or redirected hops
    // cannot prove which policy headers belong to the committed response.
    entry.policy =
      entry.extraInfoCount === 1 && entry.redirectCount === 0
        ? policyHeaders(event?.headers, options.extensionId)
        : null;
  };
  const onFinished = (payload: unknown) => {
    if (!active) return;
    const event = record(payload);
    const id = boundedId(event?.requestId) ?? '';
    noteDiscardedTerminal(id, 'finished');
    const entry = requests.get(id);
    if (entry) entry.finished = true;
  };
  const onFailed = (payload: unknown) => {
    if (!active) return;
    const event = record(payload);
    const id = boundedId(event?.requestId) ?? '';
    const missingAllowOrigin =
      record(event?.corsErrorStatus)?.corsError === 'MissingAllowOriginHeader' &&
      event?.errorText === 'net::ERR_FAILED';
    const ad = adRedirects.get(id);
    if (ad) ad.missingAllowOrigin = missingAllowOrigin;
    noteDiscardedTerminal(id, missingAllowOrigin ? 'missing-allow-origin' : 'other-failure');
    const entry = requests.get(id);
    if (!entry) return;
    entry.failed = true;
    const reason = event?.blockedReason;
    entry.blockedReason =
      typeof reason === 'string' && /^[a-z0-9-]{1,60}$/u.test(reason) ? reason : null;
  };
  const onFrame = (payload: unknown) => {
    if (!active) return;
    const frame = record(record(payload)?.frame);
    if (!frame || frame.parentId !== undefined) return;
    currentWatchCommit = null;
    const frameId = boundedId(frame.id);
    const loaderId = boundedId(frame.loaderId);
    const identity =
      typeof frame.url === 'string' && frame.url.length <= 2048
        ? options.classifyUrl(frame.url)
        : null;
    if (!frameId || !loaderId || !identity?.watchDocumentSha256) return;
    currentWatchCommit = { frameId, loaderId, watchSha: identity.watchDocumentSha256 };
    commits.push(currentWatchCommit);
    if (commits.length > MAX_COMMITS) {
      watchCommitOverflow = true;
      commits.shift();
    }
  };
  const onLog = (payload: unknown) => {
    if (!active) return;
    eventOrder++;
    const entry = record(record(payload)?.entry);
    if (typeof entry?.text !== 'string') return;
    if (entry.text.length > 4096) {
      if (
        entry.level === 'error' &&
        entry.text.startsWith("Access to fetch at 'https://www.google.com/pagead/1p-user-list/")
      )
        bump('cdpCorsOversizeHint');
      return;
    }
    const corsLogHint =
      entry.level === 'error' &&
      entry.text.includes('/measurement/follow_on/') &&
      entry.text.includes('/pagead/1p-user-list/');
    if (corsLogHint) bump('cdpCorsLogHint');
    if (
      entry.source === 'javascript' &&
      entry.level === 'error' &&
      entry.networkRequestId === undefined
    ) {
      const message = adCorsMessage(entry.text);
      if (message) {
        bump('cdpCorsLogAccepted');
        if (adCorsMessages.length < MAX_AD_REQUESTS) {
          adCorsMessages.push({
            ...message,
            order: eventOrder,
            commit: currentWatchCommit,
            replayHostDocumentLog:
              entry.workerId === undefined &&
              boundedHttpsUrlSha256(entry.url) === replayHostWatchSha,
          });
        } else adCorsMessageOverflow = Math.min(65_535, adCorsMessageOverflow + 1);
      }
    }
    const id = boundedId(entry.networkRequestId) ?? '';
    const resourceError =
      entry.level === 'error' && entry.text === 'Failed to load resource: net::ERR_FAILED';
    const resourceHint = resourceError && adRouteHint(entry.url);
    if (resourceHint) bump('cdpResourceErrorHint');
    if ((corsLogHint || resourceHint) && boundedId(entry.workerId)) bump('cdpAdLogWithWorkerId');
    if (resourceError && entry.source === 'network') {
      const ad = adRedirects.get(id);
      const discarded = discardedAdTraces.get(id);
      if (ad || discarded) {
        const route = adRoute(entry.url);
        if (ad) ad.resourceError = route?.sha ?? null;
        if (discarded) {
          discarded.resourceError = route?.kind === 'destination' ? route.sha : null;
          discarded.resourceErrors = Math.min(65_535, discarded.resourceErrors + 1);
          discarded.replayHostResourceLog =
            entry.workerId === undefined &&
            currentWatchCommit?.frameId === discarded.source.frameId &&
            currentWatchCommit.loaderId === discarded.source.loaderId;
        }
      }
    }
    const warning = options.classifyWarning(entry.text);
    if (!warning.ownedResourcePath) return;
    if (warnings.length >= MAX_WARNINGS) {
      warningOverflow = Math.min(65_535, warningOverflow + 1);
      return;
    }
    warnings.push({
      path: warning.ownedResourcePath,
      reportedWatchSha: warning.reportedFrameDocumentSha256,
      requestId: boundedId(entry.networkRequestId),
    });
  };
  const started = Date.now();
  let created: Promise<Session>;
  try {
    created = options.createSession();
  } catch {
    created = Promise.reject(new Error('CDP session unavailable'));
  }
  const creation = await within(created, SETUP_MS);
  if (creation.ok) {
    session = creation.value;
    try {
      listen('Log.entryAdded', onLog);
      listen('Network.requestWillBeSent', onRequest);
      listen('Network.responseReceived', onResponse);
      listen('Network.responseReceivedExtraInfo', onExtraInfo);
      listen('Network.loadingFailed', onFailed);
      listen('Network.loadingFinished', onFinished);
      listen('Page.frameNavigated', onFrame);
      const enabled = await within(
        Promise.all([
          session.send('Log.enable'),
          session.send('Network.enable'),
          session.send('Page.enable'),
        ]),
        SETUP_MS - (Date.now() - started)
      );
      state = enabled.ok ? 'ready' : 'unavailable';
      const remaining = SETUP_MS - (Date.now() - started);
      if (state === 'ready' && options.matchReplayHostConsole && remaining > 0) {
        listen('Debugger.scriptParsed', onReplayScript);
        replayDebuggerReady = (await within(session.send('Debugger.enable'), remaining)).ok;
      }
    } catch {
      state = 'unavailable';
    }
  } else {
    void created.then(
      (late) => late.detach().catch(() => {}),
      () => {}
    );
  }
  if (state !== 'ready') {
    active = false;
    requests.clear();
    warnings.length = 0;
    commits.length = 0;
    adRedirects.clear();
    discardedAdTraces.clear();
    adCorsMessages.length = 0;
  }
  return {
    observePageAdRequest: (url, event) => {
      if (finished) return;
      const hint = adRouteHint(url);
      if (!hint) return;
      const key: keyof typeof pageAdObservation =
        event === 'request' ? `${hint}Requests` : `${hint}Failures`;
      pageAdObservation[key] = Math.min(65_535, pageAdObservation[key] + 1);
    },
    finish: async () => {
      active = false;
      finished = true;
      for (const [event, listener] of listeners) {
        try {
          session?.off(event, listener);
        } catch {
          /* Closed page or CDP session. */
        }
      }
      let detached: Awaited<ReturnType<typeof within<void>>> | null = null;
      if (session) {
        try {
          detached = await within(session.detach(), CLEANUP_MS);
        } catch {
          detached = { ok: false };
        }
      }
      const committedDocuments = commits.map((commit) => {
        const matches = [...requests.values()].filter(
          (item) =>
            item.watchSha === commit.watchSha &&
            item.frameId === commit.frameId &&
            item.loaderId === commit.loaderId
        );
        const exact = matches.length === 1 ? matches[0] : null;
        const complete =
          exact?.policy &&
          exact.extraInfoCount === 1 &&
          exact.redirectCount === 0 &&
          exact.responseStatus !== null &&
          exact.extraStatus === exact.responseStatus &&
          exact.responseHasExtraInfo === true;
        return {
          watchDocumentSha256: commit.watchSha,
          frameIdSha256: digest(commit.frameId),
          loaderIdSha256: digest(commit.loaderId),
          requestIdSha256: exact ? digest(exact.id) : null,
          responseStatus: exact?.responseStatus ?? null,
          headerCompleteness: complete ? 'complete-actual' : 'unknown',
          policy: complete
            ? exact.policy
            : Object.fromEntries(POLICY_NAMES.map((name) => [name, unknownHeader()])),
        };
      });
      const replayHostPairs: ReplayHostPair[] = [];
      const diagnostics = {
        status: state,
        cleanup: detached === null ? 'no-session' : detached.ok ? 'detached' : 'unverified',
        requestOverflow,
        warningOverflow,
        adRedirectOverflow,
        discardedAdTraceOverflow,
        adCorsMessageOverflow,
        adObservation: state === 'ready' ? adObservation : null,
        pageAdObservation,
        discardedAdTraces: [...discardedAdTraces].map(([id, trace]) => {
          const watchDocumentSha256 =
            commits.find(
              (commit) =>
                commit.frameId === trace.source.frameId && commit.loaderId === trace.source.loaderId
            )?.watchSha ?? null;
          const finalHop = trace.hops.at(-1);
          const destination = finalHop?.destinationSha256 ?? null;
          const resourceErrorLinked =
            destination !== null &&
            trace.resourceErrors === 1 &&
            trace.resourceError === destination;
          const matchedCorsRecords =
            destination === null
              ? []
              : adCorsMessages.filter(
                  (message) =>
                    message.source === trace.source.source &&
                    message.destination === destination &&
                    message.order > trace.lastHopOrder &&
                    message.commit?.frameId === trace.source.frameId &&
                    message.commit.loaderId === trace.source.loaderId
                );
          const matchingCorsMessages = matchedCorsRecords.length;
          // A same-source attempt with missing hop evidence may own the unkeyed log.
          const sourceTraceCount =
            [...adRedirects.values()].filter((ad) => ad.source === trace.source.source).length +
            [...discardedAdTraces.values()].filter(
              (candidate) => candidate.source.source === trace.source.source
            ).length;
          const diagnostic = {
            requestIdSha256: digest(id),
            sourceUrlSha256: trace.source.source,
            rejectionReason: trace.rejectionReason,
            watchDocumentSha256,
            hops: trace.hops.map(
              ({ requestUrlSha256: _request, previousUrlSha256: _previous, ...hop }) => hop
            ),
            continuityLost: trace.continuityLost,
            omittedHops: trace.omittedHops,
            terminal: trace.terminal,
            terminalBeforeLaterHop: trace.terminalBeforeLaterHop,
            resourceErrorLinked,
            matchingCorsMessages,
            uniqueObservedTerminalPair:
              watchDocumentSha256 !== null &&
              trace.terminal === 'missing-allow-origin' &&
              resourceErrorLinked &&
              matchingCorsMessages === 1 &&
              sourceTraceCount === 1 &&
              !trace.terminalBeforeLaterHop &&
              !trace.continuityLost &&
              trace.omittedHops === 0 &&
              adRedirectOverflow === 0 &&
              discardedAdTraceOverflow === 0 &&
              adCorsMessageOverflow === 0 &&
              trace.source.destination === null &&
              trace.hops[0]?.previousWasSource === true &&
              finalHop?.campaignMatches === true &&
              trace.hops.every(
                (hop) => hop.frameMatches && hop.loaderMatches && hop.redirectStatus === 302
              ),
          };
          const [firstHop, nextHop] = trace.hops;
          if (
            diagnostic.uniqueObservedTerminalPair &&
            trace.source.replayHostCaller &&
            !replayScriptOverflow &&
            !watchCommitOverflow &&
            !replaySourceOverflow &&
            replaySourceObservations.get(trace.source.source) === 1 &&
            trace.replayHostResourceLog &&
            matchedCorsRecords[0]?.replayHostDocumentLog &&
            watchDocumentSha256 === replayHostWatchSha &&
            commits.filter((commit) => commit.watchSha === replayHostWatchSha).length === 1 &&
            trace.hops.length === 2 &&
            trace.rejectionReason === 'outside-destination-route' &&
            firstHop?.route === 'other' &&
            nextHop?.route === 'destination' &&
            firstHop.requestUrlSha256 !== null &&
            firstHop.requestUrlSha256 === nextHop.previousUrlSha256 &&
            destination !== null
          ) {
            replayHostPairs.push({
              source: trace.source.source,
              destination,
              watch: watchDocumentSha256,
            });
          }
          return diagnostic;
        }),
        adRedirects: [...adRedirects].map(([id, ad]) => {
          const commit = commits.find(
            (item) => item.frameId === ad.frameId && item.loaderId === ad.loaderId
          );
          const followed = ad.destination !== null;
          const blockedAt302 =
            !followed &&
            ad.extraInfoCount === 1 &&
            ad.advertisedDestination !== null &&
            ad.missingAllowOrigin;
          const sameUrlPair = (candidate: { source: string; destination: string | null }) =>
            candidate.source === ad.source && candidate.destination === ad.destination;
          const resourceErrorLinked = ad.resourceError === (ad.destination ?? ad.source);
          return {
            requestIdSha256: digest(id),
            sourceUrlSha256: ad.source,
            destinationUrlSha256:
              ad.destination ?? (blockedAt302 ? ad.advertisedDestination : null),
            watchDocumentSha256: commit?.watchSha ?? null,
            frameIdSha256: digest(ad.frameId),
            loaderIdSha256: digest(ad.loaderId),
            redirect: followed ? 'followed' : blockedAt302 ? 'blocked-at-302' : 'unconfirmed',
            missingAllowOrigin: ad.missingAllowOrigin,
            resourceErrorLinked,
            uniqueCorsConsoleUrlPair:
              followed &&
              commit !== undefined &&
              ad.missingAllowOrigin &&
              resourceErrorLinked &&
              adRedirectOverflow === 0 &&
              adCorsMessageOverflow === 0 &&
              adCorsMessages.filter(sameUrlPair).length === 1 &&
              [...adRedirects.values()].filter(sameUrlPair).length === 1,
          };
        }),
        committedDocuments,
        requests: [...requests.values()].map((item) => ({
          requestIdSha256: digest(item.id),
          ownedResourcePath: item.path,
          watchDocumentSha256: item.watchSha,
          frameIdSha256: item.frameId ? digest(item.frameId) : null,
          loaderIdSha256: item.loaderId ? digest(item.loaderId) : null,
          redirectCount: item.redirectCount,
          responseStatus: item.responseStatus,
          responseHasExtraInfo: item.responseHasExtraInfo,
          extraInfoCount: item.extraInfoCount,
          outcome: item.failed ? 'failed' : item.finished ? 'finished' : 'unknown',
          blockedReason: item.blockedReason,
        })),
        warnings: warnings.map((warning) => {
          const linked = warning.requestId ? requests.get(warning.requestId) : null;
          const matching = linked?.path === warning.path ? linked : null;
          const committedMainFrame =
            matching && matching.redirectCount === 0 && warning.reportedWatchSha
              ? commits.some(
                  (commit) =>
                    commit.watchSha === warning.reportedWatchSha &&
                    commit.frameId === matching.frameId &&
                    commit.loaderId === matching.loaderId
                )
              : null;
          return {
            ownedResourcePath: warning.path,
            reportedFrameDocumentSha256: warning.reportedWatchSha,
            networkRequestIdPresent: warning.requestId !== null,
            requestIdSha256: warning.requestId ? digest(warning.requestId) : null,
            join: !warning.requestId
              ? 'unknown'
              : !matching || matching.redirectCount > 0
                ? 'unknown'
                : matching.failed
                  ? 'linked-failure'
                  : matching.finished &&
                      matching.responseStatus !== null &&
                      matching.responseStatus >= 200 &&
                      matching.responseStatus < 300
                    ? 'linked-success'
                    : 'linked-incomplete',
            committedMainFrame,
          };
        }),
      };
      return {
        ...diagnostics,
        replayHostPair:
          state === 'ready' && detached?.ok && replayHostPairs.length === 1
            ? (replayHostPairs[0] ?? null)
            : null,
      };
    },
  };
}
