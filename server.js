require('dotenv').config();
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
const cors = require('cors');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');
const Busboy = require('busboy');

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

const MAIL_FROM = process.env.MAIL_FROM || 'Becker Solingen Portal <onboarding@resend.dev>';
const APP_URL = (process.env.APP_URL || 'https://datenbank-vuzp.onrender.com').replace(/\/+$/, '');

const MAIL_LINKS_ENABLED = Boolean(process.env.RESEND_API_KEY && process.env.MAIL_FROM);
const REQUIRE_EMAIL_VERIFICATION = process.env.REQUIRE_EMAIL_VERIFICATION === 'true';
if (REQUIRE_EMAIL_VERIFICATION && !MAIL_LINKS_ENABLED) {
  console.error('KRITISCHER FEHLER: REQUIRE_EMAIL_VERIFICATION braucht RESEND_API_KEY und MAIL_FROM.');
  process.exit(1);
}
const BLOCKED_PASSWORDS = new Set(['Becker2026!']);
const HISTORY_DAYS = 30;
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const UPLOAD_CHUNK_BYTES = 1024 * 1024;
const VALID_PROJEKT_COLORS = new Set(['#0071e3', '#248a52', '#9c6b2e', '#6e56cf', '#c9302c', '#0e7490', '#515154']);
const VALID_PROJEKT_STATUS = new Set(['aktiv', 'abgeschlossen', 'archiviert']);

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
app.set('trust proxy', 1);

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
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src 'self' https://fonts.gstatic.com data:",
      "img-src 'self' data:",
      "connect-src 'self'",
      "manifest-src 'self'",
      "worker-src 'self'",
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

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL && !process.env.DATABASE_URL.includes('localhost')
    ? {
        rejectUnauthorized: process.env.DB_SSL_VERIFY === 'true',
        ...(process.env.DB_CA_CERT ? { ca: process.env.DB_CA_CERT } : {})
      }
    : false
});

let dummyPasswordHash = null;

function createRateLimiter({ windowMs, max, keyFn, message, skipSuccessful = false }) {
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
    if (skipSuccessful) {
      res.on('finish', () => {
        if (res.statusCode < 400 && entry.count > 0) entry.count -= 1;
      });
    }
    next();
  };
}

const loginIpLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 100,
  skipSuccessful: true,
  keyFn: (req) => `ip:${req.ip || 'unknown'}`,
  message: 'Zu viele Anmeldeversuche. Bitte in 15 Minuten erneut versuchen.'
});

const loginAccountLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 10,
  skipSuccessful: true,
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

const passwordLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 10,
  skipSuccessful: true,
  keyFn: (req) => `pw:${req.user?.id || req.ip || 'unknown'}`
});

const mailLinkLimiter = createRateLimiter({
  windowMs: 60 * 60 * 1000,
  max: 10,
  keyFn: (req) => `mail:${req.ip || 'unknown'}`
});

const chatSendLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 40,
  keyFn: (req) => `chat:${req.user?.id || req.ip || 'unknown'}`,
  message: 'Zu viele Nachrichten in kurzer Zeit. Bitte einen Moment warten.'
});

const uploadLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 30,
  keyFn: (req) => `upload:${req.user?.id || req.ip || 'unknown'}`,
  message: 'Zu viele Datei-Uploads in kurzer Zeit. Bitte später erneut versuchen.'
});

const exportLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 30,
  keyFn: (req) => `export:${req.user?.id || req.ip || 'unknown'}`,
  message: 'Zu viele Exporte in kurzer Zeit. Bitte später erneut versuchen.'
});

const adminActionLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 60,
  keyFn: (req) => `admin:${req.user?.id || req.ip || 'unknown'}`,
  message: 'Zu viele Verwaltungsaktionen in kurzer Zeit. Bitte später erneut versuchen.'
});

const teilschrittLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 60,
  keyFn: (req) => `teilschritt:${req.user?.id || req.ip || 'unknown'}`,
  message: 'Zu viele Änderungen an Teilschritten in kurzer Zeit. Bitte einen Moment warten.'
});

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
        from: MAIL_FROM,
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
              <a href="${escapeHtml(APP_URL)}" style="display:inline-block;padding:10px 18px;background:#0071e3;color:#ffffff;text-decoration:none;border-radius:999px;font-weight:600;">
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

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

async function createAuthToken(userId, typ, minutes) {
  const token = crypto.randomBytes(32).toString('hex');
  await pool.query('DELETE FROM auth_tokens WHERE mitarbeiter_id = $1 AND typ = $2', [userId, typ]);
  await pool.query(
    `INSERT INTO auth_tokens (token_hash, mitarbeiter_id, typ, gueltig_bis)
     VALUES ($1, $2, $3, NOW() + ($4 * INTERVAL '1 minute'))`,
    [sha256(token), userId, typ, minutes]
  );
  return token;
}

async function sendLinkEmail(userId, to, typ) {
  const isReset = typ === 'reset';
  const token = await createAuthToken(userId, typ, isReset ? 60 : 24 * 60);

  const link = `${APP_URL}/#${typ}=${token}`;
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    signal: AbortSignal.timeout(8000),
    headers: {
      'Authorization': `Bearer ${process.env.RESEND_API_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      from: MAIL_FROM,
      to: [to],
      subject: isReset ? 'Passwort zurücksetzen' : 'E-Mail-Adresse bestätigen',
      html: `<p>${isReset
        ? 'Über diesen Link vergeben Sie ein neues Passwort (1 Stunde gültig):'
        : 'Bitte bestätigen Sie Ihre E-Mail-Adresse (24 Stunden gültig):'}</p>
        <p><a href="${escapeHtml(link)}">${escapeHtml(link)}</a></p>
        <p>Falls Sie das nicht angefordert haben, ignorieren Sie diese E-Mail.</p>`
    })
  });
  if (!res.ok) console.error('E-Mail konnte nicht gesendet werden:', await res.text());
}

const sendLinkEmailAsync = (...args) =>
  sendLinkEmail(...args).catch(err => console.error('E-Mail-Fehler:', err.message));

function signToken(user) {
  return jwt.sign(
    { id: user.id, tv: user.token_version || 0 },
    JWT_SECRET,
    { algorithm: 'HS256', expiresIn: '12h' }
  );
}

function validNewPassword(passwort) {
  if (passwort.length < 8 || passwort.length > 128) return 'Das Passwort muss 8 bis 128 Zeichen lang sein';
  if (BLOCKED_PASSWORDS.has(passwort)) return 'Dieses Passwort ist gesperrt. Bitte ein anderes wählen.';
  return null;
}

function logVerlauf(db, aufgabeId, userId, aktion, alt = null, neu = null) {
  return db.query(
    `INSERT INTO aufgaben_verlauf (aufgabe_id, geaendert_von, aktion, alter_wert, neuer_wert)
     VALUES ($1, $2, $3, $4, $5)`,
    [aufgabeId, userId, aktion, alt === null ? null : String(alt), neu === null ? null : String(neu)]
  );
}

const VALID_ROLLEN = new Set(['mitarbeiter', 'vorgesetzter']);

function logMitarbeiterVerlauf(db, mitarbeiterId, userId, aktion, alt = null, neu = null) {
  return db.query(
    `INSERT INTO mitarbeiter_verlauf (mitarbeiter_id, geaendert_von, aktion, alter_wert, neuer_wert)
     VALUES ($1, $2, $3, $4, $5)`,
    [mitarbeiterId, userId, aktion, alt === null ? null : String(alt), neu === null ? null : String(neu)]
  );
}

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

async function enrichTasksWithMeta(rows, viewerUserId) {
  if (!Array.isArray(rows) || rows.length === 0) return [];

  const taskIds = [...new Set(
    rows.map(r => Number(r.id)).filter(n => Number.isInteger(n) && n > 0)
  )];
  if (taskIds.length === 0) return rows;

  const groupRes = await pool.query(
    `SELECT a.id, a.gruppe_id, a.projekt_id, p.name AS projekt_name, p.farbe AS projekt_farbe
     FROM aufgaben a
     LEFT JOIN projekte p ON p.id = a.projekt_id
     WHERE a.id = ANY($1::int[])`,
    [taskIds]
  );

  const groupByTaskId = new Map();
  const projectByTaskId = new Map();
  groupRes.rows.forEach(r => {
    const idNum = Number(r.id);
    groupByTaskId.set(idNum, r.gruppe_id || `legacy-${idNum}`);
    projectByTaskId.set(idNum, r.projekt_id ? {
      projekt_id: Number(r.projekt_id),
      projekt_name: r.projekt_name || null,
      projekt_farbe: r.projekt_farbe || '#0071e3'
    } : {
      projekt_id: null,
      projekt_name: null,
      projekt_farbe: null
    });
  });

  const uniqueGroupIds = [...new Set(
    rows.map(r => groupByTaskId.get(Number(r.id)) || `legacy-${Number(r.id)}`)
  )];

  const uid = Number(viewerUserId);
  const hasViewer = Number.isInteger(uid) && uid > 0;

  const [assigneesRes, chatCountRes, unreadCountRes, teilschrittRes] = await Promise.all([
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
      : Promise.resolve({ rows: [] }),
    pool.query(
      `SELECT aufgabe_id,
              COUNT(*)::int AS gesamt,
              COUNT(*) FILTER (WHERE erledigt = TRUE)::int AS erledigt
       FROM aufgaben_teilschritte
       WHERE aufgabe_id = ANY($1::int[])
       GROUP BY aufgabe_id`,
      [taskIds]
    )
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

  const teilschritteByTaskId = new Map();
  teilschrittRes.rows.forEach(ts => {
    teilschritteByTaskId.set(Number(ts.aufgabe_id), {
      gesamt: Number(ts.gesamt) || 0,
      erledigt: Number(ts.erledigt) || 0
    });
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
    const projMeta = projectByTaskId.get(idNum) || {
      projekt_id: null,
      projekt_name: null,
      projekt_farbe: null
    };
    const tsMeta = teilschritteByTaskId.get(idNum) || { gesamt: 0, erledigt: 0 };

    return {
      ...row,
      ...projMeta,
      beschreibung: sanitizeRichHtml(row.beschreibung),
      gruppe_id: gid,
      alle_empfaenger: alleEmpfaenger,
      chat_anzahl: chatCountByGroup.get(gid) || 0,
      chat_ungelesen: unreadByGroup.get(gid) || 0,
      teilschritte_gesamt: tsMeta.gesamt,
      teilschritte_erledigt: tsMeta.erledigt
    };
  });
}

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

function sanitizeFilename(rawName) {
  const base = path.basename(String(rawName || 'datei').replace(/\\/g, '/'));
  const cleaned = base
    .replace(/[\0-\x1f\x7f<>:"/\\|?*]+/g, '_')
    .replace(/^\.+/, '')
    .trim();
  if (!cleaned) return 'datei';
  if (cleaned.length <= 180) return cleaned;
  const ext = path.extname(cleaned).slice(0, 20);
  const stem = cleaned.slice(0, 180 - ext.length);
  return `${stem}${ext}`;
}

function buildContentDisposition(filename) {
  const safe = sanitizeFilename(filename);
  const asciiFallback = safe.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const encoded = encodeURIComponent(safe).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

function sanitizeMimeType(rawMime) {
  const m = String(rawMime || '').split(';')[0].trim().toLowerCase();
  if (!/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(m)) {
    return 'application/octet-stream';
  }

  if (['text/html', 'application/xhtml+xml', 'image/svg+xml', 'text/javascript', 'application/javascript', 'text/xml', 'application/xml'].includes(m)) {
    return 'application/octet-stream';
  }
  return m;
}

function stripHtmlToText(html) {
  const clean = sanitizeRichHtml(html);
  if (!clean) return '';
  return clean
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function escapeCsvCell(value) {
  let s = String(value ?? '').replace(/\0/g, '').replace(/\r\n?/g, '\n');
  if (/^[=+\-@\t\r]/.test(s)) {
    s = `'${s}`;
  }
  return `"${s.replace(/"/g, '""')}"`;
}

function extractDateKey(value) {
  if (!value) return null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    const m = trimmed.match(/^(\d{4}-\d{2}-\d{2})/);
    if (m) return m[1];
  }
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  const y = d.getFullYear();
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const da = String(d.getDate()).padStart(2, '0');
  return `${y}-${mo}-${da}`;
}

function addDaysToDateKey(dateKey, days) {
  const [y, m, d] = dateKey.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

function formatGermanDate(value) {
  const dk = extractDateKey(value);
  if (!dk) return '';
  const [y, m, d] = dk.split('-');
  return `${d}.${m}.${y}`;
}

function formatGermanDateTime(value) {
  if (!value) return '';
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('de-DE', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Europe/Berlin'
  });
}

