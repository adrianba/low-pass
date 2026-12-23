import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo, Server } from 'node:net';
import * as oidc from 'openid-client';

const TENANT = '9188040d-6c67-4c5b-b112-36a304b66dad';
const CLIENT_ID = '00000000-0000-4000-8000-000000000000';
const CLIENT_SECRET = 'local-oidc-client-secret-for-tests-only';
interface Authorization {
  redirectUri: string;
  challenge: string;
  nonce: string;
}

function readBody(request: import('node:http').IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', chunk => {
      body += chunk;
      if (body.length > 8192) { request.destroy(); reject(new Error('OIDC test request too large.')); }
    });
    request.on('end', () => resolve(body));
    request.on('error', reject);
  });
}
function escapeAttribute(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

export class TestOidcProvider {
  private readonly pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
  private readonly codes = new Map<string, Authorization>();
  private readonly jwk = { ...this.pair.publicKey.export({ format: 'jwk' }), kid: 'low-pass-test-key', alg: 'RS256', use: 'sig' };
  private email: string | null = 'pilot@example.test';
  private tenant = TENANT;
  private tokenOverrides: Partial<{ iss: string; aud: string; nonce: string }> = {};
  private server: Server | null = null;
  private origin = '';

  setIdentity(email: string | null, tenant = TENANT): void { this.email = email; this.tenant = tenant; }
  setTokenOverrides(overrides: Partial<{ iss: string; aud: string; nonce: string }>): void {
    this.tokenOverrides = overrides;
  }
  clientId(): string { return CLIENT_ID; }
  clientSecret(): string { return CLIENT_SECRET; }

  async listen(): Promise<void> {
    this.server = createServer((request, response) => { void this.handle(request, response); });
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(0, '127.0.0.1', resolve);
    });
    const address = this.server.address() as AddressInfo;
    this.origin = `http://127.0.0.1:${address.port}`;
  }

  async configuration(): Promise<oidc.Configuration> {
    if (!this.origin) throw new Error('OIDC test provider is not listening.');
    return oidc.discovery(new URL(this.origin), CLIENT_ID, CLIENT_SECRET, undefined,
      { execute: [oidc.allowInsecureRequests], timeout: 5 });
  }

  async authorize(url: string): Promise<{ code: string; state: string }> {
    const parameters = new URL(url).searchParams;
    const redirectUri = parameters.get('redirect_uri');
    const state = parameters.get('state');
    const nonce = parameters.get('nonce');
    const challenge = parameters.get('code_challenge');
    if (parameters.get('client_id') !== CLIENT_ID || parameters.get('response_type') !== 'code' ||
      parameters.get('response_mode') !== 'form_post' || parameters.get('code_challenge_method') !== 'S256' ||
      !redirectUri || !state || !nonce || !challenge) throw new Error('Invalid OIDC authorization request.');
    const code = randomBytes(24).toString('base64url');
    this.codes.set(code, { redirectUri, challenge, nonce });
    return { code, state };
  }

  private async handle(request: import('node:http').IncomingMessage, response: import('node:http').ServerResponse) {
    const url = new URL(request.url ?? '/', this.origin);
    if (request.method === 'GET' && url.pathname === '/.well-known/openid-configuration') {
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({
        issuer: this.origin,
        authorization_endpoint: `${this.origin}/authorize`,
        token_endpoint: `${this.origin}/token`,
        jwks_uri: `${this.origin}/jwks`,
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        grant_types_supported: ['authorization_code'],
        token_endpoint_auth_methods_supported: ['client_secret_post'],
      }));
      return;
    }
    if (request.method === 'GET' && url.pathname === '/jwks') {
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ keys: [this.jwk] }));
      return;
    }
    if (request.method === 'GET' && url.pathname === '/authorize') {
      try {
        const authorization = await this.authorize(url.href);
        const redirect = url.searchParams.get('redirect_uri')!;
        response.setHeader('Content-Type', 'text/html; charset=utf-8');
        response.end(`<form method="post" action="${escapeAttribute(redirect)}"><input name="code" value="${authorization.code}"><input name="state" value="${authorization.state}"></form><script>document.forms[0].submit()</script>`);
      } catch {
        response.statusCode = 400; response.end();
      }
      return;
    }
    if (request.method === 'POST' && url.pathname === '/token') {
      try {
        const parameters = new URLSearchParams(await readBody(request));
        const code = parameters.get('code') ?? '';
        const authorization = this.codes.get(code);
        const verifier = parameters.get('code_verifier') ?? '';
        const clientId = parameters.get('client_id');
        const clientSecret = parameters.get('client_secret');
        if (!authorization || parameters.get('grant_type') !== 'authorization_code' ||
          parameters.get('redirect_uri') !== authorization.redirectUri || clientId !== CLIENT_ID ||
          clientSecret !== CLIENT_SECRET ||
          createHash('sha256').update(verifier).digest('base64url') !== authorization.challenge) {
          response.statusCode = 400; response.end(JSON.stringify({ error: 'invalid_grant' })); return;
        }
        this.codes.delete(code);
        const now = Math.floor(Date.now() / 1000);
        const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: this.jwk.kid, typ: 'JWT' })).toString('base64url');
        const claims = {
          iss: this.tokenOverrides.iss ?? this.origin, aud: this.tokenOverrides.aud ?? CLIENT_ID,
          sub: 'test-subject', iat: now, exp: now + 300,
          nonce: this.tokenOverrides.nonce ?? authorization.nonce, tid: this.tenant,
          ...(this.email === null ? {} : { email: this.email }),
        };
        const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
        const content = `${header}.${payload}`;
        const signature = sign('RSA-SHA256', Buffer.from(content), this.pair.privateKey).toString('base64url');
        response.setHeader('Content-Type', 'application/json');
        response.end(JSON.stringify({ access_token: randomBytes(24).toString('base64url'), token_type: 'Bearer',
          expires_in: 300, id_token: `${content}.${signature}` }));
      } catch {
        response.statusCode = 400; response.end(JSON.stringify({ error: 'invalid_request' }));
      }
      return;
    }
    response.statusCode = 404; response.end();
  }

  async close(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve, reject) => this.server!.close(error => error ? reject(error) : resolve()));
    this.server = null;
  }
}

