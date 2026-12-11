// Gemeinsamer Schutz gegen Fehlversuche für alle Stellen, an denen ein Passwort geprüft wird:
// normales Login (/api/auth/login), Anmeldeseite für verbundene Apps (/oauth/authorize) und Passwort ändern.
// Alle nutzen dieselben Zähler, damit ein Angriff nicht auf die jeweils andere Seite ausweichen kann.
//
// Grenzwerte (gleitendes Fenster, nur im Arbeitsspeicher):
//   - 10 Fehlversuche pro IP in 15 Minuten
//   - 5 Fehlversuche pro Konto in 15 Minuten (ein erfolgreiches Login setzt das Konto zurück)
//   - Passwort vergessen: 5 Anfragen pro IP und 3 pro E-Mail-Adresse in einer Stunde
//   - Einladungs- und Reset-Links: 10 ungültige Links pro IP in 15 Minuten
const net = require('net');
const bcrypt = require('bcryptjs');
const { Begrenzer } = require('./rate-limit');

const VIERTELSTUNDE = 15 * 60 * 1000;
const STUNDE = 60 * 60 * 1000;

const GRENZEN = Object.freeze({
  loginProIp: 10,
  loginProKonto: 5,
  loginFensterMs: VIERTELSTUNDE,
  resetProIp: 5,
  resetProEmail: 3,
  resetFensterMs: STUNDE,
  linkFehlerProIp: 10,
  linkFensterMs: VIERTELSTUNDE,
});

const loginFehlerProIp = new Begrenzer({ max: GRENZEN.loginProIp, fensterMs: GRENZEN.loginFensterMs });
const loginFehlerProKonto = new Begrenzer({ max: GRENZEN.loginProKonto, fensterMs: GRENZEN.loginFensterMs });
const resetAnfragenProIp = new Begrenzer({ max: GRENZEN.resetProIp, fensterMs: GRENZEN.resetFensterMs });
const resetAnfragenProEmail = new Begrenzer({ max: GRENZEN.resetProEmail, fensterMs: GRENZEN.resetFensterMs });
const linkFehlerProIp = new Begrenzer({ max: GRENZEN.linkFehlerProIp, fensterMs: GRENZEN.linkFensterMs });

// ─── Client-IP ───────────────────────────────────────────────────────────────

function normalisiereIp(wert) {
  let ip = String(wert || '').trim();
  if (ip.startsWith('[')) ip = ip.slice(1, ip.indexOf(']') > 0 ? ip.indexOf(']') : undefined); // [v6]:port
  else if (/^\d+\.\d+\.\d+\.\d+:\d+$/.test(ip)) ip = ip.split(':')[0];               // v4:port
  if (/^::ffff:\d+\.\d+\.\d+\.\d+$/i.test(ip)) ip = ip.slice(7);
  return net.isIP(ip) ? ip.toLowerCase() : '';
}

function istPrivat(ip) {
  if (net.isIPv4(ip)) return /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/.test(ip);
  return ip === '::1' || /^f[cd][0-9a-f]{2}:/i.test(ip) || /^fe[89ab][0-9a-f]:/i.test(ip);
}

/**
 * Wie X-Forwarded-For behandelt wird, über die optionale Variable TRUST_PROXY:
 *   - nicht gesetzt (Standard): Kommt die Verbindung aus einem privaten Netz (z. B. Cosmos, Docker, Traefik),
 *     zählt der letzte Eintrag in X-Forwarded-For. Den hängt der Proxy selbst an, der Client kann ihn nicht fälschen.
 *     Kommt die Verbindung von einer öffentlichen Adresse, wird der Header ignoriert.
 *   - "false"/"0"/"off": Header nie beachten (App direkt erreichbar, ohne Proxy).
 *   - sonst: Wert geht an Express ("trust proxy", z. B. "1", "loopback, uniquelocal" oder eine IP-Liste),
 *     dann gilt req.ip.
 */
function proxyModus() {
  const wert = String(process.env.TRUST_PROXY ?? '').trim().toLowerCase();
  if (!wert) return 'auto';
  if (['false', '0', 'off', 'nein', 'no'].includes(wert)) return 'aus';
  return 'express';
}

/** Express-Wert für app.set('trust proxy'), oder null, wenn die Automatik gilt. */
function expressTrustProxy() {
  if (proxyModus() !== 'express') return null;
  const wert = String(process.env.TRUST_PROXY).trim();
  if (/^\d+$/.test(wert)) return Number(wert);
  if (wert.toLowerCase() === 'true') return true;
  return wert;
}

function clientIp(req) {
  const direkt = normalisiereIp(req.socket?.remoteAddress || req.ip);
  const modus = proxyModus();
  if (modus === 'express') return normalisiereIp(req.ip) || direkt;
  if (modus === 'aus' || !istPrivat(direkt)) return direkt;
  const eintraege = String(req.get?.('x-forwarded-for') || '').split(',').map(t => t.trim()).filter(Boolean);
  const letzter = normalisiereIp(eintraege[eintraege.length - 1]);
  return letzter || direkt;
}

