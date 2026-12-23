// ============================================================================
// BECKER SOLINGEN – BACKEND API (Node.js + Express + PostgreSQL)
// Inkl. DB-Setup, 24h-Archiv, E-Mail-Versand & Mehrfach-Zuweisung mit Duplikat-Schutz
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

// Hilfsfunktion: E-Mail-Benachrichtigung über Resend senden (mit 8s-Timeout)
async function sendTaskEmail({ to, empfaengerName, auftraggeberName, titel, beschreibung, prioritaet, faellig_am }) {
  if (!process.env.RESEND_API_KEY || !to) return;

  const frist = faellig_am ? new Date(faellig_am).toLocaleDateString('de-DE') : 'Keine Frist';

  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      signal: AbortSignal.timeout(8000),
      headers: {
        'Authorization': `Bearer ${process.env.RESEND_API_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from: 'Becker Solingen Portal <onboarding@resend.dev>',
        to: [to],
        subject: `Neue Aufgabe: ${titel}`,
        html: `
          <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Arial, sans-serif; color: #1d1d1f; line-height: 1.5;">
            <h2 style="margin-bottom: 8px;">Neue Aufgabe erhalten</h2>
            <p>Hallo ${empfaengerName},</p>
            <p><strong>${auftraggeberName}</strong> hat dir im Becker Solingen Aufgabenportal eine Aufgabe zugewiesen:</p>
            <div style="background: #f5f5f7; border: 1px solid #e5e5ea; border-radius: 12px; padding: 16px; margin: 16px 0;">
              <p style="margin: 0 0 6px;"><strong>Titel:</strong> ${titel}</p>
              <p style="margin: 0 0 6px;"><strong>Priorität:</strong> ${prioritaet}</p>
              <p style="margin: 0 0 6px;"><strong>Fällig bis:</strong> ${frist}</p>
              ${beschreibung ? `<div style="margin: 8px 0 0;"><strong>Details:</strong><br/>${beschreibung}</div>` : ''}
            </div>
            <p>
              <a href="https://datenbank-vuzp.onrender.com" style="display:inline-block;padding:10px 18px;background:#0071e3;color:#ffffff;text-decoration:none;border-radius:999px;font-weight:600;">
                Zum Aufgabenportal
              </a>
            </p>
          </div>
        `
      })
    });

    if (!res.ok) {
      console.error('E-Mail konnte nicht gesendet werden:', await res.text());
    }
  } catch (err) {
    console.error('E-Mail-Fehler:', err.message);
  }
}

// Hilfsfunktion: E-Mails nicht-blockierend im Hintergrund versenden
function dispatchTaskEmailsAsync(targetIds, payload) {
  const uniqueIds = [...new Set(targetIds.map(Number).filter(n => Number.isInteger(n) && n > 0))];
  if (uniqueIds.length === 0 || !process.env.RESEND_API_KEY) return;

  pool.query(
    'SELECT id, vorname, email FROM mitarbeiter WHERE id = ANY($1::int[])',
    [uniqueIds]
  ).then(empfaengerRes => {
    return Promise.allSettled(
      empfaengerRes.rows.map(emp =>
        sendTaskEmail({
          to: emp.email,
          empfaengerName: emp.vorname,
          ...payload
        })
      )
    );
  }).catch(err => {
    console.error('E-Mail-Abfrage-Fehler:', err.message);
  });
}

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

// 2. LOGIN-ROUTE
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
  try {
    const result = await pool.query(
      `SELECT m.id, m.vorname, m.nachname, m.email, m.rolle, a.name AS abteilung
       FROM mitarbeiter m
       LEFT JOIN abteilungen a ON m.abteilung_id = a.id
       WHERE m.aktiv = TRUE
       ORDER BY m.nachname ASC`
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Mitarbeiter konnten nicht geladen werden' });
  }
});

app.get('/api/abteilungen', async (req, res) => {
  try {
    const result = await pool.query('SELECT id, name, kuerzel FROM abteilungen ORDER BY name ASC');
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Abteilungen konnten nicht geladen werden' });
  }
});

// 5. AUFGABEN LADEN (Inkl. 24h-Ausblendung erledigter Aufgaben für Mitarbeiter)
app.get('/api/aufgaben', authMiddleware, async (req, res) => {
  try {
    let query = 'SELECT * FROM v_aufgaben_uebersicht';
    let params = [];

    if (req.user.rolle !== 'vorgesetzter') {
      query += `
        WHERE empfaenger_id = $1
          AND (
            status != 'erledigt'
            OR erledigt_am IS NULL
            OR erledigt_am >= NOW() - INTERVAL '24 hours'
          )
      `;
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

// 6. NEUE AUFGABE ERSTELLEN (Unterstützt 1 oder mehrere Mitarbeiter gleichzeitig)
app.post('/api/aufgaben', authMiddleware, async (req, res) => {
  const { titel, beschreibung, prioritaet, zugewiesen_an_id, zugewiesen_an_ids, faellig_am } = req.body;

  if (!titel || !titel.trim()) {
    return res.status(400).json({ error: 'Bitte einen Aufgabentitel eingeben' });
  }

  let zielIds = [Number(req.user.id)];
  if (req.user.rolle === 'vorgesetzter') {
    const rawList = Array.isArray(zugewiesen_an_ids) && zugewiesen_an_ids.length > 0
      ? zugewiesen_an_ids
      : (zugewiesen_an_id ? [zugewiesen_an_id] : [req.user.id]);
    zielIds = [...new Set(rawList.map(Number).filter(n => Number.isInteger(n) && n > 0))];
  }

  if (zielIds.length === 0) {
    return res.status(400).json({ error: 'Bitte mindestens einen Mitarbeiter auswählen' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const createdIds = [];

    for (const empId of zielIds) {
      const insert = await client.query(
        `INSERT INTO aufgaben (titel, beschreibung, prioritaet, zugewiesen_an_id, erteilt_von_id, faellig_am)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id`,
        [titel.trim(), beschreibung || null, prioritaet || 'mittel', empId, req.user.id, faellig_am || null]
      );
      createdIds.push(insert.rows[0].id);
    }

    await client.query('COMMIT');

    const emailTargetIds = zielIds.filter(id => id !== Number(req.user.id));
    dispatchTaskEmailsAsync(emailTargetIds, {
      auftraggeberName: req.user.name,
      titel: titel.trim(),
      beschreibung,
      prioritaet: prioritaet || 'mittel',
      faellig_am
    });

    const viewResult = await pool.query(
      'SELECT * FROM v_aufgaben_uebersicht WHERE id = ANY($1::int[]) ORDER BY id ASC',
      [createdIds]
    );
    res.status(201).json(viewResult.rows);
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    console.error(err);
    res.status(500).json({ error: 'Aufgabe konnte nicht gespeichert werden' });
  } finally {
    client.release();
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

// 7b. AUFGABE NACHTRÄGLICH NEU ZUWEISEN / AN MEHRERE WEITERGEBEN (nur Vorgesetzte)
app.patch('/api/aufgaben/:id/zuweisen', authMiddleware, async (req, res) => {
  if (req.user.rolle !== 'vorgesetzter') {
    return res.status(403).json({ error: 'Nur Vorgesetzte dürfen Aufgaben neu zuweisen' });
  }

  const aufgabeId = Number(req.params.id);
  const rawList = Array.isArray(req.body.zugewiesen_an_ids)
    ? req.body.zugewiesen_an_ids
    : (req.body.zugewiesen_an_id ? [req.body.zugewiesen_an_id] : []);
  const zielIds = [...new Set(rawList.map(Number).filter(n => Number.isInteger(n) && n > 0))];

  if (zielIds.length === 0) {
    return res.status(400).json({ error: 'Bitte mindestens einen Mitarbeiter auswählen' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const existingRes = await client.query(
      `SELECT id, titel, beschreibung, prioritaet, faellig_am, zugewiesen_an_id
       FROM aufgaben
       WHERE id = $1`,
      [aufgabeId]
    );

    if (existingRes.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Aufgabe nicht gefunden' });
    }

    const aufgabe = existingRes.rows[0];
    const currentAssigneeId = Number(aufgabe.zugewiesen_an_id);
    const notifyIds = [];
    const affectedIds = [aufgabeId];
    const createdForIds = [];
    const skippedExistingIds = [];
    let transferredToId = null;
    let extraIds;

    if (zielIds.includes(currentAssigneeId)) {
      // Bisheriger Empfänger bleibt -> Kopien nur für zusätzlich gewählte Personen erstellen
      extraIds = zielIds.filter(id => id !== currentAssigneeId);
    } else {
      // Bisheriger Empfänger abgewählt -> bestehende Aufgabe übertragen, Rest als Kopien
      const newMainId = zielIds[0];
      extraIds = zielIds.slice(1);
      await client.query(
        'UPDATE aufgaben SET zugewiesen_an_id = $1 WHERE id = $2',
        [newMainId, aufgabeId]
      );
      transferredToId = newMainId;
      notifyIds.push(newMainId);
    }

    for (const empId of extraIds) {
      // Verhindert versehentliche Duplikate, falls dieselbe offene Aufgabe bereits dort liegt
      const dupCheck = await client.query(
        `SELECT id FROM aufgaben
         WHERE zugewiesen_an_id = $1
           AND titel = $2
           AND COALESCE(beschreibung, '') = COALESCE($3, '')
           AND erteilt_von_id = $4
           AND status != 'erledigt'
         LIMIT 1`,
        [empId, aufgabe.titel, aufgabe.beschreibung, req.user.id]
      );

      if (dupCheck.rowCount > 0) {
        skippedExistingIds.push(empId);
        continue;
      }

      const insert = await client.query(
        `INSERT INTO aufgaben (titel, beschreibung, prioritaet, zugewiesen_an_id, erteilt_von_id, faellig_am)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id`,
        [aufgabe.titel, aufgabe.beschreibung, aufgabe.prioritaet, empId, req.user.id, aufgabe.faellig_am]
      );
      affectedIds.push(insert.rows[0].id);
      createdForIds.push(empId);
      notifyIds.push(empId);
    }

    await client.query('COMMIT');

    const emailTargetIds = notifyIds.filter(id => id !== Number(req.user.id));
    dispatchTaskEmailsAsync(emailTargetIds, {
      auftraggeberName: req.user.name,
      titel: aufgabe.titel,
      beschreibung: aufgabe.beschreibung,
      prioritaet: aufgabe.prioritaet,
      faellig_am: aufgabe.faellig_am
    });

    const updated = await pool.query(
      'SELECT * FROM v_aufgaben_uebersicht WHERE id = ANY($1::int[]) ORDER BY id ASC',
      [affectedIds]
    );
    res.json({
      tasks: updated.rows,
      transferred_to_id: transferredToId,
      created_for_ids: createdForIds,
      skipped_existing_ids: skippedExistingIds
    });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    console.error(err);
    res.status(500).json({ error: 'Zuweisung konnte nicht geändert werden' });
  } finally {
    client.release();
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
