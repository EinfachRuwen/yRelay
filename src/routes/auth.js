// Authentifizierungs-Routes für yRelay
const express = require('express');
const bcrypt = require('bcryptjs');
const { db, logAudit } = require('../db');
const { isValidNtfyTopic, NTFY_TOPIC_MAX_LENGTH } = require('../services/ntfy');
const { bereinigeHarkUrl, sendeHark } = require('../services/hark');
const { createToken } = require('../middleware/auth');
const { requireAuth } = require('../middleware/auth');
const loginSchutz = require('../services/login-schutz');

const router = express.Router();

// POST /api/auth/login - Anmeldung
router.post('/login', (req, res) => {
  const benutzername = typeof req.body?.benutzername === 'string' ? req.body.benutzername.trim().slice(0, 200) : '';
  const passwort = typeof req.body?.passwort === 'string' ? req.body.passwort : '';

  if (!benutzername || !passwort) {
    const warten = loginSchutz.loginWartezeit(req, null);
    if (warten) return loginSchutz.sendeSperre(res, warten);
    return res.status(400).json({ fehler: 'Benutzername und Passwort sind erforderlich.' });
  }

  // Suche nach Benutzername oder E-Mail
  const user = db.prepare(`
    SELECT * FROM users WHERE (username = ? OR email = ?) AND is_active = 1
  `).get(benutzername, benutzername);

  // Gemeinsame Sperre mit der Anmeldeseite für verbundene Apps (/oauth/authorize)
  const kontoSchluessel = loginSchutz.kontoSchluessel(benutzername, user);
  const warten = loginSchutz.loginWartezeit(req, kontoSchluessel);
  if (warten) return loginSchutz.sendeSperre(res, warten);

  // Gleiche Antwort und vergleichbare Laufzeit für unbekannte Konten und falsche Passwörter
  if (!loginSchutz.passwortPasst(user, passwort)) {
    const jetztGesperrt = loginSchutz.meldeLoginFehler(req, kontoSchluessel);
    logAudit(user?.id || null, 'login_fehlgeschlagen', {});
    if (jetztGesperrt) return loginSchutz.sendeSperre(res, jetztGesperrt);
    return res.status(401).json({ fehler: 'Ungültige Anmeldedaten.' });
  }
  loginSchutz.meldeLoginErfolg(kontoSchluessel);

  // Letzten Login aktualisieren
  db.prepare('UPDATE users SET last_login = CURRENT_TIMESTAMP WHERE id = ?').run(user.id);
  logAudit(user.id, 'login', { username: user.username, role: user.role });

  const token = createToken(user.id);
  res.json({
    token,
    nutzer: {
      id: user.id,
      benutzername: user.username,
      anzeigename: user.display_name,
      email: user.email,
      rolle: user.role,
      has_seen_onboarding: user.has_seen_onboarding === 1,
      has_schul_access: user.has_schul_access === 1,
      schul_poke_profile_id: user.schul_poke_profile_id,
    },
  });
});

