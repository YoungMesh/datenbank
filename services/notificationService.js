async function notifyUser(db, {
  empfaengerId,
  typ,
  titel,
  nachricht = '',
  zielTyp,
  zielId = null,
  dedupKey = null
}) {
  const uid = Number(empfaengerId);
  if (!Number.isInteger(uid) || uid <= 0) return null;
  const cleanTitle = String(titel || '').trim().slice(0, 180);
  if (!cleanTitle) return null;
  const cleanMsg = String(nachricht || '').trim().slice(0, 500);
  const cleanKey = dedupKey ? String(dedupKey).slice(0, 180) : null;

  try {
    const res = await db.query(
      `INSERT INTO benachrichtigungen (empfaenger_id, typ, titel, nachricht, ziel_typ, ziel_id, dedup_key)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (dedup_key) DO NOTHING
       RETURNING id`,
      [uid, String(typ || 'info').slice(0, 50), cleanTitle, cleanMsg, String(zielTyp || 'dashboard').slice(0, 40), zielId ? Number(zielId) : null, cleanKey]
    );
    return res.rows[0]?.id || null;
  } catch (err) {
    console.warn('Benachrichtigung konnte nicht gespeichert werden:', err.message);
    return null;
  }
}

async function notifyBosses(db, payload, { excludeUserId = null } = {}) {
  const bosses = await db.query(
    `SELECT id FROM mitarbeiter WHERE rolle = 'vorgesetzter' AND aktiv = TRUE AND freigegeben = TRUE`
  );
  const exclude = excludeUserId ? Number(excludeUserId) : null;
  for (const row of bosses.rows) {
    if (exclude && Number(row.id) === exclude) continue;
    const dedupKey = payload.dedupKey ? `${payload.dedupKey}:u${row.id}` : null;
    await notifyUser(db, { ...payload, empfaengerId: row.id, dedupKey });
  }
}

async function notifyDepartment(db, abteilungId, payload, { excludeUserId = null } = {}) {
  const abtId = Number(abteilungId);
  if (!Number.isInteger(abtId) || abtId <= 0) return;
  const users = await db.query(
    `SELECT id FROM mitarbeiter WHERE abteilung_id = $1 AND aktiv = TRUE AND freigegeben = TRUE`,
    [abtId]
  );
  const exclude = excludeUserId ? Number(excludeUserId) : null;
  for (const row of users.rows) {
    if (exclude && Number(row.id) === exclude) continue;
    const dedupKey = payload.dedupKey ? `${payload.dedupKey}:u${row.id}` : null;
    await notifyUser(db, { ...payload, empfaengerId: row.id, dedupKey });
  }
}

module.exports = {
  notifyUser,
  notifyBosses,
  notifyDepartment
};
