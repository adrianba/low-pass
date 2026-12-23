import { ClientAddresses } from './client-address.js';
import { readPrivateSecret, RoomConfigurationError } from './private-secret.js';
import { readTurnConfig } from './turn-config.js';
import type { TurnConfig } from './turn-config.js';
import { z } from 'zod';
import type { HostAuthConfig } from './host-auth.js';

export interface RoomConfig { origin: string; trustedProxyCidrs: readonly string[]; hostAuth: HostAuthConfig; turn?: TurnConfig }
export { RoomConfigurationError } from './private-secret.js';

export function readRoomConfig(env: NodeJS.ProcessEnv, staticRoot: string): RoomConfig {
  let origin: URL;
  try { origin = new URL(env.LOW_PASS_PUBLIC_ORIGIN ?? ''); }
  catch { throw new RoomConfigurationError('LOW_PASS_PUBLIC_ORIGIN must be a canonical HTTPS origin.'); }
  if (origin.origin !== env.LOW_PASS_PUBLIC_ORIGIN ||
    (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)))) {
    throw new RoomConfigurationError('LOW_PASS_PUBLIC_ORIGIN must be a canonical HTTPS origin (HTTP loopback for local tests only).');
  }
  const trustedProxyCidrs = (env.LOW_PASS_TRUSTED_PROXY_CIDRS ?? '').split(',').map(part => part.trim());
  try { new ClientAddresses(trustedProxyCidrs); }
  catch { throw new RoomConfigurationError('LOW_PASS_TRUSTED_PROXY_CIDRS must contain explicit non-universal proxy CIDRs.'); }
  const clientId = env.LOW_PASS_OIDC_CLIENT_ID ?? '';
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(clientId)) {
    throw new RoomConfigurationError('LOW_PASS_OIDC_CLIENT_ID must be a Microsoft application ID.');
  }
  const rawEmails = env.LOW_PASS_HOST_ALLOWED_EMAILS ?? '';
  const allowedEmails = rawEmails.split(',').map(email => email.trim().toLowerCase());
  if (rawEmails.length > 8192 || !allowedEmails.length || allowedEmails.length > 100 ||
    allowedEmails.some(email => !z.email().safeParse(email).success) ||
    new Set(allowedEmails).size !== allowedEmails.length) {
    throw new RoomConfigurationError('LOW_PASS_HOST_ALLOWED_EMAILS must contain 1-100 unique email addresses.');
  }
  const secret = readPrivateSecret(env.LOW_PASS_OIDC_CLIENT_SECRET_FILE, staticRoot,
    'LOW_PASS_OIDC_CLIENT_SECRET_FILE', 4096);
  try {
    return { origin: origin.origin, trustedProxyCidrs: Object.freeze(trustedProxyCidrs),
      hostAuth: { clientId, clientSecret: secret.toString('ascii'), allowedEmails: Object.freeze(allowedEmails),
        origin: origin.origin }, turn: readTurnConfig(env, staticRoot) };
  } finally { secret.fill(0); }
}
