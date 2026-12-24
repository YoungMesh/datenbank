// Setzt das Passwort eines Kontos neu und meldet alle Sitzungen ab.
// Aufruf:  DATABASE_URL=... NEUES_PASSWORT=... node scripts/passwort-setzen.js name@firma.de
// Vorher muss der neue Server einmal gestartet worden sein (Migration).
require('dotenv').config();
const bcrypt = require('bcrypt');
const { Pool } = require('pg');

(async () => {
  const email = process.argv[2];
  const passwort = process.env.NEUES_PASSWORT || '';
  const url = process.env.DATABASE_URL;
  if (!email || !url || passwort.length < 12 || passwort.length > 128 || passwort === 'Becker2026!') {
    console.error('Benötigt: E-Mail als Argument, DATABASE_URL und NEUES_PASSWORT (mindestens 12 Zeichen).');
    process.exit(1);
  }
  const pool = new Pool({
    connectionString: url,
    ssl: url.includes('localhost') ? false : { rejectUnauthorized: process.env.DB_SSL_VERIFY === 'true' }
  });
  try {
    const res = await pool.query(
      `UPDATE mitarbeiter SET passwort_hash = $1, token_version = token_version + 1
       WHERE LOWER(email) = LOWER($2)`,
      [await bcrypt.hash(passwort, 12), email]
    );
    console.log(res.rowCount ? `Passwort für ${email} geändert.` : 'Kein Konto mit dieser E-Mail gefunden.');
    process.exitCode = res.rowCount ? 0 : 1;
  } finally {
    await pool.end();
  }
})().catch(err => { console.error(err.message); process.exit(1); });
