// ============================================================================
// BECKER SOLINGEN – BACKEND API (Node.js + Express + PostgreSQL)
// Inkl. automatischem DB-Setup, 24h-Archiv, E-Mail-Versand & nachträgl. Zuweisung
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

// Hilfsfunktion: E-Mail-Benachrichtigung über Resend senden
async function sendTaskEmail({ to, empfaengerName, auftraggeberName, titel, beschreibung, prioritaet, faellig_am }) {
  if (!process.env.RESEND_API_KEY || !to) return;

  const frist = faellig_am ? new Date(faellig_am).toLocaleDateString('de-DE') : 'Keine Frist';

  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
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
              <p style="margin: 0 0 6px;"><strong>Fällig bis:</strong> ${frist}</p>${beschreibung ? `<div style="margin: 8px 0 0;"><strong>Details:</strong><br/>${beschreibung}</div>` : ''}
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
      { id: user.id, rolle: user.rolle, name: `${user.vorname}${user.nachname}` },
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
      { id: user.id, rolle: user.rolle, name: `${user.vorname}${user.nachname}` },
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

// 6. NEUE AUFGABE ERSTELLEN (Inkl. automatischem E-Mail-Versand)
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

    if (zielMitarbeiterId !== Number(req.user.id)) {
      const empfaengerRes = await pool.query(
        'SELECT vorname, email FROM mitarbeiter WHERE id = $1',
        [zielMitarbeiterId]
      );
      if (empfaengerRes.rows.length > 0) {
        await sendTaskEmail({
          to: empfaengerRes.rows[0].email,
          empfaengerName: empfaengerRes.rows[0].vorname,
          auftraggeberName: req.user.name,
          titel,
          beschreibung,
          prioritaet: prioritaet || 'mittel',
          faellig_am
        });
      }
    }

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

// 7b. AUFGABE NACHTRÄGLICH NEU ZUWEISEN (nur für Vorgesetzte)
app.patch('/api/aufgaben/:id/zuweisen', authMiddleware, async (req, res) => {
  if (req.user.rolle !== 'vorgesetzter') {
    return res.status(403).json({ error: 'Nur Vorgesetzte dürfen Aufgaben neu zuweisen' });
  }

  const aufgabeId = Number(req.params.id);
  const zielMitarbeiterId = Number(req.body.zugewiesen_an_id);

  try {
    const result = await pool.query(
      `UPDATE aufgaben
       SET zugewiesen_an_id = $1
       WHERE id = $2
       RETURNING id, titel, beschreibung, prioritaet, faellig_am`,
      [zielMitarbeiterId, aufgabeId]
    );

    if (result.rowCount === 0) {
      return res.status(404).json({ error: 'Aufgabe nicht gefunden' });
    }

    if (zielMitarbeiterId !== Number(req.user.id)) {
      const empfaengerRes = await pool.query(
        'SELECT vorname, email FROM mitarbeiter WHERE id = $1',
        [zielMitarbeiterId]
      );
      if (empfaengerRes.rows.length > 0) {
        const aufgabe = result.rows[0];
        await sendTaskEmail({
          to: empfaengerRes.rows[0].email,
          empfaengerName: empfaengerRes.rows[0].vorname,
          auftraggeberName: req.user.name,
          titel: aufgabe.titel,
          beschreibung: aufgabe.beschreibung,
          prioritaet: aufgabe.prioritaet,
          faellig_am: aufgabe.faellig_am
        });
      }
    }

    const updated = await pool.query('SELECT * FROM v_aufgaben_uebersicht WHERE id = $1', [aufgabeId]);
    res.json(updated.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Zuweisung konnte nicht geändert werden' });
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
    console.log(`Becker Solingen Aufgaben-Server läuft auf Port ${PORT}`); }); }); ```  ---  ### 2. **`public/index.html`** (im Ordner `public/` komplett ersetzen)  ```html <!DOCTYPE html> <html lang="de"> <head> <meta charset="UTF-8" /> <meta name="viewport" content="width=device-width, initial-scale=1.0" /> <meta name="theme-color" content="#f5f5f7" /> <title>Becker Solingen – Aufgabenportal</title> <script src="https://cdn.tailwindcss.com"></script> <link rel="stylesheet" href="custom.css" /> <script> tailwind.config = { theme: { extend: { colors: { cream: '#FBF8F3', sand: '#F2EDE4', sandBorder: '#E3DACB', ink: '#1D1B18', muted: '#58524B', subtle: '#8A8276', bronze: '#9C6B2E', bronzeDark: '#7A5322', sage: '#4F6B4E' }, fontFamily: { serif: ['Fraunces', 'Georgia', 'serif'], sans: ['-apple-system', 'BlinkMacSystemFont', 'SF Pro Text', 'system-ui', 'sans-serif'] } } } }; </script> </head> <body class="min-h-screen antialiased">  <!-- ================= LOGIN / REGISTRIERUNG ================= --> <div id="authScreen" class="min-h-screen flex items-center justify-center p-4 sm:p-8"> <div class="w-full max-w-4xl grid md:grid-cols-5 bg-white border border-sandBorder rounded-2xl shadow-xl overflow-hidden">  <!-- Linke Marken-Spalte --> <div class="md:col-span-2 bg-ink text-cream p-7 sm:p-8 flex flex-col justify-between"> <div> <span class="inline-block text-[11px] font-semibold tracking-widest uppercase px-3 py-1 rounded-full bg-bronze/25 text-[#E4B87E] border border-bronze/40"> Seit 1930 · Solingen </span> <h1 class="font-serif text-2xl sm:text-3xl font-medium mt-4 leading-tight"> Becker Solingen<br/><span class="italic text-[#D8A86B]">Aufgabenportal</span> </h1> <p class="text-sm text-[#CFC8BC] mt-3 leading-relaxed"> Zentrale Aufgabensteuerung für Produktion, Galvanik, Qualitätsmanagement &amp; Vertrieb. </p> </div>  <div class="mt-8 pt-6 border-t border-white/10"> <p class="text-xs text-[#A1A1A6] leading-relaxed"> Bitte melden Sie sich mit Ihrer geschäftlichen E-Mail-Adresse an oder legen Sie ein neues Mitarbeiterkonto an. </p> </div> </div>  <!-- Rechte Formular-Spalte --> <div class="md:col-span-3 p-7 sm:p-10 bg-cream flex flex-col justify-center"> <div class="flex gap-2 p-1 bg-sand rounded-xl border border-sandBorder w-fit mb-6"> <button id="tabLoginBtn" type="button" onclick="switchAuthTab('login')" class="px-4 py-2 rounded-lg text-sm font-semibold bg-white text-ink shadow-sm"> Anmelden </button> <button id="tabRegisterBtn" type="button" onclick="switchAuthTab('register')" class="px-4 py-2 rounded-lg text-sm font-medium text-muted hover:text-ink"> Neuer Mitarbeiter </button> </div>  <div id="authError" class="hidden mb-4 p-3 rounded-xl bg-red-50 border border-red-200 text-red-700 text-sm"></div>  <!-- Login Form --> <form id="loginForm" onsubmit="handleLogin(event)" class="space-y-4"> <div> <label class="block text-xs font-semibold uppercase tracking-wider text-muted mb-1.5">Geschäftliche E-Mail</label> <input id="loginEmail" type="email" required autocomplete="email" placeholder="name@becker-solingen.de" class="w-full px-4 py-3 rounded-xl bg-white border border-sandBorder focus:outline-none focus:border-bronze text-sm" /> </div> <div> <label class="block text-xs font-semibold uppercase tracking-wider text-muted mb-1.5">Passwort</label> <input id="loginPassword" type="password" required autocomplete="current-password" placeholder="••••••••" class="w-full px-4 py-3 rounded-xl bg-white border border-sandBorder focus:outline-none focus:border-bronze text-sm" /> </div> <button type="submit" class="w-full py-3.5 rounded-xl bg-bronze hover:bg-bronzeDark text-cream font-semibold text-sm transition shadow-md"> Ins Aufgabenportal einloggen → </button> </form>  <!-- Register Form --> <form id="registerForm" onsubmit="handleRegister(event)" class="hidden space-y-3.5"> <div class="grid grid-cols-2 gap-3"> <div> <label class="block text-xs font-semibold text-muted mb-1">Vorname</label> <input id="regVorname" type="text" required class="w-full px-3.5 py-2.5 rounded-xl bg-white border border-sandBorder text-sm" /> </div> <div> <label class="block text-xs font-semibold text-muted mb-1">Nachname</label> <input id="regNachname" type="text" required class="w-full px-3.5 py-2.5 rounded-xl bg-white border border-sandBorder text-sm" /> </div> </div> <div> <label class="block text-xs font-semibold text-muted mb-1">E-Mail</label> <input id="regEmail" type="email" required placeholder="vorname.nachname@becker-solingen.de" class="w-full px-3.5 py-2.5 rounded-xl bg-white border border-sandBorder text-sm" /> </div> <div class="grid grid-cols-2 gap-3"> <div> <label class="block text-xs font-semibold text-muted mb-1">Rolle</label> <select id="regRolle" class="w-full px-3.5 py-2.5 rounded-xl bg-white border border-sandBorder text-sm"> <option value="mitarbeiter">Mitarbeiter/in</option> <option value="vorgesetzter">Vorgesetzte/r</option> </select> </div> <div> <label class="block text-xs font-semibold text-muted mb-1">Abteilung</label> <select id="regAbteilung" class="w-full px-3.5 py-2.5 rounded-xl bg-white border border-sandBorder text-sm"></select> </div> </div> <div> <label class="block text-xs font-semibold text-muted mb-1">Passwort vergeben</label> <input id="regPassword" type="password" required minlength="6" placeholder="Mindestens 6 Zeichen" class="w-full px-3.5 py-2.5 rounded-xl bg-white border border-sandBorder text-sm" /> </div> <button type="submit" class="w-full py-3 rounded-xl bg-bronze hover:bg-bronzeDark text-cream font-semibold text-sm transition"> Konto anlegen &amp; starten → </button> </form> </div> </div> </div>  <!-- ================= HAUPTANWENDUNG ================= --> <div id="appScreen" class="hidden min-h-screen flex flex-col"> <!-- Top Header --> <header class="sticky top-0 z-30 bg-cream/90 backdrop-blur-md border-b border-sandBorder"> <div class="max-w-6xl mx-auto px-4 sm:px-8 py-3.5 flex items-center justify-between gap-4"> <div class="flex items-center gap-3"> <span class="font-serif text-lg sm:text-xl font-semibold tracking-wide">BECKER SOLINGEN</span> </div>  <div class="flex items-center gap-3"> <div class="text-right"> <div id="currentUserName" class="text-sm font-semibold text-ink"></div> <div id="currentUserMeta" class="text-xs text-muted"></div> </div> <button type="button" onclick="logout()" class="px-3.5 py-2 rounded-xl border border-sandBorder bg-sand hover:bg-ink hover:text-cream text-xs font-semibold transition"> Abmelden </button> </div> </div> </header>  <main class="max-w-6xl w-full mx-auto px-4 sm:px-8 py-8 flex-1"> <!-- KPI-Leiste --> <div class="grid grid-cols-2 lg:grid-cols-4 gap-4 mb-8"> <div class="bg-white border border-sandBorder rounded-2xl p-4 sm:p-5"> <div class="text-xs font-semibold uppercase tracking-wider text-subtle">Gesamt</div> <div id="kpiTotal" class="font-serif text-3xl font-medium mt-1">0</div> </div> <div class="bg-white border border-sandBorder rounded-2xl p-4 sm:p-5"> <div class="text-xs font-semibold uppercase tracking-wider text-subtle">Offen / In Arbeit</div> <div id="kpiOpen" class="font-serif text-3xl font-medium text-bronze mt-1">0</div> </div> <div class="bg-white border border-sandBorder rounded-2xl p-4 sm:p-5"> <div class="text-xs font-semibold uppercase tracking-wider text-subtle">Vom Vorgesetzten</div> <div id="kpiAssigned" class="font-serif text-3xl font-medium text-ink mt-1">0</div> </div> <div class="bg-white border border-sandBorder rounded-2xl p-4 sm:p-5"> <div class="text-xs font-semibold uppercase tracking-wider text-subtle">Erledigt</div> <div id="kpiDone" class="font-serif text-3xl font-medium text-sage mt-1">0</div> </div> </div>  <div class="grid lg:grid-cols-3 gap-8 items-start"> <!-- Neue Aufgabe Formular --> <div class="bg-sand/70 border border-sandBorder rounded-2xl p-6"> <h2 class="font-serif text-xl font-medium mb-1">Neue Aufgabe</h2> <p id="taskFormHint" class="text-xs text-muted mb-5">Eigene Aufgabe festlegen</p>  <form onsubmit="handleCreateTask(event)" class="space-y-4"> <div> <label class="block text-xs font-semibold text-muted mb-1">Aufgabentitel *</label> <input id="taskTitle" type="text" required placeholder="z. B. Charge #420 prüfen" class="w-full px-3.5 py-2.5 rounded-xl bg-white border border-sandBorder text-sm focus:outline-none focus:border-bronze" /> </div>  <div> <label class="block text-xs font-semibold text-muted mb-1">Beschreibung</label> <div class="rich-editor rounded-xl border border-sandBorder bg-white overflow-hidden"> <!-- Formatierungs-Toolbar (Gmail-Stil) --> <div class="rich-toolbar flex flex-wrap items-center gap-1 px-2 py-1.5 bg-[#f5f5f7] border-b border-sandBorder"> <button type="button" onclick="formatDesc('bold')" title="Fett (Strg+B)" class="rich-btn"><b>B</b></button> <button type="button" onclick="formatDesc('italic')" title="Kursiv (Strg+I)" class="rich-btn"><i>I</i></button> <button type="button" onclick="formatDesc('underline')" title="Unterstrichen (Strg+U)" class="rich-btn"><u>U</u></button> <span class="w-px h-4 bg-black/10 mx-1"></span> <button type="button" onclick="formatDesc('insertUnorderedList')" title="Stichpunkte" class="rich-btn">• Liste</button> <button type="button" onclick="formatDesc('insertOrderedList')" title="Nummerierung" class="rich-btn">1. Liste</button> <span class="w-px h-4 bg-black/10 mx-1"></span> <button type="button" onclick="formatDesc('removeFormat')" title="Formatierung entfernen" class="rich-btn text-xs">✕</button> </div> <!-- Editierbares Beschreibungsfeld --> <div id="taskDesc" contenteditable="true" data-placeholder="Details, Stückzahlen oder Hinweise..." class="rich-input px-3.5 py-2.5 text-sm outline-none"></div> </div> </div>  <!-- Nur für Vorgesetzte sichtbar --> <div id="assigneeWrapper" class="hidden"> <label class="block text-xs font-semibold text-bronze mb-1">Zuweisen an Mitarbeiter/in</label> <select id="taskAssignee" class="w-full px-3.5 py-2.5 rounded-xl bg-white border border-bronze/40 text-sm font-medium"></select> </div>  <div class="grid grid-cols-2 gap-3"> <div> <label class="block text-xs font-semibold text-muted mb-1">Priorität</label> <select id="taskPriority" class="w-full px-3.5 py-2.5 rounded-xl bg-white border border-sandBorder text-sm"> <option value="mittel">Mittel</option> <option value="hoch">Hoch</option> <option value="niedrig">Niedrig</option> </select> </div> <div> <label class="block text-xs font-semibold text-muted mb-1">Fällig bis</label> <input id="taskDue" type="date" class="w-full px-3.5 py-2.5 rounded-xl bg-white border border-sandBorder text-sm" /> </div> </div>  <button type="submit" class="w-full py-3 rounded-xl bg-bronze hover:bg-bronzeDark text-cream font-semibold text-sm transition shadow-sm"> Aufgabe speichern </button> </form> </div>  <!-- Aufgabenliste --> <div class="lg:col-span-2 space-y-4"> <div class="flex flex-wrap items-center justify-between gap-3 bg-white border border-sandBorder rounded-2xl p-4"> <div class="flex flex-wrap gap-1.5"> <button type="button" onclick="setFilter('alle')" id="f-alle" class="px-3 py-1.5 rounded-lg text-xs font-semibold bg-ink text-cream">Alle</button> <button type="button" onclick="setFilter('offen')" id="f-offen" class="px-3 py-1.5 rounded-lg text-xs font-medium bg-sand text-muted">Offen</button> <button type="button" onclick="setFilter('vorgesetzter')" id="f-vorgesetzter" class="px-3 py-1.5 rounded-lg text-xs font-medium bg-sand text-muted">Vom Vorgesetzten</button> <button type="button" onclick="setFilter('selbst')" id="f-selbst" class="px-3 py-1.5 rounded-lg text-xs font-medium bg-sand text-muted">Selbst festgelegt</button> <button type="button" onclick="setFilter('erledigt')" id="f-erledigt" class="px-3 py-1.5 rounded-lg text-xs font-medium bg-sand text-muted">Erledigt</button> </div> <button type="button" onclick="loadTasks()" class="text-xs font-semibold text-bronze hover:underline"> ↻ Aktualisieren </button> </div>  <div id="taskList" class="space-y-3"></div> </div> </div> </main> </div>  <script> let currentUser = null; let tasks = []; let currentFilter = 'alle'; let autoRefreshTimer = null; let allMitarbeiter = [];  function getToken() { return sessionStorage.getItem('becker_jwt'); }  async function apiFetch(url, options = {}) { const headers = { 'Content-Type': 'application/json', ...(options.headers \vert{}\vert{} {}) }; const token = getToken(); if (token) headers['Authorization'] = `Bearer ${token}`;

      const res = await fetch(url, { ...options, headers });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (res.status === 401 && token) logout();
        throw new Error(data.error || 'Anfrage fehlgeschlagen');
      }
      return data;
    }

    function switchAuthTab(tab) {
      document.getElementById('authError').classList.add('hidden');
      const isLogin = tab === 'login';
      document.getElementById('loginForm').classList.toggle('hidden', !isLogin);
      document.getElementById('registerForm').classList.toggle('hidden', isLogin);
      document.getElementById('tabLoginBtn').className = isLogin
        ? 'px-4 py-2 rounded-lg text-sm font-semibold bg-white text-ink shadow-sm'
        : 'px-4 py-2 rounded-lg text-sm font-medium text-muted hover:text-ink';
      document.getElementById('tabRegisterBtn').className = !isLogin
        ? 'px-4 py-2 rounded-lg text-sm font-semibold bg-white text-ink shadow-sm'
        : 'px-4 py-2 rounded-lg text-sm font-medium text-muted hover:text-ink';
    }

    function showAuthError(msg) {
      const el = document.getElementById('authError');
      el.textContent = msg;
      el.classList.remove('hidden');
    }

    async function handleLogin(e) {
      e.preventDefault();
      await submitLogin(
        document.getElementById('loginEmail').value,
        document.getElementById('loginPassword').value
      );
    }

    async function submitLogin(email, passwort) {
      try {
        document.getElementById('authError').classList.add('hidden');
        const data = await apiFetch('/api/login', {
          method: 'POST',
          body: JSON.stringify({ email, passwort })
        });
        sessionStorage.setItem('becker_jwt', data.token);
        sessionStorage.setItem('becker_user', JSON.stringify(data.user));
        await enterPortal(data.user);
      } catch (err) {
        showAuthError(err.message);
      }
    }

    async function handleRegister(e) {
      e.preventDefault();
      try {
        document.getElementById('authError').classList.add('hidden');
        const data = await apiFetch('/api/register', {
          method: 'POST',
          body: JSON.stringify({
            vorname: document.getElementById('regVorname').value,
            nachname: document.getElementById('regNachname').value,
            email: document.getElementById('regEmail').value,
            rolle: document.getElementById('regRolle').value,
            abteilung_id: document.getElementById('regAbteilung').value || null,
            passwort: document.getElementById('regPassword').value
          })
        });
        sessionStorage.setItem('becker_jwt', data.token);
        sessionStorage.setItem('becker_user', JSON.stringify(data.user));
        await enterPortal(data.user);
      } catch (err) {
        showAuthError(err.message);
      }
    }

    function logout() {
      if (autoRefreshTimer) {
        clearInterval(autoRefreshTimer);
        autoRefreshTimer = null;
      }
      sessionStorage.removeItem('becker_jwt');
      sessionStorage.removeItem('becker_user');
      currentUser = null;
      allMitarbeiter = [];
      document.getElementById('appScreen').classList.add('hidden');
      document.getElementById('authScreen').classList.remove('hidden');
    }

    async function enterPortal(user) {
      currentUser = user;
      document.getElementById('authScreen').classList.add('hidden');
      document.getElementById('appScreen').classList.remove('hidden');

      const rolleLabel = user.rolle === 'vorgesetzter' ? 'Vorgesetzte/r' : 'Mitarbeiter/in';
      document.getElementById('currentUserName').textContent = `${user.vorname}${user.nachname}`;
      document.getElementById('currentUserMeta').textContent = `${rolleLabel}${user.abteilung ? ' · ' + user.abteilung : ''}`;

      const assigneeWrap = document.getElementById('assigneeWrapper');
      if (user.rolle === 'vorgesetzter') {
        assigneeWrap.classList.remove('hidden');
        document.getElementById('taskFormHint').textContent = 'Aufgabe für sich selbst oder Mitarbeiter erteilen';
        const mitarbeiter = await apiFetch('/api/mitarbeiter');
        allMitarbeiter = mitarbeiter;
        const select = document.getElementById('taskAssignee');
        select.innerHTML = mitarbeiter.map(m =>
          `<option value="${m.id}" ${m.id === user.id ? 'selected' : ''}>
            ${m.vorname} ${m.nachname} (${m.rolle === 'vorgesetzter' ? 'Vorgesetzte/r' : 'Mitarbeiter/in'})
          </option>`
        ).join('');
      } else {
        assigneeWrap.classList.add('hidden');
        allMitarbeiter = [];
        document.getElementById('taskFormHint').textContent = 'Eigene Aufgabe festlegen';
      }

      await loadTasks();

      if (autoRefreshTimer) clearInterval(autoRefreshTimer);
      autoRefreshTimer = setInterval(() => {
        if (currentUser && document.visibilityState === 'visible') {
          loadTasks();
        }
      }, 5000);
    }

    async function loadTasks() {
      tasks = await apiFetch('/api/aufgaben');
      renderTasks();
    }

    function formatDesc(command) {
      const editor = document.getElementById('taskDesc');
      editor.focus();
      document.execCommand(command, false, null);
    }

    async function handleCreateTask(e) {
      e.preventDefault();
      const descEl = document.getElementById('taskDesc');
      const cleanDesc = descEl.innerText.trim() ? descEl.innerHTML : '';

      const payload = {
        titel: document.getElementById('taskTitle').value,
        beschreibung: cleanDesc,
        prioritaet: document.getElementById('taskPriority').value,
        faellig_am: document.getElementById('taskDue').value || null,
        zugewiesen_an_id: currentUser.rolle === 'vorgesetzter'
          ? document.getElementById('taskAssignee').value
          : currentUser.id
      };

      await apiFetch('/api/aufgaben', {
        method: 'POST',
        body: JSON.stringify(payload)
      });

      document.getElementById('taskTitle').value = '';
      descEl.innerHTML = '';
      document.getElementById('taskDue').value = '';
      await loadTasks();
    }

    async function toggleTaskStatus(id, currentStatus) {
      const nextStatus = currentStatus === 'erledigt' ? 'offen' : 'erledigt';
      await apiFetch(`/api/aufgaben/${id}/status`, {
        method: 'PATCH',
        body: JSON.stringify({ status: nextStatus })
      });
      await loadTasks();
    }

    async function reassignTask(id, newAssigneeId) {
      try {
        await apiFetch(`/api/aufgaben/${id}/zuweisen`, { method: 'PATCH', body: JSON.stringify({ zugewiesen_an_id: Number(newAssigneeId) }) }); await loadTasks(); } catch (err) { alert(err.message); } }  async function deleteTask(id) { try { await apiFetch(`/api/aufgaben/${id}`, { method: 'DELETE' });
        await loadTasks();
      } catch (err) {
        alert(err.message);
      }
    }

    function setFilter(f) {
      currentFilter = f;
      ['alle', 'offen', 'vorgesetzter', 'selbst', 'erledigt'].forEach(key => {
        const btn = document.getElementById('f-' + key);
        btn.className = key === f
          ? 'px-3 py-1.5 rounded-lg text-xs font-semibold bg-ink text-cream'
          : 'px-3 py-1.5 rounded-lg text-xs font-medium bg-sand text-muted';
      });
      renderTasks();
    }

    function formatDateTime(iso) {
      if (!iso) return '–';
      const d = new Date(iso);
      return d.toLocaleString('de-DE', {
        day: '2-digit', month: '2-digit', year: 'numeric',
        hour: '2-digit', minute: '2-digit'
      }) + ' Uhr';
    }

    function renderTasks() {
      const visibleTasks = tasks.filter(t => {
        if (currentUser.rolle !== 'vorgesetzter' && t.status === 'erledigt' && t.erledigt_am) {
          const erledigtVorMs = Date.now() - new Date(t.erledigt_am).getTime();
          if (erledigtVorMs > 24 * 60 * 60 * 1000) return false;
        }
        return true;
      });

      document.getElementById('kpiTotal').textContent = visibleTasks.length;
      document.getElementById('kpiOpen').textContent = visibleTasks.filter(t => t.status !== 'erledigt').length;
      document.getElementById('kpiAssigned').textContent = visibleTasks.filter(t => t.herkunft_typ === 'vom_vorgesetzten').length;
      document.getElementById('kpiDone').textContent = visibleTasks.filter(t => t.status === 'erledigt').length;

      const filtered = visibleTasks.filter(t => {
        if (currentFilter === 'offen') return t.status !== 'erledigt';
        if (currentFilter === 'erledigt') return t.status === 'erledigt';
        if (currentFilter === 'vorgesetzter') return t.herkunft_typ === 'vom_vorgesetzten';
        if (currentFilter === 'selbst') return t.herkunft_typ === 'selbst_festgelegt';
        return true;
      });

      const listEl = document.getElementById('taskList');
      if (filtered.length === 0) {
        listEl.innerHTML = `<div class="bg-white border border-sandBorder rounded-2xl p-8 text-center text-sm text-muted">Keine Aufgaben in dieser Ansicht vorhanden.</div>`;
        return;
      }

      listEl.innerHTML = filtered.map(t => {
        const isDone = t.status === 'erledigt';
        const isBossTask = t.herkunft_typ === 'vom_vorgesetzten';
        const canDelete = currentUser.rolle === 'vorgesetzter' || !isBossTask;

        const originBadge = isBossTask
          ? `<span class="inline-flex items-center gap-1 text-[11px] font-semibold px-2.5 py-0.5 rounded-full bg-bronze/15 text-bronze border border-bronze/30">Vom Vorgesetzten erteilt</span>`
          : `<span class="inline-flex items-center gap-1 text-[11px] font-semibold px-2.5 py-0.5 rounded-full bg-sage/15 text-sage border border-sage/30">Selbst festgelegt</span>`;

        const prioColors = {
          hoch: 'bg-red-50 text-red-700 border-red-200',
          mittel: 'bg-amber-50 text-amber-800 border-amber-200',
          niedrig: 'bg-stone-100 text-stone-600 border-stone-200'
        };

        return `
          <div class="bg-white border border-sandBorder rounded-2xl p-5 shadow-sm transition ${isDone ? 'opacity-70' : ''}">
            <div class="flex flex-wrap items-start justify-between gap-3">
              <div class="space-y-1.5">
                <div class="flex flex-wrap items-center gap-2">
                  ${originBadge}
                  <span class="text-[11px] font-semibold uppercase px-2 py-0.5 rounded-full border ${prioColors[t.prioritaet] || prioColors.mittel}">
                    Priorität: ${t.prioritaet}
                  </span>
                </div>
                <h3 class="font-serif text-lg font-medium ${isDone ? 'line-through text-subtle' : 'text-ink'}">${t.titel}</h3>
              </div>

              <div class="flex items-center gap-
