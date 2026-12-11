// Spielebereich - Backend Routes
'use strict';
const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const { requireAuth } = require('../middleware/auth');
const { db, getSetting, logAudit } = require('../db');
const { sendeAgentenAuftrag } = require('../services/poke');

// Spiellogik-Module
const Connect4 = require('../services/game-logic/connect4');
const TicTacToe = require('../services/game-logic/tictactoe');
const Battleship = require('../services/game-logic/battleship');
const Ludo = require('../services/game-logic/ludo');
const Wordgame = require('../services/game-logic/wordgame');
const Akinator = require('../services/game-logic/akinator');

const SPIEL_META = {
  connect4:   { name: '4 Gewinnt', icon: '🟡', beschreibung: 'Verbinde 4 Steine in einer Reihe!', maxZuege: 42 },
  tictactoe:  { name: 'Tic Tac Toe', icon: '❌', beschreibung: 'Drei in einer Reihe gewinnt!', maxZuege: 9 },
  battleship: { name: 'Schiffe versenken', icon: '⚓', beschreibung: 'Versenke Pokes Flotte!', maxZuege: 200 },
  ludo:       { name: 'Mensch ärgere dich nicht', icon: '🎲', beschreibung: 'Bring alle Figuren ins Ziel!', maxZuege: 500 },
  wordgame: {
    name: 'Wortspiel',
    beschreibung: 'Nennt abwechselnd ein Wort, das mit dem Endbuchstaben des vorherigen Wortes beginnt.',
    icon: '🔤'
  },
  akinator: {
    name: 'Wer bin ich?',
    beschreibung: 'Einer denkt sich ein Wort aus, der andere stellt bis zu 20 Ja/Nein-Fragen um es zu erraten.',
    icon: '🧞'
  }
};

router.use(requireAuth);

const LUDO_ANLEITUNG = 'Der Würfel wird beim Absenden automatisch geworfen. Sende { "zug": { "figur": 0-3 } } – ist die Figur nicht ziehbar, wird automatisch eine mögliche gewählt.';

let gameSseClients = [];

function notifyGameClients(userId, eventType, data = {}) {
  gameSseClients = gameSseClients.filter(c => {
    if (!userId || c.userId === userId) {
      try {
        c.res.write(`event: ${eventType}\ndata: ${JSON.stringify(data)}\n\n`);
        return true;
      } catch (e) {
        return false;
      }
    }
    return true;
  });
}

router.notifyGameClients = notifyGameClients;

// GET /api/games/sse - SSE Endpunkt für Spiele
router.get('/sse', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  res.write(`data: connected\n\n`);

  const client = { userId: req.user.id, res };
  gameSseClients.push(client);

  req.on('close', () => {
    gameSseClients = gameSseClients.filter(c => c.res !== res);
  });
});

// ─── Hilfsfunktionen ─────────────────────────────────────────────────────────

function pruefeSpielZugriff(req, gameType) {
  const cfg = db.prepare('SELECT * FROM game_configs WHERE game_type = ?').get(gameType);
  if (!cfg || !cfg.is_enabled) return { erlaubt: false, fehler: `Dieses Spiel ist derzeit nicht verfügbar.` };

  if (cfg.access_mode === 'all') return { erlaubt: true };

  if (cfg.access_mode === 'label') {
    const erlaubteLabels = JSON.parse(cfg.label_ids || '[]');
    const nutzerLabels = db.prepare(`
      SELECT label_id FROM nutzer_labels WHERE nutzer_id = ?
    `).all(req.user.id).map(r => r.label_id);
    const hat = nutzerLabels.some(l => erlaubteLabels.includes(l));
    if (!hat) return { erlaubt: false, fehler: 'Du hast keinen Zugriff auf dieses Spiel.' };
    return { erlaubt: true };
  }

  return { erlaubt: false, fehler: 'Dieses Spiel ist derzeit nicht verfügbar.' };
}

