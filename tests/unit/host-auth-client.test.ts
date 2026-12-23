import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostAuthClient, HostAuthClientError } from '../../src/network/host-auth-client.js';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('host authentication client', () => {
  it('uses same-origin cookies for session, refresh and logout', async () => {
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ authenticated: true, email: 'pilot@example.test', expiresInMs: 7200000 }))
      .mockResolvedValueOnce(Response.json({ authenticated: true, expiresInMs: 7200000 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', request);
    const client = new HostAuthClient();
    expect(await client.session()).toEqual({
      authenticated: true, email: 'pilot@example.test', expiresInMs: 7200000,
    });
    await client.refreshActivity();
    await client.logout();
    expect(request.mock.calls.map(([url]) => url)).toEqual([
      '/api/auth/session', '/api/auth/session/activity', '/api/auth/logout',
    ]);
    for (const [, init] of request.mock.calls) {
      expect(init).toMatchObject({ credentials: 'same-origin', cache: 'no-store', redirect: 'error' });
    }
    expect(request.mock.calls[1]?.[1]).toMatchObject({ method: 'POST', body: '{}' });
  });

  it('fails closed on invalid session responses and transport errors', async () => {
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ authenticated: true, email: 'not-an-email', expiresInMs: 7200000 }))
      .mockRejectedValueOnce(new TypeError('private transport details'));
    vi.stubGlobal('fetch', request);
    const client = new HostAuthClient();
    await expect(client.session()).rejects.toBeInstanceOf(HostAuthClientError);
    await expect(client.refreshActivity()).rejects.toBeInstanceOf(HostAuthClientError);
  });
});
