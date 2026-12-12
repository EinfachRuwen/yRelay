// Tests für den MCP-Server mit OAuth 2.1: Discovery, Registrierung, PKCE, Refresh-Rotation,
// Widerruf, Werkzeugaufrufe mit Mocks und strikte Rechte-Trennung zwischen Nutzern.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrelay-mcp-'));
process.env.DB_PATH = path.join(tempDir, 'yrelay.db');

const express = require('express');
const bcrypt = require('bcryptjs');
const { db, setSetting } = require('../src/db');
const { createToken } = require('../src/middleware/auth');

// ─── Externe Dienste mocken (Agenten-Webhook, Nominatim, Bright Sky, VRR) ───
const echtesFetch = globalThis.fetch;
const agentenAufrufe = [];
globalThis.fetch = async (url, optionen = {}) => {
  const u = String(url);
  const json = (daten, status = 200) => new Response(JSON.stringify(daten), { status, headers: { 'Content-Type': 'application/json' } });
  if (u.startsWith('https://agent.example.test/')) {
    agentenAufrufe.push(JSON.parse(optionen.body));
    return json({ success: true });
  }
  if (u.startsWith('https://nominatim.openstreetmap.org/')) return json([{ lat: '52.0', lon: '8.5', display_name: 'Musterstadt, NRW' }]);
  if (u.startsWith('https://api.brightsky.dev/')) {
    const t = new Date(Date.now() + 3600e3).toISOString();
    return json({ weather: [{ timestamp: t, temperature: 4.4, condition: 'rain', wind_speed: 12, precipitation: 0.5 }] });
  }
  if (u.startsWith('https://openservice-test.vrr.de/')) {
    return json({ stopFinder: { points: { point: [{ type: 'stop', name: 'Musterstadt Hbf', ref: { id: '20000001', place: 'Musterstadt' } }] } } });
  }
  return echtesFetch(url, optionen);
};

// ─── Testdaten ──────────────────────────────────────────────────────────────
const PASSWORT = 'Geheim-1234';
const hashPw = bcrypt.hashSync(PASSWORT, 4);
const alexId = db.prepare("INSERT INTO users (username, email, password_hash, role, has_schul_access) VALUES ('alex', 'alex@example.org', ?, 'user', 0)").run(hashPw).lastInsertRowid;
const kimId = db.prepare("INSERT INTO users (username, email, password_hash, role) VALUES ('kim', 'kim@example.org', ?, 'user')").run(hashPw).lastInsertRowid;
db.prepare("INSERT INTO users (username, email, password_hash, role) VALUES ('sperre', 'sperre@example.org', ?, 'user')").run(hashPw);
const agentId = db.prepare(`
  INSERT INTO poke_profiles (name, webhook_url, api_key, transport, ist_standard)
  VALUES ('Test-Agent', 'https://agent.example.test/hook', 'k', 'webhook', 1)
`).run().lastInsertRowid;
const kimNachricht = db.prepare(`
  INSERT INTO messages (user_id, type, content, poke_payload, status, reply_token, poke_profile_id)
  VALUES (?, 'free', 'Geheime Nachricht von Kim', '', 'gesendet', ?, ?)
`).run(kimId, 'c'.repeat(32), agentId).lastInsertRowid;
const alexNachricht = db.prepare(`
  INSERT INTO messages (user_id, type, content, poke_payload, status, reply_token, poke_profile_id, reply_content)
  VALUES (?, 'free', 'Hallo von Alex', '', 'gesendet', ?, ?, ?)
`).run(alexId, 'd'.repeat(32), agentId, JSON.stringify([{ text: 'Passt Freitag?', time: new Date().toISOString(), buttons: [{ id: 'ja', text: 'Ja' }, { id: 'nein', text: 'Nein' }] }])).lastInsertRowid;
db.prepare("INSERT INTO schul_integrationen (nutzer_id, profil_id, token) VALUES (?, ?, 'altes-poke-token')").run(alexId, agentId);

// ─── App wie in src/server.js zusammenbauen ─────────────────────────────────
const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
const oauthRouter = require('../src/routes/oauth');
app.use(oauthRouter);
app.use('/api/konto', oauthRouter.konto);
app.use('/mcp', require('../src/routes/mcp'));
app.use('/api/webhooks', require('../src/routes/webhooks'));