function holePokeProfil(req) {
  // Nutze schul-poke-profil wenn vorhanden, sonst Standard
  const nutzer = db.prepare('SELECT schul_poke_profile_id FROM users WHERE id = ?').get(req.user.id);
  if (nutzer?.schul_poke_profile_id) {
    return db.prepare('SELECT * FROM poke_profiles WHERE id = ?').get(nutzer.schul_poke_profile_id);
  }
  return db.prepare('SELECT * FROM poke_profiles WHERE ist_standard = 1 LIMIT 1').get();
}

function erstelleSpielstandFuerTyp(gameType) {
  switch (gameType) {
    case 'connect4':   return Connect4.erstelleSpielstand();
    case 'tictactoe':  return TicTacToe.erstelleSpielstand();
    case 'battleship': return Battleship.erstelleSpielstand();
    case 'ludo':       return Ludo.erstelleSpielstand();
    case 'wordgame':   return Wordgame.erstelleSpielstand();
    case 'akinator':   return Akinator.erstelleSpielstand();
    default: return null;
  }
}

async function sendePokeSpielnachricht(spiel, poke, nachrichtentext, buttons = []) {
  const appUrl = getSetting('app_url') || 'http://localhost:3000';
  const moveUrl = `${appUrl}/api/webhooks/game-move/${spiel.id}/${spiel.webhook_token}`;
  const browserUrl = `${appUrl}/agent/game/${spiel.id}/${spiel.webhook_token}`;
  const websiteMode = poke?.interface_mode === 'website';
  const nachricht = websiteMode
    ? `${nachrichtentext}\n\nINTERAKTION ÜBER DIE WEBSITE: Öffne ${browserUrl}. Dort findest du den aktuellen Spielstand und das passende Zugformular. Sende keine HTTP-Anfragen; gib den beschriebenen Zug in die Formularfelder ein und klicke auf „Spielzug senden“.`
    : `${nachrichtentext}\n\nSpielmodus: **${SPIEL_META[spiel.game_type]?.name}**\nDein Spielzug-URL: POST ${moveUrl}`;

  try {
    const result = await sendeAgentenAuftrag(
      { username: 'yRelay', email: null },
      nachricht,
      poke,
      buttons.length > 0 ? { buttons: buttons.slice(0, 8) } : {}
    );
    if (!result.erfolg) console.error('[Spielebereich] Agentenauftrag fehlgeschlagen:', result.fehler);
    return result;
  } catch (e) {
    console.error('[Spielebereich] Fehler beim Senden der Agentenspielnachricht:', e.message);
    return { erfolg: false, fehler: e.message };
  }
}

// Zustellung an den Agenten im Hintergrund: Manche Agenten (z. B. FO über MCP) antworten erst,
// wenn sie die ganze Aufgabe erledigt haben. Darauf darf der Spielzug des Nutzers nicht warten.
// Ein Fehlschlag wird im Spielstand vermerkt, damit die Spielseite ihn anzeigen kann.
function agentBenachrichtigen(spiel, poke, nachrichtentext) {
  sendePokeSpielnachricht(spiel, poke, nachrichtentext).then(result => {
    if (result?.erfolg) {
      db.prepare("UPDATE games SET state = json_remove(state, '$.agentFehler') WHERE id = ? AND json_extract(state, '$.agentFehler') IS NOT NULL").run(spiel.id);
    } else {
      const fehler = `Der Agent konnte nicht benachrichtigt werden. ${result?.fehler || ''}`.trim().substring(0, 300);
      db.prepare("UPDATE games SET state = json_set(state, '$.agentFehler', ?) WHERE id = ?").run(fehler, spiel.id);
    }
  }).catch(e => console.error('[Spielebereich] Hintergrundzustellung fehlgeschlagen:', e.message));
}

// ─── GET /api/games/verfuegbar - Alle verfügbaren Spiele (für Nutzer sichtbar) ─
router.get('/verfuegbar', (req, res) => {
  const configs = db.prepare('SELECT * FROM game_configs').all();
  const spiele = configs.map(cfg => {
    const zugriff = pruefeSpielZugriff(req, cfg.game_type);
    const meta = SPIEL_META[cfg.game_type] || {};
    return {
      gameType: cfg.game_type,
      ...meta,
      istVerfuegbar: cfg.is_enabled && zugriff.erlaubt,
      isEnabled: cfg.is_enabled === 1,
    };
  });
  res.json({ spiele });
});

