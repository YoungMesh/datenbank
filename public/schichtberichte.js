(() => {
  const SCHICHT_LABELS = { frueh: 'Frühschicht', spaet: 'Spätschicht', nacht: 'Nachtschicht', tag: 'Tagesbericht' };
  const AMPEL_LABELS = { ok: 'Normalbetrieb', hinweis: 'Hinweis', problem: 'Problem / Störung' };
  const KAT_LABELS = {
    information: 'Information',
    problem: 'Problem',
    massnahme: 'Maßnahme',
    offene_arbeit: 'Offene Arbeit',
    uebergabehinweis: 'Übergabehinweis'
  };
  const BEST_LABELS = {
    gelesen: 'Gelesen',
    uebernommen: 'Offene Punkte übernommen',
    rueckfrage: 'Rückfrage erforderlich'
  };

  let sbReports = [];
  let sbDetail = null;
  let sbCarryOver = { bericht: null, eintraege: [] };
  let sbCreateOpen = false;
  let sbLoading = false;
  let sbError = '';
  let sbFilters = { zeitraum: 'woche', schicht: 'alle', abteilung_id: 'alle', suche: '' };

  function fmtDate(val) {
    if (!val) return '–';
    const d = new Date(String(val).slice(0, 10) + 'T12:00:00');
    return Number.isNaN(d.getTime()) ? String(val).slice(0, 10) : d.toLocaleDateString('de-DE');
  }

  function fmtDateTime(val) {
    if (!val) return '–';
    const d = new Date(val);
    return Number.isNaN(d.getTime()) ? String(val) : d.toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short' });
  }

  function ampelBadge(status) {
    if (status === 'problem') return 'is-danger';
    if (status === 'hinweis') return 'is-warning';
    return 'is-success';
  }

  function updateSbBadge() {
    const el = document.getElementById('navSchichtCount');
    if (!el) return;
    const unconfirmed = sbReports.filter(r => !r.von_mir_bestaetigt && Number(r.ersteller_id) !== Number(currentUser?.id)).length;
    el.textContent = unconfirmed;
    el.classList.toggle('has-open', unconfirmed > 0);
    el.classList.toggle('is-zero', unconfirmed === 0);
  }

  async function loadSchichtberichte({ silent = false } = {}) {
    if (!currentUser) return;
    if (!silent) {
      sbLoading = true;
      sbError = '';
      renderSchichtberichteView();
    }
    try {
      const qs = new URLSearchParams();
      if (sbFilters.zeitraum) qs.set('zeitraum', sbFilters.zeitraum);
      if (sbFilters.schicht !== 'alle') qs.set('schicht', sbFilters.schicht);
      if (sbFilters.abteilung_id !== 'alle') qs.set('abteilung_id', sbFilters.abteilung_id);
      if (sbFilters.suche.trim()) qs.set('suche', sbFilters.suche.trim());
      const [list, carry] = await Promise.all([
        apiFetch(`/api/schichtberichte?${qs.toString()}`),
        apiFetch('/api/schichtberichte/uebertrag')
      ]);
      sbReports = Array.isArray(list) ? list : [];
      sbCarryOver = carry && typeof carry === 'object' ? carry : { bericht: null, eintraege: [] };
      sbError = '';
      updateSbBadge();
    } catch (err) {
      sbError = err.message || 'Schichtberichte konnten nicht geladen werden';
    } finally {
      sbLoading = false;
      renderSchichtberichteView();
    }
  }

  function onSbFilterChange(key, value) {
    sbFilters[key] = value;
    loadSchichtberichte({ silent: true });
  }

  function toggleSbCreateForm(open) {
    sbCreateOpen = typeof open === 'boolean' ? open : !sbCreateOpen;
    if (sbCreateOpen) sbDetail = null;
    renderSchichtberichteView();
  }

  async function openSbDetail(id) {
    sbCreateOpen = false;
    try {
      sbDetail = await apiFetch(`/api/schichtberichte/${Number(id)}`);
      renderSchichtberichteView();
    } catch (err) {
      showToast(err.message || 'Bericht konnte nicht geladen werden', true);
    }
  }

  function closeSbDetail() {
    sbDetail = null;
    renderSchichtberichteView();
  }

  async function submitSbCreate(event) {
    if (event) event.preventDefault();
    const form = event?.target;
    if (!form) return;
    const uebertragIds = Array.from(form.querySelectorAll('input[name="uebertrag_id"]:checked')).map(el => Number(el.value));
    const payload = {
      datum: form.datum.value,
      schicht: form.schicht.value,
      ampel_status: form.ampel_status.value,
      abteilung_id: form.abteilung_id ? form.abteilung_id.value : null,
      durchgefuehrte_arbeiten: form.durchgefuehrte_arbeiten.value.trim(),
      besondere_vorkommnisse: form.besondere_vorkommnisse.value.trim(),
      produktionsprobleme: form.produktionsprobleme.value.trim(),
      maschinenprobleme: form.maschinenprobleme.value.trim(),
      qualitaetsprobleme: form.qualitaetsprobleme.value.trim(),
      offene_arbeiten: form.offene_arbeiten.value.trim(),
      hinweise_naechste_schicht: form.hinweise_naechste_schicht.value.trim(),
      uebertrag_ids: uebertragIds
    };
    try {
      const created = await apiFetch('/api/schichtberichte', { method: 'POST', body: JSON.stringify(payload) });
      sbCreateOpen = false;
      showToast('Schichtbericht gespeichert.');
      await loadSchichtberichte({ silent: true });
      await openSbDetail(created.id);
    } catch (err) {
      showToast(err.message || 'Speichern fehlgeschlagen', true);
    }
  }

  function getAuthHeader() {
    const token = typeof getToken === 'function' ? getToken() : sessionStorage.getItem('becker_jwt');
    return token ? { Authorization: `Bearer ${token}` } : {};
  }

  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  }

  async function submitSbEntry(berichtId, event) {
    if (event) event.preventDefault();
    const form = event?.target;
    if (!form) return;
    const payload = {
      kategorie: form.kategorie.value,
      text: form.text.value.trim(),
      top_prioritaet: Boolean(form.top_prioritaet?.checked),
      qm_fall_id: form.qm_fall_id?.value || null,
      maschine_id: form.maschine_id?.value || null
    };
    if (!payload.text) return;
    try {
      await apiFetch(`/api/schichtberichte/${berichtId}/eintraege`, { method: 'POST', body: JSON.stringify(payload) });
      await Promise.all([loadSchichtberichte({ silent: true }), openSbDetail(berichtId)]);
    } catch (err) {
      showToast(err.message || 'Eintrag fehlgeschlagen', true);
    }
  }

  async function uploadSbFile(berichtId, inputEl) {
    const file = inputEl?.files?.[0];
    if (!file) return;
    const fd = new FormData();
    fd.append('datei', file);
    try {
      const res = await fetch(`/api/schichtberichte/${berichtId}/dateien`, {
        method: 'POST',
        headers: getAuthHeader(),
        body: fd
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Upload fehlgeschlagen');
      showToast(`Datei „${data.dateiname}“ angehängt.`);
      await openSbDetail(berichtId);
    } catch (err) {
      showToast(err.message || 'Upload fehlgeschlagen', true);
    } finally {
      if (inputEl) inputEl.value = '';
    }
  }

  async function downloadSbFile(dateiId, dateiname) {
    try {
      const res = await fetch(`/api/schichtberichte/dateien/${dateiId}/download`, { headers: getAuthHeader() });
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

  async function toggleSbEntryDone(eintragId, checked, berichtId) {
    try {
      await apiFetch(`/api/schichtberichte/eintraege/${eintragId}`, {
        method: 'PATCH',
        body: JSON.stringify({ erledigt: Boolean(checked) })
      });
      await Promise.all([loadSchichtberichte({ silent: true }), openSbDetail(berichtId)]);
    } catch (err) {
      showToast(err.message || 'Status fehlgeschlagen', true);
    }
  }

  async function createTaskFromSbEntry(berichtId, eintragId) {
    try {
      const res = await apiFetch(`/api/schichtberichte/${berichtId}/eintraege/${eintragId}/aufgabe`, { method: 'POST' });
      showToast(`Aufgabe #${res.aufgabe_id} für die nächste Schicht erstellt.`);
      if (typeof loadTasks === 'function') loadTasks({ silent: true });
      await openSbDetail(berichtId);
    } catch (err) {
      showToast(err.message || 'Aufgabe konnte nicht erstellt werden', true);
    }
  }

  async function confirmSbHandover(berichtId, status) {
    const commentEl = document.getElementById('sbConfirmComment');
    try {
      await apiFetch(`/api/schichtberichte/${berichtId}/bestaetigen`, {
        method: 'POST',
        body: JSON.stringify({ status, kommentar: commentEl ? commentEl.value.trim() : '' })
      });
      showToast(`Übergabe quittiert: ${BEST_LABELS[status] || status}`);
      await Promise.all([loadSchichtberichte({ silent: true }), openSbDetail(berichtId)]);
    } catch (err) {
      showToast(err.message || 'Quittierung fehlgeschlagen', true);
    }
  }

  function printCurrentOpsView() {
    window.print();
  }

  function renderCreateHtml() {
    const today = new Date().toISOString().slice(0, 10);
    const abtOpts = (Array.isArray(allAbteilungen) ? allAbteilungen : [])
      .map(a => `<option value="${Number(a.id)}" ${Number(currentUser?.abteilung_id) === Number(a.id) ? 'selected' : ''}>${escapeHtml(a.name)}</option>`)
      .join('');
    const carryList = Array.isArray(sbCarryOver?.eintraege) ? sbCarryOver.eintraege : [];

    return `
      <div class="ops-card">
        <div class="ops-card-head">
          <div>
            <h3 class="ops-card-title">Neuen Schichtbericht anlegen</h3>
            <p class="ops-card-sub">Standardisierte Übergabe inkl. expliziter Statuswahl (kein stilles „Alles OK“).</p>
          </div>
          <button type="button" data-onclick="toggleSbCreateForm(false)" class="ds-btn-ghost">Abbrechen</button>
        </div>
        <form data-onsubmit="submitSbCreate(event)">
          <div class="ops-form-grid">
            <label class="ops-field"><span>Datum *</span><input name="datum" type="date" required value="${today}" /></label>
            <label class="ops-field"><span>Schicht *</span>
              <select name="schicht" required>
                <option value="frueh">Frühschicht</option>
                <option value="spaet">Spätschicht</option>
                <option value="nacht">Nachtschicht</option>
                <option value="tag">Tagesbericht (ohne Schicht)</option>
              </select>
            </label>
            <label class="ops-field"><span>Schichtstatus (Ampel) *</span>
              <select name="ampel_status" required>
                <option value="">Bitte explizit wählen…</option>
                <option value="ok">Normalbetrieb (OK)</option>
                <option value="hinweis">Hinweis / Beobachtung</option>
                <option value="problem">Problem / Störung aufgetreten</option>
              </select>
            </label>
            ${currentUser?.rolle === 'vorgesetzter' ? `<label class="ops-field"><span>Abteilung</span><select name="abteilung_id">${abtOpts}</select></label>` : ''}
            <label class="ops-field ops-field--full"><span>Durchgeführte Arbeiten</span><textarea name="durchgefuehrte_arbeiten" rows="2" placeholder="Chargen, Aufträge, Anlagenstatus…"></textarea></label>
            <label class="ops-field ops-field--full"><span>Besondere Vorkommnisse</span><textarea name="besondere_vorkommnisse" rows="2"></textarea></label>
            <label class="ops-field"><span>Produktionsprobleme</span><textarea name="produktionsprobleme" rows="2"></textarea></label>
            <label class="ops-field"><span>Maschinenprobleme</span><textarea name="maschinenprobleme" rows="2"></textarea></label>
            <label class="ops-field"><span>Qualitätsprobleme</span><textarea name="qualitaetsprobleme" rows="2"></textarea></label>
            <label class="ops-field"><span>Offene Arbeiten</span><textarea name="offene_arbeiten" rows="2"></textarea></label>
            <label class="ops-field ops-field--full"><span>Hinweise für die nächste Schicht</span><textarea name="hinweise_naechste_schicht" rows="2" placeholder="Worauf muss die Folgeschicht sofort achten?"></textarea></label>
          </div>
          ${carryList.length > 0 ? `
            <div class="ops-section">
              <h4 class="ops-section-title">Offene Punkte aus der vorherigen Schicht übernehmen (${carryList.length})</h4>
              <div class="ops-list">
                ${carryList.map(e => `
                  <label class="ops-list-item" style="cursor:pointer;">
                    <span style="display:flex;gap:8px;align-items:center;">
                      <input type="checkbox" name="uebertrag_id" value="${Number(e.id)}" checked class="assignee-check" />
                      <span>${e.top_prioritaet ? '<span class="ops-badge is-danger">TOP</span> ' : ''}${escapeHtml(e.text)}</span>
                    </span>
                    <span class="ops-badge is-neutral">${escapeHtml(KAT_LABELS[e.kategorie] || e.kategorie)}</span>
                  </label>
                `).join('')}
              </div>
            </div>
          ` : ''}
          <div class="ops-form-actions">
            <button type="button" data-onclick="toggleSbCreateForm(false)" class="ds-btn-ghost">Abbrechen</button>
            <button type="submit" class="cal-primary-btn">Schichtbericht speichern</button>
          </div>
        </form>
      </div>
    `;
  }

  function renderDetailHtml() {
    const b = sbDetail.bericht;
    const eintraege = Array.isArray(sbDetail.eintraege) ? sbDetail.eintraege : [];
    const best = Array.isArray(sbDetail.bestaetigungen) ? sbDetail.bestaetigungen : [];
    return `
      <div class="ops-card ops-printable">
        <div class="ops-card-head">
          <div>
            <div class="ops-badges-row">
              <span class="ops-code">${fmtDate(b.datum)}</span>
              <span class="ops-badge is-accent">${escapeHtml(SCHICHT_LABELS[b.schicht] || b.schicht)}</span>
              <span class="ops-badge ${ampelBadge(b.ampel_status)}">${escapeHtml(AMPEL_LABELS[b.ampel_status] || b.ampel_status)}</span>
            </div>
            <h3 class="ops-card-title" style="margin-top:8px;">${escapeHtml(b.abteilung_name || 'Abteilung')} – Übergabebericht</h3>
            <p class="ops-card-sub">Erstellt von ${escapeHtml(b.ersteller_name)} · ${fmtDateTime(b.erstellt_am)}</p>
          </div>
          <div class="ops-header-actions ops-no-print">
            <button type="button" data-onclick="printCurrentOpsView()" class="ds-btn-ghost">⎙ Drucken / PDF</button>
            <button type="button" data-onclick="closeSbDetail()" class="ds-btn-ghost">← Übersicht</button>
          </div>
        </div>

        <div class="ops-form-grid">
          ${[
            ['Durchgeführte Arbeiten', b.durchgefuehrte_arbeiten],
            ['Besondere Vorkommnisse', b.besondere_vorkommnisse],
            ['Produktionsprobleme', b.produktionsprobleme],
            ['Maschinenprobleme', b.maschinenprobleme],
            ['Qualitätsprobleme', b.qualitaetsprobleme],
            ['Offene Arbeiten', b.offene_arbeiten],
            ['Hinweise für die nächste Schicht', b.hinweise_naechste_schicht]
          ].filter(([, val]) => val && String(val).trim()).map(([label, val]) => `
            <div class="ops-desc" style="margin-bottom:0;">
              <div class="ops-meta-label" style="margin-bottom:4px;">${escapeHtml(label)}</div>
              <div>${escapeHtml(val).replace(/\n/g, '<br/>')}</div>
            </div>
          `).join('')}
        </div>

        <div class="ops-section">
          <h4 class="ops-section-title">Übergabeeinträge &amp; Fokus-Punkte (${eintraege.length})</h4>
          <div class="ops-list">
            ${eintraege.length === 0 ? '<div class="ops-empty-sm">Noch keine Einzeleinträge erfasst.</div>' : eintraege.map(e => `
              <div class="ops-list-item">
                <label style="display:flex;gap:8px;align-items:flex-start;flex:1;cursor:pointer;">
                  <input type="checkbox" class="assignee-check" ${e.erledigt ? 'checked' : ''} data-onchange="toggleSbEntryDone(${Number(e.id)}, this.checked, ${Number(b.id)})" />
                  <div>
                    <div class="ops-item-title" style="${e.erledigt ? 'text-decoration:line-through;opacity:0.6;' : ''}">
                      ${e.top_prioritaet ? '<span class="ops-badge is-danger">TOP-FOKUS</span> ' : ''}
                      <span class="ops-badge is-neutral">${escapeHtml(KAT_LABELS[e.kategorie] || e.kategorie)}</span>
                      ${escapeHtml(e.text)}
                    </div>
                    <div class="ops-item-meta">
                      ${e.uebernommen_von_id ? '↳ Aus vorheriger Schicht übernommen · ' : ''}
                      ${e.aufgabe_id ? `Aufgabe #${Number(e.aufgabe_id)} · ` : ''}
                      ${e.qm_vorgangsnummer ? `${escapeHtml(e.qm_vorgangsnummer)} · ` : ''}
                      ${e.maschine_name ? `${escapeHtml(e.maschine_name)} · ` : ''}
                      ${escapeHtml(e.erstellt_von_name || '')}
                    </div>
                  </div>
                </label>
                <div class="ops-item-actions ops-no-print">
                  ${!e.aufgabe_id ? `<button type="button" data-onclick="createTaskFromSbEntry(${Number(b.id)}, ${Number(e.id)})" class="ds-btn-ghost">→ Aufgabe</button>` : ''}
                </div>
              </div>
            `).join('')}
          </div>
          <form class="ops-inline-form ops-no-print" data-onsubmit="submitSbEntry(${Number(b.id)}, event)">
            <select name="kategorie">
              ${Object.entries(KAT_LABELS).map(([k, v]) => `<option value="${k}">${escapeHtml(v)}</option>`).join('')}
            </select>
            <input name="text" type="text" maxlength="600" placeholder="Neuen Übergabeeintrag ergänzen…" required />
            <label style="display:inline-flex;align-items:center;gap:4px;font-size:12px;">
              <input type="checkbox" name="top_prioritaet" class="assignee-check" /> Top-Fokus
            </label>
            <button type="submit" class="cal-primary-btn">Hinzufügen</button>
          </form>
        </div>

        <div class="ops-section">
          <div class="ops-section-head">
            <h4 class="ops-section-title">Bilder &amp; Dokumente (${Array.isArray(sbDetail.dateien) ? sbDetail.dateien.length : 0})</h4>
            <label class="ds-btn-ghost ops-no-print" style="cursor:pointer;">
              + Datei anhängen
              <input type="file" style="display:none;" data-onchange="uploadSbFile(${Number(b.id)}, this)" />
            </label>
          </div>
          <div class="ops-list">
            ${(!Array.isArray(sbDetail.dateien) || sbDetail.dateien.length === 0) ? '<div class="ops-empty-sm">Keine Dateien angehängt.</div>' : sbDetail.dateien.map(d => `
              <div class="ops-list-item">
                <div>
                  <div class="ops-item-title">${escapeHtml(d.dateiname)}</div>
                  <div class="ops-item-meta">${formatBytes(d.groesse_bytes)} · ${escapeHtml(d.hochgeladen_von_name || '–')}</div>
                </div>
                <button type="button" data-onclick="downloadSbFile(${Number(d.id)}, '${escapeHtml(d.dateiname).replace(/'/g, '')}')" class="ds-btn-ghost ops-no-print">↓ Download</button>
              </div>
            `).join('')}
          </div>
        </div>

        <div class="ops-section">
          <h4 class="ops-section-title">Quittierung durch Folgeschicht (${best.length})</h4>
          <div class="ops-inline-form ops-no-print" style="margin-bottom:10px;">
            <input id="sbConfirmComment" type="text" maxlength="1000" placeholder="Optionaler Kommentar oder Rückfrage…" />
            <button type="button" data-onclick="confirmSbHandover(${Number(b.id)}, 'gelesen')" class="ds-btn-ghost">Gelesen</button>
            <button type="button" data-onclick="confirmSbHandover(${Number(b.id)}, 'uebernommen')" class="cal-primary-btn">Übernommen</button>
            <button type="button" data-onclick="confirmSbHandover(${Number(b.id)}, 'rueckfrage')" class="ds-btn-ghost">Rückfrage</button>
          </div>
          <div class="ops-list">
            ${best.length === 0 ? '<div class="ops-empty-sm">Noch nicht von der nächsten Schicht bestätigt.</div>' : best.map(x => `
              <div class="ops-timeline-item">
                <div class="ops-timeline-meta"><strong>${escapeHtml(x.mitarbeiter_name)}</strong> · ${fmtDateTime(x.bestaetigt_am)} · <span class="ops-badge ${x.status === 'rueckfrage' ? 'is-warning' : 'is-success'}">${escapeHtml(BEST_LABELS[x.status] || x.status)}</span></div>
                ${x.kommentar ? `<div class="ops-timeline-text">${escapeHtml(x.kommentar)}</div>` : ''}
              </div>
            `).join('')}
          </div>
        </div>
      </div>
    `;
  }

  function renderSchichtberichteView() {
    const root = document.getElementById('schichtWorkspace');
    if (!root) return;
    if (sbCreateOpen) { root.innerHTML = renderCreateHtml(); return; }
    if (sbDetail) { root.innerHTML = renderDetailHtml(); return; }

    const abtOpts = (Array.isArray(allAbteilungen) ? allAbteilungen : [])
      .map(a => `<option value="${Number(a.id)}" ${String(sbFilters.abteilung_id) === String(a.id) ? 'selected' : ''}>${escapeHtml(a.name)}</option>`)
      .join('');
    const carryCount = Array.isArray(sbCarryOver?.eintraege) ? sbCarryOver.eintraege.length : 0;

    root.innerHTML = `
      <div class="ops-header-row">
        <div>
          <h2 class="ops-title">Schichtübergabe &amp; Tagesberichte</h2>
          <p class="ops-subtitle">Lückenlose Übergaben mit Übertrag offener Punkte, Fokus-Markierung &amp; Quittierung.</p>
        </div>
        <div class="ops-header-actions">
          <button type="button" data-onclick="loadSchichtberichte()" class="ds-btn-ghost">↻ Aktualisieren</button>
          <button type="button" data-onclick="toggleSbCreateForm(true)" class="cal-primary-btn">+ Schichtbericht erstellen</button>
        </div>
      </div>

      ${carryCount > 0 ? `
        <div class="ops-card" style="margin-bottom:14px;border-color:rgba(180,83,9,0.35);">
          <div class="ops-badges-row">
            <span class="ops-badge is-warning">Offener Übertrag: ${carryCount} Punkt(e)</span>
            <span class="ops-card-sub" style="margin:0;">Aus dem letzten Schichtbericht können offene Punkte direkt in den neuen Bericht übernommen werden.</span>
          </div>
        </div>
      ` : ''}

      <div class="ops-card">
        <div class="ops-toolbar">
          <input type="search" class="ops-search" placeholder="Berichte durchsuchen…" value="${escapeHtml(sbFilters.suche)}" data-oninput="onSbFilterChange('suche', this.value)" />
          <select class="ops-select-sm" data-onchange="onSbFilterChange('zeitraum', this.value)">
            <option value="tag" ${sbFilters.zeitraum === 'tag' ? 'selected' : ''}>Heute</option>
            <option value="woche" ${sbFilters.zeitraum === 'woche' ? 'selected' : ''}>Letzte 7 Tage</option>
            <option value="alle" ${sbFilters.zeitraum === 'alle' ? 'selected' : ''}>Alle</option>
          </select>
          <select class="ops-select-sm" data-onchange="onSbFilterChange('schicht', this.value)">
            <option value="alle">Alle Schichten</option>
            <option value="frueh" ${sbFilters.schicht === 'frueh' ? 'selected' : ''}>Früh</option>
            <option value="spaet" ${sbFilters.schicht === 'spaet' ? 'selected' : ''}>Spät</option>
            <option value="nacht" ${sbFilters.schicht === 'nacht' ? 'selected' : ''}>Nacht</option>
            <option value="tag" ${sbFilters.schicht === 'tag' ? 'selected' : ''}>Tagesbericht</option>
          </select>
          ${currentUser?.rolle === 'vorgesetzter' ? `<select class="ops-select-sm" data-onchange="onSbFilterChange('abteilung_id', this.value)"><option value="alle">Alle Abteilungen</option>${abtOpts}</select>` : ''}
        </div>
        ${sbError ? `<div class="ops-error">${escapeHtml(sbError)}</div>` : ''}
        ${sbLoading ? '<div class="ops-empty">Schichtberichte werden geladen…</div>' : sbReports.length === 0 ? '<div class="ops-empty">Keine Schichtberichte in diesem Zeitraum gefunden.</div>' : `
          <div class="ops-table-wrap">
            <table class="ops-table">
              <thead>
                <tr><th>Datum</th><th>Schicht</th><th>Abteilung</th><th>Status</th><th>Ersteller</th><th>Offene Punkte</th><th>Bestätigungen</th></tr>
              </thead>
              <tbody>
                ${sbReports.map(r => `
                  <tr class="ops-row-click" data-onclick="openSbDetail(${Number(r.id)})">
                    <td><span class="ops-code">${fmtDate(r.datum)}</span></td>
                    <td>${escapeHtml(SCHICHT_LABELS[r.schicht] || r.schicht)}</td>
                    <td>${escapeHtml(r.abteilung_name || '–')}</td>
                    <td><span class="ops-badge ${ampelBadge(r.ampel_status)}">${escapeHtml(AMPEL_LABELS[r.ampel_status] || r.ampel_status)}</span></td>
                    <td>${escapeHtml(r.ersteller_name || '–')}</td>
                    <td>${Number(r.offene_punkte || 0)}</td>
                    <td>${Number(r.bestaetigungen_anzahl || 0)}${Number(r.rueckfragen_anzahl || 0) > 0 ? ' <span class="ops-badge is-warning">Rückfrage</span>' : ''}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        `}
      </div>
    `;
  }

  window.loadSchichtberichte = loadSchichtberichte;
  window.renderSchichtberichteView = renderSchichtberichteView;
  window.onSbFilterChange = onSbFilterChange;
  window.toggleSbCreateForm = toggleSbCreateForm;
  window.openSbDetail = openSbDetail;
  window.closeSbDetail = closeSbDetail;
  window.submitSbCreate = submitSbCreate;
  window.submitSbEntry = submitSbEntry;
  window.toggleSbEntryDone = toggleSbEntryDone;
  window.createTaskFromSbEntry = createTaskFromSbEntry;
  window.confirmSbHandover = confirmSbHandover;
  window.printCurrentOpsView = printCurrentOpsView;
  window.uploadSbFile = uploadSbFile;
  window.downloadSbFile = downloadSbFile;
})();
