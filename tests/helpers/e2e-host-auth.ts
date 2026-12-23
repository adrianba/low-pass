import type { BrowserContext } from '@playwright/test';

interface TestHostService {
  origin: string;
  authenticate?: () => Promise<{ name: string; value: string }>;
}

export async function authenticateTestHost(context: BrowserContext, service: TestHostService): Promise<boolean> {
  if (!service.authenticate) return false;
  const cookie = await service.authenticate();
  await context.addCookies([{ ...cookie, url: service.origin, httpOnly: true, sameSite: 'Lax' }]);
  return true;
}
