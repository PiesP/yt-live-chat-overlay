// SPDX-License-Identifier: MIT
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export function piespNotice(path: 'LICENSE' | 'packages/core/LICENSE'): string {
  const text = readFileSync(resolve(import.meta.dirname, '../../..', path), 'utf8');
  const notice = text.match(/^Copyright \(c\) \d{4}(?:-\d{4})? PiesP$/m);
  if (!notice) throw new Error(`Missing PiesP copyright in ${path}`);
  return notice[0];
}
