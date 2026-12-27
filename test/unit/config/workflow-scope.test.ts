import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';

import { describe, expect, it } from 'vite-plus/test';

const root = resolve(import.meta.dirname, '../../..');
const classifier = resolve(root, 'scripts/ci/classify-workflow-changes.ts');
const securityWorkflow = readFileSync(resolve(root, '.github/workflows/security.yaml'), 'utf8');
const decisionPath = '.github/actions/workflow-decision';
const decisionAction = `PiesP/yt-live-chat-overlay/${decisionPath}`;
const decisionPin = `${decisionAction}@2e1a728e3055008965ca9ff48ae2656897874cb5`;
const trustPin =
  'PiesP/browser-core/automation/actions/prepare-node-trust@381b4ca733494cf069212cd0d16458389a83c623';
const reviewedBlobs = {
  'action.yaml': '9928fcd6aee75faadd2b16537286c15be84486f9',
  'index.mjs': 'a6d8e3f4974f20c600f176c350f8462629e3ce64',
  'decision.ts': 'fd4c3d4be6c55617ccd9d45259488b66678f9065',
};
const osvResultJobs = {
  CHANGES_RESULT: 'changes',
  PIN_METADATA_RESULT: 'pin-metadata',
  OSV_PR_RESULT: 'osv-scan-pr',
  OSV_FULL_RESULT: 'osv-scan-dispatch',
};
const securityResultJobs = {
  ...osvResultJobs,
  PINNED_TOOLS_RESULT: 'pinned-tools',
  CODEQL_RESULT: 'codeql',
  SEMGREP_RESULT: 'semgrep',
};
const securityScopes = {
  OSV_SCOPE: 'osv',
  SEMGREP_SCOPE: 'semgrep',
  CODEQL_ACTIONS_SCOPE: 'codeql_actions',
  CODEQL_JAVASCRIPT_SCOPE: 'codeql_javascript',
  PINNED_TOOLS_SCOPE: 'pinned_tools',
};
const decisionJobs = {
  osv: {
    job: 'osv-required',
    step: 'Validate event-selected OSV result',
    results: osvResultJobs,
    scopes: { OSV_SCOPE: 'osv' },
  },
  security: {
    job: 'security-decision',
    step: 'Evaluate event-specific security results',
    results: securityResultJobs,
    scopes: securityScopes,
  },
} as const;

function jobSection(workflow: string, job: string): string {
  const section = workflow.match(new RegExp(`  ${job}:\\n[\\s\\S]*?(?=\\n  [a-z][\\w-]*:|$)`))?.[0];
  if (!section) throw new Error(`Workflow job not found: ${job}`);
  return section;
}

function stepSection(job: string, name: string): string {
  const step = job.split(`      - name: ${name}\n`)[1]?.split('\n      - ')[0];
  if (!step) throw new Error(`Missing workflow step: ${name}`);
  return step;
}

function stepCondition(job: string, name: string): string {
  const condition = stepSection(job, name).match(/^\s+if: \$\{\{ (.+) \}\}$/mu)?.[1];
  if (!condition) throw new Error(`Missing step condition: ${name}`);
  return condition;
}

function selectedStep(condition: string, result: string, quality: string, unit: string): boolean {
  return runInNewContext(condition, {
    needs: { changes: { result, outputs: { quality, unit } } },
  }) as boolean;
}

function stepEnv(step: string): Record<string, string> {
  const lines = step.match(/^ {8}env:\n((?:^ {10}.+\n?)+)/m)?.[1];
  if (!lines) throw new Error('Missing step environment');
  const entries = [...lines.matchAll(/^ {10}([A-Z_]+): (.+)$/gm)].map((match) => [
    match[1],
    match[2],
  ]);
  const env = Object.fromEntries(entries) as Record<string, string>;
  expect(Object.keys(env)).toHaveLength(lines.trimEnd().split('\n').length);
  return env;
}