let basis;
let server;
test.before(async () => {
  server = http.createServer(app);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  basis = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => { server.close(); globalThis.fetch = echtesFetch; });

const REDIRECT = 'https://client.example.org/callback';
const pkce = () => {
  const verifier = crypto.randomBytes(32).toString('base64url');
  return { verifier, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') };
};

async function registriere(extra = {}) {
  const res = await echtesFetch(`${basis}/oauth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'Test-Client', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none', ...extra }),
  });
  return { status: res.status, body: await res.json() };
}

async function autorisiere(clientId, { benutzername = 'alex', passwort = PASSWORT, scopes = { senden: '1' }, resource, scope } = {}) {
  const { verifier, challenge } = pkce();
  const url = new URL(`${basis}/oauth/authorize`);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', REDIRECT);
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('state', 'zustand-123');
  url.searchParams.set('resource', resource || `${basis}/mcp`);
  if (scope) url.searchParams.set('scope', scope);
  const seite = await echtesFetch(url, { redirect: 'manual' });
  if (seite.status !== 200) return { seite };
  const html = await seite.text();
  const anfrage = /name="anfrage" value="([^"]+)"/.exec(html)[1];
  const formular = new URLSearchParams({ anfrage, benutzername, passwort, aktion: 'erlauben' });
  for (const [k, v] of Object.entries(scopes)) formular.set(`scope_${k}`, v);
  const antwort = await echtesFetch(`${basis}/oauth/authorize`, {
    method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: formular.toString(),
  });
  const location = antwort.headers.get('location');
  return { html, antwort, location, verifier, code: location ? new URL(location).searchParams.get('code') : null };
}

async function token(parameter) {
  const res = await echtesFetch(`${basis}/oauth/token`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(parameter).toString(),
  });
  return { status: res.status, body: await res.json() };
}

let rpcId = 1;
async function mcp(accessToken, method, params = {}) {
  const res = await echtesFetch(`${basis}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': '2025-06-18',
      ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: rpcId++, method, params }),
  });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch {}
  return { status: res.status, headers: res.headers, body };
}

async function werkzeug(accessToken, name, args = {}) {
  const { body } = await mcp(accessToken, 'tools/call', { name, arguments: args });
  const text = body.result.content.map(c => c.text).join('\n');
  let daten = null;
  try { daten = JSON.parse(text); } catch {}
  return { fehler: !!body.result.isError, text, daten };
}

async function verbindeAlex(scopes = { senden: '1' }) {
  const { body: client } = await registriere();
  const auth = await autorisiere(client.client_id, { scopes });
  const t = await token({ grant_type: 'authorization_code', code: auth.code, redirect_uri: REDIRECT, client_id: client.client_id, code_verifier: auth.verifier, resource: `${basis}/mcp` });
  assert.equal(t.status, 200, JSON.stringify(t.body));
  return { client, tokens: t.body };
}

// ─── Tests ──────────────────────────────────────────────────────────────────

test('401 ohne Token verweist per WWW-Authenticate auf die Discovery', async () => {
  const res = await mcp(null, 'tools/list');
  assert.equal(res.status, 401);
  const header = res.headers.get('www-authenticate');
  assert.match(header, /^Bearer /);
  const meta = /resource_metadata="([^"]+)"/.exec(header)[1];
  const rs = await (await echtesFetch(meta)).json();
  assert.equal(rs.resource, `${basis}/mcp`);
  const as = await (await echtesFetch(`${rs.authorization_servers[0]}/.well-known/oauth-authorization-server`)).json();
  assert.equal(as.issuer, basis);
  assert.deepEqual(as.code_challenge_methods_supported, ['S256']);
  assert.ok(as.registration_endpoint.endsWith('/oauth/register'));

  const falsch = await mcp('yra_falsch', 'tools/list');
  assert.equal(falsch.status, 401);
  assert.match(falsch.headers.get('www-authenticate'), /error="invalid_token"/);
});

