function isBoss(user) {
  return Boolean(user && user.rolle === 'vorgesetzter');
}

function requireBoss(req, res, next) {
  if (!isBoss(req.user)) {
    return res.status(403).json({ error: 'Nur Vorgesetzte dürfen diese Aktion ausführen' });
  }
  return next();
}

function canAccessDepartment(user, abteilungId) {
  if (!user) return false;
  if (isBoss(user)) return true;
  if (abteilungId === null || abteilungId === undefined || abteilungId === '') return false;
  if (user.abteilung_id === null || user.abteilung_id === undefined) return false;
  return Number(user.abteilung_id) === Number(abteilungId);
}

function canAccessQmCase(user, qmFall) {
  if (!user || !qmFall) return false;
  if (isBoss(user)) return true;
  const uid = Number(user.id);
  if (Number(qmFall.ersteller_id) === uid) return true;
  if (qmFall.verantwortlich_id && Number(qmFall.verantwortlich_id) === uid) return true;
  return canAccessDepartment(user, qmFall.abteilung_id);
}

module.exports = {
  isBoss,
  requireBoss,
  canAccessDepartment,
  canAccessQmCase
};
