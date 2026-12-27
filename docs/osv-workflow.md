# OSV workflow ownership and validation

[The protected security workflow](../.github/workflows/security.yaml) owns
scan selection and trust order. A change-classification skip records no new
scan. CodeQL completion and the current alert inventory are separate
observations. Verify required checks against live branch protection and an
observed PR producer.

## Required decisions and summary

The `pr-gate/osv / osv-scan` check uses `workflow-decision` in `osv` mode.
It consumes the classification result and OSV scope, the reviewed scanner
image result, and the two OSV job results. The security decision uses the
same Action in `security` mode and also checks freshness, CodeQL, Semgrep,
and their classification outputs. Both calls use the runner's Node 24 after
the trust primer and require no checkout, project install, or token permissions.
The independent `Security scan summary` job writes all seven scan result rows
with shell and then fails the check if the security decision failed, was
skipped, or was cancelled.

When updating the Action, preserve the currently pinned files in a test
fixture for the caller's blob checks and test the proposed source separately.
Land reviewed Action source before wiring it into the workflow. Pin both calls
to the same full commit SHA and update the execution file blob IDs in
`test/unit/config/workflow-scope.test.ts`. Dependabot excludes the two
repository-owned Action paths from routine self-updates. To roll back, restore
both calls and their test expectations to the last compatible reviewed SHA, or
revert the activation change if no earlier Action pin is compatible.

## Scanner validation fixtures

The retired overlay Python validator and workflow execution fixtures map to
the provider's tests as follows. The provider tests exercise the real CLI with
fake Docker; this repository's `osv-workflow-composition.test.ts` exercises the
actual workflow wiring, conditions, trust order, helper output path, and CLI
modes without loading code from another checkout.

| Retired overlay coverage | Provider fixture coverage |
| --- | --- |
| Valid findings, formerly excepted IDs, and unknown scanner metadata are preserved | `test/scripts/osv-validator.test.ts`: `validates findings with profile overlay without filtering`, `preserves unknown metadata integer lexemes exactly` |
| Malformed JSON, duplicate keys, non-finite values, overflowing numbers, missing or wrong-shaped results, and stale output removal | `test/scripts/osv-validator.test.ts`: strict JSON parser cases and `removes stale output on invalid input`, including malformed result shapes |
| Missing source, invalid package fields, missing vulnerability ID, invalid groups and aliases | `test/scripts/osv-validator.test.ts`: overlay schema, malformed nested package records, and malformed result shapes in `removes stale output on invalid input` |
| Input/output same-path and hardlink alias protection | `test/scripts/osv-validator.test.ts`: same, relative, hardlink, symlink, and parent-symlink alias matrix |
| Trusted validator materialization at PR base and merge-group base | `test/scripts/prepare-osv-helper.test.ts`: fixed private closure, byte equality, symlink rejection, partial-copy cleanup; local composition test checks base-before-action order |
| Scanner status 0 or 1, stale raw/normalized output, missing or malformed raw output, reporter parse diagnostics, and nonzero or signaled Docker | `test/scripts/consumer-workflow.test.ts`: scan mode argv, stale output, scanner/raw-reporter failures, parse diagnostics, signal propagation, and log replacement |
| PR diff and full reporter argv, valid SARIF, vulnerability exit 1, malformed SARIF, reporter failures, and upload authorization | `test/scripts/consumer-workflow.test.ts`: report-pr/report-full argv, SARIF and status cases, invalid inputs, output-write failure, and replaced-log cases; local composition test checks upload condition |

A real-container run supplies additional evidence beyond these fake-Docker and
workflow-composition fixtures.
