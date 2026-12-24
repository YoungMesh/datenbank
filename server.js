// ============================================================================
// BECKER SOLINGEN – BACKEND API (Node.js + Express + PostgreSQL)
// Gehärtete Version: Rollen-Schutz, XSS-Sanitizer, CORS, Rate-Limit, Header,
//                    Gruppen-Zuweisung, Ticket-Chat & Ungelesen-Zähler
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

const chatSendLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 40,
  keyFn: (req) => `chat:${req.user?.id || req.ip || 'unknown'}`,
  message: 'Zu viele Nachrichten in kurzer Zeit. Bitte einen Moment warten.'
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

// Hilfsfunktion: Lesestand eines Chats für einen Mitarbeiter speichern
async function markChatReadUpTo(gruppeId, userId, lastMessageId) {
  const uid = Number(userId);
  const maxId = Number(lastMessageId);
  if (!gruppeId || !Number.isInteger(uid) || uid <= 0 || !Number.isInteger(maxId) || maxId <= 0) {
    return;
  }

  await pool.query(
    `INSERT INTO aufgaben_chat_gelesen (gruppe_id, mitarbeiter_id, zuletzt_gelesen_id, aktualisiert_am)
     VALUES ($1, $2, $3, NOW())
     ON CONFLICT (gruppe_id, mitarbeiter_id)
     DO UPDATE SET
       zuletzt_gelesen_id = GREATEST(aufgaben_chat_gelesen.zuletzt_gelesen_id, EXCLUDED.zuletzt_gelesen_id),
       aktualisiert_am = NOW()`,
    [String(gruppeId), uid, maxId]
  );
}

// Hilfsfunktion: Aufgaben-Zeilen mit gruppe_id, alle_empfaenger, chat_anzahl & chat_ungelesen anreichern
async function enrichTasksWithMeta(rows, viewerUserId) {
  if (!Array.isArray(rows) || rows.length === 0) return [];

  const taskIds = [...new Set(
    rows.map(r => Number(r.id)).filter(n => Number.isInteger(n) && n > 0)
  )];
  if (taskIds.length === 0) return rows;

  const groupRes = await pool.query(
    'SELECT id, gruppe_id FROM aufgaben WHERE id = ANY($1::int[])',
    [taskIds]
  );

  const groupByTaskId = new Map();
  groupRes.rows.forEach(r => {
    const idNum = Number(r.id);
    groupByTaskId.set(idNum, r.gruppe_id || `legacy-${idNum}`);
  });

  const uniqueGroupIds = [...new Set(
    rows.map(r => groupByTaskId.get(Number(r.id)) || `legacy-${Number(r.id)}`)
  )];

  const uid = Number(viewerUserId);
  const hasViewer = Number.isInteger(uid) && uid > 0;

  const [assigneesRes, chatCountRes, unreadCountRes] = await Promise.all([
    pool.query(
      `SELECT a.gruppe_id,
              a.zugewiesen_an_id AS id,
              (m.vorname || ' ' || m.nachname) AS name,
              a.status
       FROM aufgaben a
       JOIN mitarbeiter m ON m.id = a.zugewiesen_an_id
       WHERE a.gruppe_id = ANY($1::text[])
       ORDER BY a.id ASC`,
      [uniqueGroupIds]
    ),
    pool.query(
      `SELECT gruppe_id, COUNT(*)::int AS cnt
       FROM aufgaben_nachrichten
       WHERE gruppe_id = ANY($1::text[])
       GROUP BY gruppe_id`,
      [uniqueGroupIds]
    ),
    hasViewer
      ? pool.query(
          `SELECT n.gruppe_id, COUNT(*)::int AS cnt
           FROM aufgaben_nachrichten n
           LEFT JOIN aufgaben_chat_gelesen g
             ON g.gruppe_id = n.gruppe_id
            AND g.mitarbeiter_id = $2
           WHERE n.gruppe_id = ANY($1::text[])
             AND n.sender_id <> $2
             AND n.id > COALESCE(g.zuletzt_gelesen_id, 0)
           GROUP BY n.gruppe_id`,
          [uniqueGroupIds, uid]
        )
      : Promise.resolve({ rows: [] })
  ]);

  const assigneesByGroup = new Map();
  assigneesRes.rows.forEach(a => {
    if (!assigneesByGroup.has(a.gruppe_id)) {
      assigneesByGroup.set(a.gruppe_id, new Map());
    }
    const perGroup = assigneesByGroup.get(a.gruppe_id);
    const empId = Number(a.id);
    if (!perGroup.has(empId)) {
      perGroup.set(empId, { id: empId, name: a.name, status: a.status });
    }
  });

  const chatCountByGroup = new Map();
  chatCountRes.rows.forEach(c => {
    chatCountByGroup.set(c.gruppe_id, Number(c.cnt) || 0);
  });

  const unreadByGroup = new Map();
  unreadCountRes.rows.forEach(u => {
    unreadByGroup.set(u.gruppe_id, Number(u.cnt) || 0);
  });

  return rows.map(row => {
    const idNum = Number(row.id);
    const gid = groupByTaskId.get(idNum) || `legacy-${idNum}`;
    const empMap = assigneesByGroup.get(gid);
    const alleEmpfaenger = empMap && empMap.size > 0
      ? Array.from(empMap.values())
      : [{
          id: Number(row.empfaenger_id),
          name: String(row.empfaenger_name || ''),
          status: row.status || 'offen'
        }];

    return {
      ...row,
      beschreibung: sanitizeRichHtml(row.beschreibung),
      gruppe_id: gid,
      alle_empfaenger: alleEmpfaenger,
      chat_anzahl: chatCountByGroup.get(gid) || 0,
      chat_ungelesen: unreadByGroup.get(gid) || 0
    };
  });
}

