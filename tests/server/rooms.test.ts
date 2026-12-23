import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { RoomStore, ROOM_LIMITS } from '../../server/room-store.js';
import { ClientAddresses } from '../../server/client-address.js';
import { RoomLimits } from '../../server/room-limits.js';
import { ApplicationService } from '../../server/application.js';
import { readServiceConfig } from '../../server/config.js';
import { invitationRequest, roomView } from '../../shared/protocol/rooms.js';
import { assetFixture } from './fixtures.js';
import { authenticateHost, completeHostLogin, TestOidcProvider } from '../helpers/oidc-provider.js';
import { HOST_SESSION_TTL_MS } from '../../server/host-auth.js';
import { RoomClient } from '../../src/network/room-client.js';

const clientSecret = 'private-test-oidc-client-secret-for-local-tests';
const clientId = '00000000-0000-4000-8000-000000000000';
const trusted = ['127.0.0.1/32', '173.245.48.0/20'];
const source = '203.0.113.10';
let staticRoot: string, privateRoot: string, secretFile: string, oidcProvider: TestOidcProvider;
let oidcConfiguration: Awaited<ReturnType<TestOidcProvider['configuration']>>;
const services: ApplicationService[] = [];
beforeAll(async () => {
  staticRoot = await assetFixture(); privateRoot = await mkdtemp(join(tmpdir(), 'low-pass-room-test-'));
  secretFile = join(privateRoot, 'oidc-client-secret');
  await writeFile(secretFile, clientSecret + '\n', { mode: 0o600 });
  oidcProvider = new TestOidcProvider();
  await oidcProvider.listen(); oidcConfiguration = await oidcProvider.configuration();
});
afterEach(async () => { vi.restoreAllMocks(); vi.useRealTimers(); await Promise.all(services.splice(0).map(service => service.close())); });
afterAll(async () => {
  await rm(staticRoot, { recursive: true, force: true }); await rm(privateRoot, { recursive: true, force: true });
  await oidcProvider.close();
});
const env = () => ({ LOW_PASS_STATIC_ROOT: staticRoot, LOW_PASS_MULTIPLAYER_ENABLED: 'true',
  LOW_PASS_PUBLIC_ORIGIN: 'https://low-pass.example', LOW_PASS_TRUSTED_PROXY_CIDRS: trusted.join(','),
  LOW_PASS_OIDC_CLIENT_ID: clientId, LOW_PASS_OIDC_CLIENT_SECRET_FILE: secretFile,
  LOW_PASS_HOST_ALLOWED_EMAILS: 'pilot@example.test' });
function request(remote: string, forwarded?: string) {
  const socket = new Socket(); Object.defineProperty(socket, 'remoteAddress', { value: remote });
  const message = new IncomingMessage(socket);
  if (forwarded !== undefined) message.headers['x-forwarded-for'] = forwarded;
  return message;
}
async function start(settings: NodeJS.ProcessEnv = env()) {
  const warnings: string[] = [], serviceConfig = readServiceConfig(settings);
  warnings.push(...serviceConfig.warnings);
  const service = new ApplicationService({ ...serviceConfig, port: 0 }, message => warnings.push(message),
    { oidcConfiguration });
  services.push(service);
  const origin = `http://127.0.0.1:${await service.listen()}`;
  const post = (path: string, data: unknown = {}, credential?: string, headers: Record<string, string> = {},
    cookie?: { name: string; value: string }) =>
    fetch(origin + '/api/multiplayer/' + path, { method: 'POST', headers: {
      'Content-Type': 'application/json', Origin: 'https://low-pass.example', 'X-Forwarded-For': `${source},173.245.48.5`,
      ...(credential ? { Authorization: `Bearer ${credential}` } : {}), ...headers,
      ...(cookie ? { Cookie: `${cookie.name}=${cookie.value}` } : {}),
    }, body: JSON.stringify(data) });
  return { origin, post, service, warnings };
}
function host(store: RoomStore, address = source) {
  return store.create(store.authorize(address, address).capability, address, address);
}
const code = (value: string) => invitationRequest.parse({ invitation: value }).invitation;

