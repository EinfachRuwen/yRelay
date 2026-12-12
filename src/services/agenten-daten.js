// Agenten-Daten: Wetter (DWD über Bright Sky), Abfahrten, Verbindungen und Haltestellensuche (VRR EFA).
// Gemeinsam genutzt von den Token-URLs unter /api/webhooks/poke-data/* und dem MCP-Server (/mcp).
// Fehler werden als Error mit .status (HTTP-Statuscode) geworfen, damit beide Wege dieselben Meldungen liefern.

const EFA_BASIS = 'https://openservice-test.vrr.de/standard';

function fehler(status, meldung) {
  const err = new Error(meldung);
  err.status = status;
  return err;
}

/** Wetter für einen Ort: aktuell und 7 Tage Vorhersage. */
async function wetter(suchOrt) {
  if (!suchOrt) {
    throw fehler(404, 'Kein Ort angegeben (Parameter ?ort=X) und kein Standardort im Dashboard konfiguriert.');
  }
  try {
    const geoRes = await fetch(`https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(suchOrt)}&format=json&limit=1`, {
      headers: { 'User-Agent': 'yRelay/1.0' }
    });
    const geo = await geoRes.json();
    if (!geo.length) throw fehler(404, `Ort '${suchOrt}' nicht gefunden.`);
    const { lat, lon, display_name } = geo[0];

    const heuteStr = new Date().toISOString().split('T')[0];
    const in7Tagen = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];

    // Brightsky API (offizielle DWD Daten)
    const wetterRes = await fetch(`https://api.brightsky.dev/weather?lat=${lat}&lon=${lon}&date=${heuteStr}&last_date=${in7Tagen}`);
    const data = await wetterRes.json();

    if (!data.weather || data.weather.length === 0) {
      throw fehler(404, 'Keine DWD Wetterdaten für diesen Ort gefunden.');
    }

    // Aktuelles Wetter (nächster passender Stundenwert)
    const jetzt = new Date().toISOString();
    let cw = data.weather[0];
    for (const w of data.weather) {
      if (w.timestamp >= jetzt) { cw = w; break; }
    }

    // Täglich aggregieren für die Vorhersage
    const dailyMap = {};
    for (const w of data.weather) {
      const day = w.timestamp.split('T')[0];
      if (!dailyMap[day]) {
        dailyMap[day] = { min: 999, max: -999, precip: 0, conditions: {} };
      }
      const d = dailyMap[day];
      if (w.temperature !== null && w.temperature < d.min) d.min = w.temperature;
      if (w.temperature !== null && w.temperature > d.max) d.max = w.temperature;
      if (w.precipitation) d.precip += w.precipitation;
      if (w.condition) {
        d.conditions[w.condition] = (d.conditions[w.condition] || 0) + 1;
      }
    }

    const vorhersage = [];
    for (const day of Object.keys(dailyMap).sort().slice(0, 7)) {
      const d = dailyMap[day];
      // Häufigste Bedingung finden
      let bestCond = 'unbekannt';
      let maxCond = 0;
      for (const [cond, count] of Object.entries(d.conditions)) {
        if (count > maxCond && cond !== 'dry') { // 'dry' ignorieren, falls es aussagekräftigere gibt
          maxCond = count;
          bestCond = cond;
        }
      }
      if (bestCond === 'unbekannt' && d.conditions['dry']) bestCond = 'dry';

      vorhersage.push({
        datum: day,
        zustand: bestCond,
        max_temp: d.max === -999 ? null : Math.round(d.max),
        min_temp: d.min === 999 ? null : Math.round(d.min),
        niederschlag_mm: Math.round(d.precip * 10) / 10
      });
    }

    return {
      ort: display_name.split(',')[0],
      quelle: 'Deutscher Wetterdienst (DWD)',
      aktuell: {
        temperatur: cw.temperature !== null ? Math.round(cw.temperature) : null,
        zustand: cw.condition || 'unbekannt',
        wind_kmh: cw.wind_speed !== null ? Math.round(cw.wind_speed) : null
      },
      vorhersage: vorhersage
    };
  } catch (e) {
    if (e.status) throw e;
    throw fehler(500, 'Wetterdaten konnten nicht abgerufen werden: ' + e.message);
  }
}

