// Einfache Rate-Limits im Speicher (ein Container, keine externe Abhängigkeit).
// Gleitendes Zeitfenster: Zeitstempel pro Schlüssel, ältere als das Fenster fallen heraus.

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

  /** Millisekunden, bis wieder ein Versuch frei ist (0, wenn nicht gesperrt). */
  wartezeitMs(schluessel) {
    const liste = this._aktuell(schluessel);
    if (liste.length < this.max) return 0;
    // Frei wird es, sobald so viele Einträge herausgefallen sind, dass wieder einer unter das Limit passt
    const massgeblich = liste[liste.length - this.max];
    return Math.max(0, massgeblich + this.fensterMs - Date.now());
  }

  /** Zählt einen Versuch. */
  zaehle(schluessel) {
    const liste = this._aktuell(schluessel);
    liste.push(Date.now());
    this.eintraege.set(schluessel, liste);
    if (this.eintraege.size > 10000) this._aufraeumen();
  }

  /** Zählt und meldet, ob der Versuch noch erlaubt war (false = Limit erreicht, nicht gezählt). */
  pruefeUndZaehle(schluessel) {
    if (this.gesperrt(schluessel)) return false;
    this.zaehle(schluessel);
    return true;
  }

  zuruecksetzen(schluessel) {
    this.eintraege.delete(schluessel);
  }

  /** Alle Zähler leeren (nur für Tests). */
  leeren() {
    this.eintraege.clear();
  }

  _aufraeumen() {
    for (const schluessel of [...this.eintraege.keys()]) this._aktuell(schluessel);
  }
}

module.exports = { Begrenzer };
