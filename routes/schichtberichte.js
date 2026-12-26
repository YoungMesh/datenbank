const express = require('express');
const { isBoss, canAccessDepartment } = require('../middleware/permissions');
const { createLinkedTask } = require('../services/taskService');
const { notifyDepartment } = require('../services/notificationService');
const {
  parseSingleFileUpload,
  storeFileChunks,
  streamFileChunks
} = require('../services/fileService');

const VALID_SCHICHTEN = new Set(['frueh', 'spaet', 'nacht', 'tag']);
const VALID_AMPEL = new Set(['ok', 'hinweis', 'problem']);
const VALID_EINTRAG_KATEGORIEN = new Set(['information', 'problem', 'massnahme', 'offene_arbeit', 'uebergabehinweis']);
const VALID_BESTAETIGUNG = new Set(['gelesen', 'uebernommen', 'rueckfrage']);

function parseValidDate(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const trimmed = raw.trim();
  if (!/^[1-9]\d{3}-\d{2}-\d{2}$/.test(trimmed)) return undefined;
  const d = new Date(`${trimmed}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || !d.toISOString().startsWith(trimmed)) return undefined;
  return trimmed;
}

function createSchichtberichteRouter({
  pool,
  authMiddleware,
  createRateLimiter,
  sanitizeRichHtml,
  stripHtmlToText,
  sanitizeFilename,
  sanitizeMimeType,
  buildContentDisposition,
  logVerlauf
}) {
  const router = express.Router();

  const writeLimiter = createRateLimiter({
    windowMs: 60 * 1000,
    max: 60,
    keyFn: (req) => `sb-write:${req.user?.id || req.ip || 'unknown'}`,
    message: 'Zu viele Änderungen bei Schichtberichten. Bitte kurz warten.'
  });

  const uploadLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 30,
    keyFn: (req) => `sb-upload:${req.user?.id || req.ip || 'unknown'}`,
    message: 'Zu viele Datei-Uploads bei Schichtberichten. Bitte später erneut versuchen.'
  });

  router.use(authMiddleware);

  async function loadReport(id) {
    const res = await pool.query(
      `SELECT b.*,
              a.name AS abteilung_name,
              (e.vorname || ' ' || e.nachname) AS ersteller_name,
              (SELECT COUNT(*)::int FROM schichtbericht_eintraege se WHERE se.bericht_id = b.id) AS eintraege_anzahl,
              (SELECT COUNT(*)::int FROM schichtbericht_eintraege se WHERE se.bericht_id = b.id AND se.kategorie = 'offene_arbeit' AND se.erledigt = FALSE) AS offene_punkte,
              (SELECT COUNT(*)::int FROM schichtbericht_bestaetigungen sb WHERE sb.bericht_id = b.id) AS bestaetigungen_anzahl,
              (SELECT COUNT(*)::int FROM schichtbericht_bestaetigungen sb WHERE sb.bericht_id = b.id AND sb.status = 'rueckfrage') AS rueckfragen_anzahl
       FROM schichtberichte b
       LEFT JOIN abteilungen a ON a.id = b.abteilung_id
       JOIN mitarbeiter e ON e.id = b.ersteller_id
       WHERE b.id = $1`,
      [id]
    );
    return res.rows[0] || null;
  }

  // Offene Punkte aus dem letzten Schichtbericht derselben Abteilung (Carry-Over)
  router.get('/uebertrag', async (req, res) => {
    try {
      let abteilungId = req.user.abteilung_id ? Number(req.user.abteilung_id) : null;
      if (req.query.abteilung_id && isBoss(req.user)) {
        const parsed = Number(req.query.abteilung_id);
        if (Number.isInteger(parsed) && parsed > 0) abteilungId = parsed;
      }
      if (!abteilungId) return res.json({ bericht: null, eintraege: [] });

      const lastRes = await pool.query(
        `SELECT id, datum, schicht, ampel_status, hinweise_naechste_schicht
         FROM schichtberichte
         WHERE abteilung_id = $1
         ORDER BY datum DESC, CASE schicht WHEN 'nacht' THEN 3 WHEN 'spaet' THEN 2 ELSE 1 END DESC, id DESC
         LIMIT 1`,
        [abteilungId]
      );
      if (lastRes.rowCount === 0) return res.json({ bericht: null, eintraege: [] });

      const prev = lastRes.rows[0];
      const openEntries = await pool.query(
        `SELECT se.*
         FROM schichtbericht_eintraege se
         WHERE se.bericht_id = $1
           AND se.erledigt = FALSE
           AND se.kategorie IN ('offene_arbeit', 'problem', 'uebergabehinweis')
         ORDER BY se.top_prioritaet DESC, se.id ASC`,
        [prev.id]
      );
      res.json({ bericht: prev, eintraege: openEntries.rows });
    } catch (err) {
      console.error('SB-Übertrag-Fehler:', err.message);
      res.status(500).json({ error: 'Offene Übergabepunkte konnten nicht geladen werden' });
    }
  });

  // Liste mit Tages-/Wochenübersicht, Filtern & Suche
  router.get('/', async (req, res) => {
    try {
      const conditions = [];
      const params = [];

      if (!isBoss(req.user)) {
        params.push(Number(req.user.id), req.user.abteilung_id ? Number(req.user.abteilung_id) : -1);
        conditions.push(`(b.ersteller_id = $${params.length - 1} OR b.abteilung_id = $${params.length})`);
      } else if (req.query.abteilung_id && req.query.abteilung_id !== 'alle') {
        const parsedAbt = Number(req.query.abteilung_id);
        if (Number.isInteger(parsedAbt) && parsedAbt > 0) {
          params.push(parsedAbt);
          conditions.push(`b.abteilung_id = $${params.length}`);
        }
      }

      if (typeof req.query.schicht === 'string' && VALID_SCHICHTEN.has(req.query.schicht)) {
        params.push(req.query.schicht);
        conditions.push(`b.schicht = $${params.length}`);
      }
      if (req.query.zeitraum === 'tag') {
        const d = parseValidDate(req.query.datum) || null;
        if (d) {
          params.push(d);
          conditions.push(`b.datum = $${params.length}`);
        } else {
          conditions.push(`b.datum = CURRENT_DATE`);
        }
      } else if (req.query.zeitraum === 'woche') {
        conditions.push(`b.datum >= CURRENT_DATE - INTERVAL '6 days'`);
      }
      if (typeof req.query.suche === 'string' && req.query.suche.trim()) {
        params.push(`%${req.query.suche.trim().slice(0, 120)}%`);
        const idx = params.length;
        conditions.push(`(b.durchgefuehrte_arbeiten ILIKE $${idx} OR b.besondere_vorkommnisse ILIKE $${idx} OR b.hinweise_naechste_schicht ILIKE $${idx} OR b.maschinenprobleme ILIKE $${idx} OR b.qualitaetsprobleme ILIKE $${idx})`);
      }

      const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      params.push(Number(req.user.id));
      const viewerIdx = params.length;
      const result = await pool.query(
        `SELECT b.*,
                a.name AS abteilung_name,
                (e.vorname || ' ' || e.nachname) AS ersteller_name,
                (SELECT COUNT(*)::int FROM schichtbericht_eintraege se WHERE se.bericht_id = b.id) AS eintraege_anzahl,
                (SELECT COUNT(*)::int FROM schichtbericht_eintraege se WHERE se.bericht_id = b.id AND se.kategorie = 'offene_arbeit' AND se.erledigt = FALSE) AS offene_punkte,
                (SELECT COUNT(*)::int FROM schichtbericht_bestaetigungen sb WHERE sb.bericht_id = b.id) AS bestaetigungen_anzahl,
                (SELECT COUNT(*)::int FROM schichtbericht_bestaetigungen sb WHERE sb.bericht_id = b.id AND sb.status = 'rueckfrage') AS rueckfragen_anzahl,
                EXISTS (
                  SELECT 1 FROM schichtbericht_bestaetigungen sb
                  WHERE sb.bericht_id = b.id AND sb.mitarbeiter_id = $${viewerIdx}
                ) AS von_mir_bestaetigt
         FROM schichtberichte b
         LEFT JOIN abteilungen a ON a.id = b.abteilung_id
         JOIN mitarbeiter e ON e.id = b.ersteller_id
         ${whereSql}
         ORDER BY b.datum DESC, CASE b.schicht WHEN 'nacht' THEN 3 WHEN 'spaet' THEN 2 ELSE 1 END DESC, b.id DESC
         LIMIT 150`,
        params
      );
      res.json(result.rows);
    } catch (err) {
      console.error('SB-Liste-Fehler:', err.message);
      res.status(500).json({ error: 'Schichtberichte konnten nicht geladen werden' });
    }
  });

  // Neuen Schichtbericht anlegen (inkl. optionalem Auto-Übertrag offener Punkte)
  router.post('/', writeLimiter, async (req, res) => {
    const schicht = typeof req.body?.schicht === 'string' ? req.body.schicht : '';
    const ampelStatus = typeof req.body?.ampel_status === 'string' ? req.body.ampel_status : '';
    const datum = parseValidDate(req.body?.datum);

    if (!VALID_SCHICHTEN.has(schicht)) {
      return res.status(400).json({ error: 'Bitte eine gültige Schicht wählen (Früh/Spät/Nacht)' });
    }
    if (!VALID_AMPEL.has(ampelStatus)) {
      return res.status(400).json({ error: 'Bitte explizit einen Schichtstatus wählen (OK / Hinweis / Problem)' });
    }
    if (datum === undefined) {
      return res.status(400).json({ error: 'Ungültiges Datum (YYYY-MM-DD)' });
    }

    let abteilungId = req.user.abteilung_id ? Number(req.user.abteilung_id) : null;
    if (isBoss(req.user) && req.body?.abteilung_id) {
      const parsedAbt = Number(req.body.abteilung_id);
      if (Number.isInteger(parsedAbt) && parsedAbt > 0) abteilungId = parsedAbt;
    }

    const uebertragIds = Array.isArray(req.body?.uebertrag_ids)
      ? [...new Set(req.body.uebertrag_ids.map(Number).filter(n => Number.isInteger(n) && n > 0))].slice(0, 30)
      : [];

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const ins = await client.query(
        `INSERT INTO schichtberichte (
           abteilung_id, datum, schicht, ampel_status, ersteller_id,
           durchgefuehrte_arbeiten, besondere_vorkommnisse, produktionsprobleme,
           maschinenprobleme, qualitaetsprobleme, offene_arbeiten, hinweise_naechste_schicht
         )
         VALUES ($1, COALESCE($2, CURRENT_DATE), $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         RETURNING id, datum`,
        [
          abteilungId,
          datum,
          schicht,
          ampelStatus,
          req.user.id,
          sanitizeRichHtml(req.body?.durchgefuehrte_arbeiten || ''),
          sanitizeRichHtml(req.body?.besondere_vorkommnisse || ''),
          sanitizeRichHtml(req.body?.produktionsprobleme || ''),
          sanitizeRichHtml(req.body?.maschinenprobleme || ''),
          sanitizeRichHtml(req.body?.qualitaetsprobleme || ''),
          sanitizeRichHtml(req.body?.offene_arbeiten || ''),
          sanitizeRichHtml(req.body?.hinweise_naechste_schicht || '')
        ]
      );
      const berichtId = ins.rows[0].id;

      // Offene Punkte aus der vorherigen Schicht übernehmen (Shop-Floor.ai Carry-Over)
      if (uebertragIds.length > 0 && abteilungId) {
        const prevEntries = await client.query(
          `SELECT se.*
           FROM schichtbericht_eintraege se
           JOIN schichtberichte sb ON sb.id = se.bericht_id
           WHERE se.id = ANY($1::int[]) AND sb.abteilung_id = $2 AND se.erledigt = FALSE`,
          [uebertragIds, abteilungId]
        );
        for (const pe of prevEntries.rows) {
          await client.query(
            `INSERT INTO schichtbericht_eintraege (
               bericht_id, kategorie, text, top_prioritaet, uebernommen_von_id,
               aufgabe_id, qm_fall_id, maschine_id, wartungsauftrag_id, erstellt_von
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
            [
              berichtId, pe.kategorie, pe.text, pe.top_prioritaet, pe.id,
              pe.aufgabe_id, pe.qm_fall_id, pe.maschine_id, pe.wartungsauftrag_id, req.user.id
            ]
          );
        }
      }

      if (abteilungId) {
        await notifyDepartment(client, abteilungId, {
          typ: 'schichtuebergabe',
          titel: `Neue Schichtübergabe (${schicht === 'frueh' ? 'Früh' : schicht === 'spaet' ? 'Spät' : 'Nacht'})`,
          nachricht: `Erstellt von ${req.user.name} · Bitte prüfen und quittieren.`,
          zielTyp: 'schichtberichte',
          zielId: berichtId,
          dedupKey: `sb-neu-${berichtId}`
        }, { excludeUserId: req.user.id });
      }

      await client.query('COMMIT');
      const created = await loadReport(berichtId);
      res.status(201).json(created);
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      if (err && err.code === '23505') {
        return res.status(409).json({ error: 'Für diese Abteilung, dieses Datum und diese Schicht existiert bereits ein Bericht.' });
      }
      console.error('SB-Erstellen-Fehler:', err.message);
      res.status(500).json({ error: 'Schichtbericht konnte nicht gespeichert werden' });
    } finally {
      client.release();
    }
  });

  // Details inkl. Einträge & Bestätigungen
  router.get('/:id', async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Ungültige Berichts-ID' });
    try {
      const bericht = await loadReport(id);
      if (!bericht) return res.status(404).json({ error: 'Schichtbericht nicht gefunden' });
      if (!isBoss(req.user) && Number(bericht.ersteller_id) !== Number(req.user.id) && !canAccessDepartment(req.user, bericht.abteilung_id)) {
        return res.status(403).json({ error: 'Keine Berechtigung für diesen Schichtbericht' });
      }

      const [eintraegeRes, bestRes, dateienRes] = await Promise.all([
        pool.query(
          `SELECT se.*,
                  a.titel AS aufgabe_titel, a.status AS aufgabe_status,
                  q.vorgangsnummer AS qm_vorgangsnummer,
                  m.name AS maschine_name, m.kennnummer AS maschine_kennnummer,
                  w.titel AS wartung_titel,
                  (u.vorname || ' ' || u.nachname) AS erstellt_von_name
           FROM schichtbericht_eintraege se
           LEFT JOIN aufgaben a ON a.id = se.aufgabe_id
           LEFT JOIN qm_faelle q ON q.id = se.qm_fall_id
           LEFT JOIN maschinen m ON m.id = se.maschine_id
           LEFT JOIN wartungsauftraege w ON w.id = se.wartungsauftrag_id
           LEFT JOIN mitarbeiter u ON u.id = se.erstellt_von
           WHERE se.bericht_id = $1
           ORDER BY se.top_prioritaet DESC, se.erledigt ASC, se.id ASC`,
          [id]
        ),
        pool.query(
          `SELECT sb.*, (u.vorname || ' ' || u.nachname) AS mitarbeiter_name
           FROM schichtbericht_bestaetigungen sb
           JOIN mitarbeiter u ON u.id = sb.mitarbeiter_id
           WHERE sb.bericht_id = $1
           ORDER BY sb.bestaetigt_am DESC`,
          [id]
        ),
        pool.query(
          `SELECT d.id, d.bericht_id, d.dateiname, d.mime_type, d.groesse_bytes, d.erstellt_am,
                  CASE WHEN u.id IS NOT NULL THEN (u.vorname || ' ' || u.nachname) ELSE NULL END AS hochgeladen_von_name
           FROM schichtbericht_dateien d
           LEFT JOIN mitarbeiter u ON u.id = d.hochgeladen_von
           WHERE d.bericht_id = $1
           ORDER BY d.id DESC`,
          [id]
        )
      ]);

      res.json({
        bericht,
        eintraege: eintraegeRes.rows,
        bestaetigungen: bestRes.rows,
        dateien: dateienRes.rows
      });
    } catch (err) {
      console.error('SB-Detail-Fehler:', err.message);
      res.status(500).json({ error: 'Schichtbericht konnte nicht geladen werden' });
    }
  });

  // Datei-/Bild-Upload zu einem Schichtbericht
  router.post('/:id/dateien', uploadLimiter, async (req, res) => {
    const berichtId = Number(req.params.id);
    if (!Number.isInteger(berichtId) || berichtId <= 0) return res.status(400).json({ error: 'Ungültige Berichts-ID' });
    try {
      const bRes = await pool.query('SELECT id, abteilung_id, ersteller_id FROM schichtberichte WHERE id = $1', [berichtId]);
      if (bRes.rowCount === 0) return res.status(404).json({ error: 'Schichtbericht nicht gefunden' });
      const b = bRes.rows[0];
      if (!isBoss(req.user) && Number(b.ersteller_id) !== Number(req.user.id) && !canAccessDepartment(req.user, b.abteilung_id)) {
        return res.status(403).json({ error: 'Keine Berechtigung' });
      }
      const uploaded = await parseSingleFileUpload(req, { sanitizeFilename, sanitizeMimeType });
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const ins = await client.query(
          `INSERT INTO schichtbericht_dateien (bericht_id, hochgeladen_von, dateiname, mime_type, groesse_bytes)
           VALUES ($1,$2,$3,$4,$5)
           RETURNING id, bericht_id, dateiname, mime_type, groesse_bytes, erstellt_am`,
          [berichtId, req.user.id, uploaded.dateiname, uploaded.mimeType, uploaded.groesseBytes]
        );
        await storeFileChunks(client, 'schichtbericht_datei_chunks', ins.rows[0].id, uploaded.buffer);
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
      console.error('SB-Upload-Fehler:', err.message);
      res.status(500).json({ error: 'Datei konnte nicht hochgeladen werden' });
    }
  });

  // Sicherer Download eines Schichtbericht-Anhangs
  router.get('/dateien/:dateiId/download', async (req, res) => {
    const dateiId = Number(req.params.dateiId);
    if (!Number.isInteger(dateiId) || dateiId <= 0) return res.status(400).json({ error: 'Ungültige Datei-ID' });
    try {
      const dRes = await pool.query(
        `SELECT d.*, b.abteilung_id, b.ersteller_id
         FROM schichtbericht_dateien d
         JOIN schichtberichte b ON b.id = d.bericht_id
         WHERE d.id = $1`,
        [dateiId]
      );
      if (dRes.rowCount === 0) return res.status(404).json({ error: 'Datei nicht gefunden' });
      const d = dRes.rows[0];
      if (!isBoss(req.user) && Number(d.ersteller_id) !== Number(req.user.id) && !canAccessDepartment(req.user, d.abteilung_id)) {
        return res.status(403).json({ error: 'Keine Berechtigung' });
      }
      res.setHeader('Content-Type', sanitizeMimeType(d.mime_type));
      res.setHeader('Content-Disposition', buildContentDisposition(d.dateiname));
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, no-store');
      await streamFileChunks(pool, 'schichtbericht_datei_chunks', d.id, res);
    } catch (err) {
      console.error('SB-Download-Fehler:', err.message);
      if (!res.headersSent) res.status(500).json({ error: 'Download fehlgeschlagen' });
    }
  });

  // Eintrag hinzufügen
  router.post('/:id/eintraege', writeLimiter, async (req, res) => {
    const berichtId = Number(req.params.id);
    const kategorie = typeof req.body?.kategorie === 'string' ? req.body.kategorie : '';
    const text = stripHtmlToText(sanitizeRichHtml(req.body?.text)).trim();
    const topPrioritaet = Boolean(req.body?.top_prioritaet);

    if (!Number.isInteger(berichtId) || berichtId <= 0 || !VALID_EINTRAG_KATEGORIEN.has(kategorie) || !text) {
      return res.status(400).json({ error: 'Kategorie und Text sind erforderlich' });
    }
    if (text.length > 600) {
      return res.status(400).json({ error: 'Text darf maximal 600 Zeichen lang sein' });
    }

    const optInt = (v) => {
      if (v === undefined || v === null || v === '') return null;
      const n = Number(v);
      return Number.isInteger(n) && n > 0 ? n : null;
    };

    try {
      const bRes = await pool.query('SELECT id, abteilung_id, ersteller_id FROM schichtberichte WHERE id = $1', [berichtId]);
      if (bRes.rowCount === 0) return res.status(404).json({ error: 'Schichtbericht nicht gefunden' });
      const b = bRes.rows[0];
      if (!isBoss(req.user) && Number(b.ersteller_id) !== Number(req.user.id) && !canAccessDepartment(req.user, b.abteilung_id)) {
        return res.status(403).json({ error: 'Keine Berechtigung' });
      }

      const ins = await pool.query(
        `INSERT INTO schichtbericht_eintraege (
           bericht_id, kategorie, text, top_prioritaet, aufgabe_id, qm_fall_id,
           maschine_id, wartungsauftrag_id, erstellt_von
         )
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         RETURNING *`,
        [
          berichtId, kategorie, text, topPrioritaet,
          optInt(req.body?.aufgabe_id),
          optInt(req.body?.qm_fall_id),
          optInt(req.body?.maschine_id),
          optInt(req.body?.wartungsauftrag_id),
          req.user.id
        ]
      );
      res.status(201).json(ins.rows[0]);
    } catch (err) {
      console.error('SB-Eintrag-Fehler:', err.message);
      res.status(500).json({ error: 'Eintrag konnte nicht gespeichert werden' });
    }
  });

  // Eintrag abhaken oder Top-Priorität umschalten
  router.patch('/eintraege/:eintragId', writeLimiter, async (req, res) => {
    const eintragId = Number(req.params.eintragId);
    if (!Number.isInteger(eintragId) || eintragId <= 0) return res.status(400).json({ error: 'Ungültige Eintrags-ID' });
    try {
      const check = await pool.query(
        `SELECT se.id, b.abteilung_id, b.ersteller_id
         FROM schichtbericht_eintraege se
         JOIN schichtberichte b ON b.id = se.bericht_id
         WHERE se.id = $1`,
        [eintragId]
      );
      if (check.rowCount === 0) return res.status(404).json({ error: 'Eintrag nicht gefunden' });
      const row = check.rows[0];
      if (!isBoss(req.user) && Number(row.ersteller_id) !== Number(req.user.id) && !canAccessDepartment(req.user, row.abteilung_id)) {
        return res.status(403).json({ error: 'Keine Berechtigung' });
      }
      const sets = [];
      const params = [];
      if (typeof req.body?.erledigt === 'boolean') {
        params.push(req.body.erledigt);
        sets.push(`erledigt = $${params.length}`);
      }
      if (typeof req.body?.top_prioritaet === 'boolean') {
        params.push(req.body.top_prioritaet);
        sets.push(`top_prioritaet = $${params.length}`);
      }
      if (sets.length === 0) return res.status(400).json({ error: 'Keine Änderungen übermittelt' });
      params.push(eintragId);
      const upd = await pool.query(
        `UPDATE schichtbericht_eintraege SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING *`,
        params
      );
      res.json(upd.rows[0]);
    } catch (err) {
      console.error('SB-Eintrag-Patch-Fehler:', err.message);
      res.status(500).json({ error: 'Eintrag konnte nicht aktualisiert werden' });
    }
  });

  router.delete('/eintraege/:eintragId', writeLimiter, async (req, res) => {
    const eintragId = Number(req.params.eintragId);
    if (!Number.isInteger(eintragId) || eintragId <= 0) return res.status(400).json({ error: 'Ungültige Eintrags-ID' });
    try {
      const check = await pool.query(
        `SELECT se.id, se.erstellt_von, b.abteilung_id, b.ersteller_id
         FROM schichtbericht_eintraege se
         JOIN schichtberichte b ON b.id = se.bericht_id
         WHERE se.id = $1`,
        [eintragId]
      );
      if (check.rowCount === 0) return res.status(404).json({ error: 'Eintrag nicht gefunden' });
      const row = check.rows[0];
      if (!isBoss(req.user) && Number(row.erstellt_von) !== Number(req.user.id) && Number(row.ersteller_id) !== Number(req.user.id)) {
        return res.status(403).json({ error: 'Keine Berechtigung zum Löschen' });
      }
      await pool.query('DELETE FROM schichtbericht_eintraege WHERE id = $1', [eintragId]);
      res.json({ success: true });
    } catch (err) {
      console.error('SB-Eintrag-Delete-Fehler:', err.message);
      res.status(500).json({ error: 'Eintrag konnte nicht gelöscht werden' });
    }
  });

  // Aufgabe für Folgeschicht direkt aus Berichtseintrag erstellen
  router.post('/:id/eintraege/:eintragId/aufgabe', writeLimiter, async (req, res) => {
    const berichtId = Number(req.params.id);
    const eintragId = Number(req.params.eintragId);
    if (!Number.isInteger(berichtId) || berichtId <= 0 || !Number.isInteger(eintragId) || eintragId <= 0) {
      return res.status(400).json({ error: 'Ungültige ID' });
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const eRes = await client.query(
        `SELECT se.*, b.datum, b.schicht, b.abteilung_id, b.ersteller_id
         FROM schichtbericht_eintraege se
         JOIN schichtberichte b ON b.id = se.bericht_id
         WHERE se.id = $1 AND se.bericht_id = $2
         FOR UPDATE OF se`,
        [eintragId, berichtId]
      );
      if (eRes.rowCount === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Eintrag nicht gefunden' });
      }
      const se = eRes.rows[0];
      if (!isBoss(req.user) && Number(se.ersteller_id) !== Number(req.user.id) && !canAccessDepartment(req.user, se.abteilung_id)) {
        await client.query('ROLLBACK');
        return res.status(403).json({ error: 'Keine Berechtigung' });
      }
      if (se.aufgabe_id) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'Eintrag ist bereits mit einer Aufgabe verknüpft' });
      }

      const task = await createLinkedTask(client, {
        titel: `[Schicht ${se.schicht}] ${se.text}`.slice(0, 200),
        beschreibung: `Erstellt aus Schichtbericht vom ${String(se.datum).slice(0, 10)} (${se.schicht}).`,
        prioritaet: se.top_prioritaet || se.kategorie === 'problem' ? 'hoch' : 'mittel',
        zugewiesenAnId: req.user.id,
        erteiltVonId: req.user.id,
        logVerlauf
      });
      await client.query('UPDATE schichtbericht_eintraege SET aufgabe_id = $1 WHERE id = $2', [task.id, eintragId]);
      await client.query('COMMIT');
      res.status(201).json({ task, aufgabe_id: task.id });
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      console.error('SB-Aufgabe-Fehler:', err.message);
      res.status(500).json({ error: 'Aufgabe konnte nicht erstellt werden' });
    } finally {
      client.release();
    }
  });

  // Übergabe bestätigen (gelesen / übernommen / rückfrage)
  router.post('/:id/bestaetigen', writeLimiter, async (req, res) => {
    const berichtId = Number(req.params.id);
    const status = typeof req.body?.status === 'string' ? req.body.status : '';
    const kommentar = stripHtmlToText(sanitizeRichHtml(req.body?.kommentar || '')).trim().slice(0, 1000);
    if (!Number.isInteger(berichtId) || berichtId <= 0 || !VALID_BESTAETIGUNG.has(status)) {
      return res.status(400).json({ error: 'Ungültige Bestätigung' });
    }
    try {
      const bRes = await pool.query('SELECT id, abteilung_id, ersteller_id FROM schichtberichte WHERE id = $1', [berichtId]);
      if (bRes.rowCount === 0) return res.status(404).json({ error: 'Schichtbericht nicht gefunden' });
      const b = bRes.rows[0];
      if (!isBoss(req.user) && Number(b.ersteller_id) !== Number(req.user.id) && !canAccessDepartment(req.user, b.abteilung_id)) {
        return res.status(403).json({ error: 'Keine Berechtigung' });
      }
      const up = await pool.query(
        `INSERT INTO schichtbericht_bestaetigungen (bericht_id, mitarbeiter_id, status, kommentar, bestaetigt_am)
         VALUES ($1, $2, $3, $4, NOW())
         ON CONFLICT (bericht_id, mitarbeiter_id)
         DO UPDATE SET status = EXCLUDED.status, kommentar = EXCLUDED.kommentar, bestaetigt_am = NOW()
         RETURNING *`,
        [berichtId, req.user.id, status, kommentar]
      );
      res.json({ ...up.rows[0], mitarbeiter_name: req.user.name });
    } catch (err) {
      console.error('SB-Bestätigung-Fehler:', err.message);
      res.status(500).json({ error: 'Bestätigung fehlgeschlagen' });
    }
  });

  return router;
}

module.exports = { createSchichtberichteRouter };
