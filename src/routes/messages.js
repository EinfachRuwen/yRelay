// Nachrichten-Routes für yRelay
const express = require('express');
const { db, getSetting, logAudit } = require('../db');
const { requireAuth } = require('../middleware/auth');
const { sendeFreieNachricht, sendeNotfallbenachrichtigung } = require('../services/poke');

// Levenshtein-Distanz berechnen
function calculateLevenshteinDistance(a, b) {
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;

  const matrix = [];
  for (let i = 0; i <= b.length; i++) {
    matrix[i] = [i];
  }
  for (let j = 0; j <= a.length; j++) {
    matrix[0][j] = j;
  }
  for (let i = 1; i <= b.length; i++) {
    for (let j = 1; j <= a.length; j++) {
      if (b.charAt(i - 1) === a.charAt(j - 1)) {
        matrix[i][j] = matrix[i - 1][j - 1];
      } else {
        matrix[i][j] = Math.min(matrix[i - 1][j - 1] + 1, Math.min(matrix[i][j - 1] + 1, matrix[i - 1][j] + 1));
      }
    }
  }
  return matrix[b.length][a.length];
}

// Prüfen ob Text zu >= 50% ähnlich ist
function isMostlyOriginal(original, edited) {
  if (!original) return false;
  const distance = calculateLevenshteinDistance(original, edited);
  const maxLength = Math.max(original.length, edited.length);
  if (maxLength === 0) return false;
  
  const similarity = 1 - (distance / maxLength);
  return similarity >= 0.5;
}

const router = express.Router();

// Alle Routes erfordern Authentifizierung
router.use(requireAuth);

function ladeNutzerPokeProfil(nutzerId, profilId = null) {
  // Admins dürfen alle KI-Agenten nutzen
  const istAdmin = db.prepare('SELECT role FROM users WHERE id = ?').get(nutzerId)?.role === 'admin';
  if (istAdmin) {
    return (profilId && db.prepare('SELECT * FROM poke_profiles WHERE id = ?').get(profilId))
      || (!profilId && db.prepare('SELECT * FROM poke_profiles ORDER BY ist_standard DESC, id ASC LIMIT 1').get())
      || undefined;
  }
  if (profilId) {
    return db.prepare(`
      SELECT pp.*
      FROM poke_profiles pp
      JOIN nutzer_poke_profile npp ON pp.id = npp.profil_id
      WHERE pp.id = ? AND npp.nutzer_id = ?
    `).get(profilId, nutzerId);
  }

  return db.prepare(`
    SELECT pp.* FROM poke_profiles pp
    JOIN nutzer_poke_profile npp ON pp.id = npp.profil_id
    WHERE npp.nutzer_id = ? ORDER BY pp.ist_standard DESC LIMIT 1
  `).get(nutzerId) || db.prepare('SELECT * FROM poke_profiles WHERE ist_standard = 1 LIMIT 1').get();
}

const DIKTAT_HINWEIS = '\n\n[System-Hinweis: Diese Nachricht wurde per Spracheingabe diktiert und von einer KI transkribiert. Sie wurde zu mehr als 50% im Original belassen, weshalb sie Fehler enthalten kann. Bitte bei der Bearbeitung auf Kontext/Rechtschreibung achten.]';

/**
 * Legt eine Nachricht an und stellt sie dem KI-Agenten zu. Genutzt vom Dashboard und vom MCP-Server.
 * prioritaet: null = normale Nachricht, 'hoch' oder 'notfall' = Notfallbenachrichtigung.
 * Liefert { erfolg, status, fehler, messageId, agentName } (status = HTTP-Statuscode bei Fehler).
 */
