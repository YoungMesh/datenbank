const migrations = [
  require('./001_qualitaet'),
  require('./002_schichtberichte'),
  require('./003_maschinen'),
  require('./004_material'),
  require('./005_benachrichtigungen_und_qm_plus'),
  require('./006_welle_a_erweiterungen')
];

async function runMigrations(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrationen (
      version VARCHAR(100) PRIMARY KEY,
      beschreibung TEXT,
      ausgefuehrt_am TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  const appliedRes = await pool.query('SELECT version FROM schema_migrationen');
  const applied = new Set(appliedRes.rows.map(r => r.version));

  for (const migration of migrations) {
    if (applied.has(migration.version)) continue;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await migration.up(client);
      await client.query(
        'INSERT INTO schema_migrationen (version, beschreibung) VALUES ($1, $2)',
        [migration.version, migration.beschreibung || '']
      );
      await client.query('COMMIT');
      console.log(`Migration angewendet: ${migration.version}`);
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      console.error(`Migration fehlgeschlagen (${migration.version}):`, err.message);
      throw err;
    } finally {
      client.release();
    }
  }
}

module.exports = { runMigrations };
