// ============================================================================
// BECKER SOLINGEN – BACKEND API (Node.js + Express + PostgreSQL)
// Verbindet index.html (Frontend) sicher mit becker_solingen_postgres.sql
// ============================================================================
require('dotenv').config();
const express = require('express');
const cors = require('cors');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static('public')); // Hier liegt eure index.html

// 1. Datenbankverbindung (Zugangsdaten aus .env)
const pool = new Pool({
  connectionString: process.env.DATABASE_URL, // z.B. postgres://user:passwort@localhost:5432/becker_solingen
});

const JWT_SECRET = process.env.JWT_SECRET || 'bitte-in-env-durch-sicheren-schluessel-ersetzen';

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

// 3. ALLE AKTIVEN MITARBEITER LADEN (Für Zuweisungs-Dropdown der Vorgesetzten)
app.get('/api/mitarbeiter', authMiddleware, async (req, res) => {
  const result = await pool.query(
    `SELECT m.id, m.vorname, m.nachname, m.rolle, a.name AS abteilung
     FROM mitarbeiter m
     LEFT JOIN abteilungen a ON m.abteilung_id = a.id
     WHERE m.aktiv = TRUE
     ORDER BY m.nachname ASC`
  );
  res.json(result.rows);
});

// 4. AUFGABEN LADEN (Nutzt direkt unsere Datenbank-View v_aufgaben_uebersicht)
app.get('/api/aufgaben', authMiddleware, async (req, res) => {
  try {
    let query = 'SELECT * FROM v_aufgaben_uebersicht';
    let params = [];

    // Normale Mitarbeiter sehen nur ihre eigenen Aufgaben; Vorgesetzte sehen alle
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

// 5. NEUE AUFGABE ERSTELLEN (Selbst festgelegt oder vom Vorgesetzten erteilt)
app.post('/api/aufgaben', authMiddleware, async (req, res) => {
  const { titel, beschreibung, prioritaet, zugewiesen_an_id, faellig_am } = req.body;

  // Sicherheitsregel: Nur Vorgesetzte dürfen Aufgaben an andere Mitarbeiter erteilen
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

// 6. STATUS ÄNDERN (z. B. auf "erledigt" setzen -> Trigger setzt erledigt_am)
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

// 7. AUFGABE LÖSCHEN (Mitarbeiter dürfen Fremdaufträge vom Vorgesetzten nicht löschen)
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
app.listen(PORT, () => {
  console.log(`Becker Solingen Aufgaben-Server läuft auf http://localhost:${PORT}`);
});