function validateJob(job: string, expectedNeeds: readonly string[]): void {
  expect(job).toContain('    if: ${{ always() }}\n');
  expect(job).toContain('    permissions: {}\n');
  expect(
    job
      .match(/^    needs:\s*\[([^\]]+)\]/m)?.[1]
      ?.split(', ')
      .sort()
  ).toEqual([...expectedNeeds].sort());
}

function resultEnv(jobs: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(jobs).map(([variable, job]) => [variable, `\${{ needs.${job}.result }}`])
  );
}

function runDecision(
  mode: keyof typeof decisionJobs,
  event: string,
  results: Record<string, string> = {}
) {
  const { job, step } = decisionJobs[mode];
  const declaredEnv = stepEnv(stepSection(jobSection(securityWorkflow, job), step));
  const fixture: Record<string, string | undefined> = {
    WORKFLOW_DECISION: declaredEnv.WORKFLOW_DECISION,
    EVENT_NAME: event,
    CHANGES_RESULT: 'success',
    PIN_METADATA_RESULT: 'success',
    PINNED_TOOLS_RESULT: ['push', 'schedule', 'workflow_dispatch'].includes(event)
      ? 'success'
      : 'skipped',
    OSV_PR_RESULT: event === 'pull_request' ? 'success' : 'skipped',
    OSV_FULL_RESULT: event === 'pull_request' ? 'skipped' : 'success',
    CODEQL_RESULT: 'success',
    SEMGREP_RESULT: 'success',
    OSV_SCOPE: 'true',
    SEMGREP_SCOPE: 'true',
    CODEQL_ACTIONS_SCOPE: 'true',
    CODEQL_JAVASCRIPT_SCOPE: 'true',
    PINNED_TOOLS_SCOPE: 'true',
    ...results,
  };
  return spawnSync(process.execPath, [resolve(root, decisionPath, 'index.mjs')], {
    cwd: tmpdir(),
    encoding: 'utf8',
    env: Object.fromEntries(Object.keys(declaredEnv).map((key) => [key, fixture[key]])),
  });
}

function actionBlob(path: string): string {
  const flags = process.platform === 'win32' ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const fd = openSync(path, constants.O_RDONLY | flags);
  try {
    const opened = fstatSync(fd, { bigint: true });
    const entry = lstatSync(path, { bigint: true });
    if (
      !opened.isFile() ||
      !entry.isFile() ||
      opened.ino !== entry.ino ||
      opened.dev !== entry.dev
    ) {
      throw new Error('Expected the opened regular Action file');
    }
    const content = readFileSync(fd);
    return createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex');
  } finally {
    closeSync(fd);
  }
}

function runSummaryReport(script: string): string {
  const directory = mkdtempSync(resolve(tmpdir(), 'security-summary-'));
  const output = resolve(directory, 'report.md');
  try {
    const rendered = spawnSync('bash', ['-c', script], {
      encoding: 'utf8',
      env: {
        ...process.env,
        GITHUB_STEP_SUMMARY: output,
        CHANGES_RESULT: 'success',
        PIN_METADATA_RESULT: 'failure',
        PINNED_TOOLS_RESULT: 'skipped',
        OSV_PR_RESULT: 'cancelled',
        OSV_FULL_RESULT: 'skipped',
        CODEQL_RESULT: 'success',
        SEMGREP_RESULT: 'failure',
      },
    });
    expect(rendered.status, rendered.stderr).toBe(0);
    return readFileSync(output, 'utf8');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

type Scope =
  | 'all'
  | 'quality'
  | 'unit'
  | 'core'
  | 'e2e'
  | 'build'
  | 'osv'
  | 'semgrep'
  | 'codeql_actions'
  | 'codeql_javascript'
  | 'pinned_tools';

function classify(paths: string[]): Record<Scope, boolean> {
  const result = spawnSync(
    process.execPath,
    ['--experimental-strip-types', classifier, '--paths', ...paths],
    {
      cwd: root,
      encoding: 'utf8',
    }
  );

  expect(result.status, result.stderr).toBe(0);
  return Object.fromEntries(
    result.stdout
      .trim()
      .split('\n')
      .map((line) => {
        const [scope, enabled] = line.split('=');
        return [scope, enabled === 'true'];
      })
  ) as Record<Scope, boolean>;
}

function classifyEvent(event: Record<string, string>): Record<Scope, boolean> {
  const result = spawnSync(process.execPath, ['--experimental-strip-types', classifier], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, ...event },
  });

  expect(result.status, result.stderr).toBe(0);
  return Object.fromEntries(
    result.stdout
      .trim()
      .split('\n')
      .map((line) => {
        const [scope, enabled] = line.split('=');
        return [scope, enabled === 'true'];
      })
  ) as Record<Scope, boolean>;
}