describe('explicit proxy trust', () => {
  it('uses the nearest untrusted client, not spoofed prefixes or CF-Connecting-IP', () => {
    const addresses = new ClientAddresses(trusted);
    const req = request('::ffff:7f00:1', `198.51.100.99,${source},173.245.48.5`);
    req.headers['cf-connecting-ip'] = '198.51.100.1';
    expect(addresses.read(req)).toBe(source);
    expect(addresses.read(request('127.0.0.1', `198.51.100.99,${source}`))).toBe(source);
    expect(addresses.read(request('127.0.0.1', '2001:0db8:0:0::1,173.245.48.5'))).toBe('2001:db8::1');
    for (const req of [request(source, '198.51.100.99'), request('127.0.0.1'),
      request('127.0.0.1', 'garbage'), request('127.0.0.1', Array(17).fill(source).join(',')),
      request('127.0.0.1', '173.245.48.5')]) expect(() => addresses.read(req)).toThrow();
    for (const ranges of [[], ['0.0.0.0/0'], ['::/0'], ['127.0.0.1'], ['::1/129']]) expect(() => new ClientAddresses(ranges)).toThrow();
  });
});

describe('bounded private room state', () => {
  it('requires a one-use session-bound host grant and admits exactly one guest with separate capabilities', () => {
    const store = new RoomStore(() => 0);
    const grant = store.authorize(source, 'host-session');
    expect(() => store.create(grant.capability, source, 'other-session')).toThrow('invalid_capability');
    const room = store.create(grant.capability, 'other-source', 'host-session');
    expect(() => store.create(grant.capability, source, 'host-session')).toThrow('invalid_capability');
    const guest = store.join(code(room.invitation));
    expect(new Set([grant.capability, room.capability, guest.capability, room.invitation]).size).toBe(4);
    expect(() => store.join(code(room.invitation))).toThrow('room_full');
    expect(() => store.authenticate(guest.capability, true)).toThrow('admission_required');
    expect(() => store.admit(guest.capability, guest.room.participantId, true)).toThrow('host_required');
    expect(() => store.admit(room.capability, 'stale-id', true)).toThrow('stale_admission');
    expect(store.admit(room.capability, guest.room.participantId, true).state).toBe('admitted');
    expect(store.authenticate(guest.capability, true)).toMatchObject({ role: 'guest', admitted: true });
    expect(() => store.rotate(room.capability)).toThrow('room_full');
    store.leave(guest.capability);
    expect(() => store.status(room.capability)).toThrow('room_closed');
    expect(store.counts).toMatchObject({ rooms: 0, members: 0, invitations: 0 });
  });

  it('revokes pending admission and old invitations without allowing a replacement after admission', () => {
    const store = new RoomStore(() => 0), first = host(store);
    const guest = store.join(code(first.invitation));
    store.admit(first.capability, guest.room.participantId, false);
    expect(() => store.status(guest.capability)).toThrow('admission_denied');
    expect(() => store.join(code(first.invitation))).toThrow('invalid_invitation');
    const replacement = store.rotate(first.capability);
    expect(replacement.invitation).not.toBe(first.invitation);
    const pending = store.join(code(replacement.invitation));
    store.rotate(first.capability);
    expect(() => store.status(pending.capability)).toThrow('invitation_revoked');
    store.close();
    expect(store.counts).toEqual({ rooms: 0, grants: 0, members: 0, invitations: 0, tombstones: 0 });
  });

  it('expires grants, pending admissions, invitations and abandoned rooms with bounded capacity', () => {
    let now = 0;
    const store = new RoomStore(() => now), grant = store.authorize(source, source);
    now = ROOM_LIMITS.grantMs; expect(() => store.create(grant.capability, source, source)).toThrow('invalid_capability');
    const first = host(store), guest = store.join(code(first.invitation));
    now += ROOM_LIMITS.pendingMs;
    expect(() => store.status(guest.capability)).toThrow('admission_expired');
    const invite = store.rotate(first.capability);
    now += ROOM_LIMITS.invitationMs;
    expect(() => store.join(code(invite.invitation))).toThrow('invitation_expired');
    now += ROOM_LIMITS.idleMs; store.sweep();
    expect(store.counts.rooms).toBe(0);
    for (let i = 0; i < ROOM_LIMITS.rooms; i++) host(store, `source-${i}`);
    expect(() => host(store, 'overflow')).toThrow('capacity');
    store.close();
    const grantStore = new RoomStore(() => 0);
    for (let i = 0; i < ROOM_LIMITS.grants; i++) grantStore.authorize(`source-${i}`, source);
    expect(() => grantStore.authorize('overflow', source)).toThrow('capacity');
    grantStore.close();
  });

  it('caps rate-limit bookkeeping and recovers expired buckets', () => {
    let now = 0;
    const limits = new RoomLimits(() => now);
    limits.take('source', 1); expect(() => limits.take('source', 1)).toThrow('rate_limited');
    for (let i = 1; i < 2048; i++) limits.take(`source-${i}`, 1);
    expect(() => limits.take('overflow', 1)).toThrow('capacity');
    now = 60_000; limits.sweep(); expect(limits.size).toBe(0);
    limits.take('source', 1); limits.clear(); expect(limits.size).toBe(0);
  });
});