function escapeIcsText(value) {
  return String(value ?? '')
    .replace(/[\0-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\n/g, '\\n');
}

function foldIcsLine(line) {
  const maxBytes = 75;
  const parts = [];
  let current = '';
  let currentBytes = 0;

  for (const ch of line) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    const limit = parts.length === 0 ? maxBytes : maxBytes - 1;
    if (currentBytes + chBytes > limit && current.length > 0) {
      parts.push(current);
      current = ch;
      currentBytes = chBytes;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  parts.push(current);
  return parts.join('\r\n ');
}

function formatIcsUtcStamp(date) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return formatIcsUtcStamp(new Date());
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}` +
    `T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`
  );
}

async function loadFilteredTasksForExport(user, query = {}, { requireDueDate = false } = {}) {
  const isBoss = user.rolle === 'vorgesetzter';
  const where = [];
  const params = [];
  const addParam = (val) => {
    params.push(val);
    return `$${params.length}`;
  };

  let projektId = null;
  if (query.projekt_id !== undefined && query.projekt_id !== null && query.projekt_id !== '') {
    const parsedProjekt = Number(query.projekt_id);
    if (!Number.isInteger(parsedProjekt) || parsedProjekt <= 0) {
      return { errorStatus: 400, error: 'Ungültige Projekt-ID' };
    }
    const access = await getProjectAccess(parsedProjekt, user);
    if (access.errorStatus) {
      return { errorStatus: access.errorStatus, error: access.error };
    }
    projektId = parsedProjekt;
    where.push(`a.projekt_id = ${addParam(projektId)}`);
  }

  if (projektId === null) {
    if (!isBoss) {
      const uidRef = addParam(user.id);
      where.push(`v.empfaenger_id = ${uidRef}`);
      where.push(`(v.status != 'erledigt' OR v.erledigt_am IS NULL OR v.erledigt_am >= NOW() - INTERVAL '24 hours')`);
    } else if (query.alle !== '1') {
      const daysRef = addParam(HISTORY_DAYS);
      where.push(`(v.status != 'erledigt' OR v.erledigt_am IS NULL OR v.erledigt_am >= NOW() - (${daysRef} * INTERVAL '1 day'))`);
    }

    if (isBoss && query.bereich === 'mine') {
      where.push(`v.empfaenger_id = ${addParam(user.id)}`);
    } else if (isBoss && query.bereich === 'employees') {
      where.push(`v.empfaenger_id <> ${addParam(user.id)}`);
    }

    if (isBoss && query.empfaenger_id && query.empfaenger_id !== 'alle') {
      const eid = Number(query.empfaenger_id);
      if (!Number.isInteger(eid) || eid <= 0) {
        return { errorStatus: 400, error: 'Ungültige Mitarbeiter-ID' };
      }
      where.push(`v.empfaenger_id = ${addParam(eid)}`);
    }

    if (isBoss && typeof query.abteilung === 'string' && query.abteilung.trim() && query.abteilung !== 'alle') {
      const abt = query.abteilung.trim();
      if (abt === '__none__') {
        where.push(`(v.empfaenger_abteilung IS NULL OR TRIM(v.empfaenger_abteilung) = '')`);
      } else {
        where.push(`v.empfaenger_abteilung = ${addParam(abt.slice(0, 120))}`);
      }
    }
  }

  const filter = typeof query.status === 'string' ? query.status.trim() : '';
  if (filter === 'offen') {
    where.push(`v.status != 'erledigt'`);
  } else if (filter === 'erledigt') {
    where.push(`v.status = 'erledigt'`);
  } else if (filter === 'in_bearbeitung') {
    where.push(`v.status = 'in_bearbeitung'`);
  } else if (filter === 'vorgesetzter') {
    where.push(`v.herkunft_typ = 'vom_vorgesetzten'`);
  } else if (filter === 'selbst') {
    where.push(`v.herkunft_typ = 'selbst_festgelegt'`);
  }

  if (requireDueDate) {
    where.push(`v.faellig_am IS NOT NULL`);
  }

  const sql = `
    SELECT v.*, p.name AS projekt_name
    FROM v_aufgaben_uebersicht v
    JOIN aufgaben a ON a.id = v.id
    LEFT JOIN projekte p ON p.id = a.projekt_id
    ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY v.faellig_am ASC NULLS LAST, v.erteilt_am DESC, v.id DESC
  `;

  const result = await pool.query(sql, params);
  let rows = result.rows;

  const rawSearch = typeof query.suche === 'string' ? query.suche.trim().slice(0, 200) : '';
  if (rawSearch) {
    const tokens = rawSearch.toLowerCase().split(/\s+/).filter(Boolean);
    rows = rows.filter(r => {
      const hay = `${r.titel || ''} ${stripHtmlToText(r.beschreibung)} ${r.empfaenger_name || ''} ${r.auftraggeber_name || ''} ${r.projekt_name || ''}`.toLowerCase();
      return tokens.every(tok => hay.includes(tok));
    });
  }

  return { rows, projektId };
}

async function getProjectAccess(projektId, user) {
  const pid = Number(projektId);
  if (!Number.isInteger(pid) || pid <= 0) {
    return { errorStatus: 400, error: 'Ungültige Projekt-ID' };
  }
  const projRes = await pool.query(
    `SELECT p.*, (m.vorname || ' ' || m.nachname) AS erstellt_von_name
     FROM projekte p
     LEFT JOIN mitarbeiter m ON m.id = p.erstellt_von
     WHERE p.id = $1`,
    [pid]
  );
  if (projRes.rowCount === 0) {
    return { errorStatus: 404, error: 'Projekt nicht gefunden' };
  }
  const projekt = projRes.rows[0];
  const memRes = await pool.query(
    'SELECT rolle FROM projekt_mitglieder WHERE projekt_id = $1 AND mitarbeiter_id = $2',
    [pid, user.id]
  );
  const memberRole = memRes.rows[0]?.rolle || null;
  const isBoss = user.rolle === 'vorgesetzter';
  const isCreator = Number(projekt.erstellt_von) === Number(user.id);
  const isLead = memberRole === 'leitung' || isCreator || isBoss;

  if (!isBoss && !memberRole && !isCreator) {
    return { errorStatus: 403, error: 'Kein Zugriff auf dieses Projekt' };
  }
  return { projekt, memberRole, isLead, isBoss };
}

async function markProjectChatReadUpTo(projektId, userId, lastMessageId) {
  const pid = Number(projektId);
  const uid = Number(userId);
  const maxId = Number(lastMessageId);
  if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(uid) || uid <= 0 || !Number.isInteger(maxId) || maxId <= 0) {
    return;
  }
  await pool.query(
    `INSERT INTO projekt_chat_gelesen (projekt_id, mitarbeiter_id, zuletzt_gelesen_id, aktualisiert_am)
     VALUES ($1, $2, $3, NOW())
     ON CONFLICT (projekt_id, mitarbeiter_id)
     DO UPDATE SET
       zuletzt_gelesen_id = GREATEST(projekt_chat_gelesen.zuletzt_gelesen_id, EXCLUDED.zuletzt_gelesen_id),
       aktualisiert_am = NOW()`,
    [pid, uid, maxId]
  );
}

async function markDirectChatReadUpTo(leserId, partnerId, lastMessageId) {
  const lid = Number(leserId);
  const pid = Number(partnerId);
  const maxId = Number(lastMessageId);
  if (!Number.isInteger(lid) || lid <= 0 || !Number.isInteger(pid) || pid <= 0 || !Number.isInteger(maxId) || maxId <= 0) {
    return;
  }
  await pool.query(
    `INSERT INTO direkt_chat_gelesen (leser_id, partner_id, zuletzt_gelesen_id, aktualisiert_am)
     VALUES ($1, $2, $3, NOW())
     ON CONFLICT (leser_id, partner_id)
     DO UPDATE SET
       zuletzt_gelesen_id = GREATEST(direkt_chat_gelesen.zuletzt_gelesen_id, EXCLUDED.zuletzt_gelesen_id),
       aktualisiert_am = NOW()`,
    [lid, pid, maxId]
  );
}

async function enrichProjects(rows, user) {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  const projectIds = rows.map(r => Number(r.id)).filter(n => Number.isInteger(n) && n > 0);
  if (projectIds.length === 0) return [];

  const [membersRes, taskStatsRes, fileStatsRes, chatStatsRes, unreadRes] = await Promise.all([
    pool.query(
      `SELECT pm.projekt_id,
              pm.mitarbeiter_id AS id,
              pm.rolle AS projekt_rolle,
              m.vorname,
              m.nachname,
              (m.vorname || ' ' || m.nachname) AS name,
              m.rolle,
              a.name AS abteilung
       FROM projekt_mitglieder pm
       JOIN mitarbeiter m ON m.id = pm.mitarbeiter_id
       LEFT JOIN abteilungen a ON a.id = m.abteilung_id
       WHERE pm.projekt_id = ANY($1::int[])
       ORDER BY (pm.rolle = 'leitung') DESC, m.nachname ASC, m.vorname ASC`,
      [projectIds]
    ),
    pool.query(
      `SELECT projekt_id,
              COUNT(*)::int AS gesamt,
              COUNT(*) FILTER (WHERE status <> 'erledigt')::int AS offen,
              COUNT(*) FILTER (WHERE status = 'erledigt')::int AS erledigt
       FROM aufgaben
       WHERE projekt_id = ANY($1::int[])
       GROUP BY projekt_id`,
      [projectIds]
    ),
    pool.query(
      `SELECT projekt_id, COUNT(*)::int AS cnt, COALESCE(SUM(groesse_bytes), 0)::bigint AS bytes
       FROM projekt_dateien
       WHERE projekt_id = ANY($1::int[])
       GROUP BY projekt_id`,
      [projectIds]
    ),
    pool.query(
      `SELECT projekt_id, COUNT(*)::int AS cnt
       FROM projekt_nachrichten
       WHERE projekt_id = ANY($1::int[])
       GROUP BY projekt_id`,
      [projectIds]
    ),
    pool.query(
      `SELECT n.projekt_id, COUNT(*)::int AS cnt
       FROM projekt_nachrichten n
       LEFT JOIN projekt_chat_gelesen g
         ON g.projekt_id = n.projekt_id
        AND g.mitarbeiter_id = $2
       WHERE n.projekt_id = ANY($1::int[])
         AND n.sender_id <> $2
         AND n.id > COALESCE(g.zuletzt_gelesen_id, 0)
       GROUP BY n.projekt_id`,
      [projectIds, user.id]
    )
  ]);

  const membersByProj = new Map();
  membersRes.rows.forEach(m => {
    const pid = Number(m.projekt_id);
    if (!membersByProj.has(pid)) membersByProj.set(pid, []);
    membersByProj.get(pid).push({
      id: Number(m.id),
      vorname: m.vorname,
      nachname: m.nachname,
      name: m.name,
      rolle: m.rolle,
      projekt_rolle: m.projekt_rolle,
      abteilung: m.abteilung || ''
    });
  });

  const taskStatsByProj = new Map(taskStatsRes.rows.map(r => [Number(r.projekt_id), r]));
  const fileStatsByProj = new Map(fileStatsRes.rows.map(r => [Number(r.projekt_id), r]));
  const chatStatsByProj = new Map(chatStatsRes.rows.map(r => [Number(r.projekt_id), Number(r.cnt) || 0]));
  const unreadByProj = new Map(unreadRes.rows.map(r => [Number(r.projekt_id), Number(r.cnt) || 0]));

  return rows.map(row => {
    const pid = Number(row.id);
    const members = membersByProj.get(pid) || [];
    const ts = taskStatsByProj.get(pid) || { gesamt: 0, offen: 0, erledigt: 0 };
    const fsStats = fileStatsByProj.get(pid) || { cnt: 0, bytes: 0 };
    const isCreator = Number(row.erstellt_von) === Number(user.id);
    const myMembership = members.find(m => m.id === Number(user.id));
    const canManage = user.rolle === 'vorgesetzter' || isCreator || myMembership?.projekt_rolle === 'leitung';

    return {
      ...row,
      id: pid,
      erstellt_von: Number(row.erstellt_von),
      mitglieder: members,
      aufgaben_gesamt: Number(ts.gesamt) || 0,
      aufgaben_offen: Number(ts.offen) || 0,
      aufgaben_erledigt: Number(ts.erledigt) || 0,
      dateien_anzahl: Number(fsStats.cnt) || 0,
      dateien_bytes: Number(fsStats.bytes) || 0,
      chat_anzahl: chatStatsByProj.get(pid) || 0,
      chat_ungelesen: unreadByProj.get(pid) || 0,
      kann_verwalten: canManage
    };
  });
}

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
      if (demoPasswort && demoPasswort.length >= 12 && !BLOCKED_PASSWORDS.has(demoPasswort)) {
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

    await pool.query(`ALTER TABLE mitarbeiter ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 0;`);
    await pool.query(`ALTER TABLE mitarbeiter ADD COLUMN IF NOT EXISTS email_bestaetigt BOOLEAN NOT NULL DEFAULT TRUE;`);
    await pool.query(`ALTER TABLE mitarbeiter ADD COLUMN IF NOT EXISTS freigegeben BOOLEAN NOT NULL DEFAULT TRUE;`);
    await pool.query(`ALTER TABLE mitarbeiter ADD COLUMN IF NOT EXISTS profilbild_daten BYTEA;`);
    await pool.query(`ALTER TABLE mitarbeiter ADD COLUMN IF NOT EXISTS profilbild_mime VARCHAR(50);`);
    await pool.query(`ALTER TABLE mitarbeiter ADD COLUMN IF NOT EXISTS profilbild_version INTEGER NOT NULL DEFAULT 0;`);
    await pool.query(`ALTER TABLE mitarbeiter ADD COLUMN IF NOT EXISTS deaktiviert_am TIMESTAMPTZ;`);
    await pool.query(`ALTER TABLE mitarbeiter ADD COLUMN IF NOT EXISTS deaktiviert_von INTEGER REFERENCES mitarbeiter(id) ON DELETE SET NULL;`);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS mitarbeiter_verlauf (
        id SERIAL PRIMARY KEY,
        mitarbeiter_id INTEGER NOT NULL REFERENCES mitarbeiter(id) ON DELETE CASCADE,
        geaendert_von INTEGER REFERENCES mitarbeiter(id) ON DELETE SET NULL,
        aktion VARCHAR(50) NOT NULL,
        alter_wert TEXT,
        neuer_wert TEXT,
        zeitstempel TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_mitarbeiter_verlauf_mid ON mitarbeiter_verlauf(mitarbeiter_id, id DESC);`);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS auth_tokens (
        token_hash TEXT PRIMARY KEY,
        mitarbeiter_id INTEGER NOT NULL REFERENCES mitarbeiter(id) ON DELETE CASCADE,
        typ TEXT NOT NULL CHECK (typ IN ('verify', 'reset')),
        gueltig_bis TIMESTAMPTZ NOT NULL
      );
    `);

    await pool.query(`ALTER TABLE aufgaben_verlauf DROP CONSTRAINT IF EXISTS aufgaben_verlauf_aufgabe_id_fkey;`);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS projekte (
        id SERIAL PRIMARY KEY,
        name VARCHAR(160) NOT NULL,
        beschreibung TEXT,
        farbe VARCHAR(20) NOT NULL DEFAULT '#0071e3',
        status VARCHAR(20) NOT NULL DEFAULT 'aktiv'
          CHECK (status IN ('aktiv', 'abgeschlossen', 'archiviert')),
        erstellt_von INTEGER NOT NULL REFERENCES mitarbeiter(id) ON DELETE RESTRICT,
        erstellt_am TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        aktualisiert_am TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS projekt_mitglieder (
        projekt_id INTEGER NOT NULL REFERENCES projekte(id) ON DELETE CASCADE,
        mitarbeiter_id INTEGER NOT NULL REFERENCES mitarbeiter(id) ON DELETE CASCADE,
        rolle VARCHAR(20) NOT NULL DEFAULT 'mitglied'
          CHECK (rolle IN ('leitung', 'mitglied')),
        hinzugefuegt_am TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (projekt_id, mitarbeiter_id)
      );
    `);
    await pool.query(`ALTER TABLE aufgaben ADD COLUMN IF NOT EXISTS projekt_id INTEGER REFERENCES projekte(id) ON DELETE SET NULL;`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_aufgaben_projekt_id ON aufgaben(projekt_id);`);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS projekt_nachrichten (
        id SERIAL PRIMARY KEY,
        projekt_id INTEGER NOT NULL REFERENCES projekte(id) ON DELETE CASCADE,
        sender_id INTEGER NOT NULL REFERENCES mitarbeiter(id) ON DELETE CASCADE,
        text TEXT NOT NULL DEFAULT '',
        erstellt_am TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_projekt_nachrichten_projekt ON projekt_nachrichten(projekt_id, id);`);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS projekt_chat_gelesen (
        projekt_id INTEGER NOT NULL REFERENCES projekte(id) ON DELETE CASCADE,
        mitarbeiter_id INTEGER NOT NULL REFERENCES mitarbeiter(id) ON DELETE CASCADE,
        zuletzt_gelesen_id INTEGER NOT NULL DEFAULT 0,
        aktualisiert_am TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (projekt_id, mitarbeiter_id)
      );
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS projekt_dateien (
        id SERIAL PRIMARY KEY,
        projekt_id INTEGER NOT NULL REFERENCES projekte(id) ON DELETE CASCADE,
        nachricht_id INTEGER REFERENCES projekt_nachrichten(id) ON DELETE CASCADE,
        hochgeladen_von INTEGER NOT NULL REFERENCES mitarbeiter(id) ON DELETE RESTRICT,
        dateiname VARCHAR(255) NOT NULL,
        mime_type VARCHAR(150) NOT NULL DEFAULT 'application/octet-stream',
        groesse_bytes BIGINT NOT NULL,
        erstellt_am TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_projekt_dateien_projekt ON projekt_dateien(projekt_id, id DESC);`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_projekt_dateien_nachricht ON projekt_dateien(nachricht_id);`);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS projekt_datei_chunks (
        datei_id INTEGER NOT NULL REFERENCES projekt_dateien(id) ON DELETE CASCADE,
        chunk_index INTEGER NOT NULL,
        daten BYTEA NOT NULL,
        PRIMARY KEY (datei_id, chunk_index)
      );
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS direkt_nachrichten (
        id SERIAL PRIMARY KEY,
        sender_id INTEGER NOT NULL REFERENCES mitarbeiter(id) ON DELETE CASCADE,
        empfaenger_id INTEGER NOT NULL REFERENCES mitarbeiter(id) ON DELETE CASCADE,
        text TEXT NOT NULL,
        erstellt_am TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CHECK (sender_id <> empfaenger_id)
      );
    `);
    await pool.query(`
      CREATE INDEX IF NOT EXISTS idx_direkt_nachrichten_pair
      ON direkt_nachrichten (LEAST(sender_id, empfaenger_id), GREATEST(sender_id, empfaenger_id), id);
    `);
    await pool.query(`
      CREATE INDEX IF NOT EXISTS idx_direkt_nachrichten_empfaenger
      ON direkt_nachrichten (empfaenger_id, sender_id, id);
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS direkt_chat_gelesen (
        leser_id INTEGER NOT NULL REFERENCES mitarbeiter(id) ON DELETE CASCADE,
        partner_id INTEGER NOT NULL REFERENCES mitarbeiter(id) ON DELETE CASCADE,
        zuletzt_gelesen_id INTEGER NOT NULL DEFAULT 0,
        aktualisiert_am TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (leser_id, partner_id)
      );
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS direkt_dateien (
        id SERIAL PRIMARY KEY,
        nachricht_id INTEGER REFERENCES direkt_nachrichten(id) ON DELETE CASCADE,
        sender_id INTEGER NOT NULL REFERENCES mitarbeiter(id) ON DELETE CASCADE,
        empfaenger_id INTEGER NOT NULL REFERENCES mitarbeiter(id) ON DELETE CASCADE,
        dateiname VARCHAR(255) NOT NULL,
        mime_type VARCHAR(150) NOT NULL DEFAULT 'application/octet-stream',
        groesse_bytes BIGINT NOT NULL,
        erstellt_am TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CHECK (sender_id <> empfaenger_id)
      );
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_direkt_dateien_nachricht ON direkt_dateien(nachricht_id);`);
    await pool.query(`
      CREATE INDEX IF NOT EXISTS idx_direkt_dateien_pair
      ON direkt_dateien (LEAST(sender_id, empfaenger_id), GREATEST(sender_id, empfaenger_id), id DESC);
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS direkt_datei_chunks (
        datei_id INTEGER NOT NULL REFERENCES direkt_dateien(id) ON DELETE CASCADE,
        chunk_index INTEGER NOT NULL,
        daten BYTEA NOT NULL,
        PRIMARY KEY (datei_id, chunk_index)
      );
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS aufgaben_teilschritte (
        id SERIAL PRIMARY KEY,
        aufgabe_id INTEGER NOT NULL REFERENCES aufgaben(id) ON DELETE CASCADE,
        text VARCHAR(300) NOT NULL,
        erledigt BOOLEAN NOT NULL DEFAULT FALSE,
        reihenfolge INTEGER NOT NULL DEFAULT 0,
        erstellt_von INTEGER REFERENCES mitarbeiter(id) ON DELETE SET NULL,
        erstellt_am TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        aktualisiert_am TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await pool.query(`
      CREATE INDEX IF NOT EXISTS idx_aufgaben_teilschritte_aufgabe
      ON aufgaben_teilschritte(aufgabe_id, reihenfolge, id);
    `);

    const { runMigrations } = require('./db/migrations');
    await runMigrations(pool);

    console.log('Datenbank-Migrationen sind aktuell.');

    const users = await pool.query('SELECT email, passwort_hash FROM mitarbeiter WHERE aktiv = TRUE');
    for (const u of users.rows) {
      if (await bcrypt.compare('Becker2026!', u.passwort_hash)) {
        console.warn(`WARNUNG: ${u.email} nutzt noch das alte Startpasswort (Anmeldung gesperrt). Neu setzen: node scripts/passwort-setzen.js ${u.email}`);
      }
    }
  } catch (err) {
    console.error('Fehler bei der Datenbank-Initialisierung / Migration:', err.message);
    process.exit(1);
  }
}

