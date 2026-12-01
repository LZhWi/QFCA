import { spawnSync, execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

it('rejects identical host contract files checked out at a different commit', () => {
  const checkout = mkdtempSync(join(tmpdir(), 'qfca-host-baseline-'));
  try {
    const contract = join(checkout, 'src/shared/qq-module');
    cpSync(new URL('../src/contract/', import.meta.url), contract, { recursive: true });
    execFileSync('git', ['init', '--quiet', checkout]);
    const emptyHooks = mkdtempSync(join(checkout, 'empty-hooks-'));
    execFileSync('git', ['-C', checkout, 'config', '--local', 'core.hooksPath', emptyHooks]);
    execFileSync('git', ['-C', checkout, '-c', 'core.autocrlf=false', 'add', 'src']);
    execFileSync('git', ['-C', checkout, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
      'commit', '--quiet', '--no-gpg-sign', '-m', 'Independent host fixture']);
    const script = fileURLToPath(new URL('./check-contract-parity.mjs', import.meta.url));
    const result = spawnSync(process.execPath, [script, contract], { encoding: 'utf8' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Cyrene checkout HEAD differs from baseCommit');
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});
