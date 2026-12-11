// Einfache Rate-Limits im Speicher (ein Container, keine externe Abhängigkeit).
// Muster wie beim Hark-Test in src/routes/auth.js: Zeitstempel pro Schlüssel in einem Zeitfenster.

class Begrenzer {
  constructor({ max, fensterMs }) {
    this.max = max;
    this.fensterMs = fensterMs;
    this.eintraege = new Map();
  }

  _aktuell(schluessel) {
    const jetzt = Date.now();
    const liste = (this.eintraege.get(schluessel) || []).filter(t => jetzt - t < this.fensterMs);
    if (liste.length) this.eintraege.set(schluessel, liste); else this.eintraege.delete(schluessel);
    return liste;
  }

  /** true, wenn der Schlüssel das Limit erreicht hat (ohne zu zählen). */
  gesperrt(schluessel) {
    return this._aktuell(schluessel).length >= this.max;
  }

  /** Zählt einen Versuch. */
  zaehle(schluessel) {
    const liste = this._aktuell(schluessel);
    liste.push(Date.now());
    this.eintraege.set(schluessel, liste);
    if (this.eintraege.size > 10000) this._aufraeumen();
  }

  /** Zählt und meldet, ob das Limit danach überschritten ist. */
  pruefeUndZaehle(schluessel) {
    if (this.gesperrt(schluessel)) return false;
    this.zaehle(schluessel);
    return true;
  }

  zuruecksetzen(schluessel) {
    this.eintraege.delete(schluessel);
  }

  _aufraeumen() {
    for (const schluessel of [...this.eintraege.keys()]) this._aktuell(schluessel);
  }
}

module.exports = { Begrenzer };