// Hilfsfunktion: Zugriffsprüfung & Teilnehmerliste für den privaten Ticket-Chat
// Nur Zuweiser (erteilt_von_id) und aktuell zugewiesene Personen derselben gruppe_id
async function getAuthorizedChatGroup(taskId, userId) {
  const taskRes = await pool.query(
    'SELECT id, gruppe_id, erteilt_von_id FROM aufgaben WHERE id = $1',
    [taskId]
  );
  if (taskRes.rowCount === 0) {
    return { errorStatus: 404, error: 'Aufgabe nicht gefunden' };
  }

  const task = taskRes.rows[0];
  const gruppeId = task.gruppe_id || `legacy-${task.id}`;

  const empfaengerRes = task.gruppe_id
    ? await pool.query(
        `SELECT a.zugewiesen_an_id AS id,
                (m.vorname || ' ' || m.nachname) AS name,
                m.rolle,
                a.status,
                a.erteilt_von_id
         FROM aufgaben a
         JOIN mitarbeiter m ON m.id = a.zugewiesen_an_id
         WHERE a.gruppe_id = $1
         ORDER BY a.id ASC`,
        [task.gruppe_id]
      )
    : await pool.query(
        `SELECT a.zugewiesen_an_id AS id,
                (m.vorname || ' ' || m.nachname) AS name,
                m.rolle,
                a.status,
                a.erteilt_von_id
         FROM aufgaben a
         JOIN mitarbeiter m ON m.id = a.zugewiesen_an_id
         WHERE a.id = $1`,
        [taskId]
      );

  const assignerIds = new Set([Number(task.erteilt_von_id)]);
  empfaengerRes.rows.forEach(r => {
    if (r.erteilt_von_id != null) assignerIds.add(Number(r.erteilt_von_id));
  });

  const uid = Number(userId);
  const istZuweiser = assignerIds.has(uid);
  const istEmpfaenger = empfaengerRes.rows.some(r => Number(r.id) === uid);

  if (!istZuweiser && !istEmpfaenger) {
    return { errorStatus: 403, error: 'Kein Zugriff auf diesen Ticket-Chat' };
  }

  const assignerRes = await pool.query(
    `SELECT id, (vorname || ' ' || nachname) AS name, rolle
     FROM mitarbeiter
     WHERE id = ANY($1::int[])`,
    [[...assignerIds]]
  );

  const teilnehmerMap = new Map();
  assignerRes.rows.forEach(a => {
    const idNum = Number(a.id);
    teilnehmerMap.set(idNum, {
      id: idNum,
      name: a.name,
      rolle: a.rolle,
      ist_auftraggeber: true
    });
  });
  empfaengerRes.rows.forEach(r => {
    const idNum = Number(r.id);
    if (!teilnehmerMap.has(idNum)) {
      teilnehmerMap.set(idNum, {
        id: idNum,
        name: r.name,
        rolle: r.rolle,
        ist_auftraggeber: false
      });
    }
  });

  return {
    gruppeId,
    teilnehmer: Array.from(teilnehmerMap.values())
  };
}

