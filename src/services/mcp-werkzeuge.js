// Werkzeuge des yRelay-MCP-Servers. Jede Anfrage bekommt einen eigenen McpServer mit genau den
// Werkzeugen, die der angemeldete Nutzer und die bewilligten Rechte (Scopes) erlauben.
// Alle Daten werden strikt über die Nutzer-ID des Tokens gefiltert; Verwaltungsfunktionen gibt es hier nicht.
const crypto = require('crypto');
const { z } = require('zod');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { db, getSetting, getBesitzerName } = require('../db');
const { Begrenzer } = require('./rate-limit');
const agentenDaten = require('./agenten-daten');

const VERSION = '1.0.0';

const aufrufeProVerbindung = new Begrenzer({ max: 60, fensterMs: 60 * 1000 });
const sendenProNutzer = new Begrenzer({ max: 30, fensterMs: 60 * 60 * 1000 });
const notfallProNutzer = new Begrenzer({ max: 5, fensterMs: 60 * 60 * 1000 });

// Bestätigungscodes für Notfall-Meldungen: Schlüssel Verbindung, Wert { code, fingerabdruck, ablauf }
const NOTFALL_CODE_DAUER_MS = 5 * 60 * 1000;
const notfallCodes = new Map();

class WerkzeugFehler extends Error {}

// Lazy, damit beim Laden keine Routen-Module (und deren Router) unnötig initialisiert werden
const nachrichten = () => require('../routes/messages');
const schule = () => require('../routes/schuldashboard');
const spiele = () => require('../routes/games');

const fixTZ = d => (d ? String(d).replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(d) ? '' : 'Z') : null);
const kuerze = (text, max) => {
  const t = String(text ?? '');
  return t.length > max ? `${t.slice(0, max)} …` : t;
};

function leseJsonListe(wert) {
  if (!wert) return [];
  try {
    const p = JSON.parse(wert);
    return Array.isArray(p) ? p : [{ text: String(wert), time: null }];
  } catch {
    return [{ text: String(wert), time: null }];
  }
}

function ergebnis(daten) {
  return { content: [{ type: 'text', text: typeof daten === 'string' ? daten : JSON.stringify(daten, null, 2) }] };
}

function fehlerErgebnis(text) {
  return { isError: true, content: [{ type: 'text', text }] };
}

function pruefe(res) {
  if (!res.erfolg) throw new WerkzeugFehler(res.fehler || 'Aktion fehlgeschlagen.');
  return res;
}

function agentenFuer(user) {
  if (user.role === 'admin') {
    return db.prepare('SELECT id, name, beschreibung, ist_standard FROM poke_profiles ORDER BY ist_standard DESC, name ASC').all();
  }
  const eigene = db.prepare(`
    SELECT pp.id, pp.name, pp.beschreibung, pp.ist_standard FROM poke_profiles pp
    JOIN nutzer_poke_profile npp ON pp.id = npp.profil_id
    WHERE npp.nutzer_id = ? ORDER BY pp.ist_standard DESC, pp.name ASC
  `).all(user.id);
  if (eigene.length) return eigene;
  const standard = db.prepare('SELECT id, name, beschreibung, ist_standard FROM poke_profiles WHERE ist_standard = 1 LIMIT 1').get();
  return standard ? [standard] : [];
}

function offeneButtons(antworten) {
  const letzte = [...antworten].reverse().find(a => Array.isArray(a.buttons) && a.buttons.length);
  if (!letzte || letzte.buttons_disabled) return [];
  return letzte.buttons.map(b => ({ id: b.id, text: b.text }));
}

function nachrichtKurz(n) {
  const antworten = leseJsonListe(n.reply_content);
  const letzte = antworten[antworten.length - 1];
  return {
    id: n.id,
    typ: n.type === 'emergency' ? (n.priority || 'notfall') : n.type === 'school' ? 'schule' : 'normal',
    inhalt: kuerze(n.content, 300),
    status: n.status,
    statusLabel: n.status_label || null,
    gesendetAm: fixTZ(n.created_at),
    geplantFuer: fixTZ(n.send_at),
    agent: n.agent_name || 'KI-Agent',
    angepinnt: !!n.is_pinned,
    anzahlAntworten: antworten.length,
    letzteAntwort: letzte ? kuerze(letzte.text, 300) : null,
    wartetAufDeineAuswahl: offeneButtons(antworten).length > 0,
  };
}

