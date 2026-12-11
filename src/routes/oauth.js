// OAuth-Endpunkte für den MCP-Server und die Übersicht „Verbundene Apps“ im Konto.
//   GET  /.well-known/oauth-protected-resource[/mcp]   (RFC 9728)
//   GET  /.well-known/oauth-authorization-server       (RFC 8414)
//   POST /oauth/register                                (RFC 7591)
//   GET  /oauth/authorize, POST /oauth/authorize        (Anmeldung und Freigabe mit dem yRelay-Konto)
//   POST /oauth/token                                   (authorization_code mit PKCE, refresh_token)
//   POST /oauth/revoke                                  (RFC 7009)
//   GET/DELETE /api/konto/verbundene-apps               (eigene Verbindungen ansehen und beenden)
const express = require('express');
const crypto = require('crypto');
const { db, logAudit } = require('../db');
const { requireAuth } = require('../middleware/auth');
const { Begrenzer } = require('../services/rate-limit');
const loginSchutz = require('../services/login-schutz');
const oauth = require('../services/oauth');

const router = express.Router();

// Rate-Limits: Fehlversuche beim Login teilen sich die Zähler mit /api/auth/login (src/services/login-schutz.js)
const registrierungenProIp = new Begrenzer({ max: 20, fensterMs: 60 * 60 * 1000 });
const tokenAnfragenProIp = new Begrenzer({ max: 120, fensterMs: 60 * 1000 });
const clientIp = loginSchutz.ipSchluessel;

// Offene Autorisierungsanfragen (zwischen Anzeige der Seite und Absenden des Formulars)
const ANFRAGE_DAUER_MS = 10 * 60 * 1000;
const offeneAnfragen = new Map();

function merkeAnfrage(daten) {
  const jetzt = Date.now();
  for (const [k, v] of offeneAnfragen) if (v.ablauf < jetzt) offeneAnfragen.delete(k);
  if (offeneAnfragen.size > 5000) offeneAnfragen.delete(offeneAnfragen.keys().next().value);
  const id = crypto.randomBytes(24).toString('base64url');
  offeneAnfragen.set(id, { ...daten, ablauf: jetzt + ANFRAGE_DAUER_MS });
  return id;
}

