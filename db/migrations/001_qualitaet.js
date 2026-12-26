module.exports = {
  version: '001_qualitaet',
  beschreibung: 'Tabellen für das Modul Qualitätsmanagement (qm_faelle, qm_massnahmen, qm_verlauf, qm_dateien, qm_datei_chunks)',
  async up(client) {
    await client.query(`
      CREATE TABLE IF NOT EXISTS qm_faelle (
        id SERIAL PRIMARY KEY,
        vorgangsnummer VARCHAR(40) NOT NULL UNIQUE,
        titel VARCHAR(200) NOT NULL,
        beschreibung TEXT NOT NULL DEFAULT '',
        kategorie VARCHAR(40) NOT NULL
          CHECK (kategorie IN (
            'produktionsfehler',
            'oberflaechenfehler',
            'materialfehler',
            'lieferfehler',
            'verpackungsfehler',
            'sonstige'
          )),
        schweregrad VARCHAR(20) NOT NULL DEFAULT 'mittel'
          CHECK (schweregrad IN ('niedrig', 'mittel', 'hoch', 'kritisch')),
        prioritaet VARCHAR(20) NOT NULL DEFAULT 'mittel'
          CHECK (prioritaet IN ('niedrig', 'mittel', 'hoch')),
        status VARCHAR(30) NOT NULL DEFAULT 'neu'
          CHECK (status IN (
            'neu',
            'in_pruefung',
            'massnahme_festgelegt',
            'in_bearbeitung',
            'zur_kontrolle',
            'abgeschlossen'
          )),
        abteilung_id INTEGER REFERENCES abteilungen(id) ON DELETE SET NULL,
        maschine_id INTEGER,
        maschine_text VARCHAR(160),
        projekt_id INTEGER REFERENCES projekte(id) ON DELETE SET NULL,
        ersteller_id INTEGER NOT NULL REFERENCES mitarbeiter(id) ON DELETE RESTRICT,
        verantwortlich_id INTEGER REFERENCES mitarbeiter(id) ON DELETE SET NULL,
        entdeckt_am DATE NOT NULL DEFAULT CURRENT_DATE,
        faellig_am DATE,
        abschluss_doku TEXT,
        abgeschlossen_am TIMESTAMPTZ,
        erstellt_am TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        aktualisiert_am TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    await client.query(`CREATE INDEX IF NOT EXISTS idx_qm_faelle_status ON qm_faelle(status);`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_qm_faelle_abteilung ON qm_faelle(abteilung_id);`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_qm_faelle_kategorie ON qm_faelle(kategorie);`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_qm_faelle_schweregrad ON qm_faelle(schweregrad);`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_qm_faelle_erstellt_am ON qm_faelle(erstellt_am DESC);`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS qm_massnahmen (
        id SERIAL PRIMARY KEY,
        fall_id INTEGER NOT NULL REFERENCES qm_faelle(id) ON DELETE CASCADE,
        beschreibung VARCHAR(500) NOT NULL,
        verantwortlich_id INTEGER REFERENCES mitarbeiter(id) ON DELETE SET NULL,
        faellig_am DATE,
        status VARCHAR(20) NOT NULL DEFAULT 'offen'
          CHECK (status IN ('offen', 'in_bearbeitung', 'abgeschlossen')),
        aufgabe_id INTEGER REFERENCES aufgaben(id) ON DELETE SET NULL,
        erstellt_von INTEGER REFERENCES mitarbeiter(id) ON DELETE SET NULL,
        abgeschlossen_am TIMESTAMPTZ,
        erstellt_am TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        aktualisiert_am TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_qm_massnahmen_fall ON qm_massnahmen(fall_id, id);`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_qm_massnahmen_aufgabe ON qm_massnahmen(aufgabe_id);`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS qm_verlauf (
        id SERIAL PRIMARY KEY,
        fall_id INTEGER NOT NULL REFERENCES qm_faelle(id) ON DELETE CASCADE,
        autor_id INTEGER REFERENCES mitarbeiter(id) ON DELETE SET NULL,
        typ VARCHAR(20) NOT NULL DEFAULT 'system'
          CHECK (typ IN ('system', 'status', 'kommentar', 'massnahme', 'datei')),
        alter_wert TEXT,
        neuer_wert TEXT,
        nachricht TEXT NOT NULL DEFAULT '',
        erstellt_am TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_qm_verlauf_fall ON qm_verlauf(fall_id, id DESC);`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS qm_dateien (
        id SERIAL PRIMARY KEY,
        fall_id INTEGER NOT NULL REFERENCES qm_faelle(id) ON DELETE CASCADE,
        hochgeladen_von INTEGER REFERENCES mitarbeiter(id) ON DELETE SET NULL,
        dateiname VARCHAR(255) NOT NULL,
        mime_type VARCHAR(150) NOT NULL DEFAULT 'application/octet-stream',
        groesse_bytes BIGINT NOT NULL,
        erstellt_am TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_qm_dateien_fall ON qm_dateien(fall_id, id DESC);`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS qm_datei_chunks (
        datei_id INTEGER NOT NULL REFERENCES qm_dateien(id) ON DELETE CASCADE,
        chunk_index INTEGER NOT NULL,
        daten BYTEA NOT NULL,
        PRIMARY KEY (datei_id, chunk_index)
      );
    `);
  }
};
