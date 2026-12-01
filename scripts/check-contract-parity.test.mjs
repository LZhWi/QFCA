import { spawnSync, execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { gitCheckoutEnv } from './git-checkout-env.mjs';

it('rejects identical host contract files checked out at a different commit', () => {
  const checkout = mkdtempSync(join(tmpdir(), 'qfca-host-baseline-'));
  try {
    const contract = join(checkout, 'src/shared/qq-module');
    cpSync(new URL('../src/contract/', import.meta.url), contract, { recursive: true });
    const callerGitDir = join(checkout, 'caller.git');
    const callerIndex = join(checkout, 'caller.index');
    const env = gitCheckoutEnv({ ...process.env, GIT_DIR: callerGitDir, GIT_INDEX_FILE: callerIndex });
    const git = (...args) => execFileSync('git', args, { cwd: checkout, env });
    git('init', '--quiet');
    const emptyHooks = mkdtempSync(join(checkout, 'empty-hooks-'));
    git('config', '--local', 'core.hooksPath', emptyHooks);
    git('-c', 'core.autocrlf=false', 'add', 'src');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
      'commit', '--quiet', '--no-gpg-sign', '-m', 'Independent host fixture');
    expect(existsSync(join(checkout, '.git', 'HEAD'))).toBe(true);
    expect(existsSync(callerGitDir)).toBe(false);
    expect(existsSync(callerIndex)).toBe(false);
    const script = fileURLToPath(new URL('./check-contract-parity.mjs', import.meta.url));
    const result = spawnSync(process.execPath, [script, contract], { env, encoding: 'utf8' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Cyrene checkout HEAD differs from baseCommit');
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});
