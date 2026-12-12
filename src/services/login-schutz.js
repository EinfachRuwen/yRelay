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

/** IPv6 voll ausgeschrieben (8 Blöcke), damit gleiche Adressen in unterschiedlicher Schreibweise vergleichbar sind. */
function ipv6Bloecke(ip) {
  const [vorne, hinten = ''] = ip.split('::');
  const a = vorne ? vorne.split(':') : [];
  const b = hinten ? hinten.split(':') : [];
  const voll = ip.includes('::') ? [...a, ...Array(8 - a.length - b.length).fill('0'), ...b] : a;
  return voll.map(t => parseInt(t || '0', 16));
}

/** Gleiche Adresse? (IPv6 unabhängig von der Schreibweise) */
function gleicheIp(a, b) {
  if (!a || !b) return false;
  if (net.isIPv6(a) && net.isIPv6(b)) return ipv6Bloecke(a).join(':') === ipv6Bloecke(b).join(':');
  return a === b;
}

/**
 * Private oder interne Adresse, also ein Proxy-Hop und kein echter Client:
 * Loopback, RFC 1918, Link-Local, Carrier-Grade-NAT (100.64.0.0/10, z. B. Tailscale), 0.0.0.0/8,
 * IPv6 Loopback, Unique Local (fc00::/7) und Link-Local (fe80::/10).
 */
function istPrivat(ip) {
  if (net.isIPv4(ip)) return /^(127\.|10\.|0\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(ip);
  if (!net.isIPv6(ip)) return false;
  return ip === '::1' || ip === '::' || /^f[cd][0-9a-f]{0,2}:/i.test(ip) || /^fe[89ab][0-9a-f]?:/i.test(ip);
}

/**
 * Wie die Client-IP ermittelt wird, über die optionale Variable TRUST_PROXY:
 *   - nicht gesetzt (Standard, Automatik):
 *       Kommt die Verbindung von einer öffentlichen Adresse, ist das die Client-IP; alle Header werden ignoriert
 *       (App direkt erreichbar, Header könnten vom Angreifer stammen).
 *       Kommt die Verbindung aus einem privaten Netz (Cosmos, Docker, Traefik, cloudflared), steht ein Proxy davor:
 *         1. X-Forwarded-For wird von rechts gelesen. Private Einträge sind Proxy-Hops (z. B. cloudflared im
 *            privaten Netz) und werden übersprungen. Der erste öffentliche Eintrag ist der Client. Einträge links
 *            davon hat der Client selbst mitgeschickt und sind wertlos.
 *         2. CF-Connecting-IP (Cloudflare, auch über Cloudflare Tunnel) wird genutzt, wenn er eine gültige IP enthält
 *            und zur Kette passt, also gleich dem Ergebnis aus 1. ist oder die Kette keine öffentliche Adresse
 *            enthält. Widerspricht er der Kette, kam die Anfrage nicht über Cloudflare (z. B. direkt an den Proxy)
 *            und der Header ist gefälscht; dann gilt die Kette.
 *         3. Ohne öffentlichen Eintrag gilt der letzte Eintrag in X-Forwarded-For (vom direkten Proxy angehängt),
 *            sonst die Gegenstelle selbst.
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

function header(req, name) {
  const wert = typeof req.get === 'function' ? req.get(name) : req.headers?.[name];
  return Array.isArray(wert) ? wert.join(',') : String(wert || '');
}

/** X-Forwarded-For von rechts: erster öffentlicher Eintrag, bei unbrauchbarem Eintrag Abbruch. */
function ausForwardedFor(eintraege) {
  for (let i = eintraege.length - 1; i >= 0; i--) {
    const ip = normalisiereIp(eintraege[i]);
    if (!ip) return '';             // Unsinn vor dem ersten öffentlichen Hop: nicht weiterlesen
    if (!istPrivat(ip)) return ip;  // erster öffentlicher Hop von rechts = Client
  }
  return '';
}

function clientIp(req) {
  const direkt = normalisiereIp(req.socket?.remoteAddress || req.ip);
  const modus = proxyModus();
  if (modus === 'express') return normalisiereIp(req.ip) || direkt;
  if (modus === 'aus' || !istPrivat(direkt)) return direkt;

  const eintraege = header(req, 'x-forwarded-for').split(',').map(t => t.trim()).filter(Boolean);
  const ausKette = ausForwardedFor(eintraege);

  const cf = header(req, 'cf-connecting-ip').trim();
  const cfIp = cf.includes(',') ? '' : normalisiereIp(cf);
  if (cfIp && !istPrivat(cfIp) && (!ausKette || gleicheIp(cfIp, ausKette))) return cfIp;

  if (ausKette) return ausKette;
  return normalisiereIp(eintraege[eintraege.length - 1]) || direkt;
}

function ipv6Netz64(ip) {
  // Auf die ersten vier Blöcke kürzen, damit ein /64-Netz nicht beliebig viele Adressen durchprobieren kann
  return ipv6Bloecke(ip).slice(0, 4).map(t => t.toString(16)).join(':') + '::/64';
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
