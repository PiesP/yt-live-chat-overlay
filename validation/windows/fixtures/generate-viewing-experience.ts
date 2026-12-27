// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, readdirSync, statSync } from 'node:fs';
import { constants } from 'node:os';
import { delimiter, join } from 'node:path';

const fixtureDir = import.meta.dirname;
const fontFile = '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf';
const treatments = {
  bright: 'eq=brightness=0.22:saturation=0.8',
  dark: 'eq=brightness=-0.3:saturation=0.8',
  detailed: 'noise=alls=24:allf=t+u',
};

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

async function generate(): Promise<number> {
  if (!isFile(fontFile)) return 1;

  for (const [scene, treatment] of Object.entries(treatments)) {
    const result = spawnSync(
      'ffmpeg',
      [
        '-nostdin',
        '-y',
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=640x360:rate=20',
        '-t',
        '12',
        '-vf',
        `${treatment},drawtext=fontfile=${fontFile}:text='Owned subtitle area':fontcolor=white:fontsize=24:box=1:boxcolor=black@0.75:boxborderw=7:x=(w-text_w)/2:y=h-48`,
        '-an',
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-crf',
        '28',
        '-pix_fmt',
        'yuv420p',
        '-movflags',
        '+faststart',
        '-f',
        'mp4',
        join(fixtureDir, `viewing-${scene}.mp4`),
      ],
      { stdio: 'inherit' }
    );
    if (result.error) {
      const code = 'code' in result.error ? result.error.code : undefined;
      const unavailable = code === 'ENOENT' || code === 'EACCES';
      if (scene === 'bright' && unavailable) {
        // An existing executable with a broken interpreter is an invocation failure.
        const searchPath = (process.env.PATH ?? '/usr/bin:/bin').split(delimiter);
        if (!searchPath.some((directory) => isFile(join(directory, 'ffmpeg')))) return 1;
      }
      console.error(result.error.message);
      return code === 'ENOENT' ? 127 : 126;
    }
    const status = result.signal ? 128 + constants.signals[result.signal] : result.status;
    if (status !== 0) return status ?? 1;
  }

  const outputs = readdirSync(fixtureDir)
    .filter((name) => name.startsWith('viewing-') && name.endsWith('.mp4'))
    .sort();
  let status = 0;
  for (const name of outputs) {
    const file = join(fixtureDir, name);
    try {
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(file) as AsyncIterable<Buffer>) hash.update(chunk);
      const escaped = file.replaceAll('\\', '\\\\').replaceAll('\n', '\\n').replaceAll('\r', '\\r');
      const prefix = escaped === file ? '' : '\\';
      console.log(`${prefix}${hash.digest('hex')}  ${escaped}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`${file}: ${message}`);
      status = 1;
    }
  }
  if (outputs.length === 0) {
    console.error(`No viewing-*.mp4 files in ${fixtureDir}`);
    return 1;
  }
  return status;
}

if (import.meta.main) process.exitCode = await generate();
