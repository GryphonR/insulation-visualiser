// Cloud sync between two devices, each with its own localStorage, against the real sync API on an in-memory database.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../worker/api';
import { testDb } from '../../worker/d1-shim';

class Mem {
  m = new Map<string, string>();
  get length() { return this.m.size; }
  key(i: number) { return [...this.m.keys()][i] ?? null; }
  getItem(k: string) { return this.m.get(k) ?? null; }
  setItem(k: string, v: string) { this.m.set(k, String(v)); }
  removeItem(k: string) { this.m.delete(k); }
}

let db: D1Database;
const g = globalThis as any;

/** A fresh device: its own storage and its own copy of the app's modules, signed in as alice and synced once. */
async function device() {
  const store = new Mem();
  g.localStorage = store;
  vi.resetModules();
  const sync = await import('./sync'), projects = await import('./projects'), scen = await import('./house-scenarios');
  const use = () => { g.localStorage = store; };
  await sync.startSync();
  return {
    /** Run `fn` as this device. */
    async on<T>(fn: () => T | Promise<T>) { use(); const r = await fn(); await sync.syncNow(); return r; },
    names: () => { use(); return projects.listProjects().map((p) => p.name).sort(); },
    save: (id: string, name: string) => { use(); const p = projects.readStored(id) ?? scen.newProject(); p.scenarios[0].house.name = name; projects.saveProject(id, p); },
    remove: (id: string) => { use(); projects.deleteStored(id); },
  };
}

const serverProjects = async () => (await (await api(new Request('http://x/api/projects'), db, 'alice', '/api/projects')).json()) as Array<{ id: string; deleted: number }>;

describe('sync between two devices', () => {
  beforeEach(async () => {
    db = testDb();
    await db.prepare("INSERT INTO consent (user_id, terms_at) VALUES ('alice', 1)").run();
    vi.stubEnv('VITE_CLOUD', '1');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    g.window = { addEventListener() {}, dispatchEvent() {} };
    g.confirm = () => true;
    g.location = { pathname: '/app/', reload() {} };
    g.fetch = async (path: string, init: RequestInit = {}) => {
      if (path === '/api/auth/get-session') return Response.json({ user: { id: 'alice', email: 'a@x.uk' } });
      const req = new Request(`http://x${path}`, init);
      return api(req, db, 'alice', new URL(req.url).pathname);
    };
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

  it('keeps both versions when both devices edit the same project', async () => {
    const a = await device();
    await a.on(() => a.save('p1', 'Start'));
    const b = await device();
    expect(b.names()).toEqual(['Start']);
    await b.on(() => b.save('p1', 'Edited on B'));
    await a.on(() => a.save('p1', 'Edited on A'));
    expect(a.names()).toEqual(['Edited on A', 'Edited on B (other device)']);
    expect((await serverProjects()).filter((p) => !p.deleted)).toHaveLength(2);
  });

  it('keeps the edit when one device deletes a project the other has changed', async () => {
    const a = await device();
    await a.on(() => a.save('p1', 'Start'));
    const b = await device();
    await a.on(() => a.remove('p1'));
    await b.on(() => b.save('p1', 'Still wanted'));
    expect(b.names()).toEqual(['Still wanted']);
    expect(await serverProjects()).toMatchObject([{ id: 'p1', deleted: 0 }]);
    await a.on(() => {});
    expect(a.names()).toEqual(['Still wanted']);
  });
});
