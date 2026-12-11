// JWT-Authentifizierungs-Middleware für yRelay
const jwt = require('jsonwebtoken');
const { db } = require('../db');

const JWT_SECRET = process.env.JWT_SECRET || 'yrelay-geheimnis-bitte-aendern';

// Nutzer mit den Feldern laden, die Routen als req.user erwarten (auch für MCP/OAuth genutzt)
function ladeNutzer(userId) {
  return db.prepare('SELECT id, username, email, display_name, role, is_active, has_seen_onboarding, ntfy_topic, email_notifications, pushover_user_key, hark_url, has_schul_access, schul_poke_profile_id FROM users WHERE id = ?').get(userId);
}

// Token aus dem Authorization-Header extrahieren und verifizieren
function requireAuth(req, res, next) {
  let token = null;
  const authHeader = req.headers['authorization'];
  
  if (authHeader && authHeader.startsWith('Bearer ')) {
    token = authHeader.slice(7);
  } else if (req.query.token) {
    token = req.query.token;
  }
  
  if (!token) {
    return res.status(401).json({ fehler: 'Nicht authentifiziert. Bitte einloggen.' });
  }
  try {
    const decoded = jwt.verify(token, JWT_SECRET);

    // Nutzer aus der Datenbank laden (aktueller Status)
    const user = ladeNutzer(decoded.userId);
    if (!user || !user.is_active) {
      return res.status(401).json({ fehler: 'Konto ist deaktiviert oder nicht gefunden.' });
    }

    req.user = user;
    next();
  } catch (err) {
    return res.status(401).json({ fehler: 'Ungültiger oder abgelaufener Token.' });
  }
}

// Nur für Admins
function requireAdmin(req, res, next) {
  requireAuth(req, res, () => {
    if (req.user.role !== 'admin') {
      return res.status(403).json({ fehler: 'Zugriff verweigert. Nur für Administratoren.' });
    }
    next();
  });
}

// JWT-Token erstellen
function createToken(userId) {
  return jwt.sign({ userId }, JWT_SECRET, { expiresIn: '7d' });
}

module.exports = { requireAuth, requireAdmin, createToken, ladeNutzer };
