const express = require('express');
const { isBoss } = require('../middleware/permissions');
const { ensureDueMaintenanceOrders } = require('./maschinen');

function createBetriebRouter({ pool, authMiddleware, createRateLimiter }) {
  const router = express.Router();

  const writeLimiter = createRateLimiter({
    windowMs: 60 * 1000,
    max: 60,
    keyFn: (req) => `betrieb-write:${req.user?.id || req.ip || 'unknown'}`
  });

  router.use(authMiddleware);

  // Zentrale Benachrichtigungen für Header-Glocke
  router.get('/benachrichtigungen', async (req, res) => {
    try {
      const uid = Number(req.user.id);
      const [listRes, countRes] = await Promise.all([
        pool.query(
          `SELECT id, typ, titel, nachricht, ziel_typ, ziel_id, gelesen_am, erstellt_am
           FROM benachrichtigungen
           WHERE empfaenger_id = $1
           ORDER BY gelesen_am NULLS FIRST, id DESC
           LIMIT 30`,
          [uid]
        ),
        pool.query(
          `SELECT COUNT(*)::int AS ungelesen
           FROM benachrichtigungen
           WHERE empfaenger_id = $1 AND gelesen_am IS NULL`,
          [uid]
        )
      ]);
      res.json({
        ungelesen: Number(countRes.rows[0]?.ungelesen || 0),
        eintraege: listRes.rows
      });
    } catch (err) {
      console.error('Benachrichtigungen-Fehler:', err.message);
      res.status(500).json({ error: 'Benachrichtigungen konnten nicht geladen werden' });
    }
  });

  router.patch('/benachrichtigungen/:id/gelesen', writeLimiter, async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Ungültige ID' });
    try {
      await pool.query(
        `UPDATE benachrichtigungen SET gelesen_am = NOW() WHERE id = $1 AND empfaenger_id = $2`,
        [id, req.user.id]
      );
      res.json({ success: true });
    } catch (err) {
      console.error(err.message);
      res.status(500).json({ error: 'Konnte nicht als gelesen markiert werden' });
    }
  });

  router.post('/benachrichtigungen/alle-gelesen', writeLimiter, async (req, res) => {
    try {
      await pool.query(
        `UPDATE benachrichtigungen SET gelesen_am = NOW() WHERE empfaenger_id = $1 AND gelesen_am IS NULL`,
        [req.user.id]
      );
      res.json({ success: true });
    } catch (err) {
      console.error(err.message);
      res.status(500).json({ error: 'Aktion fehlgeschlagen' });
    }
  });

  // Rollen- und abteilungsabhängige Betriebs-KPIs für das zentrale Dashboard
  router.get('/dashboard', async (req, res) => {
    try {
      await ensureDueMaintenanceOrders(pool);
      const boss = isBoss(req.user);
      const uid = Number(req.user.id);
      const abtId = req.user.abteilung_id ? Number(req.user.abteilung_id) : -1;

      const [qmRes, sbRes, wRes, matRes] = await Promise.all([
        pool.query(
          boss
            ? `SELECT
                 COUNT(*) FILTER (WHERE status <> 'abgeschlossen')::int AS offen,
                 COUNT(*) FILTER (WHERE status <> 'abgeschlossen' AND schweregrad = 'kritisch')::int AS kritisch
               FROM qm_faelle`
            : `SELECT
                 COUNT(*) FILTER (WHERE status <> 'abgeschlossen')::int AS offen,
                 COUNT(*) FILTER (WHERE status <> 'abgeschlossen' AND schweregrad = 'kritisch')::int AS kritisch
               FROM qm_faelle
               WHERE ersteller_id = $1 OR verantwortlich_id = $1 OR abteilung_id = $2`,
          boss ? [] : [uid, abtId]
        ),
        pool.query(
          boss
            ? `SELECT COUNT(*)::int AS offen
               FROM schichtberichte b
               WHERE b.datum >= CURRENT_DATE - INTERVAL '2 days'
                 AND NOT EXISTS (SELECT 1 FROM schichtbericht_bestaetigungen sb WHERE sb.bericht_id = b.id)`
            : `SELECT COUNT(*)::int AS offen
               FROM schichtberichte b
               WHERE b.abteilung_id = $2
                 AND b.ersteller_id <> $1
                 AND b.datum >= CURRENT_DATE - INTERVAL '2 days'
                 AND NOT EXISTS (SELECT 1 FROM schichtbericht_bestaetigungen sb WHERE sb.bericht_id = b.id AND sb.mitarbeiter_id = $1)`,
          boss ? [] : [uid, abtId]
        ),
        pool.query(
          boss
            ? `SELECT
                 COUNT(*) FILTER (WHERE status <> 'abgeschlossen' AND geplant_am IS NOT NULL AND geplant_am <= CURRENT_DATE + INTERVAL '7 days')::int AS faellig,
                 COUNT(*) FILTER (WHERE status <> 'abgeschlossen' AND geplant_am IS NOT NULL AND geplant_am < CURRENT_DATE)::int AS ueberfaellig
               FROM wartungsauftraege`
            : `SELECT
                 COUNT(*) FILTER (WHERE w.status <> 'abgeschlossen' AND w.geplant_am IS NOT NULL AND w.geplant_am <= CURRENT_DATE + INTERVAL '7 days')::int AS faellig,
                 COUNT(*) FILTER (WHERE w.status <> 'abgeschlossen' AND w.geplant_am IS NOT NULL AND w.geplant_am < CURRENT_DATE)::int AS ueberfaellig
               FROM wartungsauftraege w
               JOIN maschinen m ON m.id = w.maschine_id
               WHERE w.verantwortlich_id = $1 OR m.abteilung_id = $2`,
          boss ? [] : [uid, abtId]
        ),
        pool.query(
          boss
            ? `SELECT
                 COUNT(*) FILTER (WHERE status NOT IN ('abgeschlossen', 'abgelehnt'))::int AS offen,
                 COUNT(*) FILTER (WHERE status IN ('eingereicht', 'in_pruefung'))::int AS genehmigungen
               FROM materialanforderungen`
            : `SELECT
                 COUNT(*) FILTER (WHERE status NOT IN ('abgeschlossen', 'abgelehnt'))::int AS offen,
                 0::int AS genehmigungen
               FROM materialanforderungen
               WHERE ersteller_id = $1`,
          boss ? [] : [uid]
        )
      ]);

      res.json({
        qm_offen: qmRes.rows[0]?.offen || 0,
        qm_kritisch: qmRes.rows[0]?.kritisch || 0,
        schicht_offen: sbRes.rows[0]?.offen || 0,
        wartung_faellig: wRes.rows[0]?.faellig || 0,
        wartung_ueberfaellig: wRes.rows[0]?.ueberfaellig || 0,
        material_offen: matRes.rows[0]?.offen || 0,
        material_genehmigungen: matRes.rows[0]?.genehmigungen || 0
      });
    } catch (err) {
      console.error('Betriebs-Dashboard-Fehler:', err.message);
      res.status(500).json({ error: 'Betriebskennzahlen konnten nicht geladen werden' });
    }
  });

  return router;
}

module.exports = { createBetriebRouter };
