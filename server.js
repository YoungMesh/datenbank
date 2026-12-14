// ============================================================================
// BECKER SOLINGEN – BACKEND API (Node.js + Express + PostgreSQL)
// Inklusive automatischem Datenbank-Setup beim ersten Start auf Render
// ============================================================================
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const express = require('express');
const cors = require('cors');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// 1. Datenbankverbindung (Render benötigt SSL für interne/externe Verbindungen)
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL && !process.env.DATABASE_URL.includes('localhost')
    ? { rejectUnauthorized: false }
    : false
});

const JWT_SECRET = process.env.JWT_SECRET || 'BeckerSolingenPortal2026!';

// Automatisches Initialisieren der Tabellen beim Serverstart, falls noch leer
async function initDatabase() {
  if (!process.env.DATABASE_URL) {
    console.warn('WARNUNG: DATABASE_URL ist nicht gesetzt!');
    return;
  }
  try {
    const check = await pool.query("SELECT to_regclass('public.mitarbeiter') AS tabelle;");
    if (!check.rows[0].tabelle) {
      console.log('Datenbank ist noch leer – spiele becker_solingen_postgres.sql ein...');
      const sqlPath = path.join(__dirname, 'becker_solingen_postgres.sql');
      const sql = fs.readFileSync(sqlPath, 'utf8');
      await pool.query(sql);

      // Echtes Passwort "Becker2026!" für die 5 Test-Mitarbeiter setzen
      const hash = await bcrypt.hash('Becker2026!', 12);
      await pool.query('UPDATE mitarbeiter SET passwort_hash = $1', [hash]);
      console.log('Tabellen & 5 Demo-Mitarbeiter erfolgreich angelegt (Start-Passwort: Becker2026!)');
    } else {
      console.log('Datenbank-Tabellen sind bereits vorhanden.');
    }
  } catch (err) {
    console.error('Fehler bei der Datenbank-Initialisierung:', err.message);
  }
}

// Middleware: Prüft bei jedem Aufruf, ob der Mitarbeiter eingeloggt ist
function authMiddleware(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Nicht angemeldet' });
  }
  try {
    const token = authHeader.split(' ')[1];
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Sitzung abgelaufen oder ungültig' });
  }
}

// 2. LOGIN-ROUTE (Prüft E-Mail + Passwort gegen Tabelle "mitarbeiter")
app.post('/api/login', async (req, res) => {
  const { email, passwort } = req.body;
  try {
    const result = await pool.query(
      `SELECT m.id, m.personalnummer, m.vorname, m.nachname, m.email,
              m.passwort_hash, m.rolle, a.name AS abteilung
       FROM mitarbeiter m
       LEFT JOIN abteilungen a ON m.abteilung_id = a.id
       WHERE LOWER(m.email) = LOWER($1) AND m.aktiv = TRUE`,
      [email]
    );

    const user = result.rows[0];
    if (!user) {
      return res.status(401).json({ error: 'E-Mail oder Passwort falsch' });
    }

    const passwortOk = await bcrypt.compare(passwort, user.passwort_hash);
    if (!passwortOk) {
      return res.status(401).json({ error: 'E-Mail oder Passwort falsch' });
    }

    await pool.query('UPDATE mitarbeiter SET letzter_login = NOW() WHERE id = $1', [user.id]);

    const token = jwt.sign(
      { id: user.id, rolle: user.rolle, name: `${user.vorname} ${user.nachname}` },
      JWT_SECRET,
      { expiresIn: '12h' }
    );

    delete user.passwort_hash;
    res.json({ token, user });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Serverfehler beim Login' });
  }
});

// 3. NEUREGISTRIERUNG EINES MITARBEITERS
app.post('/api/register', async (req, res) => {
  const { vorname, nachname, email, passwort, rolle, abteilung_id } = req.body;
  if (!vorname || !nachname || !email || !passwort) {
    return res.status(400).json({ error: 'Bitte alle Pflichtfelder ausfüllen' });
  }
  try {
    const hash = await bcrypt.hash(passwort, 12);
    const pnr = 'BS-' + Math.floor(3000 + Math.random() * 6999);
    const sicherRolle = rolle === 'vorgesetzter' ? 'vorgesetzter' : 'mitarbeiter';

    const insert = await pool.query(
      `INSERT INTO mitarbeiter (personalnummer, vorname, nachname, email, passwort_hash, rolle, abteilung_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id, personalnummer, vorname, nachname, email, rolle`,
      [pnr, vorname.trim(), nachname.trim(), email.trim(), hash, sicherRolle, abteilung_id || null]
    );

    const user = insert.rows[0];
    const token = jwt.sign(
      { id: user.id, rolle: user.rolle, name: `${user.vorname} ${user.nachname}` },
      JWT_SECRET,
      { expiresIn: '12h' }
    );
    res.status(201).json({ token, user });
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({ error: 'Diese E-Mail-Adresse ist bereits registriert' });
    }
    console.error(err);
    res.status(500).json({ error: 'Registrierung fehlgeschlagen' });
  }
});

