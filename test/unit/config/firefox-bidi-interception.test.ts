// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { describe, expect, it, vi } from 'vite-plus/test';

import {
  FirefoxBidiCommandTimeout,
  FirefoxBidiProtocolError,
} from '../../../validation/windows/firefox-bidi.ts';
import { respondToFirefoxMockRequest } from '../../e2e/fixtures/firefox-bidi';

const mock = { watchHtml: '<title>Watch</title>', nonWatchHtml: '<title>Other</title>' };
const mockUrl = 'https://www.youtube.com/unused';

describe('Firefox fixture request interception', () => {
  it.each([
    [mockUrl, 'network.provideResponse'],
    ['http://127.0.0.1:12345/', 'network.continueRequest'],
  ])(
    'keeps handling requests after Firefox retires the blocked request for %s',
    async (url, method) => {
      const command = vi
        .fn()
        .mockRejectedValueOnce(
          new FirefoxBidiProtocolError(
            'no such request',
            'Blocked request with id cancelled not found'
          )
        )
        .mockResolvedValueOnce({});
      await respondToFirefoxMockRequest(
        { command },
        { request: { request: 'cancelled', url } },
        mock
      );
      await respondToFirefoxMockRequest({ command }, { request: { request: 'active', url } }, mock);
      expect(command).toHaveBeenNthCalledWith(
        1,
        method,
        expect.objectContaining({ request: 'cancelled' })
      );
      expect(command).toHaveBeenNthCalledWith(
        2,
        method,
        expect.objectContaining({ request: 'active' })
      );
    }
  );

  it.each([
    new FirefoxBidiProtocolError('no such request', 'Blocked request with id different not found'),
    new FirefoxBidiProtocolError('invalid argument', 'Expected "header" to be an object'),
    new FirefoxBidiCommandTimeout('network.provideResponse', 1, 15_000),
  ])('propagates unrelated protocol failures unchanged: %s', async (failure) => {
    const command = vi.fn().mockRejectedValueOnce(failure);
    await expect(
      respondToFirefoxMockRequest(
        { command },
        { request: { request: 'active', url: mockUrl } },
        mock
      )
    ).rejects.toBe(failure);
  });
});
