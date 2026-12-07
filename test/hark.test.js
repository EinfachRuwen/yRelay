const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrelay-hark-'));
process.env.DB_PATH = path.join(tempDir, 'yrelay.db');
const express = require('express');
const { db } = require('../src/db');
const hark = require('../src/services/hark');
const webhooksRouter = require('../src/routes/webhooks');

test('Hark-URL: nur https://hark.fyi/hooks/whk_…', () => {
  assert.equal(hark.bereinigeHarkUrl(' https://hark.fyi/hooks/whk_abcDEF123456/ '), 'https://hark.fyi/hooks/whk_abcDEF123456');
  assert.equal(hark.bereinigeHarkUrl('https://example.org/hooks/whk_abcDEF123456'), null);
  assert.equal(hark.bereinigeHarkUrl('http://hark.fyi/hooks/whk_abcDEF123456'), null);
  assert.equal(hark.bereinigeHarkUrl(undefined), null);
});

test('Hark-Body: Projekt, Link und Antwortfeld', () => {
  const body = hark.baueHarkBody({ titel: 'Agent hat geantwortet', text: 'Hallo', url: 'https://relay.example.org/#dashboard', bild: 'https://relay.example.org/img/logo.png', antwort: { callbackUrl: 'https://relay.example.org/api/webhooks/hark-antwort/1', callbackToken: 'geheim', correlationId: 'nachricht-1' } });
  assert.equal(body.project, 'yRelay');
  assert.equal(body.url, 'https://relay.example.org/#dashboard');
  assert.equal(body.imageUrl, 'https://relay.example.org/img/logo.png');
  assert.deepEqual(body.response, { type: 'text', expiresInSeconds: 86400, correlationId: 'nachricht-1', callback: { url: 'https://relay.example.org/api/webhooks/hark-antwort/1', token: 'geheim' } });
  assert.equal(hark.baueHarkBody({ titel: 'x', text: 'y', antwort: { callbackUrl: 'http://localhost/x' } }).response, undefined);
});

