module.exports = {
  version: '006_welle_a_erweiterungen',
  beschreibung: 'Welle A: QM-Vorbeugemaßnahmen & Fallverknüpfungen, Schichtbericht-Anhänge & Tagesbericht-Typ, Maschinen-Dateikategorien',
  async up(client) {
    // 1. QM: Korrekturmaßnahme vs. Vorbeugemaßnahme
    await client.query(`ALTER TABLE qm_massnahmen ADD COLUMN IF NOT EXISTS typ VARCHAR(20) NOT NULL DEFAULT 'korrektur';`);
    await client.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_qm_massnahmen_typ') THEN
          ALTER TABLE qm_massnahmen
            ADD CONSTRAINT chk_qm_massnahmen_typ
            CHECK (typ IN ('korrektur', 'vorbeuge'));
        END IF;
      END $$;
    `);

    // 2. QM: Verknüpfung von Qualitätsfällen untereinander
    await client.query(`
      CREATE TABLE IF NOT EXISTS qm_fall_verknuepfungen (
        fall_id INTEGER NOT NULL REFERENCES qm_faelle(id) ON DELETE CASCADE,
        verknuepft_fall_id INTEGER NOT NULL REFERENCES qm_faelle(id) ON DELETE CASCADE,
        erstellt_von INTEGER REFERENCES mitarbeiter(id) ON DELETE SET NULL,
        erstellt_am TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (fall_id, verknuepft_fall_id),
        CHECK (fall_id <> verknuepft_fall_id)
      );
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_qm_verkn_ziel ON qm_fall_verknuepfungen(verknuepft_fall_id);`);

    // 3. Schichtberichte: reinen Tagesbericht ('tag') zulassen
    await client.query(`
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'schichtberichte_schicht_check') THEN
          ALTER TABLE schichtberichte DROP CONSTRAINT schichtberichte_schicht_check;
        END IF;
        ALTER TABLE schichtberichte
          ADD CONSTRAINT schichtberichte_schicht_check
          CHECK (schicht IN ('frueh', 'spaet', 'nacht', 'tag'));
      END $$;
    `);

    // 4. Schichtberichte: Bilder & Dokumente
    await client.query(`
      CREATE TABLE IF NOT EXISTS schichtbericht_dateien (
        id SERIAL PRIMARY KEY,
        bericht_id INTEGER NOT NULL REFERENCES schichtberichte(id) ON DELETE CASCADE,
        hochgeladen_von INTEGER REFERENCES mitarbeiter(id) ON DELETE SET NULL,
        dateiname VARCHAR(255) NOT NULL,
        mime_type VARCHAR(150) NOT NULL DEFAULT 'application/octet-stream',
        groesse_bytes BIGINT NOT NULL,
        erstellt_am TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_sb_dateien_bericht ON schichtbericht_dateien(bericht_id, id DESC);`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS schichtbericht_datei_chunks (
        datei_id INTEGER NOT NULL REFERENCES schichtbericht_dateien(id) ON DELETE CASCADE,
        chunk_index INTEGER NOT NULL,
        daten BYTEA NOT NULL,
        PRIMARY KEY (datei_id, chunk_index)
      );
    `);

    // 5. Maschinen: Kategorie für Handbücher / Bilder / Wartungsnachweise
    await client.query(`ALTER TABLE maschinen_dateien ADD COLUMN IF NOT EXISTS kategorie VARCHAR(30) NOT NULL DEFAULT 'sonstige';`);
    await client.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_maschinen_dateien_kategorie') THEN
          ALTER TABLE maschinen_dateien
            ADD CONSTRAINT chk_maschinen_dateien_kategorie
            CHECK (kategorie IN ('bild', 'handbuch', 'wartung', 'sonstige'));
        END IF;
      END $$;
    `);
  }
};
