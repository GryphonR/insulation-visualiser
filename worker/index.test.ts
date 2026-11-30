// The Worker's front door: who gets past the origin check, the session check, the admin gate and the sign-in rate limit.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { testDb } from './d1-shim';

const s = vi.hoisted(() => ({ user: null as null | { id: string; email: string; emailVerified: boolean } }));
vi.mock('better-auth', () => ({
  betterAuth: () => ({ handler: async () => new Response('auth'), api: { getSession: async () => (s.user ? { user: s.user } : null) } }),
}));
vi.mock('better-auth/plugins/magic-link', () => ({ magicLink: () => ({}) }));
const { default: worker } = await import('./index');

let env: any;
const go = (path: string, init: RequestInit = {}) => worker.fetch(new Request(`https://insuliser.uk${path}`, init) as any, env, {} as any);

describe('worker gate', () => {
  beforeEach(() => {
    s.user = null;
    const hits = new Map<string, number>();
    env = {
      DB: testDb(), BETTER_AUTH_URL: 'https://insuliser.uk', ADMIN_EMAILS: 'owner@x.uk',
      SIGNIN_LIMIT: { limit: async ({ key }: { key: string }) => { const n = (hits.get(key) ?? 0) + 1; hits.set(key, n); return { success: n <= 5 }; } },
    };
  });

  it('refuses writes from another site, and anything without a session', async () => {
    s.user = { id: 'u', email: 'u@x.uk', emailVerified: true };
    expect((await go('/api/projects/p1', { method: 'PUT', headers: { Origin: 'https://evil.example' }, body: '{}' })).status).toBe(403);
    s.user = null;
    expect((await go('/api/projects')).status).toBe(401);
    expect((await go('/api/shared/nope')).status).toBe(404); // public: no session needed
  });

  it('hides the admin API from everyone but verified owners and admins', async () => {
    s.user = { id: 'u', email: 'someone@x.uk', emailVerified: true };
    expect((await go('/api/admin/me')).status).toBe(404);
    s.user = { id: 'o', email: 'Owner@x.uk', emailVerified: false };
    expect((await go('/api/admin/me')).status).toBe(404);
    s.user = { id: 'o', email: 'Owner@x.uk', emailVerified: true };
    expect(await (await go('/api/admin/me')).json()).toEqual({ email: 'Owner@x.uk', role: 'owner' });
  });

  it('limits sign-in requests', async () => {
    const signIn = () => go('/api/auth/sign-in/magic-link', { method: 'POST', body: JSON.stringify({ email: 'a@x.uk' }) });
    for (let i = 0; i < 5; i++) expect((await signIn()).status).toBe(200);
    expect((await signIn()).status).toBe(429);
  });
});
