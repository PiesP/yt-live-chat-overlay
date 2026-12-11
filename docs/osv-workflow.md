# OSV workflow ownership and validation

[The protected security workflow](../.github/workflows/security.yaml) owns
scan selection and trust order. A change-classification skip records no new
scan. CodeQL completion and the current alert inventory are separate
observations. Verify required checks against live branch protection and an
observed PR producer.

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
