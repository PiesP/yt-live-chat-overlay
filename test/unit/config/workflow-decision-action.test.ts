import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vite-plus/test';

const action = resolve(import.meta.dirname, '../../../.github/actions/workflow-decision');
const entry = resolve(action, 'index.mjs');
const events = ['pull_request', 'merge_group', 'push', 'schedule', 'workflow_dispatch'] as const;

function invoke(decision: string | undefined, env: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, [entry], {
    cwd: tmpdir(),
    encoding: 'utf8',
    env: { WORKFLOW_DECISION: decision, ...env },
  });
}

function osvResults(event: (typeof events)[number]): NodeJS.ProcessEnv {
  return {
    EVENT_NAME: event,
    CHANGES_RESULT: 'success',
    PIN_METADATA_RESULT: 'success',
    OSV_SCOPE: 'false',
    OSV_PR_RESULT: event === 'pull_request' ? 'success' : 'skipped',
    OSV_FULL_RESULT: event === 'pull_request' ? 'skipped' : 'success',
  };
}

function securityResults(event: (typeof events)[number]): NodeJS.ProcessEnv {
  return {
    ...osvResults(event),
    PINNED_TOOLS_RESULT:
      event === 'pull_request' || event === 'merge_group' ? 'skipped' : 'success',
    CODEQL_RESULT: 'success',
    SEMGREP_RESULT: 'success',
    SEMGREP_SCOPE: 'true',
    CODEQL_ACTIONS_SCOPE: 'false',
    CODEQL_JAVASCRIPT_SCOPE: 'true',
    PINNED_TOOLS_SCOPE: 'false',
  };
}

describe('repository-owned workflow decision action', () => {
  it('declares the native Node 24 entrypoint', () => {
    const metadata = readFileSync(resolve(action, 'action.yaml'), 'utf8');
    expect(metadata).toContain('using: node24');
    expect(metadata).toContain('main: index.mjs');
  });

  it.each(events)('accepts event-selected results and exact classifiers for %s', (event) => {
    const osv = invoke('osv', osvResults(event));
    const security = invoke('security', securityResults(event));
    for (const result of [osv, security]) {
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toBe('');
      expect(result.stdout).toBe('');
    }
  });

  it.each([
    ['CHANGES_RESULT', 'Success'],
    ['PIN_METADATA_RESULT', 'failure'],
    ['OSV_SCOPE', 'FALSE'],
    ['OSV_SCOPE', undefined],
    ['OSV_PR_RESULT', 'skipped'],
    ['OSV_FULL_RESULT', 'success'],
  ] as const)('rejects invalid OSV input %s = %s', (key, value) => {
    const result = invoke('osv', { ...osvResults('pull_request'), [key]: value });
    expect(result.status).toBe(1);
    expect(result.stderr).toBe('');
  });

  it('keeps OSV independent of CodeQL, Semgrep, and freshness results', () => {
    const env = {
      ...securityResults('push'),
      CODEQL_RESULT: 'failure',
      SEMGREP_RESULT: 'cancelled',
      PINNED_TOOLS_RESULT: 'skipped',
    };
    expect(invoke('osv', env).status).toBe(0);
    const security = invoke('security', env);
    expect(security.status).toBe(1);
    expect(security.stderr).toBe(
      'Expected CodeQL to succeed for push, got: failure\n' +
        'Expected Semgrep to succeed for push, got: cancelled\n' +
        'Expected pinned tool freshness to succeed for push, got: skipped\n'
    );
  });

  it.each([
    ['pull_request', 'PINNED_TOOLS_RESULT', 'Unexpected full OSV or freshness result for PR'],
    ['merge_group', 'PINNED_TOOLS_RESULT', 'Unexpected PR OSV or freshness result for merge group'],
    ['push', 'OSV_PR_RESULT', 'Unexpected PR OSV result for push'],
    ['schedule', 'OSV_PR_RESULT', 'Unexpected PR OSV result for schedule'],
    ['workflow_dispatch', 'OSV_PR_RESULT', 'Unexpected PR OSV result for manual run'],
  ] as const)('requires the expected skip for %s', (event, key, diagnostic) => {
    const result = invoke('security', { ...securityResults(event), [key]: 'success' });
    expect(result.status).toBe(1);
    expect(result.stderr).toBe(`${diagnostic}\n`);
  });

  it('rejects absent or malformed classifications and reports the failed selected scan', () => {
    const result = invoke('security', {
      ...securityResults('merge_group'),
      CODEQL_ACTIONS_SCOPE: undefined,
      PINNED_TOOLS_SCOPE: 'True',
      OSV_FULL_RESULT: 'cancelled',
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toBe(
      'Missing or invalid CODEQL_ACTIONS_SCOPE classification: \n' +
        'Missing or invalid PINNED_TOOLS_SCOPE classification: True\n' +
        'Expected OSV full to succeed for merge_group, got: cancelled\n'
    );
  });

  it.each([undefined, '', 'Security'])('rejects unknown or missing decision mode %s', (mode) => {
    const result = invoke(mode, securityResults('push'));
    expect(result.status).toBe(1);
    expect(result.stderr).toBe(`Unsupported workflow decision: ${mode ?? ''}\n`);
  });

  it.each(['osv', 'security'])('rejects unsupported events in %s mode', (mode) => {
    const result = invoke(mode, { ...securityResults('push'), EVENT_NAME: 'Pull_request' });
    const name = mode === 'osv' ? 'OSV' : 'security';
    expect(result.status).toBe(1);
    expect(result.stderr).toBe(`Unsupported ${name} workflow event: Pull_request\n`);
  });

  it('escapes controls and workflow commands before reporting malformed values', () => {
    const value = '\r\n::error::malformed\u2028##[warning]escaped%0a\u001b\u{e0001}';
    const escaped =
      '\\u{d}\\u{a}\\u{3a}\\u{3a}error\\u{3a}\\u{3a}malformed\\u{2028}' +
      '##\\u{5b}warning]escaped\\u{25}0a\\u{1b}\\u{e0001}';
    const result = invoke('security', { ...securityResults('push'), CODEQL_RESULT: value });
    expect(result.status).toBe(1);
    expect(result.stderr).toBe(`Expected CodeQL to succeed for push, got: ${escaped}\n`);
  });
});
