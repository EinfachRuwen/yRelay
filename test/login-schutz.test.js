// Tests für die gemeinsame Sperre gegen Fehlversuche: normales Login, Anmeldeseite für verbundene Apps,
// Passwort ändern, Passwort vergessen sowie Einladungs- und Reset-Links. Dazu die Ermittlung der Client-IP.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrelay-login-'));
process.env.DB_PATH = path.join(tempDir, 'yrelay.db');
delete process.env.TRUST_PROXY;

const express = require('express');
const bcrypt = require('bcryptjs');
const { db } = require('../src/db');
const { createToken } = require('../src/middleware/auth');
const { Begrenzer } = require('../src/services/rate-limit');
const loginSchutz = require('../src/services/login-schutz');

const PASSWORT = 'Geheim-1234';
const hashPw = bcrypt.hashSync(PASSWORT, 4);
const neuerNutzer = name => db.prepare("INSERT INTO users (username, email, password_hash, role) VALUES (?, ?, ?, 'user')")
  .run(name, `${name}@example.org`, hashPw).lastInsertRowid;

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(require('../src/routes/oauth'));
app.use('/api/auth', require('../src/routes/auth'));

let basis;
let server;
test.before(async () => {
  server = http.createServer(app);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  basis = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server.close());
test.beforeEach(() => loginSchutz._allesZuruecksetzen());

// Der Test-Client verbindet sich von 127.0.0.1 (privat) und spielt damit den Reverse Proxy: der letzte
// X-Forwarded-For-Eintrag gilt als Client-IP. So bekommt jeder Test eigene IPs.
let ipZaehler = 1;
const neueIp = () => `203.0.113.${ipZaehler++}`;

async function post(pfad, daten, { ip, token, form = false } = {}) {
  const headers = { 'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json' };
  if (ip) headers['X-Forwarded-For'] = ip;
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${basis}${pfad}`, {
    method: 'POST', headers, redirect: 'manual',
    body: form ? new URLSearchParams(daten).toString() : JSON.stringify(daten),
  });
  const text = await res.text();
  let body = text;
  try { body = JSON.parse(text); } catch {}
  return { status: res.status, headers: res.headers, body };
}

const login = (benutzername, passwort, ip) => post('/api/auth/login', { benutzername, passwort }, { ip });

async function oauthLogin(benutzername, passwort, ip) {
  const reg = await post('/oauth/register', { client_name: 'Test-Client', redirect_uris: ['https://client.example.org/cb'], token_endpoint_auth_method: 'none' }, { ip: '198.51.100.250' });
  const verifier = crypto.randomBytes(32).toString('base64url');
  const url = new URL(`${basis}/oauth/authorize`);
  for (const [k, v] of Object.entries({
    response_type: 'code', client_id: reg.body.client_id, redirect_uri: 'https://client.example.org/cb',
    code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
    state: 's', resource: `${basis}/mcp`,
  })) url.searchParams.set(k, v);
  const html = await (await fetch(url)).text();
  const anfrage = /name="anfrage" value="([^"]+)"/.exec(html)[1];
  return post('/oauth/authorize', { anfrage, benutzername, passwort, aktion: 'erlauben' }, { ip, form: true });
}

// ─── Bausteine ──────────────────────────────────────────────────────────────

test('Begrenzer meldet die Wartezeit bis zum nächsten freien Versuch', () => {
  const b = new Begrenzer({ max: 2, fensterMs: 60_000 });
  assert.equal(b.wartezeitMs('x'), 0);
  b.zaehle('x');
  b.zaehle('x');
  const ms = b.wartezeitMs('x');
  assert.ok(ms > 59_000 && ms <= 60_000, String(ms));
  b.zuruecksetzen('x');
  assert.equal(b.wartezeitMs('x'), 0);
});

test('Client-IP: X-Forwarded-For nur vom Proxy im privaten Netz, letzter Eintrag zählt', () => {
  const req = (remote, xff) => ({ ip: remote, socket: { remoteAddress: remote }, get: h => (h.toLowerCase() === 'x-forwarded-for' ? xff : undefined) });
  // Öffentliche Gegenstelle: Header wird ignoriert (direkt erreichbar, Header vom Angreifer)
  assert.equal(loginSchutz.clientIp(req('198.51.100.7', '1.2.3.4')), '198.51.100.7');
  // Proxy im privaten Netz (Cosmos, Docker): der vom Proxy angehängte letzte Eintrag
  assert.equal(loginSchutz.clientIp(req('::ffff:172.18.0.2', '6.6.6.6, 198.51.100.8')), '198.51.100.8');
  // Unbrauchbarer Eintrag: zurück auf die Gegenstelle
  assert.equal(loginSchutz.clientIp(req('10.0.0.5', 'unsinn')), '10.0.0.5');
  // Port und IPv6-Klammern werden entfernt
  assert.equal(loginSchutz.clientIp(req('127.0.0.1', '198.51.100.9:4711')), '198.51.100.9');
  assert.equal(loginSchutz.clientIp(req('127.0.0.1', '[2001:db8::1]:443')), '2001:db8::1');
  // IPv6 wird je /64-Netz gezählt
  assert.equal(loginSchutz.ipSchluessel(req('127.0.0.1', '2001:db8:1:2:aaaa::1')), loginSchutz.ipSchluessel(req('127.0.0.1', '2001:db8:1:2:bbbb::9')));
  assert.notEqual(loginSchutz.ipSchluessel(req('127.0.0.1', '2001:db8:1:2::1')), loginSchutz.ipSchluessel(req('127.0.0.1', '2001:db8:1:3::1')));

  process.env.TRUST_PROXY = 'false';
  try {
    assert.equal(loginSchutz.clientIp(req('172.18.0.2', '198.51.100.8')), '172.18.0.2');
    assert.equal(loginSchutz.expressTrustProxy(), null);
    process.env.TRUST_PROXY = '1';
    assert.equal(loginSchutz.expressTrustProxy(), 1);
    assert.equal(loginSchutz.clientIp({ ...req('172.18.0.2', '198.51.100.8'), ip: '198.51.100.8' }), '198.51.100.8');
  } finally {
    delete process.env.TRUST_PROXY;
  }
});

// ─── Cloudflare Tunnel ──────────────────────────────────────────────────────
// Kette: Client -> Cloudflare -> cloudflared (privates Netz) -> Cosmos-Proxy -> App.
// Cloudflare hängt die echte Client-IP an X-Forwarded-For an und setzt CF-Connecting-IP; Cosmos hängt die
// private Adresse von cloudflared an. Die App sieht als Gegenstelle den Cosmos-Proxy (privat).
const COSMOS = '::ffff:172.18.0.3';
const CLOUDFLARED = '172.18.0.7';
const anfrage = (remote, headers = {}) => {
  const klein = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return { ip: remote, socket: { remoteAddress: remote }, headers: klein, get: h => klein[h.toLowerCase()] };
};
const tunnel = (client, { xffVomClient, cfVomClient } = {}) => anfrage(COSMOS, {
  // Cloudflare überschreibt CF-Connecting-IP am Rand immer, ein mitgeschickter Wert kommt nicht an
  'CF-Connecting-IP': client,
  'X-Forwarded-For': [xffVomClient, client, CLOUDFLARED].filter(Boolean).join(', '),
  ...(cfVomClient ? { 'CF-Connecting-IP': cfVomClient } : {}),
});

test('Cloudflare Tunnel: echte Client-IP statt der Adresse von cloudflared', () => {
  assert.equal(loginSchutz.clientIp(tunnel('198.51.100.21')), '198.51.100.21');
  assert.equal(loginSchutz.clientIp(tunnel('198.51.100.22')), '198.51.100.22');
  assert.notEqual(loginSchutz.ipSchluessel(tunnel('198.51.100.21')), loginSchutz.ipSchluessel(tunnel('198.51.100.22')));
  // IPv6-Client über den Tunnel, gleiche Adresse in anderer Schreibweise in CF-Connecting-IP
  const v6 = anfrage(COSMOS, { 'CF-Connecting-IP': '2001:DB8:0:0:0:0:0:5', 'X-Forwarded-For': `2001:db8::5, ${CLOUDFLARED}` });
  assert.equal(loginSchutz.clientIp(v6), '2001:db8:0:0:0:0:0:5');
  // Nur CF-Connecting-IP, kein X-Forwarded-For (z. B. cloudflared direkt vor der App)
  assert.equal(loginSchutz.clientIp(anfrage(CLOUDFLARED, { 'CF-Connecting-IP': '198.51.100.23' })), '198.51.100.23');
  // Mehrere private Hops (cloudflared auf dem Host, Docker-Gateway, Cosmos) werden alle übersprungen
  assert.equal(loginSchutz.clientIp(anfrage('127.0.0.1', { 'X-Forwarded-For': '198.51.100.24, 127.0.0.1, 10.0.0.2, 100.64.1.1, fd00::1' })), '198.51.100.24');
});

test('Cloudflare Tunnel: gefälschte Header ändern die Client-IP nicht', () => {
  // Client schickt selbst X-Forwarded-For mit: steht links vom echten Eintrag und wird ignoriert
  assert.equal(loginSchutz.clientIp(tunnel('198.51.100.31', { xffVomClient: '1.2.3.4' })), '198.51.100.31');
  assert.equal(loginSchutz.clientIp(tunnel('198.51.100.31', { xffVomClient: '10.0.0.9, 8.8.8.8' })), '198.51.100.31');
  // Anfrage an Cosmos vorbei an Cloudflare mit gefälschtem CF-Connecting-IP: Cosmos hängt die echte Adresse an,
  // der Header widerspricht der Kette und wird verworfen
  const direktAnCosmos = anfrage(COSMOS, { 'CF-Connecting-IP': '9.9.9.9', 'X-Forwarded-For': '9.9.9.9, 198.51.100.32' });
  assert.equal(loginSchutz.clientIp(direktAnCosmos), '198.51.100.32');
  // Ungültige oder private Werte in CF-Connecting-IP werden nicht genommen
  assert.equal(loginSchutz.clientIp(anfrage(COSMOS, { 'CF-Connecting-IP': 'unsinn', 'X-Forwarded-For': `198.51.100.33, ${CLOUDFLARED}` })), '198.51.100.33');
  assert.equal(loginSchutz.clientIp(anfrage(COSMOS, { 'CF-Connecting-IP': '1.1.1.1, 2.2.2.2', 'X-Forwarded-For': `198.51.100.34, ${CLOUDFLARED}` })), '198.51.100.34');
  assert.equal(loginSchutz.clientIp(anfrage(COSMOS, { 'CF-Connecting-IP': '10.1.2.3', 'X-Forwarded-For': CLOUDFLARED })), CLOUDFLARED);
  // Öffentliche Direktverbindung: alle Header ignoriert
  assert.equal(loginSchutz.clientIp(anfrage('198.51.100.35', { 'CF-Connecting-IP': '9.9.9.9', 'X-Forwarded-For': '9.9.9.9' })), '198.51.100.35');
  // Ohne öffentlichen Eintrag zählt der vom direkten Proxy angehängte letzte Eintrag
  assert.equal(loginSchutz.clientIp(anfrage(COSMOS, { 'X-Forwarded-For': '10.9.9.9, 192.168.1.20' })), '192.168.1.20');
  // TRUST_PROXY bleibt Überschreibung: "false" ignoriert auch CF-Connecting-IP
  process.env.TRUST_PROXY = 'false';
  try {
    assert.equal(loginSchutz.clientIp(tunnel('198.51.100.36')), '172.18.0.3');
  } finally {
    delete process.env.TRUST_PROXY;
  }
});

test('Cloudflare Tunnel: Fehlversuche eines Clients sperren die anderen nicht aus', async () => {
  neuerNutzer('tunnel-a');
  neuerNutzer('tunnel-b');
  const angreifer = '198.51.100.41';
  const viaTunnel = (benutzername, passwort, client, extra = {}) => fetch(`${basis}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': client, 'X-Forwarded-For': `${extra.xff ? extra.xff + ', ' : ''}${client}, ${CLOUDFLARED}` },
    body: JSON.stringify({ benutzername, passwort }),
  });
  // Angreifer probiert verschiedene Konten durch, mit wechselndem gefälschtem X-Forwarded-For
  for (let i = 0; i < loginSchutz.GRENZEN.loginProIp; i++) {
    const r = await viaTunnel(`niemand${i}`, 'falsch', angreifer, { xff: `203.0.113.${200 + i}` });
    // Der Versuch, der die Grenze erreicht, antwortet schon mit 429
    assert.equal(r.status, i < loginSchutz.GRENZEN.loginProIp - 1 ? 401 : 429);
  }
  // Angreifer ist über seine echte IP gesperrt, egal was er mitschickt
  assert.equal((await viaTunnel('tunnel-a', PASSWORT, angreifer, { xff: '203.0.113.250' })).status, 429);
  // Andere Nutzer über denselben Tunnel melden sich weiter an
  assert.equal((await viaTunnel('tunnel-a', PASSWORT, '198.51.100.42')).status, 200);
  assert.equal((await viaTunnel('tunnel-b', PASSWORT, '198.51.100.43')).status, 200);
});

