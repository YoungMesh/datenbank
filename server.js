// ============================================================================
// BECKER SOLINGEN – BACKEND API (Node.js + Express + PostgreSQL)
// Gehärtete Version: Rollen-Schutz, XSS-Sanitizer, CORS, Rate-Limit, Header
// ============================================================================
require('dotenv').config();
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
const cors = require('cors');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');

const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET || JWT_SECRET.length < 32) {
  console.error('KRITISCHER FEHLER: JWT_SECRET ist nicht gesetzt oder kürzer als 32 Zeichen.');
  process.exit(1);
}

const ALLOWED_EMAIL_DOMAINS = new Set(
  (process.env.ALLOWED_EMAIL_DOMAINS || 'becker-solingen.de')
    .split(',')
    .map(d => d.trim().toLowerCase())
    .filter(Boolean)
);
const EMAIL_FORMAT_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

const defaultAllowedOrigins = ['https://datenbank-vuzp.onrender.com'];
if (process.env.NODE_ENV !== 'production') {
  defaultAllowedOrigins.push('http://localhost:3000', 'http://127.0.0.1:3000');
}
const allowedOrigins = new Set(
  process.env.ALLOWED_ORIGINS
    ? process.env.ALLOWED_ORIGINS.split(',').map(s => s.trim()).filter(Boolean)
    : defaultAllowedOrigins
);

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1); // Echte Client-IP hinter dem Render-Reverse-Proxy

// Security-Header (Helmet-Äquivalent ohne zusätzliche Abhängigkeit)
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-XSS-Protection', '0');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline' https://cdn.tailwindcss.com",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src 'self' https://fonts.gstatic.com data:",
      "img-src 'self' data:",
      "connect-src 'self'",
      "object-src 'none'",
      "base-uri 'self'",
      "frame-ancestors 'none'"
    ].join('; ')
  );
  if (req.secure || req.headers['x-forwarded-proto'] === 'https') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});

// Eingeschränktes CORS
app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.has(origin)) {
      return callback(null, true);
    }
    return callback(null, false);
  },
  methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  maxAge: 600
}));

app.use(express.json({ limit: '100kb' }));
app.use(express.static(path.join(__dirname, 'public')));

// 1. Datenbankverbindung (Render benötigt SSL für interne/externe Verbindungen)
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL && !process.env.DATABASE_URL.includes('localhost')
    ? { rejectUnauthorized: false }
    : false
});

let dummyPasswordHash = null;

// Einfacher In-Memory-Rate-Limiter (ohne Zusatzpaket; für Single-Instance-Betrieb)
function createRateLimiter({ windowMs, max, keyFn, message }) {
  const hits = new Map();
  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const [k, entry] of hits) {
      if (entry.resetAt <= now) hits.delete(k);
    }
  }, Math.min(windowMs, 5 * 60 * 1000));
  if (typeof cleanup.unref === 'function') cleanup.unref();

  return (req, res, next) => {
    const now = Date.now();
    if (hits.size > 20000) {
      for (const [k, entry] of hits) {
        if (entry.resetAt <= now) hits.delete(k);
      }
    }

    const key = keyFn(req);
    let entry = hits.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(key, entry);
    }
    entry.count += 1;
    if (entry.count > max) {
      const retryAfterSec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      return res.status(429).json({
        error: message || 'Zu viele Anfragen. Bitte später erneut versuchen.'
      });
    }
    next();
  };
}

const loginIpLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 30,
  keyFn: (req) => `ip:${req.ip || 'unknown'}`,
  message: 'Zu viele Anmeldeversuche. Bitte in 15 Minuten erneut versuchen.'
});

const loginAccountLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 10,
  keyFn: (req) => {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    return `acc:${req.ip || 'unknown'}:${email}`;
  },
  message: 'Zu viele Anmeldeversuche für dieses Konto. Bitte in 15 Minuten erneut versuchen.'
});

const registerIpLimiter = createRateLimiter({
  windowMs: 60 * 60 * 1000,
  max: 10,
  keyFn: (req) => `reg:${req.ip || 'unknown'}`,
  message: 'Zu viele Registrierungsversuche. Bitte später erneut versuchen.'
});

