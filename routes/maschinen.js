const express = require('express');
const { isBoss, requireBoss, canAccessDepartment } = require('../middleware/permissions');
const { createLinkedTask } = require('../services/taskService');
const {
  parseSingleFileUpload,
  storeFileChunks,
  streamFileChunks
} = require('../services/fileService');
const { notifyBosses, notifyUser } = require('../services/notificationService');
const { generateQrSvg, generateQrDataUrl } = require('../services/qrService');

const MASCHINEN_STATUS = new Set(['in_betrieb', 'wartung_erforderlich', 'in_wartung', 'ausser_betrieb']);
const KRITIKALITAET = new Set(['niedrig', 'mittel', 'hoch', 'kritisch']);
const MASCHINEN_DATEI_KATEGORIEN = new Set(['bild', 'handbuch', 'wartung', 'sonstige']);
const INTERVALL_TAGE = {
  taeglich: 1,
  woechentlich: 7,
  monatlich: 30,
  halbjaehrlich: 182,
  jaehrlich: 365
};
const WARTUNG_STATUS = new Set(['offen', 'in_bearbeitung', 'abgeschlossen']);

function parseValidDate(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const trimmed = raw.trim();
  if (!/^[1-9]\d{3}-\d{2}-\d{2}$/.test(trimmed)) return undefined;
  const d = new Date(`${trimmed}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || !d.toISOString().startsWith(trimmed)) return undefined;
  return trimmed;
}

function addDaysIso(dateStr, days) {
  const d = new Date(`${String(dateStr).slice(0, 10)}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + Math.max(1, Number(days) || 1));
  return d.toISOString().slice(0, 10);
}

// Idempotente Erzeugung fälliger präventiver Wartungsaufträge (kein Duplikat dank Unique Index)
async function ensureDueMaintenanceOrders(pool) {
  const dueRes = await pool.query(
    `SELECT wi.*, m.name AS maschine_name, m.kennnummer, m.abteilung_id
     FROM wartungsintervalle wi
     JOIN maschinen m ON m.id = wi.maschine_id
     WHERE wi.aktiv = TRUE AND wi.naechste_faelligkeit <= CURRENT_DATE + INTERVAL '7 days'`
  );
  for (const wi of dueRes.rows) {
    const dueIso = wi.naechste_faelligkeit instanceof Date
      ? wi.naechste_faelligkeit.toISOString().slice(0, 10)
      : String(wi.naechste_faelligkeit).slice(0, 10);

    const ins = await pool.query(
      `INSERT INTO wartungsauftraege (
         maschine_id, intervall_id, typ, titel, beschreibung, dringlichkeit,
         status, geplant_am, verantwortlich_id
       )
       VALUES ($1, $2, 'wartung', $3, $4, 'mittel', 'offen', $5, $6)
       ON CONFLICT (intervall_id, geplant_am) WHERE intervall_id IS NOT NULL AND geplant_am IS NOT NULL
       DO NOTHING
       RETURNING id`,
      [
        wi.maschine_id,
        wi.id,
        `${wi.titel} (${wi.kennnummer})`.slice(0, 200),
        wi.beschreibung || `Planmäßige Wartung (${wi.intervall_typ})`,
        dueIso,
        wi.verantwortlich_id
      ]
    );
    if (ins.rowCount > 0 && wi.verantwortlich_id) {
      await notifyUser(pool, {
        empfaengerId: wi.verantwortlich_id,
        typ: 'wartung_faellig',
        titel: `Wartung fällig: ${wi.maschine_name}`,
        nachricht: `${wi.titel} geplant am ${dueIso}`,
        zielTyp: 'maschinen',
        zielId: wi.maschine_id,
        dedupKey: `wartung-due-${wi.id}-${dueIso}`
      });
    }
  }
}

