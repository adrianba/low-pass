import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Request, RequestHandler, Response } from 'express';
import * as oidc from 'openid-client';

const SESSION_COOKIE = '__Host-low-pass-session';
const LOGIN_COOKIE = '__Host-low-pass-login';
const CONSUMER_TENANT = '9188040d-6c67-4c5b-b112-36a304b66dad';
export const HOST_SESSION_TTL_MS = 2 * 60 * 60_000;
const PENDING_TTL_MS = 10 * 60_000;
const MAX_SESSIONS = 1024;
const MAX_PENDING = 128;
const ISSUER = new URL(`https://login.microsoftonline.com/${CONSUMER_TENANT}/v2.0`);

export interface HostAuthConfig {
  clientId: string;
  clientSecret: string;
  allowedEmails: readonly string[];
  origin: string;
}
interface PendingLogin {
  state: string;
  nonce: string;
  verifier: string;
  expiresAt: number;
}
interface HostSession {
  email: string;
  expiresAt: number;
}
export class HostAuthenticationError extends Error {
  constructor(readonly code: 'unauthenticated' | 'capacity') { super(code); }
}

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const randomToken = () => randomBytes(32).toString('base64url');
function same(left: string, right: string): boolean {
  return timingSafeEqual(Buffer.from(digest(left), 'hex'), Buffer.from(digest(right), 'hex'));
}
function cookieValue(request: Request, name: string): string | null {
  const cookies = (request.headers.cookie ?? '').split(';').map(part => part.trim())
    .filter(part => part.startsWith(`${name}=`));
  if (cookies.length !== 1) return null;
  const value = cookies[0]!.slice(name.length + 1);
  return /^[A-Za-z0-9_-]{43}$/.test(value) ? value : null;
}
function formBody(request: Request): Map<string, string> {
  if (!/^application\/x-www-form-urlencoded(?:\s*;\s*charset=utf-8)?$/i.test(request.headers['content-type'] ?? '') ||
    !Buffer.isBuffer(request.body)) throw new Error('invalid_form');
  const form = new URLSearchParams(new TextDecoder('utf-8', { fatal: true }).decode(request.body));
  const values = new Map<string, string>();
  for (const [key, value] of form) {
    if (values.has(key) || values.size >= 12) throw new Error('invalid_form');
    values.set(key, value);
  }
  return values;
}

export class HostAuthentication {
  private readonly sessions = new Map<string, HostSession>();
  private readonly pending = new Map<string, PendingLogin>();
  private readonly allowedEmails: ReadonlySet<string>;
  private configuration: oidc.Configuration | null;
  private discovery: Promise<oidc.Configuration> | null = null;
  private closed = false;
  private readonly secure: boolean;
  private readonly sessionCookie: string;
  private readonly loginCookie: string;
  readonly handle: RequestHandler = (request, response, next) => {
    if (!['/auth/login', '/auth/callback', '/api/auth/session',
      '/api/auth/session/activity', '/api/auth/logout'].includes(request.path)) { next(); return; }
    void this.route(request, response).catch(error => {
      if (response.headersSent) { response.destroy(); return; }
      next(error);
    });
  };

  constructor(private readonly config: HostAuthConfig, private readonly warn: (message: string) => void,
    configuration: oidc.Configuration | null = null, private readonly clock: () => number = Date.now) {
    this.configuration = configuration;
    this.allowedEmails = new Set(config.allowedEmails);
    this.secure = new URL(config.origin).protocol === 'https:';
    this.sessionCookie = this.secure ? SESSION_COOKIE : 'low-pass-session-test';
    this.loginCookie = this.secure ? LOGIN_COOKIE : 'low-pass-login-test';
  }

  private async client(): Promise<oidc.Configuration> {
    if (this.closed) throw new Error('authentication_closed');
    if (this.configuration) return this.configuration;
    if (!this.discovery) {
      this.discovery = oidc.discovery(ISSUER, this.config.clientId, this.config.clientSecret, undefined,
        { timeout: 10 }).then(configuration => {
        this.configuration = configuration;
        return configuration;
      }).catch(error => {
        this.discovery = null;
        throw error;
      });
    }
    return this.discovery;
  }

