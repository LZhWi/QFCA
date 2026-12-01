import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { registerHooks } from 'node:module';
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
// Node 24's type stripping supports the shared TS source; resolve its extensionless
// imports only within the two independent contract directories (not the repository/loader).
const scopes = [host, moduleDir].map(dir => new URL('.', pathToFileURL(join(dir, 'runtime.ts'))).href);
const hook = registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL && scopes.includes(new URL('.', context.parentURL).href) && /^\.\/[a-z-]+$/.test(specifier)) {
    return next(specifier + '.ts', context);
  }
  return next(specifier, context);
} });
let runtimes;
try { runtimes = await Promise.all([host, moduleDir].map(dir => import(pathToFileURL(join(dir, 'runtime.ts')).href))); }
finally { hook.deregister(); }
const binding = { driverId: 'onebot', accountId: '1' };
const invoke = { ...binding, capabilityId: 'messaging', capabilityVersion: 1, operation: 'send', input: send };
const req = (method, payload, minor = 1) => ({ kind: 'request', apiVersion: { major: 1, minor }, instanceId: 'instance',
  runtimeEpoch: 1, requestId: 'request', method, payload });
const hello = { moduleId: 'qfca', moduleVersion: '0.1.0', apiSupport: { major: 1, minMinor: 0, maxMinor: 1 } };
const explicit = { hostApiSupport: hello.apiSupport };
const event = { kind: 'event', apiVersion: { major: 1, minor: 1 }, instanceId: 'instance', runtimeEpoch: 1, event: 'driver-event',
  payload: { ...binding, event: 'message.received', eventId: message.eventId, deliveryId: 'delivery', timestamp: message.timestampMs,
    connectionEpoch: message.connectionEpoch, payload: message } };
const largePayload = { ...message, attachments: Array.from({ length: 8 }, (_, i) => ({
  kind: 'file', mediaId: 'fixture_' + i, caption: 'x'.repeat(i < 7 ? 32768 : 0),
})) };
const legacyLarge = { ...event, apiVersion: { major: 1, minor: 0 }, event: 'inbound', payload: largePayload };
const bytes = value => Buffer.byteLength(JSON.stringify(value));
const limit = 256 * 1024;
largePayload.attachments[7].caption = 'x'.repeat(limit - 64 - bytes(legacyLarge));
const large = { ...event, payload: { ...event.payload, payload: largePayload } };
assert.ok(bytes(large) > limit);
const tooLarge = { ...largePayload, text: largePayload.text + 'x'.repeat(limit - bytes(largePayload) + 1) };
const excessive = { ...large, payload: { ...large.payload, payload: tooLarge } };
for (const [method, args, expected] of [
  ['validateEnvelope', [req('hello', {}, 0)], true],
  ['validateEnvelope', [req('hello', explicit, 0)], true],
  ['validateEnvelope', [req('hello', explicit)], false],
  ['validateResponsePayload', ['hello', hello, {}], true],
  ['validateResponsePayload', ['hello', hello, explicit], false],
  ['validateResponsePayload', ['hello', { ...hello, negotiatedVersion: { major: 1, minor: 1 } }, explicit], true],
  ['validateEnvelope', [req('invoke', invoke)], true],
  ['validateEnvelope', [req('invoke', invoke, 0)], false],
  ['validateEnvelope', [req('invoke', { ...invoke, operation: 'arbitrary' })], false],
  ['validateEnvelope', [req('invoke', { ...invoke, accountId: 'other' })], false],
  ['validateEnvelope', [req('invoke', { ...invoke, input: { ...send, parts: outOfRange } })], false],
  ['validateResponsePayload', ['invoke', { ok: true, value: sent }, invoke, 1], true],
  ['validateResponsePayload', ['getDriverStatus', { ...binding, available: true, connectionEpoch: 1 }, binding, 1], true],
  ['validateResponsePayload', ['getDriverStatus', { ...binding, accountId: 'other', available: false }, binding, 1], false],
  ['validateEnvelope', [event], true],
  ['validateEnvelope', [legacyLarge], true],
  ['validateEnvelope', [large], true],
  ['validateEnvelope', [excessive], false],
  ['validateEnvelope', [{ ...large, apiVersion: { major: 1, minor: 0 } }], false],
  ['validateEnvelope', [{ ...event, payload: { ...event.payload, eventId: 'other' } }], false],
  ['validateEnvelope', [req('ackDelivery', { deliveryId: 'delivery', outcome: 'accepted' })], true],
  ['validateEnvelope', [req('ackDelivery', { eventId: 'event', outcome: 'accepted' })], false],
]) {
  assert.deepEqual(runtimes.map(api => api[method](...args)), [expected, expected], method);
}
console.log(`API 1.0/1.1 contract files and validation outcomes match Cyrene ${hostCommit}`);
