module.exports = {
  version: '005_benachrichtigungen_und_qm_plus',
  beschreibung: 'Zentrale Benachrichtigungen (mit Dedup-Key) sowie ISO-9001/8D-Erweiterung für qm_faelle (Ursachenanalyse & Wirksamkeitsprüfung)',
  async up(client) {
    await client.query(`
      CREATE TABLE IF NOT EXISTS benachrichtigungen (
        id SERIAL PRIMARY KEY,
        empfaenger_id INTEGER NOT NULL REFERENCES mitarbeiter(id) ON DELETE CASCADE,
        typ VARCHAR(50) NOT NULL,
        titel VARCHAR(180) NOT NULL,
        nachricht VARCHAR(500) NOT NULL DEFAULT '',
        ziel_typ VARCHAR(40) NOT NULL,
        ziel_id INTEGER,
        gelesen_am TIMESTAMPTZ,
        dedup_key VARCHAR(180) UNIQUE,
        erstellt_am TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_benachrichtigungen_empf
      ON benachrichtigungen(empfaenger_id, gelesen_am NULLS FIRST, id DESC);
    `);

    await client.query(`ALTER TABLE qm_faelle ADD COLUMN IF NOT EXISTS ursachenanalyse TEXT;`);
    await client.query(`ALTER TABLE qm_faelle ADD COLUMN IF NOT EXISTS wirksamkeitspruefung VARCHAR(20) NOT NULL DEFAULT 'ausstehend';`);
    await client.query(`ALTER TABLE qm_faelle ADD COLUMN IF NOT EXISTS wirksamkeit_kommentar TEXT;`);
    await client.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_qm_wirksamkeitspruefung') THEN
          ALTER TABLE qm_faelle
            ADD CONSTRAINT chk_qm_wirksamkeitspruefung
            CHECK (wirksamkeitspruefung IN ('ausstehend', 'wirksam', 'unwirksam'));
        END IF;
      END $$;
    `);
  }
};