// Hilfsfunktionen: HTML-Escaping & strikter Allowlist-Sanitizer gegen Stored XSS
function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const ALLOWED_HTML_TAGS = new Set(['b', 'strong', 'i', 'em', 'u', 'ul', 'ol', 'li', 'br', 'p', 'div']);
const VOID_HTML_TAGS = new Set(['br']);
const DROP_CONTENT_TAGS = new Set([
  'script', 'style', 'iframe', 'object', 'embed', 'svg', 'math',
  'noscript', 'template', 'head', 'textarea', 'title', 'xmp', 'noembed', 'noframes', 'plaintext'
]);
const SAFE_ENTITY_RE = /^&(?:amp|lt|gt|quot|nbsp|#39);/i;

function escapeHtmlText(str) {
  let out = '';
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === '&') {
      const match = str.slice(i, i + 8).match(SAFE_ENTITY_RE);
      if (match) {
        out += match[0];
        i += match[0].length - 1;
      } else {
        out += '&amp;';
      }
    } else if (ch === '<') {
      out += '&lt;';
    } else if (ch === '>') {
      out += '&gt;';
    } else if (ch === '"') {
      out += '&quot;';
    } else if (ch === "'") {
      out += '&#39;';
    } else {
      out += ch;
    }
  }
  return out;
}

function sanitizeRichHtml(input) {
  if (input == null) return null;
  const raw = String(input).replace(/\0/g, '').slice(0, 20000);
  if (!raw.trim()) return null;

  let out = '';
  const openStack = [];
  let dropTag = null;
  let dropDepth = 0;
  let i = 0;

  const isDelim = (ch) =>
    ch === '>' || ch === '/' || ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';

  while (i < raw.length) {
    if (raw[i] !== '<') {
      const nextLt = raw.indexOf('<', i);
      const end = nextLt === -1 ? raw.length : nextLt;
      if (dropTag === null) {
        out += escapeHtmlText(raw.slice(i, end));
      }
      i = end;
      continue;
    }

    if (raw.startsWith('<!--', i)) {
      const commentEnd = raw.indexOf('-->', i + 4);
      i = commentEnd === -1 ? raw.length : commentEnd + 3;
      continue;
    }

    if (raw[i + 1] === '!' || raw[i + 1] === '?') {
      const declEnd = raw.indexOf('>', i + 2);
      i = declEnd === -1 ? raw.length : declEnd + 1;
      continue;
    }

    let p = i + 1;
    let isClosing = false;
    if (raw[p] === '/') {
      isClosing = true;
      p++;
    }

    const nameStart = p;
    if (p < raw.length && /[a-zA-Z]/.test(raw[p])) {
      p++;
      while (p < raw.length && /[a-zA-Z0-9-]/.test(raw[p])) p++;
    }

    if (p === nameStart || p >= raw.length || !isDelim(raw[p])) {
      if (dropTag === null) out += '&lt;';
      i += 1;
      continue;
    }

    const tagName = raw.slice(nameStart, p).toLowerCase();

    let quote = null;
    while (p < raw.length) {
      const ch = raw[p];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        break;
      }
      p++;
    }

    if (p >= raw.length) {
      if (dropTag === null) out += '&lt;';
      i += 1;
      continue;
    }

    const tagEnd = p + 1;
    const isSelfClosing = !isClosing && raw[p - 1] === '/';

    if (dropTag !== null) {
      if (tagName === dropTag) {
        if (isClosing) {
          dropDepth -= 1;
          if (dropDepth <= 0) {
            dropTag = null;
            dropDepth = 0;
          }
        } else if (!isSelfClosing || tagName === 'script' || tagName === 'style') {
          dropDepth += 1;
        }
      }
      i = tagEnd;
      continue;
    }

    if (DROP_CONTENT_TAGS.has(tagName)) {
      if (!isClosing) {
        const alwaysWaitClose = tagName !== 'svg' && tagName !== 'math' && tagName !== 'embed';
        if (alwaysWaitClose || !isSelfClosing) {
          dropTag = tagName;
          dropDepth = 1;
        }
      }
      i = tagEnd;
      continue;
    }

    if (ALLOWED_HTML_TAGS.has(tagName)) {
      if (VOID_HTML_TAGS.has(tagName)) {
        if (!isClosing) out += `<${tagName}>`;
      } else if (!isClosing) {
        out += `<${tagName}>`;
        openStack.push(tagName);
      } else {
        const stackIdx = openStack.lastIndexOf(tagName);
        if (stackIdx !== -1) {
          while (openStack.length > stackIdx) {
            out += `</${openStack.pop()}>`;
          }
        }
      }
    }

    i = tagEnd;
  }

  while (openStack.length > 0) {
    out += `</${openStack.pop()}>`;
  }

  const textCheck = out
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\u00a0/g, ' ')
    .trim();

  return textCheck.length > 0 ? out : null;
}

