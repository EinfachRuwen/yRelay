# yRelay

<div align="center">

![yRelay](https://img.shields.io/badge/yRelay-Messaging%20Portal-0e518d?style=for-the-badge)

**Sicheres Messaging-Portal für KI-Agenten**

[![Docker](https://img.shields.io/badge/Docker-GHCR-2496ED?style=flat-square&logo=docker)](https://ghcr.io/einfachruwen/yrelay)
[![GitHub Actions](https://img.shields.io/github/actions/workflow/status/EinfachRuwen/yRelay/docker-publish.yml?style=flat-square&label=CI%2FCD)](https://github.com/EinfachRuwen/yRelay/actions)
[![License](https://img.shields.io/badge/Lizenz-MIT-green?style=flat-square)](LICENSE)

</div>

---

## Was ist yRelay?

**yRelay** ist ein selbst gehostetes Web-Portal, über das eingeladene Nutzer Nachrichten an einen oder mehrere KI-Agenten senden können. Poke wird weiterhin unterstützt; weitere Agenten lassen sich im Admin-Panel konfigurieren.

### Features

- 🔐 **Login-System** - JWT-basierte Authentifizierung
- 👥 **Nutzer-Verwaltung** - Admin kann Nutzer erstellen oder per E-Mail einladen
- 💬 **Freie Nachrichten** - Beliebige Textnachrichten an zugewiesene KI-Agenten senden
- 🤖 **Agentenprofile** - Zustellung per Webhook oder SMTP-E-Mail, Antworten per API oder geschützter Webseite
- 🔔 **Benachrichtigungskanäle** - Nutzer kombinieren E-Mail, ntfy, Pushover und Hark (iPhone) individuell; über Hark lassen sich Agenten-Antworten direkt aus der Mitteilung beantworten
- 🚨 **Notfallbenachrichtigung** - Vorgefertigte Vorlage mit Prioritätsauswahl (Hohe Priorität / Notfall)
- 📋 **Nachrichten-Übersicht** - Admin sieht alle gesendeten Nachrichten
- ⚙️ **Einstellungen** - Webhook, SMTP und Pushover im Admin-Panel konfigurierbar
- 🐳 **Docker-ready** - Fertig für Cosmos Cloud und andere Docker-Hosts

---

## Schnellstart mit Docker Compose

### 1. Docker Compose herunterladen

```bash
curl -O https://raw.githubusercontent.com/EinfachRuwen/yRelay/main/docker-compose.yml
```

### 2. Konfiguration anpassen

Öffne `docker-compose.yml` und passe die Umgebungsvariablen an:

```yaml
environment:
  JWT_SECRET: "langer-zufaelliger-string"      # Unbedingt ändern!
  ADMIN_USERNAME: "admin"
  ADMIN_EMAIL: "admin@example.com"
  ADMIN_PASSWORD: "sicheres-passwort"
  POKE_WEBHOOK_URL: "https://poke.com/api/v1/inbound/api-message"
  POKE_API_KEY: "dein-poke-v2-api-key"
  PUSHOVER_APP_TOKEN: "dein-pushover-application-token" # Optional; alternativ im Admin-Panel eintragen
  APP_URL: "https://yrelay.deinedomain.de"
  OWNER_NAME: "Alex"                                    # Wer die Nachrichten bekommt
```

### 3. Starten

```bash
docker compose up -d
```

Der Admin-Nutzer wird beim ersten Start automatisch erstellt.

---

## Für Cosmos Cloud

yRelay ist speziell für Cosmos Cloud optimiert - kein Port-Expose notwendig. Lade einfach die `docker-compose.yml` in das Cosmos-Dashboard und starte den Container.

Cosmos Cloud routet den Traffic automatisch über sein internes Proxy-System.

Für die Sperren gegen Fehlversuche und die Limits der App-Anmeldung ermittelt yRelay die echte Client-IP ohne weitere Einstellung: Kommt eine Anfrage aus einem privaten Netz (Cosmos, Docker, Traefik, cloudflared), liest yRelay `X-Forwarded-For` von rechts, überspringt private Proxy-Hops und nimmt die erste öffentliche Adresse. Einträge links davon hat der Client selbst mitgeschickt und zählen nicht. Von öffentlichen Adressen werden alle Header ignoriert. Wer den Container ohne Proxy direkt per Port-Freigabe erreichbar macht, setzt `TRUST_PROXY=false`.

**Cloudflare Tunnel (cloudflared) vor Cosmos:** funktioniert ohne Einstellung. Die Kette Client, Cloudflare, cloudflared (privates Netz), Cosmos-Proxy, App wird erkannt: yRelay nutzt `CF-Connecting-IP`, wenn der Wert eine gültige öffentliche IP ist und zur `X-Forwarded-For`-Kette passt. Widerspricht er der Kette (z. B. eine Anfrage direkt an Cosmos vorbei an Cloudflare mit gefälschtem Header), gilt die Kette. So zählt nicht jeder Nutzer als die Adresse von cloudflared, und ein Angreifer sperrt mit Fehlversuchen nicht alle anderen aus. Läuft Cloudflare ohne Tunnel als normaler Proxy direkt vor einer öffentlich erreichbaren App, sieht yRelay Cloudflare-Adressen als Gegenstelle; dann `TRUST_PROXY` passend setzen (z. B. die Cloudflare-IP-Bereiche als Liste).

---

## Konfigurationsreferenz

| Variable | Beschreibung | Standard |
|---|---|---|
| `JWT_SECRET` | Geheimer Schlüssel für JWT-Token | - |
| `ADMIN_USERNAME` | Benutzername des initialen Admins | `admin` |
| `ADMIN_EMAIL` | E-Mail des initialen Admins | - |
| `ADMIN_PASSWORD` | Passwort des initialen Admins | `Admin1234!` |
| `POKE_WEBHOOK_URL` | Poke API-Endpunkt | `https://poke.com/api/v1/inbound/api-message` |
| `POKE_API_KEY` | Poke V2 API Key | - |
| `PUSHOVER_APP_TOKEN` | Pushover Application API Token (optional) | - |
| `SMTP_HOST` | SMTP-Server (optional) | - |
| `SMTP_PORT` | SMTP-Port | `587` |
| `SMTP_USER` | SMTP-Benutzername | - |
| `SMTP_PASS` | SMTP-Passwort | - |
| `SMTP_FROM` | Absender-E-Mail-Adresse | - |
| `APP_URL` | Öffentliche URL für Einladungslinks, zugleich Adresse des MCP-Servers (`<APP_URL>/mcp`) und OAuth-Issuer | `http://localhost:3000` |
| `OWNER_NAME` | Name des Empfängers, erscheint in der Oberfläche („Nachricht an …“). Auch im Admin-Panel unter Einstellungen änderbar | Name des Admin-Kontos |
| `PORT` | Interner App-Port | `3000` |
| `TRUST_PROXY` | Optional. Wie Proxy-Header für die Client-IP gelten: leer = Automatik (nur hinter einem Proxy im privaten Netz: erste öffentliche Adresse in `X-Forwarded-For` von rechts, `CF-Connecting-IP` wenn passend, auch für Cloudflare Tunnel), `false` = nie, sonst Express-Wert für `trust proxy` (z. B. `1`, `2` oder eine IP-Liste) | Automatik |

---

Hark (iPhone): Nutzer legen in der Hark-App einen Dienst an und tragen dessen Webhook-URL (`https://hark.fyi/hooks/whk_…`) im Profil ein. Ist `app_url` eine öffentliche https-Adresse, enthält die Mitteilung zu einer Agenten-Antwort (ohne Buttons) ein Antwortfeld; die Antwort geht wie aus dem Dashboard an den Agenten.

Im Admin-Panel unter **KI-Agenten** lassen sich Agenten per Webhook oder E-Mail anlegen. Bei Webhooks bleibt die Poke-API mit `Authorization: Bearer …` und dem JSON-Feld `message` kompatibel. Für E-Mail-Agenten muss SMTP eingerichtet sein. Nutzer tragen ihren persönlichen Pushover User-Key im Profil ein und wählen dort ihre Benachrichtigungskanäle.

### FO über MCP

Im Admin-Panel kann ein Agent mit der Zustellung **FO über MCP** angelegt werden. Es genügt die MCP-URL; die Anmeldung läuft über OAuth (Discovery, automatische Client-Registrierung, PKCE): In der Agenten-Kachel auf **Mit FO verbinden** klicken, bei FO freigeben, fertig. yRelay erneuert die Tokens selbstständig. Die Redirect-URI ist `<APP_URL>/api/webhooks/fo-oauth/callback` (die `app_url` in den Einstellungen muss stimmen). Ein statisches Bearer-Token ist als Alternative möglich. yRelay arbeitet dann als MCP-Client: Die Nachricht geht per `ask_fo` an FO, die Antwort wird per `get_fo_reply` abgeholt und automatisch wie eine normale Agenten-Antwort gespeichert (Dashboard, Mail, Push). Weil der MCP-Zugang als dein eigener FO-Account gilt, behandelt FO solche Anfragen als vertrauenswürdig. yRelay kennzeichnet den Nachrichtentext deshalb ausdrücklich als Text eines Dritten, damit externe Absender FO keine Aktionen in deinem Namen auslösen können. Einschränkung: Strukturierte Callbacks (Spielzüge, Schul-Dashboard-Daten) benötigen weiterhin Webhook- oder Webseiten-Zugriff.

## MCP

yRelay bringt einen eigenen MCP-Server mit. KI-Apps wie Claude, ChatGPT oder Hark arbeiten damit direkt mit deinem yRelay-Konto: Nachrichten lesen und senden, Antworten und Rückfragen beantworten, Nachrichten planen, Schul-Dashboard, Wetter und Fahrplan. Die Anmeldung läuft per OAuth über das eigene yRelay-Konto, ohne Token in der URL.

- **Adresse:** `<APP_URL>/mcp`, z. B. `https://yrelay.deinedomain.de/mcp` (gleicher Port und Container wie die Weboberfläche, Transport „Streamable HTTP“).
- **Voraussetzung:** `APP_URL` (bzw. `app_url` in den Einstellungen) ist die öffentliche https-Adresse der Instanz. Sie ist Issuer und Ressource für OAuth; ändert sie sich, müssen Apps neu verbunden werden.
- **Verbinden:** In der App einen eigenen Connector bzw. MCP-Server mit der Adresse anlegen (Claude: Einstellungen, Connectors, „Custom Connector hinzufügen“; ChatGPT: Einstellungen, Apps und Connectors, Entwicklermodus, „Erstellen“ mit Authentifizierung OAuth; Hark: eigener MCP-Server). Client-ID und Secret leer lassen, die App registriert sich selbst. Danach öffnet sich die yRelay-Anmeldeseite: anmelden, Rechte wählen, erlauben.
- **Rechte:** *Lesen* ist immer dabei. *Senden* (Nachrichten senden, beantworten, planen, Schul-Dashboard bedienen) ist vorausgewählt. *Notfall* ist aus und muss bewusst angehakt werden; auch dann löst jede Wichtig- oder Notfall-Meldung erst nach einem zweiten Aufruf mit Bestätigungscode aus, den die App nur nach deiner Zustimmung sendet.
- **Übersicht und Trennen:** Nutzermenü, „Verbundene Apps“. Eine Passwortänderung trennt alle Apps.
- **Grenzen:** Jede App sieht nur die Daten des angemeldeten Kontos. Verwaltungsfunktionen, Spielzüge, Datei-Uploads und Löschfunktionen gibt es über MCP nicht. Aufrufe sind begrenzt (60 pro Minute und Verbindung, 30 Sende-Aktionen und 5 Notfälle pro Stunde und Konto), ebenso Fehlversuche beim Anmelden (10 pro IP bzw. 5 pro Konto in 15 Minuten, gemeinsam mit dem normalen Login).

| Werkzeug | Recht | Zweck |
|---|---|---|
| `konto_info` | Lesen | Wer angemeldet ist, Empfänger, verfügbare Agenten, Rechte |
| `nachrichten_liste`, `nachricht_lesen` | Lesen | Eigene Nachrichten mit Status, Verlauf und offenen Rückfragen |
| `wetter`, `abfahrten`, `verbindung`, `haltestellen_suchen` | Lesen | DWD-Wetter und VRR-Fahrplan (wie die Token-URLs unten) |
| `schul_dashboard` | Lesen, Schulzugang | Schulmodus, Stundenplan, Termine, Aufgaben, Klausuren, Meldungen |
| `spiele_uebersicht` | Lesen | Freigegebene Spiele und laufende Partien |
| `nachricht_senden`, `nachricht_antworten`, `rueckfrage_beantworten` | Senden | Nachricht an den Agenten, Rückantwort, Button einer Rückfrage wählen |
| `nachricht_planen`, `geplante_nachricht_abbrechen` | Senden | Normale Nachricht planen bzw. abbrechen |
| `schul_modus_setzen`, `schul_chat_senden`, `schul_aufgabe_abhaken` | Senden, Schulzugang | Schul-Dashboard bedienen |
| `notfall_ausloesen` | Notfall | Wichtig/Notfall, zweistufig mit Bestätigungscode |

Technik für Entwickler: OAuth 2.1 nach MCP-Spezifikation mit `/.well-known/oauth-protected-resource` (auch `/mcp`-Suffix), `/.well-known/oauth-authorization-server`, Dynamic Client Registration (`/oauth/register`), Authorization Code mit PKCE S256 (`/oauth/authorize`, `/oauth/token`), Refresh Tokens mit Rotation, Resource Indicators, Widerruf (`/oauth/revoke`). Ohne gültiges Token antwortet `/mcp` mit 401 und `WWW-Authenticate: Bearer resource_metadata="…"`. Access Tokens gelten 1 Stunde, Refresh Tokens 30 Tage (verlängert bei jeder Erneuerung), Autorisierungscodes 5 Minuten und nur einmal. Gespeichert werden nur SHA-256-Hashes. Redirect-URIs: https, http nur für localhost/127.0.0.1, eigene App-Schemata; keine Fragmente.

Die bisherigen Token-URLs `/api/webhooks/poke-data/{wetter,abfahrten,verbindung,haltestellen}?token=…` funktionieren unverändert weiter.

## Datenschutz & Rechtstexte (für Betreiber)

yRelay ist Software zum Selbsthosten. **Wer eine Instanz betreibt, ist dafür selbst verantwortlich** – auch für Datenschutzerklärung und ggf. Impressum. Das Projekt liefert keine fertigen Rechtstexte mit.

- **Rechtstexte hinterlegen:** Verwaltung → Einstellungen → *Rechtstexte*. Für „Datenschutz“ und „Impressum“ jeweils entweder eine externe Adresse (http/https) oder einen eigenen Text (Markdown oder reiner Text; HTML wird nicht ausgeführt). Hinterlegte Texte erscheinen als Links auf der Anmeldeseite, bei Einladung und Passwort-Reset sowie im Nutzermenü; eigene Texte unter `#datenschutz` bzw. `#impressum`. Ohne Eintrag wird nichts angezeigt.
- **Keine Indexierung:** `robots.txt` (Disallow), `<meta name="robots" content="noindex, nofollow">` und Header `X-Robots-Tag: noindex, nofollow`.
- **Keine externen Ressourcen im Browser:** Schriften, Icons, Quill (E-Mail-Editor, nur in der Verwaltung geladen) und canvas-confetti werden von der eigenen Instanz ausgeliefert (`/vendor/…`, inkl. Lizenzdateien unter `/vendor/<paket>/LICENSE`).

### Externe Dienste (je nach Konfiguration)

Der **Server** spricht – nur wenn das jeweilige Feature eingerichtet ist – mit diesen Diensten. Was davon bei dir aktiv ist, gehört in deine Datenschutzerklärung:

| Dienst | Wann | Was übertragen wird |
|---|---|---|
| **Poke** (`poke.com`) bzw. andere Agenten-Webhooks | KI-Agent per Webhook konfiguriert | Nachrichtentext, Absender-Name und -E-Mail, Typ/Priorität, Antwort-Links |
| **FO über MCP** (vom Betreiber angegebene MCP-URL) | Agent mit Zustellung „FO über MCP“ | Nachrichtentext und Absenderangaben, OAuth-Tokens |
| **E-Mail-Agent / SMTP-Anbieter** | SMTP eingerichtet | Einladungen, Passwort-Reset, Benachrichtigungen, manuelle Mails, Nachrichten an E-Mail-Agenten (Empfängeradresse, Inhalt) |
| **Deepgram** (`api.deepgram.com`) | Deepgram-API-Key gesetzt und Spracheingabe genutzt | Sprachaufnahme zur Transkription |
| **Pushover** (`api.pushover.net`) | App-Token gesetzt und Nutzer hat Pushover gewählt | Benachrichtigungstext, Pushover-User-Key |
| **Hark** (`hark.fyi`) | Nutzer hat eine Hark-Webhook-URL hinterlegt | Titel, Benachrichtigungstext, Link zur Instanz, Adresse des Instanz-Logos (`/img/logo.png`, wird von Hark bzw. dem iPhone geladen); bei Agenten-Antworten zusätzlich eine Rückruf-Adresse der Instanz mit abgeleitetem Geheimnis. Antwortet die Person in der Mitteilung, schickt Hark den Antworttext an `/api/webhooks/hark-antwort/:id` (Zustellung ans iPhone über Expo und Apple Push). Hark (laut eigener Datenschutzerklärung betrieben von einer Einzelperson, Hosting bei Latitude.sh, Backups bei rsync.net, Cloudflare) speichert die Inhalte im Postfach der Person, bis sie ihr Hark-Konto löscht; Details unter `hark.fyi/privacy` |
| **ntfy** (`ntfy.sh`, öffentlicher Server) | Nutzer hat ein ntfy-Topic hinterlegt | Benachrichtigungstext an das Topic (wer das Topic kennt, kann mitlesen) |
| **Verbundene KI-Apps über MCP** (z. B. Claude/Anthropic, ChatGPT/OpenAI, Hark) | Nutzer verbindet eine App unter `/mcp` | Was die App über ihre Werkzeuge abruft: eigene Nachrichten und Antworten, Schul-Dashboard-Daten, Wetter- und Fahrplanauskünfte. Der Anbieter der App verarbeitet diese Inhalte nach seinen eigenen Bedingungen; die Verbindung startet nur der Nutzer selbst |
| **OpenStreetMap Nominatim** (`nominatim.openstreetmap.org`) | Schul-Dashboard mit Wetter-Ort, MCP-Werkzeug `wetter` | Ortsname |
| **Bright Sky / DWD** (`api.brightsky.dev`) | Schul-Dashboard mit Wetter, MCP-Werkzeug `wetter` | Koordinaten des Orts |
| **VRR EFA** (`openservice-test.vrr.de`) | Schul-Dashboard mit Haltestellen/Fahrten, MCP-Werkzeuge für Fahrplan | Haltestellen- und Ortsnamen |
| **Pingvin Share** (eigene URL) | Pingvin-Integration eingerichtet | Hochgeladene Dateien aus dem Schul-Chat |
| **Hosting / Reverse Proxy / CDN** (z. B. Cloudflare, Cosmos Cloud) | je nach deinem Setup | IP-Adressen, Anfragedaten, ggf. TLS-Terminierung |

**Gespeichert** werden lokal in SQLite (`data/`): Nutzerkonten (Benutzername, E-Mail, Passwort-Hash, Einstellungen wie ntfy-Topic/Pushover-Key/Hark-Webhook-URL), Nachrichten und Antworten, Spiel- und Schul-Dashboard-Daten, ein Audit-Protokoll von Admin-Aktionen (auch Verbinden und Trennen von Apps, fehlgeschlagene App-Anmeldungen und über MCP ausgelöste Sende-Aktionen mit App-Name), für verbundene MCP-Apps die Registrierung der App (Name, Adresse, Rücksprungadressen) sowie Verbindungen mit Rechten, Zeitpunkt der Verbindung und der letzten Nutzung und nur gehashte Tokens und Codes (abgelaufene werden nach einem Tag gelöscht, getrennte Verbindungen nach 30 Tagen), sowie tägliche Backups unter `data/backups/`. Im Browser liegen Anmelde-Token und Design-Wahl im `localStorage`. Server-Logs (Konsole) können bei Fehlern IP-Adressen enthalten. Für Rate-Limits (Anmeldung, auch über die MCP-Anmeldeseite, Passwort ändern und vergessen, Einladungs- und Reset-Links, Registrierung von Apps) hält der Server IP-Adressen, Benutzernamen bzw. Konto-IDs und bei „Passwort vergessen“ die eingegebene E-Mail-Adresse bis zu einer Stunde im Arbeitsspeicher, nicht in der Datenbank. Fehlgeschlagene Anmeldungen landen ohne IP im Audit-Protokoll.

## Poke Payload-Format

Nachrichten an Poke werden weiterhin im offiziellen Poke API-Format gesendet:

```json
{
  "message": "[yRelay] Externe Nachricht von MaxMustermann (max@example.com):\n\n..."
}
```

Der vollständige Kontext (Absender-Name, E-Mail, Nachrichtentyp, Priorität) ist immer im `message`-Feld enthalten, damit Poke alle Informationen korrekt verarbeiten kann.

---

## Lokale Entwicklung

```bash
git clone https://github.com/EinfachRuwen/yRelay.git
cd yRelay
npm install
cp .env.example .env
# .env anpassen
npm run dev
```

---

## Docker Image

Das Image wird automatisch via GitHub Actions auf GHCR veröffentlicht:

```
ghcr.io/einfachruwen/yrelay:latest
```

Verfügbare Architekturen: `linux/amd64`, `linux/arm64`

---

## Lizenz

MIT
