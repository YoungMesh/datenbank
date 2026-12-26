module.exports = {
  version: '002_schichtberichte',
  beschreibung: 'Tabellen für Schichtübergabe & Tagesberichte (schichtberichte, schichtbericht_eintraege, schichtbericht_bestaetigungen)',
  async up(client) {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schichtberichte (
        id SERIAL PRIMARY KEY,
        abteilung_id INTEGER REFERENCES abteilungen(id) ON DELETE SET NULL,
        datum DATE NOT NULL DEFAULT CURRENT_DATE,
        schicht VARCHAR(20) NOT NULL
          CHECK (schicht IN ('frueh', 'spaet', 'nacht')),
        ampel_status VARCHAR(20) NOT NULL
          CHECK (ampel_status IN ('ok', 'hinweis', 'problem')),
        ersteller_id INTEGER NOT NULL REFERENCES mitarbeiter(id) ON DELETE RESTRICT,
        durchgefuehrte_arbeiten TEXT NOT NULL DEFAULT '',
        besondere_vorkommnisse TEXT NOT NULL DEFAULT '',
        produktionsprobleme TEXT NOT NULL DEFAULT '',
        maschinenprobleme TEXT NOT NULL DEFAULT '',
        qualitaetsprobleme TEXT NOT NULL DEFAULT '',
        offene_arbeiten TEXT NOT NULL DEFAULT '',
        hinweise_naechste_schicht TEXT NOT NULL DEFAULT '',
        erstellt_am TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        aktualisiert_am TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (abteilung_id, datum, schicht)
      );
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_schichtberichte_datum ON schichtberichte(datum DESC, schicht);`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_schichtberichte_abteilung ON schichtberichte(abteilung_id, datum DESC);`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS schichtbericht_eintraege (
        id SERIAL PRIMARY KEY,
        bericht_id INTEGER NOT NULL REFERENCES schichtberichte(id) ON DELETE CASCADE,
        kategorie VARCHAR(30) NOT NULL
          CHECK (kategorie IN ('information', 'problem', 'massnahme', 'offene_arbeit', 'uebergabehinweis')),
        text VARCHAR(600) NOT NULL,
        top_prioritaet BOOLEAN NOT NULL DEFAULT FALSE,
        erledigt BOOLEAN NOT NULL DEFAULT FALSE,
        uebernommen_von_id INTEGER REFERENCES schichtbericht_eintraege(id) ON DELETE SET NULL,
        aufgabe_id INTEGER REFERENCES aufgaben(id) ON DELETE SET NULL,
        qm_fall_id INTEGER REFERENCES qm_faelle(id) ON DELETE SET NULL,
        maschine_id INTEGER,
        wartungsauftrag_id INTEGER,
        erstellt_von INTEGER REFERENCES mitarbeiter(id) ON DELETE SET NULL,
        erstellt_am TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_sb_eintraege_bericht ON schichtbericht_eintraege(bericht_id, top_prioritaet DESC, id ASC);`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_sb_eintraege_offen ON schichtbericht_eintraege(erledigt, kategorie);`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS schichtbericht_bestaetigungen (
        id SERIAL PRIMARY KEY,
        bericht_id INTEGER NOT NULL REFERENCES schichtberichte(id) ON DELETE CASCADE,
        mitarbeiter_id INTEGER NOT NULL REFERENCES mitarbeiter(id) ON DELETE CASCADE,
        status VARCHAR(20) NOT NULL
          CHECK (status IN ('gelesen', 'uebernommen', 'rueckfrage')),
        kommentar TEXT NOT NULL DEFAULT '',
        bestaetigt_am TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (bericht_id, mitarbeiter_id)
      );
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_sb_best_bericht ON schichtbericht_bestaetigungen(bericht_id);`);
  }
};
