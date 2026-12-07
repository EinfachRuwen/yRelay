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

/** Sendet an Hark. Wirft bei Fehlern (Aufrufer fängt). */
async function sendeHark(rawUrl, inhalt, { timeoutMs = 8000 } = {}) {
  const url = bereinigeHarkUrl(rawUrl);
  if (!url) throw new Error('Ungültige Hark-Webhook-URL');
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(baueHarkBody(inhalt)),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const daten = await res.json().catch(() => ({}));
  if (res.status === 404) throw new Error('Hark kennt diese Webhook-URL nicht (gelöscht oder neu erzeugt?)');
  if (!res.ok || daten.ok === false) throw new Error(daten.error || `Hark antwortete mit Status ${res.status}`);
  if (daten.delivered === 0) throw new Error(daten.message || 'Kein iPhone mit Hark gekoppelt');
  return daten;
}

module.exports = { bereinigeHarkUrl, baueHarkBody, sendeHark, callbackToken, pruefeCallbackToken };