// ─── Login ──────────────────────────────────────────────────────────────────

test('Login: gleiche Antwort für unbekannte Nutzer und falsches Passwort', async () => {
  neuerNutzer('gleich');
  const ip = neueIp();
  const unbekannt = await login('gibtsnicht', 'falsch', ip);
  const falsch = await login('gleich', 'falsch', ip);
  assert.equal(unbekannt.status, 401);
  assert.deepEqual(unbekannt.body, falsch.body);
  assert.equal((await login('gleich', PASSWORT, ip)).status, 200);
});

test('Login: Konto nach 5 Fehlversuchen gesperrt, 429 mit Retry-After und deutscher Meldung', async () => {
  neuerNutzer('kontosperre');
  const ips = Array.from({ length: 6 }, neueIp); // verschiedene IPs: nur die Kontosperre greift
  for (let i = 0; i < 4; i++) assert.equal((await login('kontosperre', 'falsch', ips[i])).status, 401);
  const fuenfter = await login('kontosperre', 'falsch', ips[4]);
  assert.equal(fuenfter.status, 429);
  const retry = Number(fuenfter.headers.get('retry-after'));
  assert.ok(retry > 800 && retry <= 900, String(retry));
  assert.equal(fuenfter.body.wartezeit_sekunden, retry);
  assert.match(fuenfter.body.fehler, /Zu viele Fehlversuche\. Bitte warte 15 Minuten/);
  const richtig = await login('kontosperre', PASSWORT, ips[5]);
  assert.equal(richtig.status, 429, 'auch mit richtigem Passwort vorerst gesperrt');
});

