const express = require('express');
const { isBoss, requireBoss, canAccessDepartment } = require('../middleware/permissions');
const { createLinkedTask } = require('../services/taskService');
const { notifyBosses, notifyUser } = require('../services/notificationService');

const MAT_STATUS = new Set([
  'entwurf', 'eingereicht', 'in_pruefung', 'genehmigt',
  'abgelehnt', 'bestellt', 'erhalten', 'abgeschlossen'
]);
const BOSS_ONLY_STATUS = new Set(['in_pruefung', 'genehmigt', 'abgelehnt', 'bestellt', 'erhalten', 'abgeschlossen']);
const VALID_PRIO = new Set(['niedrig', 'mittel', 'hoch']);

const MAT_TRANSITIONS = {
  entwurf: new Set(['eingereicht']),
  eingereicht: new Set(['in_pruefung', 'genehmigt', 'abgelehnt']),
  in_pruefung: new Set(['eingereicht', 'genehmigt', 'abgelehnt']),
  genehmigt: new Set(['bestellt', 'abgeschlossen']),
  abgelehnt: new Set(['entwurf']),
  bestellt: new Set(['erhalten', 'abgeschlossen']),
  erhalten: new Set(['abgeschlossen']),
  abgeschlossen: new Set([])
};

function parseValidDate(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const trimmed = raw.trim();
  if (!/^[1-9]\d{3}-\d{2}-\d{2}$/.test(trimmed)) return undefined;
  const d = new Date(`${trimmed}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || !d.toISOString().startsWith(trimmed)) return undefined;
  return trimmed;
}

function createMaterialRouter({
  pool,
  authMiddleware,
  createRateLimiter,
  sanitizeRichHtml,
  stripHtmlToText,
  logVerlauf
}) {
  const router = express.Router();

  const writeLimiter = createRateLimiter({
    windowMs: 60 * 1000,
    max: 60,
    keyFn: (req) => `mat-write:${req.user?.id || req.ip || 'unknown'}`,
    message: 'Zu viele Änderungen bei Materialanforderungen. Bitte kurz warten.'
  });

  router.use(authMiddleware);

  async function generateNummer(db) {
    const year = new Date().getUTCFullYear();
    const prefix = `MAT-${year}-`;
    const res = await db.query(
      `SELECT vorgangsnummer FROM materialanforderungen WHERE vorgangsnummer LIKE $1 ORDER BY id DESC LIMIT 1`,
      [`${prefix}%`]
    );
    let next = 1;
    if (res.rowCount > 0) {
      const parsed = Number.parseInt(String(res.rows[0].vorgangsnummer).slice(prefix.length), 10);
      if (Number.isInteger(parsed) && parsed > 0) next = parsed + 1;
    }
    return `${prefix}${String(next).padStart(4, '0')}`;
  }

  async function logMatVerlauf(db, anfId, autorId, typ, alt, neu, nachricht) {
    await db.query(
      `INSERT INTO materialanforderung_verlauf (anforderung_id, autor_id, typ, alter_wert, neuer_wert, nachricht)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [anfId, autorId || null, typ, alt || null, neu || null, nachricht || '']
    );
  }

  router.get('/anforderungen', async (req, res) => {
    try {
      const conditions = [];
      const params = [];
      if (!isBoss(req.user)) {
        params.push(Number(req.user.id));
        conditions.push(`m.ersteller_id = $${params.length}`);
      }
      const ansicht = typeof req.query.ansicht === 'string' ? req.query.ansicht : 'alle';
      if (ansicht === 'meine') {
        params.push(Number(req.user.id));
        conditions.push(`m.ersteller_id = $${params.length}`);
      } else if (ansicht === 'offen') {
        conditions.push(`m.status NOT IN ('abgeschlossen', 'abgelehnt')`);
      } else if (ansicht === 'genehmigungen') {
        conditions.push(`m.status IN ('eingereicht', 'in_pruefung')`);
      } else if (MAT_STATUS.has(ansicht)) {
        params.push(ansicht);
        conditions.push(`m.status = $${params.length}`);
      }
      if (typeof req.query.suche === 'string' && req.query.suche.trim()) {
        params.push(`%${req.query.suche.trim().slice(0, 120)}%`);
        const idx = params.length;
        conditions.push(`(m.vorgangsnummer ILIKE $${idx} OR m.titel ILIKE $${idx} OR m.lieferant_vorschlag ILIKE $${idx})`);
      }
      if (isBoss(req.user) && req.query.abteilung_id && req.query.abteilung_id !== 'alle') {
        const parsedAbt = Number(req.query.abteilung_id);
        if (Number.isInteger(parsedAbt) && parsedAbt > 0) {
          params.push(parsedAbt);
          conditions.push(`m.abteilung_id = $${params.length}`);
        }
      }
      if (req.query.projekt_id && req.query.projekt_id !== 'alle') {
        const parsedProj = Number(req.query.projekt_id);
        if (Number.isInteger(parsedProj) && parsedProj > 0) {
          params.push(parsedProj);
          conditions.push(`m.projekt_id = $${params.length}`);
        }
      }
      const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      const result = await pool.query(
        `SELECT m.*,
                a.name AS abteilung_name,
                p.name AS projekt_name,
                (e.vorname || ' ' || e.nachname) AS ersteller_name,
                (SELECT COUNT(*)::int FROM materialanforderung_positionen mp WHERE mp.anforderung_id = m.id) AS positionen_anzahl
         FROM materialanforderungen m
         LEFT JOIN abteilungen a ON a.id = m.abteilung_id
         LEFT JOIN projekte p ON p.id = m.projekt_id
         JOIN mitarbeiter e ON e.id = m.ersteller_id
         ${whereSql}
         ORDER BY
           CASE m.status WHEN 'eingereicht' THEN 0 WHEN 'in_pruefung' THEN 1 WHEN 'genehmigt' THEN 2 ELSE 3 END ASC,
           m.erstellt_am DESC, m.id DESC
         LIMIT 200`,
        params
      );
      res.json(result.rows);
    } catch (err) {
      console.error('Material-Liste-Fehler:', err.message);
      res.status(500).json({ error: 'Materialanforderungen konnten nicht geladen werden' });
    }
  });

  router.post('/anforderungen', writeLimiter, async (req, res) => {
    const titel = stripHtmlToText(sanitizeRichHtml(req.body?.titel)).trim();
    const begruendung = sanitizeRichHtml(req.body?.begruendung || '');
    const benoetigtBis = parseValidDate(req.body?.benoetigt_bis);
    const prioritaet = VALID_PRIO.has(req.body?.prioritaet) ? req.body.prioritaet : 'mittel';
    const lieferant = stripHtmlToText(req.body?.lieferant_vorschlag || '').trim().slice(0, 160);
    const direktEinreichen = Boolean(req.body?.einreichen);
    const rawPos = Array.isArray(req.body?.positionen) ? req.body.positionen : [];

    if (!titel || benoetigtBis === undefined) {
      return res.status(400).json({ error: 'Titel und gültiges Datum erforderlich' });
    }
    const cleanPos = rawPos
      .map(p => ({
        bezeichnung: stripHtmlToText(sanitizeRichHtml(p?.bezeichnung || '')).trim().slice(0, 200),
        artikelnummer: stripHtmlToText(p?.artikelnummer || '').trim().slice(0, 80),
        menge: Number(p?.menge),
        einheit: stripHtmlToText(p?.einheit || 'Stück').trim().slice(0, 40) || 'Stück',
        einzelpreis: p?.einzelpreis_geschaetzt !== undefined && p?.einzelpreis_geschaetzt !== '' && p?.einzelpreis_geschaetzt !== null
          ? Math.max(0, Number(p.einzelpreis_geschaetzt))
          : null
      }))
      .filter(p => p.bezeichnung && Number.isFinite(p.menge) && p.menge > 0);

    if (cleanPos.length === 0) {
      return res.status(400).json({ error: 'Bitte mindestens eine Artikelposition mit gültiger Menge angeben' });
    }

    const totalCost = cleanPos.some(p => p.einzelpreis !== null && Number.isFinite(p.einzelpreis))
      ? cleanPos.reduce((sum, p) => sum + ((p.einzelpreis || 0) * p.menge), 0)
      : null;

    const abteilungId = req.body?.abteilung_id
      ? Number(req.body.abteilung_id)
      : (req.user.abteilung_id ? Number(req.user.abteilung_id) : null);
    const projektId = req.body?.projekt_id ? Number(req.body.projekt_id) : null;
    const status = direktEinreichen ? 'eingereicht' : 'entwurf';

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const vorgangsnummer = await generateNummer(client);
      const ins = await client.query(
        `INSERT INTO materialanforderungen (
           vorgangsnummer, titel, begruendung, benoetigt_bis, abteilung_id, projekt_id,
           prioritaet, status, lieferant_vorschlag, geschaetzte_gesamtkosten, ersteller_id
         )
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         RETURNING *`,
        [
          vorgangsnummer, titel.slice(0, 200), begruendung, benoetigtBis,
          abteilungId || null, projektId || null, prioritaet, status, lieferant, totalCost, req.user.id
        ]
      );
      const anf = ins.rows[0];
      for (let i = 0; i < cleanPos.length; i += 1) {
        const p = cleanPos[i];
        await client.query(
          `INSERT INTO materialanforderung_positionen (anforderung_id, bezeichnung, artikelnummer, menge, einheit, einzelpreis_geschaetzt, reihenfolge)
           VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [anf.id, p.bezeichnung, p.artikelnummer, p.menge, p.einheit, Number.isFinite(p.einzelpreis) ? p.einzelpreis : null, i]
        );
      }
      await logMatVerlauf(client, anf.id, req.user.id, 'system', null, status, `Anforderung ${vorgangsnummer} (${status}) angelegt.`);
      if (direktEinreichen) {
        await notifyBosses(client, {
          typ: 'material_eingereicht',
          titel: `Materialanforderung ${vorgangsnummer} eingereicht`,
          nachricht: `${req.user.name}: ${titel}`,
          zielTyp: 'material',
          zielId: anf.id,
          dedupKey: `mat-sub-${anf.id}`
        }, { excludeUserId: req.user.id });
      }
      await client.query('COMMIT');
      res.status(201).json(anf);
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      console.error('Material-Erstellen-Fehler:', err.message);
      res.status(500).json({ error: 'Materialanforderung konnte nicht gespeichert werden' });
    } finally {
      client.release();
    }
  });

  router.get('/anforderungen/:id', async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Ungültige ID' });
    try {
      const mRes = await pool.query(
        `SELECT m.*, a.name AS abteilung_name, p.name AS projekt_name,
                (e.vorname || ' ' || e.nachname) AS ersteller_name,
                CASE WHEN ent.id IS NOT NULL THEN (ent.vorname || ' ' || ent.nachname) ELSE NULL END AS entschieden_von_name
         FROM materialanforderungen m
         LEFT JOIN abteilungen a ON a.id = m.abteilung_id
         LEFT JOIN projekte p ON p.id = m.projekt_id
         JOIN mitarbeiter e ON e.id = m.ersteller_id
         LEFT JOIN mitarbeiter ent ON ent.id = m.entschieden_von
         WHERE m.id = $1`,
        [id]
      );
      if (mRes.rowCount === 0) return res.status(404).json({ error: 'Anforderung nicht gefunden' });
      const anf = mRes.rows[0];
      if (!isBoss(req.user) && Number(anf.ersteller_id) !== Number(req.user.id) && !canAccessDepartment(req.user, anf.abteilung_id)) {
        return res.status(403).json({ error: 'Keine Berechtigung' });
      }
      const [posRes, verRes] = await Promise.all([
        pool.query('SELECT * FROM materialanforderung_positionen WHERE anforderung_id = $1 ORDER BY reihenfolge ASC, id ASC', [id]),
        pool.query(
          `SELECT v.*, CASE WHEN u.id IS NOT NULL THEN (u.vorname || ' ' || u.nachname) ELSE 'System' END AS autor_name
           FROM materialanforderung_verlauf v
           LEFT JOIN mitarbeiter u ON u.id = v.autor_id
           WHERE v.anforderung_id = $1 ORDER BY v.id DESC`,
          [id]
        )
      ]);
      res.json({ anforderung: anf, positionen: posRes.rows, verlauf: verRes.rows });
    } catch (err) {
      console.error('Material-Detail-Fehler:', err.message);
      res.status(500).json({ error: 'Anforderung konnte nicht geladen werden' });
    }
  });

  // Entwurf / abgelehnte Anforderung bearbeiten (inkl. Positionen & Gesamtkosten)
  router.patch('/anforderungen/:id', writeLimiter, async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Ungültige ID' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const curRes = await client.query('SELECT * FROM materialanforderungen WHERE id = $1 FOR UPDATE', [id]);
      if (curRes.rowCount === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Anforderung nicht gefunden' });
      }
      const cur = curRes.rows[0];
      const boss = isBoss(req.user);
      const isCreator = Number(cur.ersteller_id) === Number(req.user.id);
      if (!boss && !isCreator) {
        await client.query('ROLLBACK');
        return res.status(403).json({ error: 'Keine Berechtigung zum Bearbeiten' });
      }
      const editableByCreator = cur.status === 'entwurf' || cur.status === 'abgelehnt';
      const editableByBoss = editableByCreator || cur.status === 'eingereicht' || cur.status === 'in_pruefung';
      if (!(boss ? editableByBoss : editableByCreator)) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Anforderungen in diesem Status können nicht mehr bearbeitet werden' });
      }

      const titel = req.body?.titel !== undefined
        ? stripHtmlToText(sanitizeRichHtml(req.body.titel)).trim().slice(0, 200)
        : cur.titel;
      if (!titel) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Titel darf nicht leer sein' });
      }
      const begruendung = req.body?.begruendung !== undefined ? sanitizeRichHtml(req.body.begruendung) : cur.begruendung;
      const benoetigtBis = req.body?.benoetigt_bis !== undefined ? parseValidDate(req.body.benoetigt_bis) : cur.benoetigt_bis;
      if (benoetigtBis === undefined) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Ungültiges Datum' });
      }
      const prioritaet = VALID_PRIO.has(req.body?.prioritaet) ? req.body.prioritaet : cur.prioritaet;
      const lieferant = req.body?.lieferant_vorschlag !== undefined
        ? stripHtmlToText(req.body.lieferant_vorschlag).trim().slice(0, 160)
        : cur.lieferant_vorschlag;
      const abteilungId = req.body?.abteilung_id !== undefined
        ? (req.body.abteilung_id ? Number(req.body.abteilung_id) : null)
        : cur.abteilung_id;
      const projektId = req.body?.projekt_id !== undefined
        ? (req.body.projekt_id ? Number(req.body.projekt_id) : null)
        : cur.projekt_id;

      let totalCost = cur.geschaetzte_gesamtkosten;
      if (Array.isArray(req.body?.positionen)) {
        const cleanPos = req.body.positionen
          .map(p => ({
            bezeichnung: stripHtmlToText(sanitizeRichHtml(p?.bezeichnung || '')).trim().slice(0, 200),
            artikelnummer: stripHtmlToText(p?.artikelnummer || '').trim().slice(0, 80),
            menge: Number(p?.menge),
            einheit: stripHtmlToText(p?.einheit || 'Stück').trim().slice(0, 40) || 'Stück',
            einzelpreis: p?.einzelpreis_geschaetzt !== undefined && p?.einzelpreis_geschaetzt !== '' && p?.einzelpreis_geschaetzt !== null
              ? Math.max(0, Number(p.einzelpreis_geschaetzt))
              : null
          }))
          .filter(p => p.bezeichnung && Number.isFinite(p.menge) && p.menge > 0);
        if (cleanPos.length === 0) {
          await client.query('ROLLBACK');
          return res.status(400).json({ error: 'Mindestens eine gültige Position erforderlich' });
        }
        await client.query('DELETE FROM materialanforderung_positionen WHERE anforderung_id = $1', [id]);
        for (let i = 0; i < cleanPos.length; i += 1) {
          const p = cleanPos[i];
          await client.query(
            `INSERT INTO materialanforderung_positionen (anforderung_id, bezeichnung, artikelnummer, menge, einheit, einzelpreis_geschaetzt, reihenfolge)
             VALUES ($1,$2,$3,$4,$5,$6,$7)`,
            [id, p.bezeichnung, p.artikelnummer, p.menge, p.einheit, Number.isFinite(p.einzelpreis) ? p.einzelpreis : null, i]
          );
        }
        totalCost = cleanPos.some(p => p.einzelpreis !== null && Number.isFinite(p.einzelpreis))
          ? cleanPos.reduce((sum, p) => sum + ((p.einzelpreis || 0) * p.menge), 0)
          : null;
      }

      const upd = await client.query(
        `UPDATE materialanforderungen
         SET titel = $1, begruendung = $2, benoetigt_bis = $3, prioritaet = $4,
             lieferant_vorschlag = $5, abteilung_id = $6, projekt_id = $7,
             geschaetzte_gesamtkosten = $8, aktualisiert_am = NOW()
         WHERE id = $9
         RETURNING *`,
        [titel, begruendung, benoetigtBis, prioritaet, lieferant, abteilungId || null, projektId || null, totalCost, id]
      );
      await logMatVerlauf(client, id, req.user.id, 'system', null, titel, 'Anforderung aktualisiert.');
      await client.query('COMMIT');
      res.json(upd.rows[0]);
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      console.error('Material-Patch-Fehler:', err.message);
      res.status(500).json({ error: 'Anforderung konnte nicht aktualisiert werden' });
    } finally {
      client.release();
    }
  });

  router.post('/anforderungen/:id/status', writeLimiter, async (req, res) => {
    const id = Number(req.params.id);
    const nextStatus = typeof req.body?.status === 'string' ? req.body.status : '';
    const kommentar = stripHtmlToText(sanitizeRichHtml(req.body?.kommentar || '')).trim().slice(0, 1000);
    if (!Number.isInteger(id) || id <= 0 || !MAT_STATUS.has(nextStatus)) {
      return res.status(400).json({ error: 'Ungültige Anfrage' });
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const mRes = await client.query('SELECT * FROM materialanforderungen WHERE id = $1 FOR UPDATE', [id]);
      if (mRes.rowCount === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Anforderung nicht gefunden' });
      }
      const anf = mRes.rows[0];
      if (BOSS_ONLY_STATUS.has(nextStatus) && !isBoss(req.user)) {
        await client.query('ROLLBACK');
        return res.status(403).json({ error: 'Nur Vorgesetzte dürfen diesen Status setzen' });
      }
      if (!isBoss(req.user) && Number(anf.ersteller_id) !== Number(req.user.id)) {
        await client.query('ROLLBACK');
        return res.status(403).json({ error: 'Keine Berechtigung' });
      }
      const allowed = MAT_TRANSITIONS[anf.status];
      if (anf.status !== nextStatus && (!allowed || !allowed.has(nextStatus))) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `Statuswechsel von "${anf.status}" nach "${nextStatus}" nicht zulässig` });
      }
      const isDecision = nextStatus === 'genehmigt' || nextStatus === 'abgelehnt';
      await client.query(
        `UPDATE materialanforderungen
         SET status = $1,
             entschieden_von = CASE WHEN $2 THEN $3 ELSE entschieden_von END,
             entschieden_am = CASE WHEN $2 THEN NOW() ELSE entschieden_am END,
             aktualisiert_am = NOW()
         WHERE id = $4`,
        [nextStatus, isDecision, req.user.id, id]
      );
      await logMatVerlauf(client, id, req.user.id, 'status', anf.status, nextStatus, kommentar || `Status geändert: ${anf.status} → ${nextStatus}`);

      if (nextStatus === 'eingereicht') {
        await notifyBosses(client, {
          typ: 'material_eingereicht',
          titel: `Genehmigung offen: ${anf.vorgangsnummer}`,
          nachricht: `${req.user.name}: ${anf.titel}`,
          zielTyp: 'material',
          zielId: anf.id,
          dedupKey: `mat-sub-${anf.id}`
        }, { excludeUserId: req.user.id });
      } else if (Number(anf.ersteller_id) !== Number(req.user.id)) {
        await notifyUser(client, {
          empfaengerId: anf.ersteller_id,
          typ: 'material_status',
          titel: `Material ${anf.vorgangsnummer}: ${nextStatus}`,
          nachricht: kommentar || anf.titel,
          zielTyp: 'material',
          zielId: anf.id
        });
      }
      await client.query('COMMIT');
      res.json({ success: true, status: nextStatus });
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      console.error('Material-Status-Fehler:', err.message);
      res.status(500).json({ error: 'Statuswechsel fehlgeschlagen' });
    } finally {
      client.release();
    }
  });

  router.post('/anforderungen/:id/kommentare', writeLimiter, async (req, res) => {
    const id = Number(req.params.id);
    const nachricht = stripHtmlToText(sanitizeRichHtml(req.body?.nachricht)).trim().slice(0, 1000);
    const typ = req.body?.typ === 'rueckfrage' ? 'rueckfrage' : 'kommentar';
    if (!Number.isInteger(id) || id <= 0 || !nachricht) {
      return res.status(400).json({ error: 'Bitte eine Nachricht eingeben' });
    }
    try {
      const mRes = await pool.query('SELECT id, ersteller_id, abteilung_id, vorgangsnummer FROM materialanforderungen WHERE id = $1', [id]);
      if (mRes.rowCount === 0) return res.status(404).json({ error: 'Anforderung nicht gefunden' });
      const anf = mRes.rows[0];
      if (!isBoss(req.user) && Number(anf.ersteller_id) !== Number(req.user.id) && !canAccessDepartment(req.user, anf.abteilung_id)) {
        return res.status(403).json({ error: 'Keine Berechtigung' });
      }
      const ins = await pool.query(
        `INSERT INTO materialanforderung_verlauf (anforderung_id, autor_id, typ, nachricht)
         VALUES ($1,$2,$3,$4) RETURNING *`,
        [id, req.user.id, typ, nachricht]
      );
      if (Number(anf.ersteller_id) !== Number(req.user.id)) {
        await notifyUser(pool, {
          empfaengerId: anf.ersteller_id,
          typ: typ === 'rueckfrage' ? 'material_rueckfrage' : 'material_kommentar',
          titel: `${typ === 'rueckfrage' ? 'Rückfrage' : 'Kommentar'} zu ${anf.vorgangsnummer}`,
          nachricht,
          zielTyp: 'material',
          zielId: anf.id
        });
      }
      res.status(201).json({ ...ins.rows[0], autor_name: req.user.name });
    } catch (err) {
      console.error('Material-Kommentar-Fehler:', err.message);
      res.status(500).json({ error: 'Kommentar konnte nicht gespeichert werden' });
    }
  });

  // Beschaffungsaufgabe in der zentralen Aufgabenverwaltung erstellen
  router.post('/anforderungen/:id/aufgabe', requireBoss, writeLimiter, async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Ungültige ID' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const mRes = await client.query('SELECT * FROM materialanforderungen WHERE id = $1 FOR UPDATE', [id]);
      if (mRes.rowCount === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Anforderung nicht gefunden' });
      }
      const anf = mRes.rows[0];
      if (anf.aufgabe_id) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'Es existiert bereits eine verknüpfte Beschaffungsaufgabe' });
      }
      const task = await createLinkedTask(client, {
        titel: `[Beschaffung ${anf.vorgangsnummer}] ${anf.titel}`.slice(0, 200),
        beschreibung: `Materialanforderung ${anf.vorgangsnummer} beschaffen.`,
        prioritaet: anf.prioritaet || 'mittel',
        zugewiesenAnId: req.user.id,
        erteiltVonId: req.user.id,
        faelligAm: anf.benoetigt_bis,
        projektId: anf.projekt_id || null,
        logVerlauf
      });
      await client.query('UPDATE materialanforderungen SET aufgabe_id = $1, aktualisiert_am = NOW() WHERE id = $2', [task.id, id]);
      await logMatVerlauf(client, id, req.user.id, 'system', null, `Aufgabe #${task.id}`, `Beschaffungsaufgabe #${task.id} angelegt.`);
      await client.query('COMMIT');
      res.status(201).json({ task, aufgabe_id: task.id });
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      console.error('Material-Aufgabe-Fehler:', err.message);
      res.status(500).json({ error: 'Aufgabe konnte nicht erstellt werden' });
    } finally {
      client.release();
    }
  });

  return router;
}

module.exports = { createMaterialRouter };
