// Hark (hark.fyi): Webhook → iPhone-Benachrichtigung, optional mit Antwortfeld direkt in der Mitteilung.
// Die Webhook-URL enthält den einzigen Schlüssel (whk_…) und wird wie ein Passwort behandelt (nie an den Browser zurück).
const crypto = require('crypto');

const HARK_URL = /^https:\/\/hark\.fyi\/hooks\/whk_[A-Za-z0-9_-]{8,200}$/;
const PROJEKT = 'yRelay';

/** Nur echte Hark-Webhook-URLs (https://hark.fyi/hooks/whk_…), sonst null. */
function bereinigeHarkUrl(raw) {
  if (typeof raw !== 'string') return null;
  const v = raw.trim().replace(/\/+$/, '');
  return HARK_URL.test(v) ? v : null;
}

/** Geheimnis für Antwort-Callbacks einer Nachricht: abgeleitet, damit Hark nie den Reply-Token selbst sieht. */
function callbackToken(nachrichtId, replyToken) {
  const secret = process.env.JWT_SECRET || 'yrelay-geheimnis-bitte-aendern';
  return crypto.createHmac('sha256', secret).update(`hark:${nachrichtId}:${replyToken}`).digest('base64url');
}

function pruefeCallbackToken(nachrichtId, replyToken, kandidat) {
  if (typeof kandidat !== 'string' || !replyToken) return false;
  const a = Buffer.from(callbackToken(nachrichtId, replyToken));
  const b = Buffer.from(kandidat);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Baut den JSON-Body für Hark.
 * antwort: { callbackUrl, callbackToken, correlationId } → Antwortfeld (Text) in der Mitteilung
 */
function baueHarkBody({ titel, text, url, bild, antwort }) {
  const body = {
    title: String(titel || 'yRelay').slice(0, 80),
    body: String(text || ' ').slice(0, 8000),
    project: PROJEKT,
  };
  if (body.body.length > 500) body.summary = body.body.slice(0, 497) + '…';
  if (typeof url === 'string' && /^https:\/\//.test(url)) body.url = url.slice(0, 2048);
  if (typeof bild === 'string' && /^https:\/\//.test(bild)) body.imageUrl = bild.slice(0, 2048);
  if (antwort && /^https:\/\//.test(antwort.callbackUrl || '')) {
    body.response = {
      type: 'text',
      expiresInSeconds: 86400,
      correlationId: String(antwort.correlationId || '').slice(0, 200) || undefined,
      callback: { url: antwort.callbackUrl, token: antwort.callbackToken },
    };
  }
  return body;
}

function fehlertext(res, daten) {
  if (res.status === 404) return 'Hark kennt diese Webhook-URL nicht (gelöscht oder neu erzeugt?)';
  if (res.status === 429) return 'Hark: zu viele Anfragen, bitte in einer Minute erneut versuchen';
  const details = Array.isArray(daten.issues)
    ? daten.issues.map(i => (typeof i === 'string' ? i : [Array.isArray(i?.path) ? i.path.join('.') : i?.path, i?.message].filter(Boolean).join(': '))).filter(Boolean).join('; ')
    : '';
  return `Hark antwortete mit Status ${res.status}${daten.error ? `: ${daten.error}` : ''}${details ? ` (${details})` : ''}`;
}

async function posten(url, body, timeoutMs) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const daten = await res.json().catch(() => ({}));
  return { res, daten };
}

/**
 * Sendet an Hark. Wirft bei Fehlern (Aufrufer fängt). Lehnt Hark die Anfrage ab (400), wird sie einmal ohne
 * Extras (Bild, Antwortfeld, Zusammenfassung) wiederholt, damit die Nachricht trotzdem ankommt.
 */
async function sendeHark(rawUrl, inhalt, { timeoutMs = 8000 } = {}) {
  const url = bereinigeHarkUrl(rawUrl);
  if (!url) throw new Error('Ungültige Hark-Webhook-URL');
  const body = baueHarkBody(inhalt);
  let { res, daten } = await posten(url, body, timeoutMs);
  if (res.status === 400 && (body.imageUrl || body.response || body.summary)) {
    console.warn(`[yRelay] Hark lehnte die Nachricht ab (${fehlertext(res, daten)}), sende sie ohne Extras erneut`);
    const schlicht = { title: body.title, body: body.body, project: body.project, ...(body.url && { url: body.url }) };
    ({ res, daten } = await posten(url, schlicht, timeoutMs));
  }
  if (!res.ok || daten.ok === false) throw new Error(fehlertext(res, daten));
  if (daten.delivered === 0) throw new Error(daten.message || 'Hark hat die Nachricht angenommen, aber kein iPhone ist mit diesem Dienst gekoppelt');
  return daten;
}

module.exports = { bereinigeHarkUrl, baueHarkBody, sendeHark, callbackToken, pruefeCallbackToken };