/** Nächste Abfahrten an einer Haltestelle (EFA-Stop-ID). */
async function abfahrten(haltestelleId, haltestelleName, limit = 10) {
  if (!haltestelleId) throw fehler(404, 'Keine Haltestelle konfiguriert.');
  try {
    const url = `${EFA_BASIS}/XML_DM_REQUEST?outputFormat=JSON&type_dm=stopID&name_dm=${encodeURIComponent(haltestelleId)}&mode=direct&useRealtime=1&limit=${limit}`;
    const efaRes = await fetch(url, { headers: { 'User-Agent': 'yRelay/1.0' } });
    const data = await efaRes.json();
    const liste = Array.isArray(data?.departureList) ? data.departureList : [data?.departureList].filter(Boolean);

    const ergebnis = liste.slice(0, limit).map(dep => {
      const dt = dep.dateTime, rdt = dep.realDateTime;
      const planZeit = dt ? `${String(dt.hour).padStart(2,'0')}:${String(dt.minute).padStart(2,'0')}` : null;
      const echtZeit = rdt ? `${String(rdt.hour).padStart(2,'0')}:${String(rdt.minute).padStart(2,'0')}` : null;
      let verspaetung = 0;
      if (dt && rdt) verspaetung = (parseInt(rdt.hour)*60+parseInt(rdt.minute)) - (parseInt(dt.hour)*60+parseInt(dt.minute));
      return { linie: dep.servingLine?.number || '?', ziel: dep.servingLine?.direction || '?', planZeit, echtZeit, verspaetung };
    });

    return { haltestelle: haltestelleName, abfahrten: ergebnis };
  } catch (e) {
    throw fehler(500, 'Abfahrten konnten nicht abgerufen werden.');
  }
}

// Adressen/Namen in EFA-IDs oder saubere Namen auflösen
async function resolveLocation(query) {
  if (/^\d+$/.test(query)) return { type: 'stop', name: query };
  try {
    const url = `${EFA_BASIS}/XML_STOPFINDER_REQUEST?outputFormat=JSON&type_sf=any&name_sf=${encodeURIComponent(query)}&anyObjFilter_sf=0`;
    const sfRes = await fetch(url, { headers: { 'User-Agent': 'yRelay/1.0' }});
    const data = await sfRes.json();
    const pts = Array.isArray(data.stopFinder?.points?.point) ? data.stopFinder.points.point : [data.stopFinder?.points?.point].filter(Boolean);
    if (pts.length > 0) {
      const best = pts[0];
      if (best.type === 'stop' && best.stateless) return { type: 'stop', name: best.stateless };
      if (best.stateless) return { type: 'any', name: best.stateless };
      if (best.name) return { type: 'any', name: best.name + (best.city ? ', ' + best.city : '') };
    }
  } catch(e) {}
  return { type: 'any', name: query };
}

