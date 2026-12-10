import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Express } from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createDb, type Db } from '../src/db/db.js';

let db: Db;
let dir: string;
let app: Express;

beforeAll(async () => {
  db = await createDb({});
  // The shape of a Next static export, including the folder it puts beside a page's HTML file.
  dir = await mkdtemp(path.join(os.tmpdir(), 'cwyd-web-'));
  const files = {
    'index.html': 'home page',
    'sign-in.html': 'sign-in page',
    '404.html': 'lost page',
    'sign-in/__next.txt': 'prefetch',
    '_next/static/app.js': 'script',
  };
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.join(dir, path.dirname(name)), { recursive: true });
    await writeFile(path.join(dir, name), content);
  }
  app = createApp({ db, config: loadConfig({}), webDir: dir });
}, 60_000);
afterAll(async () => {
  await db.close();
  await rm(dir, { recursive: true, force: true });
});

describe('web app files', () => {
  test('pages are served at clean addresses, with the security headers', async () => {
    for (const [url, text] of [['/', 'home page'], ['/sign-in', 'sign-in page'], ['/sign-in?next=1', 'sign-in page']] as const) {
      const res = await request(app).get(url);
      expect(res.status, url).toBe(200);
      expect(res.text).toBe(text);
      expect(res.headers['content-security-policy']).toContain("default-src 'self'");
      expect(res.headers['cache-control']).toBe('no-cache');
    }
  });

  test('a trailing slash redirects to the clean address, never to another site', async () => {
    const res = await request(app).get('/sign-in/?a=1');
    expect(res.status).toBe(308);
    expect(res.headers.location).toBe('/sign-in?a=1');
    for (const url of ['//evil.example/', '/%5Cevil.example/', '/\\evil.example/']) {
      const other = await request(app).get(url);
      expect(other.headers.location, url).toBeUndefined();
    }
  });

  test('hashed assets are cached for good', async () => {
    const res = await request(app).get('/_next/static/app.js');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toContain('immutable');
    expect((await request(app).get('/sign-in/__next.txt')).status).toBe(200);
  });

  test('unknown addresses are 404 with the 404 page', async () => {
    for (const url of ['/nope', '/nope/deeper', '/missing.png', '/_next']) {
      const res = await request(app).get(url);
      expect(res.status, url).toBe(404);
      expect(res.text).toBe('lost page');
      expect(res.headers['content-security-policy']).toBeDefined();
    }
  });

  test('nothing outside the folder is served', async () => {
    const res = await request(app).get('/..%2f..%2fpackage.json');
    expect(res.status).toBe(404);
  });

  test('the API is unaffected', async () => {
    const me = await request(app).get('/api/auth/me');
    expect(me.status).toBe(401);
    expect(me.body.error.code).toBe('unauthenticated');
    const unknown = await request(app).get('/api/nope');
    expect(unknown.status).toBe(404);
    expect(unknown.body.error.code).toBe('not_found');
    expect((await request(app).post('/sign-in')).body.error.code).toBe('not_found');
  });

  test('without a built web app, unknown pages are the JSON 404', async () => {
    const bare = createApp({ db, config: loadConfig({}), webDir: path.join(dir, 'absent') });
    expect((await request(bare).get('/')).body.error.code).toBe('not_found');
  });
});