test('Login: Benutzername und E-Mail zählen auf dasselbe Konto', async () => {
  neuerNutzer('doppelt');
  for (let i = 0; i < 3; i++) await login('doppelt', 'falsch', neueIp());
  await login('doppelt@example.org', 'falsch', neueIp());
  assert.equal((await login('doppelt@example.org', 'falsch', neueIp())).status, 429);
  assert.equal((await login('doppelt', PASSWORT, neueIp())).status, 429);
});

test('Login: unbekannte Namen werden genauso gesperrt (keine Enumeration über die Sperre)', async () => {
  let letzte;
  for (let i = 0; i < 5; i++) letzte = await login('niemand', 'falsch', neueIp());
  assert.equal(letzte.status, 429);
  assert.match(letzte.body.fehler, /Zu viele Fehlversuche/);
});

test('Login: Erfolg setzt den Kontozähler zurück', async () => {
  neuerNutzer('reset');
  const ip = neueIp();
  for (let i = 0; i < 4; i++) await login('reset', 'falsch', neueIp());
  assert.equal((await login('reset', PASSWORT, ip)).status, 200);
  for (let i = 0; i < 4; i++) assert.equal((await login('reset', 'falsch', neueIp())).status, 401);
});

test('Login: IP nach 10 Fehlversuchen gesperrt, andere IPs nicht', async () => {
  neuerNutzer('ipopfer');
  const ip = neueIp();
  for (let i = 0; i < 9; i++) assert.equal((await login(`raten${i}`, 'falsch', ip)).status, 401);
  assert.equal((await login('raten9', 'falsch', ip)).status, 429);
  const gesperrt = await login('ipopfer', PASSWORT, ip);
  assert.equal(gesperrt.status, 429);
  assert.ok(Number(gesperrt.headers.get('retry-after')) > 0);
  assert.equal((await login('ipopfer', PASSWORT, neueIp())).status, 200);
});

