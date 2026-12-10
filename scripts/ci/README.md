# CI helpers

Use the classifier with explicit paths to inspect scope decisions:

```sh
node --experimental-strip-types scripts/ci/classify-workflow-changes.ts --paths src/main.ts
```

[Workflow composition tests](../../test/unit/config/osv-workflow-composition.test.ts)
cover trust order. [Classifier tests](../../test/unit/config/workflow-classifier-git.test.ts)
cover Git comparisons. [Pin tests](../../test/unit/config/scanner-pin-workflow.test.ts)
cover scanner inputs and helper selection.
