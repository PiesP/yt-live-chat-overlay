import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import { expect, it } from 'vite-plus/test';

const root = resolve(import.meta.dirname, '../../..');
const vp = resolve(root, 'node_modules/.bin/vp');

it('enforces product boundaries without imposing them on Node tooling', () => {
  const product = mkdtempSync(join(root, 'src/composition-lint-'));
  let tooling: string | undefined;
  try {
    tooling = mkdtempSync(join(root, 'tooling/composition-lint-'));
    const fixtures = {
      'declaration.ts': 'class Base {}\nexport class Child extends Base {}',
      'expression.ts': 'class Base {}\nexport const Child = class extends Base {};',
      'shadowed.ts': 'class Error {}\nexport class Child extends Error {}',
      'native.ts': 'export class RequestError extends Error {}',
      'contract.ts':
        'interface Base { readonly value: string }\nexport interface Child extends Base {}',
      'exports.ts': 'export function value() { return 1; }',
      'specifier.ts': "export { value } from './exports.ts';",
    };
    for (const [name, source] of Object.entries(fixtures)) {
      writeFileSync(join(product, name), source);
    }
    writeFileSync(join(tooling, 'declaration.ts'), fixtures['declaration.ts']);

    const result = spawnSync(vp, ['lint', '--format=json', product, tooling], {
      cwd: root,
      encoding: 'utf8',
    });
    expect(result.status, result.stdout + result.stderr).toBe(1);
    const report: { diagnostics: { filename: string; code: string }[] } = JSON.parse(result.stdout);
    const violations = report.diagnostics
      .filter(({ code }) => code === 'product-architecture(use-composition)')
      .map(({ filename }) => filename)
      .sort();
    expect(violations).toEqual(
      ['declaration.ts', 'expression.ts', 'shadowed.ts'].map((name) =>
        relative(root, join(product, name))
      )
    );
    expect(report.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          filename: relative(root, join(product, 'exports.ts')),
          code: 'typescript(explicit-module-boundary-types)',
        }),
        expect.objectContaining({
          filename: relative(root, join(product, 'specifier.ts')),
          code: 'import(extensions)',
        }),
      ])
    );
  } finally {
    rmSync(product, { recursive: true, force: true });
    if (tooling) rmSync(tooling, { recursive: true, force: true });
  }
});