// ─── GET /api/games/aktiv - Aktive Spiele des Nutzers ─────────────────────────
router.get('/aktiv', (req, res) => {
  const spiele = db.prepare(`
    SELECT id, game_type, status, created_at, updated_at,
           json_extract(state, '$.amZug') as am_zug,
           json_extract(state, '$.zugAnzahl') as zug_anzahl,
           json_extract(state, '$.gewinner') as gewinner
    FROM games WHERE user_id = ? AND status = 'active'
    ORDER BY updated_at DESC
  `).all(req.user.id);

  res.json({ spiele: spiele.map(s => ({ ...s, meta: SPIEL_META[s.game_type] })) });
});

// ─── GET /api/games/:id - Spielstand laden ────────────────────────────────────
router.get('/:id', (req, res) => {
  const spiel = db.prepare('SELECT * FROM games WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id);
  if (!spiel) return res.status(404).json({ fehler: 'Spiel nicht gefunden.' });

  let state;
  try { state = JSON.parse(spiel.state); } catch { state = {}; }

  // Bei Schiffe versenken: Poke-Feld ohne Schiffe liefern
  if (spiel.game_type === 'battleship' && state.pokeFeld) {
    state.pokeFeldOhneSchiffe = state.pokeFeld.map(reihe => reihe.map(z => z === 1 ? 0 : z));
  }
  delete state.pokeFeld;

  res.json({ spiel: { ...spiel, state, meta: SPIEL_META[spiel.game_type] } });
});

// ─── POST /api/games/starten - Neues Spiel starten ───────────────────────────
router.post('/starten', async (req, res) => {
  const { gameType, starter, bonusErlaubt } = req.body;
  if (!SPIEL_META[gameType]) return res.status(400).json({ fehler: 'Unbekannter Spieltyp.' });

  const zugriff = pruefeSpielZugriff(req, gameType);
  if (!zugriff.erlaubt) return res.status(403).json({ fehler: zugriff.fehler });

  // Nur ein aktives Spiel pro Typ erlaubt
  const bestehendes = db.prepare('SELECT id FROM games WHERE user_id = ? AND game_type = ? AND status = ?').get(req.user.id, gameType, 'active');
  if (bestehendes) return res.status(409).json({ fehler: 'Du hast bereits ein aktives Spiel dieses Typs. Beende es zuerst.', spielId: bestehendes.id });

  const initialState = erstelleSpielstandFuerTyp(gameType);
  if (!initialState) return res.status(500).json({ fehler: 'Spielstand konnte nicht erstellt werden.' });

  const chosenStarter = starter === 'poke' ? 'poke' : 'nutzer';
  initialState.startSpieler = chosenStarter;

  if (gameType === 'battleship') {
    initialState.amZug = 'nutzer';
  } else if (gameType === 'akinator') {
    const wortGeber = chosenStarter === 'nutzer' ? 'poke' : 'nutzer';
    initialState.wortGeber = wortGeber;
    initialState.rater = chosenStarter;
    initialState.bonusErlaubt = bonusErlaubt === true;
    
    if (wortGeber === 'poke') {
      initialState.phase = 'wort_auswahl';
      initialState.amZug = 'poke';
      initialState.wort = null;
    } else {
      initialState.phase = 'fragen';
      initialState.amZug = chosenStarter;
      initialState.wort = req.body.geheimesWort || 'Geheimnis';
    }
  } else {
    initialState.amZug = chosenStarter;
  }

  const token = crypto.randomBytes(20).toString('hex');
  const poke = holePokeProfil(req);

  const result = db.prepare(`
    INSERT INTO games (user_id, game_type, state, status, webhook_token, poke_profile_id)
    VALUES (?, ?, ?, 'active', ?, ?)
  `).run(req.user.id, gameType, JSON.stringify(initialState), token, poke?.id || null);

  const spiel = db.prepare('SELECT * FROM games WHERE id = ?').get(result.lastInsertRowid);
  logAudit(req.user.id, 'spiel_gestartet', { spielId: spiel.id, gameType });

  // Poke über neues Spiel informieren
  const meta = SPIEL_META[gameType];
  const appUrl = getSetting('app_url') || 'http://localhost:3000';
  const moveUrl = `${appUrl}/api/webhooks/game-move/${spiel.id}/${token}`;
  const websiteMode = poke?.interface_mode === 'website';
  
  let startText = initialState.amZug === 'nutzer' ? '**Nutzer fängt an.** Warte auf seinen Zug, dann bist du dran.' : '**DU fängst an!** Mache direkt deinen ersten Zug.';
  if (gameType === 'akinator' && initialState.phase === 'wort_auswahl') {
    startText = '**Du bist dran!** Denke dir ein kreatives Wort (Gegenstand, Tier, Person etc.) aus, das der Nutzer erraten muss. Sende deinen Zug mit `{ "aktion": "wort_festlegen", "wort": "DeinWort" }`.';
  } else if (gameType === 'battleship') {
    startText = '**WICHTIG (Schiffe setzen):** Bevor das Schießen beginnt, musst du deine Flotte auf einem 10x10 Raster (0-9) aufbauen. Am einfachsten: `{ "zug": { "setupWahl": "zufall" } }` stellt sie zufällig auf. Alternativ sendest du dein komplettes Setup als JSON-Array, z. B.:\n`{ "zug": { "setupWahl": [ { "name": "Schlachtschiff", "x": 0, "y": 0, "horizontal": true }, { "name": "Kreuzer", "x": 2, "y": 3, "horizontal": false }, ... ] } }`\nBenötigt werden: 1x Schlachtschiff (Länge 4), 2x Kreuzer (Länge 3), 3x Zerstörer (Länge 2), 4x U-Boot (Länge 1). Schiffe dürfen sich nicht berühren/überlappen und nicht über den Rand ragen!';
  }
  if (websiteMode && gameType === 'akinator' && initialState.phase === 'wort_auswahl') {
    startText = 'Lege dein geheimes Wort über das Wortfeld auf der Spielseite fest.';
  }
  const chatHinweis = websiteMode
    ? '\n\nDu kannst Spiel-Chat auf der Website im optionalen Chat-Feld mitschicken.'
    : '\n\nHinweis: Für Spiel-Chat füge deinem Webhook-Body ein `chat`-Feld hinzu (z.B. `{ "zug": {...}, "chat": "Dein Kommentar" }`).';
  const zugHinweis = websiteMode ? '' : `\n\nDein Spielzug-URL: POST ${moveUrl}\nBody-Format: { "zug": {...} }`;
  if (websiteMode && gameType === 'battleship') {
    startText = 'Stelle deine Flotte über das Formular auf der Spielseite auf (oder trage „zufall“ ein).';
  }
  const pokeNachricht = `🎮 ${req.user.benutzername} möchte **${meta.name}** spielen!\n\n${meta.beschreibung}\n\nDu spielst als ${gameType === 'battleship' ? 'Verteidiger' : gameType === 'ludo' ? 'Blau 🔵' : gameType === 'connect4' ? '🟡 Gelb' : gameType === 'tictactoe' ? '⭕ Kreis' : 'Mitspieler'}.\n\n${startText}${chatHinweis}${zugHinweis}`;

  agentBenachrichtigen(spiel, poke, pokeNachricht);

  res.json({ erfolg: true, spiel: { ...spiel, state: JSON.parse(spiel.state), meta } });
});

// ─── POST /api/games/:id/zug - Spielzug des Nutzers ─────────────────────────
router.post('/:id/zug', async (req, res) => {
  try {
    await spielzugVerarbeiten(req, res);
  } catch (e) {
    console.error('[Spielebereich] Fehler beim Spielzug:', e);
    if (!res.headersSent) res.status(500).json({ fehler: 'Interner Fehler beim Spielzug: ' + e.message });
  }
});

async function spielzugVerarbeiten(req, res) {
  const spiel = db.prepare('SELECT * FROM games WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id);
  if (!spiel) return res.status(404).json({ fehler: 'Spiel nicht gefunden.' });
  if (spiel.status !== 'active') return res.status(409).json({ fehler: 'Spiel ist bereits beendet.' });

  let state;
  try { state = JSON.parse(spiel.state); } catch { return res.status(500).json({ fehler: 'Spielstand korrupt.' }); }

  const { zug } = req.body;
  const poke = holePokeProfil(req);

  // 1. In-Game Chat Handling
  if (zug && zug.aktion === 'chat') {
    if (!zug.nachricht) return res.status(400).json({ fehler: 'Nachricht leer.' });
    state.chat = state.chat || [];
    state.chat.push({ absender: 'nutzer', text: zug.nachricht.substring(0, 500) });
    db.prepare('UPDATE games SET state = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(JSON.stringify(state), spiel.id);
    agentBenachrichtigen(spiel, poke, `💬 Spiel-Chat von ${req.user.benutzername}:\n"${zug.nachricht}"\n\nNutze das \`chat\`-Feld im Body bei deinem nächsten Spielzug, um zu antworten!`);
    return res.json({ erfolg: true, state, spielStatus: spiel.status });
  }

  if (state.amZug !== 'nutzer') return res.status(409).json({ fehler: 'Poke ist am Zug!' });

  let ergebnis;

  switch (spiel.game_type) {
    case 'connect4': {
      const spalte = parseInt(zug?.spalte);
      if (isNaN(spalte)) return res.status(400).json({ fehler: 'Zug erfordert: { spalte: 0-6 }' });
      ergebnis = Connect4.spielzugMachen(state, spalte, 'nutzer');
      break;
    }
    case 'tictactoe': {
      const feld = parseInt(zug?.feld);
      if (isNaN(feld)) return res.status(400).json({ fehler: 'Zug erfordert: { feld: 0-8 }' });
      ergebnis = TicTacToe.spielzugMachen(state, feld, 'nutzer');
      break;
    }
    case 'battleship': {
      if (state.phase === 'setup') {
        const nutzerFeld = zug?.feld;
        ergebnis = Battleship.setupAbschliessen(state, nutzerFeld);
      } else if (state.phase !== 'playing') {
        return res.status(409).json({ fehler: 'Der Agent stellt noch seine Flotte auf.' });
      } else {
        const r = parseInt(zug?.r), c = parseInt(zug?.c);
        if (isNaN(r) || isNaN(c)) return res.status(400).json({ fehler: 'Zug erfordert: { r: 0-9, c: 0-9 }' });
        ergebnis = Battleship.schiessen(state, r, c, 'nutzer');
      }
      break;
    }
    case 'ludo': {
      if (zug?.aktion === 'wuerfeln') {
        if (state.mussWuerfeln === false) return res.status(409).json({ fehler: 'Du hast schon gewürfelt – zieh eine Figur.' });
        const augenzahl = Ludo.wuerfeln();
        state.letzterWurf = augenzahl;
        state.mussWuerfeln = false;
        const verfuegbar = Ludo.verfuegbareFiguren(state, 'nutzer', augenzahl);
        state.verfuegbar = verfuegbar;
        if (verfuegbar.length === 0) {
          // Kein gültiger Zug möglich, Poke ist dran
          state.amZug = 'poke';
          state.mussWuerfeln = true;
          state.verfuegbar = [];
          state.zugAnzahl = (state.zugAnzahl || 0) + 1;
        }
        db.prepare('UPDATE games SET state = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(JSON.stringify(state), spiel.id);
        if (state.amZug === 'poke') {
          agentBenachrichtigen(spiel, poke, `🔄 Dein Zug! ${req.user.benutzername} hat eine ${augenzahl} gewürfelt und konnte nicht ziehen.\n${Ludo.brettAlsText(state)}\n\n${LUDO_ANLEITUNG}`);
        }
        return res.json({ erfolg: true, state, spielStatus: spiel.status, augenzahl, verfuegbar });
      }
      const figurIdx = parseInt(zug?.figur);
      const augenzahl = state.letzterWurf;
      if (isNaN(figurIdx) || !augenzahl) return res.status(400).json({ fehler: 'Zug erfordert: { aktion: "wuerfeln" } oder { figur: 0-3 } nach dem Würfeln.' });
      ergebnis = Ludo.spielzugMachen(state, figurIdx, augenzahl, 'nutzer');
      if (ergebnis.erfolg) ergebnis.state.verfuegbar = [];
      break;
    }
    case 'wordgame': {
      const wort = zug?.wort;
      if (zug?.aufgeben) ergebnis = Wordgame.aufgebenVerarbeiten(state, 'nutzer');
      else {
        if (!wort) return res.status(400).json({ fehler: 'Zug erfordert: { wort: "deinwort" }' });
        ergebnis = Wordgame.wortEingeben(state, wort, 'nutzer');
      }
      break;
    }
    case 'akinator': {
      ergebnis = Akinator.spielzugMachen(state, zug, 'nutzer');
      break;
    }
    default:
      return res.status(400).json({ fehler: 'Unbekannter Spieltyp.' });
  }

  if (!ergebnis.erfolg) return res.status(400).json({ fehler: ergebnis.fehler });

  const neuerState = ergebnis.state;
  const spielEnde = neuerState.gewinner !== null;
  const neuerStatus = spielEnde ? 'finished' : 'active';

  db.prepare('UPDATE games SET state = ?, status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
    .run(JSON.stringify(neuerState), neuerStatus, spiel.id);

  logAudit(req.user.id, 'spielzug', { spielId: spiel.id, gameType: spiel.game_type, spieler: 'nutzer' });

  // Benachrichtige Poke je nach Spiel
  if (!spielEnde && neuerState.amZug === 'poke') {
    let nachricht = `🔄 Dein Zug!`;
    if (spiel.game_type === 'connect4') {
      nachricht += `\nDu bist 🟡. Brett:\n${Connect4.brettAlsAscii(neuerState.brett)}\nSende { "zug": { "spalte": 0-6 } } (Spalte 1 = 0).`;
    } else if (spiel.game_type === 'tictactoe') {
      const btns = TicTacToe.pokeZugButtons(neuerState.brett);
      nachricht += `\nDu bist ⭕. Brett (Felder 1-9 = feld 0-8):\n${TicTacToe.brettAlsAscii(neuerState.brett)}\nFreie Felder: ${btns.map(b => b.id.replace('feld_', '')).join(', ')}\nSende { "zug": { "feld": 0-8 } }`;
    } else if (spiel.game_type === 'battleship') {
      if (neuerState.phase === 'setup_poke') {
        nachricht = `🛳️ ${req.user.benutzername} hat die Flotte aufgestellt. Jetzt du! Sende { "zug": { "setupWahl": "zufall" } } für eine zufällige Aufstellung oder ein Array wie [{ "name": "Schlachtschiff", "x": 0, "y": 0, "horizontal": true }, ...] (1 Schlachtschiff/4, 2 Kreuzer/3, 3 Zerstörer/2, 4 U-Boote/1; x, y = 0-9).`;
      } else {
        nachricht += `\nDein Ziel: Schieße auf das Feld des Nutzers.\n${Battleship.feldAlsAsciiNutzer(neuerState.nutzerFeld)}\nSende { "zug": { "r": reihe, "c": spalte } }`;
      }
    } else if (spiel.game_type === 'ludo') {
      nachricht += `\n${Ludo.brettAlsText(neuerState)}\n\n${LUDO_ANLEITUNG}`;
    } else if (spiel.game_type === 'wordgame') {
      nachricht = Wordgame.pokeNachrichtErstellen(neuerState, poke?.interface_mode === 'website');
    } else if (spiel.game_type === 'akinator') {
      nachricht = Akinator.pokeNachrichtErstellen(neuerState, poke?.interface_mode === 'website');
    }
    agentBenachrichtigen(spiel, poke, nachricht);
  } else if (spielEnde) {
    // Spielende melden
    const gewInhalt = neuerState.gewinner === 'nutzer' ? `${req.user.benutzername} hat gewonnen! 🏆` : neuerState.gewinner === 'poke' ? 'Du hast gewonnen! 🏆' : 'Unentschieden! 🤝';
    agentBenachrichtigen(spiel, poke, `🎮 Spiel beendet! ${gewInhalt}`);
  }

  const responseState = JSON.parse(JSON.stringify(neuerState));
  // Bei Schiffe versenken: Poke-Feld ohne Schiffe liefern (verhindert Cheat/Aufdecken)
  if (spiel.game_type === 'battleship' && responseState.pokeFeld) {
    responseState.pokeFeldOhneSchiffe = responseState.pokeFeld.map(reihe => reihe.map(z => z === 1 ? 0 : z));
    delete responseState.pokeFeld;
  }

  res.json({ erfolg: true, state: responseState, spielStatus: neuerStatus });
}

// ─── POST /api/games/:id/erinnern - Poke erinnern ──────────────────────────────
router.post('/:id/erinnern', async (req, res) => {
  const spiel = db.prepare('SELECT * FROM games WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id);
  if (!spiel) return res.status(404).json({ fehler: 'Spiel nicht gefunden.' });
  if (spiel.status !== 'active') return res.status(409).json({ fehler: 'Spiel ist bereits beendet.' });

  let state;
  try { state = JSON.parse(spiel.state); } catch { return res.status(500).json({ fehler: 'Spielstand korrupt.' }); }

  if (state.amZug !== 'poke') return res.status(409).json({ fehler: 'Poke ist nicht am Zug!' });

  const poke = holePokeProfil(req);
  agentBenachrichtigen(spiel, poke, `🔔 ${req.user.benutzername} wartet auf deinen Zug! Bitte mach deinen nächsten Spielzug.`);

  res.json({ erfolg: true });
});

// ─── DELETE /api/games/:id - Spiel aufgeben ───────────────────────────────────
router.delete('/:id', (req, res) => {
  const spiel = db.prepare('SELECT * FROM games WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id);
  if (!spiel) return res.status(404).json({ fehler: 'Spiel nicht gefunden.' });

  db.prepare("UPDATE games SET status = 'abandoned', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(spiel.id);
  logAudit(req.user.id, 'spiel_aufgegeben', { spielId: spiel.id, gameType: spiel.game_type });
  res.json({ erfolg: true });
});

// ─── GET /api/games/admin/configs - Admin: Alle Spielkonfigurationen ─────────
router.get('/admin/configs', (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ fehler: 'Nur für Admins.' });
  const configs = db.prepare('SELECT * FROM game_configs').all().map(c => ({
    ...c,
    label_ids: JSON.parse(c.label_ids || '[]'),
    meta: SPIEL_META[c.game_type]
  }));
  const labels = db.prepare('SELECT * FROM labels ORDER BY name').all();
  res.json({ configs, labels });
});

// ─── POST /api/games/admin/config - Admin: Spielkonfiguration aktualisieren ──
router.post('/admin/config', (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ fehler: 'Nur für Admins.' });

  const { gameType, isEnabled, accessMode, labelIds } = req.body;
  if (!SPIEL_META[gameType]) return res.status(400).json({ fehler: 'Unbekannter Spieltyp.' });
  if (!['none', 'all', 'label'].includes(accessMode)) return res.status(400).json({ fehler: 'Ungültiger access_mode.' });

  db.prepare(`
    UPDATE game_configs
    SET is_enabled = ?, access_mode = ?, label_ids = ?, updated_at = CURRENT_TIMESTAMP
    WHERE game_type = ?
  `).run(isEnabled ? 1 : 0, accessMode, JSON.stringify(labelIds || []), gameType);

  logAudit(req.user.id, 'spiel_config_geaendert', { gameType, isEnabled, accessMode, labelIds });
  res.json({ erfolg: true });
});

router.pruefeSpielZugriff = pruefeSpielZugriff;
router.SPIEL_META = SPIEL_META;
module.exports = router;