describe('workflow change classification', () => {
  it('does not schedule heavy verification for documentation-only changes', () => {
    const scopes = classify(['README.md', 'CHANGELOG.md', 'extension/README.md']);

    expect(scopes).toMatchObject({
      quality: false,
      unit: false,
      core: false,
      e2e: false,
      build: false,
      osv: false,
      semgrep: true,
      codeql_actions: false,
      codeql_javascript: false,
    });
  });

  it('runs product gates for application source without dependency or Actions scans', () => {
    const scopes = classify(['src/app/page-watcher.ts']);

    expect(scopes).toMatchObject({
      quality: true,
      unit: true,
      core: false,
      e2e: true,
      build: true,
      osv: false,
      semgrep: true,
      codeql_actions: false,
      codeql_javascript: true,
    });
  });

  it('treats the shared-core gitlink as relevant to every consumer gate', () => {
    const scopes = classify(['packages/core']);

    expect(scopes).toMatchObject({
      quality: true,
      unit: true,
      core: true,
      e2e: true,
      build: true,
      osv: true,
      semgrep: true,
      codeql_javascript: true,
    });
  });

  it('runs workflow contracts and Actions analysis for workflow changes', () => {
    const scopes = classify(['.github/workflows/ci.yaml']);

    expect(scopes).toMatchObject({
      quality: true,
      unit: true,
      e2e: true,
      build: true,
      osv: false,
      semgrep: true,
      codeql_actions: true,
      pinned_tools: true,
    });
  });

  it.each([
    'workflow-decision/action.yaml',
    'workflow-decision/index.mjs',
    'workflow-decision/decision.ts',
    'validate-semgrep-sarif/index.mjs',
    'validate-semgrep-sarif/validate.ts',
  ])('selects quality, unit, and both CodeQL scopes for the local Action %s', (file) => {
    expect(classify([`.github/actions/${file}`])).toMatchObject({
      quality: true,
      unit: true,
      codeql_actions: true,
      codeql_javascript: true,
    });
  });

  it('routes reviewed scanner metadata changes', () => {
    expect(classify(['scripts/ci/pinned-tools.json'])).toMatchObject({
      osv: true,
      semgrep: true,
      pinned_tools: true,
    });
  });

  it('keeps the product threat model in documentation scope', () => {
    expect(classify(['.github/threat-model.md'])).toMatchObject({
      quality: false,
      unit: false,
      osv: false,
      semgrep: true,
      pinned_tools: false,
    });
  });

  it('runs portable quality and unit checks for Windows validation helpers', () => {
    expect(classify(['validation/windows/live-duration.ts'])).toMatchObject({
      quality: true,
      unit: true,
      e2e: false,
      build: false,
      semgrep: true,
      codeql_javascript: true,
    });
  });

  it('fails closed for unknown paths, manual runs, and unavailable revisions', () => {
    expect(Object.values(classify(['.node-version']))).not.toContain(false);
    expect(Object.values(classify(['new-config.unknown']))).not.toContain(false);
    expect(Object.values(classifyEvent({ EVENT_NAME: 'workflow_dispatch' }))).not.toContain(false);
    expect(
      Object.values(
        classifyEvent({
          EVENT_NAME: 'push',
          BASE_SHA: '1111111111111111111111111111111111111111',
          HEAD_SHA: '2222222222222222222222222222222222222222',
        })
      )
    ).not.toContain(false);
  });
});