test('Antwort aus Hark landet beim Agenten, doppelte Zustellung zählt einmal', async (t) => {
  const user = db.prepare('INSERT INTO users (username, email) VALUES (?, ?)').run('hark-test', 'alex@example.org');
  const profil = db.prepare(`INSERT INTO poke_profiles (name, webhook_url, api_key, ist_standard) VALUES (?, ?, ?, 0)`).run('Agent', 'https://agent.example.org/hook', 'key');
  const replyToken = 'b'.repeat(40);
  const msg = db.prepare(`INSERT INTO messages (user_id, type, content, poke_payload, reply_token, reply_content, poke_profile_id) VALUES (?, 'free', ?, '{}', ?, ?, ?)`)
    .run(user.lastInsertRowid, 'Frage', replyToken, JSON.stringify([{ text: 'Antwort vom Agenten', time: new Date().toISOString() }]), profil.lastInsertRowid);
  const id = msg.lastInsertRowid;

  const echtesFetch = globalThis.fetch;
  const ansAgent = [];
  globalThis.fetch = async (url, init) => { ansAgent.push({ url: String(url), body: String(init?.body || '') }); return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }); };
  t.after(() => { globalThis.fetch = echtesFetch; });

  const app = express();
  app.use(express.json());
  app.use('/api/webhooks', webhooksRouter);
  const server = app.listen(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/api/webhooks/hark-antwort/${id}`;
  const senden = (token, body) => echtesFetch(base, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  const antwort = { type: 'notification.response', eventId: 'evt_123', kind: 'reply', status: 'replied', action: 'reply', text: 'Danke, passt!' };

  assert.equal((await senden('falsch', antwort)).status, 404);
  const ok = await senden(hark.callbackToken(id, replyToken), antwort);
  assert.equal(ok.status, 200);
  const doppelt = await (await senden(hark.callbackToken(id, replyToken), antwort)).json();
  assert.equal(doppelt.doppelt, true);

  const gespeichert = JSON.parse(db.prepare('SELECT user_replies FROM messages WHERE id = ?').get(id).user_replies);
  assert.equal(gespeichert.length, 1);
  assert.equal(gespeichert[0].text, 'Danke, passt!');
  assert.equal(gespeichert[0].quelle, 'hark');
  assert.ok(ansAgent.some(a => a.url === 'https://agent.example.org/hook' && a.body.includes('Danke, passt!')), 'Agent bekommt die Antwort');
});

test('sendeHark wiederholt nach 400 ohne Extras und meldet Hark-Fehler verständlich', async (t) => {
  const echtesFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = echtesFetch; });
  const bodies = [];
  let antworten = [
    new Response(JSON.stringify({ ok: false, error: 'Invalid payload', issues: [{ path: ['imageUrl'], message: 'Invalid url' }] }), { status: 400 }),
    new Response(JSON.stringify({ ok: true, eventId: 'evt_1', delivered: 1 }), { status: 200 }),
  ];
  globalThis.fetch = async (url, init) => { bodies.push(JSON.parse(init.body)); return antworten.shift(); };
  const daten = await hark.sendeHark('https://hark.fyi/hooks/whk_abcDEF123456', { titel: 'T', text: 'x', bild: 'https://relay.example.org/img/logo.png' });
  assert.equal(daten.delivered, 1);
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0].imageUrl, 'https://relay.example.org/img/logo.png');
  assert.equal(bodies[1].imageUrl, undefined);

  antworten = [new Response(JSON.stringify({ ok: false, error: 'Unknown webhook' }), { status: 404 })];
  await assert.rejects(hark.sendeHark('https://hark.fyi/hooks/whk_abcDEF123456', { titel: 'T', text: 'x' }), /kennt diese Webhook-URL nicht/);
  antworten = [new Response(JSON.stringify({ ok: true, delivered: 0, message: 'No paired devices' }), { status: 200 })];
  await assert.rejects(hark.sendeHark('https://hark.fyi/hooks/whk_abcDEF123456', { titel: 'T', text: 'x' }), /No paired devices/);
});

test('Agenten-Antwort (z. B. von FO) geht mit Logo und Antwortfeld an Hark', async (t) => {
  const { setSetting } = require('../src/db');
  setSetting('app_url', 'https://relay.example.org');
  const user = db.prepare('INSERT INTO users (username, hark_url, email_notifications) VALUES (?, ?, 0)').run('hark-fo-test', 'https://hark.fyi/hooks/whk_foTEST123456');
  const profil = db.prepare(`INSERT INTO poke_profiles (name, webhook_url, api_key, ist_standard) VALUES (?, ?, ?, 0)`).run('FO', 'https://fo.example.org/mcp', 'key');
  const replyToken = 'c'.repeat(40);
  const msg = db.prepare(`INSERT INTO messages (user_id, type, content, poke_payload, reply_token, poke_profile_id) VALUES (?, 'free', ?, '{}', ?, ?)`)
    .run(user.lastInsertRowid, 'Frage an FO', replyToken, profil.lastInsertRowid);

  const echtesFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = echtesFetch; });
  const gesendet = [];
  globalThis.fetch = async (url, init) => { gesendet.push({ url: String(url), body: JSON.parse(init.body) }); return new Response(JSON.stringify({ ok: true, eventId: 'evt_2', delivered: 1 }), { status: 200 }); };

  webhooksRouter.verarbeiteAgentAntwort(
    { params: { id: String(msg.lastInsertRowid), token: replyToken }, body: { message: 'Erledigt, ist weitergegeben.' } },
    { status() { return this; }, json() { return this; } }
  );
  for (let i = 0; i < 50 && !gesendet.length; i++) await new Promise(r => setTimeout(r, 10));

  assert.equal(gesendet.length, 1, 'Hark wurde aufgerufen');
  const { url, body } = gesendet[0];
  assert.equal(url, 'https://hark.fyi/hooks/whk_foTEST123456');
  assert.equal(body.title, 'FO hat geantwortet');
  assert.equal(body.body, 'Erledigt, ist weitergegeben.');
  assert.equal(body.imageUrl, 'https://relay.example.org/img/logo.png');
  assert.equal(body.response.type, 'text');
  assert.equal(body.response.callback.url, `https://relay.example.org/api/webhooks/hark-antwort/${msg.lastInsertRowid}`);
});
