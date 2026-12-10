import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';

import { expect, it } from 'vite-plus/test';

const root = resolve(import.meta.dirname, '../../..');
const vp = resolve(root, 'node_modules/.bin/vp');

it('enforces product boundaries without imposing them on Node tooling', () => {
  const project = mkdtempSync(join(tmpdir(), 'overlay-product-lint-'));
  try {
    for (const path of [
      'package.json',
      'tsconfig.json',
      'vite.config.ts',
      'LICENSE',
      'THIRD_PARTY_NOTICES.txt',
    ]) {
      copyFileSync(join(root, path), join(project, path));
    }
    cpSync(join(root, 'tooling'), join(project, 'tooling'), { recursive: true });
    symlinkSync(join(root, 'node_modules'), join(project, 'node_modules'), 'junction');
    const product = join(project, 'src');
    mkdirSync(product);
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
    const tool = join(project, 'tooling', 'fixture.ts');
    writeFileSync(tool, fixtures['declaration.ts']);

    const result = spawnSync(vp, ['lint', '--format=json', product, tool], {
      cwd: project,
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
        relative(project, join(product, name))
      )
    );
    expect(report.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          filename: relative(project, join(product, 'exports.ts')),
          code: 'typescript(explicit-module-boundary-types)',
        }),
        expect.objectContaining({
          filename: relative(project, join(product, 'specifier.ts')),
          code: 'import(extensions)',
        }),
      ])
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});
