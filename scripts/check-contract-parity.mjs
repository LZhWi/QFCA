import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gitCheckoutEnv } from './git-checkout-env.mjs';

if (!process.argv[2]) throw new Error('Usage: node scripts/check-contract-parity.mjs <Cyrene src/shared/qq-module directory>');
const host = realpathSync(process.argv[2]);
const moduleDir = realpathSync(fileURLToPath(new URL('../src/contract/', import.meta.url)));
assert.notEqual(host, moduleDir, 'Supply the independent Cyrene checkout');
const baseline = JSON.parse(readFileSync(new URL('../docs/contract-provenance.json', import.meta.url), 'utf8'));
const env = gitCheckoutEnv();
const git = (...args) => execFileSync('git', ['--no-replace-objects', ...args], { cwd: host, env });
const hostCommit = git('rev-parse', '--verify', 'HEAD^{commit}').toString().trim();
assert.equal(hostCommit, baseline.baseCommit, 'Cyrene checkout HEAD differs from baseCommit');
const tree = `${hostCommit}:${baseline.sourceDirectory}`;
const committedFiles = git('ls-tree', '--full-tree', '-z', '--name-only', tree).toString().split('\0').filter(name => name.endsWith('.ts'));
assert.deepEqual(Object.keys(baseline.sha256).sort(), committedFiles.sort(), `Contract inventory differs from ${tree}`);
for (const [name, expected] of Object.entries(baseline.sha256)) {
  const object = `${tree}/${name}`;
  const committed = git('cat-file', 'blob', object);
  assert.equal(createHash('sha256').update(committed).digest('hex'), expected, object);
  for (const directory of [host, moduleDir]) {
    const source = readFileSync(join(directory, name), 'utf8').replaceAll('\r\n', '\n');
    assert.equal(createHash('sha256').update(source).digest('hex'), expected, join(directory, name));
  }
}

const validators = await Promise.all([host, moduleDir].map(dir => import(pathToFileURL(join(dir, 'validation.ts')).href)));
const conversation = { type: 'private', peerId: '2' };
const message = { eventId: 'event', backendMessageId: 'msg', selfId: '1', connectionEpoch: 1,
  configRevision: 1, conversation, senderId: '2', timestampMs: 1, text: 'hello', mentions: [], attachments: [] };
const send = { operationId: 'op', runtimeEpoch: 1, connectionEpoch: 1, selfId: '1', conversation,
  parts: [{ kind: 'text', text: 'hello' }, { kind: 'image', mediaId: 'image' }] };
const sent = { operationId: 'op', outcome: 'sent', parts: [{ partIndex: 0, outcome: 'sent' }, { partIndex: 1, outcome: 'sent' }] };
const hole = new Array(1);
const outOfRange = Object.assign(new Array(1), { '4294967295': {} });

// Pass the same live objects to both implementations. A JSON round-trip would erase array properties.
for (const [method, input, expected] of [
  ['isBoundedJson', [null, { nested: [1, true] }], true],
  ['isBoundedJson', hole, false],
  ['isBoundedJson', outOfRange, false],
  ['validateInboundMessage', message, true],
  ['validateInboundMessage', { ...message, mentions: outOfRange }, false],
  ['validateInboundMessage', { ...message, attachments: hole }, false],
  ['validateSendRequest', send, true],
  ['validateSendRequest', { ...send, parts: outOfRange }, false],
  ['validateSendRequest', { ...send, parts: [{ kind: 'card', title: 'card', fields: outOfRange }] }, false],
  ['validateSendResult', sent, true],
  ['validateSendResult', { ...sent, parts: outOfRange }, false],
]) {
  const results = validators.map(api => method === 'validateSendResult' ? api[method](input, send) : api[method](input));
  assert.deepEqual(results, [expected, expected], method);
}
console.log(`API 1.0 contract files and validation outcomes match Cyrene ${hostCommit}`);
