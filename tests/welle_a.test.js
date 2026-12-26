const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { isBoss, requireBoss, canAccessDepartment, canAccessQmCase } = require('../middleware/permissions');
const { createLinkedTask } = require('../services/taskService');
const { notifyUser, notifyBosses, notifyDepartment } = require('../services/notificationService');
const { encodeQrMatrix, generateQrSvg, generateQrDataUrl, encodeFormatInfo } = require('../services/qrService');

test('Berechtigungen: Boss, Abteilung und QM-Fall (inkl. Negativfälle)', () => {
  const boss = { id: 1, rolle: 'vorgesetzter', abteilung_id: 1 };
  const empGalv = { id: 3, rolle: 'mitarbeiter', abteilung_id: 3 };
  const empLog = { id: 5, rolle: 'mitarbeiter', abteilung_id: 5 };

  assert.equal(isBoss(boss), true);
  assert.equal(isBoss(empGalv), false);
  assert.equal(isBoss(null), false);

  assert.equal(canAccessDepartment(boss, 5), true);
  assert.equal(canAccessDepartment(empGalv, 3), true);
  assert.equal(canAccessDepartment(empGalv, 5), false);
  assert.equal(canAccessDepartment(empGalv, null), false);

  const qmCase = { ersteller_id: 4, verantwortlich_id: 5, abteilung_id: 4 };
  assert.equal(canAccessQmCase(boss, qmCase), true);
  assert.equal(canAccessQmCase(empLog, qmCase), true); // verantwortlich
  assert.equal(canAccessQmCase(empGalv, qmCase), false); // fremde Abteilung & weder Ersteller noch Verantwortlicher
  assert.equal(canAccessQmCase({ id: 4, rolle: 'mitarbeiter', abteilung_id: 2 }, qmCase), true); // Ersteller

  let nextCalled = false;
  let statusCode = 0;
  const res = { status(code) { statusCode = code; return { json() {} }; } };
  requireBoss({ user: empGalv }, res, () => { nextCalled = true; });
  assert.equal(nextCalled, false);
  assert.equal(statusCode, 403);

  requireBoss({ user: boss }, res, () => { nextCalled = true; });
  assert.equal(nextCalled, true);
});

test('taskService: erstellt verknüpfte Aufgabe und ruft logVerlauf auf', async () => {
  const queries = [];
  const logs = [];
  const fakeDb = {
    query: async (sql, params) => {
      queries.push({ sql, params });
      return { rows: [{ id: 99, titel: params[0], status: 'offen', prioritaet: params[2] }] };
    }
  };
  const task = await createLinkedTask(fakeDb, {
    titel: '  Prüfung durchführen  ',
    beschreibung: 'Test',
    prioritaet: 'ungueltig',
    zugewiesenAnId: 3,
    erteiltVonId: 1,
    logVerlauf: async (...args) => logs.push(args)
  });

  assert.equal(task.id, 99);
  assert.equal(queries[0].params[0], 'Prüfung durchführen');
  assert.equal(queries[0].params[2], 'mittel'); // ungültige Priorität fällt auf mittel zurück
  assert.equal(logs.length, 1);

  await assert.rejects(() => createLinkedTask(fakeDb, { titel: '   ', zugewiesenAnId: 3, erteiltVonId: 1 }));
  await assert.rejects(() => createLinkedTask(fakeDb, { titel: 'OK', zugewiesenAnId: -1, erteiltVonId: 1 }));
});

test('notificationService: nutzt dedup_key gegen Duplikate und überspringt ungültige Empfänger', async () => {
  const queries = [];
  const fakeDb = {
    query: async (sql, params) => {
      queries.push({ sql, params });
      if (sql.includes('FROM mitarbeiter WHERE rolle')) return { rows: [{ id: 1 }, { id: 2 }] };
      if (sql.includes('FROM mitarbeiter WHERE abteilung_id')) return { rows: [{ id: 3 }, { id: 4 }] };
      return { rows: [{ id: 7 }] };
    }
  };

  assert.equal(await notifyUser(fakeDb, { empfaengerId: 0, titel: 'x', zielTyp: 'qm' }), null);
  const id = await notifyUser(fakeDb, { empfaengerId: 3, typ: 'qm_neu', titel: 'QM', zielTyp: 'qualitaet', zielId: 1, dedupKey: 'k1' });
  assert.equal(id, 7);
  assert.match(queries[0].sql, /ON CONFLICT \(dedup_key\) DO NOTHING/);

  await notifyBosses(fakeDb, { typ: 't', titel: 'Boss-Info', zielTyp: 'material', dedupKey: 'mat-1' }, { excludeUserId: 1 });
  const bossInserts = queries.filter(q => q.sql.includes('INSERT INTO benachrichtigungen') && q.params[0] === 2);
  assert.equal(bossInserts.length, 1);
  assert.equal(bossInserts[0].params[6], 'mat-1:u2');

  await notifyDepartment(fakeDb, 3, { typ: 't', titel: 'Abt-Info', zielTyp: 'schichtberichte', dedupKey: 'sb-1' }, { excludeUserId: 3 });
  const deptInserts = queries.filter(q => q.sql.includes('INSERT INTO benachrichtigungen') && q.params[0] === 4);
  assert.equal(deptInserts.length, 1);
});

