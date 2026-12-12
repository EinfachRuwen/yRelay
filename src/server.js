// yRelay - Haupt-Server
require('dotenv').config();

const express = require('express');
const cors = require('cors');
const path = require('path');
const { initAdminUser, initSettings, initPokeProfile } = require('./db');
const { starteReminderService } = require('./services/reminder');

const app = express();
const PORT = process.env.PORT || 3000;

// Client-IP hinter Reverse Proxy: Standard ist eine Automatik (siehe src/services/login-schutz.js),
// auch hinter Cloudflare Tunnel; TRUST_PROXY überschreibt sie optional (z. B. "1" oder "false").
const loginSchutz = require('./services/login-schutz');
const trustProxy = loginSchutz.expressTrustProxy();
if (trustProxy !== null) app.set('trust proxy', trustProxy);

// ─── Middleware ──────────────────────────────────────────────────────────────

app.use(cors());

// Keine Indexierung durch Suchmaschinen (gilt für alle Antworten inkl. API und Agenten-Seiten)
app.use((req, res, next) => {
  res.set('X-Robots-Tag', 'noindex, nofollow');
  next();
});

// Audio-Upload separat vor express.json() registrieren,
// damit der Binär-Body nicht von express.json() verworfen wird
const { requireAuth } = require('./middleware/auth');
const { getSetting } = require('./db');

app.post('/api/nachrichten/transkribieren', requireAuth, express.raw({ type: '*/*', limit: '100mb' }), async (req, res) => {
  if (!req.body || !Buffer.isBuffer(req.body) || req.body.length === 0) {
    return res.status(400).json({ fehler: 'Keine gültigen Audiodaten empfangen.' });
  }

  const apiKey = getSetting('deepgram_api_key');
  if (!apiKey) {
    return res.status(500).json({ fehler: 'Deepgram API-Key ist nicht konfiguriert.' });
  }

  try {
    const contentType = req.headers['content-type'] || 'audio/webm';
    const response = await fetch('https://api.deepgram.com/v1/listen?punctuate=true&smart_format=true&language=de&model=whisper', {
      method: 'POST',
      headers: {
        'Authorization': `Token ${apiKey}`,
        'Content-Type': contentType,
      },
      body: req.body
    });

    const result = await response.json();
    if (!response.ok) {
      throw new Error(result.err_msg || 'Deepgram API Fehler');
    }

    const transcript = result.results?.channels[0]?.alternatives[0]?.transcript || '';
    res.json({ transkript: transcript });
  } catch (error) {
    console.error('[Deepgram Error]', error);
    res.status(502).json({ fehler: 'Transkription fehlgeschlagen: ' + error.message });
  }
});

app.use(express.json({
  limit: '10mb',
  type: ['application/json', 'application/*+json', 'text/plain']
}));
app.use((err, req, res, next) => {
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    console.warn(`[yRelay] Ungültiges JSON empfangen (von ${loginSchutz.clientIp(req)})`);
    return res.status(400).json({ fehler: 'Ungültiges JSON-Format.' });
  }
  next(err);
});
app.use(express.urlencoded({ extended: true }));

// ─── MCP-Server mit OAuth 2.1 (verbundene Apps wie Claude, ChatGPT, Hark) ────
// Discovery unter /.well-known/…, Anmeldung unter /oauth/…, MCP unter /mcp (gleicher Port).
const oauthRouter = require('./routes/oauth');
app.use(oauthRouter);
app.use('/api/konto', oauthRouter.konto);
app.use('/mcp', cors({ exposedHeaders: ['WWW-Authenticate', 'Mcp-Session-Id', 'Mcp-Protocol-Version'] }), require('./routes/mcp'));

// Statische Dateien (Frontend)
// index: false, damit wir index.html unten manuell mit Cache-Buster ausliefern können
app.use(express.static(path.join(__dirname, '../public'), { index: false }));

// Front-End-Bibliotheken selbst ausliefern (statt CDN): Version über package.json festgelegt,
// Lizenzdateien werden mit ausgeliefert.
const vendorPaket = (paket) => path.dirname(require.resolve(`${paket}/package.json`));
app.use('/vendor/quill', express.static(path.join(vendorPaket('quill'), 'dist'), { index: false }));
app.get('/vendor/quill/LICENSE', (req, res) => res.type('text/plain').sendFile(path.join(vendorPaket('quill'), 'LICENSE')));
app.use('/vendor/canvas-confetti', express.static(path.join(vendorPaket('canvas-confetti'), 'dist'), { index: false }));
app.get('/vendor/canvas-confetti/LICENSE', (req, res) => res.type('text/plain').sendFile(path.join(vendorPaket('canvas-confetti'), 'LICENSE')));

// Unbekannte /.well-known-Pfade nicht mit der SPA beantworten (OAuth-Clients erwarten 404 statt HTML)
app.use('/.well-known', (req, res) => res.status(404).json({ fehler: 'Nicht gefunden.' }));

// ─── API-Routes ──────────────────────────────────────────────────────────────