test('Gemeinsame Zähler: Fehlversuche auf der App-Anmeldeseite sperren auch das normale Login und umgekehrt', async () => {
  neuerNutzer('quer');
  for (let i = 0; i < 3; i++) assert.equal((await oauthLogin('quer', 'falsch', neueIp())).status, 401);
  await login('quer', 'falsch', neueIp());
  assert.equal((await login('quer', 'falsch', neueIp())).status, 429);
  const app = await oauthLogin('quer', PASSWORT, neueIp());
  assert.equal(app.status, 429);
  assert.ok(Number(app.headers.get('retry-after')) > 0);
  assert.match(app.body, /Zu viele Fehlversuche\. Bitte warte 15 Minuten/);

  // IP-Zähler ebenso: 6 Fehler über das Login, 4 über die App-Seite
  loginSchutz._allesZuruecksetzen();
  const ip = neueIp();
  for (let i = 0; i < 6; i++) await login(`a${i}`, 'falsch', ip);
  for (let i = 0; i < 3; i++) assert.equal((await oauthLogin(`b${i}`, 'falsch', ip)).status, 401);
  assert.equal((await oauthLogin('b3', 'falsch', ip)).status, 429);
  assert.equal((await login('quer', PASSWORT, ip)).status, 429);
});

test('Passwort ändern: falsches altes Passwort zählt auf die Kontosperre, ohne abzumelden', async () => {
  const id = neuerNutzer('aendern');
  const token = createToken(id);
  const ip = neueIp();
  const erster = await post('/api/auth/passwort-aendern', { altesPasswort: 'falsch', neuesPasswort: 'Neu-12345678' }, { ip, token });
  assert.equal(erster.status, 400);
  for (let i = 0; i < 3; i++) await post('/api/auth/passwort-aendern', { altesPasswort: 'falsch', neuesPasswort: 'Neu-12345678' }, { ip: neueIp(), token });
  assert.equal((await login('aendern', 'falsch', neueIp())).status, 429);
  const gesperrt = await post('/api/auth/passwort-aendern', { altesPasswort: PASSWORT, neuesPasswort: 'Neu-12345678' }, { ip: neueIp(), token });
  assert.equal(gesperrt.status, 429);
});

