import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const testDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(testDir, '../..');
const scriptPath = resolve(repoRoot, 'scripts/check-docs.mjs');

describe('documentation validation gate (scripts/check-docs.mjs)', () => {
  it('passes all link, UTF-8 mojibake, Haven v4.0, and RPC coverage checks', () => {
    const result = spawnSync(process.execPath, [scriptPath], {
      cwd: repoRoot,
      encoding: 'utf8',
    });

    if (result.status !== 0) {
      throw new Error(
        `scripts/check-docs.mjs exited with code ${result.status}\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`
      );
    }

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Documentation check PASSED');
  });
});