async function sendeNachrichtAnAgent(user, { inhalt, originalTranskript = null, pokeProfilId = null, prioritaet = null, audit = {} }) {
  const istNotfall = prioritaet !== null && prioritaet !== undefined;
  if (!inhalt || typeof inhalt !== 'string' || !inhalt.trim()) {
    return { erfolg: false, status: 400, fehler: 'Die Nachricht darf nicht leer sein.' };
  }
  if (istNotfall && !['hoch', 'notfall'].includes(prioritaet)) {
    return { erfolg: false, status: 400, fehler: 'Priorität muss "hoch" oder "notfall" sein.' };
  }
  const maxLaenge = istNotfall ? 2000 : 5000;
  if (inhalt.length > maxLaenge) {
    return { erfolg: false, status: 400, fehler: `Die Nachricht darf maximal ${maxLaenge} Zeichen lang sein.` };
  }

  const pokeProfil = ladeNutzerPokeProfil(user.id, pokeProfilId || null);
  if (pokeProfilId && !pokeProfil) {
    return { erfolg: false, status: 403, fehler: 'Dieses Poke-Profil ist dir nicht zugewiesen.' };
  }

  // Token generieren und temporären Eintrag erstellen
  const replyToken = require('crypto').randomBytes(16).toString('hex');
  const insertErgebnis = istNotfall
    ? db.prepare(`
        INSERT INTO messages (user_id, type, priority, content, poke_payload, status, reply_token)
        VALUES (?, 'emergency', ?, ?, '', 'wird_gesendet', ?)
      `).run(user.id, prioritaet, inhalt.trim(), replyToken)
    : db.prepare(`
        INSERT INTO messages (user_id, type, content, poke_payload, status, reply_token)
        VALUES (?, 'free', ?, '', 'wird_gesendet', ?)
      `).run(user.id, inhalt.trim(), replyToken);

  const messageId = insertErgebnis.lastInsertRowid;
  if (istNotfall) logAudit(user.id, 'send_emergency', { message_id: messageId, priority: prioritaet, ...audit });
  else logAudit(user.id, 'send_message', { message_id: messageId, type: 'free', ...audit });

  let pokeInhalt = inhalt.trim();
  if (isMostlyOriginal(originalTranskript, pokeInhalt)) pokeInhalt += DIKTAT_HINWEIS;

  // poke_profile_id in Nachricht speichern
  if (pokeProfil) {
    db.prepare('UPDATE messages SET poke_profile_id = ? WHERE id = ?').run(pokeProfil.id, messageId);
  }

  const agentName = pokeProfil?.name || 'KI-Agent';
  const ergebnis = istNotfall
    ? await sendeNotfallbenachrichtigung(user, pokeInhalt, prioritaet, messageId, replyToken, pokeProfil)
    : await sendeFreieNachricht(user, pokeInhalt, messageId, replyToken, pokeProfil);

  // Status in Datenbank aktualisieren
  db.prepare(`
    UPDATE messages
    SET poke_payload = ?, status = ?, error_message = ?
    WHERE id = ?
  `).run(
    ergebnis.payload,
    ergebnis.erfolg ? 'gesendet' : 'fehlgeschlagen',
    ergebnis.fehler || null,
    messageId
  );

  if (!ergebnis.erfolg) {
    return {
      erfolg: false, status: 502, messageId, agentName,
      fehler: istNotfall
        ? `${agentName} konnte die Notfallbenachrichtigung nicht empfangen. Bitte versuche es später erneut oder kontaktiere den Administrator.`
        : `${agentName} konnte die Nachricht nicht empfangen. Bitte versuche es später erneut oder kontaktiere den Administrator.`,
    };
  }
  return { erfolg: true, messageId, agentName };
}

// POST /api/nachrichten/senden - Freie Nachricht an Poke senden
router.post('/senden', async (req, res) => {
  const { inhalt, originalTranskript } = req.body;
  const ergebnis = await sendeNachrichtAnAgent(req.user, { inhalt, originalTranskript, pokeProfilId: req.body.pokeProfilId || null });
  if (!ergebnis.erfolg) return res.status(ergebnis.status).json({ fehler: ergebnis.fehler });
  res.json({ nachricht: `Nachricht erfolgreich an ${ergebnis.agentName} gesendet.` });
});

// POST /api/nachrichten/notfall - Notfallbenachrichtigung senden
router.post('/notfall', async (req, res) => {
  const { inhalt, prioritaet, originalTranskript } = req.body;
  if (!['hoch', 'notfall'].includes(prioritaet)) {
    if (!inhalt || !inhalt.trim()) return res.status(400).json({ fehler: 'Die Nachricht darf nicht leer sein.' });
    return res.status(400).json({ fehler: 'Priorität muss "hoch" oder "notfall" sein.' });
  }
  const ergebnis = await sendeNachrichtAnAgent(req.user, { inhalt, originalTranskript, prioritaet, pokeProfilId: req.body.pokeProfilId || null });
  if (!ergebnis.erfolg) return res.status(ergebnis.status).json({ fehler: ergebnis.fehler });
  res.json({ nachricht: `Notfallbenachrichtigung erfolgreich an ${ergebnis.agentName} gesendet.` });
});