async function authMiddleware(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Nicht angemeldet' });
  }
  let payload;
  try {
    payload = jwt.verify(authHeader.split(' ')[1], JWT_SECRET, { algorithms: ['HS256'] });
  } catch (err) {
    return res.status(401).json({ error: 'Sitzung abgelaufen oder ungültig' });
  }
  try {
    const result = await pool.query(
      'SELECT id, vorname, nachname, rolle, abteilung_id, aktiv, freigegeben, token_version FROM mitarbeiter WHERE id = $1',
      [payload.id]
    );
    const user = result.rows[0];
    if (!user || !user.aktiv || !user.freigegeben || user.token_version !== payload.tv) {
      return res.status(401).json({ error: 'Sitzung abgelaufen oder ungültig' });
    }
    req.user = {
      id: user.id,
      rolle: user.rolle,
      abteilung_id: user.abteilung_id !== null ? Number(user.abteilung_id) : null,
      name: `${user.vorname} ${user.nachname}`
    };
    next();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Serverfehler bei der Anmeldung' });
  }
}

app.post('/api/login', loginIpLimiter, loginAccountLimiter, async (req, res) => {
  const email = typeof req.body?.email === 'string' ? req.body.email.trim() : '';
  const passwort = typeof req.body?.passwort === 'string' ? req.body.passwort : '';
  if (!email || !passwort) {
    return res.status(401).json({ error: 'E-Mail oder Passwort falsch' });
  }

  try {
    const result = await pool.query(
      `SELECT m.id, m.personalnummer, m.vorname, m.nachname, m.email,
              m.passwort_hash, m.rolle, m.token_version, m.email_bestaetigt, m.freigegeben,
              COALESCE(m.profilbild_version, 0)::int AS profilbild_version,
              (m.profilbild_daten IS NOT NULL) AS hat_profilbild,
              a.name AS abteilung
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

    if (BLOCKED_PASSWORDS.has(passwort)) {
      return res.status(403).json({ error: 'Das alte Startpasswort ist gesperrt. Bitte das Passwort zurücksetzen oder an die Administration wenden.' });
    }
    if (REQUIRE_EMAIL_VERIFICATION && !user.email_bestaetigt) {
      sendLinkEmailAsync(user.id, user.email, 'verify');
      return res.status(403).json({ error: 'Bitte zuerst die E-Mail-Adresse bestätigen. Wir haben einen neuen Link gesendet.' });
    }
    if (!user.freigegeben) {
      return res.status(403).json({ error: 'Ihr Konto wartet noch auf die Freigabe durch einen Vorgesetzten.' });
    }

    await pool.query('UPDATE mitarbeiter SET letzter_login = NOW() WHERE id = $1', [user.id]);

    const token = signToken(user);
    delete user.passwort_hash;
    delete user.token_version;
    delete user.email_bestaetigt;
    delete user.freigegeben;
    res.json({ token, user });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Serverfehler beim Login' });
  }
});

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
  const passwortFehler = validNewPassword(passwort);
  if (passwortFehler) {
    return res.status(400).json({ error: passwortFehler });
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

  const pending = {
    message: REQUIRE_EMAIL_VERIFICATION
      ? 'Registrierung eingegangen: Bitte zuerst den Link in der E-Mail bestätigen. Danach muss ein Vorgesetzter Ihr Konto freigeben.'
      : 'Registrierung eingegangen! Ihr Konto wird vor der ersten Anmeldung von einem Vorgesetzten freigegeben.'
  };

  try {
    const hash = await bcrypt.hash(passwort, 12);
    const pnr = 'BS-' + crypto.randomInt(3000, 10000);
    const sicherRolle = 'mitarbeiter';

    const insert = await pool.query(
      `INSERT INTO mitarbeiter (personalnummer, vorname, nachname, email, passwort_hash, rolle, abteilung_id, email_bestaetigt, freigegeben)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, FALSE)
       RETURNING id, personalnummer, vorname, nachname, email, rolle`,
      [pnr, vorname, nachname, email, hash, sicherRolle, abteilungId, !REQUIRE_EMAIL_VERIFICATION]
    );

    const user = insert.rows[0];
    if (REQUIRE_EMAIL_VERIFICATION) {
      sendLinkEmailAsync(user.id, user.email, 'verify');
    }
    return res.status(202).json(pending);
  } catch (err) {
    if (err.code === '23505') {
      return res.status(202).json(pending);
    }
    if (err.code === '23503') {
      return res.status(400).json({ error: 'Ungültige Abteilung' });
    }
    console.error(err);
    res.status(500).json({ error: 'Registrierung fehlgeschlagen' });
  }
});

app.get('/api/config', (req, res) => res.json({ passwortReset: MAIL_LINKS_ENABLED }));

app.post('/api/verify', mailLinkLimiter, async (req, res) => {
  const token = typeof req.body?.token === 'string' ? req.body.token : '';
  const passwort = typeof req.body?.passwort === 'string' ? req.body.passwort : '';
  try {
    const found = await pool.query(
      `SELECT m.id, m.passwort_hash FROM auth_tokens t
       JOIN mitarbeiter m ON m.id = t.mitarbeiter_id
       WHERE t.token_hash = $1 AND t.typ = 'verify' AND t.gueltig_bis > NOW()`,
      [sha256(token)]
    );
    const user = found.rows[0];
    if (!user) return res.status(400).json({ error: 'Der Link ist ungültig oder abgelaufen' });
    if (!(await bcrypt.compare(passwort, user.passwort_hash))) {
      return res.status(400).json({ error: 'Passwort falsch. Falls Sie das Konto nicht angelegt haben, nutzen Sie "Passwort vergessen".' });
    }
    await pool.query('UPDATE mitarbeiter SET email_bestaetigt = TRUE WHERE id = $1', [user.id]);
    await pool.query('DELETE FROM auth_tokens WHERE token_hash = $1', [sha256(token)]);
    res.json({ message: 'E-Mail-Adresse bestätigt. Sie können sich jetzt anmelden.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Bestätigung fehlgeschlagen' });
  }
});

app.post('/api/passwort-vergessen', mailLinkLimiter, (req, res) => {
  if (!MAIL_LINKS_ENABLED) return res.status(404).json({ error: 'Nicht verfügbar' });
  const email = typeof req.body?.email === 'string' ? req.body.email.trim() : '';
  res.json({ message: 'Falls ein Konto zu dieser Adresse besteht, wurde ein Link gesendet.' });

  pool.query('SELECT id, email FROM mitarbeiter WHERE LOWER(email) = LOWER($1) AND aktiv = TRUE', [email])
    .then(r => r.rows[0] && sendLinkEmail(r.rows[0].id, r.rows[0].email, 'reset'))
    .catch(err => console.error('Passwort-Reset-Fehler:', err.message));
});

app.post('/api/passwort-zuruecksetzen', mailLinkLimiter, async (req, res) => {
  const token = typeof req.body?.token === 'string' ? req.body.token : '';
  const passwort = typeof req.body?.passwort === 'string' ? req.body.passwort : '';
  const fehler = validNewPassword(passwort);
  if (fehler) return res.status(400).json({ error: fehler });
  try {
    const hash = await bcrypt.hash(passwort, 12);
    const used = await pool.query(
      `DELETE FROM auth_tokens WHERE token_hash = $1 AND typ = 'reset' AND gueltig_bis > NOW()
       RETURNING mitarbeiter_id`,
      [sha256(token)]
    );
    if (used.rowCount === 0) return res.status(400).json({ error: 'Der Link ist ungültig oder abgelaufen' });
    await pool.query(
      `UPDATE mitarbeiter SET passwort_hash = $1, email_bestaetigt = TRUE, token_version = token_version + 1
       WHERE id = $2`,
      [hash, used.rows[0].mitarbeiter_id]
    );
    res.json({ message: 'Passwort geändert. Sie können sich jetzt anmelden.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Zurücksetzen fehlgeschlagen' });
  }
});

app.post('/api/passwort', authMiddleware, passwordLimiter, async (req, res) => {
  const alt = typeof req.body?.alt === 'string' ? req.body.alt : '';
  const neu = typeof req.body?.neu === 'string' ? req.body.neu : '';
  const fehler = validNewPassword(neu);
  if (fehler) return res.status(400).json({ error: fehler });
  try {
    const found = await pool.query('SELECT passwort_hash FROM mitarbeiter WHERE id = $1', [req.user.id]);

    if (!(await bcrypt.compare(alt, found.rows[0].passwort_hash))) {
      return res.status(400).json({ error: 'Das aktuelle Passwort ist falsch' });
    }
    const updated = await pool.query(
      `UPDATE mitarbeiter SET passwort_hash = $1, token_version = token_version + 1
       WHERE id = $2 RETURNING id, token_version`,
      [await bcrypt.hash(neu, 12), req.user.id]
    );
    await pool.query("DELETE FROM auth_tokens WHERE mitarbeiter_id = $1 AND typ = 'reset'", [req.user.id]);
    res.json({ token: signToken(updated.rows[0]) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Passwort konnte nicht geändert werden' });
  }
});

app.get('/api/mitarbeiter', authMiddleware, async (req, res) => {
  if (req.user.rolle !== 'vorgesetzter') {
    return res.status(403).json({ error: 'Nur Vorgesetzte dürfen die Mitarbeiterliste abrufen' });
  }

  const inklInaktiv = req.query.inkl_inaktiv === '1';
  try {
    const result = await pool.query(
      `SELECT m.id, m.vorname, m.nachname, m.email, m.rolle,
              m.abteilung_id, m.aktiv, m.deaktiviert_am,
              COALESCE(m.profilbild_version, 0)::int AS profilbild_version,
              (m.profilbild_daten IS NOT NULL) AS hat_profilbild,
              a.name AS abteilung
       FROM mitarbeiter m
       LEFT JOIN abteilungen a ON m.abteilung_id = a.id
       WHERE m.freigegeben = TRUE
         ${inklInaktiv ? '' : 'AND m.aktiv = TRUE'}
       ORDER BY m.aktiv DESC, m.nachname ASC, m.vorname ASC`
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Mitarbeiter konnten nicht geladen werden' });
  }
});

const ALLOWED_AVATAR_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const MAX_AVATAR_BYTES = 5 * 1024 * 1024;

app.get('/api/mitarbeiter/:id/profilbild', async (req, res) => {
  const targetId = Number(req.params.id);
  if (!Number.isInteger(targetId) || targetId <= 0) {
    return res.status(400).end();
  }
  try {
    const found = await pool.query(
      `SELECT profilbild_daten, profilbild_mime
       FROM mitarbeiter
       WHERE id = $1 AND aktiv = TRUE AND freigegeben = TRUE AND profilbild_daten IS NOT NULL`,
      [targetId]
    );
    if (found.rowCount === 0) return res.status(404).end();
    const row = found.rows[0];
    const mime = ALLOWED_AVATAR_MIMES.has(row.profilbild_mime) ? row.profilbild_mime : 'image/jpeg';
    res.setHeader('Content-Type', mime);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.send(row.profilbild_daten);
  } catch (err) {
    console.error(err);
    res.status(500).end();
  }
});

app.post('/api/profilbild', authMiddleware, uploadLimiter, (req, res) => {
  const contentType = String(req.headers['content-type'] || '');
  if (!contentType.toLowerCase().includes('multipart/form-data')) {
    return res.status(400).json({ error: 'Profilbild muss als multipart/form-data gesendet werden' });
  }

  let busboy;
  try {
    busboy = Busboy({
      headers: req.headers,
      limits: { fileSize: MAX_AVATAR_BYTES, files: 1, fields: 2 }
    });
  } catch (_) {
    return res.status(400).json({ error: 'Ungültige Upload-Anfrage' });
  }

  const chunks = [];
  let total = 0;
  let mime = '';
  let fileSeen = false;
  let tooLarge = false;
  let invalidType = false;
  let responded = false;

  const done = (status, body) => {
    if (responded) return;
    responded = true;
    if (!res.headersSent) res.status(status).json(body);
  };

  busboy.on('file', (fieldname, stream, info) => {
    if (fileSeen || fieldname !== 'bild') {
      stream.resume();
      return;
    }
    fileSeen = true;
    mime = String(info?.mimeType || '').split(';')[0].trim().toLowerCase();
    if (!ALLOWED_AVATAR_MIMES.has(mime)) {
      invalidType = true;
      stream.resume();
      return;
    }
    stream.on('limit', () => {
      tooLarge = true;
      stream.resume();
    });
    stream.on('data', (chunk) => {
      if (tooLarge || invalidType) return;
      total += chunk.length;
      if (total > MAX_AVATAR_BYTES) {
        tooLarge = true;
        return;
      }
      chunks.push(chunk);
    });
  });

  busboy.on('error', () => done(400, { error: 'Upload fehlgeschlagen' }));

  busboy.on('finish', async () => {
    if (invalidType) return done(400, { error: 'Nur JPG, PNG, WebP oder GIF Bilder sind erlaubt.' });
    if (tooLarge) return done(413, { error: 'Das Bild darf maximal 5 MB groß sein.' });
    if (!fileSeen || total === 0) return done(400, { error: 'Bitte ein gültiges Bild auswählen.' });
    try {
      const buf = Buffer.concat(chunks, total);
      const updated = await pool.query(
        `UPDATE mitarbeiter
         SET profilbild_daten = $1,
             profilbild_mime = $2,
             profilbild_version = COALESCE(profilbild_version, 0) + 1
         WHERE id = $3
         RETURNING profilbild_version`,
        [buf, mime, req.user.id]
      );
      done(200, {
        success: true,
        hat_profilbild: true,
        profilbild_version: Number(updated.rows[0]?.profilbild_version || 1)
      });
    } catch (err) {
      console.error(err);
      done(500, { error: 'Profilbild konnte nicht gespeichert werden' });
    }
  });

  req.pipe(busboy);
});

app.delete('/api/profilbild', authMiddleware, async (req, res) => {
  try {
    const updated = await pool.query(
      `UPDATE mitarbeiter
       SET profilbild_daten = NULL,
           profilbild_mime = NULL,
           profilbild_version = COALESCE(profilbild_version, 0) + 1
       WHERE id = $1
       RETURNING profilbild_version`,
      [req.user.id]
    );
    res.json({
      success: true,
      hat_profilbild: false,
      profilbild_version: Number(updated.rows[0]?.profilbild_version || 1)
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Profilbild konnte nicht entfernt werden' });
  }
});

app.get('/api/mitarbeiter/ausstehend', authMiddleware, async (req, res) => {
  if (req.user.rolle !== 'vorgesetzter') {
    return res.status(403).json({ error: 'Nur Vorgesetzte dürfen offene Freigaben abrufen' });
  }
  try {
    const result = await pool.query(
      `SELECT m.id, m.vorname, m.nachname, m.email, m.erstellt_am, m.email_bestaetigt, a.name AS abteilung
       FROM mitarbeiter m
       LEFT JOIN abteilungen a ON m.abteilung_id = a.id
       WHERE m.aktiv = TRUE AND m.freigegeben = FALSE
       ORDER BY m.erstellt_am ASC, m.id ASC`
    );
    res.json(result.rows.map(r => ({
      id: Number(r.id),
      vorname: r.vorname,
      nachname: r.nachname,
      email: r.email,
      abteilung: r.abteilung || '',
      email_bestaetigt: Boolean(r.email_bestaetigt),
      erstellt_am: r.erstellt_am
    })));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Ausstehende Konten konnten nicht geladen werden' });
  }
});

app.post('/api/mitarbeiter/:id/freigeben', authMiddleware, async (req, res) => {
  if (req.user.rolle !== 'vorgesetzter') {
    return res.status(403).json({ error: 'Nur Vorgesetzte dürfen Konten freigeben' });
  }
  const targetId = Number(req.params.id);
  if (!Number.isInteger(targetId) || targetId <= 0) {
    return res.status(400).json({ error: 'Ungültige Mitarbeiter-ID' });
  }
  try {
    const updated = await pool.query(
      `UPDATE mitarbeiter
       SET freigegeben = TRUE
       WHERE id = $1 AND aktiv = TRUE AND freigegeben = FALSE
       RETURNING id, vorname, nachname, email`,
      [targetId]
    );
    if (updated.rowCount === 0) {
      return res.status(404).json({ error: 'Ausstehendes Konto nicht gefunden' });
    }
    res.json({ success: true, user: updated.rows[0] });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Konto konnte nicht freigegeben werden' });
  }
});

app.delete('/api/mitarbeiter/:id/ablehnen', authMiddleware, async (req, res) => {
  if (req.user.rolle !== 'vorgesetzter') {
    return res.status(403).json({ error: 'Nur Vorgesetzte dürfen Konten ablehnen' });
  }
  const targetId = Number(req.params.id);
  if (!Number.isInteger(targetId) || targetId <= 0) {
    return res.status(400).json({ error: 'Ungültige Mitarbeiter-ID' });
  }
  try {
    const removed = await pool.query(
      `DELETE FROM mitarbeiter
       WHERE id = $1 AND freigegeben = FALSE
       RETURNING id`,
      [targetId]
    );
    if (removed.rowCount === 0) {
      return res.status(404).json({ error: 'Ausstehendes Konto nicht gefunden' });
    }
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Konto konnte nicht abgelehnt werden' });
  }
});

app.patch('/api/mitarbeiter/:id', authMiddleware, adminActionLimiter, async (req, res) => {
  if (req.user.rolle !== 'vorgesetzter') {
    return res.status(403).json({ error: 'Nur Vorgesetzte dürfen Mitarbeiterkonten verwalten' });
  }

  const targetId = Number(req.params.id);
  if (!Number.isInteger(targetId) || targetId <= 0) {
    return res.status(400).json({ error: 'Ungültige Mitarbeiter-ID' });
  }

  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const hasRolle = Object.prototype.hasOwnProperty.call(body, 'rolle');
  const hasAbteilung = Object.prototype.hasOwnProperty.call(body, 'abteilung_id');
  const hasAktiv = Object.prototype.hasOwnProperty.call(body, 'aktiv');

  if (!hasRolle && !hasAbteilung && !hasAktiv) {
    return res.status(400).json({ error: 'Keine Änderungen übermittelt' });
  }

  let nextRolleInput;
  if (hasRolle) {
    nextRolleInput = typeof body.rolle === 'string' ? body.rolle.trim() : '';
    if (!VALID_ROLLEN.has(nextRolleInput)) {
      return res.status(400).json({ error: 'Ungültige Rolle' });
    }
  }

  let nextAbteilungInput = null;
  if (hasAbteilung) {
    if (body.abteilung_id === null || body.abteilung_id === '') {
      nextAbteilungInput = null;
    } else {
      const parsedAbt = Number(body.abteilung_id);
      if (!Number.isInteger(parsedAbt) || parsedAbt <= 0) {
        return res.status(400).json({ error: 'Ungültige Abteilung' });
      }
      nextAbteilungInput = parsedAbt;
    }
  }

  if (hasAktiv && typeof body.aktiv !== 'boolean') {
    return res.status(400).json({ error: 'Ungültiger Konto-Status' });
  }

  const isSelf = targetId === Number(req.user.id);
  if (isSelf && hasAktiv && body.aktiv === false) {
    return res.status(400).json({ error: 'Sie können Ihr eigenes Konto nicht deaktivieren' });
  }
  if (isSelf && hasRolle && nextRolleInput !== req.user.rolle) {
    return res.status(400).json({ error: 'Sie können Ihre eigene Rolle nicht selbst ändern' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const targetRes = await client.query(
      `SELECT id, vorname, nachname, email, rolle, abteilung_id, aktiv, freigegeben, deaktiviert_am
       FROM mitarbeiter
       WHERE id = $1 AND freigegeben = TRUE
       FOR UPDATE`,
      [targetId]
    );
    if (targetRes.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Mitarbeiterkonto nicht gefunden' });
    }

    const current = targetRes.rows[0];
    const nextRolle = hasRolle ? nextRolleInput : current.rolle;
    const nextAbteilungId = hasAbteilung
      ? nextAbteilungInput
      : (current.abteilung_id === null ? null : Number(current.abteilung_id));
    const currentAbteilungId = current.abteilung_id === null ? null : Number(current.abteilung_id);
    const nextAktiv = hasAktiv ? body.aktiv : Boolean(current.aktiv);

    if (hasAbteilung && nextAbteilungId !== null) {
      const abtCheck = await client.query('SELECT id FROM abteilungen WHERE id = $1', [nextAbteilungId]);
      if (abtCheck.rowCount === 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Ausgewählte Abteilung existiert nicht' });
      }
    }

    const losesActiveBoss =
      current.rolle === 'vorgesetzter' &&
      Boolean(current.aktiv) &&
      (nextRolle !== 'vorgesetzter' || !nextAktiv);

    if (losesActiveBoss) {
      const bossesRes = await client.query(
        `SELECT id FROM mitarbeiter
         WHERE rolle = 'vorgesetzter' AND aktiv = TRUE AND freigegeben = TRUE
         FOR UPDATE`
      );
      const remainingBosses = bossesRes.rows.filter(r => Number(r.id) !== targetId).length;
      if (remainingBosses === 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Mindestens ein aktiver Vorgesetzter muss erhalten bleiben' });
      }
    }

    const rolleChanged = nextRolle !== current.rolle;
    const abteilungChanged = nextAbteilungId !== currentAbteilungId;
    const aktivChanged = nextAktiv !== Boolean(current.aktiv);

    if (!rolleChanged && !abteilungChanged && !aktivChanged) {
      await client.query('ROLLBACK');
      const sameRes = await pool.query(
        `SELECT m.id, m.vorname, m.nachname, m.email, m.rolle,
                m.abteilung_id, m.aktiv, m.deaktiviert_am,
                COALESCE(m.profilbild_version, 0)::int AS profilbild_version,
                (m.profilbild_daten IS NOT NULL) AS hat_profilbild,
                a.name AS abteilung
         FROM mitarbeiter m
         LEFT JOIN abteilungen a ON m.abteilung_id = a.id
         WHERE m.id = $1`,
        [targetId]
      );
      return res.json({ success: true, changed: false, user: sameRes.rows[0] });
    }

    const invalidateTokens = rolleChanged || !nextAktiv;
    const deaktiviertAmSql = !nextAktiv && aktivChanged
      ? 'NOW()'
      : (nextAktiv ? 'NULL' : 'deaktiviert_am');
    const deaktiviertVonSql = !nextAktiv && aktivChanged
      ? '$5'
      : (nextAktiv ? 'NULL' : 'deaktiviert_von');

    const updateParams = [nextRolle, nextAbteilungId, nextAktiv, targetId];
    if (!nextAktiv && aktivChanged) updateParams.push(req.user.id);

    await client.query(
      `UPDATE mitarbeiter
       SET rolle = $1,
           abteilung_id = $2,
           aktiv = $3,
           deaktiviert_am = ${deaktiviertAmSql},
           deaktiviert_von = ${deaktiviertVonSql},
           token_version = token_version + ${invalidateTokens ? 1 : 0},
           aktualisiert_am = NOW()
       WHERE id = $4`,
      updateParams
    );

    if (!nextAktiv && aktivChanged) {
      await client.query('DELETE FROM auth_tokens WHERE mitarbeiter_id = $1', [targetId]);
    }

    if (rolleChanged) {
      await logMitarbeiterVerlauf(client, targetId, req.user.id, 'ROLLE_GEAENDERT', current.rolle, nextRolle);
    }
    if (abteilungChanged) {
      await logMitarbeiterVerlauf(client, targetId, req.user.id, 'ABTEILUNG_GEAENDERT', currentAbteilungId, nextAbteilungId);
    }
    if (aktivChanged) {
      await logMitarbeiterVerlauf(
        client,
        targetId,
        req.user.id,
        nextAktiv ? 'REAKTIVIERT' : 'DEAKTIVIERT',
        current.aktiv ? 'aktiv' : 'inaktiv',
        nextAktiv ? 'aktiv' : 'inaktiv'
      );
    }

    await client.query('COMMIT');

    const refreshed = await pool.query(
      `SELECT m.id, m.vorname, m.nachname, m.email, m.rolle,
              m.abteilung_id, m.aktiv, m.deaktiviert_am,
              COALESCE(m.profilbild_version, 0)::int AS profilbild_version,
              (m.profilbild_daten IS NOT NULL) AS hat_profilbild,
              a.name AS abteilung
       FROM mitarbeiter m
       LEFT JOIN abteilungen a ON m.abteilung_id = a.id
       WHERE m.id = $1`,
      [targetId]
    );
    res.json({ success: true, changed: true, user: refreshed.rows[0] });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    if (err.code === '23503') {
      return res.status(400).json({ error: 'Ungültige Abteilung' });
    }
    console.error(err);
    res.status(500).json({ error: 'Mitarbeiterkonto konnte nicht aktualisiert werden' });
  } finally {
    client.release();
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
    } else if (req.query.alle !== '1') {
      query += `
        WHERE status != 'erledigt'
           OR erledigt_am IS NULL
           OR erledigt_am >= NOW() - ($1 * INTERVAL '1 day')
      `;
      params.push(HISTORY_DAYS);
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

app.get('/api/aufgaben/export.csv', authMiddleware, exportLimiter, async (req, res) => {
  try {
    const loaded = await loadFilteredTasksForExport(req.user, req.query);
    if (loaded.errorStatus) {
      return res.status(loaded.errorStatus).json({ error: loaded.error });
    }

    const headers = [
      'ID',
      'Titel',
      'Beschreibung',
      'Priorität',
      'Status',
      'Fällig am',
      'Empfänger',
      'Abteilung',
      'Auftraggeber',
      'Herkunft',
      'Projekt',
      'Erteilt am',
      'Erledigt am'
    ];

    const prioLabel = { hoch: 'Hoch', mittel: 'Mittel', niedrig: 'Niedrig' };
    const statusLabel = { offen: 'Offen', in_bearbeitung: 'In Bearbeitung', erledigt: 'Erledigt' };
    const herkunftLabel = { vom_vorgesetzten: 'Vom Vorgesetzten', selbst_festgelegt: 'Selbst festgelegt' };

    const lines = [headers.map(escapeCsvCell).join(';')];
    for (const r of loaded.rows) {
      lines.push([
        r.id,
        r.titel,
        stripHtmlToText(r.beschreibung),
        prioLabel[r.prioritaet] || r.prioritaet || '',
        statusLabel[r.status] || r.status || '',
        formatGermanDate(r.faellig_am),
        r.empfaenger_name || '',
        r.empfaenger_abteilung || '',
        r.auftraggeber_name || '',
        herkunftLabel[r.herkunft_typ] || r.herkunft_typ || '',
        r.projekt_name || '',
        formatGermanDateTime(r.erteilt_am),
        formatGermanDateTime(r.erledigt_am)
      ].map(escapeCsvCell).join(';'));
    }

    const today = extractDateKey(new Date()) || 'export';
    const filename = loaded.projektId
      ? `becker-solingen-projekt-${loaded.projektId}-aufgaben-${today}.csv`
      : `becker-solingen-aufgaben-${today}.csv`;

    const csvBody = '\uFEFF' + lines.join('\r\n') + '\r\n';
    const safeMime = sanitizeMimeType('text/csv');
    res.setHeader('Content-Type', `${safeMime}; charset=utf-8`);
    res.setHeader('Content-Disposition', buildContentDisposition(filename));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(Buffer.from(csvBody, 'utf8'));
  } catch (err) {
    console.error('CSV-Export-Fehler:', err);
    res.status(500).json({ error: 'CSV-Export fehlgeschlagen' });
  }
});

app.get('/api/aufgaben/kalender.ics', authMiddleware, exportLimiter, async (req, res) => {
  try {
    const loaded = await loadFilteredTasksForExport(req.user, req.query, { requireDueDate: true });
    if (loaded.errorStatus) {
      return res.status(loaded.errorStatus).json({ error: loaded.error });
    }

    const dtStamp = formatIcsUtcStamp(new Date());
    const calName = loaded.projektId
      ? `Becker Solingen – Projekt #${loaded.projektId}`
      : 'Becker Solingen – Aufgabenkalender';

    const icsLines = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Becker Solingen//Aufgabenportal//DE',
      'CALSCALE:GREGORIAN',
      'METHOD:PUBLISH',
      foldIcsLine(`X-WR-CALNAME:${escapeIcsText(calName)}`)
    ];

    const prioToIcs = { hoch: 1, mittel: 5, niedrig: 9 };
    const statusLabel = { offen: 'Offen', in_bearbeitung: 'In Bearbeitung', erledigt: 'Erledigt' };

    for (const r of loaded.rows) {
      const dueKey = extractDateKey(r.faellig_am);
      if (!dueKey) continue;
      const startCompact = dueKey.replace(/-/g, '');
      const endCompact = addDaysToDateKey(dueKey, 1).replace(/-/g, '');

      const descParts = [];
      const plainDesc = stripHtmlToText(r.beschreibung);
      if (plainDesc) descParts.push(plainDesc);
      descParts.push(`Status: ${statusLabel[r.status] || r.status}`);
      descParts.push(`Priorität: ${r.prioritaet || 'mittel'}`);
      if (r.empfaenger_name) descParts.push(`Zugewiesen an: ${r.empfaenger_name}`);
      if (r.auftraggeber_name) descParts.push(`Erteilt von: ${r.auftraggeber_name}`);
      if (r.projekt_name) descParts.push(`Projekt: ${r.projekt_name}`);

      const icsStatus = r.status === 'erledigt' ? 'COMPLETED' : 'CONFIRMED';
      const prefix = r.status === 'erledigt' ? '[Erledigt] ' : '';

      icsLines.push('BEGIN:VEVENT');
      icsLines.push(foldIcsLine(`UID:aufgabe-${Number(r.id)}@becker-solingen.local`));
      icsLines.push(`DTSTAMP:${dtStamp}`);
      icsLines.push(`LAST-MODIFIED:${formatIcsUtcStamp(r.aktualisiert_am || r.erteilt_am || new Date())}`);
      icsLines.push(`DTSTART;VALUE=DATE:${startCompact}`);
      icsLines.push(`DTEND;VALUE=DATE:${endCompact}`);
      icsLines.push(foldIcsLine(`SUMMARY:${escapeIcsText(`${prefix}${r.titel || 'Aufgabe'}`)}`));
      icsLines.push(foldIcsLine(`DESCRIPTION:${escapeIcsText(descParts.join('\n'))}`));
      icsLines.push(`STATUS:${icsStatus}`);
      icsLines.push(`PRIORITY:${prioToIcs[r.prioritaet] || 5}`);
      if (r.projekt_name) {
        icsLines.push(foldIcsLine(`CATEGORIES:${escapeIcsText(r.projekt_name)}`));
      }
      icsLines.push(foldIcsLine(`URL:${escapeIcsText(APP_URL)}`));
      icsLines.push('END:VEVENT');
    }

    icsLines.push('END:VCALENDAR');

    const today = extractDateKey(new Date()) || 'kalender';
    const filename = loaded.projektId
      ? `becker-solingen-projekt-${loaded.projektId}-${today}.ics`
      : `becker-solingen-kalender-${today}.ics`;

    const safeMime = sanitizeMimeType('text/calendar');
    res.setHeader('Content-Type', `${safeMime}; charset=utf-8`);
    res.setHeader('Content-Disposition', buildContentDisposition(filename));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(Buffer.from(icsLines.join('\r\n') + '\r\n', 'utf8'));
  } catch (err) {
    console.error('iCal-Export-Fehler:', err);
    res.status(500).json({ error: 'iCal-Export fehlgeschlagen' });
  }
});