test('Registrierung prüft Redirect-URIs', async () => {
  assert.equal((await registriere({ redirect_uris: ['http://boese.example.org/cb'] })).status, 400);
  assert.equal((await registriere({ redirect_uris: ['javascript:alert(1)'] })).status, 400);
  assert.equal((await registriere({ redirect_uris: ['https://ok.example.org/cb#frag'] })).status, 400);
  assert.equal((await registriere({ redirect_uris: ['http://127.0.0.1:33418/callback'] })).status, 201);
  const ok = await registriere();
  assert.equal(ok.status, 201);
  assert.match(ok.body.client_id, /^yrc_/);
  assert.equal(ok.body.client_secret, undefined);
});

test('Autorisierung: unbekannte Redirect-URI wird nicht weitergeleitet, falsche Ressource schon', async () => {
  const { body: client } = await registriere();
  const url = new URL(`${basis}/oauth/authorize`);
  url.search = new URLSearchParams({ response_type: 'code', client_id: client.client_id, redirect_uri: 'https://boese.example.org/cb', code_challenge: pkce().challenge, code_challenge_method: 'S256' }).toString();
  const res = await echtesFetch(url, { redirect: 'manual' });
  assert.equal(res.status, 400);
  assert.equal(res.headers.get('location'), null);

  const r2 = await autorisiere(client.client_id, { resource: 'https://fremd.example.org/mcp' });
  assert.equal(r2.seite.status, 303);
  const ziel = new URL(r2.seite.headers.get('location'));
  assert.equal(ziel.searchParams.get('error'), 'invalid_target');
  assert.equal(ziel.searchParams.get('state'), 'zustand-123');

  // Ohne PKCE gibt es keinen Code
  const ohne = new URL(`${basis}/oauth/authorize`);
  ohne.search = new URLSearchParams({ response_type: 'code', client_id: client.client_id, redirect_uri: REDIRECT, state: 's' }).toString();
  const r3 = await echtesFetch(ohne, { redirect: 'manual' });
  assert.equal(new URL(r3.headers.get('location')).searchParams.get('error'), 'invalid_request');
});