// GET /api/nachrichten/meine - Eigene gesendete Nachrichten
router.get('/meine', (req, res) => {
  const fixTZ = (d) => d ? d.replace(' ', 'T') + 'Z' : null;
  const nachrichten = db.prepare(`
        SELECT m.id, m.type, m.priority, m.content, m.status, m.error_message, m.reply_content,
          m.replied_at, m.user_replies, m.created_at, m.is_pinned, m.status_label, m.status_label_notiz, m.send_at,
          pp.name AS agent_name
        FROM messages m
        LEFT JOIN poke_profiles pp ON pp.id = m.poke_profile_id
        WHERE m.user_id = ?
        ORDER BY m.is_pinned DESC, m.created_at DESC
    LIMIT 100
  `).all(req.user.id);

  res.json(nachrichten.map(n => ({
    id: n.id,
    typ: n.type,
    prioritaet: n.priority,
    inhalt: n.content,
    status: n.status,
    fehler: n.error_message,
    antwortText: n.reply_content,
    antwortDatum: fixTZ(n.replied_at),
    nutzerAntworten: n.user_replies || null,
    gesendetAm: fixTZ(n.created_at),
    gepinnt: !!n.is_pinned,
    statusLabel: n.status_label || null,
    statusLabelNotiz: n.status_label_notiz || null,
    geplantesSenden: fixTZ(n.send_at),
    agentName: n.agent_name || 'KI-Agent',
  })));
});

/** Plant eine Nachricht. Liefert { erfolg, status, fehler, id, sendetAm }. */
function planeNachricht(user, { inhalt, sendAt, prioritaet = null, pokeProfilId = null, audit = {} }) {
  if (!inhalt || typeof inhalt !== 'string' || !inhalt.trim()) return { erfolg: false, status: 400, fehler: 'Die Nachricht darf nicht leer sein.' };
  if (!sendAt) return { erfolg: false, status: 400, fehler: 'Sendezeitpunkt (sendAt) ist erforderlich.' };

  const geplantProfil = ladeNutzerPokeProfil(user.id, pokeProfilId);
  if (pokeProfilId && !geplantProfil) {
    return { erfolg: false, status: 403, fehler: 'Dieses Poke-Profil ist dir nicht zugewiesen.' };
  }

  const sendeZeit = new Date(sendAt);
  if (isNaN(sendeZeit) || sendeZeit <= new Date()) {
    return { erfolg: false, status: 400, fehler: 'Sendezeitpunkt muss in der Zukunft liegen.' };
  }

  const replyToken = require('crypto').randomBytes(16).toString('hex');
  const typ = prioritaet && ['hoch', 'notfall'].includes(prioritaet) ? 'emergency' : 'free';
  const sendeZeitDb = sendeZeit.toISOString().replace('T', ' ').substring(0, 19);
  const dbPokeProfilId = geplantProfil?.id || null;

  const insertErgebnis = db.prepare(`
    INSERT INTO messages (user_id, type, priority, content, poke_payload, status, reply_token, send_at, poke_profile_id)
    VALUES (?, ?, ?, ?, '', 'geplant', ?, ?, ?)
  `).run(user.id, typ, prioritaet || null, inhalt.trim(), replyToken, sendeZeitDb, dbPokeProfilId);

  logAudit(user.id, 'schedule_message', { message_id: insertErgebnis.lastInsertRowid, send_at: sendeZeitDb, ...audit });
  return { erfolg: true, id: insertErgebnis.lastInsertRowid, sendetAm: sendeZeit.toISOString() };
}