app.post('/api/aufgaben', authMiddleware, async (req, res) => {
  const titel = typeof req.body?.titel === 'string' ? req.body.titel.trim() : '';
  const beschreibung = sanitizeRichHtml(req.body?.beschreibung);
  const rawPrio = typeof req.body?.prioritaet === 'string' ? req.body.prioritaet : 'mittel';
  const prioritaet = VALID_PRIORITAETEN.has(rawPrio) ? rawPrio : 'mittel';
  const faellig_am = typeof req.body?.faellig_am === 'string' && req.body.faellig_am.trim()
    ? req.body.faellig_am.trim()
    : null;
  const { zugewiesen_an_id, zugewiesen_an_ids, projekt_id: rawProjektId } = req.body || {};

  let projektId = null;
  if (rawProjektId !== undefined && rawProjektId !== null && rawProjektId !== '') {
    const parsedProjekt = Number(rawProjektId);
    if (!Number.isInteger(parsedProjekt) || parsedProjekt <= 0) {
      return res.status(400).json({ error: 'Ungültige Projekt-ID' });
    }
    try {
      const access = await getProjectAccess(parsedProjekt, req.user);
      if (access.errorStatus) {
        return res.status(access.errorStatus).json({ error: access.error });
      }
      projektId = parsedProjekt;
    } catch (err) {
      console.error(err);
      return res.status(500).json({ error: 'Projektzugriff konnte nicht geprüft werden' });
    }
  }

  if (faellig_am) {
    const d = new Date(`${faellig_am}T00:00:00Z`);
    const ok = /^[1-9]\d{3}-\d{2}-\d{2}$/.test(faellig_am) && !Number.isNaN(d.getTime()) && d.toISOString().startsWith(faellig_am);
    if (!ok) return res.status(400).json({ error: 'Ungültiges Fälligkeitsdatum' });
  }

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
        `INSERT INTO aufgaben (titel, beschreibung, prioritaet, zugewiesen_an_id, erteilt_von_id, faellig_am, gruppe_id, projekt_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING id`,
        [titel, beschreibung, prioritaet, empId, req.user.id, faellig_am, gruppeId, projektId]
      );
      createdIds.push(insert.rows[0].id);
      await logVerlauf(client, insert.rows[0].id, req.user.id, 'ERSTELLT', null, titel);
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

app.patch('/api/aufgaben/:id/status', authMiddleware, async (req, res) => {
  const status = typeof req.body?.status === 'string' ? req.body.status : '';
  const aufgabeId = Number(req.params.id);
  if (!Number.isInteger(aufgabeId) || aufgabeId <= 0 || !['offen', 'in_bearbeitung', 'erledigt'].includes(status)) {
    return res.status(400).json({ error: 'Ungültige Anfrage' });
  }

  try {
    const result = await pool.query(
      `WITH vorher AS (
         SELECT id, status FROM aufgaben
         WHERE id = $2 AND (zugewiesen_an_id = $3 OR $4 = 'vorgesetzter')
         FOR UPDATE
       )
       UPDATE aufgaben a SET status = $1
       FROM vorher WHERE a.id = vorher.id
       RETURNING a.id, vorher.status AS alt`,
      [status, aufgabeId, req.user.id, req.user.rolle]
    );

    if (result.rowCount === 0) {
      return res.status(403).json({ error: 'Keine Berechtigung oder Aufgabe nicht gefunden' });
    }

    await logVerlauf(pool, aufgabeId, req.user.id, 'STATUS_GEAENDERT', result.rows[0].alt, status);

    const updated = await pool.query('SELECT * FROM v_aufgaben_uebersicht WHERE id = $1', [aufgabeId]);
    const [enriched] = await enrichTasksWithMeta(updated.rows, req.user.id);
    res.json(enriched);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Status konnte nicht aktualisiert werden' });
  }
});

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
      `SELECT id, titel, beschreibung, prioritaet, faellig_am, zugewiesen_an_id, gruppe_id, projekt_id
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
      await logVerlauf(client, aufgabeId, req.user.id, 'NEU_ZUGEWIESEN', currentAssigneeId, newMainId);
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
        `INSERT INTO aufgaben (titel, beschreibung, prioritaet, zugewiesen_an_id, erteilt_von_id, faellig_am, gruppe_id, projekt_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING id`,
        [aufgabe.titel, cleanBeschreibung, aufgabe.prioritaet, empId, req.user.id, aufgabe.faellig_am, gruppeId, aufgabe.projekt_id || null]
      );
      affectedIds.push(insert.rows[0].id);
      createdForIds.push(empId);
      await logVerlauf(client, insert.rows[0].id, req.user.id, 'WEITERE_ZUWEISUNG', null, empId);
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

async function getAuthorizedTaskForChecklist(aufgabeId, user) {
  const res = await pool.query(
    'SELECT id, gruppe_id, zugewiesen_an_id, erteilt_von_id FROM aufgaben WHERE id = $1',
    [aufgabeId]
  );
  if (res.rowCount === 0) {
    return { errorStatus: 404, error: 'Aufgabe nicht gefunden' };
  }
  const task = res.rows[0];
  const uid = Number(user.id);
  const istVorgesetzter = user.rolle === 'vorgesetzter';
  const istZugewiesen = Number(task.zugewiesen_an_id) === uid;
  const istErsteller = Number(task.erteilt_von_id) === uid;
  if (!istVorgesetzter && !istZugewiesen && !istErsteller) {
    return { errorStatus: 403, error: 'Keine Berechtigung für die Teilschritte dieser Aufgabe' };
  }
  return { task };
}

app.get('/api/aufgaben/:id/teilschritte', authMiddleware, async (req, res) => {
  const aufgabeId = Number(req.params.id);
  if (!Number.isInteger(aufgabeId) || aufgabeId <= 0) {
    return res.status(400).json({ error: 'Ungültige Aufgaben-ID' });
  }
  try {
    const auth = await getAuthorizedTaskForChecklist(aufgabeId, req.user);
    if (auth.errorStatus) {
      return res.status(auth.errorStatus).json({ error: auth.error });
    }
    const result = await pool.query(
      `SELECT id, aufgabe_id, text, erledigt, reihenfolge, erstellt_von, erstellt_am, aktualisiert_am
       FROM aufgaben_teilschritte
       WHERE aufgabe_id = $1
       ORDER BY reihenfolge ASC, id ASC`,
      [aufgabeId]
    );
    res.json(result.rows.map(r => ({
      id: Number(r.id),
      aufgabe_id: Number(r.aufgabe_id),
      text: r.text,
      erledigt: Boolean(r.erledigt),
      reihenfolge: Number(r.reihenfolge) || 0,
      erstellt_von: r.erstellt_von ? Number(r.erstellt_von) : null,
      erstellt_am: r.erstellt_am,
      aktualisiert_am: r.aktualisiert_am
    })));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Teilschritte konnten nicht geladen werden' });
  }
});

app.post('/api/aufgaben/:id/teilschritte', authMiddleware, teilschrittLimiter, async (req, res) => {
  const aufgabeId = Number(req.params.id);
  if (!Number.isInteger(aufgabeId) || aufgabeId <= 0) {
    return res.status(400).json({ error: 'Ungültige Aufgaben-ID' });
  }
  const cleanText = stripHtmlToText(sanitizeRichHtml(req.body?.text)).trim();
  if (!cleanText) {
    return res.status(400).json({ error: 'Bitte einen Text für den Teilschritt eingeben' });
  }
  if (cleanText.length > 300) {
    return res.status(400).json({ error: 'Ein Teilschritt darf maximal 300 Zeichen lang sein' });
  }
  try {
    const auth = await getAuthorizedTaskForChecklist(aufgabeId, req.user);
    if (auth.errorStatus) {
      return res.status(auth.errorStatus).json({ error: auth.error });
    }
    const maxRes = await pool.query(
      'SELECT COALESCE(MAX(reihenfolge), -1)::int AS max_pos FROM aufgaben_teilschritte WHERE aufgabe_id = $1',
      [aufgabeId]
    );
    const nextPos = (Number(maxRes.rows[0]?.max_pos) ?? -1) + 1;
    const inserted = await pool.query(
      `INSERT INTO aufgaben_teilschritte (aufgabe_id, text, reihenfolge, erstellt_von)
       VALUES ($1, $2, $3, $4)
       RETURNING id, aufgabe_id, text, erledigt, reihenfolge, erstellt_von, erstellt_am, aktualisiert_am`,
      [aufgabeId, cleanText, nextPos, req.user.id]
    );
    const r = inserted.rows[0];
    res.status(201).json({
      id: Number(r.id),
      aufgabe_id: Number(r.aufgabe_id),
      text: r.text,
      erledigt: Boolean(r.erledigt),
      reihenfolge: Number(r.reihenfolge) || 0,
      erstellt_von: r.erstellt_von ? Number(r.erstellt_von) : null,
      erstellt_am: r.erstellt_am,
      aktualisiert_am: r.aktualisiert_am
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Teilschritt konnte nicht gespeichert werden' });
  }
});

app.patch('/api/aufgaben/:id/teilschritte/:schrittId', authMiddleware, teilschrittLimiter, async (req, res) => {
  const aufgabeId = Number(req.params.id);
  const schrittId = Number(req.params.schrittId);
  if (!Number.isInteger(aufgabeId) || aufgabeId <= 0 || !Number.isInteger(schrittId) || schrittId <= 0) {
    return res.status(400).json({ error: 'Ungültige Anfrage' });
  }
  const hasErledigt = typeof req.body?.erledigt === 'boolean';
  const hasText = typeof req.body?.text === 'string';
  const hasReihenfolge = req.body?.reihenfolge !== undefined && Number.isInteger(Number(req.body.reihenfolge));
  if (!hasErledigt && !hasText && !hasReihenfolge) {
    return res.status(400).json({ error: 'Keine gültigen Änderungen übermittelt' });
  }
  const cleanText = hasText ? stripHtmlToText(sanitizeRichHtml(req.body.text)).trim() : null;
  if (hasText && (!cleanText || cleanText.length > 300)) {
    return res.status(400).json({ error: 'Text muss zwischen 1 und 300 Zeichen lang sein' });
  }
  try {
    const auth = await getAuthorizedTaskForChecklist(aufgabeId, req.user);
    if (auth.errorStatus) {
      return res.status(auth.errorStatus).json({ error: auth.error });
    }
    const sets = ['aktualisiert_am = NOW()'];
    const params = [];
    if (hasErledigt) {
      params.push(req.body.erledigt);
      sets.push(`erledigt = $${params.length}`);
    }
    if (hasText) {
      params.push(cleanText);
      sets.push(`text = $${params.length}`);
    }
    if (hasReihenfolge) {
      params.push(Math.max(0, Number(req.body.reihenfolge)));
      sets.push(`reihenfolge = $${params.length}`);
    }
    params.push(schrittId, aufgabeId);
    const updated = await pool.query(
      `UPDATE aufgaben_teilschritte
       SET ${sets.join(', ')}
       WHERE id = $${params.length - 1} AND aufgabe_id = $${params.length}
       RETURNING id, aufgabe_id, text, erledigt, reihenfolge, erstellt_von, erstellt_am, aktualisiert_am`,
      params
    );
    if (updated.rowCount === 0) {
      return res.status(404).json({ error: 'Teilschritt nicht gefunden' });
    }
    const r = updated.rows[0];
    res.json({
      id: Number(r.id),
      aufgabe_id: Number(r.aufgabe_id),
      text: r.text,
      erledigt: Boolean(r.erledigt),
      reihenfolge: Number(r.reihenfolge) || 0,
      erstellt_von: r.erstellt_von ? Number(r.erstellt_von) : null,
      erstellt_am: r.erstellt_am,
      aktualisiert_am: r.aktualisiert_am
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Teilschritt konnte nicht aktualisiert werden' });
  }
});

app.delete('/api/aufgaben/:id/teilschritte/:schrittId', authMiddleware, teilschrittLimiter, async (req, res) => {
  const aufgabeId = Number(req.params.id);
  const schrittId = Number(req.params.schrittId);
  if (!Number.isInteger(aufgabeId) || aufgabeId <= 0 || !Number.isInteger(schrittId) || schrittId <= 0) {
    return res.status(400).json({ error: 'Ungültige Anfrage' });
  }
  try {
    const auth = await getAuthorizedTaskForChecklist(aufgabeId, req.user);
    if (auth.errorStatus) {
      return res.status(auth.errorStatus).json({ error: auth.error });
    }
    const removed = await pool.query(
      'DELETE FROM aufgaben_teilschritte WHERE id = $1 AND aufgabe_id = $2 RETURNING id',
      [schrittId, aufgabeId]
    );
    if (removed.rowCount === 0) {
      return res.status(404).json({ error: 'Teilschritt nicht gefunden' });
    }
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Teilschritt konnte nicht gelöscht werden' });
  }
});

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
       RETURNING gruppe_id, titel`,
      [aufgabeId, req.user.rolle, req.user.id]
    );

    if (result.rowCount === 0) {
      return res.status(403).json({ error: 'Aufgaben vom Vorgesetzten können nicht gelöscht werden' });
    }

    await logVerlauf(pool, aufgabeId, req.user.id, 'GELOESCHT', result.rows[0].titel, null);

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
              COALESCE(m.profilbild_version, 0)::int AS sender_profilbild_version,
              (m.profilbild_daten IS NOT NULL) AS sender_hat_profilbild,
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

app.get('/api/kontakte', authMiddleware, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT m.id, m.vorname, m.nachname, m.rolle, a.name AS abteilung
       FROM mitarbeiter m
       LEFT JOIN abteilungen a ON m.abteilung_id = a.id
       WHERE m.aktiv = TRUE AND m.freigegeben = TRUE
       ORDER BY m.nachname ASC, m.vorname ASC`
    );
    res.json(result.rows.map(r => ({
      id: Number(r.id),
      vorname: r.vorname,
      nachname: r.nachname,
      rolle: r.rolle,
      abteilung: r.abteilung || ''
    })));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Kontakte konnten nicht geladen werden' });
  }
});

app.get('/api/chat/ungelesen', authMiddleware, async (req, res) => {
  try {
    const isBoss = req.user.rolle === 'vorgesetzter';
    const [projRes, dmRes] = await Promise.all([
      pool.query(
        `SELECT n.projekt_id, COUNT(*)::int AS cnt
         FROM projekt_nachrichten n
         JOIN projekte p ON p.id = n.projekt_id
         LEFT JOIN projekt_mitglieder pm
           ON pm.projekt_id = n.projekt_id
          AND pm.mitarbeiter_id = $1
         LEFT JOIN projekt_chat_gelesen g
           ON g.projekt_id = n.projekt_id
          AND g.mitarbeiter_id = $1
         WHERE ($2::boolean = TRUE OR pm.mitarbeiter_id IS NOT NULL OR p.erstellt_von = $1)
           AND n.sender_id <> $1
           AND n.id > COALESCE(g.zuletzt_gelesen_id, 0)
         GROUP BY n.projekt_id`,
        [req.user.id, isBoss]
      ),
      pool.query(
        `SELECT n.sender_id AS partner_id, COUNT(*)::int AS cnt
         FROM direkt_nachrichten n
         LEFT JOIN direkt_chat_gelesen g
           ON g.leser_id = $1
          AND g.partner_id = n.sender_id
         WHERE n.empfaenger_id = $1
           AND n.id > COALESCE(g.zuletzt_gelesen_id, 0)
         GROUP BY n.sender_id`,
        [req.user.id]
      )
    ]);

    const projekteById = {};
    let projekteTotal = 0;
    projRes.rows.forEach(r => {
      const cnt = Number(r.cnt) || 0;
      projekteById[Number(r.projekt_id)] = cnt;
      projekteTotal += cnt;
    });

    const direktByPartner = {};
    let direktTotal = 0;
    dmRes.rows.forEach(r => {
      const cnt = Number(r.cnt) || 0;
      direktByPartner[Number(r.partner_id)] = cnt;
      direktTotal += cnt;
    });

    res.json({
      projekte_ungelesen: projekteTotal,
      projekte_by_id: projekteById,
      direkt_ungelesen: direktTotal,
      direkt_by_partner: direktByPartner
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Ungelesene Nachrichten konnten nicht geladen werden' });
  }
});

app.get('/api/projekte', authMiddleware, async (req, res) => {
  try {
    const isBoss = req.user.rolle === 'vorgesetzter';
    const result = await pool.query(
      `SELECT p.*, (m.vorname || ' ' || m.nachname) AS erstellt_von_name
       FROM projekte p
       LEFT JOIN mitarbeiter m ON m.id = p.erstellt_von
       WHERE ($2::boolean = TRUE
         OR p.erstellt_von = $1
         OR EXISTS (
           SELECT 1 FROM projekt_mitglieder pm
           WHERE pm.projekt_id = p.id AND pm.mitarbeiter_id = $1
         ))
       ORDER BY (p.status = 'archiviert') ASC, (p.status = 'abgeschlossen') ASC, p.aktualisiert_am DESC, p.id DESC`,
      [req.user.id, isBoss]
    );
    const enriched = await enrichProjects(result.rows, req.user);
    res.json(enriched);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Projekte konnten nicht geladen werden' });
  }
});

app.post('/api/projekte', authMiddleware, async (req, res) => {
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  const rawDesc = typeof req.body?.beschreibung === 'string' ? req.body.beschreibung.replace(/\0/g, '').trim() : '';
  const beschreibung = rawDesc ? rawDesc.slice(0, 4000) : null;
  const rawFarbe = typeof req.body?.farbe === 'string' ? req.body.farbe.trim() : '#0071e3';
  const farbe = VALID_PROJEKT_COLORS.has(rawFarbe) ? rawFarbe : '#0071e3';
  const rawMembers = Array.isArray(req.body?.mitglieder_ids) ? req.body.mitglieder_ids : [];
  const memberIds = [...new Set(rawMembers.map(Number).filter(n => Number.isInteger(n) && n > 0 && n !== Number(req.user.id)))];

  if (!name) {
    return res.status(400).json({ error: 'Bitte einen Projektnamen eingeben' });
  }
  if (name.length > 160) {
    return res.status(400).json({ error: 'Der Projektname darf maximal 160 Zeichen lang sein' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const validMemberIds = [];
    if (memberIds.length > 0) {
      const checkRes = await client.query(
        'SELECT id FROM mitarbeiter WHERE id = ANY($1::int[]) AND aktiv = TRUE AND freigegeben = TRUE',
        [memberIds]
      );
      checkRes.rows.forEach(r => validMemberIds.push(Number(r.id)));
    }

    const insertRes = await client.query(
      `INSERT INTO projekte (name, beschreibung, farbe, erstellt_von)
       VALUES ($1, $2, $3, $4)
       RETURNING *`,
      [name, beschreibung, farbe, req.user.id]
    );
    const created = insertRes.rows[0];

    await client.query(
      `INSERT INTO projekt_mitglieder (projekt_id, mitarbeiter_id, rolle)
       VALUES ($1, $2, 'leitung')`,
      [created.id, req.user.id]
    );

    for (const mid of validMemberIds) {
      await client.query(
        `INSERT INTO projekt_mitglieder (projekt_id, mitarbeiter_id, rolle)
         VALUES ($1, $2, 'mitglied')
         ON CONFLICT (projekt_id, mitarbeiter_id) DO NOTHING`,
        [created.id, mid]
      );
    }

    await client.query('COMMIT');

    const fullRes = await pool.query(
      `SELECT p.*, (m.vorname || ' ' || m.nachname) AS erstellt_von_name
       FROM projekte p
       LEFT JOIN mitarbeiter m ON m.id = p.erstellt_von
       WHERE p.id = $1`,
      [created.id]
    );
    const [enriched] = await enrichProjects(fullRes.rows, req.user);
    res.status(201).json(enriched);
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    console.error(err);
    res.status(500).json({ error: 'Projekt konnte nicht erstellt werden' });
  } finally {
    client.release();
  }
});

app.get('/api/projekte/:id', authMiddleware, async (req, res) => {
  try {
    const access = await getProjectAccess(req.params.id, req.user);
    if (access.errorStatus) {
      return res.status(access.errorStatus).json({ error: access.error });
    }
    const [enriched] = await enrichProjects([access.projekt], req.user);
    res.json(enriched);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Projekt konnte nicht geladen werden' });
  }
});

app.patch('/api/projekte/:id', authMiddleware, async (req, res) => {
  try {
    const access = await getProjectAccess(req.params.id, req.user);
    if (access.errorStatus) {
      return res.status(access.errorStatus).json({ error: access.error });
    }
    if (!access.isLead) {
      return res.status(403).json({ error: 'Nur Projektleitung oder Vorgesetzte dürfen das Projekt bearbeiten' });
    }

    const name = req.body?.name !== undefined ? String(req.body.name || '').trim() : access.projekt.name;
    if (!name || name.length > 160) {
      return res.status(400).json({ error: 'Projektname muss zwischen 1 und 160 Zeichen lang sein' });
    }
    const beschreibung = req.body?.beschreibung !== undefined
      ? (String(req.body.beschreibung || '').replace(/\0/g, '').trim().slice(0, 4000) || null)
      : access.projekt.beschreibung;
    const rawFarbe = req.body?.farbe !== undefined ? String(req.body.farbe || '').trim() : access.projekt.farbe;
    const farbe = VALID_PROJEKT_COLORS.has(rawFarbe) ? rawFarbe : access.projekt.farbe;
    const rawStatus = req.body?.status !== undefined ? String(req.body.status || '').trim() : access.projekt.status;
    if (!VALID_PROJEKT_STATUS.has(rawStatus)) {
      return res.status(400).json({ error: 'Ungültiger Projektstatus' });
    }

    const upd = await pool.query(
      `UPDATE projekte
       SET name = $1, beschreibung = $2, farbe = $3, status = $4, aktualisiert_am = NOW()
       WHERE id = $5
       RETURNING *`,
      [name, beschreibung, farbe, rawStatus, access.projekt.id]
    );
    const [enriched] = await enrichProjects([{ ...upd.rows[0], erstellt_von_name: access.projekt.erstellt_von_name }], req.user);
    res.json(enriched);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Projekt konnte nicht aktualisiert werden' });
  }
});

app.delete('/api/projekte/:id', authMiddleware, async (req, res) => {
  try {
    const access = await getProjectAccess(req.params.id, req.user);
    if (access.errorStatus) {
      return res.status(access.errorStatus).json({ error: access.error });
    }
    if (!access.isLead) {
      return res.status(403).json({ error: 'Nur Projektleitung oder Vorgesetzte dürfen das Projekt löschen' });
    }

    await pool.query('DELETE FROM projekte WHERE id = $1', [access.projekt.id]);
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Projekt konnte nicht gelöscht werden' });
  }
});

app.post('/api/projekte/:id/mitglieder', authMiddleware, async (req, res) => {
  try {
    const access = await getProjectAccess(req.params.id, req.user);
    if (access.errorStatus) {
      return res.status(access.errorStatus).json({ error: access.error });
    }
    if (!access.isLead) {
      return res.status(403).json({ error: 'Nur Projektleitung oder Vorgesetzte dürfen Mitglieder hinzufügen' });
    }

    const rawIds = Array.isArray(req.body?.mitarbeiter_ids)
      ? req.body.mitarbeiter_ids
      : (req.body?.mitarbeiter_id ? [req.body.mitarbeiter_id] : []);
    const ids = [...new Set(rawIds.map(Number).filter(n => Number.isInteger(n) && n > 0))];
    if (ids.length === 0) {
      return res.status(400).json({ error: 'Bitte mindestens einen Mitarbeiter auswählen' });
    }

    const validRes = await pool.query(
      'SELECT id FROM mitarbeiter WHERE id = ANY($1::int[]) AND aktiv = TRUE AND freigegeben = TRUE',
      [ids]
    );
    for (const r of validRes.rows) {
      await pool.query(
        `INSERT INTO projekt_mitglieder (projekt_id, mitarbeiter_id, rolle)
         VALUES ($1, $2, 'mitglied')
         ON CONFLICT (projekt_id, mitarbeiter_id) DO NOTHING`,
        [access.projekt.id, r.id]
      );
    }
    await pool.query('UPDATE projekte SET aktualisiert_am = NOW() WHERE id = $1', [access.projekt.id]);
    const [enriched] = await enrichProjects([access.projekt], req.user);
    res.json(enriched);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Mitglieder konnten nicht hinzugefügt werden' });
  }
});

app.delete('/api/projekte/:id/mitglieder/:mitarbeiterId', authMiddleware, async (req, res) => {
  const targetId = Number(req.params.mitarbeiterId);
  if (!Number.isInteger(targetId) || targetId <= 0) {
    return res.status(400).json({ error: 'Ungültige Mitarbeiter-ID' });
  }
  try {
    const access = await getProjectAccess(req.params.id, req.user);
    if (access.errorStatus) {
      return res.status(access.errorStatus).json({ error: access.error });
    }
    const isSelf = targetId === Number(req.user.id);
    if (!access.isLead && !isSelf) {
      return res.status(403).json({ error: 'Keine Berechtigung zum Entfernen dieses Mitglieds' });
    }
    if (targetId === Number(access.projekt.erstellt_von) && !access.isBoss) {
      return res.status(400).json({ error: 'Die Projekterstellung kann nicht entfernt werden' });
    }

    await pool.query(
      'DELETE FROM projekt_mitglieder WHERE projekt_id = $1 AND mitarbeiter_id = $2',
      [access.projekt.id, targetId]
    );
    await pool.query('UPDATE projekte SET aktualisiert_am = NOW() WHERE id = $1', [access.projekt.id]);
    const [enriched] = await enrichProjects([access.projekt], req.user);
    res.json(enriched);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Mitglied konnte nicht entfernt werden' });
  }
});

app.get('/api/projekte/:id/aufgaben', authMiddleware, async (req, res) => {
  try {
    const access = await getProjectAccess(req.params.id, req.user);
    if (access.errorStatus) {
      return res.status(access.errorStatus).json({ error: access.error });
    }
    const result = await pool.query(
      `SELECT v.*
       FROM v_aufgaben_uebersicht v
       JOIN aufgaben a ON a.id = v.id
       WHERE a.projekt_id = $1
       ORDER BY v.erteilt_am DESC, v.id DESC`,
      [access.projekt.id]
    );
    const enriched = await enrichTasksWithMeta(result.rows, req.user.id);
    res.json(enriched);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Projektaufgaben konnten nicht geladen werden' });
  }
});

app.get('/api/projekte/:id/nachrichten', authMiddleware, async (req, res) => {
  try {
    const access = await getProjectAccess(req.params.id, req.user);
    if (access.errorStatus) {
      return res.status(access.errorStatus).json({ error: access.error });
    }

    const [msgRes, filesRes] = await Promise.all([
      pool.query(
        `SELECT n.id,
                n.projekt_id,
                n.sender_id,
                (m.vorname || ' ' || m.nachname) AS sender_name,
                m.rolle AS sender_rolle,
                COALESCE(m.profilbild_version, 0)::int AS sender_profilbild_version,
                (m.profilbild_daten IS NOT NULL) AS sender_hat_profilbild,
                n.text,
                n.erstellt_am
         FROM projekt_nachrichten n
         JOIN mitarbeiter m ON m.id = n.sender_id
         WHERE n.projekt_id = $1
         ORDER BY n.id ASC`,
        [access.projekt.id]
      ),
      pool.query(
        `SELECT d.id,
                d.projekt_id,
                d.nachricht_id,
                d.hochgeladen_von,
                (m.vorname || ' ' || m.nachname) AS hochgeladen_von_name,
                d.dateiname,
                d.mime_type,
                d.groesse_bytes,
                d.erstellt_am
         FROM projekt_dateien d
         JOIN mitarbeiter m ON m.id = d.hochgeladen_von
         WHERE d.projekt_id = $1
         ORDER BY d.id ASC`,
        [access.projekt.id]
      )
    ]);

    const filesByMsg = new Map();
    filesRes.rows.forEach(f => {
      const mid = Number(f.nachricht_id);
      if (!filesByMsg.has(mid)) filesByMsg.set(mid, []);
      filesByMsg.get(mid).push({
        ...f,
        id: Number(f.id),
        projekt_id: Number(f.projekt_id),
        nachricht_id: mid || null,
        hochgeladen_von: Number(f.hochgeladen_von),
        groesse_bytes: Number(f.groesse_bytes) || 0,
        kann_loeschen: access.isLead || Number(f.hochgeladen_von) === Number(req.user.id)
      });
    });

    const nachrichten = msgRes.rows.map(msg => ({
      ...msg,
      id: Number(msg.id),
      projekt_id: Number(msg.projekt_id),
      sender_id: Number(msg.sender_id),
      dateien: filesByMsg.get(Number(msg.id)) || []
    }));

    const maxMsgId = nachrichten.reduce((max, r) => Math.max(max, r.id || 0), 0);
    if (maxMsgId > 0) {
      await markProjectChatReadUpTo(access.projekt.id, req.user.id, maxMsgId);
    }

    res.json({
      projekt_id: access.projekt.id,
      nachrichten,
      dateien_anzahl: filesRes.rowCount,
      ungelesen: 0
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Projekt-Chat konnte nicht geladen werden' });
  }
});

app.post('/api/projekte/:id/nachrichten', authMiddleware, chatSendLimiter, async (req, res) => {
  const cleanText = typeof req.body?.text === 'string'
    ? req.body.text.replace(/\0/g, '').trim()
    : '';
  if (!cleanText) {
    return res.status(400).json({ error: 'Bitte eine Nachricht eingeben' });
  }
  if (cleanText.length > 4000) {
    return res.status(400).json({ error: 'Nachricht darf maximal 4.000 Zeichen lang sein' });
  }

  try {
    const access = await getProjectAccess(req.params.id, req.user);
    if (access.errorStatus) {
      return res.status(access.errorStatus).json({ error: access.error });
    }

    const insertRes = await pool.query(
      `INSERT INTO projekt_nachrichten (projekt_id, sender_id, text)
       VALUES ($1, $2, $3)
       RETURNING id, projekt_id, sender_id, text, erstellt_am`,
      [access.projekt.id, req.user.id, cleanText]
    );
    const created = insertRes.rows[0];
    await Promise.all([
      markProjectChatReadUpTo(access.projekt.id, req.user.id, created.id),
      pool.query('UPDATE projekte SET aktualisiert_am = NOW() WHERE id = $1', [access.projekt.id])
    ]);

    res.status(201).json({
      ...created,
      id: Number(created.id),
      projekt_id: Number(created.projekt_id),
      sender_id: Number(created.sender_id),
      sender_name: req.user.name,
      sender_rolle: req.user.rolle,
      dateien: []
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Nachricht konnte nicht gesendet werden' });
  }
});

app.get('/api/projekte/:id/dateien', authMiddleware, async (req, res) => {
  try {
    const access = await getProjectAccess(req.params.id, req.user);
    if (access.errorStatus) {
      return res.status(access.errorStatus).json({ error: access.error });
    }
    const filesRes = await pool.query(
      `SELECT d.id,
              d.projekt_id,
              d.nachricht_id,
              d.hochgeladen_von,
              (m.vorname || ' ' || m.nachname) AS hochgeladen_von_name,
              d.dateiname,
              d.mime_type,
              d.groesse_bytes,
              d.erstellt_am
       FROM projekt_dateien d
       JOIN mitarbeiter m ON m.id = d.hochgeladen_von
       WHERE d.projekt_id = $1
       ORDER BY d.id DESC`,
      [access.projekt.id]
    );
    res.json(filesRes.rows.map(f => ({
      ...f,
      id: Number(f.id),
      projekt_id: Number(f.projekt_id),
      nachricht_id: f.nachricht_id ? Number(f.nachricht_id) : null,
      hochgeladen_von: Number(f.hochgeladen_von),
      groesse_bytes: Number(f.groesse_bytes) || 0,
      kann_loeschen: access.isLead || Number(f.hochgeladen_von) === Number(req.user.id)
    })));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Dateien konnten nicht geladen werden' });
  }
});

app.post('/api/projekte/:id/dateien', authMiddleware, uploadLimiter, async (req, res) => {
  let access;
  try {
    access = await getProjectAccess(req.params.id, req.user);
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'Projektzugriff konnte nicht geprüft werden' });
  }
  if (access.errorStatus) {
    return res.status(access.errorStatus).json({ error: access.error });
  }

  const contentType = String(req.headers['content-type'] || '');
  if (!contentType.toLowerCase().includes('multipart/form-data')) {
    return res.status(400).json({ error: 'Dateien müssen als multipart/form-data gesendet werden' });
  }

  let busboy;
  try {
    busboy = Busboy({
      headers: req.headers,
      limits: {
        fileSize: MAX_UPLOAD_BYTES,
        files: 1,
        fields: 5,
        fieldSize: 8192
      }
    });
  } catch (err) {
    return res.status(400).json({ error: 'Ungültige Upload-Anfrage' });
  }

  const client = await pool.connect();
  let txActive = false;
  let released = false;
  let responded = false;
  let aborted = false;
  let tooLarge = false;
  let fileSeen = false;
  let uploadError = null;
  let commentText = '';
  let fileMeta = null;
  let totalBytes = 0;
  let chunkIndex = 0;
  let pendingBuffers = [];
  let pendingBytes = 0;
  let writeChain = Promise.resolve();

  const releaseOnce = () => {
    if (!released) {
      released = true;
      client.release();
    }
  };

  const finishResponse = (status, body) => {
    if (responded) return;
    responded = true;
    if (!res.headersSent) {
      res.status(status).json(body);
    }
  };

  const rollbackQuietly = async () => {
    if (txActive) {
      txActive = false;
      try { await client.query('ROLLBACK'); } catch (_) {}
    }
  };

  const flushChunkBuffer = async (forceAll = false) => {
    if (!fileMeta || aborted || tooLarge || uploadError) return;
    while (pendingBytes >= UPLOAD_CHUNK_BYTES || (forceAll && pendingBytes > 0)) {
      const merged = Buffer.concat(pendingBuffers, pendingBytes);
      const sliceSize = forceAll ? merged.length : UPLOAD_CHUNK_BYTES;
      const toWrite = merged.subarray(0, sliceSize);
      const remainder = merged.subarray(sliceSize);
      pendingBuffers = remainder.length > 0 ? [remainder] : [];
      pendingBytes = remainder.length;

      const idx = chunkIndex++;
      await client.query(
        `INSERT INTO projekt_datei_chunks (datei_id, chunk_index, daten)
         VALUES ($1, $2, $3)`,
        [fileMeta.id, idx, toWrite]
      );
      if (forceAll) break;
    }
  };

  try {
    await client.query('BEGIN');
    txActive = true;
  } catch (err) {
    releaseOnce();
    console.error(err);
    return finishResponse(500, { error: 'Datenbankfehler beim Starten des Uploads' });
  }

  const cleanupAbort = async () => {
    if (aborted) return;
    aborted = true;
    try { await writeChain; } catch (_) {}
    await rollbackQuietly();
    releaseOnce();
  };

  const onReqAborted = () => {
    if (!responded) {
      cleanupAbort();
    }
  };
  req.on('aborted', onReqAborted);
  res.on('close', () => {
    if (!res.writableEnded && !responded) {
      cleanupAbort();
    }
  });

  busboy.on('field', (name, val) => {
    if (name === 'text' && typeof val === 'string') {
      commentText = val.replace(/\0/g, '').trim().slice(0, 4000);
    }
  });

  busboy.on('file', (fieldname, fileStream, info) => {
    if (fileSeen || fieldname !== 'datei') {
      fileStream.resume();
      return;
    }
    fileSeen = true;

    const safeName = sanitizeFilename(info?.filename || 'datei');
    const safeMime = sanitizeMimeType(info?.mimeType || 'application/octet-stream');

    const createPromise = client.query(
      `INSERT INTO projekt_dateien (projekt_id, hochgeladen_von, dateiname, mime_type, groesse_bytes)
       VALUES ($1, $2, $3, $4, 0)
       RETURNING id, erstellt_am`,
      [access.projekt.id, req.user.id, safeName, safeMime]
    ).then(r => {
      fileMeta = {
        id: Number(r.rows[0].id),
        dateiname: safeName,
        mime_type: safeMime,
        erstellt_am: r.rows[0].erstellt_am
      };
    });
    writeChain = writeChain.then(() => createPromise).catch(err => {
      uploadError = err;
    });

    fileStream.on('limit', () => {
      tooLarge = true;
      fileStream.resume();
    });

    fileStream.on('data', (chunk) => {
      if (aborted || tooLarge || uploadError) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_UPLOAD_BYTES) {
        tooLarge = true;
        return;
      }
      pendingBuffers.push(chunk);
      pendingBytes += chunk.length;

      if (pendingBytes >= UPLOAD_CHUNK_BYTES) {
        fileStream.pause();
        writeChain = writeChain
          .then(() => flushChunkBuffer(false))
          .catch(err => { uploadError = err; })
          .finally(() => {
            if (!fileStream.destroyed) fileStream.resume();
          });
      }
    });

    fileStream.on('error', (err) => {
      uploadError = err;
    });
  });

  busboy.on('error', (err) => {
    uploadError = err;
  });

  busboy.on('finish', async () => {
    req.off('aborted', onReqAborted);
    try {
      await writeChain;

      if (aborted) {
        await rollbackQuietly();
        return;
      }
      if (tooLarge) {
        await rollbackQuietly();
        return finishResponse(413, { error: 'Datei ist zu groß. Maximal 50 MB pro Datei erlaubt.' });
      }
      if (uploadError) {
        await rollbackQuietly();
        console.error('Upload-Fehler:', uploadError.message);
        return finishResponse(500, { error: 'Datei-Upload fehlgeschlagen' });
      }
      if (!fileSeen || !fileMeta || totalBytes === 0) {
        await rollbackQuietly();
        return finishResponse(400, { error: 'Bitte eine gültige, nicht-leere Datei auswählen.' });
      }

      await flushChunkBuffer(true);

      const msgRes = await client.query(
        `INSERT INTO projekt_nachrichten (projekt_id, sender_id, text)
         VALUES ($1, $2, $3)
         RETURNING id, projekt_id, sender_id, text, erstellt_am`,
        [access.projekt.id, req.user.id, commentText]
      );
      const msg = msgRes.rows[0];

      await client.query(
        `UPDATE projekt_dateien
         SET nachricht_id = $1, groesse_bytes = $2
         WHERE id = $3`,
        [msg.id, totalBytes, fileMeta.id]
      );
      await client.query('UPDATE projekte SET aktualisiert_am = NOW() WHERE id = $1', [access.projekt.id]);

      await client.query('COMMIT');
      txActive = false;

      await markProjectChatReadUpTo(access.projekt.id, req.user.id, msg.id);

      finishResponse(201, {
        ...msg,
        id: Number(msg.id),
        projekt_id: Number(msg.projekt_id),
        sender_id: Number(msg.sender_id),
        sender_name: req.user.name,
        sender_rolle: req.user.rolle,
        dateien: [{
          id: fileMeta.id,
          projekt_id: access.projekt.id,
          nachricht_id: Number(msg.id),
          hochgeladen_von: Number(req.user.id),
          hochgeladen_von_name: req.user.name,
          dateiname: fileMeta.dateiname,
          mime_type: fileMeta.mime_type,
          groesse_bytes: totalBytes,
          erstellt_am: fileMeta.erstellt_am,
          kann_loeschen: true
        }]
      });
    } catch (err) {
      await rollbackQuietly();
      console.error('Upload-Commit-Fehler:', err.message);
      finishResponse(500, { error: 'Datei konnte nicht gespeichert werden' });
    } finally {
      releaseOnce();
    }
  });

  req.on('error', (err) => {
    uploadError = err;
  });

  req.pipe(busboy);
});

app.get('/api/projekte/:id/dateien/:dateiId/download', authMiddleware, async (req, res) => {
  const dateiId = Number(req.params.dateiId);
  if (!Number.isInteger(dateiId) || dateiId <= 0) {
    return res.status(400).json({ error: 'Ungültige Datei-ID' });
  }
  try {
    const access = await getProjectAccess(req.params.id, req.user);
    if (access.errorStatus) {
      return res.status(access.errorStatus).json({ error: access.error });
    }

    const metaRes = await pool.query(
      `SELECT id, dateiname, mime_type, groesse_bytes
       FROM projekt_dateien
       WHERE id = $1 AND projekt_id = $2`,
      [dateiId, access.projekt.id]
    );
    if (metaRes.rowCount === 0) {
      return res.status(404).json({ error: 'Datei nicht gefunden' });
    }
    const meta = metaRes.rows[0];
    const safeMime = sanitizeMimeType(meta.mime_type);

    res.setHeader('Content-Type', safeMime);
    res.setHeader('Content-Disposition', buildContentDisposition(meta.dateiname));
    res.setHeader('Content-Length', String(meta.groesse_bytes));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');

    const idxRes = await pool.query(
      `SELECT chunk_index FROM projekt_datei_chunks
       WHERE datei_id = $1
       ORDER BY chunk_index ASC`,
      [dateiId]
    );

    for (const row of idxRes.rows) {
      if (res.destroyed) break;
      const chunkRes = await pool.query(
        'SELECT daten FROM projekt_datei_chunks WHERE datei_id = $1 AND chunk_index = $2',
        [dateiId, row.chunk_index]
      );
      if (chunkRes.rowCount > 0) {
        const buf = chunkRes.rows[0].daten;
        if (!res.write(buf)) {
          await new Promise(resolve => res.once('drain', resolve));
        }
      }
    }
    if (!res.destroyed) res.end();
  } catch (err) {
    console.error('Download-Fehler:', err.message);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Datei konnte nicht heruntergeladen werden' });
    } else if (!res.destroyed) {
      res.destroy();
    }
  }
});

app.delete('/api/projekte/:id/dateien/:dateiId', authMiddleware, async (req, res) => {
  const dateiId = Number(req.params.dateiId);
  if (!Number.isInteger(dateiId) || dateiId <= 0) {
    return res.status(400).json({ error: 'Ungültige Datei-ID' });
  }
  const client = await pool.connect();
  try {
    const access = await getProjectAccess(req.params.id, req.user);
    if (access.errorStatus) {
      return res.status(access.errorStatus).json({ error: access.error });
    }

    await client.query('BEGIN');
    const fileRes = await client.query(
      `SELECT id, nachricht_id, hochgeladen_von
       FROM projekt_dateien
       WHERE id = $1 AND projekt_id = $2`,
      [dateiId, access.projekt.id]
    );
    if (fileRes.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Datei nicht gefunden' });
    }
    const file = fileRes.rows[0];
    if (!access.isLead && Number(file.hochgeladen_von) !== Number(req.user.id)) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'Keine Berechtigung zum Löschen dieser Datei' });
    }

    await client.query('DELETE FROM projekt_dateien WHERE id = $1', [dateiId]);
    if (file.nachricht_id) {
      await client.query(
        `DELETE FROM projekt_nachrichten n
         WHERE n.id = $1
           AND TRIM(COALESCE(n.text, '')) = ''
           AND NOT EXISTS (SELECT 1 FROM projekt_dateien d WHERE d.nachricht_id = n.id)`,
        [file.nachricht_id]
      );
    }
    await client.query('COMMIT');
    res.json({ success: true });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    console.error(err);
    res.status(500).json({ error: 'Datei konnte nicht gelöscht werden' });
  } finally {
    client.release();
  }
});

app.get('/api/direkt-chats', authMiddleware, async (req, res) => {
  try {
    const selfId = Number(req.user.id);
    const result = await pool.query(
      `SELECT m.id,
              m.vorname,
              m.nachname,
              (m.vorname || ' ' || m.nachname) AS name,
              m.rolle,
              a.name AS abteilung,
              COALESCE(m.profilbild_version, 0)::int AS profilbild_version,
              (m.profilbild_daten IS NOT NULL) AS hat_profilbild,
              lm.id AS letzte_id,
              lm.text AS letzte_nachricht,
              lm.sender_id AS letzte_sender_id,
              lm.erstellt_am AS letzte_am,
              lf.dateiname AS letzte_dateiname,
              COALESCE(unr.cnt, 0)::int AS ungelesen
       FROM mitarbeiter m
       LEFT JOIN abteilungen a ON a.id = m.abteilung_id
       LEFT JOIN LATERAL (
         SELECT id, text, sender_id, erstellt_am
         FROM direkt_nachrichten dn
         WHERE (dn.sender_id = $1 AND dn.empfaenger_id = m.id)
            OR (dn.sender_id = m.id AND dn.empfaenger_id = $1)
         ORDER BY dn.id DESC
         LIMIT 1
       ) lm ON TRUE
       LEFT JOIN LATERAL (
         SELECT dateiname
         FROM direkt_dateien dd
         WHERE dd.nachricht_id = lm.id
         ORDER BY dd.id DESC
         LIMIT 1
       ) lf ON TRUE
       LEFT JOIN LATERAL (
         SELECT COUNT(*)::int AS cnt
         FROM direkt_nachrichten dn
         LEFT JOIN direkt_chat_gelesen g
           ON g.leser_id = $1
          AND g.partner_id = m.id
         WHERE dn.sender_id = m.id
           AND dn.empfaenger_id = $1
           AND dn.id > COALESCE(g.zuletzt_gelesen_id, 0)
       ) unr ON TRUE
       WHERE m.aktiv = TRUE AND m.freigegeben = TRUE AND m.id <> $1
       ORDER BY (lm.id IS NULL) ASC, lm.erstellt_am DESC NULLS LAST, m.nachname ASC, m.vorname ASC`,
      [selfId]
    );
    res.json(result.rows.map(r => ({
      id: Number(r.id),
      vorname: r.vorname,
      nachname: r.nachname,
      name: r.name,
      rolle: r.rolle,
      abteilung: r.abteilung || '',
      hat_profilbild: Boolean(r.hat_profilbild),
      profilbild_version: Number(r.profilbild_version || 0),
      letzte_id: r.letzte_id ? Number(r.letzte_id) : null,
      letzte_nachricht: r.letzte_nachricht || null,
      letzte_dateiname: r.letzte_dateiname || null,
      letzte_sender_id: r.letzte_sender_id ? Number(r.letzte_sender_id) : null,
      letzte_am: r.letzte_am || null,
      ungelesen: Number(r.ungelesen) || 0
    })));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Direkt-Chats konnten nicht geladen werden' });
  }
});

app.get('/api/direkt-chats/:partnerId/nachrichten', authMiddleware, async (req, res) => {
  const partnerId = Number(req.params.partnerId);
  const selfId = Number(req.user.id);
  if (!Number.isInteger(partnerId) || partnerId <= 0 || partnerId === selfId) {
    return res.status(400).json({ error: 'Ungültiger Gesprächspartner' });
  }
  try {
    const partnerRes = await pool.query(
      `SELECT m.id, m.vorname, m.nachname, (m.vorname || ' ' || m.nachname) AS name, m.rolle, a.name AS abteilung,
              COALESCE(m.profilbild_version, 0)::int AS profilbild_version,
              (m.profilbild_daten IS NOT NULL) AS hat_profilbild
       FROM mitarbeiter m
       LEFT JOIN abteilungen a ON a.id = m.abteilung_id
       WHERE m.id = $1 AND m.aktiv = TRUE AND m.freigegeben = TRUE`,
      [partnerId]
    );
    if (partnerRes.rowCount === 0) {
      return res.status(404).json({ error: 'Mitarbeiter nicht gefunden' });
    }

    const msgRes = await pool.query(
      `SELECT n.id,
              n.sender_id,
              n.empfaenger_id,
              (m.vorname || ' ' || m.nachname) AS sender_name,
              m.rolle AS sender_rolle,
              COALESCE(m.profilbild_version, 0)::int AS sender_profilbild_version,
              (m.profilbild_daten IS NOT NULL) AS sender_hat_profilbild,
              n.text,
              n.erstellt_am
       FROM direkt_nachrichten n
       JOIN mitarbeiter m ON m.id = n.sender_id
       WHERE (n.sender_id = $1 AND n.empfaenger_id = $2)
          OR (n.sender_id = $2 AND n.empfaenger_id = $1)
       ORDER BY n.id ASC`,
      [selfId, partnerId]
    );

    const filesRes = await pool.query(
      `SELECT d.id,
              d.nachricht_id,
              d.sender_id,
              d.empfaenger_id,
              d.dateiname,
              d.mime_type,
              d.groesse_bytes,
              d.erstellt_am
       FROM direkt_dateien d
       WHERE (d.sender_id = $1 AND d.empfaenger_id = $2)
          OR (d.sender_id = $2 AND d.empfaenger_id = $1)
       ORDER BY d.id ASC`,
      [selfId, partnerId]
    );
    const filesByMsg = new Map();
    for (const f of filesRes.rows) {
      if (!f.nachricht_id) continue;
      const mid = Number(f.nachricht_id);
      if (!filesByMsg.has(mid)) filesByMsg.set(mid, []);
      filesByMsg.get(mid).push({
        id: Number(f.id),
        nachricht_id: mid,
        sender_id: Number(f.sender_id),
        empfaenger_id: Number(f.empfaenger_id),
        dateiname: f.dateiname,
        mime_type: f.mime_type,
        groesse_bytes: Number(f.groesse_bytes) || 0,
        erstellt_am: f.erstellt_am,
        kann_loeschen: Number(f.sender_id) === selfId
      });
    }

    const maxIncomingId = msgRes.rows
      .filter(r => Number(r.sender_id) === partnerId)
      .reduce((max, r) => Math.max(max, Number(r.id) || 0), 0);
    if (maxIncomingId > 0) {
      await markDirectChatReadUpTo(selfId, partnerId, maxIncomingId);
    }

    res.json({
      partner: {
        ...partnerRes.rows[0],
        id: Number(partnerRes.rows[0].id),
        abteilung: partnerRes.rows[0].abteilung || ''
      },
      nachrichten: msgRes.rows.map(m => ({
        ...m,
        id: Number(m.id),
        sender_id: Number(m.sender_id),
        empfaenger_id: Number(m.empfaenger_id),
        dateien: filesByMsg.get(Number(m.id)) || []
      })),
      ungelesen: 0
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Nachrichten konnten nicht geladen werden' });
  }
});

app.post('/api/direkt-chats/:partnerId/nachrichten', authMiddleware, chatSendLimiter, async (req, res) => {
  const partnerId = Number(req.params.partnerId);
  const selfId = Number(req.user.id);
  if (!Number.isInteger(partnerId) || partnerId <= 0 || partnerId === selfId) {
    return res.status(400).json({ error: 'Ungültiger Gesprächspartner' });
  }
  const cleanText = typeof req.body?.text === 'string'
    ? req.body.text.replace(/\0/g, '').trim()
    : '';
  if (!cleanText) {
    return res.status(400).json({ error: 'Bitte eine Nachricht eingeben' });
  }
  if (cleanText.length > 4000) {
    return res.status(400).json({ error: 'Nachricht darf maximal 4.000 Zeichen lang sein' });
  }

  try {
    const partnerCheck = await pool.query(
      'SELECT id FROM mitarbeiter WHERE id = $1 AND aktiv = TRUE AND freigegeben = TRUE',
      [partnerId]
    );
    if (partnerCheck.rowCount === 0) {
      return res.status(404).json({ error: 'Mitarbeiter nicht gefunden' });
    }

    const insertRes = await pool.query(
      `INSERT INTO direkt_nachrichten (sender_id, empfaenger_id, text)
       VALUES ($1, $2, $3)
       RETURNING id, sender_id, empfaenger_id, text, erstellt_am`,
      [selfId, partnerId, cleanText]
    );
    const created = insertRes.rows[0];
    res.status(201).json({
      ...created,
      id: Number(created.id),
      sender_id: Number(created.sender_id),
      empfaenger_id: Number(created.empfaenger_id),
      sender_name: req.user.name,
      sender_rolle: req.user.rolle,
      dateien: []
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Nachricht konnte nicht gesendet werden' });
  }
});

app.post('/api/direkt-chats/:partnerId/dateien', authMiddleware, uploadLimiter, async (req, res) => {
  const partnerId = Number(req.params.partnerId);
  const selfId = Number(req.user.id);
  if (!Number.isInteger(partnerId) || partnerId <= 0 || partnerId === selfId) {
    return res.status(400).json({ error: 'Ungültiger Gesprächspartner' });
  }

  try {
    const partnerCheck = await pool.query(
      'SELECT id FROM mitarbeiter WHERE id = $1 AND aktiv = TRUE AND freigegeben = TRUE',
      [partnerId]
    );
    if (partnerCheck.rowCount === 0) {
      return res.status(404).json({ error: 'Mitarbeiter nicht gefunden' });
    }
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'Gesprächspartner konnte nicht geprüft werden' });
  }

  const contentType = String(req.headers['content-type'] || '');
  if (!contentType.toLowerCase().includes('multipart/form-data')) {
    return res.status(400).json({ error: 'Dateien müssen als multipart/form-data gesendet werden' });
  }

  let busboy;
  try {
    busboy = Busboy({
      headers: req.headers,
      limits: {
        fileSize: MAX_UPLOAD_BYTES,
        files: 1,
        fields: 5,
        fieldSize: 8192
      }
    });
  } catch (err) {
    return res.status(400).json({ error: 'Ungültige Upload-Anfrage' });
  }

  const client = await pool.connect();
  let txActive = false;
  let released = false;
  let responded = false;
  let aborted = false;
  let tooLarge = false;
  let fileSeen = false;
  let uploadError = null;
  let commentText = '';
  let fileMeta = null;
  let totalBytes = 0;
  let chunkIndex = 0;
  let pendingBuffers = [];
  let pendingBytes = 0;
  let writeChain = Promise.resolve();

  const releaseOnce = () => {
    if (!released) {
      released = true;
      client.release();
    }
  };

  const finishResponse = (status, body) => {
    if (responded) return;
    responded = true;
    if (!res.headersSent) {
      res.status(status).json(body);
    }
  };

  const rollbackQuietly = async () => {
    if (txActive) {
      txActive = false;
      try { await client.query('ROLLBACK'); } catch (_) {}
    }
  };

  const flushChunkBuffer = async (forceAll = false) => {
    if (!fileMeta || aborted || tooLarge || uploadError) return;
    while (pendingBytes >= UPLOAD_CHUNK_BYTES || (forceAll && pendingBytes > 0)) {
      const merged = Buffer.concat(pendingBuffers, pendingBytes);
      const sliceSize = forceAll ? merged.length : UPLOAD_CHUNK_BYTES;
      const toWrite = merged.subarray(0, sliceSize);
      const remainder = merged.subarray(sliceSize);
      pendingBuffers = remainder.length > 0 ? [remainder] : [];
      pendingBytes = remainder.length;

      const idx = chunkIndex++;
      await client.query(
        `INSERT INTO direkt_datei_chunks (datei_id, chunk_index, daten)
         VALUES ($1, $2, $3)`,
        [fileMeta.id, idx, toWrite]
      );
      if (forceAll) break;
    }
  };

  try {
    await client.query('BEGIN');
    txActive = true;
  } catch (err) {
    releaseOnce();
    console.error(err);
    return finishResponse(500, { error: 'Datenbankfehler beim Starten des Uploads' });
  }

  const cleanupAbort = async () => {
    if (aborted) return;
    aborted = true;
    try { await writeChain; } catch (_) {}
    await rollbackQuietly();
    releaseOnce();
  };

  const onReqAborted = () => {
    if (!responded) {
      cleanupAbort();
    }
  };
  req.on('aborted', onReqAborted);
  res.on('close', () => {
    if (!res.writableEnded && !responded) {
      cleanupAbort();
    }
  });

  busboy.on('field', (name, val) => {
    if (name === 'text' && typeof val === 'string') {
      commentText = val.replace(/\0/g, '').trim().slice(0, 4000);
    }
  });

  busboy.on('file', (fieldname, fileStream, info) => {
    if (fileSeen || fieldname !== 'datei') {
      fileStream.resume();
      return;
    }
    fileSeen = true;

    const safeName = sanitizeFilename(info?.filename || 'datei');
    const safeMime = sanitizeMimeType(info?.mimeType || 'application/octet-stream');

    const createPromise = client.query(
      `INSERT INTO direkt_dateien (sender_id, empfaenger_id, dateiname, mime_type, groesse_bytes)
       VALUES ($1, $2, $3, $4, 0)
       RETURNING id, erstellt_am`,
      [selfId, partnerId, safeName, safeMime]
    ).then(r => {
      fileMeta = {
        id: Number(r.rows[0].id),
        dateiname: safeName,
        mime_type: safeMime,
        erstellt_am: r.rows[0].erstellt_am
      };
    });
    writeChain = writeChain.then(() => createPromise).catch(err => {
      uploadError = err;
    });

    fileStream.on('limit', () => {
      tooLarge = true;
      fileStream.resume();
    });

    fileStream.on('data', (chunk) => {
      if (aborted || tooLarge || uploadError) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_UPLOAD_BYTES) {
        tooLarge = true;
        return;
      }
      pendingBuffers.push(chunk);
      pendingBytes += chunk.length;

      if (pendingBytes >= UPLOAD_CHUNK_BYTES) {
        fileStream.pause();
        writeChain = writeChain
          .then(() => flushChunkBuffer(false))
          .catch(err => { uploadError = err; })
          .finally(() => {
            if (!fileStream.destroyed) fileStream.resume();
          });
      }
    });

    fileStream.on('error', (err) => {
      uploadError = err;
    });
  });

  busboy.on('error', (err) => {
    uploadError = err;
  });

  busboy.on('finish', async () => {
    req.off('aborted', onReqAborted);
    try {
      await writeChain;

      if (aborted) {
        await rollbackQuietly();
        return;
      }
      if (tooLarge) {
        await rollbackQuietly();
        return finishResponse(413, { error: 'Datei ist zu groß. Maximal 50 MB pro Datei erlaubt.' });
      }
      if (uploadError) {
        await rollbackQuietly();
        console.error('DM-Upload-Fehler:', uploadError.message);
        return finishResponse(500, { error: 'Datei-Upload fehlgeschlagen' });
      }
      if (!fileSeen || !fileMeta || totalBytes === 0) {
        await rollbackQuietly();
        return finishResponse(400, { error: 'Bitte eine gültige, nicht-leere Datei auswählen.' });
      }

      await flushChunkBuffer(true);

      const msgRes = await client.query(
        `INSERT INTO direkt_nachrichten (sender_id, empfaenger_id, text)
         VALUES ($1, $2, $3)
         RETURNING id, sender_id, empfaenger_id, text, erstellt_am`,
        [selfId, partnerId, commentText]
      );
      const msg = msgRes.rows[0];

      await client.query(
        `UPDATE direkt_dateien
         SET nachricht_id = $1, groesse_bytes = $2
         WHERE id = $3`,
        [msg.id, totalBytes, fileMeta.id]
      );

      await client.query('COMMIT');
      txActive = false;

      finishResponse(201, {
        ...msg,
        id: Number(msg.id),
        sender_id: Number(msg.sender_id),
        empfaenger_id: Number(msg.empfaenger_id),
        sender_name: req.user.name,
        sender_rolle: req.user.rolle,
        dateien: [{
          id: fileMeta.id,
          nachricht_id: Number(msg.id),
          sender_id: selfId,
          empfaenger_id: partnerId,
          dateiname: fileMeta.dateiname,
          mime_type: fileMeta.mime_type,
          groesse_bytes: totalBytes,
          erstellt_am: fileMeta.erstellt_am,
          kann_loeschen: true
        }]
      });
    } catch (err) {
      await rollbackQuietly();
      console.error('DM-Upload-Commit-Fehler:', err.message);
      finishResponse(500, { error: 'Datei konnte nicht gespeichert werden' });
    } finally {
      releaseOnce();
    }
  });

  req.on('error', (err) => {
    uploadError = err;
  });

  req.pipe(busboy);
});

app.get('/api/direkt-chats/:partnerId/dateien/:dateiId/download', authMiddleware, async (req, res) => {
  const partnerId = Number(req.params.partnerId);
  const dateiId = Number(req.params.dateiId);
  const selfId = Number(req.user.id);
  if (!Number.isInteger(partnerId) || partnerId <= 0 || partnerId === selfId || !Number.isInteger(dateiId) || dateiId <= 0) {
    return res.status(400).json({ error: 'Ungültige Anfrage' });
  }
  try {
    const metaRes = await pool.query(
      `SELECT id, dateiname, mime_type, groesse_bytes
       FROM direkt_dateien
       WHERE id = $1
         AND ((sender_id = $2 AND empfaenger_id = $3) OR (sender_id = $3 AND empfaenger_id = $2))`,
      [dateiId, selfId, partnerId]
    );
    if (metaRes.rowCount === 0) {
      return res.status(404).json({ error: 'Datei nicht gefunden' });
    }
    const meta = metaRes.rows[0];
    const safeMime = sanitizeMimeType(meta.mime_type);

    res.setHeader('Content-Type', safeMime);
    res.setHeader('Content-Disposition', buildContentDisposition(meta.dateiname));
    res.setHeader('Content-Length', String(meta.groesse_bytes));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');

    const idxRes = await pool.query(
      `SELECT chunk_index FROM direkt_datei_chunks
       WHERE datei_id = $1
       ORDER BY chunk_index ASC`,
      [dateiId]
    );

    for (const row of idxRes.rows) {
      if (res.destroyed) break;
      const chunkRes = await pool.query(
        'SELECT daten FROM direkt_datei_chunks WHERE datei_id = $1 AND chunk_index = $2',
        [dateiId, row.chunk_index]
      );
      if (chunkRes.rowCount > 0) {
        const buf = chunkRes.rows[0].daten;
        if (!res.write(buf)) {
          await new Promise(resolve => res.once('drain', resolve));
        }
      }
    }
    if (!res.destroyed) res.end();
  } catch (err) {
    console.error('DM-Download-Fehler:', err.message);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Datei konnte nicht heruntergeladen werden' });
    } else if (!res.destroyed) {
      res.destroy();
    }
  }
});

app.delete('/api/direkt-chats/:partnerId/dateien/:dateiId', authMiddleware, async (req, res) => {
  const partnerId = Number(req.params.partnerId);
  const dateiId = Number(req.params.dateiId);
  const selfId = Number(req.user.id);
  if (!Number.isInteger(partnerId) || partnerId <= 0 || partnerId === selfId || !Number.isInteger(dateiId) || dateiId <= 0) {
    return res.status(400).json({ error: 'Ungültige Anfrage' });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const fileRes = await client.query(
      `SELECT id, nachricht_id, sender_id
       FROM direkt_dateien
       WHERE id = $1
         AND ((sender_id = $2 AND empfaenger_id = $3) OR (sender_id = $3 AND empfaenger_id = $2))`,
      [dateiId, selfId, partnerId]
    );
    if (fileRes.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Datei nicht gefunden' });
    }
    const file = fileRes.rows[0];
    if (Number(file.sender_id) !== selfId) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'Keine Berechtigung zum Löschen dieser Datei' });
    }

    await client.query('DELETE FROM direkt_dateien WHERE id = $1', [dateiId]);
    if (file.nachricht_id) {
      await client.query(
        `DELETE FROM direkt_nachrichten n
         WHERE n.id = $1
           AND TRIM(COALESCE(n.text, '')) = ''
           AND NOT EXISTS (SELECT 1 FROM direkt_dateien d WHERE d.nachricht_id = n.id)`,
        [file.nachricht_id]
      );
    }
    await client.query('COMMIT');
    res.json({ success: true });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    console.error(err);
    res.status(500).json({ error: 'Datei konnte nicht gelöscht werden' });
  } finally {
    client.release();
  }
});

const { createQualitaetRouter } = require('./routes/qualitaet');
app.use('/api/qualitaet', createQualitaetRouter({
  pool,
  authMiddleware,
  createRateLimiter,
  sanitizeRichHtml,
  stripHtmlToText,
  sanitizeFilename,
  sanitizeMimeType,
  buildContentDisposition,
  logVerlauf
}));

const { createSchichtberichteRouter } = require('./routes/schichtberichte');
app.use('/api/schichtberichte', createSchichtberichteRouter({
  pool,
  authMiddleware,
  createRateLimiter,
  sanitizeRichHtml,
  stripHtmlToText,
  sanitizeFilename,
  sanitizeMimeType,
  buildContentDisposition,
  logVerlauf
}));

const { createMaschinenRouter } = require('./routes/maschinen');
app.use('/api/maschinen', createMaschinenRouter({
  pool,
  authMiddleware,
  createRateLimiter,
  sanitizeRichHtml,
  stripHtmlToText,
  sanitizeFilename,
  sanitizeMimeType,
  buildContentDisposition,
  logVerlauf,
  appUrl: APP_URL
}));

const { createMaterialRouter } = require('./routes/material');
app.use('/api/material', createMaterialRouter({
  pool,
  authMiddleware,
  createRateLimiter,
  sanitizeRichHtml,
  stripHtmlToText,
  logVerlauf
}));

const { createBetriebRouter } = require('./routes/betrieb');
app.use('/api/betrieb', createBetriebRouter({
  pool,
  authMiddleware,
  createRateLimiter
}));

const PORT = process.env.PORT || 3000;
initDatabase().then(() => {
  app.listen(PORT, () => {
    console.log(`Becker Solingen Aufgaben-Server läuft auf Port ${PORT}`);
  });
});
