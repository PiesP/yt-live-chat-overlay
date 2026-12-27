const securityScopes = [
  'OSV_SCOPE',
  'SEMGREP_SCOPE',
  'CODEQL_ACTIONS_SCOPE',
  'CODEQL_JAVASCRIPT_SCOPE',
  'PINNED_TOOLS_SCOPE',
] as const;

function isClassification(value: string | undefined): boolean {
  return value === 'true' || value === 'false';
}

function safeDiagnostic(value: string | undefined): string {
  // Escape line breaks, terminal controls, and workflow-command syntax in values.
  return (value ?? '').replace(
    /[:[%\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
    (character) => `\\u{${(character.codePointAt(0) ?? 0).toString(16)}}`
  );
}

function validateOsv(env: NodeJS.ProcessEnv): number {
  const {
    CHANGES_RESULT,
    PIN_METADATA_RESULT,
    OSV_SCOPE,
    EVENT_NAME,
    OSV_PR_RESULT,
    OSV_FULL_RESULT,
  } = env;
  if (
    CHANGES_RESULT !== 'success' ||
    PIN_METADATA_RESULT !== 'success' ||
    !isClassification(OSV_SCOPE)
  ) {
    return 1;
  }
  switch (EVENT_NAME) {
    case 'pull_request':
      return OSV_PR_RESULT === 'success' && OSV_FULL_RESULT === 'skipped' ? 0 : 1;
    case 'push':
    case 'schedule':
    case 'workflow_dispatch':
    case 'merge_group':
      return OSV_FULL_RESULT === 'success' && OSV_PR_RESULT === 'skipped' ? 0 : 1;
    default:
      console.error(`Unsupported OSV workflow event: ${safeDiagnostic(EVENT_NAME)}`);
      return 1;
  }
}

function validateSecurity(env: NodeJS.ProcessEnv): number {
  const { EVENT_NAME, OSV_PR_RESULT, OSV_FULL_RESULT, PINNED_TOOLS_RESULT } = env;
  const event = safeDiagnostic(EVENT_NAME);
  let failed = false;
  function fail(message: string): void {
    console.error(message);
    failed = true;
  }
  function expectSuccess(label: string, result: string | undefined): void {
    if (result !== 'success') {
      fail(`Expected ${label} to succeed for ${event}, got: ${safeDiagnostic(result)}`);
    }
  }

  expectSuccess('CodeQL', env.CODEQL_RESULT);
  expectSuccess('Semgrep', env.SEMGREP_RESULT);
  expectSuccess('change classification', env.CHANGES_RESULT);
  expectSuccess('reviewed scanner images', env.PIN_METADATA_RESULT);
  for (const scope of securityScopes) {
    const value = env[scope];
    if (!isClassification(value)) {
      fail(`Missing or invalid ${scope} classification: ${safeDiagnostic(value)}`);
    }
  }

  switch (EVENT_NAME) {
    case 'pull_request':
      expectSuccess('OSV PR diff', OSV_PR_RESULT);
      if (OSV_FULL_RESULT !== 'skipped' || PINNED_TOOLS_RESULT !== 'skipped') {
        fail('Unexpected full OSV or freshness result for PR');
      }
      break;
    case 'merge_group':
      expectSuccess('OSV full', OSV_FULL_RESULT);
      if (OSV_PR_RESULT !== 'skipped' || PINNED_TOOLS_RESULT !== 'skipped') {
        fail('Unexpected PR OSV or freshness result for merge group');
      }
      break;
    case 'push':
    case 'schedule':
    case 'workflow_dispatch':
      expectSuccess('pinned tool freshness', PINNED_TOOLS_RESULT);
      expectSuccess('OSV full', OSV_FULL_RESULT);
      if (OSV_PR_RESULT !== 'skipped') {
        const run = EVENT_NAME === 'workflow_dispatch' ? 'manual run' : EVENT_NAME;
        fail(`Unexpected PR OSV result for ${run}`);
      }
      break;
    default:
      fail(`Unsupported security workflow event: ${event}`);
  }
  return failed ? 1 : 0;
}

export function runDecision(env: NodeJS.ProcessEnv): number {
  switch (env.WORKFLOW_DECISION) {
    case 'osv':
      return validateOsv(env);
    case 'security':
      return validateSecurity(env);
    default:
      console.error(`Unsupported workflow decision: ${safeDiagnostic(env.WORKFLOW_DECISION)}`);
      return 1;
  }
}
