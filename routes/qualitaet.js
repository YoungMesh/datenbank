const express = require('express');
const { isBoss, canAccessQmCase, canAccessDepartment } = require('../middleware/permissions');
const { createLinkedTask } = require('../services/taskService');
const {
  parseSingleFileUpload,
  storeFileChunks,
  streamFileChunks
} = require('../services/fileService');
const { notifyBosses, notifyUser } = require('../services/notificationService');

const QM_KATEGORIEN = new Set([
  'produktionsfehler',
  'oberflaechenfehler',
  'materialfehler',
  'lieferfehler',
  'verpackungsfehler',
  'sonstige'
]);

const QM_SCHWEREGRADE = new Set(['niedrig', 'mittel', 'hoch', 'kritisch']);
const QM_PRIORITAETEN = new Set(['niedrig', 'mittel', 'hoch']);
const QM_STATUS = new Set([
  'neu',
  'in_pruefung',
  'massnahme_festgelegt',
  'in_bearbeitung',
  'zur_kontrolle',
  'abgeschlossen'
]);
const QM_MASSNAHME_STATUS = new Set(['offen', 'in_bearbeitung', 'abgeschlossen']);

const ALLOWED_TRANSITIONS = {
  neu: new Set(['in_pruefung', 'massnahme_festgelegt', 'in_bearbeitung']),
  in_pruefung: new Set(['neu', 'massnahme_festgelegt', 'in_bearbeitung']),
  massnahme_festgelegt: new Set(['in_pruefung', 'in_bearbeitung', 'zur_kontrolle']),
  in_bearbeitung: new Set(['massnahme_festgelegt', 'zur_kontrolle']),
  zur_kontrolle: new Set(['in_bearbeitung', 'abgeschlossen']),
  abgeschlossen: new Set(['in_bearbeitung'])
};

