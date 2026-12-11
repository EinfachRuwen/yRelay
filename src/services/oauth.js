// OAuth 2.1 Authorization Server für den yRelay-MCP-Server (/mcp).
// Umfang nach MCP-Autorisierungsspezifikation: Dynamic Client Registration (RFC 7591),
// Authorization Code mit PKCE S256, Refresh Tokens mit Rotation, Resource Indicators (RFC 8707),
// Token-Widerruf (RFC 7009). Tokens und Codes liegen nur als SHA-256-Hash in der Datenbank.
const crypto = require('crypto');
const { db, getSetting } = require('../db');

const ACCESS_DAUER_MS = 60 * 60 * 1000;            // 1 Stunde
const REFRESH_DAUER_MS = 30 * 24 * 60 * 60 * 1000; // 30 Tage (verlängert sich bei jeder Erneuerung)
const CODE_DAUER_MS = 5 * 60 * 1000;               // 5 Minuten, Code ist nur einmal gültig
const REFRESH_KULANZ_MS = 60 * 1000;               // doppelte Erneuerung (z. B. Netzwerk-Wiederholung) kurz tolerieren

// Berechtigungen, die eine verbundene App bekommen kann. „lesen“ ist immer dabei.
const SCOPES = {
  lesen: 'Deine Nachrichten und Antworten, das Schul-Dashboard, Wetter und Fahrplanauskunft lesen',
  senden: 'In deinem Namen Nachrichten senden, beantworten, planen und abbrechen, Rückfragen beantworten und das Schul-Dashboard bedienen',
  notfall: 'Wichtig- und Notfall-Meldungen auslösen (jede Meldung muss in der App zusätzlich bestätigt werden)',
};
const SCOPE_LISTE = Object.keys(SCOPES);
const STANDARD_SCOPES = ['lesen', 'senden'];

class OAuthFehler extends Error {
  constructor(code, beschreibung, status = 400) {
    super(beschreibung);
    this.code = code;
    this.status = status;
  }
  alsJson() {
    return { error: this.code, error_description: this.message };
  }
}

const hash = wert => crypto.createHash('sha256').update(String(wert)).digest('hex');
const zufall = (praefix, bytes = 32) => `${praefix}${crypto.randomBytes(bytes).toString('base64url')}`;

function gleich(a, b) {
  const pa = Buffer.from(String(a));
  const pb = Buffer.from(String(b));
  return pa.length === pb.length && crypto.timingSafeEqual(pa, pb);
}

// ─── Adressen ────────────────────────────────────────────────────────────────

function istLokal(url) {
  return /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(url);
}

/**
 * Öffentliche Basisadresse der Instanz (Issuer). Maßgeblich ist app_url aus den Einstellungen
 * (bzw. APP_URL). Steht dort nur der lokale Standardwert, wird die Adresse aus der Anfrage
 * abgeleitet (hinter einem Reverse Proxy über X-Forwarded-Proto/-Host).
 */
