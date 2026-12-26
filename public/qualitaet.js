(() => {
  const QM_STATUS_LABELS = {
    neu: 'Neu',
    in_pruefung: 'In Prüfung',
    massnahme_festgelegt: 'Maßnahme festgelegt',
    in_bearbeitung: 'In Bearbeitung',
    zur_kontrolle: 'Zur Kontrolle',
    abgeschlossen: 'Abgeschlossen'
  };

  const QM_TRANSITIONS = {
    neu: ['in_pruefung', 'massnahme_festgelegt', 'in_bearbeitung'],
    in_pruefung: ['neu', 'massnahme_festgelegt', 'in_bearbeitung'],
    massnahme_festgelegt: ['in_pruefung', 'in_bearbeitung', 'zur_kontrolle'],
    in_bearbeitung: ['massnahme_festgelegt', 'zur_kontrolle'],
    zur_kontrolle: ['in_bearbeitung', 'abgeschlossen'],
    abgeschlossen: ['in_bearbeitung']
  };

  const QM_KATEGORIE_LABELS = {
    produktionsfehler: 'Produktionsfehler',
    oberflaechenfehler: 'Oberflächenfehler',
    materialfehler: 'Materialfehler',
    lieferfehler: 'Lieferfehler',
    verpackungsfehler: 'Verpackungsfehler',
    sonstige: 'Sonstige Qualitätsabweichung'
  };

  const QM_SCHWERE_LABELS = {
    niedrig: 'Niedrig',
    mittel: 'Mittel',
    hoch: 'Hoch',
    kritisch: 'Kritisch'
  };

  let qmStats = null;
  let qmCases = [];
  let qmDetail = null;
  let qmCreateOpen = false;
  let qmLoading = false;
  let qmError = '';
  let qmFilters = {
    status: 'alle',
    kategorie: 'alle',
    schweregrad: 'alle',
    abteilung_id: 'alle',
    suche: ''
  };

  function getAuthHeader() {
    const token = typeof getToken === 'function' ? getToken() : sessionStorage.getItem('becker_jwt');
    return token ? { Authorization: `Bearer ${token}` } : {};
  }

  function formatDateDe(val) {
    if (!val) return '–';
    const d = new Date(val);
    if (Number.isNaN(d.getTime())) return String(val).slice(0, 10);
    return d.toLocaleDateString('de-DE');
  }

  function formatDateTimeDe(val) {
    if (!val) return '–';
    const d = new Date(val);
    if (Number.isNaN(d.getTime())) return String(val);
    return d.toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short' });
  }

  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  }

  function statusBadgeClass(status) {
    if (status === 'abgeschlossen') return 'is-success';
    if (status === 'zur_kontrolle') return 'is-warning';
    if (status === 'neu') return 'is-accent';
    return 'is-neutral';
  }

  function severityBadgeClass(sev) {
    if (sev === 'kritisch') return 'is-danger';
    if (sev === 'hoch') return 'is-warning';
    return 'is-neutral';
  }

  function updateQmBadge() {
    const el = document.getElementById('navQmCount');
    if (!el || !qmStats) return;
    const count = Math.max(0, Number(qmStats.offen || 0));
    el.textContent = count;
    el.classList.toggle('has-open', count > 0);
    el.classList.toggle('is-zero', count === 0);
  }

  async function loadQualitaetData({ silent = false } = {}) {
    if (!currentUser) return;
    if (!silent) {
      qmLoading = true;
      qmError = '';
      renderQualitaetView();
    }
    try {
      const qs = new URLSearchParams();
      if (qmFilters.status && qmFilters.status !== 'alle') qs.set('status', qmFilters.status);
      if (qmFilters.kategorie && qmFilters.kategorie !== 'alle') qs.set('kategorie', qmFilters.kategorie);
      if (qmFilters.schweregrad && qmFilters.schweregrad !== 'alle') qs.set('schweregrad', qmFilters.schweregrad);
      if (qmFilters.abteilung_id && qmFilters.abteilung_id !== 'alle') qs.set('abteilung_id', qmFilters.abteilung_id);
      if (qmFilters.suche.trim()) qs.set('suche', qmFilters.suche.trim());

      const [stats, cases] = await Promise.all([
        apiFetch('/api/qualitaet/statistiken'),
        apiFetch(`/api/qualitaet/faelle${qs.toString() ? `?${qs.toString()}` : ''}`)
      ]);
      qmStats = stats || { gesamt: 0, offen: 0, kritisch: 0, abgeschlossen: 0, zur_kontrolle: 0, ueberfaellig: 0 };
      qmCases = Array.isArray(cases) ? cases : [];
      qmError = '';
      updateQmBadge();
    } catch (err) {
      qmError = err.message || 'Qualitätsdaten konnten nicht geladen werden';
    } finally {
      qmLoading = false;
      renderQualitaetView();
    }
  }

  async function openQmDetail(fallId) {
    const id = Number(fallId);
    if (!Number.isInteger(id) || id <= 0) return;
    qmCreateOpen = false;
    try {
      qmDetail = await apiFetch(`/api/qualitaet/faelle/${id}`);
      renderQualitaetView();
    } catch (err) {
      showToast(err.message || 'Qualitätsfall konnte nicht geladen werden', true);
    }
  }

  function closeQmDetail() {
    qmDetail = null;
    renderQualitaetView();
  }

  function toggleQmCreateForm(open) {
    qmCreateOpen = typeof open === 'boolean' ? open : !qmCreateOpen;
    if (qmCreateOpen) qmDetail = null;
    renderQualitaetView();
  }

  function onQmFilterChange(key, value) {
    qmFilters[key] = value;
    loadQualitaetData({ silent: true });
  }

  async function submitQmCreate(event) {
    if (event) event.preventDefault();
    const form = event?.target;
    if (!form) return;
    const payload = {
      titel: form.titel.value.trim(),
      beschreibung: form.beschreibung.value.trim(),
      kategorie: form.kategorie.value,
      schweregrad: form.schweregrad.value,
      prioritaet: form.prioritaet.value,
      abteilung_id: form.abteilung_id.value || null,
      maschine_text: form.maschine_text.value.trim(),
      entdeckt_am: form.entdeckt_am.value || null,
      faellig_am: form.faellig_am.value || null
    };
    try {
      const created = await apiFetch('/api/qualitaet/faelle', {
        method: 'POST',
        body: JSON.stringify(payload)
      });
      qmCreateOpen = false;
      showToast(`Qualitätsfall ${created.vorgangsnummer} erstellt.`);
      await loadQualitaetData({ silent: true });
      await openQmDetail(created.id);
    } catch (err) {
      showToast(err.message || 'Fehler beim Speichern', true);
    }
  }

  async function changeQmStatus(fallId, nextStatus) {
    try {
      const abschlussEl = document.getElementById('qmAbschlussDoku');
      const body = { status: nextStatus };
      if (nextStatus === 'abgeschlossen' && abschlussEl && abschlussEl.value.trim()) {
        body.abschluss_doku = abschlussEl.value.trim();
      }
      await apiFetch(`/api/qualitaet/faelle/${fallId}/status`, {
        method: 'POST',
        body: JSON.stringify(body)
      });
      showToast(`Status geändert auf „${QM_STATUS_LABELS[nextStatus] || nextStatus}“.`);
      await Promise.all([loadQualitaetData({ silent: true }), openQmDetail(fallId)]);
    } catch (err) {
      showToast(err.message || 'Status konnte nicht geändert werden', true);
    }
  }

  async function submitQmComment(fallId, event) {
    if (event) event.preventDefault();
    const input = document.getElementById('qmCommentInput');
    const nachricht = input ? input.value.trim() : '';
    if (!nachricht) return;
    try {
      await apiFetch(`/api/qualitaet/faelle/${fallId}/kommentare`, {
        method: 'POST',
        body: JSON.stringify({ nachricht })
      });
      if (input) input.value = '';
      await openQmDetail(fallId);
    } catch (err) {
      showToast(err.message || 'Kommentar fehlgeschlagen', true);
    }
  }

  async function submitQmMassnahme(fallId, event) {
    if (event) event.preventDefault();
    const form = event?.target;
    if (!form) return;
    const payload = {
      typ: form.typ?.value === 'vorbeuge' ? 'vorbeuge' : 'korrektur',
      beschreibung: form.beschreibung.value.trim(),
      faellig_am: form.faellig_am.value || null,
      verantwortlich_id: form.verantwortlich_id.value || null
    };
    if (!payload.beschreibung) return;
    try {
      await apiFetch(`/api/qualitaet/faelle/${fallId}/massnahmen`, {
        method: 'POST',
        body: JSON.stringify(payload)
      });
      showToast(payload.typ === 'vorbeuge' ? 'Vorbeugemaßnahme angelegt.' : 'Korrekturmaßnahme angelegt.');
      await Promise.all([loadQualitaetData({ silent: true }), openQmDetail(fallId)]);
    } catch (err) {
      showToast(err.message || 'Maßnahme fehlgeschlagen', true);
    }
  }

  async function addQmLink(fallId, event) {
    if (event) event.preventDefault();
    const form = event?.target;
    const nr = form?.vorgangsnummer?.value?.trim();
    if (!nr) return;
    try {
      const linked = await apiFetch(`/api/qualitaet/faelle/${fallId}/verknuepfungen`, {
        method: 'POST',
        body: JSON.stringify({ vorgangsnummer: nr })
      });
      showToast(`Mit ${linked.vorgangsnummer} verknüpft.`);
      await openQmDetail(fallId);
    } catch (err) {
      showToast(err.message || 'Verknüpfung fehlgeschlagen', true);
    }
  }

  async function removeQmLink(fallId, zielId) {
    try {
      await apiFetch(`/api/qualitaet/faelle/${fallId}/verknuepfungen/${zielId}`, { method: 'DELETE' });
      await openQmDetail(fallId);
    } catch (err) {
      showToast(err.message || 'Konnte Verknüpfung nicht entfernen', true);
    }
  }

  async function updateQmMassnahmeStatus(massnahmeId, status, fallId) {
    try {
      await apiFetch(`/api/qualitaet/massnahmen/${massnahmeId}`, {
        method: 'PATCH',
        body: JSON.stringify({ status })
      });
      await Promise.all([loadQualitaetData({ silent: true }), openQmDetail(fallId)]);
    } catch (err) {
      showToast(err.message || 'Aktualisierung fehlgeschlagen', true);
    }
  }

  async function createTaskFromQmMassnahme(massnahmeId, fallId) {
    try {
      const res = await apiFetch(`/api/qualitaet/massnahmen/${massnahmeId}/aufgabe`, {
        method: 'POST'
      });
      showToast(`Aufgabe #${res.aufgabe_id} wurde erstellt und verknüpft.`);
      if (typeof loadTasks === 'function') loadTasks({ silent: true });
      await openQmDetail(fallId);
    } catch (err) {
      showToast(err.message || 'Aufgabe konnte nicht erstellt werden', true);
    }
  }

  async function uploadQmFile(fallId, inputEl) {
    const file = inputEl?.files?.[0];
    if (!file) return;
    const formData = new FormData();
    formData.append('datei', file);
    try {
      const res = await fetch(`/api/qualitaet/faelle/${fallId}/dateien`, {
        method: 'POST',
        headers: getAuthHeader(),
        body: formData
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Upload fehlgeschlagen');
      showToast(`Datei „${data.dateiname}“ hochgeladen.`);
      await Promise.all([loadQualitaetData({ silent: true }), openQmDetail(fallId)]);
    } catch (err) {
      showToast(err.message || 'Upload fehlgeschlagen', true);
    } finally {
      if (inputEl) inputEl.value = '';
    }
  }

  async function downloadQmFile(dateiId, dateiname) {
    try {
      const res = await fetch(`/api/qualitaet/dateien/${dateiId}/download`, {
        headers: getAuthHeader()
      });
      if (!res.ok) throw new Error('Download fehlgeschlagen');
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = dateiname || 'datei';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      showToast(err.message || 'Download fehlgeschlagen', true);
    }
  }

  function renderCreateFormHtml() {
    const abtOptions = (Array.isArray(allAbteilungen) ? allAbteilungen : [])
      .map(a => `<option value="${Number(a.id)}" ${Number(currentUser?.abteilung_id) === Number(a.id) ? 'selected' : ''}>${escapeHtml(a.name)}</option>`)
      .join('');
    const katOptions = Object.entries(QM_KATEGORIE_LABELS)
      .map(([k, v]) => `<option value="${k}">${escapeHtml(v)}</option>`)
      .join('');
    const today = new Date().toISOString().slice(0, 10);

    return `
      <div class="ops-card">
        <div class="ops-card-head">
          <div>
            <h3 class="ops-card-title">Neuen Qualitätsfall melden</h3>
            <p class="ops-card-sub">Erfasse Fehlerbild, Kategorie und betroffene Abteilung.</p>
          </div>
          <button type="button" data-onclick="toggleQmCreateForm(false)" class="ds-btn-ghost">Abbrechen</button>
        </div>
        <form class="ops-form" data-onsubmit="submitQmCreate(event)">
          <div class="ops-form-grid">
            <label class="ops-field ops-field--full">
              <span>Titel *</span>
              <input name="titel" type="text" required maxlength="200" placeholder="z. B. Kratzer auf Charge #418" />
            </label>
            <label class="ops-field">
              <span>Fehlerkategorie *</span>
              <select name="kategorie" required>${katOptions}</select>
            </label>
            <label class="ops-field">
              <span>Schweregrad</span>
              <select name="schweregrad">
                <option value="niedrig">Niedrig</option>
                <option value="mittel" selected>Mittel</option>
                <option value="hoch">Hoch</option>
                <option value="kritisch">Kritisch</option>
              </select>
            </label>
            <label class="ops-field">
              <span>Priorität</span>
              <select name="prioritaet">
                <option value="niedrig">Niedrig</option>
                <option value="mittel" selected>Mittel</option>
                <option value="hoch">Hoch</option>
              </select>
            </label>
            <label class="ops-field">
              <span>Abteilung</span>
              <select name="abteilung_id">${abtOptions}</select>
            </label>
            <label class="ops-field">
              <span>Entdeckungsdatum</span>
              <input name="entdeckt_am" type="date" value="${today}" />
            </label>
            <label class="ops-field">
              <span>Fällig bis</span>
              <input name="faellig_am" type="date" />
            </label>
            <label class="ops-field ops-field--full">
              <span>Betroffene Maschine (optional)</span>
              <input name="maschine_text" type="text" maxlength="160" placeholder="z. B. Galvanik-Bad 2 / Schleiflinie A" />
            </label>
            <label class="ops-field ops-field--full">
              <span>Beschreibung</span>
              <textarea name="beschreibung" rows="4" placeholder="Fehlerbild, Charge, Auswirkung und erste Beobachtungen…"></textarea>
            </label>
          </div>
          <div class="ops-form-actions">
            <button type="button" data-onclick="toggleQmCreateForm(false)" class="ds-btn-ghost">Abbrechen</button>
            <button type="submit" class="cal-primary-btn">Qualitätsfall anlegen</button>
          </div>
        </form>
      </div>
    `;
  }

  function renderDetailHtml() {
    if (!qmDetail?.fall) return '';
    const f = qmDetail.fall;
    const massnahmen = Array.isArray(qmDetail.massnahmen) ? qmDetail.massnahmen : [];
    const verlauf = Array.isArray(qmDetail.verlauf) ? qmDetail.verlauf : [];
    const dateien = Array.isArray(qmDetail.dateien) ? qmDetail.dateien : [];
    const isBoss = currentUser?.rolle === 'vorgesetzter';
    const nextStates = (QM_TRANSITIONS[f.status] || []).filter(s => s !== 'abgeschlossen' || isBoss);
    const empOptions = (Array.isArray(allMitarbeiter) ? allMitarbeiter : [])
      .map(m => `<option value="${Number(m.id)}">${escapeHtml(`${m.vorname} ${m.nachname}`)}</option>`)
      .join('');

    return `
      <div class="ops-card">
        <div class="ops-card-head">
          <div>
            <div class="ops-badges-row">
              <span class="ops-code">${escapeHtml(f.vorgangsnummer)}</span>
              <span class="ops-badge ${statusBadgeClass(f.status)}">${escapeHtml(QM_STATUS_LABELS[f.status] || f.status)}</span>
              <span class="ops-badge ${severityBadgeClass(f.schweregrad)}">${escapeHtml(QM_SCHWERE_LABELS[f.schweregrad] || f.schweregrad)}</span>
              <span class="ops-badge is-neutral">${escapeHtml(QM_KATEGORIE_LABELS[f.kategorie] || f.kategorie)}</span>
            </div>
            <h3 class="ops-card-title" style="margin-top:8px;">${escapeHtml(f.titel)}</h3>
            <p class="ops-card-sub">
              ${escapeHtml(f.abteilung_name || 'Ohne Abteilung')}
              · Gemeldet von ${escapeHtml(f.ersteller_name || '–')}
              · Entdeckt am ${formatDateDe(f.entdeckt_am)}
              ${f.faellig_am ? `· Fällig ${formatDateDe(f.faellig_am)}` : ''}
            </p>
          </div>
          <div class="ops-header-actions ops-no-print">
            <button type="button" data-onclick="printCurrentOpsView()" class="ds-btn-ghost">⎙ 8D-Bericht drucken</button>
            <button type="button" data-onclick="closeQmDetail()" class="ds-btn-ghost">← Zur Übersicht</button>
          </div>
        </div>

        ${f.beschreibung ? `<div class="ops-desc">${escapeHtml(f.beschreibung).replace(/\n/g, '<br/>')}</div>` : ''}
        ${f.maschine_text ? `<div class="ops-meta-line"><strong>Maschine / Anlage:</strong> ${escapeHtml(f.maschine_text)}</div>` : ''}

        ${nextStates.length > 0 ? `
          <div class="ops-status-bar ops-no-print">
            <span class="ops-meta-label">Status wechseln:</span>
            ${nextStates.map(s => `<button type="button" data-onclick="changeQmStatus(${Number(f.id)}, '${s}')" class="ds-btn-ghost">${escapeHtml(QM_STATUS_LABELS[s] || s)}</button>`).join('')}
          </div>
        ` : ''}

        ${isBoss && f.status === 'zur_kontrolle' ? `
          <div class="ops-field ops-no-print" style="margin-top:10px;">
            <span>Abschlussdokumentation (optional beim Abschließen)</span>
            <textarea id="qmAbschlussDoku" rows="2" placeholder="Wirksamkeitsprüfung / Freigabehinweis…"></textarea>
          </div>
        ` : ''}

        ${f.abschluss_doku ? `<div class="ops-meta-line"><strong>Abschlussdokumentation:</strong> ${escapeHtml(f.abschluss_doku)}</div>` : ''}

        <div class="ops-section">
          <h4 class="ops-section-title">Ursachenanalyse (5-Why / 8D) &amp; Wirksamkeitsprüfung</h4>
          <form class="ops-form" data-onsubmit="saveQmIsoDetails(${Number(f.id)}, event)">
            <div class="ops-form-grid">
              <label class="ops-field ops-field--full">
                <span>Fehlerursache (5-Why / Ishikawa)</span>
                <textarea name="ursachenanalyse" rows="2" placeholder="1. Warum ist der Fehler aufgetreten? …">${escapeHtml(f.ursachenanalyse || '')}</textarea>
              </label>
              <label class="ops-field">
                <span>Wirksamkeitsprüfung</span>
                <select name="wirksamkeitspruefung">
                  <option value="ausstehend" ${(f.wirksamkeitspruefung || 'ausstehend') === 'ausstehend' ? 'selected' : ''}>Ausstehend</option>
                  <option value="wirksam" ${f.wirksamkeitspruefung === 'wirksam' ? 'selected' : ''}>Wirksam bestätigt</option>
                  <option value="unwirksam" ${f.wirksamkeitspruefung === 'unwirksam' ? 'selected' : ''}>Unwirksam (Nachbesserung)</option>
                </select>
              </label>
              <label class="ops-field">
                <span>Prüfkommentar</span>
                <input name="wirksamkeit_kommentar" type="text" maxlength="1000" value="${escapeHtml(f.wirksamkeit_kommentar || '')}" placeholder="z. B. Nachprüfung nach 3 Chargen i. O." />
              </label>
            </div>
            <div class="ops-form-actions ops-no-print" style="margin-top:8px;">
              <button type="submit" class="ds-btn-ghost">ISO-9001 Angaben speichern</button>
            </div>
          </form>
        </div>

        <div class="ops-section">
          <h4 class="ops-section-title">Korrektur- &amp; Vorbeugemaßnahmen (${massnahmen.length})</h4>
          <div class="ops-list">
            ${massnahmen.length === 0 ? '<div class="ops-empty-sm">Noch keine Maßnahmen hinterlegt.</div>' : massnahmen.map(m => `
              <div class="ops-list-item">
                <div>
                  <div class="ops-item-title">
                    <span class="ops-badge ${m.typ === 'vorbeuge' ? 'is-accent' : 'is-neutral'}">${m.typ === 'vorbeuge' ? 'Vorbeuge' : 'Korrektur'}</span>
                    ${escapeHtml(m.beschreibung)}
                  </div>
                  <div class="ops-item-meta">
                    Status: ${escapeHtml(m.status)}
                    ${m.verantwortlich_name ? `· ${escapeHtml(m.verantwortlich_name)}` : ''}
                    ${m.faellig_am ? `· Fällig ${formatDateDe(m.faellig_am)}` : ''}
                    ${m.aufgabe_id ? `· Verknüpft mit Aufgabe #${Number(m.aufgabe_id)}` : ''}
                  </div>
                </div>
                <div class="ops-item-actions ops-no-print">
                  <select class="ops-select-sm" data-onchange="updateQmMassnahmeStatus(${Number(m.id)}, this.value, ${Number(f.id)})">
                    <option value="offen" ${m.status === 'offen' ? 'selected' : ''}>Offen</option>
                    <option value="in_bearbeitung" ${m.status === 'in_bearbeitung' ? 'selected' : ''}>In Bearbeitung</option>
                    <option value="abgeschlossen" ${m.status === 'abgeschlossen' ? 'selected' : ''}>Abgeschlossen</option>
                  </select>
                  ${!m.aufgabe_id ? `<button type="button" data-onclick="createTaskFromQmMassnahme(${Number(m.id)}, ${Number(f.id)})" class="ds-btn-ghost">→ Aufgabe erstellen</button>` : ''}
                </div>
              </div>
            `).join('')}
          </div>
          <form class="ops-inline-form ops-no-print" data-onsubmit="submitQmMassnahme(${Number(f.id)}, event)">
            <select name="typ" class="ops-select-sm">
              <option value="korrektur">Korrekturmaßnahme</option>
              <option value="vorbeuge">Vorbeugemaßnahme</option>
            </select>
            <input name="beschreibung" type="text" maxlength="500" placeholder="Neue Maßnahme…" required />
            <select name="verantwortlich_id"><option value="">Verantwortlicher…</option>${empOptions}</select>
            <input name="faellig_am" type="date" />
            <button type="submit" class="cal-primary-btn">Hinzufügen</button>
          </form>
        </div>

        <div class="ops-section">
          <h4 class="ops-section-title">Verknüpfte Qualitätsfälle (${Array.isArray(qmDetail.verknuepfungen) ? qmDetail.verknuepfungen.length : 0})</h4>
          <div class="ops-list">
            ${(!Array.isArray(qmDetail.verknuepfungen) || qmDetail.verknuepfungen.length === 0) ? '<div class="ops-empty-sm">Keine verknüpften Fälle vorhanden.</div>' : qmDetail.verknuepfungen.map(v => `
              <div class="ops-list-item">
                <div>
                  <span class="ops-code">${escapeHtml(v.vorgangsnummer)}</span>
                  <strong style="margin-left:6px;">${escapeHtml(v.titel)}</strong>
                  <span class="ops-badge ${statusBadgeClass(v.status)}" style="margin-left:6px;">${escapeHtml(QM_STATUS_LABELS[v.status] || v.status)}</span>
                </div>
                <div class="ops-item-actions ops-no-print">
                  <button type="button" data-onclick="openQmDetail(${Number(v.id)})" class="ds-btn-ghost">Öffnen</button>
                  <button type="button" data-onclick="removeQmLink(${Number(f.id)}, ${Number(v.id)})" class="ds-btn-ghost" title="Verknüpfung entfernen">✕</button>
                </div>
              </div>
            `).join('')}
          </div>
          <form class="ops-inline-form ops-no-print" data-onsubmit="addQmLink(${Number(f.id)}, event)">
            <input name="vorgangsnummer" type="text" maxlength="40" placeholder="Vorgangsnummer verknüpfen (z. B. QM-2026-0002)" required />
            <button type="submit" class="ds-btn-ghost">Verknüpfen</button>
          </form>
        </div>

        <div class="ops-section">
          <div class="ops-section-head">
            <h4 class="ops-section-title">Dateien & Bilder (${dateien.length})</h4>
            <label class="ds-btn-ghost" style="cursor:pointer;">
              + Datei hochladen
              <input type="file" style="display:none;" data-onchange="uploadQmFile(${Number(f.id)}, this)" />
            </label>
          </div>
          <div class="ops-list">
            ${dateien.length === 0 ? '<div class="ops-empty-sm">Keine Dateien angehängt.</div>' : dateien.map(d => `
              <div class="ops-list-item">
                <div>
                  <div class="ops-item-title">${escapeHtml(d.dateiname)}</div>
                  <div class="ops-item-meta">${formatBytes(d.groesse_bytes)} · ${escapeHtml(d.hochgeladen_von_name || '–')} · ${formatDateTimeDe(d.erstellt_am)}</div>
                </div>
                <button type="button" data-onclick="downloadQmFile(${Number(d.id)}, '${escapeHtml(d.dateiname).replace(/'/g, '')}')" class="ds-btn-ghost">↓ Download</button>
              </div>
            `).join('')}
          </div>
        </div>

        <div class="ops-section">
          <h4 class="ops-section-title">Verlauf & Kommentare (${verlauf.length})</h4>
          <form class="ops-inline-form" data-onsubmit="submitQmComment(${Number(f.id)}, event)">
            <input id="qmCommentInput" type="text" maxlength="2000" placeholder="Kommentar hinzufügen…" />
            <button type="submit" class="ds-btn-ghost">Senden</button>
          </form>
          <div class="ops-list" style="margin-top:8px;">
            ${verlauf.map(v => `
              <div class="ops-timeline-item">
                <div class="ops-timeline-meta">
                  <strong>${escapeHtml(v.autor_name || 'System')}</strong>
                  · ${formatDateTimeDe(v.erstellt_am)}
                  · <span class="ops-badge is-neutral">${escapeHtml(v.typ)}</span>
                </div>
                <div class="ops-timeline-text">${escapeHtml(v.nachricht || '')}</div>
              </div>
            `).join('')}
          </div>
        </div>
      </div>
    `;
  }

  function renderQualitaetView() {
    const root = document.getElementById('qmWorkspace');
    if (!root) return;

    if (qmCreateOpen) {
      root.innerHTML = renderCreateFormHtml();
      return;
    }
    if (qmDetail) {
      root.innerHTML = renderDetailHtml();
      return;
    }

    const s = qmStats || { gesamt: 0, offen: 0, kritisch: 0, abgeschlossen: 0, zur_kontrolle: 0, ueberfaellig: 0 };
    const abtOptions = (Array.isArray(allAbteilungen) ? allAbteilungen : [])
      .map(a => `<option value="${Number(a.id)}" ${String(qmFilters.abteilung_id) === String(a.id) ? 'selected' : ''}>${escapeHtml(a.name)}</option>`)
      .join('');
    const katOptions = Object.entries(QM_KATEGORIE_LABELS)
      .map(([k, v]) => `<option value="${k}" ${qmFilters.kategorie === k ? 'selected' : ''}>${escapeHtml(v)}</option>`)
      .join('');
    const statusOptions = Object.entries(QM_STATUS_LABELS)
      .map(([k, v]) => `<option value="${k}" ${qmFilters.status === k ? 'selected' : ''}>${escapeHtml(v)}</option>`)
      .join('');

    root.innerHTML = `
      <div class="ops-header-row">
        <div>
          <h2 class="ops-title">Qualitätsmanagement</h2>
          <p class="ops-subtitle">Fehlerberichte, Korrekturmaßnahmen & Verfolgung nach ISO 9001.</p>
        </div>
        <div class="ops-header-actions">
          <button type="button" data-onclick="loadQualitaetData()" class="ds-btn-ghost">↻ Aktualisieren</button>
          <button type="button" data-onclick="toggleQmCreateForm(true)" class="cal-primary-btn">+ Qualitätsfall melden</button>
        </div>
      </div>

      <div class="ops-kpi-grid">
        <div class="ops-kpi-card"><div class="ops-kpi-label">Offen</div><div class="ops-kpi-val">${Number(s.offen || 0)}</div></div>
        <div class="ops-kpi-card is-danger"><div class="ops-kpi-label">Kritisch</div><div class="ops-kpi-val">${Number(s.kritisch || 0)}</div></div>
        <div class="ops-kpi-card is-warning"><div class="ops-kpi-label">Zur Kontrolle</div><div class="ops-kpi-val">${Number(s.zur_kontrolle || 0)}</div></div>
        <div class="ops-kpi-card"><div class="ops-kpi-label">Überfällig</div><div class="ops-kpi-val">${Number(s.ueberfaellig || 0)}</div></div>
        <div class="ops-kpi-card is-success"><div class="ops-kpi-label">Abgeschlossen</div><div class="ops-kpi-val">${Number(s.abgeschlossen || 0)}</div></div>
      </div>

      <div class="ops-card">
        <div class="ops-toolbar">
          <input type="search" class="ops-search" placeholder="Suche nach Nummer, Titel, Maschine…" value="${escapeHtml(qmFilters.suche)}" data-oninput="onQmFilterChange('suche', this.value)" />
          <select class="ops-select-sm" data-onchange="onQmFilterChange('status', this.value)">
            <option value="alle" ${qmFilters.status === 'alle' ? 'selected' : ''}>Alle Status</option>
            <option value="offen" ${qmFilters.status === 'offen' ? 'selected' : ''}>Nur Offene</option>
            ${statusOptions}
          </select>
          <select class="ops-select-sm" data-onchange="onQmFilterChange('kategorie', this.value)">
            <option value="alle">Alle Kategorien</option>
            ${katOptions}
          </select>
          <select class="ops-select-sm" data-onchange="onQmFilterChange('schweregrad', this.value)">
            <option value="alle" ${qmFilters.schweregrad === 'alle' ? 'selected' : ''}>Alle Schweregrade</option>
            <option value="kritisch" ${qmFilters.schweregrad === 'kritisch' ? 'selected' : ''}>Kritisch</option>
            <option value="hoch" ${qmFilters.schweregrad === 'hoch' ? 'selected' : ''}>Hoch</option>
            <option value="mittel" ${qmFilters.schweregrad === 'mittel' ? 'selected' : ''}>Mittel</option>
            <option value="niedrig" ${qmFilters.schweregrad === 'niedrig' ? 'selected' : ''}>Niedrig</option>
          </select>
          ${currentUser?.rolle === 'vorgesetzter' ? `<select class="ops-select-sm" data-onchange="onQmFilterChange('abteilung_id', this.value)"><option value="alle">Alle Abteilungen</option>${abtOptions}</select>` : ''}
        </div>

        ${qmError ? `<div class="ops-error">${escapeHtml(qmError)}</div>` : ''}
        ${qmLoading ? '<div class="ops-empty">Qualitätsfälle werden geladen…</div>' : qmCases.length === 0 ? '<div class="ops-empty">Keine Qualitätsfälle für diese Auswahl vorhanden.</div>' : `
          <div class="ops-table-wrap">
            <table class="ops-table">
              <thead>
                <tr>
                  <th>Vorgang</th>
                  <th>Titel</th>
                  <th>Kategorie</th>
                  <th>Abteilung</th>
                  <th>Schwere</th>
                  <th>Status</th>
                  <th>Maßnahmen</th>
                  <th>Fällig</th>
                </tr>
              </thead>
              <tbody>
                ${qmCases.map(f => `
                  <tr class="ops-row-click" data-onclick="openQmDetail(${Number(f.id)})">
                    <td><span class="ops-code">${escapeHtml(f.vorgangsnummer)}</span></td>
                    <td><strong>${escapeHtml(f.titel)}</strong></td>
                    <td>${escapeHtml(QM_KATEGORIE_LABELS[f.kategorie] || f.kategorie)}</td>
                    <td>${escapeHtml(f.abteilung_name || '–')}</td>
                    <td><span class="ops-badge ${severityBadgeClass(f.schweregrad)}">${escapeHtml(QM_SCHWERE_LABELS[f.schweregrad] || f.schweregrad)}</span></td>
                    <td><span class="ops-badge ${statusBadgeClass(f.status)}">${escapeHtml(QM_STATUS_LABELS[f.status] || f.status)}</span></td>
                    <td>${Number(f.massnahmen_erledigt || 0)}/${Number(f.massnahmen_gesamt || 0)}</td>
                    <td>${formatDateDe(f.faellig_am)}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        `}
      </div>
    `;
  }

  async function saveQmIsoDetails(fallId, event) {
    if (event) event.preventDefault();
    const form = event?.target;
    if (!form) return;
    try {
      await apiFetch(`/api/qualitaet/faelle/${fallId}`, {
        method: 'PATCH',
        body: JSON.stringify({
          ursachenanalyse: form.ursachenanalyse.value.trim(),
          wirksamkeitspruefung: form.wirksamkeitspruefung.value,
          wirksamkeit_kommentar: form.wirksamkeit_kommentar.value.trim()
        })
      });
      showToast('ISO-9001 Angaben gespeichert.');
      await openQmDetail(fallId);
    } catch (err) {
      showToast(err.message || 'Speichern fehlgeschlagen', true);
    }
  }

  window.loadQualitaetData = loadQualitaetData;
  window.saveQmIsoDetails = saveQmIsoDetails;
  window.renderQualitaetView = renderQualitaetView;
  window.openQmDetail = openQmDetail;
  window.closeQmDetail = closeQmDetail;
  window.toggleQmCreateForm = toggleQmCreateForm;
  window.onQmFilterChange = onQmFilterChange;
  window.submitQmCreate = submitQmCreate;
  window.changeQmStatus = changeQmStatus;
  window.submitQmComment = submitQmComment;
  window.submitQmMassnahme = submitQmMassnahme;
  window.updateQmMassnahmeStatus = updateQmMassnahmeStatus;
  window.createTaskFromQmMassnahme = createTaskFromQmMassnahme;
  window.uploadQmFile = uploadQmFile;
  window.downloadQmFile = downloadQmFile;
  window.addQmLink = addQmLink;
  window.removeQmLink = removeQmLink;
})();