/** Bricht eine eigene geplante Nachricht ab. Liefert { erfolg, status, fehler }. */
function brecheGeplanteNachrichtAb(user, id, audit = {}) {
  const nachricht = db.prepare(`SELECT id, status FROM messages WHERE id = ? AND user_id = ?`).get(id, user.id);
  if (!nachricht) return { erfolg: false, status: 404, fehler: 'Nachricht nicht gefunden.' };
  if (nachricht.status !== 'geplant') return { erfolg: false, status: 400, fehler: 'Nur geplante Nachrichten können abgebrochen werden.' };
  db.prepare('UPDATE messages SET status = ? WHERE id = ?').run('abgebrochen', nachricht.id);
  logAudit(user.id, 'cancel_message', { message_id: id, ...audit });
  return { erfolg: true };
}

// POST /api/nachrichten/planen - Geplante Nachricht erstellen
router.post('/planen', async (req, res) => {
  const { inhalt, sendAt, prioritaet, pokeProfilId } = req.body;
  const ergebnis = planeNachricht(req.user, { inhalt, sendAt, prioritaet, pokeProfilId });
  if (!ergebnis.erfolg) return res.status(ergebnis.status).json({ fehler: ergebnis.fehler });
  res.json({ nachricht: 'Nachricht geplant.', id: ergebnis.id, sendetAm: ergebnis.sendetAm });
});

// DELETE /api/nachrichten/:id/abbrechen - Geplante Nachricht abbrechen
router.delete('/:id/abbrechen', (req, res) => {
  const ergebnis = brecheGeplanteNachrichtAb(req.user, req.params.id);
  if (!ergebnis.erfolg) return res.status(ergebnis.status).json({ fehler: ergebnis.fehler });
  res.json({ nachricht: 'Geplante Nachricht wurde abgebrochen.' });
});