function ipv6Netz64(ip) {
  // Auf die ersten vier Blöcke kürzen, damit ein /64-Netz nicht beliebig viele Adressen durchprobieren kann
  const [vorne, hinten = ''] = ip.split('::');
  const a = vorne ? vorne.split(':') : [];
  const b = hinten ? hinten.split(':') : [];
  const voll = ip.includes('::') ? [...a, ...Array(8 - a.length - b.length).fill('0'), ...b] : a;
  return voll.slice(0, 4).map(t => parseInt(t || '0', 16).toString(16)).join(':') + '::/64';
}

/** Schlüssel für IP-Zähler: IPv4 einzeln, IPv6 je /64-Netz. */
function ipSchluessel(req) {
  const ip = clientIp(req);
  if (!ip) return 'unbekannt';
  return net.isIPv6(ip) ? ipv6Netz64(ip) : ip;
}

// ─── Login-Fehlversuche ──────────────────────────────────────────────────────

/** Konto-Schlüssel: bekanntes Konto über seine ID (Benutzername und E-Mail zählen gemeinsam), sonst die Eingabe. */
function kontoSchluessel(eingabe, user) {
  if (user && user.id != null) return `id:${user.id}`;
  const name = String(eingabe || '').trim().toLowerCase();
  return name ? `name:${name}` : null;
}

/** Sekunden bis zum nächsten erlaubten Versuch (0 = nicht gesperrt). */
function loginWartezeit(req, schluessel) {
  const ms = Math.max(
    loginFehlerProIp.wartezeitMs(ipSchluessel(req)),
    schluessel ? loginFehlerProKonto.wartezeitMs(schluessel) : 0,
  );
  return ms > 0 ? Math.max(1, Math.ceil(ms / 1000)) : 0;
}

/** Zählt einen Fehlversuch für IP und Konto. Gibt die Wartezeit zurück, falls jetzt gesperrt. */
function meldeLoginFehler(req, schluessel) {
  loginFehlerProIp.zaehle(ipSchluessel(req));
  if (schluessel) loginFehlerProKonto.zaehle(schluessel);
  return loginWartezeit(req, schluessel);
}

/** Erfolgreiche Anmeldung: Kontozähler zurücksetzen (der IP-Zähler läuft weiter). */
function meldeLoginErfolg(schluessel) {
  if (schluessel) loginFehlerProKonto.zuruecksetzen(schluessel);
}

// Vergleich gegen einen Platzhalter-Hash, damit unbekannte Konten nicht schneller antworten (keine Enumeration über die Zeit)
let platzhalterHash = null;
function passwortPasst(user, passwort) {
  if (!user || !user.password_hash) {
    if (!platzhalterHash) platzhalterHash = bcrypt.hashSync('yrelay-platzhalter', 12);
    bcrypt.compareSync(String(passwort || ''), platzhalterHash);
    return false;
  }
  return bcrypt.compareSync(String(passwort || ''), user.password_hash);
}

function wartezeitText(sekunden) {
  if (sekunden < 60) return 'einen Moment';
  const minuten = Math.ceil(sekunden / 60);
  return minuten === 1 ? '1 Minute' : `${minuten} Minuten`;
}

function sperrText(sekunden, was = 'Zu viele Fehlversuche.') {
  return `${was} Bitte warte ${wartezeitText(sekunden)} und versuche es dann erneut.`;
}

/** 429 mit Retry-After und deutscher Meldung für JSON-APIs. */
function sendeSperre(res, sekunden, was) {
  res.set('Retry-After', String(sekunden));
  return res.status(429).json({ fehler: sperrText(sekunden, was), wartezeit_sekunden: sekunden });
}

// ─── Passwort vergessen, Einladungs- und Reset-Links ─────────────────────────

/** Zählt eine Reset-Anfrage. Gibt Wartezeit in Sekunden zurück, wenn das Limit schon erreicht war (dann nicht gezählt). */
function pruefeResetAnfrage(req, email) {
  const ip = ipSchluessel(req);
  const mail = `mail:${String(email || '').trim().toLowerCase()}`;
  const ms = Math.max(resetAnfragenProIp.wartezeitMs(ip), resetAnfragenProEmail.wartezeitMs(mail));
  if (ms > 0) return Math.max(1, Math.ceil(ms / 1000));
  resetAnfragenProIp.zaehle(ip);
  resetAnfragenProEmail.zaehle(mail);
  return 0;
}

function linkWartezeit(req) {
  const ms = linkFehlerProIp.wartezeitMs(ipSchluessel(req));
  return ms > 0 ? Math.max(1, Math.ceil(ms / 1000)) : 0;
}

function meldeLinkFehler(req) {
  linkFehlerProIp.zaehle(ipSchluessel(req));
}

/** Alle Zähler leeren (nur für Tests). */
function _allesZuruecksetzen() {
  for (const b of [loginFehlerProIp, loginFehlerProKonto, resetAnfragenProIp, resetAnfragenProEmail, linkFehlerProIp]) b.leeren();
}

module.exports = {
  GRENZEN,
  clientIp,
  ipSchluessel,
  expressTrustProxy,
  kontoSchluessel,
  loginWartezeit,
  meldeLoginFehler,
  meldeLoginErfolg,
  passwortPasst,
  sperrText,
  sendeSperre,
  pruefeResetAnfrage,
  linkWartezeit,
  meldeLinkFehler,
  _allesZuruecksetzen,
};