app.use('/api/auth', require('./routes/auth'));
const rechtstexteRoutes = require('./routes/rechtstexte');
app.use('/api/admin/rechtstexte', rechtstexteRoutes.admin);
app.use('/api/rechtstexte', rechtstexteRoutes.oeffentlich);
app.use('/api/admin', require('./routes/admin'));
app.use('/api/nachrichten', require('./routes/messages'));
const webhooksRouter = require('./routes/webhooks');
app.use('/api/webhooks', webhooksRouter);
app.get('/agent/:id/:token', webhooksRouter.agentReplyPage);
app.get('/agent/game/:gameId/:token', webhooksRouter.agentGamePage);
app.get('/agent/school/:integrationId/:token', webhooksRouter.agentSchoolPage);
app.use('/api/poke-profile', require('./routes/poke-profiles'));
app.use('/api/games', require('./routes/games'));
const schulDashboardRouter = require('./routes/schuldashboard');
app.use('/api/schuldashboard', schulDashboardRouter);

// Öffentliche Konfiguration für das Frontend (auch vor dem Login, z. B. für die Anmeldeseite)
app.get('/api/konfiguration', (req, res) => {
  const { getBesitzerName } = require('./db');
  const { uebersicht } = require('./services/rechtstexte');
  res.json({ besitzerName: getBesitzerName(), rechtstexte: uebersicht() });
});

// Gesundheitscheck
app.get('/api/gesundheit', (req, res) => {
  res.json({
    status: 'ok',
    dienst: 'yRelay',
    version: '1.0.0',
    zeitstempel: new Date().toISOString(),
  });
});

// ─── SPA-Fallback & Cache-Busting ────────────────────────────────────────────
// Alle anderen Anfragen an index.html weiterleiten (für Client-seitiges Routing)
const START_TIME = Date.now();
const fs = require('fs');
let indexHtmlCache = null;

app.get('*', (req, res, next) => {
  // Für API-Routen Fehler werfen (404), statt HTML zu senden
  if (req.path.startsWith('/api/')) return next();

  if (!indexHtmlCache) {
    const indexPath = path.join(__dirname, '../public/index.html');
    try {
      let html = fs.readFileSync(indexPath, 'utf-8');
      // Cache-Buster an alle lokalen .js und .css Dateien anhängen
      html = html.replace(/src="([^"]+\.js)"/g, `src="$1?v=${START_TIME}"`);
      html = html.replace(/href="([^"]+\.css)"/g, `href="$1?v=${START_TIME}"`);
      indexHtmlCache = html;
    } catch (err) {
      console.error('[yRelay] Fehler beim Lesen von index.html', err);
      return res.status(500).send('Interner Serverfehler.');
    }
  }
  
  res.send(indexHtmlCache);
});

// ─── Fehlerbehandlung ─────────────────────────────────────────────────────────

app.use((err, req, res, _next) => {
  console.error('[yRelay] Serverfehler:', err);
  res.status(500).json({ fehler: 'Interner Serverfehler.' });
});

// ─── Start ───────────────────────────────────────────────────────────────────

// Datenbank initialisieren
console.log('[yRelay] Datenbank wird initialisiert...');
initSettings();
initAdminUser();
initPokeProfile();
console.log('[yRelay] Datenbank bereit.');

// Sicherheitswarnung wenn Standard-JWT-Secret verwendet wird
if (!process.env.JWT_SECRET || process.env.JWT_SECRET === 'yrelay-geheimnis-bitte-aendern') {
  console.warn('\n⚠️  [yRelay] SICHERHEITSWARNUNG: JWT_SECRET ist nicht gesetzt oder verwendet den Standard-Wert!');
  console.warn('⚠️  [yRelay] Bitte setze JWT_SECRET auf einen langen, zufälligen String in der docker-compose.yml!\n');
}

// Reminder-Service & Backup-Service starten
starteReminderService();
setInterval(() => {
  schulDashboardRouter.aktualisiereAutomatischeSchulmodi()
    .catch(err => console.error('[yRelay] Fehler beim automatischen Schulmodus:', err));
}, 60 * 1000);
schulDashboardRouter.aktualisiereAutomatischeSchulmodi()
  .catch(err => console.error('[yRelay] Fehler beim initialen automatischen Schulmodus:', err));

const { backupDatabase } = require('./services/backup');
const DAILY_MS = 24 * 60 * 60 * 1000;
setInterval(() => {
  backupDatabase('daily')
    .then(path => console.log(`[yRelay] Tägliches Backup erstellt: ${path}`))
    .catch(err => console.error(`[yRelay] Fehler beim täglichen Backup:`, err));
}, DAILY_MS);
// Direkt beim Start auch einmal ein Backup ziehen (falls Server oft neustartet)
backupDatabase('startup')
  .then(path => console.log(`[yRelay] Startup-Backup erstellt: ${path}`))
  .catch(err => console.error(`[yRelay] Fehler beim Startup-Backup:`, err));

const webhookUrl = require('./db').getSetting('poke_webhook_url');

// Server starten
app.listen(PORT, '0.0.0.0', () => {
  console.log(`[yRelay] Server läuft auf Port ${PORT}`);
  console.log(`[yRelay] Dashboard: http://localhost:${PORT}`);
  console.log('[yRelay] Schul-Dashboard Webhook ist konfiguriert.');
  const agentenVorhanden = require('./db').db.prepare('SELECT 1 FROM poke_profiles LIMIT 1').get();
  if (!webhookUrl && !agentenVorhanden) {
    console.log('[yRelay] ⚠️ WARNUNG: Weder ein KI-Agent noch ein Webhook ist konfiguriert!');
  }
});