export async function completeHostLogin(origin: string, provider: TestOidcProvider, submittedState?: string) {
  const login = await fetch(`${origin}/auth/login`, { redirect: 'manual' });
  if (login.status !== 303) throw new Error(`Test host sign-in could not start: ${login.status}`);
  const loginCookie = login.headers.get('set-cookie')?.match(/(?:^|,\s*)(?:low-pass-login-test|__Host-low-pass-login)=([^;,]+)/)?.[0]
    ?.trim();
  const location = login.headers.get('location');
  if (!loginCookie || !location) throw new Error('Test host sign-in did not create a bounded login transaction.');
  const authorization = await provider.authorize(location);
  const callback = await fetch(`${origin}/auth/callback`, { method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: loginCookie,
      Origin: new URL(location).origin },
    body: new URLSearchParams({ code: authorization.code, state: submittedState ?? authorization.state }) });
  return { callback, loginCookie, code: authorization.code, state: authorization.state };
}

export async function authenticateHost(origin: string, provider: TestOidcProvider): Promise<{ name: string; value: string }> {
  const { callback } = await completeHostLogin(origin, provider);
  if (callback.status !== 303 || callback.headers.get('location') !== '/?multiplayer=1') {
    throw new Error(`Test host sign-in did not complete: ${callback.status}`);
  }
  const sessionCookie = callback.headers.get('set-cookie')?.match(/(?:^|,\s*)(low-pass-session-test|__Host-low-pass-session)=([^;,]+)/);
  if (!sessionCookie) throw new Error('Test host sign-in did not create a session.');
  return { name: sessionCookie[1]!, value: sessionCookie[2]! };
}
