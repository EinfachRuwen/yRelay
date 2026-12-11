// MCP-Endpunkt (Streamable HTTP, zustandslos) unter /mcp.
// Anmeldung per OAuth 2.1 mit dem yRelay-Konto (siehe src/routes/oauth.js). Ohne gültiges Token
// antwortet der Endpunkt mit 401 und verweist per WWW-Authenticate auf die Discovery-Metadaten.
const express = require('express');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { ladeNutzer } = require('../middleware/auth');
const oauth = require('../services/oauth');
const { erstelleMcpServer } = require('../services/mcp-werkzeuge');

const router = express.Router();

function nichtAngemeldet(req, res, beschreibung, fehlerCode = null) {
  const teile = [
    'Bearer realm="yRelay"',
    `resource_metadata="${oauth.basisUrl(req)}/.well-known/oauth-protected-resource/mcp"`,
    `scope="${oauth.STANDARD_SCOPES.join(' ')}"`,
  ];
  if (fehlerCode) teile.push(`error="${fehlerCode}"`, `error_description="${beschreibung}"`);
  res.set('WWW-Authenticate', teile.join(', '));
  res.status(401).json({ jsonrpc: '2.0', error: { code: -32001, message: beschreibung }, id: null });
}

function mcpAuth(req, res, next) {
  const header = req.get('authorization') || '';
  if (!/^bearer /i.test(header)) return nichtAngemeldet(req, res, 'Anmeldung erforderlich.');
  const token = header.slice(7).trim();
  const pruefung = oauth.pruefeAccessToken(req, token);
  if (!pruefung) return nichtAngemeldet(req, res, 'Token ungültig oder abgelaufen.', 'invalid_token');
  const user = ladeNutzer(pruefung.userId);
  if (!user || !user.is_active) return nichtAngemeldet(req, res, 'Konto deaktiviert.', 'invalid_token');
  req.mcp = { ...pruefung, user };
  req.auth = { token, clientId: pruefung.clientId, scopes: pruefung.scopes, expiresAt: Math.floor(pruefung.ablauf / 1000), extra: { userId: user.id } };
  next();
}

router.post('/', mcpAuth, async (req, res) => {
  const server = erstelleMcpServer({
    user: req.mcp.user,
    scopes: req.mcp.scopes,
    grantId: req.mcp.grantId,
    clientName: req.mcp.clientName,
  });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => {
    transport.close().catch(() => {});
    server.close().catch(() => {});
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error('[yRelay] MCP-Anfrage fehlgeschlagen:', err);
    if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Interner Serverfehler.' }, id: null });
  }
});

// Zustandsloser Server: keine SSE-Streams per GET, keine Sitzungen zum Beenden
const nurPost = (req, res) => {
  res.set('Allow', 'POST');
  res.status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Methode nicht erlaubt. Bitte POST verwenden.' }, id: null });
};
router.get('/', mcpAuth, nurPost);
router.delete('/', mcpAuth, nurPost);

module.exports = router;