function ladeEigeneNachricht(user, id) {
  const n = db.prepare(`
    SELECT m.*, pp.name AS agent_name FROM messages m
    LEFT JOIN poke_profiles pp ON pp.id = m.poke_profile_id
    WHERE m.id = ? AND m.user_id = ?
  `).get(id, user.id);
  if (!n) throw new WerkzeugFehler('Nachricht nicht gefunden.');
  return n;
}

function schulIntegration(user) {
  const profil = schule().holeSchulProfil({ user });
  if (!profil) return null;
  return db.prepare('SELECT * FROM schul_integrationen WHERE nutzer_id = ? AND profil_id = ?').get(user.id, profil.id) || null;
}

function wochentagHeute() {
  const name = new Intl.DateTimeFormat('en-US', { timeZone: getSetting('schul_zeitzone') || 'Europe/Berlin', weekday: 'short' }).format(new Date());
  return ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(name) + 1;
}

/**
 * Baut den MCP-Server für eine Anfrage.
 * ctx: { user (wie req.user), scopes: string[], grantId, clientName }
 */
function erstelleMcpServer(ctx) {
  const { user } = ctx;
  const besitzer = getBesitzerName();
  const darf = scope => ctx.scopes.includes(scope);
  const hatSchule = !schule().schulZugriffFehler(user);
  const audit = { quelle: 'mcp', app: ctx.clientName };

  const server = new McpServer(
    { name: 'yrelay', title: 'yRelay', version: VERSION },
    {
      instructions: `yRelay ist der direkte Draht zu ${besitzer}: Nachrichten gehen an ${besitzer}s KI-Agenten, Antworten kommen zurück. `
        + `Du handelst für ${user.display_name || user.username}. Nachrichten erst senden, wenn die Person das ausdrücklich möchte; `
        + 'Notfall-Meldungen nur nach ausdrücklicher Bestätigung der Person.',
    }
  );

  function werkzeug(name, { titel, beschreibung, scope = 'lesen', schema = {}, hinweise = {}, nurSchule = false, sendet = false }, handler) {
    if (!darf(scope)) return;
    if (nurSchule && !hatSchule) return;
    server.registerTool(name, {
      title: titel,
      description: beschreibung,
      inputSchema: schema,
      annotations: { title: titel, readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false, ...hinweise },
    }, async (args) => {
      if (!aufrufeProVerbindung.pruefeUndZaehle(`g${ctx.grantId}`)) return fehlerErgebnis('Zu viele Aufrufe. Bitte kurz warten.');
      if (sendet && !sendenProNutzer.pruefeUndZaehle(`u${user.id}`)) return fehlerErgebnis('Stundenlimit für Sende-Aktionen erreicht. Bitte später erneut versuchen.');
      if (nurSchule) {
        const problem = schule().schulZugriffFehler(user);
        if (problem) return fehlerErgebnis(problem.fehler);
      }
      try {
        return ergebnis(await handler(args || {}));
      } catch (err) {
        if (err instanceof WerkzeugFehler || err.status) return fehlerErgebnis(err.message);
        console.error(`[yRelay] MCP-Werkzeug ${name} fehlgeschlagen:`, err);
        return fehlerErgebnis('Interner Fehler bei der Ausführung.');
      }
    });
  }

  const nurLesen = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  const nurLesenExtern = { ...nurLesen, openWorldHint: true };

  // ─── Konto ────────────────────────────────────────────────────────────────

  werkzeug('konto_info', {
    titel: 'Konto und Möglichkeiten',
    beschreibung: `Zeigt, als wer du bei yRelay angemeldet bist, an wen Nachrichten gehen (${besitzer}), welche KI-Agenten du nutzen darfst und welche Rechte diese Verbindung hat.`,
    hinweise: nurLesen,
  }, () => ({
    angemeldetAls: { benutzername: user.username, anzeigename: user.display_name || null },
    empfaenger: besitzer,
    agenten: agentenFuer(user).map(a => ({ id: a.id, name: a.name, beschreibung: a.beschreibung || null, standard: !!a.ist_standard })),
    rechte: ctx.scopes,
    schulDashboard: hatSchule,
  }));

  // ─── Nachrichten lesen ────────────────────────────────────────────────────

  werkzeug('nachrichten_liste', {
    titel: 'Eigene Nachrichten',
    beschreibung: `Listet deine eigenen Nachrichten an ${besitzer}s KI-Agenten, neueste zuerst, mit Status und letzter Antwort. Andere Personen sind nie sichtbar.`,
    schema: {
      anzahl: z.number().int().min(1).max(50).optional().describe('Wie viele Nachrichten (Standard 20, höchstens 50).'),
      status: z.enum(['alle', 'offen', 'beantwortet', 'geplant']).optional().describe('offen = noch ohne Antwort, beantwortet = mit Antwort, geplant = noch nicht gesendet.'),
    },
    hinweise: nurLesen,
  }, ({ anzahl = 20, status = 'alle' }) => {
    const filter = {
      alle: '',
      offen: "AND m.reply_content IS NULL AND m.status NOT IN ('geplant', 'abgebrochen')",
      beantwortet: 'AND m.reply_content IS NOT NULL',
      geplant: "AND m.status = 'geplant'",
    }[status] || '';
    const zeilen = db.prepare(`
      SELECT m.*, pp.name AS agent_name FROM messages m
      LEFT JOIN poke_profiles pp ON pp.id = m.poke_profile_id
      WHERE m.user_id = ? ${filter}
      ORDER BY m.created_at DESC, m.id DESC LIMIT ?
    `).all(user.id, anzahl);
    return { nachrichten: zeilen.map(nachrichtKurz) };
  });

  werkzeug('nachricht_lesen', {
    titel: 'Nachricht mit Verlauf',
    beschreibung: 'Liest eine deiner Nachrichten vollständig mit allen Antworten des Agenten, deinen Rückantworten und offenen Rückfrage-Buttons.',
    schema: { id: z.number().int().positive().describe('ID der Nachricht (aus nachrichten_liste).') },
    hinweise: nurLesen,
  }, ({ id }) => {
    const n = ladeEigeneNachricht(user, id);
    const antworten = leseJsonListe(n.reply_content);
    const eigene = leseJsonListe(n.user_replies);
    const verlauf = [
      ...antworten.map(a => ({ von: n.agent_name || 'KI-Agent', text: a.text, zeit: a.time || null })),
      ...eigene.map(a => ({ von: 'du', text: a.text, zeit: a.time || null })),
    ].sort((a, b) => new Date(a.zeit || 0) - new Date(b.zeit || 0));
    return {
      ...nachrichtKurz(n),
      inhalt: n.content,
      fehler: n.error_message || null,
      statusNotiz: n.status_label_notiz || null,
      verlauf,
      offeneRueckfrage: offeneButtons(antworten),
    };
  });

  // ─── Nachrichten senden ───────────────────────────────────────────────────

  werkzeug('nachricht_senden', {
    titel: `Nachricht an ${besitzer} senden`,
    beschreibung: `Sendet sofort eine normale Nachricht in deinem Namen an ${besitzer}s KI-Agenten. Nicht rückgängig zu machen. Nur verwenden, wenn die Person ausdrücklich darum gebeten hat und der Text abgestimmt ist. Für Dringendes gibt es notfall_ausloesen.`,
    scope: 'senden',
    sendet: true,
    schema: {
      inhalt: z.string().min(1).max(5000).describe('Der Nachrichtentext (höchstens 5000 Zeichen).'),
      agent_id: z.number().int().positive().optional().describe('Optional: ID des Agenten aus konto_info. Ohne Angabe der Standard-Agent.'),
    },
    hinweise: { destructiveHint: true, openWorldHint: true },
  }, async ({ inhalt, agent_id }) => {
    const res = pruefe(await nachrichten().sendeNachrichtAnAgent(user, { inhalt, pokeProfilId: agent_id || null, audit }));
    return { gesendet: true, id: res.messageId, agent: res.agentName, hinweis: 'Die Antwort erscheint später; mit nachricht_lesen abrufen.' };
  });

  werkzeug('nachricht_antworten', {
    titel: 'Auf Antwort reagieren',
    beschreibung: `Schickt eine Rückantwort in deinem Namen zu einer deiner Nachrichten, auf die der Agent schon geantwortet hat. Der Agent bekommt den ganzen Verlauf. Nicht rückgängig zu machen.`,
    scope: 'senden',
    sendet: true,
    schema: {
      id: z.number().int().positive().describe('ID der Nachricht.'),
      inhalt: z.string().min(1).max(2000).describe('Deine Antwort (höchstens 2000 Zeichen).'),
    },
    hinweise: { destructiveHint: true, openWorldHint: true },
  }, async ({ id, inhalt }) => {
    const n = ladeEigeneNachricht(user, id);
    if (!n.reply_content) throw new WerkzeugFehler('Der Agent hat noch nicht geantwortet. Antworten geht erst danach.');
    await nachrichten().verarbeiteNutzerAntwort(n, user, inhalt, { quelle: 'mcp' });
    return { gesendet: true, id: n.id };
  });

  werkzeug('rueckfrage_beantworten', {
    titel: 'Rückfrage-Button wählen',
    beschreibung: 'Wählt bei einer Rückfrage des Agenten einen der angebotenen Buttons (wie ein Klick im Dashboard). Geht nur einmal pro Rückfrage. Button-IDs stehen in nachricht_lesen unter offeneRueckfrage.',
    scope: 'senden',
    sendet: true,
    schema: {
      id: z.number().int().positive().describe('ID der Nachricht.'),
      button_id: z.string().min(1).max(100).describe('ID des gewählten Buttons.'),
    },
    hinweise: { destructiveHint: true, openWorldHint: true },
  }, async ({ id, button_id }) => {
    const n = ladeEigeneNachricht(user, id);
    try {
      const button = await nachrichten().verarbeiteKlick(n, button_id, user);
      return { gewaehlt: button.text, id: n.id };
    } catch (err) {
      throw new WerkzeugFehler(err.message);
    }
  });

  werkzeug('nachricht_planen', {
    titel: 'Nachricht planen',
    beschreibung: `Plant eine normale Nachricht an ${besitzer}s KI-Agenten für einen Zeitpunkt in der Zukunft. Lässt sich bis dahin mit geplante_nachricht_abbrechen stoppen. Geplante Notfälle sind über diese Schnittstelle nicht möglich.`,
    scope: 'senden',
    sendet: true,
    schema: {
      inhalt: z.string().min(1).max(5000).describe('Der Nachrichtentext.'),
      senden_um: z.string().min(10).max(40).describe('Zeitpunkt als ISO 8601 mit Zeitzone, z. B. 2026-12-24T09:00:00+01:00.'),
      agent_id: z.number().int().positive().optional().describe('Optional: ID des Agenten aus konto_info.'),
    },
    hinweise: { destructiveHint: false, openWorldHint: false },
  }, ({ inhalt, senden_um, agent_id }) => {
    if (inhalt.length > 5000) throw new WerkzeugFehler('Die Nachricht darf maximal 5000 Zeichen lang sein.');
    const res = pruefe(nachrichten().planeNachricht(user, { inhalt, sendAt: senden_um, pokeProfilId: agent_id || null, audit }));
    return { geplant: true, id: res.id, sendetAm: res.sendetAm };
  });

  werkzeug('geplante_nachricht_abbrechen', {
    titel: 'Geplante Nachricht abbrechen',
    beschreibung: 'Bricht eine deiner geplanten, noch nicht gesendeten Nachrichten ab.',
    scope: 'senden',
    schema: { id: z.number().int().positive().describe('ID der geplanten Nachricht.') },
    hinweise: { destructiveHint: false, idempotentHint: true },
  }, ({ id }) => {
    pruefe(nachrichten().brecheGeplanteNachrichtAb(user, id, audit));
    return { abgebrochen: true, id };
  });

  // ─── Notfall (zweistufig) ─────────────────────────────────────────────────

  werkzeug('notfall_ausloesen', {
    titel: `Wichtig/Notfall an ${besitzer}`,
    beschreibung: `Löst eine Wichtig- oder Notfall-Meldung an ${besitzer}s KI-Agenten aus. Das kann laute Alarme und Anrufe auslösen. Zweistufig: Der erste Aufruf ohne bestaetigungscode sendet NICHTS und liefert eine Vorschau mit Code. `
      + 'Zeige der Person den Text und die Stufe und rufe erst nach ihrer ausdrücklichen Zustimmung erneut mit genau demselben Text, derselben Stufe und dem Code auf. Niemals selbstständig bestätigen.',
    scope: 'notfall',
    schema: {
      inhalt: z.string().min(1).max(2000).describe('Was ist passiert? (höchstens 2000 Zeichen)'),
      prioritaet: z.enum(['hoch', 'notfall']).describe('hoch = Wichtig, notfall = Notfall mit Alarm.'),
      bestaetigungscode: z.string().max(20).optional().describe('Nur im zweiten Schritt: der Code aus der Vorschau, nachdem die Person zugestimmt hat.'),
      agent_id: z.number().int().positive().optional().describe('Optional: ID des Agenten aus konto_info.'),
    },
    hinweise: { destructiveHint: true, openWorldHint: true },
  }, async ({ inhalt, prioritaet, bestaetigungscode, agent_id }) => {
    const schluessel = `g${ctx.grantId}`;
    const fingerabdruck = crypto.createHash('sha256').update(`${prioritaet}\n${(inhalt || '').trim()}\n${agent_id || ''}`).digest('hex');
    if (!bestaetigungscode) {
      const code = crypto.randomBytes(4).toString('hex').toUpperCase();
      notfallCodes.set(schluessel, { code, fingerabdruck, ablauf: Date.now() + NOTFALL_CODE_DAUER_MS });
      return {
        gesendet: false,
        schritt: 'bestaetigung_noetig',
        vorschau: { stufe: prioritaet === 'notfall' ? 'Notfall' : 'Wichtig', inhalt: inhalt.trim(), empfaenger: besitzer },
        bestaetigungscode: code,
        gueltigMinuten: NOTFALL_CODE_DAUER_MS / 60000,
        anweisung: 'Noch nichts gesendet. Frage die Person ausdrücklich, ob genau diese Meldung ausgelöst werden soll. Nur bei klarem Ja erneut mit demselben Text, derselben Stufe und diesem Code aufrufen.',
      };
    }
    const offen = notfallCodes.get(schluessel);
    if (!offen || offen.ablauf < Date.now()) {
      notfallCodes.delete(schluessel);
      throw new WerkzeugFehler('Kein gültiger Bestätigungscode (abgelaufen oder nie angefordert). Bitte zuerst ohne Code aufrufen.');
    }
    if (offen.code !== String(bestaetigungscode).trim().toUpperCase() || offen.fingerabdruck !== fingerabdruck) {
      throw new WerkzeugFehler('Bestätigungscode passt nicht zu diesem Text und dieser Stufe. Nichts gesendet.');
    }
    notfallCodes.delete(schluessel);
    if (!notfallProNutzer.pruefeUndZaehle(`u${user.id}`)) throw new WerkzeugFehler('Stundenlimit für Notfall-Meldungen über verbundene Apps erreicht. Bitte direkt im Dashboard senden.');
    const res = pruefe(await nachrichten().sendeNachrichtAnAgent(user, { inhalt, prioritaet, pokeProfilId: agent_id || null, audit }));
    return { gesendet: true, id: res.messageId, agent: res.agentName, stufe: prioritaet };
  });

  // ─── Wetter und Fahrplan ──────────────────────────────────────────────────

  werkzeug('wetter', {
    titel: 'Wetter',
    beschreibung: 'Aktuelles Wetter und 7-Tage-Vorhersage (Deutscher Wetterdienst) für einen Ort. Ohne Ort wird der im Schul-Dashboard hinterlegte Ort genutzt.',
    schema: { ort: z.string().min(2).max(100).optional().describe('Ortsname, z. B. "Münster".') },
    hinweise: nurLesenExtern,
  }, async ({ ort }) => {
    const nutzer = db.prepare('SELECT schul_wetter_ort FROM users WHERE id = ?').get(user.id);
    return agentenDaten.wetter(ort || nutzer?.schul_wetter_ort);
  });

  werkzeug('abfahrten', {
    titel: 'Abfahrten',
    beschreibung: 'Nächste Abfahrten mit Echtzeit (VRR/EFA, NRW). Ohne Angabe die im Schul-Dashboard hinterlegten Haltestellen. IDs liefert haltestellen_suchen.',
    schema: { haltestelle_id: z.string().regex(/^[\w:.-]{1,60}$/).optional().describe('EFA-Haltestellen-ID.') },
    hinweise: nurLesenExtern,
  }, async ({ haltestelle_id }) => {
    if (haltestelle_id) return { stationen: [await agentenDaten.abfahrten(haltestelle_id, haltestelle_id)] };
    const nutzer = db.prepare('SELECT schul_haltestellen, schul_haltestelle_id, schul_haltestelle_name FROM users WHERE id = ?').get(user.id);
    let liste = [];
    try { liste = JSON.parse(nutzer?.schul_haltestellen || '[]'); } catch {}
    if (!liste.length && nutzer?.schul_haltestelle_id) liste = [{ id: nutzer.schul_haltestelle_id, name: nutzer.schul_haltestelle_name }];
    if (!liste.length) throw new WerkzeugFehler('Keine Haltestelle angegeben oder hinterlegt. Mit haltestellen_suchen eine ID finden.');
    const stationen = [];
    for (const station of liste.slice(0, 3)) {
      try { stationen.push(await agentenDaten.abfahrten(station.id, station.name)); }
      catch (err) { stationen.push({ haltestelle: station.name, fehler: err.message }); }
    }
    return { stationen };
  });

  werkzeug('verbindung', {
    titel: 'Verbindung suchen',
    beschreibung: 'Fahrplanauskunft (VRR/EFA, NRW) von A nach B mit bis zu 5 Verbindungen, Umstiegen und ggf. Preis.',
    schema: {
      von: z.string().min(2).max(120).describe('Start: Haltestelle, Adresse oder EFA-ID.'),
      nach: z.string().min(2).max(120).describe('Ziel: Haltestelle, Adresse oder EFA-ID.'),
      datum: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Datum YYYY-MM-DD, Standard heute.'),
      zeit: z.string().regex(/^\d{1,2}:\d{2}$/).optional().describe('Abfahrt ab HH:MM, Standard jetzt.'),
    },
    hinweise: nurLesenExtern,
  }, ({ von, nach, datum, zeit }) => agentenDaten.verbindung({ von, nach, datum, zeit }));

  werkzeug('haltestellen_suchen', {
    titel: 'Haltestellen suchen',
    beschreibung: 'Sucht Haltestellen (VRR/EFA) nach Namen und liefert ihre IDs.',
    schema: { suche: z.string().min(2).max(100).describe('Suchbegriff, z. B. "Bielefeld Hbf".') },
    hinweise: nurLesenExtern,
  }, ({ suche }) => agentenDaten.haltestellen(suche));

  // ─── Schul-Dashboard ──────────────────────────────────────────────────────

  werkzeug('schul_dashboard', {
    titel: 'Schul-Dashboard',
    beschreibung: 'Liest dein Schul-Dashboard: Schulmodus, heutiger Stundenplan, Termine heute und diese Woche, offene Aufgaben, Klausuren, neueste Meldungen, ungelesene Pings und Chat.',
    nurSchule: true,
    hinweise: nurLesen,
  }, () => {
    const integration = schulIntegration(user);
    if (!integration) return { hinweis: 'Das Schul-Dashboard wurde noch nicht eingerichtet. Einmal im Browser öffnen.' };
    const id = integration.id;
    const heute = schule().heutigesDatum();
    const in7 = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const tag = wochentagHeute();
    return {
      datum: heute,
      modus: integration.modus,
      schulmodusAktiv: schule().istSchulmodusAktiv(integration),
      stundenplanHeute: db.prepare('SELECT fach, lehrer, raum, start, ende, notiz FROM schul_stundenplan WHERE integration_id = ? AND wochentag = ? ORDER BY start').all(id, tag),
      termineHeute: db.prepare('SELECT titel, start, ende, ganztaegig, notiz FROM schul_kalender_cache WHERE integration_id = ? AND substr(start, 1, 10) = ? ORDER BY start').all(id, heute),
      termineWoche: db.prepare('SELECT titel, start, ende, ganztaegig FROM schul_kalender_cache WHERE integration_id = ? AND substr(start, 1, 10) > ? AND substr(start, 1, 10) <= ? ORDER BY start LIMIT 20').all(id, heute, in7),
      offeneAufgaben: db.prepare('SELECT id, titel, faellig, notiz FROM schul_aufgaben_cache WHERE integration_id = ? AND erledigt = 0 ORDER BY faellig LIMIT 30').all(id),
      klausuren: db.prepare('SELECT titel, datum, notiz FROM schul_klausuren_cache WHERE integration_id = ? AND substr(datum, 1, 10) >= ? ORDER BY datum LIMIT 20').all(id, heute),
      meldungen: db.prepare('SELECT typ, inhalt, zeitpunkt FROM schul_feed WHERE integration_id = ? ORDER BY zeitpunkt DESC LIMIT 10').all(id).map(m => ({ ...m, inhalt: kuerze(m.inhalt, 1500) })),
      ungelesenePings: db.prepare('SELECT id, inhalt, zeitpunkt FROM schul_pings WHERE integration_id = ? AND gelesen = 0 ORDER BY zeitpunkt DESC LIMIT 20').all(id),
      chat: db.prepare('SELECT absender, inhalt, zeitpunkt FROM schul_chat WHERE integration_id = ? ORDER BY zeitpunkt DESC LIMIT 10').all(id).reverse(),
    };
  });

  werkzeug('schul_modus_setzen', {
    titel: 'Schulmodus setzen',
    beschreibung: 'Stellt den Schulmodus um: auto (nach Stundenplan), manual_on (an) oder manual_off (aus). Der Agent wird darüber informiert.',
    scope: 'senden',
    sendet: true,
    nurSchule: true,
    schema: { modus: z.enum(['auto', 'manual_on', 'manual_off']).describe('auto, manual_on oder manual_off.') },
    hinweise: { destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async ({ modus }) => {
    const res = pruefe(await schule().setzeSchulmodus(user, { modus, audit }));
    return { modus: res.modus, schulmodusAktiv: res.aktiv };
  });

  werkzeug('schul_chat_senden', {
    titel: 'Schul-Chat',
    beschreibung: 'Schreibt in deinem Namen in den Chat des Schul-Dashboards. Der Agent antwortet dort (mit schul_dashboard nachlesen). Nicht rückgängig zu machen.',
    scope: 'senden',
    sendet: true,
    nurSchule: true,
    schema: { nachricht: z.string().min(1).max(2000).describe('Die Chat-Nachricht.') },
    hinweise: { destructiveHint: true, openWorldHint: true },
  }, async ({ nachricht }) => {
    pruefe(await schule().sendeSchulChat(user, nachricht, audit));
    return { gesendet: true };
  });

  werkzeug('schul_aufgabe_abhaken', {
    titel: 'Aufgabe abhaken',
    beschreibung: 'Markiert eine Aufgabe im Schul-Dashboard als erledigt oder wieder offen. Der Agent wird informiert. IDs aus schul_dashboard.',
    scope: 'senden',
    sendet: true,
    nurSchule: true,
    schema: {
      aufgabe_id: z.number().int().positive().describe('ID der Aufgabe.'),
      erledigt: z.boolean().optional().describe('true = erledigt (Standard), false = wieder offen.'),
    },
    hinweise: { destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async ({ aufgabe_id, erledigt = true }) => {
    const res = pruefe(await schule().setzeAufgabeErledigt(user, aufgabe_id, erledigt));
    return { aufgabe: res.titel, erledigt };
  });

  // ─── Spiele ───────────────────────────────────────────────────────────────

  werkzeug('spiele_uebersicht', {
    titel: 'Spiele',
    beschreibung: 'Zeigt, welche Spiele gegen den Agenten freigegeben sind und welche deiner Partien gerade laufen (wer am Zug ist). Gespielt wird im yRelay-Dashboard.',
    hinweise: nurLesen,
  }, () => {
    const meta = spiele().SPIEL_META;
    const verfuegbar = db.prepare('SELECT game_type, is_enabled FROM game_configs').all()
      .filter(cfg => cfg.is_enabled && spiele().pruefeSpielZugriff({ user }, cfg.game_type).erlaubt)
      .map(cfg => ({ spiel: cfg.game_type, name: meta[cfg.game_type]?.name || cfg.game_type }));
    const laufend = db.prepare(`
      SELECT id, game_type, updated_at, json_extract(state, '$.amZug') AS am_zug
      FROM games WHERE user_id = ? AND status = 'active' ORDER BY updated_at DESC LIMIT 20
    `).all(user.id).map(s => ({
      id: s.id, spiel: meta[s.game_type]?.name || s.game_type, amZug: s.am_zug === 'nutzer' ? 'du' : s.am_zug === 'poke' ? 'Agent' : s.am_zug, aktualisiert: fixTZ(s.updated_at),
    }));
    return { verfuegbar, laufend };
  });

  return server;
}

module.exports = { erstelleMcpServer, _intern: { notfallCodes, aufrufeProVerbindung, sendenProNutzer, notfallProNutzer } };