// POST /api/auth/einladung-annehmen - Einladung annehmen und Passwort setzen
router.post('/einladung-annehmen', (req, res) => {
  const { token, passwort } = req.body;

  if (typeof token !== 'string' || typeof passwort !== 'string' || !token || !passwort) {
    return res.status(400).json({ fehler: 'Token und Passwort sind erforderlich.' });
  }

  if (passwort.length < 8) {
    return res.status(400).json({ fehler: 'Das Passwort muss mindestens 8 Zeichen lang sein.' });
  }

  const linkWarten = loginSchutz.linkWartezeit(req);
  if (linkWarten) return loginSchutz.sendeSperre(res, linkWarten, 'Zu viele ungültige Links.');

  const user = db.prepare(`
    SELECT * FROM users WHERE invite_token = ? AND is_active = 1
  `).get(token);

  if (!user) {
    loginSchutz.meldeLinkFehler(req);
    return res.status(400).json({ fehler: 'Ungültiger oder bereits verwendeter Einladungstoken.' });
  }

  // Ablaufdatum prüfen
  if (user.invite_expires_at && new Date(user.invite_expires_at) < new Date()) {
    return res.status(400).json({ fehler: 'Der Einladungslink ist abgelaufen. Bitte einen Administrator kontaktieren.' });
  }

  const passwortHash = bcrypt.hashSync(passwort, 12);
  db.prepare(`
    UPDATE users SET password_hash = ?, invite_token = NULL, invite_expires_at = NULL
    WHERE id = ?
  `).run(passwortHash, user.id);
  loginSchutz.meldeLoginErfolg(loginSchutz.kontoSchluessel(null, user));

  // Admin-Benachrichtigung: Alle Admins laden und informieren
  const { sendePushUndMail } = require('../services/notify');
  const admins = db.prepare(`SELECT id, username, email, ntfy_topic, email_notifications, pushover_user_key, hark_url FROM users WHERE role = 'admin' AND is_active = 1`).all();
  
  const inhalt = `Der Nutzer <strong>${user.username}</strong> (${user.email || 'keine E-Mail'}) hat soeben seine Einladung angenommen und das Konto aktiviert.`;
  
  logAudit(user.id, 'invite_accepted', { username: user.username });
  
  for (const admin of admins) {
    sendePushUndMail(admin, {
      betreff: 'Neuer Nutzer registriert 👤',
      inhalt: inhalt,
      icon: '👤',
      ntfyTags: ['bust_in_silhouette', 'tada']
    }).catch(err => console.error('[yRelay] Fehler bei Admin-Benachrichtigung:', err));
  }

  const authToken = createToken(user.id);
  res.json({
    nachricht: 'Konto erfolgreich aktiviert. Willkommen bei yRelay!',
    token: authToken,
    nutzer: {
      id: user.id,
      benutzername: user.username,
      email: user.email,
      rolle: user.role,
      has_seen_onboarding: user.has_seen_onboarding === 1,
    },
  });
});

// GET /api/auth/ich - Eigenes Profil abrufen
router.get('/ich', requireAuth, (req, res) => {
  res.json({
    id: req.user.id,
    benutzername: req.user.username,
    anzeigename: req.user.display_name,
    email: req.user.email,
    rolle: req.user.role,
    has_seen_onboarding: req.user.has_seen_onboarding === 1,
    ntfy_topic: req.user.ntfy_topic || null,
    email_notifications: req.user.email_notifications === 1,
    pushover_configured: !!req.user.pushover_user_key,
    hark_configured: !!req.user.hark_url,
    has_schul_access: req.user.has_schul_access === 1,
    schul_poke_profile_id: req.user.schul_poke_profile_id,
    schul_dashboard_global_enabled: require('../db').getSetting('schul_dashboard_enabled') === 'true'
  });
});

// POST /api/auth/hark-test - Testnachricht an die gespeicherte Hark-Webhook-URL (mit genauer Fehlermeldung)
const harkTests = new Map();
router.post('/hark-test', requireAuth, async (req, res) => {
  const url = db.prepare('SELECT hark_url FROM users WHERE id = ?').get(req.user.id)?.hark_url;
  if (!url) return res.status(400).json({ fehler: 'Erst Hark einschalten, die Webhook-URL eintragen und speichern.' });
  const jetzt = Date.now();
  const bisher = (harkTests.get(req.user.id) || []).filter(t => jetzt - t < 60 * 60 * 1000);
  if (bisher.length >= 10) return res.status(429).json({ fehler: 'Genug getestet – bitte später noch einmal.' });
  harkTests.set(req.user.id, [...bisher, jetzt]);
  const appUrl = (require('../db').getSetting('app_url') || '').replace(/\/+$/, '');
  const httpsApp = /^https:\/\//.test(appUrl);
  try {
    const daten = await sendeHark(url, {
      titel: 'yRelay: Test',
      text: 'Wenn du das siehst, kommen deine yRelay-Benachrichtigungen über Hark an.',
      url: httpsApp ? `${appUrl}/#dashboard` : undefined,
      bild: httpsApp ? `${appUrl}/img/logo.png` : undefined,
    });
    logAudit(req.user.id, 'hark_test', { ok: true });
    res.json({
      nachricht: `Testnachricht an Hark geschickt (an ${daten.delivered} iPhone${daten.delivered === 1 ? '' : 's'}).`,
      hinweis: httpsApp ? null : 'Die App-URL in den Admin-Einstellungen ist keine öffentliche https-Adresse: ohne sie gibt es kein Logo, keinen Link und kein Antwortfeld in Hark.',
    });
  } catch (err) {
    logAudit(req.user.id, 'hark_test', { ok: false });
    res.status(502).json({ fehler: err.message || 'Hark ist gerade nicht erreichbar.' });
  }
});