const esc = wert => String(wert ?? '').replace(/[&<>"']/g, z => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[z]);
const icon = name => `<svg class="icon" aria-hidden="true"><use href="/img/icons.svg#i-${name}"></use></svg>`;

function sicherheitsHeader(res) {
  res.set('Cache-Control', 'no-store');
  res.set('Pragma', 'no-cache');
  res.set('X-Frame-Options', 'DENY');
  res.set('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'none'; frame-ancestors 'none'; base-uri 'none'");
  res.set('Referrer-Policy', 'no-referrer');
}

function rechtsLinks() {
  try {
    const { uebersicht } = require('../services/rechtstexte');
    const texte = uebersicht();
    const links = ['datenschutz', 'impressum'].filter(art => texte[art]).map(art => {
      const t = texte[art];
      const ziel = t.modus === 'url' ? t.url : `/#${art}`;
      if (!ziel) return '';
      return `<a href="${esc(ziel)}" target="_blank" rel="noopener noreferrer">${esc(t.titel)}</a>`;
    }).filter(Boolean);
    return links.length ? `<nav class="rechtslinks" aria-label="Rechtliches">${links.join('')}</nav>` : '';
  } catch { return ''; }
}

function seite(res, status, titel, inhalt) {
  sicherheitsHeader(res);
  res.status(status).type('html').send(`<!DOCTYPE html>
<html lang="de">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="robots" content="noindex, nofollow">
  <meta name="theme-color" content="#0e518d">
  <title>${esc(titel)} · yRelay</title>
  <link rel="stylesheet" href="/css/style.css">
  <link rel="icon" type="image/svg+xml" href="/img/logo.svg">
</head>
<body>
  <main class="solo">
    <div class="solo-tafel">
      <span class="wegweiser wegweiser-blau" aria-label="yRelay">yRelay</span>
      ${inhalt}
      ${rechtsLinks()}
    </div>
  </main>
</body>
</html>`);
}

function fehlerSeite(res, status, text) {
  seite(res, status, 'Verbindung nicht möglich', `
      <h1>Verbindung nicht möglich</h1>
      <p class="unterzeile">${esc(text)}</p>`);
}

function redirectMitParametern(res, redirectUri, parameter) {
  const ziel = new URL(redirectUri);
  for (const [k, v] of Object.entries(parameter)) if (v !== undefined && v !== null && v !== '') ziel.searchParams.set(k, v);
  res.set('Cache-Control', 'no-store');
  res.redirect(303, ziel.toString());
}

function hostVon(uri) {
  try {
    const u = new URL(uri);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.host : `${u.protocol}//`;
  } catch { return uri; }
}

function freigabeSeite(res, { anfrageId, client, redirectUri, scopes, fehler = null, benutzername = '', status = 200 }) {
  const name = client.client_name || 'Eine App';
  const angefragt = new Set(scopes);
  const recht = (scope, optionen) => `
          <div class="formular-gruppe">
            <label class="checkbox-label"><input type="checkbox" name="scope_${scope}" value="1" ${optionen.an ? 'checked' : ''} ${optionen.fest ? 'disabled' : ''}> ${esc(oauth.SCOPES[scope])}</label>
          </div>`;
  seite(res, status, `${name} verbinden`, `
      <h1>${esc(name)} verbinden</h1>
      <p class="unterzeile">${esc(name)} möchte mit deinem yRelay-Konto arbeiten. Melde dich an, um die Verbindung zu erlauben. Danach geht es zurück zu <strong>${esc(hostVon(redirectUri))}</strong>.</p>
      <div class="tafel">
        <form method="post" action="/oauth/authorize" autocomplete="on">
          <input type="hidden" name="anfrage" value="${esc(anfrageId)}">
          ${fehler ? `<div class="info-box fehler" role="alert">${icon('fehler')}<span>${esc(fehler)}</span></div>` : ''}
          <p class="formular-label">Was ${esc(name)} darf</p>
          ${recht('lesen', { an: true, fest: true })}
          ${recht('senden', { an: angefragt.has('senden') })}
          ${recht('notfall', { an: false })}
          <div class="formular-gruppe" style="margin-top:22px">
            <label class="formular-label" for="oauth-benutzername">Benutzername oder E-Mail</label>
            <input class="formular-eingabe" type="text" id="oauth-benutzername" name="benutzername" value="${esc(benutzername)}" autocomplete="username" required>
          </div>
          <div class="formular-gruppe">
            <label class="formular-label" for="oauth-passwort">Passwort</label>
            <input class="formular-eingabe" type="password" id="oauth-passwort" name="passwort" autocomplete="current-password" required>
          </div>
          <button type="submit" name="aktion" value="erlauben" class="btn btn-primaer btn-vollbreite btn-gross">Anmelden und erlauben</button>
          <button type="submit" name="aktion" value="ablehnen" class="btn btn-ghost btn-vollbreite" formnovalidate style="margin-top:10px">Ablehnen</button>
        </form>
      </div>
      <p class="text-gedaempft" style="margin-top:18px;font-size:14px">Den Namen der App gibt die App selbst an. Verwaltungsfunktionen sind über verbundene Apps nie erreichbar. Beenden kannst du die Verbindung jederzeit im Nutzermenü unter „Verbundene Apps“.</p>`);
}

// ─── Discovery ───────────────────────────────────────────────────────────────

function ressourcenMetadaten(req, res) {
  res.set('Cache-Control', 'public, max-age=300');
  res.json({
    resource: oauth.mcpUrl(req),
    resource_name: 'yRelay',
    authorization_servers: [oauth.basisUrl(req)],
    scopes_supported: oauth.SCOPE_LISTE,
    bearer_methods_supported: ['header'],
  });
}

router.get('/.well-known/oauth-protected-resource', ressourcenMetadaten);
router.get('/.well-known/oauth-protected-resource/mcp', ressourcenMetadaten);

function serverMetadaten(req, res) {
  const basis = oauth.basisUrl(req);
  res.set('Cache-Control', 'public, max-age=300');
  res.json({
    issuer: basis,
    authorization_endpoint: `${basis}/oauth/authorize`,
    token_endpoint: `${basis}/oauth/token`,
    registration_endpoint: `${basis}/oauth/register`,
    revocation_endpoint: `${basis}/oauth/revoke`,
    scopes_supported: oauth.SCOPE_LISTE,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    revocation_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    authorization_response_iss_parameter_supported: true,
    service_documentation: `${basis}/`,
  });
}

router.get('/.well-known/oauth-authorization-server', serverMetadaten);
router.get('/.well-known/oauth-authorization-server/mcp', serverMetadaten);

// ─── Dynamic Client Registration ─────────────────────────────────────────────

router.post('/oauth/register', (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!registrierungenProIp.pruefeUndZaehle(clientIp(req))) {
    return res.status(429).json({ error: 'too_many_requests', error_description: 'Zu viele Registrierungen. Bitte später erneut versuchen.' });
  }
  try {
    const client = oauth.registriereClient(req.body);
    res.status(201).json(client);
  } catch (err) {
    if (err instanceof oauth.OAuthFehler) return res.status(err.status).json(err.alsJson());
    console.error('[yRelay] OAuth-Registrierung fehlgeschlagen:', err);
    res.status(500).json({ error: 'server_error', error_description: 'Registrierung fehlgeschlagen.' });
  }
});

// ─── Autorisierung ───────────────────────────────────────────────────────────

router.get('/oauth/authorize', (req, res) => {
  const p = req.query;
  const pruefung = oauth.pruefeAutorisierungsanfrage(req, p);
  if (pruefung.fatal) return fehlerSeite(res, 400, pruefung.fatal);
  if (pruefung.fehler) {
    return redirectMitParametern(res, pruefung.redirectUri, {
      error: pruefung.fehler.code, error_description: pruefung.fehler.beschreibung, state: p.state, iss: oauth.basisUrl(req),
    });
  }
  const anfrageId = merkeAnfrage({
    clientId: pruefung.client.client_id,
    redirectUri: pruefung.redirectUri,
    codeChallenge: p.code_challenge,
    state: typeof p.state === 'string' ? p.state.slice(0, 2000) : undefined,
    resource: pruefung.resource,
    scopes: pruefung.scopes,
  });
  freigabeSeite(res, { anfrageId, client: pruefung.client, redirectUri: pruefung.redirectUri, scopes: pruefung.scopes });
});

router.post('/oauth/authorize', (req, res) => {
  const anfrageId = String(req.body?.anfrage || '');
  const anfrage = offeneAnfragen.get(anfrageId);
  if (!anfrage || anfrage.ablauf < Date.now()) {
    offeneAnfragen.delete(anfrageId);
    return fehlerSeite(res, 400, 'Diese Anmeldung ist abgelaufen. Bitte die Verbindung in der App neu starten.');
  }
  const client = oauth.ladeClient(anfrage.clientId);
  if (!client) {
    offeneAnfragen.delete(anfrageId);
    return fehlerSeite(res, 400, 'Diese App ist bei yRelay nicht mehr registriert.');
  }
  const iss = oauth.basisUrl(req);

  if (req.body.aktion === 'ablehnen') {
    offeneAnfragen.delete(anfrageId);
    return redirectMitParametern(res, anfrage.redirectUri, { error: 'access_denied', error_description: 'Die Verbindung wurde abgelehnt.', state: anfrage.state, iss });
  }

  const benutzername = String(req.body.benutzername || '').trim().slice(0, 200);
  const passwort = String(req.body.passwort || '');
  const nochmal = (fehler, status = 401) => freigabeSeite(res, { anfrageId, client, redirectUri: anfrage.redirectUri, scopes: anfrage.scopes, fehler, benutzername, status });
  const gesperrt = sekunden => {
    res.set('Retry-After', String(sekunden));
    return nochmal(loginSchutz.sperrText(sekunden), 429);
  };

  if (!benutzername || !passwort) {
    const warten = loginSchutz.loginWartezeit(req, null);
    return warten ? gesperrt(warten) : nochmal('Benutzername und Passwort sind erforderlich.', 400);
  }

  const user = db.prepare('SELECT * FROM users WHERE (username = ? OR email = ?) AND is_active = 1').get(benutzername, benutzername);
  const kontoSchluessel = loginSchutz.kontoSchluessel(benutzername, user);
  const warten = loginSchutz.loginWartezeit(req, kontoSchluessel);
  if (warten) return gesperrt(warten);

  if (!loginSchutz.passwortPasst(user, passwort)) {
    const jetztGesperrt = loginSchutz.meldeLoginFehler(req, kontoSchluessel);
    logAudit(user?.id || null, 'oauth_login_fehlgeschlagen', { client: client.client_name || client.client_id });
    return jetztGesperrt ? gesperrt(jetztGesperrt) : nochmal('Ungültige Anmeldedaten.');
  }
  loginSchutz.meldeLoginErfolg(kontoSchluessel);
  offeneAnfragen.delete(anfrageId);

  const gewaehlt = ['senden', 'notfall'].filter(s => req.body[`scope_${s}`] === '1');
  const scope = oauth.normalisiereScopeListe(gewaehlt);
  const code = oauth.erstelleCode({
    clientId: client.client_id,
    userId: user.id,
    redirectUri: anfrage.redirectUri,
    codeChallenge: anfrage.codeChallenge,
    scope,
    resource: anfrage.resource,
  });
  db.prepare('UPDATE users SET last_login = CURRENT_TIMESTAMP WHERE id = ?').run(user.id);
  logAudit(user.id, 'oauth_app_verbunden', { client: client.client_name || client.client_id, scope });
  redirectMitParametern(res, anfrage.redirectUri, { code, state: anfrage.state, iss });
});

// ─── Token ───────────────────────────────────────────────────────────────────

function tokenFehler(res, err) {
  if (err instanceof oauth.OAuthFehler) {
    if (err.status === 401) res.set('WWW-Authenticate', 'Basic realm="yRelay"');
    return res.status(err.status).json(err.alsJson());
  }
  console.error('[yRelay] OAuth-Token-Fehler:', err);
  return res.status(500).json({ error: 'server_error', error_description: 'Interner Fehler.' });
}

router.post('/oauth/token', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.set('Pragma', 'no-cache');
  if (!tokenAnfragenProIp.pruefeUndZaehle(clientIp(req))) {
    return res.status(429).json({ error: 'too_many_requests', error_description: 'Zu viele Anfragen.' });
  }
  try {
    const client = oauth.authentifiziereClient(req);
    const body = req.body || {};
    if (body.grant_type === 'authorization_code') {
      if (!client.grant_types.includes('authorization_code')) throw new oauth.OAuthFehler('unauthorized_client', 'Grant-Typ für diese App nicht erlaubt.');
      return res.json(oauth.tauscheCode(req, client, body));
    }
    if (body.grant_type === 'refresh_token') {
      if (!client.grant_types.includes('refresh_token')) throw new oauth.OAuthFehler('unauthorized_client', 'Grant-Typ für diese App nicht erlaubt.');
      return res.json(oauth.erneuere(req, client, body));
    }
    throw new oauth.OAuthFehler('unsupported_grant_type', 'Unterstützt werden authorization_code und refresh_token.');
  } catch (err) {
    return tokenFehler(res, err);
  }
});

router.post('/oauth/revoke', (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const client = oauth.authentifiziereClient(req);
    oauth.widerrufeToken(client, req.body?.token);
    res.status(200).end();
  } catch (err) {
    return tokenFehler(res, err);
  }
});

// ─── Verbundene Apps im Konto ────────────────────────────────────────────────

const konto = express.Router();
konto.use(requireAuth);

konto.get('/verbundene-apps', (req, res) => {
  res.json({ apps: oauth.verbundeneApps(req.user.id), mcpUrl: oauth.mcpUrl(req) });
});

konto.delete('/verbundene-apps/:id', (req, res) => {
  const ok = oauth.widerrufeVerbindung(req.user.id, Number(req.params.id));
  if (!ok) return res.status(404).json({ fehler: 'Verbindung nicht gefunden.' });
  logAudit(req.user.id, 'oauth_app_getrennt', { grant_id: Number(req.params.id) });
  res.json({ nachricht: 'Verbindung beendet. Die App hat keinen Zugriff mehr.' });
});

router.konto = konto;
router._intern = { offeneAnfragen, registrierungenProIp, tokenAnfragenProIp };
module.exports = router;