// Automatisches Initialisieren der Tabellen & Migrationen beim Serverstart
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

    // Sichere, wiederholbare Migration für Gruppen-Zuweisung, Ticket-Chat & Lesestand
    await pool.query(`ALTER TABLE aufgaben ADD COLUMN IF NOT EXISTS gruppe_id TEXT;`);
    await pool.query(`
      UPDATE aufgaben
      SET gruppe_id = 'legacy-' || id::text
      WHERE gruppe_id IS NULL;
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_aufgaben_gruppe_id ON aufgaben(gruppe_id);`);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS aufgaben_nachrichten (
        id SERIAL PRIMARY KEY,
        gruppe_id TEXT NOT NULL,
        sender_id INTEGER NOT NULL REFERENCES mitarbeiter(id) ON DELETE CASCADE,
        text TEXT NOT NULL,
        erstellt_am TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await pool.query(`
      CREATE INDEX IF NOT EXISTS idx_aufgaben_nachrichten_gruppe
      ON aufgaben_nachrichten(gruppe_id, id);
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS aufgaben_chat_gelesen (
        gruppe_id TEXT NOT NULL,
        mitarbeiter_id INTEGER NOT NULL REFERENCES mitarbeiter(id) ON DELETE CASCADE,
        zuletzt_gelesen_id INTEGER NOT NULL DEFAULT 0,
        aktualisiert_am TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (gruppe_id, mitarbeiter_id)
      );
    `);
    console.log('Migration für gruppe_id, aufgaben_nachrichten & aufgaben_chat_gelesen ist aktuell.');
  } catch (err) {
    console.error('Fehler bei der Datenbank-Initialisierung / Migration:', err.message);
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

// 5. AUFGABEN LADEN (Inkl. 24h-Ausblendung, Sanitization, alle_empfaenger & chat_ungelesen)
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
    const enriched = await enrichTasksWithMeta(result.rows, req.user.id);
    res.json(enriched);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Aufgaben konnten nicht geladen werden' });
  }
});

