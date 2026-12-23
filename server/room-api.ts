import type { Request, RequestHandler } from 'express';
import type { IncomingMessage } from 'node:http';
import { admissionRequest, capability, emptyRequest, invitationRequest } from '../shared/protocol/rooms.js';
import type { RoomConfig } from './room-config.js';
import { ClientAddresses } from './client-address.js';
import { RoomError, RoomStore } from './room-store.js';
import { RoomLimits } from './room-limits.js';
import { TurnCredentials, TURN_LIMITS } from './turn-credentials.js';
import { HostAuthentication, HostAuthenticationError } from './host-auth.js';
import type { Configuration } from 'openid-client';

const paths = new Set(['/api/multiplayer/host-authorizations', '/api/multiplayer/rooms', '/api/multiplayer/join',
  '/api/multiplayer/room/status', '/api/multiplayer/room/admission', '/api/multiplayer/room/invitation', '/api/multiplayer/room/leave',
  '/api/multiplayer/room/ice']);

function bearer(request: Request): string {
  const match = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(request.headers.authorization ?? '');
  if (!match || !capability.safeParse(match[1]).success) throw new RoomError('invalid_capability', 401);
  return match[1]!;
}
function body(request: Request): unknown {
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers['content-type'] ?? '')) throw new RoomError('json_required', 415);
  if (!Buffer.isBuffer(request.body)) throw new RoomError('invalid_json', 400);
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(request.body)); }
  catch { throw new RoomError('invalid_json', 400); }
}

export class RoomApi {
  readonly store: RoomStore;
  readonly turn: TurnCredentials | null;
  readonly authentication: HostAuthentication;
  private readonly addresses: ClientAddresses;
  private readonly limits = new RoomLimits();
  private readonly sweep: ReturnType<typeof setInterval>;
  private failed = false;
  get available(): boolean { return !this.failed; }
  signalingSource(request: IncomingMessage): string {
    if (!this.available) throw new RoomError('rooms_unavailable', 503);
    this.limits.take('upgrade-global', 120);
    if (request.headers.origin !== this.config.origin) throw new RoomError('origin_rejected', 403);
    let source: string;
    try { source = this.addresses.read(request); }
    catch { throw new RoomError('invalid_proxy_chain', 403); }
    this.limits.take(`upgrade:${source}`, 30);
    return source;
  }
  signalingMessage(source: string, member?: { roomId: string; participantId: string }): void {
    this.limits.take('signal-global', 8192); this.limits.take(`signal-source:${source}`, 1024);
    if (member) {
      this.limits.take(`signal-room:${member.roomId}`, 512);
      this.limits.take(`signal-member:${member.participantId}`, 256);
    }
  }
  constructor(private readonly config: RoomConfig, warn: (message: string) => void,
    oidcConfiguration: Configuration | null = null) {
    this.store = new RoomStore();
    this.addresses = new ClientAddresses(config.trustedProxyCidrs);
    this.authentication = new HostAuthentication(config.hostAuth, warn, oidcConfiguration);
    this.turn = config.turn ? new TurnCredentials(config.turn, this.store, warn) : null;
    this.sweep = setInterval(() => {
      try { this.store.sweep(); this.limits.sweep(); this.turn?.checkClock(); }
      catch {
        this.failed = true; clearInterval(this.sweep); this.turn?.close(); this.store.close(); this.limits.clear();
        warn('Multiplayer room maintenance failed; rooms disabled until restart.');
      }
    }, 1000);
    this.sweep.unref();
  }
  readonly handle: RequestHandler = (request, response, next) => {
    if (!paths.has(request.path)) { next(); return; }
    try {
      if (this.failed) throw new RoomError('rooms_unavailable', 503);
      if (request.method !== 'POST') {
        response.set('Allow', 'POST'); throw new RoomError('method_not_allowed', 405);
      }
      this.limits.take('all', 4096);
      if (request.url.includes('?')) throw new RoomError('query_not_allowed', 400);
      if (request.headers.origin !== this.config.origin) throw new RoomError('origin_rejected', 403);
      let source: string;
      try { source = this.addresses.read(request); }
      catch { throw new RoomError('invalid_proxy_chain', 403); }
      this.limits.take(`source:${source}`, 240);
      const data = body(request);
      if (request.path === '/api/multiplayer/host-authorizations') {
        this.limits.take('host-global', 60); this.limits.take(`host:${source}`, 5);
        if (!emptyRequest.safeParse(data).success) throw new RoomError('invalid_request', 400);
        response.status(201).json(this.store.authorize(source, this.authentication.authenticate(request))); return;
      }
      if (request.path === '/api/multiplayer/join') {
        this.limits.take('join-global', 120); this.limits.take(`join:${source}`, 10);
        const parsed = invitationRequest.safeParse(data);
        if (!parsed.success) throw new RoomError('invalid_request', 400);
        response.status(201).json(this.store.join(parsed.data.invitation)); return;
      }
      const credential = bearer(request);
      if (request.path !== '/api/multiplayer/rooms') {
        const member = this.store.authenticate(credential);
        this.limits.take(`room:${member.roomId}`, 240);
        this.limits.take(`member:${member.participantId}`, 120);
      }
      if (request.path === '/api/multiplayer/room/admission') {
        const parsed = admissionRequest.safeParse(data);
        if (!parsed.success) throw new RoomError('invalid_request', 400);
        response.json({ room: this.store.admit(credential, parsed.data.participantId, parsed.data.admit) }); return;
      }
      if (!emptyRequest.safeParse(data).success) throw new RoomError('invalid_request', 400);
      if (request.path === '/api/multiplayer/room/ice') {
        const member = this.store.authenticate(credential, true);
        this.limits.take('turn-global', 120); this.limits.take(`turn-source:${source}`, 20);
        this.limits.take(`turn-room:${member.roomId}`, 8); this.limits.take(`turn-member:${member.participantId}`, 4);
        if (!this.turn) throw new RoomError('turn_unavailable', 503);
        response.json(this.turn.issue(credential));
      } else if (request.path === '/api/multiplayer/rooms') {
        this.limits.take(`create:${source}`, 4, 10 * 60_000);
        response.status(201).json(this.store.create(credential, source, this.authentication.authenticate(request)));
      } else if (request.path === '/api/multiplayer/room/status') {
        response.json({ room: this.store.status(credential) });
      } else if (request.path === '/api/multiplayer/room/invitation') {
        response.json(this.store.rotate(credential));
      } else {
        this.store.leave(credential); response.status(204).end();
      }
    } catch (error) {
      if (error instanceof HostAuthenticationError) {
        response.status(error.code === 'unauthenticated' ? 401 : 503).json({ error: error.code }); return;
      }
      if (!(error instanceof RoomError)) { next(error); return; }
      if (error.status === 429) response.set('Retry-After', '60');
      if (error.code === 'turn_clock_error') response.set('Retry-After', String(Math.ceil(TURN_LIMITS.recoveryMs / 1000)));
      response.status(error.status).json({ error: error.code });
    }
  };
  close(): void {
    this.failed = true; clearInterval(this.sweep); this.turn?.close(); this.store.close();
    this.authentication.close(); this.limits.clear();
  }
}
