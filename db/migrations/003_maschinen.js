module.exports = {
  version: '003_maschinen',
  beschreibung: 'Tabellen für Maschinen- & Wartungsmanagement inkl. FK-Nachzug für qm_faelle und schichtbericht_eintraege',
  async up(client) {
    await client.query(`
      CREATE TABLE IF NOT EXISTS maschinen (
        id SERIAL PRIMARY KEY,
        name VARCHAR(160) NOT NULL,
        kennnummer VARCHAR(60) NOT NULL UNIQUE,
        abteilung_id INTEGER REFERENCES abteilungen(id) ON DELETE SET NULL,
        standort VARCHAR(160) NOT NULL DEFAULT '',
        hersteller VARCHAR(120) NOT NULL DEFAULT '',
        modell VARCHAR(120) NOT NULL DEFAULT '',
        seriennummer VARCHAR(120) NOT NULL DEFAULT '',
        inbetriebnahme DATE,
        kritikalitaet VARCHAR(20) NOT NULL DEFAULT 'mittel'
          CHECK (kritikalitaet IN ('niedrig', 'mittel', 'hoch', 'kritisch')),
        status VARCHAR(30) NOT NULL DEFAULT 'in_betrieb'
          CHECK (status IN ('in_betrieb', 'wartung_erforderlich', 'in_wartung', 'ausser_betrieb')),
        notizen TEXT NOT NULL DEFAULT '',
        erstellt_von INTEGER REFERENCES mitarbeiter(id) ON DELETE SET NULL,
        erstellt_am TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        aktualisiert_am TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_maschinen_abteilung ON maschinen(abteilung_id);`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_maschinen_status ON maschinen(status);`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS wartungsintervalle (
        id SERIAL PRIMARY KEY,
        maschine_id INTEGER NOT NULL REFERENCES maschinen(id) ON DELETE CASCADE,
        titel VARCHAR(180) NOT NULL,
        beschreibung TEXT NOT NULL DEFAULT '',
        intervall_typ VARCHAR(20) NOT NULL
          CHECK (intervall_typ IN ('taeglich', 'woechentlich', 'monatlich', 'halbjaehrlich', 'jaehrlich', 'individuell')),
        intervall_tage INTEGER NOT NULL DEFAULT 30 CHECK (intervall_tage >= 1 AND intervall_tage <= 3650),
        naechste_faelligkeit DATE NOT NULL,
        verantwortlich_id INTEGER REFERENCES mitarbeiter(id) ON DELETE SET NULL,
        aktiv BOOLEAN NOT NULL DEFAULT TRUE,
        erstellt_von INTEGER REFERENCES mitarbeiter(id) ON DELETE SET NULL,
        erstellt_am TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        aktualisiert_am TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_wartungsintervalle_faellig ON wartungsintervalle(aktiv, naechste_faelligkeit);`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS wartungsauftraege (
        id SERIAL PRIMARY KEY,
        maschine_id INTEGER NOT NULL REFERENCES maschinen(id) ON DELETE CASCADE,
        intervall_id INTEGER REFERENCES wartungsintervalle(id) ON DELETE SET NULL,
        typ VARCHAR(20) NOT NULL DEFAULT 'wartung'
          CHECK (typ IN ('wartung', 'reparatur')),
        titel VARCHAR(200) NOT NULL,
        beschreibung TEXT NOT NULL DEFAULT '',
        dringlichkeit VARCHAR(20) NOT NULL DEFAULT 'mittel'
          CHECK (dringlichkeit IN ('niedrig', 'mittel', 'hoch', 'kritisch')),
        auswirkung TEXT NOT NULL DEFAULT '',
        status VARCHAR(20) NOT NULL DEFAULT 'offen'
          CHECK (status IN ('offen', 'in_bearbeitung', 'abgeschlossen')),
        geplant_am DATE,
        beginn_am TIMESTAMPTZ,
        ende_am TIMESTAMPTZ,
        dauer_minuten INTEGER,
        durchgefuehrte_arbeiten TEXT NOT NULL DEFAULT '',
        ergebnis TEXT NOT NULL DEFAULT '',
        materialverbrauch TEXT NOT NULL DEFAULT '',
        naechster_termin DATE,
        gemeldet_von INTEGER REFERENCES mitarbeiter(id) ON DELETE SET NULL,
        verantwortlich_id INTEGER REFERENCES mitarbeiter(id) ON DELETE SET NULL,
        aufgabe_id INTEGER REFERENCES aufgaben(id) ON DELETE SET NULL,
        erstellt_am TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        aktualisiert_am TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_wartungsauftraege_maschine ON wartungsauftraege(maschine_id, id DESC);`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_wartungsauftraege_status ON wartungsauftraege(status, geplant_am);`);
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_wartungsauftraege_idempotent
      ON wartungsauftraege(intervall_id, geplant_am)
      WHERE intervall_id IS NOT NULL AND geplant_am IS NOT NULL;
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS maschinen_verlauf (
        id SERIAL PRIMARY KEY,
        maschine_id INTEGER NOT NULL REFERENCES maschinen(id) ON DELETE CASCADE,
        autor_id INTEGER REFERENCES mitarbeiter(id) ON DELETE SET NULL,
        aktion VARCHAR(40) NOT NULL,
        alter_wert TEXT,
        neuer_wert TEXT,
        nachricht TEXT NOT NULL DEFAULT '',
        erstellt_am TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_maschinen_verlauf_m ON maschinen_verlauf(maschine_id, id DESC);`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS maschinen_dateien (
        id SERIAL PRIMARY KEY,
        maschine_id INTEGER NOT NULL REFERENCES maschinen(id) ON DELETE CASCADE,
        wartungsauftrag_id INTEGER REFERENCES wartungsauftraege(id) ON DELETE CASCADE,
        hochgeladen_von INTEGER REFERENCES mitarbeiter(id) ON DELETE SET NULL,
        dateiname VARCHAR(255) NOT NULL,
        mime_type VARCHAR(150) NOT NULL DEFAULT 'application/octet-stream',
        groesse_bytes BIGINT NOT NULL,
        erstellt_am TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS maschinen_datei_chunks (
        datei_id INTEGER NOT NULL REFERENCES maschinen_dateien(id) ON DELETE CASCADE,
        chunk_index INTEGER NOT NULL,
        daten BYTEA NOT NULL,
        PRIMARY KEY (datei_id, chunk_index)
      );
    `);

    // Fremdschlüssel auf bestehende Module sicher nachziehen
    await client.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_qm_faelle_maschine') THEN
          ALTER TABLE qm_faelle
            ADD CONSTRAINT fk_qm_faelle_maschine
            FOREIGN KEY (maschine_id) REFERENCES maschinen(id) ON DELETE SET NULL;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_sb_eintraege_maschine') THEN
          ALTER TABLE schichtbericht_eintraege
            ADD CONSTRAINT fk_sb_eintraege_maschine
            FOREIGN KEY (maschine_id) REFERENCES maschinen(id) ON DELETE SET NULL;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_sb_eintraege_wartung') THEN
          ALTER TABLE schichtbericht_eintraege
            ADD CONSTRAINT fk_sb_eintraege_wartung
            FOREIGN KEY (wartungsauftrag_id) REFERENCES wartungsauftraege(id) ON DELETE SET NULL;
        END IF;
      END $$;
    `);
  }
};
