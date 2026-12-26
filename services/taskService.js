const crypto = require('crypto');

const VALID_PRIORITAETEN = new Set(['niedrig', 'mittel', 'hoch']);

async function createLinkedTask(db, {
  titel,
  beschreibung = '',
  prioritaet = 'mittel',
  zugewiesenAnId,
  erteiltVonId,
  faelligAm = null,
  projektId = null,
  logVerlauf = null
}) {
  const cleanTitle = String(titel || '').trim().slice(0, 200);
  if (!cleanTitle) {
    throw new Error('Aufgabentitel darf nicht leer sein');
  }
  const safePrio = VALID_PRIORITAETEN.has(prioritaet) ? prioritaet : 'mittel';
  const empId = Number(zugewiesenAnId);
  const creatorId = Number(erteiltVonId);
  if (!Number.isInteger(empId) || empId <= 0) {
    throw new Error('Ungültige Mitarbeiter-ID für Zuweisung');
  }
  if (!Number.isInteger(creatorId) || creatorId <= 0) {
    throw new Error('Ungültige Ersteller-ID');
  }

  const gruppeId = crypto.randomUUID();
  const inserted = await db.query(
    `INSERT INTO aufgaben (titel, beschreibung, prioritaet, zugewiesen_an_id, erteilt_von_id, faellig_am, gruppe_id, projekt_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING id, titel, status, prioritaet, faellig_am, zugewiesen_an_id, erteilt_von_id, projekt_id`,
    [cleanTitle, beschreibung, safePrio, empId, creatorId, faelligAm || null, gruppeId, projektId || null]
  );
  const task = inserted.rows[0];
  if (typeof logVerlauf === 'function') {
    await logVerlauf(db, task.id, creatorId, 'ERSTELLT', null, cleanTitle);
  }
  return task;
}

module.exports = {
  createLinkedTask
};