// 4. ALLE AKTIVEN MITARBEITER & ABTEILUNGEN LADEN
app.get('/api/mitarbeiter', authMiddleware, async (req, res) => {
  const result = await pool.query(
    `SELECT m.id, m.vorname, m.nachname, m.email, m.rolle, a.name AS abteilung
     FROM mitarbeiter m
     LEFT JOIN abteilungen a ON m.abteilung_id = a.id
     WHERE m.aktiv = TRUE
     ORDER BY m.nachname ASC`
  );
  res.json(result.rows);
});

app.get('/api/abteilungen', async (req, res) => {
  const result = await pool.query('SELECT id, name, kuerzel FROM abteilungen ORDER BY name ASC');
  res.json(result.rows);
});

// 5. AUFGABEN LADEN (Nutzt direkt unsere Datenbank-View v_aufgaben_uebersicht)
app.get('/api/aufgaben', authMiddleware, async (req, res) => {
  try {
    let query = 'SELECT * FROM v_aufgaben_uebersicht';
    let params = [];

    if (req.user.rolle !== 'vorgesetzter') {
      query += ' WHERE empfaenger_id = $1';
      params.push(req.user.id);
    }
    query += ' ORDER BY erteilt_am DESC';

    const result = await pool.query(query, params);
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Aufgaben konnten nicht geladen werden' });
  }
});

// 6. NEUE AUFGABE ERSTELLEN (Selbst festgelegt oder vom Vorgesetzten erteilt)
app.post('/api/aufgaben', authMiddleware, async (req, res) => {
  const { titel, beschreibung, prioritaet, zugewiesen_an_id, faellig_am } = req.body;

  const zielMitarbeiterId =
    req.user.rolle === 'vorgesetzter' && zugewiesen_an_id
      ? Number(zugewiesen_an_id)
      : req.user.id;

  try {
    const insert = await pool.query(
      `INSERT INTO aufgaben (titel, beschreibung, prioritaet, zugewiesen_an_id, erteilt_von_id, faellig_am)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id`,
      [titel, beschreibung || null, prioritaet || 'mittel', zielMitarbeiterId, req.user.id, faellig_am || null]
    );

    const viewResult = await pool.query(
      'SELECT * FROM v_aufgaben_uebersicht WHERE id = $1',
      [insert.rows[0].id]
    );
    res.status(201).json(viewResult.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Aufgabe konnte nicht gespeichert werden' });
  }
});

// 7. STATUS ÄNDERN (z. B. auf "erledigt" setzen -> Trigger setzt erledigt_am)
app.patch('/api/aufgaben/:id/status', authMiddleware, async (req, res) => {
  const { status } = req.body;
  const aufgabeId = Number(req.params.id);

  try {
    const result = await pool.query(
      `UPDATE aufgaben
       SET status = $1
       WHERE id = $2 AND (zugewiesen_an_id = $3 OR $4 = 'vorgesetzter')
       RETURNING id`,
      [status, aufgabeId, req.user.id, req.user.rolle]
    );

    if (result.rowCount === 0) {
      return res.status(403).json({ error: 'Keine Berechtigung oder Aufgabe nicht gefunden' });
    }

    const updated = await pool.query('SELECT * FROM v_aufgaben_uebersicht WHERE id = $1', [aufgabeId]);
    res.json(updated.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Status konnte nicht aktualisiert werden' });
  }
});

// 8. AUFGABE LÖSCHEN (Mitarbeiter dürfen Fremdaufträge vom Vorgesetzten nicht löschen)
app.delete('/api/aufgaben/:id', authMiddleware, async (req, res) => {
  const aufgabeId = Number(req.params.id);
  try {
    const result = await pool.query(
      `DELETE FROM aufgaben
       WHERE id = $1
         AND (
           $2 = 'vorgesetzter'
           OR (zugewiesen_an_id = $3 AND erteilt_von_id = $3)
         )`,
      [aufgabeId, req.user.rolle, req.user.id]
    );

    if (result.rowCount === 0) {
      return res.status(403).json({ error: 'Aufgaben vom Vorgesetzten können nicht gelöscht werden' });
    }
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Löschen fehlgeschlagen' });
  }
});

const PORT = process.env.PORT || 3000;
initDatabase().then(() => {
  app.listen(PORT, () => {
    console.log(`Becker Solingen Aufgaben-Server läuft auf Port ${PORT}`);
  });
});