// ─── Passwort vergessen, Links ──────────────────────────────────────────────

test('Passwort vergessen: 3 pro Adresse und 5 pro IP je Stunde, gleiche Antwort für unbekannte Adressen', async () => {
  neuerNutzer('vergessen');
  const bekannt = await post('/api/auth/passwort-vergessen', { email: 'vergessen@example.org' }, { ip: neueIp() });
  const unbekannt = await post('/api/auth/passwort-vergessen', { email: 'niemand@example.org' }, { ip: neueIp() });
  assert.equal(bekannt.status, 200);
  assert.deepEqual(bekannt.body, unbekannt.body);
  await post('/api/auth/passwort-vergessen', { email: 'Vergessen@example.org' }, { ip: neueIp() });
  await post('/api/auth/passwort-vergessen', { email: 'vergessen@example.org' }, { ip: neueIp() });
  const vierter = await post('/api/auth/passwort-vergessen', { email: 'vergessen@example.org' }, { ip: neueIp() });
  assert.equal(vierter.status, 429);
  assert.ok(Number(vierter.headers.get('retry-after')) > 0);
  assert.match(vierter.body.fehler, /Zu viele Anfragen\. Bitte warte/);

  const ip = neueIp();
  for (let i = 0; i < 5; i++) assert.equal((await post('/api/auth/passwort-vergessen', { email: `x${i}@example.org` }, { ip })).status, 200);
  assert.equal((await post('/api/auth/passwort-vergessen', { email: 'x9@example.org' }, { ip })).status, 429);
});

test('Einladungs- und Reset-Links: nach 10 ungültigen Links pro IP gesperrt', async () => {
  const ip = neueIp();
  for (let i = 0; i < 5; i++) assert.equal((await post('/api/auth/passwort-zuruecksetzen', { token: `t${i}`, passwort: 'Neu-12345678' }, { ip })).status, 400);
  for (let i = 0; i < 5; i++) assert.equal((await post('/api/auth/einladung-annehmen', { token: `e${i}`, passwort: 'Neu-12345678' }, { ip })).status, 400);
  const gesperrt = await post('/api/auth/passwort-zuruecksetzen', { token: 'egal', passwort: 'Neu-12345678' }, { ip });
  assert.equal(gesperrt.status, 429);
  assert.match(gesperrt.body.fehler, /Zu viele ungültige Links/);
  assert.equal((await post('/api/auth/einladung-annehmen', { token: 'egal', passwort: 'Neu-12345678' }, { ip: neueIp() })).status, 400);
});

test('Reset per Link hebt die Kontosperre auf', async () => {
  const id = neuerNutzer('entsperren');
  for (let i = 0; i < 5; i++) await login('entsperren', 'falsch', neueIp());
  assert.equal((await login('entsperren', PASSWORT, neueIp())).status, 429);
  db.prepare('UPDATE users SET reset_token = ?, reset_expires_at = ? WHERE id = ?').run('gueltig-123', new Date(Date.now() + 3600e3).toISOString(), id);
  assert.equal((await post('/api/auth/passwort-zuruecksetzen', { token: 'gueltig-123', passwort: 'Neu-12345678' }, { ip: neueIp() })).status, 200);
  assert.equal((await login('entsperren', 'Neu-12345678', neueIp())).status, 200);
});