  private session(request: Request): { key: string; value: string; session: HostSession } {
    const value = cookieValue(request, this.sessionCookie);
    const key = value ? digest(value) : '';
    const session = key ? this.sessions.get(key) : undefined;
    if (!value || !session || this.clock() >= session.expiresAt) {
      if (key) this.sessions.delete(key);
      throw new HostAuthenticationError('unauthenticated');
    }
    return { key, value, session };
  }

  authenticate(request: Request): { email: string } {
    return { email: this.session(request).session.email };
  }

  private cookie(name: string, value: string, maxAge: number): string {
    const sameSite = name === this.sessionCookie || !this.secure ? 'Lax' : 'None';
    return `${name}=${value}; Path=/; HttpOnly; SameSite=${sameSite}; Max-Age=${Math.floor(maxAge / 1000)}${this.secure ? '; Secure' : ''}`;
  }
  private clearCookie(response: Response, name: string): void {
    const sameSite = name === this.loginCookie && this.secure ? 'None' : 'Lax';
    response.append('Set-Cookie', `${name}=; Path=/; HttpOnly; SameSite=${sameSite}; Max-Age=0${this.secure ? '; Secure' : ''}`);
  }
  private originAllowed(request: Request): boolean {
    return request.headers.origin === this.config.origin && !request.url.includes('?');
  }
  private sweep(): void {
    const now = this.clock();
    for (const [key, value] of this.pending) if (now >= value.expiresAt) this.pending.delete(key);
    for (const [key, value] of this.sessions) if (now >= value.expiresAt) this.sessions.delete(key);
  }
  private async login(response: Response): Promise<void> {
    this.sweep();
    if (this.pending.size >= MAX_PENDING) { response.status(503).json({ error: 'capacity' }); return; }
    const verifier = oidc.randomPKCECodeVerifier();
    const challenge = await oidc.calculatePKCECodeChallenge(verifier);
    const state = oidc.randomState(), nonce = randomToken(), cookie = randomToken();
    const key = digest(cookie);
    const client = await this.client();
    const url = oidc.buildAuthorizationUrl(client, {
      redirect_uri: `${this.config.origin}/auth/callback`,
      response_type: 'code',
      response_mode: 'form_post',
      scope: 'openid email profile',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state,
      nonce,
    });
    this.pending.set(key, { state, nonce, verifier, expiresAt: this.clock() + PENDING_TTL_MS });
    response.append('Set-Cookie', this.cookie(this.loginCookie, cookie, PENDING_TTL_MS));
    response.redirect(303, url.href);
  }
  private async callback(request: Request, response: Response): Promise<void> {
    if (request.method !== 'POST') { response.set('Allow', 'POST').status(405).end(); return; }
    let form: Map<string, string>;
    try { form = formBody(request); }
    catch { response.status(400).end(); return; }
    const cookie = cookieValue(request, this.loginCookie), key = cookie ? digest(cookie) : '';
    const pending = key ? this.pending.get(key) : undefined;
    if (key) this.pending.delete(key);
    const state = form.get('state');
    if (!pending || !state || this.clock() >= pending.expiresAt || !same(state, pending.state)) {
      this.clearCookie(response, this.loginCookie);
      response.status(400).end();
      return;
    }
    if (form.has('error')) {
      this.clearCookie(response, this.loginCookie);
      response.redirect(303, '/?auth=failed&multiplayer=1');
      return;
    }
    const code = form.get('code');
    if (!code || code.length > 4096 || [...form.keys()].some(name => !['code', 'state', 'session_state'].includes(name))) {
      this.clearCookie(response, this.loginCookie);
      response.status(400).end();
      return;
    }
    try {
      const client = await this.client();
      const url = new URL('/auth/callback', this.config.origin);
      const body = new URLSearchParams();
      for (const [name, value] of form) body.append(name, value);
      const formRequest = new Request(url, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body,
      });
      const tokens = await oidc.authorizationCodeGrant(client, formRequest, {
        pkceCodeVerifier: pending.verifier,
        expectedState: pending.state,
        expectedNonce: pending.nonce,
      });
      const claims = tokens.claims();
      const email = claims?.email;
      if (claims?.tid !== CONSUMER_TENANT || typeof email !== 'string' || email.length > 254 ||
        email.trim() !== email || !this.allowedEmails.has(email.toLowerCase())) {
        this.clearCookie(response, this.loginCookie);
        response.redirect(303, '/?auth=denied&multiplayer=1');
        return;
      }
      this.sweep();
      if (this.sessions.size >= MAX_SESSIONS) throw new HostAuthenticationError('capacity');
      const sessionToken = randomToken(), sessionKey = digest(sessionToken);
      this.sessions.set(sessionKey, { email: email.toLowerCase(), expiresAt: this.clock() + HOST_SESSION_TTL_MS });
      this.clearCookie(response, this.loginCookie);
      response.append('Set-Cookie', this.cookie(this.sessionCookie, sessionToken, HOST_SESSION_TTL_MS));
      response.redirect(303, '/?multiplayer=1');
    } catch {
      this.clearCookie(response, this.loginCookie);
      this.warn('Microsoft sign-in failed; details withheld.');
      response.redirect(303, '/?auth=failed&multiplayer=1');
    }
  }
  private async route(request: Request, response: Response): Promise<void> {
    if (this.closed) { response.status(503).json({ error: 'service_error' }); return; }
    if (request.path === '/auth/login') {
      if (request.method !== 'GET') { response.set('Allow', 'GET').status(405).end(); return; }
      if (request.url.includes('?')) { response.status(400).end(); return; }
      try { await this.login(response); }
      catch {
        this.warn('Microsoft sign-in discovery failed; details withheld.');
        response.status(503).json({ error: 'service_error' });
      }
      return;
    }
    if (request.path === '/auth/callback') { await this.callback(request, response); return; }
    if (request.path === '/api/auth/session') {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        response.set('Allow', 'GET, HEAD').status(405).json({ error: 'method_not_allowed' }); return;
      }
      try {
        const { session } = this.session(request);
        response.json({ authenticated: true, email: session.email, expiresInMs: session.expiresAt - this.clock() });
      } catch (error) {
        if (!(error instanceof HostAuthenticationError)) throw error;
        response.json({ authenticated: false });
      }
      return;
    }
    if (request.method !== 'POST') { response.set('Allow', 'POST').status(405).json({ error: 'method_not_allowed' }); return; }
    if (!this.originAllowed(request)) { response.status(403).json({ error: 'origin_rejected' }); return; }
    try {
      const { key, value, session } = this.session(request);
      if (request.path === '/api/auth/logout') {
        this.sessions.delete(key);
        this.clearCookie(response, this.sessionCookie);
        response.status(204).end();
        return;
      }
      if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers['content-type'] ?? '') ||
        !Buffer.isBuffer(request.body)) { response.status(415).json({ error: 'json_required' }); return; }
      let body: unknown;
      try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(request.body)); }
      catch { response.status(400).json({ error: 'invalid_json' }); return; }
      if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 0) {
        response.status(400).json({ error: 'invalid_request' }); return;
      }
      session.expiresAt = this.clock() + HOST_SESSION_TTL_MS;
      response.append('Set-Cookie', this.cookie(this.sessionCookie, value, HOST_SESSION_TTL_MS));
      response.json({ authenticated: true, expiresInMs: HOST_SESSION_TTL_MS });
    } catch (error) {
      if (!(error instanceof HostAuthenticationError)) throw error;
      response.status(error.code === 'unauthenticated' ? 401 : 503).json({ error: error.code });
    }
  }
  close(): void {
    this.closed = true;
    this.sessions.clear();
    this.pending.clear();
  }
}