describe('workflow scope integration', () => {
  it.each([
    ['src/app/page-watcher.ts', true, true],
    ['test/e2e/specs/overlay.spec.ts', true, false],
    ['README.md', false, false],
  ] as const)('routes %s through the selected quality and unit scopes', (path, quality, unit) => {
    const scopes = classify([path]);
    expect(scopes.quality).toBe(quality);
    expect(scopes.unit).toBe(unit);
    const ci = readFileSync(resolve(root, '.github/workflows/ci.yaml'), 'utf8');
    const qualityJob = jobSection(ci, 'quality');
    const unitJob = jobSection(ci, 'unit');
    const qualityRuns = selectedStep(
      stepCondition(qualityJob, '✅ Run quality gate'),
      'success',
      String(scopes.quality),
      String(scopes.unit)
    );
    const unitFocusedRuns = selectedStep(
      stepCondition(unitJob, '🧪 Run focused CI regression tests'),
      'success',
      String(scopes.quality),
      String(scopes.unit)
    );
    expect(qualityRuns).toBe(quality);
    expect(unitFocusedRuns).toBe(false);
  });

  it.each([
    ['combined', 'success', 'true', 'true', true, false, true],
    ['quality only', 'success', 'true', 'false', true, false, false],
    ['unit only', 'success', 'false', 'true', false, true, true],
    ['unrelated paths', 'success', 'false', 'false', false, false, false],
    ['conservative classifier fallback', 'success', 'true', 'true', true, false, true],
    ['failed classification job', 'failure', '', '', true, false, true],
  ] as const)(
    '%s assigns focused checks to one owner',
    (_label, result, quality, unit, expectedQuality, expectedUnit, expectedCoverage) => {
      const ci = readFileSync(resolve(root, '.github/workflows/ci.yaml'), 'utf8');
      const qualityJob = jobSection(ci, 'quality');
      const unitJob = jobSection(ci, 'unit');
      const qualityRuns = selectedStep(
        stepCondition(qualityJob, '✅ Run quality gate'),
        result,
        quality,
        unit
      );
      const unitFocusedRuns = selectedStep(
        stepCondition(unitJob, '🧪 Run focused CI regression tests'),
        result,
        quality,
        unit
      );
      const coverageRuns = selectedStep(
        stepCondition(unitJob, '🧪 Run unit tests and coverage thresholds'),
        result,
        quality,
        unit
      );
      expect(qualityRuns).toBe(expectedQuality);
      expect(unitFocusedRuns).toBe(expectedUnit);
      expect(coverageRuns).toBe(expectedCoverage);
      expect(Number(qualityRuns) + Number(unitFocusedRuns)).toBeLessThanOrEqual(1);
      expect(qualityJob).toContain('run: vp run quality');
      expect(unitJob).toContain('run: vp run test:ci');
      expect(unitJob).toContain('run: vp run test:cov');
      expect(qualityJob).toContain('name: pr-gate/quality');
      expect(qualityJob).toContain('if: ${{ !cancelled() }}');
      expect(unitJob).toContain('name: pr-gate/unit');
      expect(unitJob).toContain('if: ${{ !cancelled() }}');
      expect(
        selectedStep(stepCondition(qualityJob, 'No relevant changes'), result, quality, unit)
      ).toBe(result === 'success' && quality !== 'true');
      expect(
        selectedStep(stepCondition(unitJob, 'No relevant changes'), result, quality, unit)
      ).toBe(result === 'success' && unit !== 'true');
    }
  );

  it('binds both decision calls to the reviewed Action execution closure', () => {
    expect(readdirSync(resolve(root, decisionPath)).sort()).toEqual(
      Object.keys(reviewedBlobs).sort()
    );
    for (const [file, expected] of Object.entries(reviewedBlobs)) {
      expect(actionBlob(resolve(root, decisionPath, file))).toBe(expected);
    }
    for (const parent of ['.github', '.github/actions', decisionPath]) {
      expect(existsSync(resolve(root, parent, 'package.json'))).toBe(false);
    }
    const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as {
      type?: string;
      imports?: unknown;
      exports?: unknown;
    };
    expect(manifest.type).toBe('module');
    expect(manifest.imports).toBeUndefined();
    expect(manifest.exports).toBeUndefined();
    expect(
      securityWorkflow
        .split('\n')
        .filter((line) => line.includes('uses:') && line.includes(decisionPath))
    ).toEqual([`        uses: ${decisionPin}`, `        uses: ${decisionPin}`]);
  });

  it.skipIf(process.platform === 'win32')(
    'rejects links to an otherwise approved Action file',
    () => {
      const scratch = mkdtempSync(resolve(tmpdir(), 'action-blob-'));
      try {
        const alias = resolve(scratch, 'index.mjs');
        symlinkSync(resolve(root, decisionPath, 'index.mjs'), alias);
        expect(() => actionBlob(alias)).toThrow();
        expect(() => actionBlob(scratch)).toThrow();
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    }
  );

  it.each(['osv', 'security'] as const)(
    'passes only the inputs for %s through trusted Node',
    (mode) => {
      const { job, step, results, scopes } = decisionJobs[mode];
      const section = jobSection(securityWorkflow, job);
      validateJob(section, Object.values(results));
      expect(section.match(/^ {6}- .+$/gm)).toEqual([
        `      - uses: ${trustPin}`,
        `      - name: ${step}`,
      ]);
      expect(section).toContain(`      - uses: ${trustPin}\n        id: node_trust\n`);
      expect(section).not.toMatch(/^ {8}(if|run|with|continue-on-error):/m);
      const launcher = stepSection(section, step);
      expect(launcher).toContain(`        uses: ${decisionPin}\n`);
      expect(stepEnv(launcher)).toEqual({
        WORKFLOW_DECISION: mode,
        EVENT_NAME: '${{ github.event_name }}',
        ...resultEnv(results),
        ...Object.fromEntries(
          Object.entries(scopes).map(([variable, output]) => [
            variable,
            `\${{ needs.changes.outputs.${output} }}`,
          ])
        ),
      });
    }
  );

  it.each(['success', 'failure', 'skipped', 'cancelled'])(
    'records seven scan results independently when the security decision is %s',
    (decision) => {
      const summary = jobSection(securityWorkflow, 'security-summary');
      const reportStep = 'Record scan outcomes independently of the decision runtime';
      const verdictStep = 'Require a successful security decision';
      validateJob(summary, [...Object.values(securityResultJobs), 'security-decision']);
      expect(summary.match(/^ {6}- .+$/gm)).toEqual([
        `      - name: ${reportStep}`,
        `      - name: ${verdictStep}`,
      ]);
      expect(summary).not.toMatch(/^ {8}(uses|with|continue-on-error):/m);
      const report = stepSection(summary, reportStep);
      expect(report).not.toMatch(/^ {8}if:/m);
      expect(stepEnv(report)).toEqual(resultEnv(securityResultJobs));
      const script = report.split('        run: |\n')[1]?.replace(/^ {10}/gm, '');
      if (!script) throw new Error('Missing shell report');
      expect(runSummaryReport(script)).toBe(
        [
          '## Security scan results',
          '',
          '| Check | Result |',
          '| --- | --- |',
          '| Change classification | success |',
          '| Reviewed scanner images | failure |',
          '| Pinned tool freshness | skipped |',
          '| OSV PR diff | cancelled |',
          '| OSV full | skipped |',
          '| CodeQL | success |',
          '| Semgrep | failure |',
          '',
        ].join('\n')
      );
      const condition = stepCondition(summary, verdictStep);
      expect(condition).toBe("always() && needs.security-decision.result != 'success'");
      const runs = runInNewContext(
        condition.replace('needs.security-decision', 'needs.securityDecision'),
        {
          always: () => true,
          needs: { securityDecision: { result: decision } },
        }
      ) as boolean;
      expect(runs).toBe(decision !== 'success');
      expect(stepSection(summary, verdictStep).trim().split('\n').at(-1)?.trim()).toBe(
        'run: exit 1'
      );
    }
  );

  it.each(['pull_request', 'merge_group', 'push', 'schedule', 'workflow_dispatch'])(
    'validates the actual scanner results for %s without manual status publishing',
    (event) => {
      const result = runDecision('security', event);
      expect(result.status, result.stderr).toBe(0);
      const required = [
        'CHANGES_RESULT',
        'PIN_METADATA_RESULT',
        'CODEQL_RESULT',
        'SEMGREP_RESULT',
        event === 'pull_request' ? 'OSV_PR_RESULT' : 'OSV_FULL_RESULT',
      ];
      if (['push', 'schedule', 'workflow_dispatch'].includes(event)) {
        required.push('PINNED_TOOLS_RESULT');
      }
      for (const check of required) {
        for (const outcome of ['failure', 'cancelled', 'skipped', '']) {
          expect(runDecision('security', event, { [check]: outcome }).status, check).toBe(1);
        }
      }
      for (const scope of [
        'OSV_SCOPE',
        'SEMGREP_SCOPE',
        'CODEQL_ACTIONS_SCOPE',
        'CODEQL_JAVASCRIPT_SCOPE',
        'PINNED_TOOLS_SCOPE',
      ]) {
        expect(runDecision('security', event, { [scope]: '' }).status, scope).toBe(1);
        expect(runDecision('security', event, { [scope]: 'unknown' }).status, scope).toBe(1);
      }
      const alternate = event === 'pull_request' ? 'OSV_FULL_RESULT' : 'OSV_PR_RESULT';
      expect(runDecision('security', event, { [alternate]: 'success' }).status).toBe(1);
    }
  );

  it.each(['pull_request', 'merge_group', 'push', 'schedule', 'workflow_dispatch'])(
    'keeps the legacy OSV context event-selected for %s',
    (event) => {
      expect(runDecision('osv', event).status).toBe(0);
      for (const input of [
        'CHANGES_RESULT',
        'PIN_METADATA_RESULT',
        'OSV_SCOPE',
        event === 'pull_request' ? 'OSV_PR_RESULT' : 'OSV_FULL_RESULT',
      ]) {
        expect(runDecision('osv', event, { [input]: '' }).status, input).toBe(1);
      }
      const alternate = event === 'pull_request' ? 'OSV_FULL_RESULT' : 'OSV_PR_RESULT';
      expect(runDecision('osv', event, { [alternate]: 'success' }).status).toBe(1);
    }
  );

  it('rejects unsupported security events', () => {
    expect(runDecision('security', 'unknown').status).toBe(1);
    expect(runDecision('osv', 'unknown').status).toBe(1);
  });

  it('preserves an explicitly classified unaffected-path no-op', () => {
    expect(
      runDecision('security', 'pull_request', {
        OSV_SCOPE: 'false',
        SEMGREP_SCOPE: 'false',
        CODEQL_ACTIONS_SCOPE: 'false',
        CODEQL_JAVASCRIPT_SCOPE: 'false',
      }).status
    ).toBe(0);
    expect(runDecision('osv', 'pull_request', { OSV_SCOPE: 'false' }).status).toBe(0);
  });

  it('keeps every required check name and explicit no-op path in CI and Security', () => {
    const ci = readFileSync(resolve(root, '.github/workflows/ci.yaml'), 'utf8');
    const security = readFileSync(resolve(root, '.github/workflows/security.yaml'), 'utf8');
    const settings = readFileSync(resolve(root, '.github/settings.yml'), 'utf8');
    const requiredChecks = [
      'pr-gate/quality',
      'pr-gate/build',
      'pr-gate/unit',
      'pr-gate/e2e',
      'pr-gate/osv / osv-scan',
      'pr-gate/semgrep',
      'Security scan summary',
    ];

    for (const check of requiredChecks) {
      expect(settings).toContain(`- context: "${check}"\n            app_id: 15368`);
      expect(`${ci}\n${security}`).toContain(`name: ${check}`);
    }
    expect(ci.match(/name: No relevant changes/g)).toHaveLength(4);
    expect(security.match(/name: No relevant changes/g)).toHaveLength(5);
    expect(security.match(/^    name: pr-gate\/osv \/ osv-scan$/gm)).toHaveLength(1);
  });

  it('requires maintainer admission for dependency changes without a bot merge workflow', () => {
    const directory = resolve(root, '.github/workflows');
    const workflows = readdirSync(directory).filter((path) => /\.ya?ml$/u.test(path));
    const contents = workflows.map((path) => readFileSync(resolve(directory, path), 'utf8'));
    expect(workflows.some((path) => path.includes('dependabot-auto-merge'))).toBe(false);
    expect(contents.every((workflow) => !workflow.includes('pull_request_target:'))).toBe(true);
    expect(contents.every((workflow) => !workflow.includes('gh pr review --approve'))).toBe(true);
    expect(readFileSync(resolve(root, '.github/settings.yml'), 'utf8')).toContain(
      'allow_auto_merge: true'
    );
  });

  it('does not add workflow-level path filters to required workflows', () => {
    for (const filename of ['ci.yaml', 'security.yaml']) {
      const workflow = readFileSync(resolve(root, '.github/workflows', filename), 'utf8');
      const triggerBlock = workflow.slice(0, workflow.indexOf('\npermissions:'));

      expect(workflow).not.toContain('report-pr-gate-statuses:');
      expect(workflow).not.toContain('statuses: write');
      expect(triggerBlock).not.toMatch(/\n\s+paths(?:-ignore)?:/);
      expect(triggerBlock).toContain('pull_request:');
      expect(triggerBlock).toContain('merge_group:');
    }
  });

  it('runs required heavy checks when change classification cannot complete', () => {
    const ci = readFileSync(resolve(root, '.github/workflows/ci.yaml'), 'utf8');
    const security = readFileSync(resolve(root, '.github/workflows/security.yaml'), 'utf8');

    for (const job of ['quality', 'unit', 'e2e', 'build']) {
      const section = jobSection(ci, job);
      expect(section).toMatch(/needs: (?:changes|\[changes, quality\])/);
      expect(section).toContain('if: ${{ !cancelled() }}');
      expect(section).toContain("needs.changes.result != 'success'");
    }
    for (const job of ['osv-scan-pr', 'osv-scan-dispatch', 'semgrep']) {
      const section = jobSection(security, job);
      expect(section).toContain('needs: [changes, pin-metadata]');
      expect(section).toContain('!cancelled()');
      expect(section).toContain("needs.changes.result != 'success'");
    }

    for (const [workflow, outputs] of [
      [ci, ['quality', 'unit', 'core', 'e2e', 'build']],
      [security, ['osv', 'semgrep', 'codeql_actions', 'codeql_javascript', 'pinned_tools']],
    ] as const) {
      const changes = jobSection(workflow, 'changes');
      expect(changes).toContain('permissions:\n      contents: read\n    outputs:');
      expect(changes.match(/continue-on-error: true/g)).toHaveLength(3);
      expect(changes).toContain("if: ${{ steps.checkout.outcome == 'success' }}");
      expect(changes).toContain(
        "if: ${{ steps.checkout.outcome == 'success' && steps.runtime.outcome == 'success' }}"
      );
      expect(changes).toContain("install-dependencies: 'false'");
      expect(changes).toContain('fetch-depth: 0');
      expect(changes).toContain('persist-credentials: false');
      expect(changes).toContain('submodules: false');
      expect(changes).toContain('id: runtime');
      expect(changes.indexOf('id: runtime')).toBeLessThan(changes.indexOf('id: scope'));
      expect(changes).toContain(
        'uses: PiesP/browser-core/automation/actions/classify-changes@4bd33a16f92e6913b948f8130c67222b8217263d\n        with:\n          profile: overlay'
      );
      expect(changes).not.toContain('run:');
      for (const key of outputs) {
        expect(changes).toContain(
          `      ${key}: \${{ steps.scope.outcome == 'success' && steps.scope.outputs.${key} || 'true' }}`
        );
      }
    }
  });
});
