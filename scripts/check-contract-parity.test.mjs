import { spawnSync, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, onTestFinished } from 'vitest';
import { gitCheckoutEnv } from './git-checkout-env.mjs';

function hostFixture() {
  const checkout = mkdtempSync(join(tmpdir(), 'qfca-host-baseline-'));
  onTestFinished(() => rmSync(checkout, { recursive: true, force: true }));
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
  return { checkout, contract, env, git };
}

it('rejects identical host contract files checked out at a different commit', () => {
  const { contract, env } = hostFixture();
  const script = fileURLToPath(new URL('./check-contract-parity.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [script, contract], { env, encoding: 'utf8' });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('Cyrene checkout HEAD differs from baseCommit');
});

it('rejects matching worktrees and manifest hashes when the pinned blob differs', () => {
  const { checkout, contract, env, git } = hostFixture();
  const moduleRoot = join(checkout, 'qfca');
  const manifest = JSON.parse(readFileSync(new URL('../docs/contract-provenance.json', import.meta.url), 'utf8'));
  manifest.baseCommit = git('rev-parse', 'HEAD').toString().trim();
  // A harmless source edit changes the digest without changing any validator outcomes.
  const validator = join(contract, 'validation.ts');
  appendFileSync(validator, '\n// Local edit\n');
  manifest.sha256['validation.ts'] = createHash('sha256').update(readFileSync(validator, 'utf8').replaceAll('\r\n', '\n')).digest('hex');
  cpSync(contract, join(moduleRoot, 'src/contract'), { recursive: true });
  mkdirSync(join(moduleRoot, 'docs'));
  writeFileSync(join(moduleRoot, 'docs/contract-provenance.json'), JSON.stringify(manifest));
  const script = join(moduleRoot, 'scripts/check-contract-parity.mjs');
  cpSync(new URL('./check-contract-parity.mjs', import.meta.url), script);
  cpSync(new URL('./git-checkout-env.mjs', import.meta.url), join(moduleRoot, 'scripts/git-checkout-env.mjs'));
  const result = spawnSync(process.execPath, [script, contract], { env, encoding: 'utf8' });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(`${manifest.baseCommit}:src/shared/qq-module/validation.ts`);
});