test('qrService: erzeugt validen ISO/IEC 18004 QR-Code (Formatstring, Symmetrie, SVG & Data-URL)', () => {
  // Kanonischer ISO 18004 Formatstring für EC-M (00) + Mask 0 (000) ist 0x5412
  assert.equal(encodeFormatInfo(0, 0), 0x5412);

  const url = 'https://becker-solingen.onrender.com/?view=maschinen&id=12';
  const mat = encodeQrMatrix(url);
  assert.ok(mat.size >= 29 && mat.size <= 41);
  assert.equal(mat.modules.length, mat.size);
  assert.equal(mat.modules[0].length, mat.size);

  // Dark module laut ISO 18004
  assert.equal(mat.modules[mat.size - 8][8], true);

  // Finder pattern Ecken dunkel
  assert.equal(mat.modules[0][0], true);
  assert.equal(mat.modules[0][mat.size - 1], true);
  assert.equal(mat.modules[mat.size - 1][0], true);

  // Beide Format-Info-Kopien müssen bitgenau übereinstimmen (Copy 1 vs Copy 2)
  const coords1 = [
    [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
    [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]
  ];
  const coords2 = [];
  for (let i = 0; i < 7; i += 1) coords2.push([mat.size - 1 - i, 8]);
  for (let i = 0; i < 8; i += 1) coords2.push([8, mat.size - 8 + i]);
  for (let i = 0; i < 15; i += 1) {
    assert.equal(
      mat.modules[coords1[i][0]][coords1[i][1]],
      mat.modules[coords2[i][0]][coords2[i][1]],
      `Format-Info Bit ${14 - i} weicht ab`
    );
  }

  const svg = generateQrSvg(url);
  assert.ok(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"'));
  assert.ok(svg.endsWith('</svg>'));

  const dataUrl = generateQrDataUrl(url);
  assert.ok(dataUrl.startsWith('data:image/svg+xml;base64,'));

  assert.throws(() => encodeQrMatrix(''));
  assert.throws(() => encodeQrMatrix('x'.repeat(200)));
});

test('Migrationen 001–006 sind eindeutig versioniert und vollständig', () => {
  const dir = path.join(__dirname, '..', 'db', 'migrations');
  const files = fs.readdirSync(dir).filter(f => /^\d+_.*\.js$/.test(f)).sort();
  assert.deepEqual(files, [
    '001_qualitaet.js',
    '002_schichtberichte.js',
    '003_maschinen.js',
    '004_material.js',
    '005_benachrichtigungen_und_qm_plus.js',
    '006_welle_a_erweiterungen.js'
  ]);
  const versions = new Set();
  for (const file of files) {
    const mod = require(path.join(dir, file));
    assert.equal(typeof mod.version, 'string');
    assert.equal(typeof mod.up, 'function');
    assert.equal(versions.has(mod.version), false, `Doppelte Migration: ${mod.version}`);
    versions.add(mod.version);
  }
});

test('CSP-Sicherheit: keine Inline-Event-Handler in neuen Frontend-Dateien', () => {
  const publicDir = path.join(__dirname, '..', 'public');
  const jsFiles = ['qualitaet.js', 'schichtberichte.js', 'maschinen.js', 'material.js', 'betrieb.js'];
  for (const f of jsFiles) {
    const src = fs.readFileSync(path.join(publicDir, f), 'utf8');
    assert.equal(/\son(click|change|input|submit|keydown)=/i.test(src), false, `Inline-Handler in ${f}`);
  }
});
