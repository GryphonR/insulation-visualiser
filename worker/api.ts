// The signed-in user's synced items. `userId` always comes from the session, never from the request.
// Every write names the rev it was based on (If-Match); a stale one gets 409 and the server's copy, so nothing is overwritten unseen.

import { MAX_PROJECTS, MAX_SCENARIOS } from '../src/engine/limits';

// D1 rows cap at 2 MB. Traced plan images are kept off the server by the client (see withoutImages in src/engine/sync.ts).
export const MAX_BODY = 1_900_000;
export const DATA_KEYS = ['materials', 'library', 'favorites'];

export interface Row { id: string; rev: number; updated: number; deleted: number; body?: string }

const json = (v: unknown, status = 200) => Response.json(v, { status });

/** Delete an account and everything stored for it. Used by the account's own Delete and by the admin page. */
export async function deleteUser(db: D1Database, userId: string) {
  // Sign-in links not yet used or expired still hold the email address.
  const u = await db.prepare('SELECT email FROM user WHERE id = ?').bind(userId).first<{ email: string }>();
  await db.batch([
    ...(u ? [
      db.prepare('DELETE FROM verification WHERE instr(value, ?) > 0').bind(`"email":${JSON.stringify(u.email)}`),
      // Otherwise signing up again with the same address would bring admin rights back.
      db.prepare('DELETE FROM admins WHERE email = ?').bind(u.email.toLowerCase()),
    ] : []),
    db.prepare('DELETE FROM items WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM shares WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM consent WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM session WHERE userId = ?').bind(userId),
    db.prepare('DELETE FROM account WHERE userId = ?').bind(userId),
    db.prepare('DELETE FROM user WHERE id = ?').bind(userId),
  ]);
}

export const MAX_SHARES = 50;
/** All of one user's shared snapshots together: about ten of the largest projects. */
export const MAX_SHARE_BYTES = 20_000_000;

/** Anyone with the link: a shared snapshot, read-only. */
export async function shared(db: D1Database, id: string): Promise<Response> {
  const r = await db.prepare('SELECT name, body, created FROM shares WHERE id = ?').bind(id).first();
  return r ? json(r) : json({ error: 'not found' }, 404);
}

/** The signed-in user's shared links: make one from a snapshot, list a project's, or stop one. */
async function shares(req: Request, db: D1Database, userId: string, path: string): Promise<Response> {
  const id = path.match(/^\/api\/shares\/([\w-]{1,64})$/)?.[1];
  if (id && req.method === 'DELETE') {
    await db.prepare('DELETE FROM shares WHERE id = ? AND user_id = ?').bind(id, userId).run();
    return json({ ok: true });
  }
  if (path !== '/api/shares') return json({ error: 'not found' }, 404);
  if (req.method === 'GET') {
    const project = new URL(req.url).searchParams.get('project') ?? '';
    const { results } = await db.prepare('SELECT id, name, created FROM shares WHERE user_id = ? AND project_id = ? ORDER BY created DESC').bind(userId, project).all();
    return json(results);
  }
  if (req.method !== 'POST') return json({ error: 'method' }, 405);
  const text = await req.text();
  if (new TextEncoder().encode(text).length > MAX_BODY) return json({ error: 'too large' }, 413);
  const b = (() => { try { return JSON.parse(text); } catch { return null; } })() as { project?: unknown; name?: unknown; body?: unknown } | null;
  const name = typeof b?.name === 'string' ? b.name.trim().slice(0, 120) : '';
  if (typeof b?.project !== 'string' || !/^[\w-]{1,64}$/.test(b.project) || !name || typeof b.body !== 'string') return json({ error: 'project, name and body required' }, 400);
  try { if (typeof JSON.parse(b.body) !== 'object') throw new Error(); } catch { return json({ error: 'body must be JSON' }, 400); }
  const c = await db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(length(CAST(body AS BLOB))), 0) AS bytes FROM shares WHERE user_id = ?').bind(userId).first<{ n: number; bytes: number }>();
  if (c && (c.n >= MAX_SHARES || c.bytes + new TextEncoder().encode(b.body).length > MAX_SHARE_BYTES)) return json({ error: 'limit' }, 403);
  const share = { id: crypto.randomUUID(), name, created: Date.now() };
  await db.prepare('INSERT INTO shares (id, user_id, project_id, name, body, created) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(share.id, userId, b.project, name, b.body, share.created).run();
  return json(share);
}