// PATCH /api/auth/onboarding - Onboarding abschließen
router.patch('/onboarding', requireAuth, (req, res) => {
  db.prepare('UPDATE users SET has_seen_onboarding = 1 WHERE id = ?').run(req.user.id);
  res.json({ nachricht: 'Onboarding abgeschlossen.' });
});

// PUT /api/auth/profil - Eigenes Profil aktualisieren
router.put('/profil', requireAuth, (req, res) => {
  const { anzeigename, ntfy_topic, email_notifications, pushover_enabled, pushover_user_key, hark_enabled, hark_url } = req.body;
  const ntfyVal = ntfy_topic && ntfy_topic.trim() !== '' ? ntfy_topic.trim() : null;

  if (ntfyVal && !isValidNtfyTopic(ntfyVal)) {
    return res.status(400).json({ fehler: `Das ntfy Topic darf nur Buchstaben, Zahlen, - und _ enthalten und maximal ${NTFY_TOPIC_MAX_LENGTH} Zeichen lang sein.` });
  }

  const emailNotif = email_notifications === false ? 0 : 1;
  const currentPushoverKey = db.prepare('SELECT pushover_user_key FROM users WHERE id = ?').get(req.user.id)?.pushover_user_key;
  const submittedPushoverKey = typeof pushover_user_key === 'string' ? pushover_user_key.trim() : '';
  if (pushover_enabled && !submittedPushoverKey && !currentPushoverKey) {
    return res.status(400).json({ fehler: 'Für Pushover muss ein User-Key eingetragen werden.' });
  }
  const pushoverKey = pushover_enabled
    ? (submittedPushoverKey || currentPushoverKey)
    : null;

  // Hark: Webhook-URL aus der Hark-App (https://hark.fyi/hooks/whk_…); leer lassen = gespeicherte behalten
  const currentHarkUrl = db.prepare('SELECT hark_url FROM users WHERE id = ?').get(req.user.id)?.hark_url;
  const submittedHarkUrl = typeof hark_url === 'string' ? hark_url.trim() : '';
  if (hark_enabled && submittedHarkUrl && !bereinigeHarkUrl(submittedHarkUrl)) {
    return res.status(400).json({ fehler: 'Die Hark-Webhook-URL sieht so aus: https://hark.fyi/hooks/whk_… (in der Hark-App beim Dienst kopieren).' });
  }
  if (hark_enabled && !submittedHarkUrl && !currentHarkUrl) {
    return res.status(400).json({ fehler: 'Für Hark muss eine Webhook-URL eingetragen werden.' });
  }
  const harkUrl = hark_enabled ? (bereinigeHarkUrl(submittedHarkUrl) || currentHarkUrl) : null;

  db.prepare('UPDATE users SET display_name = ?, ntfy_topic = ?, email_notifications = ?, pushover_user_key = ?, hark_url = ? WHERE id = ?')
    .run(anzeigename || null, ntfyVal, emailNotif, pushoverKey, harkUrl, req.user.id);
  
  logAudit(req.user.id, 'profile_updated', { anzeigename, ntfy_topic: ntfyVal, email_notifications: emailNotif, hark: !!harkUrl });
  
  res.json({ nachricht: 'Profil erfolgreich aktualisiert.' });
});

// POST /api/auth/passwort-aendern - Passwort ändern
router.post('/passwort-aendern', requireAuth, (req, res) => {
  const { altesPasswort, neuesPasswort } = req.body;

  if (!altesPasswort || !neuesPasswort) {
    return res.status(400).json({ fehler: 'Altes und neues Passwort sind erforderlich.' });
  }

  if (neuesPasswort.length < 8) {
    return res.status(400).json({ fehler: 'Das neue Passwort muss mindestens 8 Zeichen lang sein.' });
  }

  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  // Fehlversuche zählen auf dieselbe Kontosperre wie das Login (sonst ließe sich mit einem Token das Passwort erraten)
  const kontoSchluessel = loginSchutz.kontoSchluessel(null, user);
  const warten = loginSchutz.loginWartezeit(req, kontoSchluessel);
  if (warten) return loginSchutz.sendeSperre(res, warten);

  if (!loginSchutz.passwortPasst(user, altesPasswort)) {
    const jetztGesperrt = loginSchutz.meldeLoginFehler(req, kontoSchluessel);
    if (jetztGesperrt) return loginSchutz.sendeSperre(res, jetztGesperrt);
    // 400 statt 401: 401 meldet das Frontend sonst ab
    return res.status(400).json({ fehler: 'Das alte Passwort ist falsch.' });
  }
  loginSchutz.meldeLoginErfolg(kontoSchluessel);

  const neuerHash = bcrypt.hashSync(neuesPasswort, 12);
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(neuerHash, req.user.id);
  // Verbundene Apps (MCP/OAuth) müssen sich nach einer Passwortänderung neu anmelden
  require('../services/oauth').widerrufeAlleVerbindungen(req.user.id);

  logAudit(req.user.id, 'password_changed', {});

  res.json({ nachricht: 'Passwort erfolgreich geändert.' });
});