function basisUrl(req) {
  const gesetzt = String(getSetting('app_url') || '').trim().replace(/\/+$/, '');
  if (gesetzt && /^https?:\/\//i.test(gesetzt) && !istLokal(gesetzt)) return gesetzt;
  if (!req) return gesetzt || 'http://localhost:3000';
  const proto = String(req.get('x-forwarded-proto') || req.protocol || 'http').split(',')[0].trim();
  const host = String(req.get('x-forwarded-host') || req.get('host') || 'localhost').split(',')[0].trim();
  return `${proto}://${host}`;
}

const mcpUrl = req => `${basisUrl(req)}/mcp`;

function normalisiereRessource(wert) {
  try {
    const u = new URL(String(wert));
    u.hash = '';
    return `${u.origin}${u.pathname.replace(/\/+$/, '')}${u.search}`.toLowerCase();
  } catch { return null; }
}

/** Prüft den resource-Parameter (RFC 8707). Erlaubt sind die MCP-Adresse und die Basisadresse. */
function pruefeRessource(req, resource) {
  if (resource === undefined || resource === null || resource === '') return mcpUrl(req);
  const gegeben = normalisiereRessource(resource);
  const erlaubt = [mcpUrl(req), basisUrl(req)].map(normalisiereRessource);
  if (!gegeben || !erlaubt.includes(gegeben)) {
    throw new OAuthFehler('invalid_target', 'Die angefragte Ressource gehört nicht zu diesem Server.');
  }
  return mcpUrl(req);
}

// ─── Scopes ──────────────────────────────────────────────────────────────────

function parseScopes(scope) {
  return [...new Set(String(scope || '').split(/\s+/).filter(s => SCOPE_LISTE.includes(s)))];
}

/** Welche Scopes die App erbittet; ohne bekannte Angabe die Standard-Scopes. */
function angefragteScopes(scope) {
  const liste = parseScopes(scope);
  return liste.length ? liste : [...STANDARD_SCOPES];
}

function normalisiereScopeListe(liste) {
  const menge = new Set(['lesen', ...liste.filter(s => SCOPE_LISTE.includes(s))]);
  return SCOPE_LISTE.filter(s => menge.has(s)).join(' ');
}

// ─── Redirect-URIs ───────────────────────────────────────────────────────────

const VERBOTENE_SCHEMATA = new Set(['javascript:', 'data:', 'file:', 'vbscript:', 'about:', 'blob:', 'ws:', 'wss:', 'ftp:']);

/**
 * Erlaubt sind https-Adressen, http nur für Loopback (localhost, 127.0.0.1, [::1]) und
 * eigene App-Schemata (RFC 8252). Fragmente und eingebettete Zugangsdaten sind verboten.
 */
function istGueltigeRedirectUri(uri) {
  if (typeof uri !== 'string' || !uri || uri.length > 2000) return false;
  let u;
  try { u = new URL(uri); } catch { return false; }
  if (u.hash || uri.includes('#')) return false;
  if (u.username || u.password) return false;
  if (VERBOTENE_SCHEMATA.has(u.protocol)) return false;
  if (u.protocol === 'https:') return !!u.hostname;
  if (u.protocol === 'http:') return ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  return /^[a-z][a-z0-9+.-]*:$/.test(u.protocol);
}

/** Exakter Vergleich; bei Loopback-Adressen darf der Port abweichen (RFC 8252, Abschnitt 7.3). */
function redirectPasst(registriert, gegeben) {
  if (registriert === gegeben) return true;
  try {
    const a = new URL(registriert);
    const b = new URL(gegeben);
    const loopback = h => ['localhost', '127.0.0.1', '[::1]'].includes(h);
    return a.protocol === 'http:' && b.protocol === 'http:' && loopback(a.hostname) && a.hostname === b.hostname
      && a.pathname === b.pathname && a.search === b.search;
  } catch { return false; }
}

// ─── Clients (Dynamic Client Registration) ──────────────────────────────────

function clientAusZeile(zeile) {
  if (!zeile) return null;
  return {
    ...zeile,
    redirect_uris: JSON.parse(zeile.redirect_uris || '[]'),
    grant_types: JSON.parse(zeile.grant_types || '[]'),
  };
}

function ladeClient(clientId) {
  if (!clientId || typeof clientId !== 'string' || clientId.length > 200) return null;
  return clientAusZeile(db.prepare('SELECT * FROM oauth_clients WHERE client_id = ?').get(clientId));
}

function kurzerText(wert, max) {
  if (typeof wert !== 'string') return null;
  const t = wert.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return t ? t.slice(0, max) : null;
}

function registriereClient(meta = {}) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
    throw new OAuthFehler('invalid_client_metadata', 'Ungültige Client-Metadaten.');
  }
  const uris = meta.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > 10) {
    throw new OAuthFehler('invalid_redirect_uri', 'redirect_uris muss 1 bis 10 Adressen enthalten.');
  }
  for (const uri of uris) {
    if (!istGueltigeRedirectUri(uri)) {
      throw new OAuthFehler('invalid_redirect_uri', `Ungültige Redirect-URI: ${String(uri).slice(0, 200)}`);
    }
  }

  const grantTypes = meta.grant_types === undefined ? ['authorization_code', 'refresh_token'] : meta.grant_types;
  if (!Array.isArray(grantTypes) || grantTypes.length === 0 || grantTypes.some(g => !['authorization_code', 'refresh_token'].includes(g)) || !grantTypes.includes('authorization_code')) {
    throw new OAuthFehler('invalid_client_metadata', 'Unterstützt werden nur authorization_code und refresh_token.');
  }
  const responseTypes = meta.response_types === undefined ? ['code'] : meta.response_types;
  if (!Array.isArray(responseTypes) || responseTypes.some(r => r !== 'code')) {
    throw new OAuthFehler('invalid_client_metadata', 'Unterstützt wird nur response_type "code".');
  }
  const authMethode = meta.token_endpoint_auth_method || 'none';
  if (!['none', 'client_secret_post', 'client_secret_basic'].includes(authMethode)) {
    throw new OAuthFehler('invalid_client_metadata', 'Nicht unterstützte token_endpoint_auth_method.');
  }

  const clientName = kurzerText(meta.client_name, 100);
  let clientUri = kurzerText(meta.client_uri, 300);
  if (clientUri && !/^https:\/\//i.test(clientUri)) clientUri = null;

  const clientId = zufall('yrc_', 18);
  const geheimnis = authMethode === 'none' ? null : zufall('yrs_', 32);
  const jetzt = Date.now();

  aufraeumen();
  db.prepare(`
    INSERT INTO oauth_clients (client_id, client_secret_hash, client_name, client_uri, redirect_uris, grant_types, token_endpoint_auth_method, erstellt_am)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(clientId, geheimnis ? hash(geheimnis) : null, clientName, clientUri, JSON.stringify(uris), JSON.stringify(grantTypes), authMethode, jetzt);

  const antwort = {
    client_id: clientId,
    client_id_issued_at: Math.floor(jetzt / 1000),
    client_name: clientName || undefined,
    client_uri: clientUri || undefined,
    redirect_uris: uris,
    grant_types: grantTypes,
    response_types: ['code'],
    token_endpoint_auth_method: authMethode,
    scope: SCOPE_LISTE.join(' '),
  };
  if (geheimnis) {
    antwort.client_secret = geheimnis;
    antwort.client_secret_expires_at = 0;
  }
  return antwort;
}

/**
 * Client am Token- bzw. Revoke-Endpunkt authentifizieren:
 * öffentliche Clients über client_id, vertrauliche über Basic-Auth oder client_secret im Body.
 */
function authentifiziereClient(req) {
  let clientId = req.body?.client_id;
  let geheimnis = req.body?.client_secret;
  const header = req.get('authorization') || '';
  if (/^basic /i.test(header)) {
    try {
      const [id, sec] = Buffer.from(header.slice(6).trim(), 'base64').toString('utf8').split(':');
      clientId = decodeURIComponent(id || '');
      geheimnis = decodeURIComponent(sec || '');
    } catch {
      throw new OAuthFehler('invalid_client', 'Ungültige Client-Anmeldung.', 401);
    }
  }
  const client = ladeClient(clientId);
  if (!client) throw new OAuthFehler('invalid_client', 'Unbekannter Client. Bitte die App neu verbinden.', 401);
  if (client.token_endpoint_auth_method !== 'none') {
    if (!geheimnis || !client.client_secret_hash || !gleich(hash(geheimnis), client.client_secret_hash)) {
      throw new OAuthFehler('invalid_client', 'Client-Anmeldung fehlgeschlagen.', 401);
    }
  }
  return client;
}

// ─── Autorisierung ───────────────────────────────────────────────────────────

/** Prüft eine Autorisierungsanfrage. Fehler ohne gültigen Client/Redirect dürfen nicht weitergeleitet werden. */
function pruefeAutorisierungsanfrage(req, p) {
  const client = ladeClient(p.client_id);
  if (!client) return { fatal: 'Diese App ist bei yRelay nicht (mehr) registriert. Bitte die Verbindung in der App neu einrichten.' };
  let redirectUri = p.redirect_uri;
  if (!redirectUri) {
    if (client.redirect_uris.length !== 1) return { fatal: 'Die Anfrage enthält keine redirect_uri.' };
    redirectUri = client.redirect_uris[0];
  }
  if (!client.redirect_uris.some(r => redirectPasst(r, redirectUri))) {
    return { fatal: 'Die Rücksprungadresse dieser App ist nicht registriert.' };
  }
  const fehler = (code, beschreibung) => ({ client, redirectUri, fehler: { code, beschreibung } });
  if (p.response_type !== 'code') return fehler('unsupported_response_type', 'Nur response_type=code wird unterstützt.');
  if (!p.code_challenge || !/^[A-Za-z0-9_-]{43,128}$/.test(p.code_challenge)) return fehler('invalid_request', 'PKCE (code_challenge) ist erforderlich.');
  if (p.code_challenge_method !== 'S256') return fehler('invalid_request', 'Nur code_challenge_method=S256 wird unterstützt.');
  let resource;
  try { resource = pruefeRessource(req, p.resource); } catch (e) { return fehler(e.code, e.message); }
  return { client, redirectUri, resource, scopes: angefragteScopes(p.scope) };
}

function erstelleCode({ clientId, userId, redirectUri, codeChallenge, scope, resource }) {
  const code = zufall('yrcode_', 32);
  db.prepare(`
    INSERT INTO oauth_codes (code_hash, client_id, user_id, redirect_uri, code_challenge, scope, resource, laeuft_ab)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(hash(code), clientId, userId, redirectUri, codeChallenge, scope, resource, Date.now() + CODE_DAUER_MS);
  return code;
}

function pkcePasst(verifier, challenge) {
  if (typeof verifier !== 'string' || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false;
  return gleich(crypto.createHash('sha256').update(verifier).digest('base64url'), challenge);
}

function widerrufeGrantIntern(grantId) {
  const jetzt = Date.now();
  db.prepare('UPDATE oauth_grants SET widerrufen_am = ? WHERE id = ? AND widerrufen_am IS NULL').run(jetzt, grantId);
  db.prepare('UPDATE oauth_tokens SET widerrufen_am = ? WHERE grant_id = ? AND widerrufen_am IS NULL').run(jetzt, grantId);
}

function stelleTokensAus(grantId, scope) {
  const jetzt = Date.now();
  const accessToken = zufall('yra_', 32);
  const refreshToken = zufall('yrr_', 32);
  const einfuegen = db.prepare('INSERT INTO oauth_tokens (token_hash, grant_id, typ, laeuft_ab, erstellt_am) VALUES (?, ?, ?, ?, ?)');
  einfuegen.run(hash(accessToken), grantId, 'access', jetzt + ACCESS_DAUER_MS, jetzt);
  einfuegen.run(hash(refreshToken), grantId, 'refresh', jetzt + REFRESH_DAUER_MS, jetzt);
  return {
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: Math.floor(ACCESS_DAUER_MS / 1000),
    refresh_token: refreshToken,
    scope,
  };
}

/** grant_type=authorization_code */
function tauscheCode(req, client, { code, redirect_uri, code_verifier, resource }) {
  if (!code || typeof code !== 'string') throw new OAuthFehler('invalid_request', 'code fehlt.');
  if (!code_verifier) throw new OAuthFehler('invalid_request', 'code_verifier fehlt (PKCE).');
  const eintrag = db.prepare('SELECT * FROM oauth_codes WHERE code_hash = ?').get(hash(code));
  if (!eintrag || eintrag.client_id !== client.client_id) throw new OAuthFehler('invalid_grant', 'Ungültiger Autorisierungscode.');
  if (eintrag.eingeloest_am) {
    // Wiederverwendung: alles widerrufen, was mit diesem Code ausgestellt wurde
    if (eintrag.grant_id) widerrufeGrantIntern(eintrag.grant_id);
    throw new OAuthFehler('invalid_grant', 'Der Autorisierungscode wurde bereits verwendet.');
  }
  if (eintrag.laeuft_ab < Date.now()) throw new OAuthFehler('invalid_grant', 'Der Autorisierungscode ist abgelaufen.');
  if (redirect_uri && redirect_uri !== eintrag.redirect_uri) throw new OAuthFehler('invalid_grant', 'redirect_uri passt nicht zur Autorisierung.');
  if (!pkcePasst(code_verifier, eintrag.code_challenge)) throw new OAuthFehler('invalid_grant', 'PKCE-Prüfung fehlgeschlagen.');
  if (resource && pruefeRessource(req, resource) !== eintrag.resource) throw new OAuthFehler('invalid_target', 'Ressource passt nicht zur Autorisierung.');

  const nutzer = db.prepare('SELECT id, is_active FROM users WHERE id = ?').get(eintrag.user_id);
  if (!nutzer || !nutzer.is_active) throw new OAuthFehler('invalid_grant', 'Das Konto ist deaktiviert.');

  const jetzt = Date.now();
  const ausstellen = db.transaction(() => {
    // Code sofort entwerten (auch bei parallelen Anfragen nur einmal)
    const markiert = db.prepare('UPDATE oauth_codes SET eingeloest_am = ? WHERE code_hash = ? AND eingeloest_am IS NULL').run(jetzt, eintrag.code_hash);
    if (markiert.changes !== 1) throw new OAuthFehler('invalid_grant', 'Der Autorisierungscode wurde bereits verwendet.');
    // Eine Verbindung pro Nutzer und App: bestehende aktive Verbindung weiterverwenden
    let grant = db.prepare('SELECT id FROM oauth_grants WHERE user_id = ? AND client_id = ? AND widerrufen_am IS NULL').get(eintrag.user_id, client.client_id);
    if (grant) {
      db.prepare('UPDATE oauth_grants SET scope = ?, resource = ?, zuletzt_genutzt = ? WHERE id = ?').run(eintrag.scope, eintrag.resource, jetzt, grant.id);
    } else {
      grant = { id: db.prepare('INSERT INTO oauth_grants (user_id, client_id, scope, resource, erstellt_am, zuletzt_genutzt) VALUES (?, ?, ?, ?, ?, ?)')
        .run(eintrag.user_id, client.client_id, eintrag.scope, eintrag.resource, jetzt, jetzt).lastInsertRowid };
    }
    db.prepare('UPDATE oauth_codes SET grant_id = ? WHERE code_hash = ?').run(grant.id, eintrag.code_hash);
    db.prepare('UPDATE oauth_clients SET zuletzt_genutzt = ? WHERE client_id = ?').run(jetzt, client.client_id);
    return stelleTokensAus(grant.id, eintrag.scope);
  });
  return ausstellen();
}

/** grant_type=refresh_token (mit Rotation und Erkennung wiederverwendeter Tokens) */
function erneuere(req, client, { refresh_token, scope, resource }) {
  if (!refresh_token || typeof refresh_token !== 'string') throw new OAuthFehler('invalid_request', 'refresh_token fehlt.');
  const eintrag = db.prepare(`
    SELECT t.*, g.user_id, g.client_id, g.scope AS grant_scope, g.resource, g.widerrufen_am AS grant_widerrufen
    FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id
    WHERE t.token_hash = ? AND t.typ = 'refresh'
  `).get(hash(refresh_token));
  if (!eintrag || eintrag.client_id !== client.client_id) throw new OAuthFehler('invalid_grant', 'Ungültiges Refresh-Token.');
  if (eintrag.grant_widerrufen) throw new OAuthFehler('invalid_grant', 'Die Verbindung wurde widerrufen.');
  if (eintrag.widerrufen_am) {
    if (Date.now() - eintrag.widerrufen_am > REFRESH_KULANZ_MS) widerrufeGrantIntern(eintrag.grant_id);
    throw new OAuthFehler('invalid_grant', 'Das Refresh-Token wurde bereits verwendet.');
  }
  if (eintrag.laeuft_ab < Date.now()) throw new OAuthFehler('invalid_grant', 'Das Refresh-Token ist abgelaufen.');
  if (resource && pruefeRessource(req, resource) !== eintrag.resource) throw new OAuthFehler('invalid_target', 'Ressource passt nicht zur Verbindung.');

  const nutzer = db.prepare('SELECT id, is_active FROM users WHERE id = ?').get(eintrag.user_id);
  if (!nutzer || !nutzer.is_active) throw new OAuthFehler('invalid_grant', 'Das Konto ist deaktiviert.');

  // Optional engerer Scope, nie mehr als bewilligt
  let neuerScope = eintrag.grant_scope;
  if (scope) {
    const gewuenscht = parseScopes(scope);
    const bewilligt = eintrag.grant_scope.split(' ');
    if (gewuenscht.some(s => !bewilligt.includes(s))) throw new OAuthFehler('invalid_scope', 'Mehr Rechte als bewilligt angefragt.');
    neuerScope = normalisiereScopeListe(gewuenscht);
  }

  const jetzt = Date.now();
  return db.transaction(() => {
    const markiert = db.prepare('UPDATE oauth_tokens SET widerrufen_am = ? WHERE token_hash = ? AND widerrufen_am IS NULL').run(jetzt, eintrag.token_hash);
    if (markiert.changes !== 1) throw new OAuthFehler('invalid_grant', 'Das Refresh-Token wurde bereits verwendet.');
    db.prepare('UPDATE oauth_grants SET zuletzt_genutzt = ? WHERE id = ?').run(jetzt, eintrag.grant_id);
    return stelleTokensAus(eintrag.grant_id, neuerScope);
  })();
}

/** RFC 7009: Token widerrufen. Ein Refresh-Token beendet die ganze Verbindung. */
function widerrufeToken(client, token) {
  if (!token || typeof token !== 'string') return;
  const eintrag = db.prepare(`
    SELECT t.token_hash, t.typ, t.grant_id, g.client_id FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id
    WHERE t.token_hash = ?
  `).get(hash(token));
  if (!eintrag || eintrag.client_id !== client.client_id) return;
  if (eintrag.typ === 'refresh') widerrufeGrantIntern(eintrag.grant_id);
  else db.prepare('UPDATE oauth_tokens SET widerrufen_am = ? WHERE token_hash = ? AND widerrufen_am IS NULL').run(Date.now(), eintrag.token_hash);
}

/** Prüft ein Access-Token für den MCP-Endpunkt. Liefert { grantId, userId, clientId, clientName, scopes } oder null. */
function pruefeAccessToken(req, token) {
  if (!token || typeof token !== 'string' || token.length > 200) return null;
  const eintrag = db.prepare(`
    SELECT t.laeuft_ab, t.widerrufen_am, g.id AS grant_id, g.user_id, g.client_id, g.scope, g.resource,
           g.widerrufen_am AS grant_widerrufen, g.zuletzt_genutzt, c.client_name
    FROM oauth_tokens t
    JOIN oauth_grants g ON g.id = t.grant_id
    JOIN oauth_clients c ON c.client_id = g.client_id
    WHERE t.token_hash = ? AND t.typ = 'access'
  `).get(hash(token));
  if (!eintrag || eintrag.widerrufen_am || eintrag.grant_widerrufen || eintrag.laeuft_ab < Date.now()) return null;
  // Token gilt nur für diesen MCP-Server (Audience-Bindung)
  if (eintrag.resource && normalisiereRessource(eintrag.resource) !== normalisiereRessource(mcpUrl(req))) return null;
  if (!eintrag.zuletzt_genutzt || Date.now() - eintrag.zuletzt_genutzt > 5 * 60 * 1000) {
    db.prepare('UPDATE oauth_grants SET zuletzt_genutzt = ? WHERE id = ?').run(Date.now(), eintrag.grant_id);
  }
  return {
    grantId: eintrag.grant_id,
    userId: eintrag.user_id,
    clientId: eintrag.client_id,
    clientName: eintrag.client_name || 'Unbenannte App',
    scopes: eintrag.scope.split(' ').filter(Boolean),
    ablauf: eintrag.laeuft_ab,
  };
}

// ─── Verbundene Apps im Konto ────────────────────────────────────────────────

function verbundeneApps(userId) {
  return db.prepare(`
    SELECT g.id, g.scope, g.erstellt_am, g.zuletzt_genutzt, c.client_name, c.client_uri
    FROM oauth_grants g JOIN oauth_clients c ON c.client_id = g.client_id
    WHERE g.user_id = ? AND g.widerrufen_am IS NULL
      AND EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.grant_id = g.id AND t.typ = 'refresh' AND t.widerrufen_am IS NULL AND t.laeuft_ab > ?)
    ORDER BY COALESCE(g.zuletzt_genutzt, g.erstellt_am) DESC
  `).all(userId, Date.now()).map(z => ({
    id: z.id,
    name: z.client_name || 'Unbenannte App',
    adresse: z.client_uri || null,
    rechte: z.scope.split(' ').filter(Boolean),
    verbundenAm: new Date(z.erstellt_am).toISOString(),
    zuletztGenutzt: z.zuletzt_genutzt ? new Date(z.zuletzt_genutzt).toISOString() : null,
  }));
}

function widerrufeVerbindung(userId, grantId) {
  const grant = db.prepare('SELECT id FROM oauth_grants WHERE id = ? AND user_id = ? AND widerrufen_am IS NULL').get(grantId, userId);
  if (!grant) return false;
  widerrufeGrantIntern(grant.id);
  return true;
}

/** Alle Verbindungen eines Nutzers beenden (z. B. nach Passwortänderung). */
function widerrufeAlleVerbindungen(userId) {
  const grants = db.prepare('SELECT id FROM oauth_grants WHERE user_id = ? AND widerrufen_am IS NULL').all(userId);
  for (const g of grants) widerrufeGrantIntern(g.id);
  return grants.length;
}

// ─── Aufräumen ───────────────────────────────────────────────────────────────

let letztesAufraeumen = 0;
function aufraeumen() {
  const jetzt = Date.now();
  if (jetzt - letztesAufraeumen < 60 * 60 * 1000) return;
  letztesAufraeumen = jetzt;
  const tag = 24 * 60 * 60 * 1000;
  db.prepare('DELETE FROM oauth_codes WHERE laeuft_ab < ?').run(jetzt - tag);
  db.prepare('DELETE FROM oauth_tokens WHERE laeuft_ab < ? OR (widerrufen_am IS NOT NULL AND widerrufen_am < ?)').run(jetzt - tag, jetzt - tag);
  db.prepare('DELETE FROM oauth_grants WHERE widerrufen_am IS NOT NULL AND widerrufen_am < ?').run(jetzt - 30 * tag);
  // Registrierte, aber nie verbundene Clients nach 30 Tagen entfernen
  db.prepare(`DELETE FROM oauth_clients WHERE erstellt_am < ? AND client_id NOT IN (SELECT client_id FROM oauth_grants)`).run(jetzt - 30 * tag);
}

module.exports = {
  SCOPES, SCOPE_LISTE, STANDARD_SCOPES, OAuthFehler,
  ACCESS_DAUER_MS, REFRESH_DAUER_MS, CODE_DAUER_MS,
  basisUrl, mcpUrl, pruefeRessource, parseScopes, angefragteScopes, normalisiereScopeListe,
  istGueltigeRedirectUri, redirectPasst,
  ladeClient, registriereClient, authentifiziereClient,
  pruefeAutorisierungsanfrage, erstelleCode, pkcePasst, tauscheCode, erneuere, widerrufeToken,
  pruefeAccessToken, verbundeneApps, widerrufeVerbindung, widerrufeAlleVerbindungen, aufraeumen,
};
