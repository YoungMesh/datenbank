(() => {
  const STATUS_LABELS = {
    entwurf: 'Entwurf',
    eingereicht: 'Eingereicht',
    in_pruefung: 'In Prüfung',
    genehmigt: 'Genehmigt',
    abgelehnt: 'Abgelehnt',
    bestellt: 'Bestellt',
    erhalten: 'Erhalten',
    abgeschlossen: 'Abgeschlossen'
  };

  let matList = [];
  let matDetail = null;
  let matCreateOpen = false;
  let matEditOpen = false;
  let matAnsicht = 'alle';
  let matAbteilungId = 'alle';
  let matProjektId = 'alle';
  let matSuche = '';
  let matLoading = false;
  let matError = '';

  function fmtDate(val) {
    if (!val) return '–';
    const d = new Date(String(val).slice(0, 10) + 'T12:00:00');
    return Number.isNaN(d.getTime()) ? String(val).slice(0, 10) : d.toLocaleDateString('de-DE');
  }

  function fmtCurrency(val) {
    if (val === null || val === undefined || val === '') return '–';
    const n = Number(val);
    if (!Number.isFinite(n)) return '–';
    return n.toLocaleString('de-DE', { style: 'currency', currency: 'EUR' });
  }

  function statusClass(s) {
    if (s === 'genehmigt' || s === 'erhalten' || s === 'abgeschlossen') return 'is-success';
    if (s === 'abgelehnt') return 'is-danger';
    if (s === 'eingereicht' || s === 'in_pruefung') return 'is-warning';
    return 'is-neutral';
  }

  function updateMaterialBadge() {
    const el = document.getElementById('navMaterialCount');
    if (!el) return;
    const isBoss = currentUser?.rolle === 'vorgesetzter';
    const cnt = isBoss
      ? matList.filter(m => m.status === 'eingereicht' || m.status === 'in_pruefung').length
      : matList.filter(m => m.status !== 'abgeschlossen' && m.status !== 'abgelehnt').length;
    el.textContent = cnt;
    el.classList.toggle('has-open', cnt > 0);
    el.classList.toggle('is-zero', cnt === 0);
  }

  async function loadMaterialData({ silent = false } = {}) {
    if (!currentUser) return;
    if (!silent) { matLoading = true; matError = ''; renderMaterialView(); }
    try {
      const qs = new URLSearchParams();
      if (matAnsicht) qs.set('ansicht', matAnsicht);
      if (matAbteilungId && matAbteilungId !== 'alle') qs.set('abteilung_id', matAbteilungId);
      if (matProjektId && matProjektId !== 'alle') qs.set('projekt_id', matProjektId);
      if (matSuche.trim()) qs.set('suche', matSuche.trim());
      const rows = await apiFetch(`/api/material/anforderungen?${qs.toString()}`);
      matList = Array.isArray(rows) ? rows : [];
      matError = '';
      updateMaterialBadge();
    } catch (err) {
      matError = err.message || 'Materialanforderungen konnten nicht geladen werden';
    } finally {
      matLoading = false;
      renderMaterialView();
    }
  }

  function setMaterialFilter(ansicht) {
    matAnsicht = ansicht || 'alle';
    loadMaterialData({ silent: true });
  }

  function onMaterialDeptFilter(val) {
    matAbteilungId = val || 'alle';
    loadMaterialData({ silent: true });
  }

  function onMaterialProjFilter(val) {
    matProjektId = val || 'alle';
    loadMaterialData({ silent: true });
  }

  function toggleMaterialEdit(open) {
    matEditOpen = typeof open === 'boolean' ? open : !matEditOpen;
    renderMaterialView();
  }

  async function submitMaterialEdit(id, event) {
    if (event) event.preventDefault();
    const form = event?.target;
    if (!form) return;
    const rows = Array.from(form.querySelectorAll('.mat-pos-row')).map(r => ({
      bezeichnung: r.querySelector('[name="pos_bez"]').value.trim(),
      artikelnummer: r.querySelector('[name="pos_artnr"]').value.trim(),
      menge: Number(r.querySelector('[name="pos_menge"]').value),
      einheit: r.querySelector('[name="pos_einheit"]').value.trim() || 'Stück',
      einzelpreis_geschaetzt: r.querySelector('[name="pos_preis"]').value
    }));
    try {
      await apiFetch(`/api/material/anforderungen/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          titel: form.titel.value.trim(),
          begruendung: form.begruendung.value.trim(),
          benoetigt_bis: form.benoetigt_bis.value || null,
          prioritaet: form.prioritaet.value,
          lieferant_vorschlag: form.lieferant_vorschlag.value.trim(),
          projekt_id: form.projekt_id?.value || null,
          positionen: rows
        })
      });
      matEditOpen = false;
      showToast('Änderungen gespeichert.');
      await Promise.all([loadMaterialData({ silent: true }), openMaterialDetail(id)]);
    } catch (err) {
      showToast(err.message || 'Speichern fehlgeschlagen', true);
    }
  }

  function onMaterialSearch(val) {
    matSuche = val || '';
    loadMaterialData({ silent: true });
  }

  function toggleMaterialCreate(open) {
    matCreateOpen = typeof open === 'boolean' ? open : !matCreateOpen;
    if (matCreateOpen) matDetail = null;
    renderMaterialView();
  }

  function addMaterialPosRow() {
    const wrap = document.getElementById('matPosList');
    if (!wrap) return;
    const row = document.createElement('div');
    row.className = 'ops-inline-form mat-pos-row';
    row.innerHTML = `
      <input name="pos_bez" type="text" required placeholder="Artikelbezeichnung *" />
      <input name="pos_artnr" type="text" placeholder="Art.-Nr." style="max-width:120px;" />
      <input name="pos_menge" type="number" step="0.01" min="0.01" required value="1" style="width:90px;" />
      <input name="pos_einheit" type="text" value="Stück" style="width:90px;" />
      <input name="pos_preis" type="number" step="0.01" min="0" placeholder="EUR/Einh." style="width:105px;" />
    `;
    wrap.appendChild(row);
  }

  async function submitMaterialCreate(event) {
    if (event) event.preventDefault();
    const form = event?.target;
    if (!form) return;
    const rows = Array.from(form.querySelectorAll('.mat-pos-row')).map(r => ({
      bezeichnung: r.querySelector('[name="pos_bez"]').value.trim(),
      artikelnummer: r.querySelector('[name="pos_artnr"]').value.trim(),
      menge: Number(r.querySelector('[name="pos_menge"]').value),
      einheit: r.querySelector('[name="pos_einheit"]').value.trim() || 'Stück',
      einzelpreis_geschaetzt: r.querySelector('[name="pos_preis"]').value
    }));
    const einreichen = event.submitter?.value === 'einreichen';
    try {
      const created = await apiFetch('/api/material/anforderungen', {
        method: 'POST',
        body: JSON.stringify({
          titel: form.titel.value.trim(),
          begruendung: form.begruendung.value.trim(),
          benoetigt_bis: form.benoetigt_bis.value || null,
          prioritaet: form.prioritaet.value,
          lieferant_vorschlag: form.lieferant_vorschlag.value.trim(),
          positionen: rows,
          einreichen
        })
      });
      matCreateOpen = false;
      showToast(`Anforderung ${created.vorgangsnummer} gespeichert.`);
      await loadMaterialData({ silent: true });
      await openMaterialDetail(created.id);
    } catch (err) {
      showToast(err.message || 'Anforderung fehlgeschlagen', true);
    }
  }

  async function openMaterialDetail(id) {
    matCreateOpen = false;
    matEditOpen = false;
    try {
      matDetail = await apiFetch(`/api/material/anforderungen/${Number(id)}`);
      renderMaterialView();
    } catch (err) {
      showToast(err.message || 'Details konnten nicht geladen werden', true);
    }
  }

  function closeMaterialDetail() {
    matDetail = null;
    matEditOpen = false;
    renderMaterialView();
  }

  async function changeMaterialStatus(id, status) {
    const kEl = document.getElementById('matStatusComment');
    try {
      await apiFetch(`/api/material/anforderungen/${id}/status`, {
        method: 'POST',
        body: JSON.stringify({ status, kommentar: kEl ? kEl.value.trim() : '' })
      });
      showToast(`Status geändert: ${STATUS_LABELS[status] || status}`);
      await Promise.all([loadMaterialData({ silent: true }), openMaterialDetail(id)]);
    } catch (err) {
      showToast(err.message || 'Statuswechsel fehlgeschlagen', true);
    }
  }

  async function submitMaterialComment(id, event) {
    if (event) event.preventDefault();
    const el = document.getElementById('matCommentInput');
    const nachricht = el ? el.value.trim() : '';
    if (!nachricht) return;
    try {
      await apiFetch(`/api/material/anforderungen/${id}/kommentare`, {
        method: 'POST',
        body: JSON.stringify({ nachricht, typ: 'rueckfrage' })
      });
      if (el) el.value = '';
      await openMaterialDetail(id);
    } catch (err) {
      showToast(err.message || 'Kommentar fehlgeschlagen', true);
    }
  }

  async function createTaskFromMaterial(id) {
    try {
      const res = await apiFetch(`/api/material/anforderungen/${id}/aufgabe`, { method: 'POST' });
      showToast(`Beschaffungsaufgabe #${res.aufgabe_id} angelegt.`);
      if (typeof loadTasks === 'function') loadTasks({ silent: true });
      await openMaterialDetail(id);
    } catch (err) {
      showToast(err.message || 'Aufgabe fehlgeschlagen', true);
    }
  }

  function renderCreateHtml() {
    return `
      <div class="ops-card">
        <div class="ops-card-head">
          <h3 class="ops-card-title">Neue Materialanforderung</h3>
          <button type="button" data-onclick="toggleMaterialCreate(false)" class="ds-btn-ghost">Abbrechen</button>
        </div>
        <form data-onsubmit="submitMaterialCreate(event)">
          <div class="ops-form-grid">
            <label class="ops-field ops-field--full"><span>Titel / Kurzbeschreibung *</span><input name="titel" required maxlength="200" placeholder="z. B. Schutzhandschuhe &amp; Polierpaste Galvanik" /></label>
            <label class="ops-field"><span>Benötigt bis</span><input name="benoetigt_bis" type="date" /></label>
            <label class="ops-field"><span>Priorität</span>
              <select name="prioritaet"><option value="niedrig">Niedrig</option><option value="mittel" selected>Mittel</option><option value="hoch">Hoch</option></select>
            </label>
            <label class="ops-field ops-field--full"><span>Lieferantenvorschlag (optional)</span><input name="lieferant_vorschlag" maxlength="160" /></label>
            <label class="ops-field ops-field--full"><span>Begründung</span><textarea name="begruendung" rows="2" placeholder="Verwendungszweck / Dringlichkeit…"></textarea></label>
          </div>
          <div class="ops-section">
            <div class="ops-section-head">
              <h4 class="ops-section-title">Artikelpositionen</h4>
              <button type="button" data-onclick="addMaterialPosRow()" class="ds-btn-ghost">+ Position</button>
            </div>
            <div id="matPosList" class="ops-list">
              <div class="ops-inline-form mat-pos-row">
                <input name="pos_bez" type="text" required placeholder="Artikelbezeichnung *" />
                <input name="pos_artnr" type="text" placeholder="Art.-Nr." style="max-width:120px;" />
                <input name="pos_menge" type="number" step="0.01" min="0.01" required value="1" style="width:90px;" />
                <input name="pos_einheit" type="text" value="Stück" style="width:90px;" />
                <input name="pos_preis" type="number" step="0.01" min="0" placeholder="EUR/Einh." style="width:105px;" />
              </div>
            </div>
          </div>
          <div class="ops-form-actions">
            <button type="button" data-onclick="toggleMaterialCreate(false)" class="ds-btn-ghost">Abbrechen</button>
            <button type="submit" value="entwurf" class="ds-btn-ghost">Als Entwurf speichern</button>
            <button type="submit" value="einreichen" class="cal-primary-btn">Direkt einreichen</button>
          </div>
        </form>
      </div>
    `;
  }

  function renderDetailHtml() {
    const a = matDetail.anforderung;
    const pos = matDetail.positionen || [];
    const ver = matDetail.verlauf || [];
    const isBoss = currentUser?.rolle === 'vorgesetzter';
    const actions = [];
    if (a.status === 'entwurf') actions.push(['eingereicht', 'Einreichen']);
    if (isBoss && (a.status === 'eingereicht' || a.status === 'in_pruefung')) {
      actions.push(['in_pruefung', 'In Prüfung']);
      actions.push(['genehmigt', 'Genehmigen']);
      actions.push(['abgelehnt', 'Ablehnen']);
    }
    if (isBoss && a.status === 'genehmigt') actions.push(['bestellt', 'Als bestellt markieren']);
    if (isBoss && a.status === 'bestellt') actions.push(['erhalten', 'Als erhalten markieren']);
    if (isBoss && (a.status === 'erhalten' || a.status === 'bestellt' || a.status === 'genehmigt')) actions.push(['abgeschlossen', 'Abschließen']);

    return `
      <div class="ops-card">
        <div class="ops-card-head">
          <div>
            <div class="ops-badges-row">
              <span class="ops-code">${escapeHtml(a.vorgangsnummer)}</span>
              <span class="ops-badge ${statusClass(a.status)}">${escapeHtml(STATUS_LABELS[a.status] || a.status)}</span>
              ${a.geschaetzte_gesamtkosten !== null ? `<span class="ops-badge is-accent">ca. ${fmtCurrency(a.geschaetzte_gesamtkosten)}</span>` : ''}
            </div>
            <h3 class="ops-card-title" style="margin-top:8px;">${escapeHtml(a.titel)}</h3>
            <p class="ops-card-sub">Von ${escapeHtml(a.ersteller_name)} · ${escapeHtml(a.abteilung_name || '–')} · Benötigt bis: ${fmtDate(a.benoetigt_bis)}${a.lieferant_vorschlag ? ` · Lieferant: ${escapeHtml(a.lieferant_vorschlag)}` : ''}</p>
          </div>
          <div class="ops-header-actions">
            ${((a.status === 'entwurf' || a.status === 'abgelehnt') || (isBoss && (a.status === 'eingereicht' || a.status === 'in_pruefung'))) ? `<button type="button" data-onclick="toggleMaterialEdit(true)" class="ds-btn-ghost">✎ Bearbeiten</button>` : ''}
            ${isBoss && !a.aufgabe_id ? `<button type="button" data-onclick="createTaskFromMaterial(${Number(a.id)})" class="ds-btn-ghost">→ Beschaffungsaufgabe</button>` : ''}
            <button type="button" data-onclick="closeMaterialDetail()" class="ds-btn-ghost">← Übersicht</button>
          </div>
        </div>
        ${matEditOpen ? `
          <form class="ops-section" data-onsubmit="submitMaterialEdit(${Number(a.id)}, event)">
            <h4 class="ops-section-title">Anforderung bearbeiten</h4>
            <div class="ops-form-grid">
              <label class="ops-field ops-field--full"><span>Titel *</span><input name="titel" required maxlength="200" value="${escapeHtml(a.titel)}" /></label>
              <label class="ops-field"><span>Benötigt bis</span><input name="benoetigt_bis" type="date" value="${a.benoetigt_bis ? String(a.benoetigt_bis).slice(0, 10) : ''}" /></label>
              <label class="ops-field"><span>Priorität</span>
                <select name="prioritaet">
                  <option value="niedrig" ${a.prioritaet === 'niedrig' ? 'selected' : ''}>Niedrig</option>
                  <option value="mittel" ${a.prioritaet === 'mittel' ? 'selected' : ''}>Mittel</option>
                  <option value="hoch" ${a.prioritaet === 'hoch' ? 'selected' : ''}>Hoch</option>
                </select>
              </label>
              <label class="ops-field"><span>Projekt (optional)</span>
                <select name="projekt_id">
                  <option value="">Kein Projekt</option>
                  ${(Array.isArray(projects) ? projects : []).map(p => `<option value="${Number(p.id)}" ${Number(a.projekt_id) === Number(p.id) ? 'selected' : ''}>${escapeHtml(p.name)}</option>`).join('')}
                </select>
              </label>
              <label class="ops-field"><span>Lieferantenvorschlag</span><input name="lieferant_vorschlag" maxlength="160" value="${escapeHtml(a.lieferant_vorschlag || '')}" /></label>
              <label class="ops-field ops-field--full"><span>Begründung</span><textarea name="begruendung" rows="2">${escapeHtml(a.begruendung || '')}</textarea></label>
            </div>
            <div class="ops-section">
              <div class="ops-section-head">
                <h4 class="ops-section-title">Positionen</h4>
                <button type="button" data-onclick="addMaterialPosRow()" class="ds-btn-ghost">+ Position</button>
              </div>
              <div id="matPosList" class="ops-list">
                ${pos.map(p => `
                  <div class="ops-inline-form mat-pos-row">
                    <input name="pos_bez" type="text" required value="${escapeHtml(p.bezeichnung)}" placeholder="Artikelbezeichnung *" />
                    <input name="pos_artnr" type="text" value="${escapeHtml(p.artikelnummer || '')}" placeholder="Art.-Nr." style="max-width:120px;" />
                    <input name="pos_menge" type="number" step="0.01" min="0.01" required value="${Number(p.menge)}" style="width:90px;" />
                    <input name="pos_einheit" type="text" value="${escapeHtml(p.einheit)}" style="width:90px;" />
                    <input name="pos_preis" type="number" step="0.01" min="0" value="${p.einzelpreis_geschaetzt !== null && p.einzelpreis_geschaetzt !== undefined ? Number(p.einzelpreis_geschaetzt) : ''}" placeholder="EUR/Einh." style="width:105px;" />
                  </div>
                `).join('')}
              </div>
            </div>
            <div class="ops-form-actions">
              <button type="button" data-onclick="toggleMaterialEdit(false)" class="ds-btn-ghost">Abbrechen</button>
              <button type="submit" class="cal-primary-btn">Änderungen speichern</button>
            </div>
          </form>
        ` : ''}
        ${a.begruendung ? `<div class="ops-desc">${escapeHtml(a.begruendung).replace(/\n/g, '<br/>')}</div>` : ''}
        ${actions.length > 0 ? `
          <div class="ops-status-bar">
            <input id="matStatusComment" type="text" placeholder="Optionaler Kommentar zur Entscheidung…" style="flex:1;min-width:180px;padding:6px 10px;border:1px solid var(--ds-border-strong);border-radius:8px;font-size:13px;" />
            ${actions.map(([s, lbl]) => `<button type="button" data-onclick="changeMaterialStatus(${Number(a.id)}, '${s}')" class="${s === 'genehmigt' ? 'cal-primary-btn' : 'ds-btn-ghost'}">${escapeHtml(lbl)}</button>`).join('')}
          </div>
        ` : ''}
        <div class="ops-section">
          <h4 class="ops-section-title">Positionen (${pos.length})</h4>
          <div class="ops-table-wrap">
            <table class="ops-table">
              <thead><tr><th>Bezeichnung</th><th>Art.-Nr.</th><th>Menge</th><th>Einheit</th><th>Geschätzt/Einh.</th></tr></thead>
              <tbody>
                ${pos.map(p => `<tr><td><strong>${escapeHtml(p.bezeichnung)}</strong></td><td>${escapeHtml(p.artikelnummer || '–')}</td><td>${Number(p.menge)}</td><td>${escapeHtml(p.einheit)}</td><td>${fmtCurrency(p.einzelpreis_geschaetzt)}</td></tr>`).join('')}
              </tbody>
            </table>
          </div>
        </div>
        <div class="ops-section">
          <h4 class="ops-section-title">Rückfragen &amp; Verlauf</h4>
          <form class="ops-inline-form" data-onsubmit="submitMaterialComment(${Number(a.id)}, event)">
            <input id="matCommentInput" type="text" maxlength="1000" placeholder="Rückfrage oder Hinweis senden…" />
            <button type="submit" class="ds-btn-ghost">Senden</button>
          </form>
          <div class="ops-list" style="margin-top:8px;">
            ${ver.map(v => `<div class="ops-timeline-item"><div class="ops-timeline-meta"><strong>${escapeHtml(v.autor_name || 'System')}</strong> · ${escapeHtml(v.typ)}</div><div class="ops-timeline-text">${escapeHtml(v.nachricht || '')}</div></div>`).join('')}
          </div>
        </div>
      </div>
    `;
  }

  function renderMaterialView() {
    const root = document.getElementById('materialWorkspace');
    if (!root) return;
    if (matCreateOpen) { root.innerHTML = renderCreateHtml(); return; }
    if (matDetail) { root.innerHTML = renderDetailHtml(); return; }

    const isBoss = currentUser?.rolle === 'vorgesetzter';
    const abtOpts = (Array.isArray(allAbteilungen) ? allAbteilungen : [])
      .map(a => `<option value="${Number(a.id)}" ${String(matAbteilungId) === String(a.id) ? 'selected' : ''}>${escapeHtml(a.name)}</option>`).join('');
    const projOpts = (Array.isArray(projects) ? projects : [])
      .map(p => `<option value="${Number(p.id)}" ${String(matProjektId) === String(p.id) ? 'selected' : ''}>${escapeHtml(p.name)}</option>`).join('');
    root.innerHTML = `
      <div class="ops-header-row">
        <div>
          <h2 class="ops-title">Material- &amp; Bestellanforderungen</h2>
          <p class="ops-subtitle">Mehrpositionen-Anforderungen mit Genehmigungsworkflow und Rückfragen.</p>
        </div>
        <div class="ops-header-actions">
          <button type="button" data-onclick="loadMaterialData()" class="ds-btn-ghost">↻ Aktualisieren</button>
          <button type="button" data-onclick="toggleMaterialCreate(true)" class="cal-primary-btn">+ Neue Anforderung</button>
        </div>
      </div>

      <div class="ops-card">
        <div class="ops-toolbar">
          <button type="button" class="filter-pill ${matAnsicht === 'alle' ? 'active' : ''}" data-onclick="setMaterialFilter('alle')">Alle</button>
          <button type="button" class="filter-pill ${matAnsicht === 'offen' ? 'active' : ''}" data-onclick="setMaterialFilter('offen')">Offen</button>
          ${isBoss ? `<button type="button" class="filter-pill ${matAnsicht === 'genehmigungen' ? 'active' : ''}" data-onclick="setMaterialFilter('genehmigungen')">Offene Genehmigungen</button>` : ''}
          ${isBoss ? `<button type="button" class="filter-pill ${matAnsicht === 'bestellt' ? 'active' : ''}" data-onclick="setMaterialFilter('bestellt')">Bestellt</button>` : ''}
          <button type="button" class="filter-pill ${matAnsicht === 'abgeschlossen' ? 'active' : ''}" data-onclick="setMaterialFilter('abgeschlossen')">Abgeschlossen</button>
          ${isBoss ? `<select class="ops-select-sm" data-onchange="onMaterialDeptFilter(this.value)"><option value="alle">Alle Abteilungen</option>${abtOpts}</select>` : ''}
          ${projOpts ? `<select class="ops-select-sm" data-onchange="onMaterialProjFilter(this.value)"><option value="alle">Alle Projekte</option>${projOpts}</select>` : ''}
          <input type="search" class="ops-search" placeholder="Suche nach Nummer, Titel, Lieferant…" value="${escapeHtml(matSuche)}" data-oninput="onMaterialSearch(this.value)" />
        </div>
        ${matError ? `<div class="ops-error">${escapeHtml(matError)}</div>` : ''}
        ${matLoading ? '<div class="ops-empty">Lädt…</div>' : matList.length === 0 ? '<div class="ops-empty">Keine Materialanforderungen vorhanden.</div>' : `
          <div class="ops-table-wrap">
            <table class="ops-table">
              <thead><tr><th>Vorgang</th><th>Titel</th><th>Ersteller</th><th>Positionen</th><th>Schätzwert</th><th>Status</th><th>Benötigt bis</th></tr></thead>
              <tbody>
                ${matList.map(m => `
                  <tr class="ops-row-click" data-onclick="openMaterialDetail(${Number(m.id)})">
                    <td><span class="ops-code">${escapeHtml(m.vorgangsnummer)}</span></td>
                    <td><strong>${escapeHtml(m.titel)}</strong></td>
                    <td>${escapeHtml(m.ersteller_name || '–')}</td>
                    <td>${Number(m.positionen_anzahl || 0)}</td>
                    <td>${fmtCurrency(m.geschaetzte_gesamtkosten)}</td>
                    <td><span class="ops-badge ${statusClass(m.status)}">${escapeHtml(STATUS_LABELS[m.status] || m.status)}</span></td>
                    <td>${fmtDate(m.benoetigt_bis)}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        `}
      </div>
    `;
  }

  window.loadMaterialData = loadMaterialData;
  window.renderMaterialView = renderMaterialView;
  window.setMaterialFilter = setMaterialFilter;
  window.onMaterialDeptFilter = onMaterialDeptFilter;
  window.onMaterialProjFilter = onMaterialProjFilter;
  window.toggleMaterialEdit = toggleMaterialEdit;
  window.submitMaterialEdit = submitMaterialEdit;
  window.onMaterialSearch = onMaterialSearch;
  window.toggleMaterialCreate = toggleMaterialCreate;
  window.addMaterialPosRow = addMaterialPosRow;
  window.submitMaterialCreate = submitMaterialCreate;
  window.openMaterialDetail = openMaterialDetail;
  window.closeMaterialDetail = closeMaterialDetail;
  window.changeMaterialStatus = changeMaterialStatus;
  window.submitMaterialComment = submitMaterialComment;
  window.createTaskFromMaterial = createTaskFromMaterial;
})();