// POST /api/auth/passwort-vergessen - Reset-E-Mail anfordern
router.post('/passwort-vergessen', (req, res) => {
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().slice(0, 320) : '';
  const antwort = { nachricht: 'Falls diese E-Mail existiert, wurde ein Reset-Link gesendet.' };

  if (!email) {
    return res.status(400).json({ fehler: 'E-Mail ist erforderlich.' });
  }

  // Begrenzt pro IP und pro Adresse, unabhängig davon, ob es das Konto gibt (keine Enumeration, kein Mail-Bombing)
  const warten = loginSchutz.pruefeResetAnfrage(req, email);
  if (warten) return loginSchutz.sendeSperre(res, warten, 'Zu viele Anfragen.');

  const user = db.prepare('SELECT * FROM users WHERE email = ? AND is_active = 1').get(email);
  if (user) {
    const { v4: uuidv4 } = require('uuid');
    const resetToken = uuidv4();
    const ablaufDatum = new Date(Date.now() + 1 * 60 * 60 * 1000).toISOString(); // 1 Stunde

    db.prepare('UPDATE users SET reset_token = ?, reset_expires_at = ? WHERE id = ?').run(resetToken, ablaufDatum, user.id);

    // Versand nicht abwarten: gleiche Antwortzeit für bekannte und unbekannte Adressen
    const { sendePasswortResetMail } = require('../services/email');
    Promise.resolve()
      .then(() => sendePasswortResetMail(user.email, user.username, resetToken))
      .catch(err => console.error('[yRelay] Reset-Mail fehlgeschlagen:', err.message));
  }

  res.json(antwort);
});

// POST /api/auth/passwort-zuruecksetzen - Neues Passwort setzen
router.post('/passwort-zuruecksetzen', (req, res) => {
  const { token, passwort } = req.body;

  if (!token || !passwort) {
    return res.status(400).json({ fehler: 'Token und Passwort sind erforderlich.' });
  }

  if (passwort.length < 8) {
    return res.status(400).json({ fehler: 'Das Passwort muss mindestens 8 Zeichen lang sein.' });
  }

  if (typeof token !== 'string' || typeof passwort !== 'string') {
    return res.status(400).json({ fehler: 'Token und Passwort sind erforderlich.' });
  }

  const linkWarten = loginSchutz.linkWartezeit(req);
  if (linkWarten) return loginSchutz.sendeSperre(res, linkWarten, 'Zu viele ungültige Links.');

  const user = db.prepare('SELECT * FROM users WHERE reset_token = ?').get(token);
  if (!user) {
    loginSchutz.meldeLinkFehler(req);
    return res.status(400).json({ fehler: 'Dieser Link ist ungültig oder wurde bereits verwendet.' });
  }

  if (new Date() > new Date(user.reset_expires_at)) {
    return res.status(400).json({ fehler: 'Dieser Link ist abgelaufen. Bitte fordere einen neuen an.' });
  }

  const hash = bcrypt.hashSync(passwort, 12);
  db.prepare('UPDATE users SET password_hash = ?, reset_token = NULL, reset_expires_at = NULL WHERE id = ?').run(hash, user.id);
  require('../services/oauth').widerrufeAlleVerbindungen(user.id);
  loginSchutz.meldeLoginErfolg(loginSchutz.kontoSchluessel(null, user));

  logAudit(user.id, 'password_reset_completed', { email: user.email });

  res.json({ nachricht: 'Passwort erfolgreich zurückgesetzt. Du kannst dich jetzt einloggen.' });
});

module.exports = router;