const VALID_PRIORITAETEN = new Set(['niedrig', 'mittel', 'hoch']);

// Hilfsfunktion: E-Mail-Benachrichtigung über Resend senden (mit 8s-Timeout & Escaping)
async function sendTaskEmail({ to, empfaengerName, auftraggeberName, titel, beschreibung, prioritaet, faellig_am }) {
  if (!process.env.RESEND_API_KEY || !to) return;

  const frist = faellig_am ? new Date(faellig_am).toLocaleDateString('de-DE') : 'Keine Frist';
  const safeEmpfaenger = escapeHtml(empfaengerName);
  const safeAuftraggeber = escapeHtml(auftraggeberName);
  const safeTitel = escapeHtml(titel);
  const safePrio = escapeHtml(prioritaet);
  const safeFrist = escapeHtml(frist);
  const safeBeschreibung = sanitizeRichHtml(beschreibung);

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
        subject: `Neue Aufgabe: ${String(titel || '').replace(/[\r\n]+/g, ' ').slice(0, 120)}`,
        html: `
          <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Arial, sans-serif; color: #1d1d1f; line-height: 1.5;">
            <h2 style="margin-bottom: 8px;">Neue Aufgabe erhalten</h2>
            <p>Hallo ${safeEmpfaenger},</p>
            <p><strong>${safeAuftraggeber}</strong> hat dir im Becker Solingen Aufgabenportal eine Aufgabe zugewiesen:</p>
            <div style="background: #f5f5f7; border: 1px solid #e5e5ea; border-radius: 12px; padding: 16px; margin: 16px 0;">
              <p style="margin: 0 0 6px;"><strong>Titel:</strong> ${safeTitel}</p>
              <p style="margin: 0 0 6px;"><strong>Priorität:</strong> ${safePrio}</p>
              <p style="margin: 0 0 6px;"><strong>Fällig bis:</strong> ${safeFrist}</p>
              ${safeBeschreibung ? `<div style="margin: 8px 0 0;"><strong>Details:</strong><br/>${safeBeschreibung}</div>` : ''}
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
  dummyPasswordHash = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 12);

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

      const demoPasswort = process.env.DEMO_INIT_PASSWORD;
      if (demoPasswort && demoPasswort.length >= 12) {
        const hash = await bcrypt.hash(demoPasswort, 12);
        await pool.query('UPDATE mitarbeiter SET passwort_hash = $1', [hash]);
        console.log('Tabellen & Demo-Mitarbeiter mit DEMO_INIT_PASSWORD angelegt.');
      } else {
        // Kein geteiltes Standard-Passwort: Jedes Demo-Konto erhält einen eigenen Zufalls-Hash
        const demoUsers = await pool.query('SELECT id FROM mitarbeiter');
        for (const row of demoUsers.rows) {
          const randomHash = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 12);
          await pool.query('UPDATE mitarbeiter SET passwort_hash = $1 WHERE id = $2', [randomHash, row.id]);
        }
        console.log('Tabellen & Demo-Mitarbeiter mit individuellen Zufalls-Hashes angelegt (kein Standard-Passwort).');
      }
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
    req.user = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Sitzung abgelaufen oder ungültig' });
  }
}

// 2. LOGIN-ROUTE (inkl. Rate-Limit & Dummy-Hash-Vergleich gegen Timing-Unterschiede)
app.post('/api/login', loginIpLimiter, loginAccountLimiter, async (req, res) => {
  const email = typeof req.body?.email === 'string' ? req.body.email.trim() : '';
  const passwort = typeof req.body?.passwort === 'string' ? req.body.passwort : '';
  if (!email || !passwort) {
    return res.status(401).json({ error: 'E-Mail oder Passwort falsch' });
  }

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
    const hashToCheck = user
      ? user.passwort_hash
      : (dummyPasswordHash || await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 12));
    const passwortOk = await bcrypt.compare(passwort, hashToCheck);

    if (!user || !passwortOk) {
      return res.status(401).json({ error: 'E-Mail oder Passwort falsch' });
    }

    await pool.query('UPDATE mitarbeiter SET letzter_login = NOW() WHERE id = $1', [user.id]);

    const token = jwt.sign(
      { id: user.id, rolle: user.rolle, name: `${user.vorname} ${user.nachname}` },
      JWT_SECRET,
      { algorithm: 'HS256', expiresIn: '12h' }
    );

    delete user.passwort_hash;
    res.json({ token, user });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Serverfehler beim Login' });
  }
});

// 3. NEUREGISTRIERUNG (Rolle IMMER "mitarbeiter", Domain-Prüfung, Rate-Limit, neutrale Fehler)
app.post('/api/register', registerIpLimiter, async (req, res) => {
  const vorname = typeof req.body?.vorname === 'string' ? req.body.vorname.trim() : '';
  const nachname = typeof req.body?.nachname === 'string' ? req.body.nachname.trim() : '';
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  const passwort = typeof req.body?.passwort === 'string' ? req.body.passwort : '';
  const rawAbtId = req.body?.abteilung_id;

  if (!vorname || !nachname || !email || !passwort) {
    return res.status(400).json({ error: 'Bitte alle Pflichtfelder ausfüllen' });
  }
  if (vorname.length > 80 || nachname.length > 80 || email.length > 160) {
    return res.status(400).json({ error: 'Eingabe überschreitet die zulässige Länge' });
  }
  if (passwort.length < 8 || passwort.length > 128) {
    return res.status(400).json({ error: 'Das Passwort muss mindestens 8 Zeichen lang sein' });
  }
  if (!EMAIL_FORMAT_RE.test(email)) {
    return res.status(400).json({ error: 'Bitte eine gültige geschäftliche E-Mail-Adresse eingeben' });
  }

  const emailDomain = email.split('@')[1];
  if (!ALLOWED_EMAIL_DOMAINS.has(emailDomain)) {
    return res.status(400).json({ error: 'Registrierung ist nur mit einer freigegebenen Firmen-E-Mail-Adresse möglich' });
  }

  let abteilungId = null;
  if (rawAbtId !== undefined && rawAbtId !== null && rawAbtId !== '') {
    const parsedAbt = Number(rawAbtId);
    if (!Number.isInteger(parsedAbt) || parsedAbt <= 0) {
      return res.status(400).json({ error: 'Ungültige Abteilung' });
    }
    abteilungId = parsedAbt;
  }

  try {
    const hash = await bcrypt.hash(passwort, 12);
    const pnr = 'BS-' + crypto.randomInt(3000, 10000);
    // Selbstregistrierung darf niemals "vorgesetzter" vergeben
    const sicherRolle = 'mitarbeiter';

    const insert = await pool.query(
      `INSERT INTO mitarbeiter (personalnummer, vorname, nachname, email, passwort_hash, rolle, abteilung_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id, personalnummer, vorname, nachname, email, rolle`,
      [pnr, vorname, nachname, email, hash, sicherRolle, abteilungId]
    );

    const user = insert.rows[0];
    const token = jwt.sign(
      { id: user.id, rolle: user.rolle, name: `${user.vorname} ${user.nachname}` },
      JWT_SECRET,
      { algorithm: 'HS256', expiresIn: '12h' }
    );
    res.status(201).json({ token, user });
  } catch (err) {
    if (err.code === '23505') {
      return res.status(400).json({
        error: 'Registrierung mit diesen Angaben nicht möglich. Falls bereits ein Konto besteht, melden Sie sich bitte an.'
      });
    }
    if (err.code === '23503') {
      return res.status(400).json({ error: 'Ungültige Abteilung' });
    }
    console.error(err);
    res.status(500).json({ error: 'Registrierung fehlgeschlagen' });
  }
});

// 4. ALLE AKTIVEN MITARBEITER (nur für Vorgesetzte) & ABTEILUNGEN
app.get('/api/mitarbeiter', authMiddleware, async (req, res) => {
  if (req.user.rolle !== 'vorgesetzter') {
    return res.status(403).json({ error: 'Nur Vorgesetzte dürfen die Mitarbeiterliste abrufen' });
  }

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

// 5. AUFGABEN LADEN (Inkl. 24h-Ausblendung für Mitarbeiter & Sanitization beim Lesen)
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
    query += ' ORDER BY erteilt_am DESC, id DESC';

    const result = await pool.query(query, params);
    const sanitizedRows = result.rows.map(row => ({
      ...row,
      beschreibung: sanitizeRichHtml(row.beschreibung)
    }));
    res.json(sanitizedRows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Aufgaben konnten nicht geladen werden' });
  }
});

// 6. NEUE AUFGABE ERSTELLEN (1 oder mehrere Mitarbeiter, HTML serverseitig bereinigt)
app.post('/api/aufgaben', authMiddleware, async (req, res) => {
  const titel = typeof req.body?.titel === 'string' ? req.body.titel.trim() : '';
  const beschreibung = sanitizeRichHtml(req.body?.beschreibung);
  const rawPrio = typeof req.body?.prioritaet === 'string' ? req.body.prioritaet : 'mittel';
  const prioritaet = VALID_PRIORITAETEN.has(rawPrio) ? rawPrio : 'mittel';
  const faellig_am = typeof req.body?.faellig_am === 'string' && req.body.faellig_am.trim()
    ? req.body.faellig_am.trim()
    : null;
  const { zugewiesen_an_id, zugewiesen_an_ids } = req.body || {};

  if (!titel) {
    return res.status(400).json({ error: 'Bitte einen Aufgabentitel eingeben' });
  }
  if (titel.length > 200) {
    return res.status(400).json({ error: 'Der Aufgabentitel darf maximal 200 Zeichen lang sein' });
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
        [titel, beschreibung, prioritaet, empId, req.user.id, faellig_am]
      );
      createdIds.push(insert.rows[0].id);
    }

    await client.query('COMMIT');

    const emailTargetIds = zielIds.filter(id => id !== Number(req.user.id));
    dispatchTaskEmailsAsync(emailTargetIds, {
      auftraggeberName: req.user.name,
      titel,
      beschreibung,
      prioritaet,
      faellig_am
    });

    const viewResult = await pool.query(
      'SELECT * FROM v_aufgaben_uebersicht WHERE id = ANY($1::int[]) ORDER BY id ASC',
      [createdIds]
    );
    res.status(201).json(
      viewResult.rows.map(row => ({ ...row, beschreibung: sanitizeRichHtml(row.beschreibung) }))
    );
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    console.error(err);
    res.status(500).json({ error: 'Aufgabe konnte nicht gespeichert werden' });
  } finally {
    client.release();
  }
});

// 7. STATUS ÄNDERN (Trigger setzt erledigt_am)
app.patch('/api/aufgaben/:id/status', authMiddleware, async (req, res) => {
  const status = typeof req.body?.status === 'string' ? req.body.status : '';
  const aufgabeId = Number(req.params.id);
  if (!Number.isInteger(aufgabeId) || aufgabeId <= 0 || !status) {
    return res.status(400).json({ error: 'Ungültige Anfrage' });
  }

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
    const row = updated.rows[0];
    res.json({ ...row, beschreibung: sanitizeRichHtml(row.beschreibung) });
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
  if (!Number.isInteger(aufgabeId) || aufgabeId <= 0) {
    return res.status(400).json({ error: 'Ungültige Aufgaben-ID' });
  }

  const rawList = Array.isArray(req.body?.zugewiesen_an_ids)
    ? req.body.zugewiesen_an_ids
    : (req.body?.zugewiesen_an_id ? [req.body.zugewiesen_an_id] : []);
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
    const cleanBeschreibung = sanitizeRichHtml(aufgabe.beschreibung);
    const currentAssigneeId = Number(aufgabe.zugewiesen_an_id);
    const notifyIds = [];
    const affectedIds = [aufgabeId];
    const createdForIds = [];
    const skippedExistingIds = [];
    let transferredToId = null;
    let extraIds;

    if (zielIds.includes(currentAssigneeId)) {
      extraIds = zielIds.filter(id => id !== currentAssigneeId);
    } else {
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
      const dupCheck = await client.query(
        `SELECT id FROM aufgaben
         WHERE zugewiesen_an_id = $1
           AND titel = $2
           AND COALESCE(beschreibung, '') = COALESCE($3, '')
           AND erteilt_von_id = $4
           AND status != 'erledigt'
         LIMIT 1`,
        [empId, aufgabe.titel, cleanBeschreibung, req.user.id]
      );

      if (dupCheck.rowCount > 0) {
        skippedExistingIds.push(empId);
        continue;
      }

      const insert = await client.query(
        `INSERT INTO aufgaben (titel, beschreibung, prioritaet, zugewiesen_an_id, erteilt_von_id, faellig_am)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id`,
        [aufgabe.titel, cleanBeschreibung, aufgabe.prioritaet, empId, req.user.id, aufgabe.faellig_am]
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
      beschreibung: cleanBeschreibung,
      prioritaet: aufgabe.prioritaet,
      faellig_am: aufgabe.faellig_am
    });

    const updated = await pool.query(
      'SELECT * FROM v_aufgaben_uebersicht WHERE id = ANY($1::int[]) ORDER BY id ASC',
      [affectedIds]
    );
    res.json({
      tasks: updated.rows.map(row => ({ ...row, beschreibung: sanitizeRichHtml(row.beschreibung) })),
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
  if (!Number.isInteger(aufgabeId) || aufgabeId <= 0) {
    return res.status(400).json({ error: 'Ungültige Aufgaben-ID' });
  }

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