describe('real private room HTTP boundary', () => {
  it('creates a room for the signed-in host when the trusted proxy reports a changed client address', async () => {
    const { origin } = await start();
    const cookie = await authenticateHost(origin, oidcProvider);
    const client = new RoomClient((input, init) => {
      const path = String(input), headers = new Headers(init?.headers);
      headers.set('Origin', 'https://low-pass.example');
      headers.set('X-Forwarded-For', `${path.endsWith('/rooms') ? '203.0.113.11' : source},173.245.48.5`);
      if (init?.credentials === 'same-origin') headers.set('Cookie', `${cookie.name}=${cookie.value}`);
      return fetch(origin + path, { ...init, headers });
    });
    const grant = await client.authorize();
    await expect(client.create(grant.capability)).resolves.toMatchObject({ room: { role: 'host', state: 'waiting' } });
  });

  it('rejects wrong OAuth state and consumes each callback transaction once', async () => {
    const { origin } = await start();
    const rejected = await completeHostLogin(origin, oidcProvider, 'wrong-state');
    expect(rejected.callback.status).toBe(400);
    const replay = await fetch(origin + '/auth/callback', { method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: rejected.loginCookie },
      body: new URLSearchParams({ code: rejected.code, state: rejected.state }) });
    expect(replay.status).toBe(400);
    expect(await (await fetch(origin + '/api/auth/session', {
      headers: { Cookie: `low-pass-session-test=${'a'.repeat(43)}` },
    })).json()).toEqual({ authenticated: false });
  });

  it.each([
    ['wrong consumer tenant', 'pilot@example.test', '00000000-0000-4000-8000-000000000000', {}, '/?auth=denied'],
    ['missing email', null, '9188040d-6c67-4c5b-b112-36a304b66dad', {}, '/?auth=denied'],
    ['unlisted email', 'other@example.test', '9188040d-6c67-4c5b-b112-36a304b66dad', {}, '/?auth=denied'],
    ['wrong issuer', 'pilot@example.test', '9188040d-6c67-4c5b-b112-36a304b66dad', { iss: 'https://other.example' }, '/?auth=failed'],
    ['wrong audience', 'pilot@example.test', '9188040d-6c67-4c5b-b112-36a304b66dad', { aud: 'other-client' }, '/?auth=failed'],
    ['wrong nonce', 'pilot@example.test', '9188040d-6c67-4c5b-b112-36a304b66dad', { nonce: 'wrong-nonce' }, '/?auth=failed'],
  ] as const)('fails closed for %s', async (_name, email, tenant, overrides, expectedLocation) => {
    oidcProvider.setIdentity(email, tenant);
    oidcProvider.setTokenOverrides(overrides);
    const { origin, warnings } = await start();
    const { callback } = await completeHostLogin(origin, oidcProvider);
    expect(callback.status).toBe(303);
    expect(callback.headers.get('location')).toBe(`${expectedLocation}&multiplayer=1`);
    expect(callback.headers.get('set-cookie')).not.toContain('low-pass-session-test=');
    expect(await (await fetch(origin + '/api/auth/session')).json()).toEqual({ authenticated: false });
    expect(warnings.join(' ')).not.toContain('pilot@example.test');
  });

  it('starts a two-hour host session and resets expiry while a room or game is active', async () => {
    let now = 1_800_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    oidcProvider.setIdentity('pilot@example.test');
    oidcProvider.setTokenOverrides({});
    const { origin } = await start(), cookie = await authenticateHost(origin, oidcProvider);
    const headers = { Cookie: `${cookie.name}=${cookie.value}` };
    const session = async () => fetch(origin + '/api/auth/session', { headers });
    expect(await (await session()).json()).toEqual({
      authenticated: true, email: 'pilot@example.test', expiresInMs: HOST_SESSION_TTL_MS,
    });
    now += HOST_SESSION_TTL_MS - 1000;
    const activity = await fetch(origin + '/api/auth/session/activity', { method: 'POST',
      headers: { ...headers, Origin: 'https://low-pass.example', 'Content-Type': 'application/json' }, body: '{}' });
    expect(activity.status).toBe(200);
    expect(await activity.json()).toEqual({ authenticated: true, expiresInMs: HOST_SESSION_TTL_MS });
    now += HOST_SESSION_TTL_MS - 1000;
    expect((await (await session()).json()).authenticated).toBe(true);
    const closed = await fetch(origin + '/api/auth/session/activity', { method: 'POST',
      headers: { ...headers, Origin: 'https://low-pass.example', 'Content-Type': 'application/json' }, body: '{}' });
    expect(closed.status).toBe(200);
    now += HOST_SESSION_TTL_MS;
    expect(await (await session()).json()).toEqual({ authenticated: false });

    const fresh = await authenticateHost(origin, oidcProvider);
    const logout = await fetch(origin + '/api/auth/logout', { method: 'POST',
      headers: { Origin: 'https://low-pass.example', Cookie: `${fresh.name}=${fresh.value}` } });
    expect(logout.status).toBe(204);
    expect(await (await fetch(origin + '/api/auth/session', {
      headers: { Cookie: `${fresh.name}=${fresh.value}` },
    })).json()).toEqual({ authenticated: false });
  });

  it('authorizes, atomically reserves a guest, admits, and revokes both capabilities on leave', async () => {
    const { post, origin, service, warnings } = await start();
    expect(await (await fetch(origin + '/api/multiplayer/capabilities')).json()).toEqual({ multiplayer: false, reason: 'not_implemented', rooms: true, signaling: true, turn: false });
    const cookie = await authenticateHost(origin, oidcProvider);
    const authorization = await post('host-authorizations', {}, undefined, {}, cookie);
    expect(authorization.status).toBe(201);
    const grant = await authorization.json();
    expect(await (await post('rooms', {}, grant.capability)).json()).toEqual({ error: 'unauthenticated' });
    const otherSession = await authenticateHost(origin, oidcProvider);
    expect(await (await post('rooms', {}, grant.capability, {}, otherSession)).json()).toEqual({ error: 'invalid_capability' });
    const created = await post('rooms', {}, grant.capability, {}, cookie);
    expect(created.status).toBe(201); expect(created.headers.get('cache-control')).toBe('no-store');
    const host = await created.json();
    expect(roomView.parse(host.room).role).toBe('host');
    const attempts = await Promise.all([post('join', { invitation: host.invitation.toLowerCase() }), post('join', { invitation: host.invitation })]);
    expect(attempts.map(r => r.status).sort()).toEqual([201, 409]);
    const guest = await attempts.find(r => r.status === 201)!.json();
    expect((await post('room/admission', { participantId: guest.room.participantId, admit: true }, guest.capability)).status).toBe(403);
    expect((await post('room/admission', { participantId: guest.room.participantId, admit: true }, host.capability)).status).toBe(200);
    expect(service.rooms!.store.authenticate(guest.capability, true).role).toBe('guest');
    expect((await post('room/invitation', {}, host.capability)).status).toBe(409);
    expect((await post('room/leave', {}, host.capability)).status).toBe(204);
    expect((await post('room/status', {}, guest.capability)).status).toBe(401);
    expect((await fetch(origin + '/')).status).toBe(200);
    expect(warnings).toEqual([]);
  });

  it('rejects spoofing, cross-origin access, query credentials, oversized bodies and invalid JSON', async () => {
    const { post, origin } = await start(), cookie = await authenticateHost(origin, oidcProvider);
    expect((await post('host-authorizations', {}, undefined, { Origin: 'https://other.example' }, cookie)).status).toBe(403);
    expect((await post('host-authorizations', {}, undefined, { 'X-Forwarded-For': '' }, cookie)).status).toBe(403);
    expect((await post('host-authorizations?capability=not-a-real-token', {}, undefined, {}, cookie)).status).toBe(400);
    expect((await post('host-authorizations', { value: 'x'.repeat(17 * 1024) }, undefined, {}, cookie)).status).toBe(413);
    expect((await post('host-authorizations', {}, undefined, { 'Content-Type': 'text/plain' }, cookie)).status).toBe(415);
    expect((await post('host-authorizations')).status).toBe(401);
    expect((await fetch(origin + '/api/multiplayer/rooms')).status).toBe(405);
    expect((await fetch(origin + '/api/multiplayer/host-authorizations', { method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://low-pass.example', 'X-Forwarded-For': `${source},173.245.48.5` },
      body: '{' })).status).toBe(400);
    for (let i = 0; i < 4; i++) {
      expect((await post('host-authorizations', {}, undefined,
        { 'X-Forwarded-For': `${source},173.245.48.5` })).status).toBe(401);
    }
    const limited = await post('host-authorizations', {}, undefined, {}, cookie);
    expect(limited.status).toBe(429); expect(limited.headers.get('retry-after')).toBe('60');
    const other = await post('host-authorizations', {}, undefined, { 'X-Forwarded-For': '203.0.113.11,173.245.48.5' }, cookie);
    expect(other.status).toBe(201);
    const auth = await other.json();
    expect(await (await post('rooms', {}, auth.capability)).json()).toEqual({ error: 'unauthenticated' });
  });

  it('keeps solo healthy with invalid optional configuration and an untrusted immediate proxy', async () => {
    for (const override of [{ LOW_PASS_PUBLIC_ORIGIN: 'https://secret.example/path' },
      { LOW_PASS_TRUSTED_PROXY_CIDRS: '0.0.0.0/0' }, { LOW_PASS_OIDC_CLIENT_SECRET_FILE: '/missing/private-file' }]) {
      const { origin } = await start({ ...env(), ...override });
      expect((await fetch(origin + '/')).status).toBe(200);
      expect((await fetch(origin + '/healthz')).status).toBe(200);
      expect((await fetch(origin + '/api/multiplayer/readyz')).status).toBe(503);
    }
    const { post } = await start({ ...env(), LOW_PASS_TRUSTED_PROXY_CIDRS: '10.0.0.0/8' });
    expect((await post('host-authorizations')).status).toBe(403);
    const publicSecret = join(staticRoot, 'public-secret');
    await writeFile(publicSecret, clientSecret);
    expect(readServiceConfig({ ...env(), LOW_PASS_OIDC_CLIENT_SECRET_FILE: publicSecret }).multiplayer.status).toBe('unavailable');
    const blocked = await start({ ...env(), LOW_PASS_OIDC_CLIENT_SECRET_FILE: publicSecret });
    expect((await fetch(blocked.origin + '/public-secret')).status).toBe(404);
    expect((await fetch(blocked.origin + '/healthz')).status).toBe(200);
    await rm(publicSecret);
  });

  it('ignores the retired hosting-code setting with a startup warning', () => {
    const legacyPath = '/run/secrets/low-pass-hosting-code';
    const config = readServiceConfig({ LOW_PASS_HOSTING_CODE_FILE: legacyPath });
    expect(config.multiplayer.status).toBe('disabled');
    expect(config.privateFiles).toContain(legacyPath);
    expect(config.warnings).toEqual(['LOW_PASS_HOSTING_CODE_FILE is ignored; host access now uses Microsoft sign-in.']);
  });

  it('contains a room-maintenance failure without killing static serving', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { origin, post, service, warnings } = await start();
    vi.spyOn(service.rooms!.store, 'sweep').mockImplementationOnce(() => { throw new Error('Internal failure'); });
    vi.advanceTimersByTime(1000);
    expect(service.rooms!.available).toBe(false);
    expect(warnings).toEqual(['Multiplayer room maintenance failed; rooms disabled until restart.']);
    expect((await fetch(origin + '/healthz')).status).toBe(200);
    expect((await fetch(origin + '/api/multiplayer/readyz')).status).toBe(503);
    expect((await post('host-authorizations')).status).toBe(503);
  });
});
