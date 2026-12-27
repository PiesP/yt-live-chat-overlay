import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const profiles = {
  converter: {
    path: 'scripts/ci/classify-workflow-changes.ts',
    keys: [
      'all',
      'quality',
      'unit',
      'e2e',
      'build',
      'dependency',
      'codeql',
      'semgrep',
      'semgrep_full',
      'security_tools',
    ],
  },
  overlay: {
    path: 'scripts/ci/classify-workflow-changes.ts',
    keys: [
      'all',
      'quality',
      'unit',
      'core',
      'e2e',
      'build',
      'osv',
      'semgrep',
      'codeql_actions',
      'codeql_javascript',
      'pinned_tools',
    ],
  },
  gallery: {
    path: 'scripts/ci/classify-changes.ts',
    keys: [
      'quality',
      'unit',
      'e2e',
      'build',
      'osv',
      'semgrep',
      'codeql_actions',
      'codeql_javascript',
      'reason',
    ],
  },
};

function trustedSource(base: string | undefined, path: string): Buffer | undefined {
  if (base?.length !== 40 || !/^[0-9a-f]{40}$/.test(base)) return undefined;
  const git = (args: string[]) =>
    execFileSync('git', ['--no-replace-objects', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    const entry = git(['ls-tree', '-z', `${base}^{commit}`, '--', path]);
    const blob = /^100(?:644|755) blob ([0-9a-f]{40})\t/.exec(entry.toString('utf8'))?.[1];
    if (blob) return git(['cat-file', 'blob', blob]);
  } catch {
    // The exact base or its classifier could not be read. The caller selects every gate.
  }
  return undefined;
}

function reportDiagnostics(stderr: string): void {
  for (const line of stderr.split('\n').filter(Boolean)) {
    // Changed paths can contain workflow command syntax and terminal control characters.
    const safe = line.replace(
      /[:[%\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
      (character) => `\\u{${character.codePointAt(0)?.toString(16)}}`
    );
    console.error(`Consumer classifier: ${safe}`);
  }
}

function classify(path: string, env: NodeJS.ProcessEnv): string {
  const result = spawnSync(process.execPath, [path], {
    env,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.stderr) reportDiagnostics(result.stderr);
  if (result.error || result.status !== 0) throw new Error('Consumer classifier process failed.');
  return result.stdout;
}

function validatedOutputs(stdout: string, keys: readonly string[]): string {
  const remaining = new Set(keys);
  const lines = stdout.split('\n');
  if (lines.pop() !== '') throw new Error('Consumer classifier output must end with a newline.');
  for (const line of lines) {
    const separator = line.indexOf('=');
    const key = line.slice(0, separator);
    const value = line.slice(separator + 1);
    if (separator < 0 || !remaining.delete(key)) {
      throw new Error('Unexpected, duplicate, or malformed consumer classifier output.');
    }
    const valid =
      key === 'reason'
        ? /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/.test(value)
        : value === 'true' || value === 'false';
    if (!valid) throw new Error('Invalid consumer classifier output value.');
  }
  if (remaining.size > 0) throw new Error('Missing consumer classifier outputs.');
  return stdout;
}

function main(): void {
  const { CLASSIFIER_PROFILE: name, GITHUB_EVENT_NAME: event, GITHUB_OUTPUT: output } = process.env;
  if (name !== 'converter' && name !== 'overlay' && name !== 'gallery') {
    throw new Error('Expected a classifier profile of converter, overlay, or gallery.');
  }
  if (!event || !output) throw new Error('GITHUB_EVENT_NAME and GITHUB_OUTPUT are required.');

  const { path, keys } = profiles[name];
  const env: NodeJS.ProcessEnv = { ...process.env, EVENT_NAME: event, GIT_NO_REPLACE_OBJECTS: '1' };
  delete env.GITHUB_OUTPUT;

  let stdout: string;
  if (event === 'pull_request' || event === 'merge_group') {
    const source = trustedSource(env.BASE_SHA, path);
    if (source === undefined) {
      console.error('Trusted consumer classifier is unavailable. Selecting every gate.');
      stdout = keys
        .map(
          (key) => `${key}=${key === 'reason' ? 'trusted-classifier-unavailable-full' : 'true'}\n`
        )
        .join('');
    } else {
      if (!env.RUNNER_TEMP) throw new Error('RUNNER_TEMP is required for trusted classification.');
      const directory = mkdtempSync(join(env.RUNNER_TEMP, 'consumer-classifier-'));
      try {
        const entry = join(directory, 'classify.mts');
        writeFileSync(entry, source, { mode: 0o600, flag: 'wx' });
        stdout = classify(entry, env);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    }
  } else {
    stdout = classify(path, env);
  }

  appendFileSync(output, validatedOutputs(stdout, keys));
}

try {
  main();
} catch (error) {
  console.error(`classify-changes: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