export async function api(req: Request, db: D1Database, userId: string, path: string): Promise<Response> {
  if (path === '/api/account' && req.method === 'DELETE') {
    await deleteUser(db, userId);
    return json({ ok: true });
  }
  const consent = () => db.prepare('SELECT terms_at AS termsAt, updates FROM consent WHERE user_id = ?').bind(userId).first<{ termsAt: number; updates: number }>();
  if (path === '/api/consent') {
    if (req.method === 'GET') return json((await consent()) ?? {});
    if (req.method !== 'PUT') return json({ error: 'method' }, 405);
    const b = await req.json().catch(() => null) as { terms?: unknown; updates?: unknown } | null;
    if (typeof b?.updates !== 'boolean') return json({ error: 'updates must be true or false' }, 400);
    const now = Date.now(), had = await consent();
    if (!had && b.terms !== true) return json({ error: 'terms' }, 403);
    // terms_at keeps the first acceptance; updates_at records when the opt-in last changed.
    await db.prepare('INSERT INTO consent (user_id, terms_at, updates, updates_at) VALUES (?, ?, ?, ?) ON CONFLICT (user_id) DO UPDATE SET updates = excluded.updates, updates_at = excluded.updates_at')
      .bind(userId, now, b.updates ? 1 : 0, now).run();
    return json(await consent());
  }
  // Nothing is stored for an account until its holder has accepted the terms.
  if (!(await consent())) return json({ error: 'terms' }, 403);

  if (path.startsWith('/api/shares')) return shares(req, db, userId, path);

  const m = path.match(/^\/api\/(projects|data)(?:\/([\w-]{1,64}))?$/);
  if (!m) return json({ error: 'not found' }, 404);
  const [, kind, id] = m;
  if (kind === 'data' && id && !DATA_KEYS.includes(id)) return json({ error: 'not found' }, 404);

  if (!id) {
    if (req.method !== 'GET') return json({ error: 'method' }, 405);
    const { results } = await db.prepare('SELECT id, rev, updated, deleted FROM items WHERE user_id = ? AND kind = ?').bind(userId, kind).all<Row>();
    return json(results);
  }

  const current = () => db.prepare('SELECT id, body, rev, updated, deleted FROM items WHERE user_id = ? AND kind = ? AND id = ?').bind(userId, kind, id).first<Row>();
  if (req.method === 'GET') {
    const r = await current();
    return r ? json(r) : json({ error: 'not found' }, 404);
  }
  if (req.method !== 'PUT' && !(req.method === 'DELETE' && kind === 'projects')) return json({ error: 'method' }, 405);

  const base = Number(req.headers.get('If-Match'));
  if (!req.headers.has('If-Match') || !Number.isInteger(base) || base < 0) return json({ error: 'If-Match rev required' }, 428);
  let body = '';
  if (req.method === 'PUT') {
    body = await req.text();
    if (new TextEncoder().encode(body).length > MAX_BODY) return json({ error: 'too large' }, 413);
    let v: { scenarios?: unknown };
    try {
      v = JSON.parse(body);
      if (!v || typeof v !== 'object') throw new Error();
    } catch {
      return json({ error: 'body must be a JSON object or array' }, 400);
    }
    if (kind === 'projects') {
      if (Array.isArray(v.scenarios) && v.scenarios.length > MAX_SCENARIOS) return json({ error: 'limit' }, 403);
      // shortcut: check-then-write, so two uploads at the same moment can land one project over; fine for a beta limit.
      const c = await db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(id = ?), 0) AS self FROM items WHERE user_id = ? AND kind = 'projects' AND deleted = 0")
        .bind(id, userId).first<{ n: number; self: number }>();
      if (c && !c.self && c.n >= MAX_PROJECTS) return json({ error: 'limit' }, 403);
    }
  }
  const now = Date.now(), deleted = req.method === 'DELETE' ? 1 : 0;
  const res = base === 0
    ? await db.prepare('INSERT INTO items (user_id, kind, id, body, rev, updated, deleted) VALUES (?, ?, ?, ?, 1, ?, ?) ON CONFLICT DO NOTHING')
      .bind(userId, kind, id, body, now, deleted).run()
    : await db.prepare('UPDATE items SET body = ?, rev = rev + 1, updated = ?, deleted = ? WHERE user_id = ? AND kind = ? AND id = ? AND rev = ?')
      .bind(body, now, deleted, userId, kind, id, base).run();
  if (!res.meta.changes) return json(await current(), 409);
  // A deleted project's share links stop too: nothing would list them any more, so nobody could.
  if (deleted) await db.prepare('DELETE FROM shares WHERE user_id = ? AND project_id = ?').bind(userId, id).run();
  return json({ id, rev: base + 1, updated: now, deleted });
}