/** Verbindungsauskunft von A nach B (optional mit Datum YYYY-MM-DD und Uhrzeit HH:MM). */
async function verbindung({ von, nach, datum, zeit }) {
  if (!von || !nach) throw fehler(400, 'Parameter "von" und "nach" sind erforderlich.');
  try {
    const vonRes = await resolveLocation(von);
    const nachRes = await resolveLocation(nach);

    let params = `outputFormat=JSON&sessionID=0&requestID=0&type_origin=${vonRes.type}&name_origin=${encodeURIComponent(vonRes.name)}&type_destination=${nachRes.type}&name_destination=${encodeURIComponent(nachRes.name)}`;

    // Datum und Zeit
    const jetzt = new Date();
    let itdDate = `${jetzt.getFullYear()}${String(jetzt.getMonth()+1).padStart(2,'0')}${String(jetzt.getDate()).padStart(2,'0')}`;
    let itdTime = `${String(jetzt.getHours()).padStart(2,'0')}${String(jetzt.getMinutes()).padStart(2,'0')}`;

    if (datum && /^\d{4}-\d{2}-\d{2}$/.test(datum)) {
      itdDate = datum.replace(/-/g, '');
    }
    if (zeit && /^\d{1,2}:\d{2}$/.test(zeit)) {
      const [h, m] = zeit.split(':');
      itdTime = `${h.padStart(2,'0')}${m.padStart(2,'0')}`;
    }
    params += `&itdDate=${itdDate}&itdTime=${itdTime}&itdTripDateTimeDepArr=dep`;

    const efaRes = await fetch(`${EFA_BASIS}/XML_TRIP_REQUEST2?${params}`, {
      headers: { 'User-Agent': 'yRelay/1.0' }
    });
    const data = await efaRes.json();

    const rawTrips = data?.trips?.trip || data?.trips?.trips || data?.trips?.tripList || data?.trips || [];
    const trips = Array.isArray(rawTrips) ? rawTrips : [rawTrips].filter(Boolean);

    const verbindungen = trips.slice(0, 5).map(trip => {
      const legs = Array.isArray(trip.legs) ? trip.legs : [trip.legs].filter(Boolean);
      const ersterLeg = legs[0];
      const letzterLeg = legs[legs.length - 1];

      const abfahrt = ersterLeg?.points?.[0]?.dateTime?.time || ersterLeg?.points?.find?.(p => p.usage === 'departure')?.dateTime?.time;
      const ankunft = letzterLeg?.points?.[1]?.dateTime?.time || letzterLeg?.points?.find?.(p => p.usage === 'arrival')?.dateTime?.time;

      const abschnitte = legs.map(leg => {
        const vonPunkt = Array.isArray(leg.points) ? leg.points.find(p => p.usage === 'departure') : leg.points?.[0];
        const nachPunkt = Array.isArray(leg.points) ? leg.points.find(p => p.usage === 'arrival') : leg.points?.[1];
        return {
          linie: leg.mode?.number || leg.mode?.name || 'Fußweg',
          typ: leg.mode?.product || 'unbekannt',
          von: vonPunkt?.name || vonPunkt?.nameWO || '?',
          ab: vonPunkt?.dateTime?.time || null,
          nach: nachPunkt?.name || nachPunkt?.nameWO || '?',
          an: nachPunkt?.dateTime?.time || null,
          gleis: vonPunkt?.platformName || null,
        };
      });

      let preis = null;
      const fare = trip.itdFare?.fares?.fare;
      if (fare?.fareAdult) preis = { erwachsene: `${fare.fareAdult} €`, kind: `${fare.fareChild} €` };

      return {
        abfahrt: abfahrt || null,
        ankunft: ankunft || null,
        dauer: trip.duration || null,
        umstiege: parseInt(trip.interchange) || 0,
        von: ersterLeg?.points?.[0]?.name || von,
        nach: letzterLeg?.points?.[1]?.name || nach,
        abschnitte,
        preis,
      };
    });

    return { verbindungen, von, nach };
  } catch (e) {
    throw fehler(500, 'Verbindungsauskunft konnte nicht abgerufen werden: ' + e.message);
  }
}

/** Haltestellensuche (mindestens 2 Zeichen). */
async function haltestellen(q) {
  if (!q || q.length < 2) throw fehler(400, 'Suchbegriff "q" muss mindestens 2 Zeichen haben.');
  try {
    const url = `${EFA_BASIS}/XML_STOPFINDER_REQUEST?outputFormat=JSON&type_sf=any&name_sf=${encodeURIComponent(q)}`;
    const efaRes = await fetch(url, { headers: { 'User-Agent': 'yRelay/1.0' } });
    const data = await efaRes.json();

    let punkte = data?.stopFinder?.points?.point || data?.stopFinder?.points || [];
    if (!Array.isArray(punkte)) punkte = [punkte];

    const treffer = punkte.filter(p => p.type === 'stop' || p.anyType === 'stop').slice(0, 10).map(p => ({
      id: p.ref?.id || p.stateless,
      name: p.name,
      ort: p.ref?.place || p.place || null,
    }));

    return { haltestellen: treffer, suchanfrage: q };
  } catch (e) {
    throw fehler(500, 'Haltestellensuche fehlgeschlagen.');
  }
}

module.exports = { wetter, abfahrten, verbindung, haltestellen };