// POST /api/nachrichten/:id/pinnen - Nachricht pinnen/unpinnen
router.post('/:id/pinnen', (req, res) => {
  const nachricht = db.prepare('SELECT id, is_pinned FROM messages WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id);
  if (!nachricht) return res.status(404).json({ fehler: 'Nachricht nicht gefunden.' });
  const neuerWert = nachricht.is_pinned ? 0 : 1;
  db.prepare('UPDATE messages SET is_pinned = ? WHERE id = ?').run(neuerWert, req.params.id);
  res.json({ gepinnt: !!neuerWert });
});


// Hilfsfunktion zum Verarbeiten eines Button-Klicks
async function verarbeiteKlick(nachricht, btnId, user) {
  let pokeAntworten = [];
  try {
    const parsed = JSON.parse(nachricht.reply_content);
    pokeAntworten = Array.isArray(parsed) ? parsed : [{ text: nachricht.reply_content, time: null }];
  } catch {
    pokeAntworten = [{ text: nachricht.reply_content, time: null }];
  }

  // Den letzten Beitrag mit Buttons finden
  const letzteMitButtons = [...pokeAntworten].reverse().find(a => a.buttons && a.buttons.length > 0);
  if (!letzteMitButtons || letzteMitButtons.buttons_disabled) {
    throw new Error('Buttons sind nicht mehr gültig oder wurden bereits geklickt.');
  }

  const geklickterButton = letzteMitButtons.buttons.find(b => b.id === btnId);
  if (!geklickterButton) {
    throw new Error('Button nicht gefunden.');
  }

  // Buttons deaktivieren
  letzteMitButtons.buttons_disabled = true;
  db.prepare('UPDATE messages SET reply_content = ? WHERE id = ?').run(JSON.stringify(pokeAntworten), nachricht.id);

  // Klick als Nutzer-Antwort speichern
  let nutzerAntworten = [];
  try { if (nachricht.user_replies) nutzerAntworten = JSON.parse(nachricht.user_replies); } catch {}
  
  const text = `[System] Nutzer hat den Button "${geklickterButton.text}" geklickt.`;
  nutzerAntworten.push({ text, time: new Date().toISOString() });
  db.prepare('UPDATE messages SET user_replies = ? WHERE id = ?').run(JSON.stringify(nutzerAntworten), nachricht.id);
  
  logAudit(user.id, 'button_click', { message_id: nachricht.id, button_id: btnId });

  const agent = nachricht.poke_profile_id
    ? db.prepare('SELECT * FROM poke_profiles WHERE id = ?').get(nachricht.poke_profile_id)
    : null;
  const { sendeSystemHinweis } = require('../services/poke');
  const ergebnis = await sendeSystemHinweis(
    { username: user.username, email: user.email },
    `[yRelay System] Der Nutzer ${user.username} hat auf deine Rückfrage den Button "${geklickterButton.text}" geklickt. Bitte richte deine nächste Antwort direkt an ${user.username}.`,
    nachricht.id,
    nachricht.reply_token,
    agent
  );
  if (!ergebnis.erfolg) console.error('[yRelay] Fehler beim Senden des Button-Klicks an den Agenten:', ergebnis.fehler);

  return geklickterButton;
}

// GET /api/nachrichten/klick/:id/:token/:btnId - Klick via E-Mail (öffentlich, aber per Token geschützt)
router.get('/klick/:id/:token/:btnId', async (req, res) => {
  const { id, token, btnId } = req.params;
  const nachricht = db.prepare(`
    SELECT m.id, m.reply_token, m.content, m.reply_content, m.user_replies, m.poke_profile_id, u.username, u.email, u.id as user_id
    FROM messages m JOIN users u ON m.user_id = u.id 
    WHERE m.id = ? AND m.reply_token = ?
  `).get(id, token);

  const appUrl = require('../db').getSetting('app_url') || 'http://localhost:3000';

  if (!nachricht) {
    return res.redirect(`${appUrl}/#dashboard?fehler=ungueltig`);
  }

  try {
    await verarbeiteKlick(nachricht, btnId, { id: nachricht.user_id, username: nachricht.username, email: nachricht.email });
    res.redirect(`${appUrl}/#dashboard`);
  } catch (err) {
    res.redirect(`${appUrl}/#dashboard?fehler=button`);
  }
});

// POST /api/nachrichten/klick/:id - Klick via Dashboard
router.post('/klick/:id', async (req, res) => {
  const { btnId } = req.body;
  const nachricht = db.prepare(`
    SELECT m.id, m.reply_token, m.content, m.reply_content, m.user_replies, m.poke_profile_id, m.user_id
    FROM messages m WHERE m.id = ? AND m.user_id = ?
  `).get(req.params.id, req.user.id);

  if (!nachricht) return res.status(404).json({ fehler: 'Nachricht nicht gefunden.' });
  if (!btnId) return res.status(400).json({ fehler: 'Button-ID fehlt.' });

  try {
    const btn = await verarbeiteKlick(nachricht, btnId, req.user);
    res.json({ nachricht: `Button "${btn.text}" erfolgreich geklickt.` });
  } catch (err) {
    res.status(400).json({ fehler: err.message });
  }
});

/**
 * Speichert eine Antwort der Person auf die Agenten-Antwort und schickt den Verlauf an den Agenten.
 * Genutzt vom Dashboard und von Hark (Antwort direkt aus der iPhone-Mitteilung).
 * nachricht: { id, content, reply_content, user_replies, reply_token, poke_profile_id }; user: { id, username, email }
 * extra: zusätzliche Felder für den gespeicherten Eintrag (z. B. { quelle: 'hark', hark_event })
 */
async function verarbeiteNutzerAntwort(nachricht, user, inhalt, extra = {}) {
  // Bisherige Poke-Antworten lesen (rückwärtskompatibel)
  let pokeAntworten = [];
  try {
    const parsed = JSON.parse(nachricht.reply_content);
    pokeAntworten = Array.isArray(parsed) ? parsed : [{ text: nachricht.reply_content, time: null }];
  } catch {
    pokeAntworten = [{ text: nachricht.reply_content, time: null }];
  }

  // Bisherige Nutzer-Antworten lesen
  let nutzerAntworten = [];
  try {
    if (nachricht.user_replies) {
      nutzerAntworten = JSON.parse(nachricht.user_replies);
    }
  } catch {}

  // Neue Nutzer-Antwort anhängen
  const neueAntwort = { text: inhalt.trim(), time: new Date().toISOString(), ...extra };
  nutzerAntworten.push(neueAntwort);
  db.prepare('UPDATE messages SET user_replies = ? WHERE id = ?').run(JSON.stringify(nutzerAntworten), nachricht.id);

  // Vollständigen Verlauf an den Agenten senden
  const verlaufText = [
    `URSPRÜNGLICHE NACHRICHT:
${nachricht.content}`,
    ...pokeAntworten.map((a, i) => `AGENTEN-ANTWORT ${pokeAntworten.length > 1 ? (i + 1) + ' ' : ''}(${a.time ? new Date(a.time).toLocaleString('de-DE') : 'unbekannt'}):
${a.text}`),
    ...nutzerAntworten.slice(0, -1).map((a, i) => `ANTWORT VON ${user.username} (${a.time ? new Date(a.time).toLocaleString('de-DE') : 'unbekannt'}):
${a.text}`),
    `NEUE ANTWORT VON ${user.username}:
${inhalt.trim()}`,
  ].join('\n\n---\n\n');

  const agent = nachricht.poke_profile_id
    ? db.prepare('SELECT * FROM poke_profiles WHERE id = ?').get(nachricht.poke_profile_id)
    : null;
  const agentName = agent?.name || 'KI-Agent';
  const appUrl = require('../db').getSetting('app_url') || 'http://localhost:3000';
  const route = /poke/i.test(agentName) ? 'poke-reply' : 'agent-reply';
  const antwortLink = agent?.interface_mode === 'website'
    ? `${appUrl}/agent/${nachricht.id}/${nachricht.reply_token}`
    : `${appUrl}/api/webhooks/${route}/${nachricht.id}/${nachricht.reply_token}`;

  const letzteAgentenAntwort = pokeAntworten[pokeAntworten.length - 1]?.text || '';
  const foNachricht = `${user.username} hat auf deine Antwort geantwortet.

Ursprüngliche Nachricht:
${nachricht.content}

Deine letzte Antwort:
${letzteAgentenAntwort}

Neue Antwort von ${user.username}:
${inhalt.trim()}`;

  const agentNachricht = `[yRelay] ${user.username} hat auf deine Antwort geantwortet:

${verlaufText}

---
Du kannst weiterhin antworten (auch mehrfach). ${agent?.interface_mode === 'website' ? `Öffne ${antwortLink}` : `Sende POST-JSON {"message":"Deine Antwort"} an ${antwortLink}`}`;

  const { sendeSystemHinweis } = require('../services/poke');
  const zustellung = await sendeSystemHinweis(user, agent?.transport === 'fo_mcp' ? foNachricht : agentNachricht, nachricht.id, nachricht.reply_token, agent);
  if (!zustellung.erfolg) console.error('[yRelay] Fehler beim Senden der Nutzer-Antwort an den Agenten:', zustellung.fehler);

  return { erfolg: true };
}

// POST /api/nachrichten/:id/antworten - Nutzer antwortet auf Pokes Antwort
router.post('/:id/antworten', async (req, res) => {
  const { id } = req.params;
  const { inhalt } = req.body;

  if (!inhalt || !inhalt.trim()) {
    return res.status(400).json({ fehler: 'Die Antwort darf nicht leer sein.' });
  }
  if (inhalt.length > 2000) {
    return res.status(400).json({ fehler: 'Die Antwort darf maximal 2000 Zeichen lang sein.' });
  }

  const nachricht = db.prepare(`
    SELECT id, content, reply_content, user_replies, reply_token, poke_profile_id
    FROM messages
    WHERE id = ? AND user_id = ?
  `).get(id, req.user.id);

  if (!nachricht) {
    return res.status(404).json({ fehler: 'Nachricht nicht gefunden.' });
  }
  if (!nachricht.reply_content) {
    return res.status(400).json({ fehler: 'Poke hat noch nicht geantwortet. Du kannst erst antworten wenn Poke geantwortet hat.' });
  }

  const ergebnis = await verarbeiteNutzerAntwort(nachricht, req.user, inhalt);
  if (!ergebnis.erfolg) return res.status(500).json({ fehler: 'Antwort konnte nicht gespeichert werden.' });
  res.json({ nachricht: 'Antwort erfolgreich gesendet.' });
});

router.verarbeiteNutzerAntwort = verarbeiteNutzerAntwort;
router.verarbeiteKlick = verarbeiteKlick;
router.sendeNachrichtAnAgent = sendeNachrichtAnAgent;
router.ladeNutzerPokeProfil = ladeNutzerPokeProfil;
router.planeNachricht = planeNachricht;
router.brecheGeplanteNachrichtAb = brecheGeplanteNachrichtAb;
module.exports = router;