function createMaschinenRouter({
  pool,
  authMiddleware,
  createRateLimiter,
  sanitizeRichHtml,
  stripHtmlToText,
  sanitizeFilename,
  sanitizeMimeType,
  buildContentDisposition,
  logVerlauf,
  appUrl = ''
}) {
  const router = express.Router();

  const writeLimiter = createRateLimiter({
    windowMs: 60 * 1000,
    max: 60,
    keyFn: (req) => `masch-write:${req.user?.id || req.ip || 'unknown'}`,
    message: 'Zu viele Änderungen bei Maschinen/Wartung. Bitte kurz warten.'
  });

  const uploadLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 30,
    keyFn: (req) => `masch-upload:${req.user?.id || req.ip || 'unknown'}`,
    message: 'Zu viele Uploads. Bitte später erneut versuchen.'
  });

  router.use(authMiddleware);

  async function logMaschinenVerlauf(db, maschineId, autorId, aktion, alt, neu, nachricht) {
    await db.query(
      `INSERT INTO maschinen_verlauf (maschine_id, autor_id, aktion, alter_wert, neuer_wert, nachricht)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [maschineId, autorId || null, aktion, alt || null, neu || null, nachricht || '']
    );
  }

  // Kalender-Endpunkt für Integration in bestehenden calendar.js
  router.get('/kalender', async (req, res) => {
    try {
      await ensureDueMaintenanceOrders(pool);
      const params = [];
      let where = `WHERE w.geplant_am IS NOT NULL`;
      if (!isBoss(req.user)) {
        params.push(Number(req.user.id), req.user.abteilung_id ? Number(req.user.abteilung_id) : -1);
        where += ` AND (w.verantwortlich_id = $1 OR m.abteilung_id = $2)`;
      }
      const result = await pool.query(
        `SELECT w.id, w.maschine_id, w.titel, w.typ, w.status, w.dringlichkeit, w.geplant_am,
                m.name AS maschine_name, m.kennnummer
         FROM wartungsauftraege w
         JOIN maschinen m ON m.id = w.maschine_id
         ${where}
         ORDER BY w.geplant_am ASC`,
        params
      );
      res.json(result.rows);
    } catch (err) {
      console.error('Maschinen-Kalender-Fehler:', err.message);
      res.status(500).json({ error: 'Wartungskalender konnte nicht geladen werden' });
    }
  });

  // Alle Wartungsaufträge (inkl. idempotenter Fälligkeitsprüfung)
  router.get('/wartungen', async (req, res) => {
    try {
      await ensureDueMaintenanceOrders(pool);
      const conditions = [];
      const params = [];
      if (!isBoss(req.user)) {
        params.push(Number(req.user.id), req.user.abteilung_id ? Number(req.user.abteilung_id) : -1);
        conditions.push(`(w.verantwortlich_id = $${params.length - 1} OR w.gemeldet_von = $${params.length - 1} OR m.abteilung_id = $${params.length})`);
      }
      if (typeof req.query.status === 'string' && req.query.status === 'offen_alle') {
        conditions.push(`w.status <> 'abgeschlossen'`);
      } else if (typeof req.query.status === 'string' && WARTUNG_STATUS.has(req.query.status)) {
        params.push(req.query.status);
        conditions.push(`w.status = $${params.length}`);
      }
      if (req.query.typ === 'wartung' || req.query.typ === 'reparatur') {
        params.push(req.query.typ);
        conditions.push(`w.typ = $${params.length}`);
      }
      const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      const result = await pool.query(
        `SELECT w.*, m.name AS maschine_name, m.kennnummer, m.abteilung_id,
                a.name AS abteilung_name,
                CASE WHEN v.id IS NOT NULL THEN (v.vorname || ' ' || v.nachname) ELSE NULL END AS verantwortlich_name,
                CASE WHEN g.id IS NOT NULL THEN (g.vorname || ' ' || g.nachname) ELSE NULL END AS gemeldet_von_name
         FROM wartungsauftraege w
         JOIN maschinen m ON m.id = w.maschine_id
         LEFT JOIN abteilungen a ON a.id = m.abteilung_id
         LEFT JOIN mitarbeiter v ON v.id = w.verantwortlich_id
         LEFT JOIN mitarbeiter g ON g.id = w.gemeldet_von
         ${whereSql}
         ORDER BY
           CASE WHEN w.status = 'abgeschlossen' THEN 1 ELSE 0 END ASC,
           CASE WHEN w.geplant_am IS NOT NULL AND w.geplant_am < CURRENT_DATE AND w.status <> 'abgeschlossen' THEN 0 ELSE 1 END ASC,
           CASE w.dringlichkeit WHEN 'kritisch' THEN 0 WHEN 'hoch' THEN 1 WHEN 'mittel' THEN 2 ELSE 3 END ASC,
           w.geplant_am ASC NULLS LAST, w.id DESC
         LIMIT 200`,
        params
      );
      res.json(result.rows);
    } catch (err) {
      console.error('Wartungsliste-Fehler:', err.message);
      res.status(500).json({ error: 'Wartungsaufträge konnten nicht geladen werden' });
    }
  });

  // Reparaturmeldung durch beliebigen Mitarbeiter
  router.post('/reparaturmeldung', writeLimiter, async (req, res) => {
    const maschineId = Number(req.body?.maschine_id);
    const beschreibung = stripHtmlToText(sanitizeRichHtml(req.body?.beschreibung)).trim();
    const auswirkung = stripHtmlToText(sanitizeRichHtml(req.body?.auswirkung || '')).trim().slice(0, 500);
    const dringlichkeit = KRITIKALITAET.has(req.body?.dringlichkeit) ? req.body.dringlichkeit : 'hoch';
    if (!Number.isInteger(maschineId) || maschineId <= 0 || !beschreibung) {
      return res.status(400).json({ error: 'Maschine und Fehlerbeschreibung sind erforderlich' });
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const mRes = await client.query('SELECT * FROM maschinen WHERE id = $1', [maschineId]);
      if (mRes.rowCount === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Maschine nicht gefunden' });
      }
      const m = mRes.rows[0];
      const ins = await client.query(
        `INSERT INTO wartungsauftraege (
           maschine_id, typ, titel, beschreibung, dringlichkeit, auswirkung,
           status, geplant_am, gemeldet_von
         )
         VALUES ($1, 'reparatur', $2, $3, $4, $5, 'offen', CURRENT_DATE, $6)
         RETURNING *`,
        [
          maschineId,
          `Störung: ${m.name} – ${beschreibung.slice(0, 80)}`.slice(0, 200),
          beschreibung,
          dringlichkeit,
          auswirkung,
          req.user.id
        ]
      );
      if (dringlichkeit === 'kritisch' || dringlichkeit === 'hoch') {
        await client.query(
          `UPDATE maschinen SET status = 'wartung_erforderlich', aktualisiert_am = NOW() WHERE id = $1 AND status = 'in_betrieb'`,
          [maschineId]
        );
      }
      await logMaschinenVerlauf(client, maschineId, req.user.id, 'REPARATUR_GEMELDET', null, dringlichkeit, beschreibung);
      await notifyBosses(client, {
        typ: 'reparaturmeldung',
        titel: `Störung gemeldet: ${m.name} (${dringlichkeit})`,
        nachricht: `${req.user.name}: ${beschreibung.slice(0, 140)}`,
        zielTyp: 'maschinen',
        zielId: maschineId,
        dedupKey: `rep-${ins.rows[0].id}`
      }, { excludeUserId: req.user.id });
      await client.query('COMMIT');
      res.status(201).json(ins.rows[0]);
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      console.error('Reparaturmeldung-Fehler:', err.message);
      res.status(500).json({ error: 'Reparaturmeldung konnte nicht gespeichert werden' });
    } finally {
      client.release();
    }
  });

  // Manuellen Wartungsauftrag anlegen (Vorgesetzter)
  router.post('/wartungen', requireBoss, writeLimiter, async (req, res) => {
    const maschineId = Number(req.body?.maschine_id);
    const titel = stripHtmlToText(sanitizeRichHtml(req.body?.titel)).trim();
    const beschreibung = sanitizeRichHtml(req.body?.beschreibung || '');
    const geplantAm = parseValidDate(req.body?.geplant_am);
    const dringlichkeit = KRITIKALITAET.has(req.body?.dringlichkeit) ? req.body.dringlichkeit : 'mittel';
    const verRaw = req.body?.verantwortlich_id;
    const verId = verRaw ? Number(verRaw) : null;
    if (!Number.isInteger(maschineId) || maschineId <= 0 || !titel || geplantAm === undefined) {
      return res.status(400).json({ error: 'Maschine, Titel und gültiges Datum erforderlich' });
    }
    try {
      const ins = await pool.query(
        `INSERT INTO wartungsauftraege (maschine_id, typ, titel, beschreibung, dringlichkeit, status, geplant_am, gemeldet_von, verantwortlich_id)
         VALUES ($1, 'wartung', $2, $3, $4, 'offen', $5, $6, $7)
         RETURNING *`,
        [maschineId, titel.slice(0, 200), beschreibung, dringlichkeit, geplantAm, req.user.id, verId]
      );
      res.status(201).json(ins.rows[0]);
    } catch (err) {
      console.error('Wartung-Erstellen-Fehler:', err.message);
      res.status(500).json({ error: 'Wartungsauftrag konnte nicht erstellt werden' });
    }
  });

  // Wartungsauftrag starten / dokumentieren / abschließen (inkl. MTTR-Berechnung & Intervall-Fortschreibung)
  router.patch('/wartungen/:auftragId', writeLimiter, async (req, res) => {
    const auftragId = Number(req.params.auftragId);
    if (!Number.isInteger(auftragId) || auftragId <= 0) return res.status(400).json({ error: 'Ungültige Auftrags-ID' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const wRes = await client.query(
        `SELECT w.*, m.abteilung_id
         FROM wartungsauftraege w
         JOIN maschinen m ON m.id = w.maschine_id
         WHERE w.id = $1 FOR UPDATE OF w`,
        [auftragId]
      );
      if (wRes.rowCount === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Wartungsauftrag nicht gefunden' });
      }
      const w = wRes.rows[0];
      if (!isBoss(req.user) && Number(w.verantwortlich_id) !== Number(req.user.id) && !canAccessDepartment(req.user, w.abteilung_id)) {
        await client.query('ROLLBACK');
        return res.status(403).json({ error: 'Keine Berechtigung' });
      }

      const nextStatus = WARTUNG_STATUS.has(req.body?.status) ? req.body.status : w.status;
      const arbeiten = req.body?.durchgefuehrte_arbeiten !== undefined
        ? sanitizeRichHtml(req.body.durchgefuehrte_arbeiten)
        : w.durchgefuehrte_arbeiten;
      const ergebnis = req.body?.ergebnis !== undefined
        ? stripHtmlToText(sanitizeRichHtml(req.body.ergebnis)).trim().slice(0, 500)
        : w.ergebnis;
      const material = req.body?.materialverbrauch !== undefined
        ? stripHtmlToText(sanitizeRichHtml(req.body.materialverbrauch)).trim().slice(0, 500)
        : w.materialverbrauch;

      let beginnAm = w.beginn_am;
      let endeAm = w.ende_am;
      let dauerMinuten = w.dauer_minuten;
      if (nextStatus === 'in_bearbeitung' && !beginnAm) {
        beginnAm = new Date();
      }
      if (nextStatus === 'abgeschlossen') {
        if (!beginnAm) beginnAm = new Date();
        if (!endeAm) endeAm = new Date();
        dauerMinuten = Math.max(1, Math.round((new Date(endeAm) - new Date(beginnAm)) / 60000));
      }

      let naechsterTermin = w.naechster_termin;
      if (nextStatus === 'abgeschlossen' && w.intervall_id) {
        const iRes = await client.query('SELECT * FROM wartungsintervalle WHERE id = $1', [w.intervall_id]);
        if (iRes.rowCount > 0) {
          const iv = iRes.rows[0];
          const todayIso = new Date().toISOString().slice(0, 10);
          naechsterTermin = addDaysIso(todayIso, iv.intervall_tage);
          await client.query(
            'UPDATE wartungsintervalle SET naechste_faelligkeit = $1, aktualisiert_am = NOW() WHERE id = $2',
            [naechsterTermin, iv.id]
          );
        }
      }

      const verId = isBoss(req.user) && req.body?.verantwortlich_id !== undefined
        ? (req.body.verantwortlich_id ? Number(req.body.verantwortlich_id) : null)
        : w.verantwortlich_id;

      const upd = await client.query(
        `UPDATE wartungsauftraege
         SET status = $1, beginn_am = $2, ende_am = $3, dauer_minuten = $4,
             durchgefuehrte_arbeiten = $5, ergebnis = $6, materialverbrauch = $7,
             naechster_termin = $8, verantwortlich_id = $9, aktualisiert_am = NOW()
         WHERE id = $10
         RETURNING *`,
        [nextStatus, beginnAm, endeAm, dauerMinuten, arbeiten, ergebnis, material, naechsterTermin, verId, auftragId]
      );

      if (nextStatus === 'in_bearbeitung') {
        await client.query(`UPDATE maschinen SET status = 'in_wartung', aktualisiert_am = NOW() WHERE id = $1`, [w.maschine_id]);
      } else if (nextStatus === 'abgeschlossen') {
        const openLeft = await client.query(
          `SELECT 1 FROM wartungsauftraege WHERE maschine_id = $1 AND status <> 'abgeschlossen' AND id <> $2 LIMIT 1`,
          [w.maschine_id, auftragId]
        );
        if (openLeft.rowCount === 0) {
          await client.query(`UPDATE maschinen SET status = 'in_betrieb', aktualisiert_am = NOW() WHERE id = $1 AND status <> 'ausser_betrieb'`, [w.maschine_id]);
        }
      }

      await logMaschinenVerlauf(client, w.maschine_id, req.user.id, 'WARTUNG_UPDATE', w.status, nextStatus, `${w.titel} → ${nextStatus}`);
      await client.query('COMMIT');
      res.json(upd.rows[0]);
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      console.error('Wartung-Patch-Fehler:', err.message);
      res.status(500).json({ error: 'Wartungsauftrag konnte nicht aktualisiert werden' });
    } finally {
      client.release();
    }
  });

  // Aufgabe aus Wartungsauftrag erstellen
  router.post('/wartungen/:auftragId/aufgabe', writeLimiter, async (req, res) => {
    const auftragId = Number(req.params.auftragId);
    if (!Number.isInteger(auftragId) || auftragId <= 0) return res.status(400).json({ error: 'Ungültige ID' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const wRes = await client.query(
        `SELECT w.*, m.name AS maschine_name, m.kennnummer, m.abteilung_id
         FROM wartungsauftraege w
         JOIN maschinen m ON m.id = w.maschine_id
         WHERE w.id = $1 FOR UPDATE OF w`,
        [auftragId]
      );
      if (wRes.rowCount === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Wartungsauftrag nicht gefunden' });
      }
      const w = wRes.rows[0];
      if (w.aufgabe_id) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'Es existiert bereits eine verknüpfte Aufgabe' });
      }
      const assigneeId = isBoss(req.user) ? (w.verantwortlich_id || req.user.id) : req.user.id;
      const task = await createLinkedTask(client, {
        titel: `[Wartung ${w.kennnummer}] ${w.titel}`.slice(0, 200),
        beschreibung: `Maschine: ${w.maschine_name}\n${stripHtmlToText(w.beschreibung)}`,
        prioritaet: w.dringlichkeit === 'kritisch' || w.dringlichkeit === 'hoch' ? 'hoch' : 'mittel',
        zugewiesenAnId: assigneeId,
        erteiltVonId: req.user.id,
        faelligAm: w.geplant_am,
        logVerlauf
      });
      await client.query('UPDATE wartungsauftraege SET aufgabe_id = $1, aktualisiert_am = NOW() WHERE id = $2', [task.id, auftragId]);
      await client.query('COMMIT');
      res.status(201).json({ task, aufgabe_id: task.id });
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      console.error('Wartung-Aufgabe-Fehler:', err.message);
      res.status(500).json({ error: 'Aufgabe konnte nicht erstellt werden' });
    } finally {
      client.release();
    }
  });

  // Foto-/Datei-Upload zu Wartungsauftrag/Maschine
  router.post('/wartungen/:auftragId/dateien', uploadLimiter, async (req, res) => {
    const auftragId = Number(req.params.auftragId);
    if (!Number.isInteger(auftragId) || auftragId <= 0) return res.status(400).json({ error: 'Ungültige ID' });
    try {
      const wRes = await pool.query('SELECT id, maschine_id FROM wartungsauftraege WHERE id = $1', [auftragId]);
      if (wRes.rowCount === 0) return res.status(404).json({ error: 'Wartungsauftrag nicht gefunden' });
      const uploaded = await parseSingleFileUpload(req, { sanitizeFilename, sanitizeMimeType });
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const ins = await client.query(
          `INSERT INTO maschinen_dateien (maschine_id, wartungsauftrag_id, hochgeladen_von, dateiname, mime_type, groesse_bytes)
           VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, dateiname, mime_type, groesse_bytes, erstellt_am`,
          [wRes.rows[0].maschine_id, auftragId, req.user.id, uploaded.dateiname, uploaded.mimeType, uploaded.groesseBytes]
        );
        await storeFileChunks(client, 'maschinen_datei_chunks', ins.rows[0].id, uploaded.buffer);
        await client.query('COMMIT');
        res.status(201).json(ins.rows[0]);
      } catch (e) {
        try { await client.query('ROLLBACK'); } catch (_) {}
        throw e;
      } finally {
        client.release();
      }
    } catch (err) {
      if (err && err.status) return res.status(err.status).json({ error: err.message });
      console.error('Maschinen-Upload-Fehler:', err.message);
      res.status(500).json({ error: 'Datei-Upload fehlgeschlagen' });
    }
  });

  router.get('/dateien/:dateiId/download', async (req, res) => {
    const dateiId = Number(req.params.dateiId);
    if (!Number.isInteger(dateiId) || dateiId <= 0) return res.status(400).json({ error: 'Ungültige Datei-ID' });
    try {
      const dRes = await pool.query(
        `SELECT d.*, m.abteilung_id FROM maschinen_dateien d JOIN maschinen m ON m.id = d.maschine_id WHERE d.id = $1`,
        [dateiId]
      );
      if (dRes.rowCount === 0) return res.status(404).json({ error: 'Datei nicht gefunden' });
      const d = dRes.rows[0];
      if (!canAccessDepartment(req.user, d.abteilung_id)) return res.status(403).json({ error: 'Keine Berechtigung' });
      res.setHeader('Content-Type', sanitizeMimeType(d.mime_type));
      res.setHeader('Content-Disposition', buildContentDisposition(d.dateiname));
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, no-store');
      await streamFileChunks(pool, 'maschinen_datei_chunks', d.id, res);
    } catch (err) {
      console.error('Maschinen-Download-Fehler:', err.message);
      if (!res.headersSent) res.status(500).json({ error: 'Download fehlgeschlagen' });
    }
  });

  // Maschinenübersicht
  router.get('/', async (req, res) => {
    try {
      const conditions = [];
      const params = [];
      if (!isBoss(req.user)) {
        params.push(req.user.abteilung_id ? Number(req.user.abteilung_id) : -1);
        conditions.push(`m.abteilung_id = $${params.length}`);
      } else if (req.query.abteilung_id && req.query.abteilung_id !== 'alle') {
        const parsedAbt = Number(req.query.abteilung_id);
        if (Number.isInteger(parsedAbt) && parsedAbt > 0) {
          params.push(parsedAbt);
          conditions.push(`m.abteilung_id = $${params.length}`);
        }
      }
      if (typeof req.query.status === 'string' && MASCHINEN_STATUS.has(req.query.status)) {
        params.push(req.query.status);
        conditions.push(`m.status = $${params.length}`);
      }
      if (typeof req.query.kritikalitaet === 'string' && KRITIKALITAET.has(req.query.kritikalitaet)) {
        params.push(req.query.kritikalitaet);
        conditions.push(`m.kritikalitaet = $${params.length}`);
      }
      if (typeof req.query.suche === 'string' && req.query.suche.trim()) {
        params.push(`%${req.query.suche.trim().slice(0, 120)}%`);
        const idx = params.length;
        conditions.push(`(m.name ILIKE $${idx} OR m.kennnummer ILIKE $${idx} OR m.standort ILIKE $${idx} OR m.hersteller ILIKE $${idx})`);
      }
      const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      const result = await pool.query(
        `SELECT m.*, a.name AS abteilung_name,
                (SELECT COUNT(*)::int FROM wartungsauftraege w WHERE w.maschine_id = m.id AND w.status <> 'abgeschlossen') AS offene_wartungen,
                (SELECT MIN(wi.naechste_faelligkeit) FROM wartungsintervalle wi WHERE wi.maschine_id = m.id AND wi.aktiv = TRUE) AS naechste_wartung
         FROM maschinen m
         LEFT JOIN abteilungen a ON a.id = m.abteilung_id
         ${whereSql}
         ORDER BY
           CASE m.status WHEN 'ausser_betrieb' THEN 0 WHEN 'wartung_erforderlich' THEN 1 WHEN 'in_wartung' THEN 2 ELSE 3 END ASC,
           m.name ASC`,
        params
      );
      res.json(result.rows);
    } catch (err) {
      console.error('Maschinen-Liste-Fehler:', err.message);
      res.status(500).json({ error: 'Maschinen konnten nicht geladen werden' });
    }
  });

  // Maschine anlegen (Vorgesetzter)
  router.post('/', requireBoss, writeLimiter, async (req, res) => {
    const name = stripHtmlToText(sanitizeRichHtml(req.body?.name)).trim();
    const kennnummer = stripHtmlToText(sanitizeRichHtml(req.body?.kennnummer)).trim().toUpperCase().slice(0, 60);
    const inbetriebnahme = parseValidDate(req.body?.inbetriebnahme);
    const kritikalitaet = KRITIKALITAET.has(req.body?.kritikalitaet) ? req.body.kritikalitaet : 'mittel';
    const status = MASCHINEN_STATUS.has(req.body?.status) ? req.body.status : 'in_betrieb';
    if (!name || !kennnummer || inbetriebnahme === undefined) {
      return res.status(400).json({ error: 'Name, Kennnummer und gültiges Datum erforderlich' });
    }
    const abteilungId = req.body?.abteilung_id ? Number(req.body.abteilung_id) : null;
    try {
      const ins = await pool.query(
        `INSERT INTO maschinen (name, kennnummer, abteilung_id, standort, hersteller, modell, seriennummer, inbetriebnahme, kritikalitaet, status, notizen, erstellt_von)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
         RETURNING *`,
        [
          name.slice(0, 160), kennnummer, abteilungId || null,
          stripHtmlToText(req.body?.standort || '').slice(0, 160),
          stripHtmlToText(req.body?.hersteller || '').slice(0, 120),
          stripHtmlToText(req.body?.modell || '').slice(0, 120),
          stripHtmlToText(req.body?.seriennummer || '').slice(0, 120),
          inbetriebnahme, kritikalitaet, status,
          sanitizeRichHtml(req.body?.notizen || ''),
          req.user.id
        ]
      );
      await logMaschinenVerlauf(pool, ins.rows[0].id, req.user.id, 'ANGELEGT', null, kennnummer, `Maschine ${name} angelegt.`);
      res.status(201).json(ins.rows[0]);
    } catch (err) {
      if (err && err.code === '23505') {
        return res.status(409).json({ error: 'Diese Maschinenkennnummer ist bereits vergeben.' });
      }
      console.error('Maschine-Anlegen-Fehler:', err.message);
      res.status(500).json({ error: 'Maschine konnte nicht angelegt werden' });
    }
  });

  // Maschinenprofil inkl. Intervallen, Wartungsaufträgen, Verlauf & MTTR
  router.get('/:id', async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Ungültige Maschinen-ID' });
    try {
      const mRes = await pool.query(
        `SELECT m.*, a.name AS abteilung_name
         FROM maschinen m
         LEFT JOIN abteilungen a ON a.id = m.abteilung_id
         WHERE m.id = $1`,
        [id]
      );
      if (mRes.rowCount === 0) return res.status(404).json({ error: 'Maschine nicht gefunden' });
      const maschine = mRes.rows[0];
      if (!canAccessDepartment(req.user, maschine.abteilung_id)) {
        return res.status(403).json({ error: 'Keine Berechtigung für diese Maschine' });
      }

      const [intervalleRes, auftraegeRes, verlaufRes, mttrRes, dateienRes] = await Promise.all([
        pool.query(
          `SELECT wi.*, CASE WHEN v.id IS NOT NULL THEN (v.vorname || ' ' || v.nachname) ELSE NULL END AS verantwortlich_name
           FROM wartungsintervalle wi
           LEFT JOIN mitarbeiter v ON v.id = wi.verantwortlich_id
           WHERE wi.maschine_id = $1 ORDER BY wi.naechste_faelligkeit ASC`,
          [id]
        ),
        pool.query(
          `SELECT w.*, CASE WHEN v.id IS NOT NULL THEN (v.vorname || ' ' || v.nachname) ELSE NULL END AS verantwortlich_name
           FROM wartungsauftraege w
           LEFT JOIN mitarbeiter v ON v.id = w.verantwortlich_id
           WHERE w.maschine_id = $1 ORDER BY w.id DESC LIMIT 50`,
          [id]
        ),
        pool.query(
          `SELECT mv.*, CASE WHEN u.id IS NOT NULL THEN (u.vorname || ' ' || u.nachname) ELSE 'System' END AS autor_name
           FROM maschinen_verlauf mv
           LEFT JOIN mitarbeiter u ON u.id = mv.autor_id
           WHERE mv.maschine_id = $1 ORDER BY mv.id DESC LIMIT 50`,
          [id]
        ),
        pool.query(
          `SELECT ROUND(AVG(dauer_minuten))::int AS avg_mttr_min
           FROM wartungsauftraege
           WHERE maschine_id = $1 AND status = 'abgeschlossen' AND dauer_minuten IS NOT NULL`,
          [id]
        ),
        pool.query(
          `SELECT d.id, d.maschine_id, d.wartungsauftrag_id, d.kategorie, d.dateiname, d.mime_type, d.groesse_bytes, d.erstellt_am,
                  CASE WHEN u.id IS NOT NULL THEN (u.vorname || ' ' || u.nachname) ELSE NULL END AS hochgeladen_von_name
           FROM maschinen_dateien d
           LEFT JOIN mitarbeiter u ON u.id = d.hochgeladen_von
           WHERE d.maschine_id = $1
           ORDER BY d.id DESC`,
          [id]
        )
      ]);

      res.json({
        maschine,
        intervalle: intervalleRes.rows,
        auftraege: auftraegeRes.rows,
        verlauf: verlaufRes.rows,
        dateien: dateienRes.rows,
        avg_mttr_min: mttrRes.rows[0]?.avg_mttr_min || null
      });
    } catch (err) {
      console.error('Maschinen-Detail-Fehler:', err.message);
      res.status(500).json({ error: 'Maschinenprofil konnte nicht geladen werden' });
    }
  });

  // QR-Code (SVG / Data-URL) für direkten Deep-Link zur Maschine (CSP-konform, ohne externes CDN)
  router.get('/:id/qr', async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Ungültige Maschinen-ID' });
    try {
      const mRes = await pool.query('SELECT id, kennnummer, abteilung_id FROM maschinen WHERE id = $1', [id]);
      if (mRes.rowCount === 0) return res.status(404).json({ error: 'Maschine nicht gefunden' });
      const m = mRes.rows[0];
      if (!canAccessDepartment(req.user, m.abteilung_id)) {
        return res.status(403).json({ error: 'Keine Berechtigung für diese Maschine' });
      }
      const base = (appUrl || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
      const targetUrl = `${base}/?view=maschinen&id=${id}`;
      const svg = generateQrSvg(targetUrl);
      const dataUrl = generateQrDataUrl(targetUrl);
      res.json({ url: targetUrl, kennnummer: m.kennnummer, svg, dataUrl });
    } catch (err) {
      console.error('QR-Fehler:', err.message);
      res.status(500).json({ error: 'QR-Code konnte nicht erzeugt werden' });
    }
  });

  // Bild / Handbuch / technisches Dokument direkt am Maschinenprofil hochladen
  router.post('/:id/dateien', uploadLimiter, async (req, res) => {
    const maschineId = Number(req.params.id);
    if (!Number.isInteger(maschineId) || maschineId <= 0) return res.status(400).json({ error: 'Ungültige Maschinen-ID' });
    const rawKat = typeof req.query?.kategorie === 'string' ? req.query.kategorie : 'sonstige';
    const kategorie = MASCHINEN_DATEI_KATEGORIEN.has(rawKat) ? rawKat : 'sonstige';
    try {
      const mRes = await pool.query('SELECT id, abteilung_id FROM maschinen WHERE id = $1', [maschineId]);
      if (mRes.rowCount === 0) return res.status(404).json({ error: 'Maschine nicht gefunden' });
      if (!canAccessDepartment(req.user, mRes.rows[0].abteilung_id)) {
        return res.status(403).json({ error: 'Keine Berechtigung für diese Maschine' });
      }
      const uploaded = await parseSingleFileUpload(req, { sanitizeFilename, sanitizeMimeType });
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const ins = await client.query(
          `INSERT INTO maschinen_dateien (maschine_id, wartungsauftrag_id, kategorie, hochgeladen_von, dateiname, mime_type, groesse_bytes)
           VALUES ($1, NULL, $2, $3, $4, $5, $6)
           RETURNING id, maschine_id, kategorie, dateiname, mime_type, groesse_bytes, erstellt_am`,
          [maschineId, kategorie, req.user.id, uploaded.dateiname, uploaded.mimeType, uploaded.groesseBytes]
        );
        await storeFileChunks(client, 'maschinen_datei_chunks', ins.rows[0].id, uploaded.buffer);
        await logMaschinenVerlauf(client, maschineId, req.user.id, 'DATEI', null, uploaded.dateiname, `Dokument (${kategorie}) hochgeladen: ${uploaded.dateiname}`);
        await client.query('COMMIT');
        res.status(201).json({ ...ins.rows[0], hochgeladen_von_name: req.user.name });
      } catch (dbErr) {
        try { await client.query('ROLLBACK'); } catch (_) {}
        throw dbErr;
      } finally {
        client.release();
      }
    } catch (err) {
      if (err && err.status) return res.status(err.status).json({ error: err.message });
      console.error('Maschinen-Dokument-Upload-Fehler:', err.message);
      res.status(500).json({ error: 'Dokument konnte nicht hochgeladen werden' });
    }
  });

  // Maschinenstatus / Stammdaten aktualisieren (Vorgesetzter)
  router.patch('/:id', requireBoss, writeLimiter, async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Ungültige Maschinen-ID' });
    try {
      const ex = await pool.query('SELECT * FROM maschinen WHERE id = $1', [id]);
      if (ex.rowCount === 0) return res.status(404).json({ error: 'Maschine nicht gefunden' });
      const cur = ex.rows[0];
      const sets = ['aktualisiert_am = NOW()'];
      const params = [];
      if (MASCHINEN_STATUS.has(req.body?.status)) {
        params.push(req.body.status);
        sets.push(`status = $${params.length}`);
      }
      if (KRITIKALITAET.has(req.body?.kritikalitaet)) {
        params.push(req.body.kritikalitaet);
        sets.push(`kritikalitaet = $${params.length}`);
      }
      if (typeof req.body?.standort === 'string') {
        params.push(stripHtmlToText(req.body.standort).slice(0, 160));
        sets.push(`standort = $${params.length}`);
      }
      params.push(id);
      const upd = await pool.query(`UPDATE maschinen SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING *`, params);
      if (req.body?.status && req.body.status !== cur.status) {
        await logMaschinenVerlauf(pool, id, req.user.id, 'STATUS', cur.status, req.body.status, `Status geändert: ${cur.status} → ${req.body.status}`);
      }
      res.json(upd.rows[0]);
    } catch (err) {
      console.error('Maschine-Patch-Fehler:', err.message);
      res.status(500).json({ error: 'Maschine konnte nicht aktualisiert werden' });
    }
  });

  // Wartungsintervall anlegen (Vorgesetzter)
  router.post('/:id/intervalle', requireBoss, writeLimiter, async (req, res) => {
    const maschineId = Number(req.params.id);
    const titel = stripHtmlToText(sanitizeRichHtml(req.body?.titel)).trim();
    const intervallTyp = typeof req.body?.intervall_typ === 'string' ? req.body.intervall_typ : 'monatlich';
    const validTypes = new Set([...Object.keys(INTERVALL_TAGE), 'individuell']);
    const startDatum = parseValidDate(req.body?.naechste_faelligkeit) || new Date().toISOString().slice(0, 10);
    if (!Number.isInteger(maschineId) || maschineId <= 0 || !titel || !validTypes.has(intervallTyp)) {
      return res.status(400).json({ error: 'Ungültige Intervall-Angaben' });
    }
    const tage = intervallTyp === 'individuell'
      ? Math.max(1, Math.min(3650, Number(req.body?.intervall_tage) || 30))
      : INTERVALL_TAGE[intervallTyp];
    const verId = req.body?.verantwortlich_id ? Number(req.body.verantwortlich_id) : null;
    try {
      const ins = await pool.query(
        `INSERT INTO wartungsintervalle (maschine_id, titel, beschreibung, intervall_typ, intervall_tage, naechste_faelligkeit, verantwortlich_id, erstellt_von)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
        [maschineId, titel.slice(0, 180), sanitizeRichHtml(req.body?.beschreibung || ''), intervallTyp, tage, startDatum, verId, req.user.id]
      );
      res.status(201).json(ins.rows[0]);
    } catch (err) {
      console.error('Intervall-Fehler:', err.message);
      res.status(500).json({ error: 'Wartungsintervall konnte nicht gespeichert werden' });
    }
  });

  return router;
}

module.exports = { createMaschinenRouter, ensureDueMaintenanceOrders };