test('OAuth-Flow mit PKCE, Werkzeugliste nach Rechten, Refresh-Rotation', async () => {
  const { body: client } = await registriere();
  const falsch = await autorisiere(client.client_id, { passwort: 'falsch' });
  assert.equal(falsch.antwort.status, 401);
  assert.equal(falsch.location, null);

  const auth = await autorisiere(client.client_id);
  assert.equal(auth.antwort.status, 303);
  const ziel = new URL(auth.location);
  assert.equal(ziel.origin + ziel.pathname, REDIRECT);
  assert.equal(ziel.searchParams.get('state'), 'zustand-123');
  assert.equal(ziel.searchParams.get('iss'), basis);

  // Falscher Verifier scheitert, der Code bleibt dabei unverbraucht
  const schlecht = await token({ grant_type: 'authorization_code', code: auth.code, redirect_uri: REDIRECT, client_id: client.client_id, code_verifier: pkce().verifier });
  assert.equal(schlecht.status, 400);
  assert.equal(schlecht.body.error, 'invalid_grant');

  const t = await token({ grant_type: 'authorization_code', code: auth.code, redirect_uri: REDIRECT, client_id: client.client_id, code_verifier: auth.verifier });
  assert.equal(t.status, 200);
  assert.equal(t.body.token_type, 'Bearer');
  assert.equal(t.body.scope, 'lesen senden');
  assert.ok(t.body.refresh_token);

  // Tokens liegen nur gehasht in der Datenbank
  const roh = db.prepare('SELECT token_hash FROM oauth_tokens').all().map(z => z.token_hash);
  assert.ok(!roh.includes(t.body.access_token));
  assert.ok(roh.includes(crypto.createHash('sha256').update(t.body.access_token).digest('hex')));

  const init = await mcp(t.body.access_token, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.equal(init.status, 200);
  assert.equal(init.body.result.serverInfo.name, 'yrelay');

  const liste = await mcp(t.body.access_token, 'tools/list');
  const namen = liste.body.result.tools.map(w => w.name);
  for (const n of ['konto_info', 'nachrichten_liste', 'nachricht_lesen', 'nachricht_senden', 'nachricht_planen', 'wetter', 'verbindung', 'haltestellen_suchen', 'abfahrten']) assert.ok(namen.includes(n), n);
  assert.ok(!namen.includes('notfall_ausloesen'), 'Notfall ohne Recht nicht sichtbar');
  assert.ok(!namen.some(n => n.startsWith('schul_')), 'Schul-Werkzeuge ohne Schulzugang nicht sichtbar');
  assert.ok(!namen.some(n => /admin/i.test(n)), 'keine Verwaltungswerkzeuge');
  const senden = liste.body.result.tools.find(w => w.name === 'nachricht_senden');
  assert.equal(senden.annotations.destructiveHint, true);
  assert.equal(liste.body.result.tools.find(w => w.name === 'nachrichten_liste').annotations.readOnlyHint, true);

  // Refresh mit Rotation
  const r1 = await token({ grant_type: 'refresh_token', refresh_token: t.body.refresh_token, client_id: client.client_id });
  assert.equal(r1.status, 200);
  assert.notEqual(r1.body.refresh_token, t.body.refresh_token);
  const r2 = await token({ grant_type: 'refresh_token', refresh_token: t.body.refresh_token, client_id: client.client_id });
  assert.equal(r2.body.error, 'invalid_grant');
  assert.equal((await mcp(r1.body.access_token, 'tools/list')).status, 200, 'Kulanz: doppelte Erneuerung beendet die Verbindung nicht sofort');

  // Fremder Client darf das Refresh-Token nicht nutzen
  const { body: anderer } = await registriere();
  const r3 = await token({ grant_type: 'refresh_token', refresh_token: r1.body.refresh_token, client_id: anderer.client_id });
  assert.equal(r3.body.error, 'invalid_grant');
});

test('Wiederverwendeter Code widerruft die ausgestellten Tokens', async () => {
  const { body: client } = await registriere();
  const auth = await autorisiere(client.client_id);
  const p = { grant_type: 'authorization_code', code: auth.code, redirect_uri: REDIRECT, client_id: client.client_id, code_verifier: auth.verifier };
  const t = await token(p);
  assert.equal(t.status, 200);
  const nochmal = await token(p);
  assert.equal(nochmal.body.error, 'invalid_grant');
  assert.equal((await mcp(t.body.access_token, 'tools/list')).status, 401);
});

test('Rechte-Trennung: nur eigene Nachrichten, fremde IDs unsichtbar', async () => {
  const { tokens } = await verbindeAlex();
  const liste = await werkzeug(tokens.access_token, 'nachrichten_liste', {});
  assert.equal(liste.fehler, false);
  const inhalte = liste.daten.nachrichten.map(n => n.inhalt);
  assert.ok(inhalte.includes('Hallo von Alex'));
  assert.ok(!inhalte.some(i => i.includes('Kim')));

  const fremd = await werkzeug(tokens.access_token, 'nachricht_lesen', { id: Number(kimNachricht) });
  assert.equal(fremd.fehler, true);
  assert.match(fremd.text, /nicht gefunden/);

  const eigen = await werkzeug(tokens.access_token, 'nachricht_lesen', { id: Number(alexNachricht) });
  assert.deepEqual(eigen.daten.offeneRueckfrage.map(b => b.id), ['ja', 'nein']);

  const info = await werkzeug(tokens.access_token, 'konto_info');
  assert.equal(info.daten.angemeldetAls.benutzername, 'alex');
});

test('Werkzeuge: senden, Rückfrage, planen/abbrechen und Daten mit Mocks', async () => {
  const { tokens } = await verbindeAlex();
  const vorher = agentenAufrufe.length;
  const gesendet = await werkzeug(tokens.access_token, 'nachricht_senden', { inhalt: 'Kommst du heute zum Essen?' });
  assert.equal(gesendet.fehler, false, gesendet.text);
  const zeile = db.prepare('SELECT user_id, status, type FROM messages WHERE id = ?').get(gesendet.daten.id);
  assert.equal(zeile.user_id, alexId);
  assert.equal(zeile.status, 'gesendet');
  assert.equal(zeile.type, 'free');
  assert.equal(agentenAufrufe.length, vorher + 1);
  assert.match(agentenAufrufe.at(-1).message, /Kommst du heute zum Essen\?/);
  const audit = db.prepare("SELECT details FROM audit_logs WHERE action = 'send_message' ORDER BY id DESC LIMIT 1").get();
  assert.match(audit.details, /"quelle":"mcp"/);

  const klick = await werkzeug(tokens.access_token, 'rueckfrage_beantworten', { id: Number(alexNachricht), button_id: 'ja' });
  assert.equal(klick.fehler, false, klick.text);
  assert.equal(klick.daten.gewaehlt, 'Ja');
  const zweimal = await werkzeug(tokens.access_token, 'rueckfrage_beantworten', { id: Number(alexNachricht), button_id: 'nein' });
  assert.equal(zweimal.fehler, true);

  const geplant = await werkzeug(tokens.access_token, 'nachricht_planen', { inhalt: 'Später', senden_um: new Date(Date.now() + 86400e3).toISOString() });
  assert.equal(geplant.fehler, false, geplant.text);
  const ab = await werkzeug(tokens.access_token, 'geplante_nachricht_abbrechen', { id: geplant.daten.id });
  assert.equal(ab.fehler, false);
  assert.equal(db.prepare('SELECT status FROM messages WHERE id = ?').get(geplant.daten.id).status, 'abgebrochen');
  const fremdAb = await werkzeug(tokens.access_token, 'geplante_nachricht_abbrechen', { id: Number(kimNachricht) });
  assert.equal(fremdAb.fehler, true);

  const wetter = await werkzeug(tokens.access_token, 'wetter', { ort: 'Musterstadt' });
  assert.equal(wetter.daten.ort, 'Musterstadt');
  assert.equal(wetter.daten.aktuell.temperatur, 4);
  const suche = await werkzeug(tokens.access_token, 'haltestellen_suchen', { suche: 'Musterstadt' });
  assert.equal(suche.daten.haltestellen[0].id, '20000001');

  // Ungültige Eingaben werden vom Schema abgewiesen
  const leer = await mcp(tokens.access_token, 'tools/call', { name: 'nachricht_senden', arguments: { inhalt: '' } });
  assert.ok(leer.body.error || leer.body.result.isError);
});

test('Notfall nur mit Recht und mit Bestätigungscode', async () => {
  const { tokens } = await verbindeAlex({ senden: '1', notfall: '1' });
  assert.equal(tokens.scope, 'lesen senden notfall');
  const vorher = db.prepare("SELECT COUNT(*) AS n FROM messages WHERE type = 'emergency'").get().n;

  const schritt1 = await werkzeug(tokens.access_token, 'notfall_ausloesen', { inhalt: 'Bitte sofort anrufen', prioritaet: 'notfall' });
  assert.equal(schritt1.daten.gesendet, false);
  assert.ok(schritt1.daten.bestaetigungscode);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE type = 'emergency'").get().n, vorher);

  const anders = await werkzeug(tokens.access_token, 'notfall_ausloesen', { inhalt: 'Anderer Text', prioritaet: 'notfall', bestaetigungscode: schritt1.daten.bestaetigungscode });
  assert.equal(anders.fehler, true);

  const schritt2 = await werkzeug(tokens.access_token, 'notfall_ausloesen', { inhalt: 'Bitte sofort anrufen', prioritaet: 'notfall', bestaetigungscode: schritt1.daten.bestaetigungscode });
  assert.equal(schritt2.fehler, false, schritt2.text);
  assert.equal(schritt2.daten.gesendet, true);
  const zeile = db.prepare('SELECT type, priority, user_id FROM messages WHERE id = ?').get(schritt2.daten.id);
  assert.deepEqual({ ...zeile }, { type: 'emergency', priority: 'notfall', user_id: alexId });

  const wieder = await werkzeug(tokens.access_token, 'notfall_ausloesen', { inhalt: 'Bitte sofort anrufen', prioritaet: 'notfall', bestaetigungscode: schritt1.daten.bestaetigungscode });
  assert.equal(wieder.fehler, true, 'Code ist nur einmal gültig');
});

test('Schul-Werkzeuge nur mit Schulzugang', async () => {
  setSetting('schul_dashboard_enabled', 'true');
  db.prepare('UPDATE users SET has_schul_access = 1 WHERE id = ?').run(alexId);
  try {
    const { tokens } = await verbindeAlex();
    const namen = (await mcp(tokens.access_token, 'tools/list')).body.result.tools.map(w => w.name);
    assert.ok(namen.includes('schul_dashboard'));
    const daten = await werkzeug(tokens.access_token, 'schul_dashboard');
    assert.equal(daten.fehler, false, daten.text);
    assert.equal(daten.daten.modus, 'auto');
  } finally {
    db.prepare('UPDATE users SET has_schul_access = 0 WHERE id = ?').run(alexId);
    setSetting('schul_dashboard_enabled', 'false');
  }
});

test('Verbundene Apps im Konto ansehen und widerrufen', async () => {
  const { tokens } = await verbindeAlex();
  const jwtAlex = createToken(alexId);
  const jwtKim = createToken(kimId);
  const liste = await (await echtesFetch(`${basis}/api/konto/verbundene-apps`, { headers: { Authorization: `Bearer ${jwtAlex}` } })).json();
  assert.ok(liste.apps.length >= 1);
  assert.equal(liste.mcpUrl, `${basis}/mcp`);
  const app = liste.apps[0];

  const kimListe = await (await echtesFetch(`${basis}/api/konto/verbundene-apps`, { headers: { Authorization: `Bearer ${jwtKim}` } })).json();
  assert.equal(kimListe.apps.length, 0);
  const kimLoescht = await echtesFetch(`${basis}/api/konto/verbundene-apps/${app.id}`, { method: 'DELETE', headers: { Authorization: `Bearer ${jwtKim}` } });
  assert.equal(kimLoescht.status, 404, 'fremde Verbindung nicht widerrufbar');

  // Alle Verbindungen von Alex beenden, auch die aus diesem Test
  for (const a of liste.apps) {
    const res = await echtesFetch(`${basis}/api/konto/verbundene-apps/${a.id}`, { method: 'DELETE', headers: { Authorization: `Bearer ${jwtAlex}` } });
    assert.equal(res.status, 200);
  }
  assert.equal((await mcp(tokens.access_token, 'tools/list')).status, 401);
});

test('RFC 7009: Widerruf per Refresh-Token beendet die Verbindung', async () => {
  const { client, tokens } = await verbindeAlex();
  const res = await echtesFetch(`${basis}/oauth/revoke`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token: tokens.refresh_token, client_id: client.client_id }).toString(),
  });
  assert.equal(res.status, 200);
  assert.equal((await mcp(tokens.access_token, 'tools/list')).status, 401);
});