// 6. NEUE AUFGABE ERSTELLEN (1 oder mehrere Mitarbeiter mit gemeinsamer gruppe_id)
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

  const gruppeId = crypto.randomUUID();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const createdIds = [];

    for (const empId of zielIds) {
      const insert = await client.query(
        `INSERT INTO aufgaben (titel, beschreibung, prioritaet, zugewiesen_an_id, erteilt_von_id, faellig_am, gruppe_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING id`,
        [titel, beschreibung, prioritaet, empId, req.user.id, faellig_am, gruppeId]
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
    const enriched = await enrichTasksWithMeta(viewResult.rows, req.user.id);
    res.status(201).json(enriched);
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
    const [enriched] = await enrichTasksWithMeta(updated.rows, req.user.id);
    res.json(enriched);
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
      `SELECT id, titel, beschreibung, prioritaet, faellig_am, zugewiesen_an_id, gruppe_id
       FROM aufgaben
       WHERE id = $1`,
      [aufgabeId]
    );

    if (existingRes.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Aufgabe nicht gefunden' });
    }

    const aufgabe = existingRes.rows[0];
    const gruppeId = aufgabe.gruppe_id || `legacy-${aufgabe.id}`;
    if (!aufgabe.gruppe_id) {
      await client.query(
        'UPDATE aufgaben SET gruppe_id = $1 WHERE id = $2',
        [gruppeId, aufgabeId]
      );
    }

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
        `INSERT INTO aufgaben (titel, beschreibung, prioritaet, zugewiesen_an_id, erteilt_von_id, faellig_am, gruppe_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING id`,
        [aufgabe.titel, cleanBeschreibung, aufgabe.prioritaet, empId, req.user.id, aufgabe.faellig_am, gruppeId]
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
    const enriched = await enrichTasksWithMeta(updated.rows, req.user.id);
    res.json({
      tasks: enriched,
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
         )
       RETURNING gruppe_id`,
      [aufgabeId, req.user.rolle, req.user.id]
    );

    if (result.rowCount === 0) {
      return res.status(403).json({ error: 'Aufgaben vom Vorgesetzten können nicht gelöscht werden' });
    }

    const deletedGroupId = result.rows[0]?.gruppe_id;
    if (deletedGroupId) {
      await Promise.all([
        pool.query(
          `DELETE FROM aufgaben_nachrichten
           WHERE gruppe_id = $1
             AND NOT EXISTS (SELECT 1 FROM aufgaben WHERE gruppe_id = $1)`,
          [deletedGroupId]
        ),
        pool.query(
          `DELETE FROM aufgaben_chat_gelesen
           WHERE gruppe_id = $1
             AND NOT EXISTS (SELECT 1 FROM aufgaben WHERE gruppe_id = $1)`,
          [deletedGroupId]
        )
      ]);
    }

    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Löschen fehlgeschlagen' });
  }
});

// 9. PRIVATER TICKET-CHAT (nur Zuweiser + alle aktuell zugewiesenen Personen)
app.get('/api/aufgaben/:id/nachrichten', authMiddleware, async (req, res) => {
  const aufgabeId = Number(req.params.id);
  if (!Number.isInteger(aufgabeId) || aufgabeId <= 0) {
    return res.status(400).json({ error: 'Ungültige Aufgaben-ID' });
  }

  try {
    const access = await getAuthorizedChatGroup(aufgabeId, req.user.id);
    if (access.errorStatus) {
      return res.status(access.errorStatus).json({ error: access.error });
    }

    const msgRes = await pool.query(
      `SELECT n.id,
              n.sender_id,
              (m.vorname || ' ' || m.nachname) AS sender_name,
              m.rolle AS sender_rolle,
              n.text,
              n.erstellt_am
       FROM aufgaben_nachrichten n
       JOIN mitarbeiter m ON m.id = n.sender_id
       WHERE n.gruppe_id = $1
       ORDER BY n.id ASC`,
      [access.gruppeId]
    );

    const maxMsgId = msgRes.rows.reduce((max, r) => Math.max(max, Number(r.id) || 0), 0);
    if (maxMsgId > 0) {
      await markChatReadUpTo(access.gruppeId, req.user.id, maxMsgId);
    }

    res.json({
      gruppe_id: access.gruppeId,
      teilnehmer: access.teilnehmer,
      nachrichten: msgRes.rows,
      ungelesen: 0
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Nachrichten konnten nicht geladen werden' });
  }
});

app.post('/api/aufgaben/:id/nachrichten', authMiddleware, chatSendLimiter, async (req, res) => {
  const aufgabeId = Number(req.params.id);
  if (!Number.isInteger(aufgabeId) || aufgabeId <= 0) {
    return res.status(400).json({ error: 'Ungültige Aufgaben-ID' });
  }

  const cleanText = typeof req.body?.text === 'string'
    ? req.body.text.replace(/\0/g, '').trim()
    : '';
  if (!cleanText) {
    return res.status(400).json({ error: 'Bitte eine Nachricht eingeben' });
  }
  if (cleanText.length > 2000) {
    return res.status(400).json({ error: 'Nachricht darf maximal 2.000 Zeichen lang sein' });
  }

  try {
    const access = await getAuthorizedChatGroup(aufgabeId, req.user.id);
    if (access.errorStatus) {
      return res.status(access.errorStatus).json({ error: access.error });
    }

    const insertRes = await pool.query(
      `INSERT INTO aufgaben_nachrichten (gruppe_id, sender_id, text)
       VALUES ($1, $2, $3)
       RETURNING id, sender_id, text, erstellt_am`,
      [access.gruppeId, req.user.id, cleanText]
    );

    const created = insertRes.rows[0];
    await markChatReadUpTo(access.gruppeId, req.user.id, created.id);

    const senderRes = await pool.query(
      `SELECT (vorname || ' ' || nachname) AS sender_name, rolle AS sender_rolle
       FROM mitarbeiter
       WHERE id = $1`,
      [req.user.id]
    );

    res.status(201).json({
      ...created,
      sender_name: senderRes.rows[0]?.sender_name || req.user.name || 'Mitarbeiter',
      sender_rolle: senderRes.rows[0]?.sender_rolle || req.user.rolle
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Nachricht konnte nicht gesendet werden' });
  }
});

const PORT = process.env.PORT || 3000;
initDatabase().then(() => {
  app.listen(PORT, () => {
    console.log(`Becker Solingen Aufgaben-Server läuft auf Port ${PORT}`);
  });
});