function parseValidDate(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const trimmed = raw.trim();
  if (!/^[1-9]\d{3}-\d{2}-\d{2}$/.test(trimmed)) return undefined;
  const d = new Date(`${trimmed}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || !d.toISOString().startsWith(trimmed)) return undefined;
  return trimmed;
}

function createQualitaetRouter({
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
    keyFn: (req) => `qm-write:${req.user?.id || req.ip || 'unknown'}`,
    message: 'Zu viele Änderungen im Qualitätsmanagement. Bitte kurz warten.'
  });

  const uploadLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 30,
    keyFn: (req) => `qm-upload:${req.user?.id || req.ip || 'unknown'}`,
    message: 'Zu viele Datei-Uploads im Qualitätsmanagement. Bitte später erneut versuchen.'
  });

  router.use(authMiddleware);

  async function logQmVerlauf(db, fallId, autorId, typ, alterWert, neuerWert, nachricht) {
    await db.query(
      `INSERT INTO qm_verlauf (fall_id, autor_id, typ, alter_wert, neuer_wert, nachricht)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [fallId, autorId || null, typ, alterWert || null, neuerWert || null, nachricht || '']
    );
  }

  async function generateVorgangsnummer(db) {
    const year = new Date().getUTCFullYear();
    const prefix = `QM-${year}-`;
    const res = await db.query(
      `SELECT vorgangsnummer FROM qm_faelle
       WHERE vorgangsnummer LIKE $1
       ORDER BY id DESC LIMIT 1`,
      [`${prefix}%`]
    );
    let nextNum = 1;
    if (res.rowCount > 0) {
      const tail = String(res.rows[0].vorgangsnummer).slice(prefix.length);
      const parsed = Number.parseInt(tail, 10);
      if (Number.isInteger(parsed) && parsed > 0) nextNum = parsed + 1;
    }
    return `${prefix}${String(nextNum).padStart(4, '0')}`;
  }

  async function loadCaseRow(fallId) {
    const res = await pool.query(
      `SELECT f.*,
              a.name AS abteilung_name,
              p.name AS projekt_name,
              (erst.vorname || ' ' || erst.nachname) AS ersteller_name,
              CASE WHEN ver.id IS NOT NULL THEN (ver.vorname || ' ' || ver.nachname) ELSE NULL END AS verantwortlich_name,
              (SELECT COUNT(*)::int FROM qm_massnahmen m WHERE m.fall_id = f.id) AS massnahmen_gesamt,
              (SELECT COUNT(*)::int FROM qm_massnahmen m WHERE m.fall_id = f.id AND m.status = 'abgeschlossen') AS massnahmen_erledigt,
              (SELECT COUNT(*)::int FROM qm_dateien d WHERE d.fall_id = f.id) AS dateien_anzahl
       FROM qm_faelle f
       LEFT JOIN abteilungen a ON a.id = f.abteilung_id
       LEFT JOIN projekte p ON p.id = f.projekt_id
       JOIN mitarbeiter erst ON erst.id = f.ersteller_id
       LEFT JOIN mitarbeiter ver ON ver.id = f.verantwortlich_id
       WHERE f.id = $1`,
      [fallId]
    );
    return res.rows[0] || null;
  }

  // Statistiken für QM-Dashboard & zentrales Dashboard
  router.get('/statistiken', async (req, res) => {
    try {
      const params = [];
      let where = 'WHERE 1=1';
      if (!isBoss(req.user)) {
        params.push(Number(req.user.id), req.user.abteilung_id ? Number(req.user.abteilung_id) : -1);
        where += ' AND (f.ersteller_id = $1 OR f.verantwortlich_id = $1 OR f.abteilung_id = $2)';
      }

      const summaryRes = await pool.query(
        `SELECT
           COUNT(*)::int AS gesamt,
           COUNT(*) FILTER (WHERE f.status <> 'abgeschlossen')::int AS offen,
           COUNT(*) FILTER (WHERE f.status <> 'abgeschlossen' AND f.schweregrad = 'kritisch')::int AS kritisch,
           COUNT(*) FILTER (WHERE f.status = 'abgeschlossen')::int AS abgeschlossen,
           COUNT(*) FILTER (WHERE f.status = 'zur_kontrolle')::int AS zur_kontrolle,
           COUNT(*) FILTER (WHERE f.status <> 'abgeschlossen' AND f.faellig_am IS NOT NULL AND f.faellig_am < CURRENT_DATE)::int AS ueberfaellig
         FROM qm_faelle f
         ${where}`,
        params
      );

      const katRes = await pool.query(
        `SELECT f.kategorie, COUNT(*)::int AS anzahl
         FROM qm_faelle f
         ${where}
         GROUP BY f.kategorie
         ORDER BY anzahl DESC`,
        params
      );

      res.json({
        ...summaryRes.rows[0],
        nach_kategorie: katRes.rows
      });
    } catch (err) {
      console.error('QM-Statistik-Fehler:', err.message);
      res.status(500).json({ error: 'QM-Statistiken konnten nicht geladen werden' });
    }
  });

  // Liste mit Filtern & Suche
  router.get('/faelle', async (req, res) => {
    try {
      const conditions = [];
      const params = [];

      if (!isBoss(req.user)) {
        params.push(Number(req.user.id), req.user.abteilung_id ? Number(req.user.abteilung_id) : -1);
        conditions.push(`(f.ersteller_id = $${params.length - 1} OR f.verantwortlich_id = $${params.length - 1} OR f.abteilung_id = $${params.length})`);
      }

      const { status, kategorie, schweregrad, abteilung_id: abteilungId, suche } = req.query;
      if (typeof status === 'string' && status === 'offen') {
        conditions.push(`f.status <> 'abgeschlossen'`);
      } else if (typeof status === 'string' && QM_STATUS.has(status)) {
        params.push(status);
        conditions.push(`f.status = $${params.length}`);
      }
      if (typeof kategorie === 'string' && QM_KATEGORIEN.has(kategorie)) {
        params.push(kategorie);
        conditions.push(`f.kategorie = $${params.length}`);
      }
      if (typeof schweregrad === 'string' && QM_SCHWEREGRADE.has(schweregrad)) {
        params.push(schweregrad);
        conditions.push(`f.schweregrad = $${params.length}`);
      }
      if (abteilungId !== undefined && abteilungId !== '' && abteilungId !== 'alle') {
        const parsedAbt = Number(abteilungId);
        if (Number.isInteger(parsedAbt) && parsedAbt > 0) {
          if (!canAccessDepartment(req.user, parsedAbt)) {
            return res.status(403).json({ error: 'Keine Berechtigung für diese Abteilung' });
          }
          params.push(parsedAbt);
          conditions.push(`f.abteilung_id = $${params.length}`);
        }
      }
      if (typeof suche === 'string' && suche.trim()) {
        params.push(`%${suche.trim().slice(0, 120)}%`);
        const idx = params.length;
        conditions.push(`(f.vorgangsnummer ILIKE $${idx} OR f.titel ILIKE $${idx} OR f.beschreibung ILIKE $${idx} OR COALESCE(f.maschine_text, '') ILIKE $${idx})`);
      }

      const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      const result = await pool.query(
        `SELECT f.*,
                a.name AS abteilung_name,
                p.name AS projekt_name,
                (erst.vorname || ' ' || erst.nachname) AS ersteller_name,
                CASE WHEN ver.id IS NOT NULL THEN (ver.vorname || ' ' || ver.nachname) ELSE NULL END AS verantwortlich_name,
                (SELECT COUNT(*)::int FROM qm_massnahmen m WHERE m.fall_id = f.id) AS massnahmen_gesamt,
                (SELECT COUNT(*)::int FROM qm_massnahmen m WHERE m.fall_id = f.id AND m.status = 'abgeschlossen') AS massnahmen_erledigt,
                (SELECT COUNT(*)::int FROM qm_dateien d WHERE d.fall_id = f.id) AS dateien_anzahl
         FROM qm_faelle f
         LEFT JOIN abteilungen a ON a.id = f.abteilung_id
         LEFT JOIN projekte p ON p.id = f.projekt_id
         JOIN mitarbeiter erst ON erst.id = f.ersteller_id
         LEFT JOIN mitarbeiter ver ON ver.id = f.verantwortlich_id
         ${whereSql}
         ORDER BY
           CASE WHEN f.status = 'abgeschlossen' THEN 1 ELSE 0 END ASC,
           CASE f.schweregrad WHEN 'kritisch' THEN 0 WHEN 'hoch' THEN 1 WHEN 'mittel' THEN 2 ELSE 3 END ASC,
           f.erstellt_am DESC, f.id DESC
         LIMIT 200`,
        params
      );
      res.json(result.rows);
    } catch (err) {
      console.error('QM-Liste-Fehler:', err.message);
      res.status(500).json({ error: 'Qualitätsfälle konnten nicht geladen werden' });
    }
  });

  // Neuen Qualitätsfall erstellen
  router.post('/faelle', writeLimiter, async (req, res) => {
    const titel = stripHtmlToText(sanitizeRichHtml(req.body?.titel)).trim();
    const beschreibung = sanitizeRichHtml(req.body?.beschreibung);
    const kategorie = typeof req.body?.kategorie === 'string' ? req.body.kategorie : '';
    const schweregrad = QM_SCHWEREGRADE.has(req.body?.schweregrad) ? req.body.schweregrad : 'mittel';
    const prioritaet = QM_PRIORITAETEN.has(req.body?.prioritaet) ? req.body.prioritaet : 'mittel';
    const maschineText = stripHtmlToText(sanitizeRichHtml(req.body?.maschine_text || '')).trim().slice(0, 160) || null;
    const entdecktAm = parseValidDate(req.body?.entdeckt_am);
    const faelligAm = parseValidDate(req.body?.faellig_am);

    if (!titel || titel.length > 200) {
      return res.status(400).json({ error: 'Titel ist erforderlich (maximal 200 Zeichen)' });
    }
    if (!QM_KATEGORIEN.has(kategorie)) {
      return res.status(400).json({ error: 'Bitte eine gültige Fehlerkategorie wählen' });
    }
    if (entdecktAm === undefined || faelligAm === undefined) {
      return res.status(400).json({ error: 'Ungültiges Datumsformat (YYYY-MM-DD erwartet)' });
    }

    let abteilungId = req.user.abteilung_id ? Number(req.user.abteilung_id) : null;
    if (req.body?.abteilung_id !== undefined && req.body.abteilung_id !== null && req.body.abteilung_id !== '') {
      const parsedAbt = Number(req.body.abteilung_id);
      if (!Number.isInteger(parsedAbt) || parsedAbt <= 0) {
        return res.status(400).json({ error: 'Ungültige Abteilungs-ID' });
      }
      abteilungId = parsedAbt;
    }

    let projektId = null;
    if (req.body?.projekt_id !== undefined && req.body.projekt_id !== null && req.body.projekt_id !== '') {
      const parsedProj = Number(req.body.projekt_id);
      if (!Number.isInteger(parsedProj) || parsedProj <= 0) {
        return res.status(400).json({ error: 'Ungültige Projekt-ID' });
      }
      projektId = parsedProj;
    }

    let verantwortlichId = null;
    if (req.body?.verantwortlich_id !== undefined && req.body.verantwortlich_id !== null && req.body.verantwortlich_id !== '') {
      const parsedVer = Number(req.body.verantwortlich_id);
      if (!Number.isInteger(parsedVer) || parsedVer <= 0) {
        return res.status(400).json({ error: 'Ungültiger Verantwortlicher' });
      }
      verantwortlichId = parsedVer;
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const vorgangsnummer = await generateVorgangsnummer(client);
      const inserted = await client.query(
        `INSERT INTO qm_faelle (
           vorgangsnummer, titel, beschreibung, kategorie, schweregrad, prioritaet,
           abteilung_id, maschine_text, projekt_id, ersteller_id, verantwortlich_id,
           entdeckt_am, faellig_am
         )
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,COALESCE($12, CURRENT_DATE),$13)
         RETURNING id`,
        [
          vorgangsnummer, titel, beschreibung, kategorie, schweregrad, prioritaet,
          abteilungId, maschineText, projektId, req.user.id, verantwortlichId,
          entdecktAm, faelligAm
        ]
      );
      const fallId = inserted.rows[0].id;
      await logQmVerlauf(client, fallId, req.user.id, 'system', null, vorgangsnummer, `Qualitätsfall ${vorgangsnummer} erstellt.`);
      await notifyBosses(client, {
        typ: 'qm_neu',
        titel: `Neuer QM-Fall ${vorgangsnummer} (${schweregrad})`,
        nachricht: `${req.user.name}: ${titel}`,
        zielTyp: 'qualitaet',
        zielId: fallId,
        dedupKey: `qm-neu-${fallId}`
      }, { excludeUserId: req.user.id });
      if (verantwortlichId && Number(verantwortlichId) !== Number(req.user.id)) {
        await notifyUser(client, {
          empfaengerId: verantwortlichId,
          typ: 'qm_zuweisung',
          titel: `QM-Fall zugewiesen: ${vorgangsnummer}`,
          nachricht: titel,
          zielTyp: 'qualitaet',
          zielId: fallId,
          dedupKey: `qm-asg-${fallId}-${verantwortlichId}`
        });
      }
      await client.query('COMMIT');

      const created = await loadCaseRow(fallId);
      res.status(201).json(created);
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      console.error('QM-Erstellen-Fehler:', err.message);
      res.status(500).json({ error: 'Qualitätsfall konnte nicht gespeichert werden' });
    } finally {
      client.release();
    }
  });

  // Details inkl. Maßnahmen, Verlauf, Dateien
  router.get('/faelle/:id', async (req, res) => {
    const fallId = Number(req.params.id);
    if (!Number.isInteger(fallId) || fallId <= 0) {
      return res.status(400).json({ error: 'Ungültige Fall-ID' });
    }
    try {
      const qmFall = await loadCaseRow(fallId);
      if (!qmFall) {
        return res.status(404).json({ error: 'Qualitätsfall nicht gefunden' });
      }
      if (!canAccessQmCase(req.user, qmFall)) {
        return res.status(403).json({ error: 'Keine Berechtigung für diesen Qualitätsfall' });
      }

      const [massnahmenRes, verlaufRes, dateienRes, verknRes] = await Promise.all([
        pool.query(
          `SELECT m.*,
                  CASE WHEN v.id IS NOT NULL THEN (v.vorname || ' ' || v.nachname) ELSE NULL END AS verantwortlich_name,
                  a.status AS aufgabe_status,
                  a.titel AS aufgabe_titel
           FROM qm_massnahmen m
           LEFT JOIN mitarbeiter v ON v.id = m.verantwortlich_id
           LEFT JOIN aufgaben a ON a.id = m.aufgabe_id
           WHERE m.fall_id = $1
           ORDER BY m.id ASC`,
          [fallId]
        ),
        pool.query(
          `SELECT v.*,
                  CASE WHEN u.id IS NOT NULL THEN (u.vorname || ' ' || u.nachname) ELSE 'System' END AS autor_name
           FROM qm_verlauf v
           LEFT JOIN mitarbeiter u ON u.id = v.autor_id
           WHERE v.fall_id = $1
           ORDER BY v.id DESC`,
          [fallId]
        ),
        pool.query(
          `SELECT d.id, d.fall_id, d.dateiname, d.mime_type, d.groesse_bytes, d.erstellt_am,
                  CASE WHEN u.id IS NOT NULL THEN (u.vorname || ' ' || u.nachname) ELSE NULL END AS hochgeladen_von_name
           FROM qm_dateien d
           LEFT JOIN mitarbeiter u ON u.id = d.hochgeladen_von
           WHERE d.fall_id = $1
           ORDER BY d.id DESC`,
          [fallId]
        ),
        pool.query(
          `SELECT f.id, f.vorgangsnummer, f.titel, f.status, f.schweregrad
           FROM qm_fall_verknuepfungen kv
           JOIN qm_faelle f ON f.id = CASE WHEN kv.fall_id = $1 THEN kv.verknuepft_fall_id ELSE kv.fall_id END
           WHERE kv.fall_id = $1 OR kv.verknuepft_fall_id = $1
           ORDER BY f.id DESC`,
          [fallId]
        )
      ]);

      res.json({
        fall: qmFall,
        massnahmen: massnahmenRes.rows,
        verlauf: verlaufRes.rows,
        dateien: dateienRes.rows,
        verknuepfungen: verknRes.rows
      });
    } catch (err) {
      console.error('QM-Detail-Fehler:', err.message);
      res.status(500).json({ error: 'Qualitätsfall konnte nicht geladen werden' });
    }
  });

  // Statuswechsel mit Workflow-Prüfung
  router.post('/faelle/:id/status', writeLimiter, async (req, res) => {
    const fallId = Number(req.params.id);
    const nextStatus = typeof req.body?.status === 'string' ? req.body.status : '';
    const abschlussDoku = req.body?.abschluss_doku !== undefined
      ? sanitizeRichHtml(req.body.abschluss_doku)
      : null;

    if (!Number.isInteger(fallId) || fallId <= 0 || !QM_STATUS.has(nextStatus)) {
      return res.status(400).json({ error: 'Ungültige Anfrage' });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const existingRes = await client.query('SELECT * FROM qm_faelle WHERE id = $1 FOR UPDATE', [fallId]);
      if (existingRes.rowCount === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Qualitätsfall nicht gefunden' });
      }
      const qmFall = existingRes.rows[0];
      if (!canAccessQmCase(req.user, qmFall)) {
        await client.query('ROLLBACK');
        return res.status(403).json({ error: 'Keine Berechtigung' });
      }
      if (nextStatus === 'abgeschlossen' && !isBoss(req.user)) {
        await client.query('ROLLBACK');
        return res.status(403).json({ error: 'Nur Vorgesetzte dürfen einen Qualitätsfall abschließen' });
      }
      if (qmFall.status !== nextStatus) {
        const allowed = ALLOWED_TRANSITIONS[qmFall.status];
        if (!allowed || !allowed.has(nextStatus)) {
          await client.query('ROLLBACK');
          return res.status(400).json({ error: `Statuswechsel von "${qmFall.status}" nach "${nextStatus}" ist nicht zulässig` });
        }
      }

      const isClosing = nextStatus === 'abgeschlossen';
      await client.query(
        `UPDATE qm_faelle
         SET status = $1,
             abschluss_doku = CASE WHEN $2::text IS NOT NULL THEN $2 ELSE abschluss_doku END,
             abgeschlossen_am = CASE WHEN $3 THEN NOW() ELSE NULL END,
             aktualisiert_am = NOW()
         WHERE id = $4`,
        [nextStatus, abschlussDoku, isClosing, fallId]
      );
      await logQmVerlauf(client, fallId, req.user.id, 'status', qmFall.status, nextStatus, `Status geändert: ${qmFall.status} → ${nextStatus}`);
      await client.query('COMMIT');

      const updated = await loadCaseRow(fallId);
      res.json(updated);
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      console.error('QM-Status-Fehler:', err.message);
      res.status(500).json({ error: 'Status konnte nicht geändert werden' });
    } finally {
      client.release();
    }
  });

  // Stammdaten aktualisieren (z. B. Verantwortlicher, Fälligkeit, Priorität)
  router.patch('/faelle/:id', writeLimiter, async (req, res) => {
    const fallId = Number(req.params.id);
    if (!Number.isInteger(fallId) || fallId <= 0) {
      return res.status(400).json({ error: 'Ungültige Fall-ID' });
    }
    try {
      const existing = await pool.query('SELECT * FROM qm_faelle WHERE id = $1', [fallId]);
      if (existing.rowCount === 0) {
        return res.status(404).json({ error: 'Qualitätsfall nicht gefunden' });
      }
      const qmFall = existing.rows[0];
      if (!canAccessQmCase(req.user, qmFall)) {
        return res.status(403).json({ error: 'Keine Berechtigung' });
      }

      const sets = ['aktualisiert_am = NOW()'];
      const params = [];

      if (QM_PRIORITAETEN.has(req.body?.prioritaet)) {
        params.push(req.body.prioritaet);
        sets.push(`prioritaet = $${params.length}`);
      }
      if (QM_SCHWEREGRADE.has(req.body?.schweregrad)) {
        params.push(req.body.schweregrad);
        sets.push(`schweregrad = $${params.length}`);
      }
      if (req.body?.verantwortlich_id !== undefined && isBoss(req.user)) {
        const verId = req.body.verantwortlich_id ? Number(req.body.verantwortlich_id) : null;
        if (verId !== null && (!Number.isInteger(verId) || verId <= 0)) {
          return res.status(400).json({ error: 'Ungültiger Verantwortlicher' });
        }
        params.push(verId);
        sets.push(`verantwortlich_id = $${params.length}`);
      }
      if (req.body?.faellig_am !== undefined) {
        const faellig = parseValidDate(req.body.faellig_am);
        if (faellig === undefined) {
          return res.status(400).json({ error: 'Ungültiges Fälligkeitsdatum' });
        }
        params.push(faellig);
        sets.push(`faellig_am = $${params.length}`);
      }
      if (req.body?.ursachenanalyse !== undefined) {
        params.push(sanitizeRichHtml(req.body.ursachenanalyse));
        sets.push(`ursachenanalyse = $${params.length}`);
      }
      if (typeof req.body?.wirksamkeitspruefung === 'string' && ['ausstehend', 'wirksam', 'unwirksam'].includes(req.body.wirksamkeitspruefung)) {
        params.push(req.body.wirksamkeitspruefung);
        sets.push(`wirksamkeitspruefung = $${params.length}`);
      }
      if (req.body?.wirksamkeit_kommentar !== undefined) {
        params.push(stripHtmlToText(sanitizeRichHtml(req.body.wirksamkeit_kommentar)).trim().slice(0, 1000));
        sets.push(`wirksamkeit_kommentar = $${params.length}`);
      }

      params.push(fallId);
      await pool.query(`UPDATE qm_faelle SET ${sets.join(', ')} WHERE id = $${params.length}`, params);
      const updated = await loadCaseRow(fallId);
      res.json(updated);
    } catch (err) {
      console.error('QM-Patch-Fehler:', err.message);
      res.status(500).json({ error: 'Qualitätsfall konnte nicht aktualisiert werden' });
    }
  });

  // Kommentar hinzufügen
  router.post('/faelle/:id/kommentare', writeLimiter, async (req, res) => {
    const fallId = Number(req.params.id);
    const nachricht = stripHtmlToText(sanitizeRichHtml(req.body?.nachricht)).trim();
    if (!Number.isInteger(fallId) || fallId <= 0 || !nachricht) {
      return res.status(400).json({ error: 'Bitte einen Kommentar eingeben' });
    }
    if (nachricht.length > 2000) {
      return res.status(400).json({ error: 'Kommentar darf maximal 2000 Zeichen lang sein' });
    }
    try {
      const existing = await pool.query('SELECT * FROM qm_faelle WHERE id = $1', [fallId]);
      if (existing.rowCount === 0) return res.status(404).json({ error: 'Qualitätsfall nicht gefunden' });
      if (!canAccessQmCase(req.user, existing.rows[0])) return res.status(403).json({ error: 'Keine Berechtigung' });

      const ins = await pool.query(
        `INSERT INTO qm_verlauf (fall_id, autor_id, typ, nachricht)
         VALUES ($1, $2, 'kommentar', $3)
         RETURNING *`,
        [fallId, req.user.id, nachricht]
      );
      res.status(201).json({ ...ins.rows[0], autor_name: req.user.name });
    } catch (err) {
      console.error('QM-Kommentar-Fehler:', err.message);
      res.status(500).json({ error: 'Kommentar konnte nicht gespeichert werden' });
    }
  });

  // Korrekturmaßnahme anlegen
  router.post('/faelle/:id/massnahmen', writeLimiter, async (req, res) => {
    const fallId = Number(req.params.id);
    const beschreibung = stripHtmlToText(sanitizeRichHtml(req.body?.beschreibung)).trim();
    const faelligAm = parseValidDate(req.body?.faellig_am);
    const verRaw = req.body?.verantwortlich_id;
    const verantwortlichId = verRaw ? Number(verRaw) : null;
    const typ = req.body?.typ === 'vorbeuge' ? 'vorbeuge' : 'korrektur';

    if (!Number.isInteger(fallId) || fallId <= 0 || !beschreibung) {
      return res.status(400).json({ error: 'Beschreibung der Maßnahme ist erforderlich' });
    }
    if (beschreibung.length > 500) {
      return res.status(400).json({ error: 'Maßnahme darf maximal 500 Zeichen lang sein' });
    }
    if (faelligAm === undefined) {
      return res.status(400).json({ error: 'Ungültiges Fälligkeitsdatum' });
    }
    if (verantwortlichId !== null && (!Number.isInteger(verantwortlichId) || verantwortlichId <= 0)) {
      return res.status(400).json({ error: 'Ungültiger Verantwortlicher' });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const existing = await client.query('SELECT * FROM qm_faelle WHERE id = $1', [fallId]);
      if (existing.rowCount === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Qualitätsfall nicht gefunden' });
      }
      if (!canAccessQmCase(req.user, existing.rows[0])) {
        await client.query('ROLLBACK');
        return res.status(403).json({ error: 'Keine Berechtigung' });
      }

      const ins = await client.query(
        `INSERT INTO qm_massnahmen (fall_id, typ, beschreibung, verantwortlich_id, faellig_am, erstellt_von)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING *`,
        [fallId, typ, beschreibung, verantwortlichId, faelligAm, req.user.id]
      );
      const label = typ === 'vorbeuge' ? 'Vorbeugemaßnahme' : 'Korrekturmaßnahme';
      await logQmVerlauf(client, fallId, req.user.id, 'massnahme', null, beschreibung, `${label} angelegt: ${beschreibung}`);
      await client.query('COMMIT');
      res.status(201).json(ins.rows[0]);
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      console.error('QM-Maßnahme-Fehler:', err.message);
      res.status(500).json({ error: 'Maßnahme konnte nicht gespeichert werden' });
    } finally {
      client.release();
    }
  });

  // Qualitätsfälle miteinander verknüpfen
  router.post('/faelle/:id/verknuepfungen', writeLimiter, async (req, res) => {
    const fallId = Number(req.params.id);
    if (!Number.isInteger(fallId) || fallId <= 0) {
      return res.status(400).json({ error: 'Ungültige Fall-ID' });
    }
    const rawZielId = req.body?.verknuepft_fall_id ? Number(req.body.verknuepft_fall_id) : null;
    const rawNummer = typeof req.body?.vorgangsnummer === 'string' ? req.body.vorgangsnummer.trim().toUpperCase() : '';
    if (!rawZielId && !rawNummer) {
      return res.status(400).json({ error: 'Bitte einen Ziel-Fall oder eine Vorgangsnummer angeben' });
    }
    try {
      const srcRes = await pool.query('SELECT * FROM qm_faelle WHERE id = $1', [fallId]);
      if (srcRes.rowCount === 0) return res.status(404).json({ error: 'Qualitätsfall nicht gefunden' });
      if (!canAccessQmCase(req.user, srcRes.rows[0])) return res.status(403).json({ error: 'Keine Berechtigung' });

      const dstRes = rawZielId
        ? await pool.query('SELECT * FROM qm_faelle WHERE id = $1', [rawZielId])
        : await pool.query('SELECT * FROM qm_faelle WHERE vorgangsnummer = $1', [rawNummer]);
      if (dstRes.rowCount === 0) return res.status(404).json({ error: 'Zu verknüpfender Qualitätsfall nicht gefunden' });
      const dst = dstRes.rows[0];
      if (Number(dst.id) === fallId) {
        return res.status(400).json({ error: 'Ein Qualitätsfall kann nicht mit sich selbst verknüpft werden' });
      }
      if (!canAccessQmCase(req.user, dst)) {
        return res.status(403).json({ error: 'Keine Berechtigung für den Ziel-Qualitätsfall' });
      }
      const a = Math.min(fallId, Number(dst.id));
      const b = Math.max(fallId, Number(dst.id));
      await pool.query(
        `INSERT INTO qm_fall_verknuepfungen (fall_id, verknuepft_fall_id, erstellt_von)
         VALUES ($1, $2, $3)
         ON CONFLICT (fall_id, verknuepft_fall_id) DO NOTHING`,
        [a, b, req.user.id]
      );
      await logQmVerlauf(pool, fallId, req.user.id, 'system', null, dst.vorgangsnummer, `Verknüpft mit ${dst.vorgangsnummer}`);
      res.status(201).json({
        id: Number(dst.id),
        vorgangsnummer: dst.vorgangsnummer,
        titel: dst.titel,
        status: dst.status,
        schweregrad: dst.schweregrad
      });
    } catch (err) {
      console.error('QM-Verknüpfung-Fehler:', err.message);
      res.status(500).json({ error: 'Verknüpfung konnte nicht gespeichert werden' });
    }
  });

  router.delete('/faelle/:id/verknuepfungen/:zielId', writeLimiter, async (req, res) => {
    const fallId = Number(req.params.id);
    const zielId = Number(req.params.zielId);
    if (!Number.isInteger(fallId) || fallId <= 0 || !Number.isInteger(zielId) || zielId <= 0) {
      return res.status(400).json({ error: 'Ungültige ID' });
    }
    try {
      const srcRes = await pool.query('SELECT * FROM qm_faelle WHERE id = $1', [fallId]);
      if (srcRes.rowCount === 0) return res.status(404).json({ error: 'Qualitätsfall nicht gefunden' });
      if (!canAccessQmCase(req.user, srcRes.rows[0])) return res.status(403).json({ error: 'Keine Berechtigung' });
      const a = Math.min(fallId, zielId);
      const b = Math.max(fallId, zielId);
      await pool.query('DELETE FROM qm_fall_verknuepfungen WHERE fall_id = $1 AND verknuepft_fall_id = $2', [a, b]);
      res.json({ success: true });
    } catch (err) {
      console.error('QM-Verknüpfung-Delete-Fehler:', err.message);
      res.status(500).json({ error: 'Verknüpfung konnte nicht entfernt werden' });
    }
  });

  // Maßnahme aktualisieren (Status etc.)
  router.patch('/massnahmen/:massnahmeId', writeLimiter, async (req, res) => {
    const massnahmeId = Number(req.params.massnahmeId);
    const nextStatus = typeof req.body?.status === 'string' ? req.body.status : null;
    if (!Number.isInteger(massnahmeId) || massnahmeId <= 0 || !QM_MASSNAHME_STATUS.has(nextStatus)) {
      return res.status(400).json({ error: 'Ungültige Anfrage' });
    }
    try {
      const mRes = await pool.query(
        `SELECT m.*, f.abteilung_id, f.ersteller_id, f.verantwortlich_id AS fall_verantwortlich_id
         FROM qm_massnahmen m
         JOIN qm_faelle f ON f.id = m.fall_id
         WHERE m.id = $1`,
        [massnahmeId]
      );
      if (mRes.rowCount === 0) return res.status(404).json({ error: 'Maßnahme nicht gefunden' });
      const row = mRes.rows[0];
      const canEdit = isBoss(req.user)
        || Number(row.verantwortlich_id) === Number(req.user.id)
        || canAccessQmCase(req.user, {
          abteilung_id: row.abteilung_id,
          ersteller_id: row.ersteller_id,
          verantwortlich_id: row.fall_verantwortlich_id
        });
      if (!canEdit) return res.status(403).json({ error: 'Keine Berechtigung' });

      const updated = await pool.query(
        `UPDATE qm_massnahmen
         SET status = $1,
             abgeschlossen_am = CASE WHEN $1 = 'abgeschlossen' THEN NOW() ELSE NULL END,
             aktualisiert_am = NOW()
         WHERE id = $2
         RETURNING *`,
        [nextStatus, massnahmeId]
      );
      res.json(updated.rows[0]);
    } catch (err) {
      console.error('QM-Maßnahme-Patch-Fehler:', err.message);
      res.status(500).json({ error: 'Maßnahme konnte nicht aktualisiert werden' });
    }
  });

  // Aus einer Korrekturmaßnahme eine echte Aufgabe in der bestehenden Tabelle `aufgaben` erstellen
  router.post('/massnahmen/:massnahmeId/aufgabe', writeLimiter, async (req, res) => {
    const massnahmeId = Number(req.params.massnahmeId);
    if (!Number.isInteger(massnahmeId) || massnahmeId <= 0) {
      return res.status(400).json({ error: 'Ungültige Maßnahmen-ID' });
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const mRes = await client.query(
        `SELECT m.*, f.vorgangsnummer, f.titel AS fall_titel, f.prioritaet AS fall_prioritaet,
                f.projekt_id, f.abteilung_id, f.ersteller_id, f.verantwortlich_id AS fall_verantwortlich_id
         FROM qm_massnahmen m
         JOIN qm_faelle f ON f.id = m.fall_id
         WHERE m.id = $1
         FOR UPDATE OF m`,
        [massnahmeId]
      );
      if (mRes.rowCount === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Maßnahme nicht gefunden' });
      }
      const m = mRes.rows[0];
      if (!canAccessQmCase(req.user, {
        abteilung_id: m.abteilung_id,
        ersteller_id: m.ersteller_id,
        verantwortlich_id: m.fall_verantwortlich_id
      })) {
        await client.query('ROLLBACK');
        return res.status(403).json({ error: 'Keine Berechtigung' });
      }
      if (m.aufgabe_id) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'Für diese Maßnahme existiert bereits eine verknüpfte Aufgabe' });
      }

      const assigneeId = isBoss(req.user)
        ? (m.verantwortlich_id || m.fall_verantwortlich_id || req.user.id)
        : req.user.id;

      const task = await createLinkedTask(client, {
        titel: `[${m.vorgangsnummer}] ${m.beschreibung}`.slice(0, 200),
        beschreibung: `Korrekturmaßnahme zu Qualitätsfall ${m.vorgangsnummer}: ${m.fall_titel}`,
        prioritaet: m.fall_prioritaet || 'mittel',
        zugewiesenAnId: assigneeId,
        erteiltVonId: req.user.id,
        faelligAm: m.faellig_am,
        projektId: m.projekt_id || null,
        logVerlauf
      });

      await client.query(
        'UPDATE qm_massnahmen SET aufgabe_id = $1, aktualisiert_am = NOW() WHERE id = $2',
        [task.id, massnahmeId]
      );
      await logQmVerlauf(client, m.fall_id, req.user.id, 'massnahme', null, `Aufgabe #${task.id}`, `Aufgabe #${task.id} aus Maßnahme erstellt.`);
      await client.query('COMMIT');

      res.status(201).json({ task, aufgabe_id: task.id });
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      console.error('QM-Aufgabe-Fehler:', err.message);
      res.status(500).json({ error: 'Aufgabe konnte nicht erstellt werden' });
    } finally {
      client.release();
    }
  });

  // Datei-Upload zu einem Qualitätsfall
  router.post('/faelle/:id/dateien', uploadLimiter, async (req, res) => {
    const fallId = Number(req.params.id);
    if (!Number.isInteger(fallId) || fallId <= 0) {
      return res.status(400).json({ error: 'Ungültige Fall-ID' });
    }
    try {
      const existing = await pool.query('SELECT * FROM qm_faelle WHERE id = $1', [fallId]);
      if (existing.rowCount === 0) return res.status(404).json({ error: 'Qualitätsfall nicht gefunden' });
      if (!canAccessQmCase(req.user, existing.rows[0])) return res.status(403).json({ error: 'Keine Berechtigung' });

      const uploaded = await parseSingleFileUpload(req, { sanitizeFilename, sanitizeMimeType });
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const ins = await client.query(
          `INSERT INTO qm_dateien (fall_id, hochgeladen_von, dateiname, mime_type, groesse_bytes)
           VALUES ($1, $2, $3, $4, $5)
           RETURNING id, fall_id, dateiname, mime_type, groesse_bytes, erstellt_am`,
          [fallId, req.user.id, uploaded.dateiname, uploaded.mimeType, uploaded.groesseBytes]
        );
        const datei = ins.rows[0];
        await storeFileChunks(client, 'qm_datei_chunks', datei.id, uploaded.buffer);
        await logQmVerlauf(client, fallId, req.user.id, 'datei', null, uploaded.dateiname, `Datei hochgeladen: ${uploaded.dateiname}`);
        await client.query('COMMIT');
        res.status(201).json({ ...datei, hochgeladen_von_name: req.user.name });
      } catch (dbErr) {
        try { await client.query('ROLLBACK'); } catch (_) {}
        throw dbErr;
      } finally {
        client.release();
      }
    } catch (err) {
      if (err && err.status) {
        return res.status(err.status).json({ error: err.message });
      }
      console.error('QM-Upload-Fehler:', err.message);
      res.status(500).json({ error: 'Datei konnte nicht hochgeladen werden' });
    }
  });

  // Sicherer Datei-Download (mit sanitizeMimeType + attachment-Disposition)
  router.get('/dateien/:dateiId/download', async (req, res) => {
    const dateiId = Number(req.params.dateiId);
    if (!Number.isInteger(dateiId) || dateiId <= 0) {
      return res.status(400).json({ error: 'Ungültige Datei-ID' });
    }
    try {
      const dRes = await pool.query(
        `SELECT d.*, f.abteilung_id, f.ersteller_id, f.verantwortlich_id
         FROM qm_dateien d
         JOIN qm_faelle f ON f.id = d.fall_id
         WHERE d.id = $1`,
        [dateiId]
      );
      if (dRes.rowCount === 0) return res.status(404).json({ error: 'Datei nicht gefunden' });
      const datei = dRes.rows[0];
      if (!canAccessQmCase(req.user, datei)) return res.status(403).json({ error: 'Keine Berechtigung' });

      const safeMime = sanitizeMimeType(datei.mime_type);
      res.setHeader('Content-Type', safeMime);
      res.setHeader('Content-Disposition', buildContentDisposition(datei.dateiname));
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, no-store');
      await streamFileChunks(pool, 'qm_datei_chunks', datei.id, res);
    } catch (err) {
      console.error('QM-Download-Fehler:', err.message);
      if (!res.headersSent) res.status(500).json({ error: 'Download fehlgeschlagen' });
    }
  });

  return router;
}

module.exports = { createQualitaetRouter };