test('Login-Rate-Limit nach mehreren Fehlversuchen', async () => {
  const { body: client } = await registriere();
  let letzte;
  for (let i = 0; i < 6; i++) letzte = await autorisiere(client.client_id, { benutzername: 'sperre', passwort: 'falsch' });
  assert.equal(letzte.antwort.status, 429);
  const richtig = await autorisiere(client.client_id, { benutzername: 'sperre' });
  assert.equal(richtig.antwort.status, 429, 'auch mit richtigem Passwort vorerst gesperrt');
});

test('Alte Token-URLs für Poke funktionieren weiter', async () => {
  const ohne = await echtesFetch(`${basis}/api/webhooks/poke-data/haltestellen?q=Muster`);
  assert.equal(ohne.status, 401);
  const falsch = await echtesFetch(`${basis}/api/webhooks/poke-data/haltestellen?q=Muster&token=falsch`);
  assert.equal(falsch.status, 403);
  const ok = await echtesFetch(`${basis}/api/webhooks/poke-data/haltestellen?q=Muster&token=altes-poke-token`);
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { haltestellen: [{ id: '20000001', name: 'Musterstadt Hbf', ort: 'Musterstadt' }], suchanfrage: 'Muster' });
  const wetter = await echtesFetch(`${basis}/api/webhooks/poke-data/wetter?ort=Musterstadt&token=altes-poke-token`);
  assert.equal((await wetter.json()).quelle, 'Deutscher Wetterdienst (DWD)');
  const ohneOrt = await echtesFetch(`${basis}/api/webhooks/poke-data/abfahrten?token=altes-poke-token`);
  assert.equal(ohneOrt.status, 404);
});
