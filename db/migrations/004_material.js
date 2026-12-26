module.exports = {
  version: '004_material',
  beschreibung: 'Tabellen für Material- und Bestellanforderungen (materialanforderungen, positionen, verlauf)',
  async up(client) {
    await client.query(`
      CREATE TABLE IF NOT EXISTS materialanforderungen (
        id SERIAL PRIMARY KEY,
        vorgangsnummer VARCHAR(40) NOT NULL UNIQUE,
        titel VARCHAR(200) NOT NULL,
        begruendung TEXT NOT NULL DEFAULT '',
        benoetigt_bis DATE,
        abteilung_id INTEGER REFERENCES abteilungen(id) ON DELETE SET NULL,
        projekt_id INTEGER REFERENCES projekte(id) ON DELETE SET NULL,
        prioritaet VARCHAR(20) NOT NULL DEFAULT 'mittel'
          CHECK (prioritaet IN ('niedrig', 'mittel', 'hoch')),
        status VARCHAR(30) NOT NULL DEFAULT 'entwurf'
          CHECK (status IN (
            'entwurf',
            'eingereicht',
            'in_pruefung',
            'genehmigt',
            'abgelehnt',
            'bestellt',
            'erhalten',
            'abgeschlossen'
          )),
        lieferant_vorschlag VARCHAR(160) NOT NULL DEFAULT '',
        geschaetzte_gesamtkosten NUMERIC(12, 2),
        ersteller_id INTEGER NOT NULL REFERENCES mitarbeiter(id) ON DELETE RESTRICT,
        entschieden_von INTEGER REFERENCES mitarbeiter(id) ON DELETE SET NULL,
        entschieden_am TIMESTAMPTZ,
        aufgabe_id INTEGER REFERENCES aufgaben(id) ON DELETE SET NULL,
        erstellt_am TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        aktualisiert_am TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_mat_status ON materialanforderungen(status);`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_mat_abteilung ON materialanforderungen(abteilung_id);`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_mat_ersteller ON materialanforderungen(ersteller_id);`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS materialanforderung_positionen (
        id SERIAL PRIMARY KEY,
        anforderung_id INTEGER NOT NULL REFERENCES materialanforderungen(id) ON DELETE CASCADE,
        bezeichnung VARCHAR(200) NOT NULL,
        artikelnummer VARCHAR(80) NOT NULL DEFAULT '',
        menge NUMERIC(12, 2) NOT NULL CHECK (menge > 0),
        einheit VARCHAR(40) NOT NULL DEFAULT 'Stück',
        einzelpreis_geschaetzt NUMERIC(12, 2),
        reihenfolge INTEGER NOT NULL DEFAULT 0
      );
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_mat_pos_anf ON materialanforderung_positionen(anforderung_id, reihenfolge, id);`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS materialanforderung_verlauf (
        id SERIAL PRIMARY KEY,
        anforderung_id INTEGER NOT NULL REFERENCES materialanforderungen(id) ON DELETE CASCADE,
        autor_id INTEGER REFERENCES mitarbeiter(id) ON DELETE SET NULL,
        typ VARCHAR(20) NOT NULL DEFAULT 'system'
          CHECK (typ IN ('system', 'status', 'kommentar', 'rueckfrage')),
        alter_wert TEXT,
        neuer_wert TEXT,
        nachricht TEXT NOT NULL DEFAULT '',
        erstellt_am TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_mat_verlauf_anf ON materialanforderung_verlauf(anforderung_id, id DESC);`);
  }
};
