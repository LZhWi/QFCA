import { execFileSync } from 'node:child_process';

/** Keep host settings, but let Git discover the target checkout independently of the caller. */
export function gitCheckoutEnv(parent = process.env) {
  const names = execFileSync('git', ['rev-parse', '--local-env-vars'], { encoding: 'utf8' });
  const local = new Set(names.trim().split(/\r?\n/));
  return Object.fromEntries(Object.entries(parent).filter(([name]) => !local.has(name.toUpperCase())));
}
