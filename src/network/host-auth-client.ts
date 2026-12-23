import { z } from 'zod';

const sessionResult = z.discriminatedUnion('authenticated', [
  z.strictObject({ authenticated: z.literal(false) }),
  z.strictObject({ authenticated: z.literal(true), email: z.email(), expiresInMs: z.number().positive() }),
]);
const activityResult = z.strictObject({ authenticated: z.literal(true), expiresInMs: z.number().positive() });

export class HostAuthClientError extends Error {
  constructor() { super('Host sign-in could not be confirmed. Try again.'); }
}

export class HostAuthClient {
  private async request(path: string, init: RequestInit): Promise<Response> {
    try {
      return await fetch(path, { ...init, cache: 'no-store', credentials: 'same-origin', redirect: 'error' });
    } catch {
      throw new HostAuthClientError();
    }
  }
  async session(): Promise<z.infer<typeof sessionResult>> {
    const response = await this.request('/api/auth/session', { method: 'GET' });
    if (!response.ok) throw new HostAuthClientError();
    try {
      const result = sessionResult.safeParse(await response.json());
      if (!result.success) throw new HostAuthClientError();
      return result.data;
    } catch {
      throw new HostAuthClientError();
    }
  }
  async logout(): Promise<void> {
    const response = await this.request('/api/auth/logout', { method: 'POST' });
    if (!response.ok && response.status !== 401) throw new HostAuthClientError();
  }
  async refreshActivity(): Promise<void> {
    const response = await this.request('/api/auth/session/activity', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    });
    if (!response.ok) throw new HostAuthClientError();
    try {
      const result = activityResult.safeParse(await response.json());
      if (!result.success) throw new HostAuthClientError();
    } catch {
      throw new HostAuthClientError();
    }
  }
}
