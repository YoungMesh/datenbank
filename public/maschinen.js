(() => {
  const STATUS_LABELS = {
    in_betrieb: 'In Betrieb',
    wartung_erforderlich: 'Wartung erforderlich',
    in_wartung: 'In Wartung',
    ausser_betrieb: 'Außer Betrieb'
  };
  const KRIT_LABELS = { niedrig: 'Niedrig', mittel: 'Mittel', hoch: 'Hoch', kritisch: 'Kritisch' };
  const W_STATUS_LABELS = { offen: 'Offen', in_bearbeitung: 'In Bearbeitung', abgeschlossen: 'Abgeschlossen' };

  let mSubTab = 'maschinen'; // maschinen | wartungen
  let mList = [];
  let mWartungen = [];
  let mDetail = null;
  let mCreateOpen = false;
  let mRepairOpen = false;
  let mLoading = false;
  let mError = '';
  let mSearch = '';

  function fmtDate(val) {
    if (!val) return '–';
    const d = new Date(String(val).slice(0, 10) + 'T12:00:00');
    return Number.isNaN(d.getTime()) ? String(val).slice(0, 10) : d.toLocaleDateString('de-DE');
  }

  function statusClass(s) {
    if (s === 'ausser_betrieb') return 'is-danger';
    if (s === 'wartung_erforderlich' || s === 'in_wartung') return 'is-warning';
    return 'is-success';
  }

  function updateMaschinenBadge() {
    const el = document.getElementById('navMaschinenCount');
    if (!el) return;
    const open = mWartungen.filter(w => w.status !== 'abgeschlossen').length;
    el.textContent = open;
    el.classList.toggle('has-open', open > 0);
    el.classList.toggle('is-zero', open === 0);
  }

  async function loadMaschinenData({ silent = false } = {}) {
    if (!currentUser) return;
    if (!silent) { mLoading = true; mError = ''; renderMaschinenView(); }
    try {
      const qs = mSearch.trim() ? `?suche=${encodeURIComponent(mSearch.trim())}` : '';
      const [machines, orders] = await Promise.all([
        apiFetch(`/api/maschinen${qs}`),
        apiFetch('/api/maschinen/wartungen?status=offen_alle')
      ]);
      mList = Array.isArray(machines) ? machines : [];
      mWartungen = Array.isArray(orders) ? orders : [];
      mError = '';
      updateMaschinenBadge();
    } catch (err) {
      mError = err.message || 'Maschinendaten konnten nicht geladen werden';
    } finally {
      mLoading = false;
      renderMaschinenView();
    }
  }

  function setMaschinenSubTab(tab) {
    mSubTab = tab === 'wartungen' ? 'wartungen' : 'maschinen';
    mDetail = null;
    mCreateOpen = false;
    mRepairOpen = false;
    renderMaschinenView();
  }

  function onMaschinenSearchInput(val) {
    mSearch = val || '';
    loadMaschinenData({ silent: true });
  }

  function toggleMaschineCreate(open) {
    mCreateOpen = typeof open === 'boolean' ? open : !mCreateOpen;
    mRepairOpen = false;
    mDetail = null;
    renderMaschinenView();
  }

  function toggleRepairForm(open) {
    mRepairOpen = typeof open === 'boolean' ? open : !mRepairOpen;
    mCreateOpen = false;
    mDetail = null;
    renderMaschinenView();
  }

  let mQr = null;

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

  async function openMaschineDetail(id) {
    mCreateOpen = false;
    mRepairOpen = false;
    mQr = null;
    try {
      const [detail, qr] = await Promise.all([
        apiFetch(`/api/maschinen/${Number(id)}`),
        apiFetch(`/api/maschinen/${Number(id)}/qr`).catch(() => null)
      ]);
      mDetail = detail;
      mQr = qr;
      renderMaschinenView();
    } catch (err) {
      showToast(err.message || 'Maschinenprofil konnte nicht geladen werden', true);
    }
  }

  async function uploadMaschineDoc(maschineId, inputEl) {
    const file = inputEl?.files?.[0];
    if (!file) return;
    const katEl = document.getElementById('maschineDocKategorie');
    const kat = katEl ? katEl.value : 'sonstige';
    const fd = new FormData();
    fd.append('datei', file);
    try {
      const res = await fetch(`/api/maschinen/${maschineId}/dateien?kategorie=${encodeURIComponent(kat)}`, {
        method: 'POST',
        headers: getAuthHeader(),
        body: fd
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Upload fehlgeschlagen');
      showToast(`Dokument „${data.dateiname}“ hochgeladen.`);
      await openMaschineDetail(maschineId);
    } catch (err) {
      showToast(err.message || 'Upload fehlgeschlagen', true);
    } finally {
      if (inputEl) inputEl.value = '';
    }
  }

  async function downloadMaschineDoc(dateiId, dateiname) {
    try {
      const res = await fetch(`/api/maschinen/dateien/${dateiId}/download`, { headers: getAuthHeader() });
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

  function closeMaschineDetail() {
    mDetail = null;
    mQr = null;
    renderMaschinenView();
  }

  async function submitMaschineCreate(event) {
    if (event) event.preventDefault();
    const f = event?.target;
    if (!f) return;
    try {
      const created = await apiFetch('/api/maschinen', {
        method: 'POST',
        body: JSON.stringify({
          name: f.name.value.trim(),
          kennnummer: f.kennnummer.value.trim(),
          abteilung_id: f.abteilung_id.value || null,
          standort: f.standort.value.trim(),
          hersteller: f.hersteller.value.trim(),
          modell: f.modell.value.trim(),
          seriennummer: f.seriennummer.value.trim(),
          inbetriebnahme: f.inbetriebnahme.value || null,
          kritikalitaet: f.kritikalitaet.value,
          status: f.status.value
        })
      });
      mCreateOpen = false;
      showToast(`Maschine ${created.kennnummer} angelegt.`);
      await loadMaschinenData({ silent: true });
      await openMaschineDetail(created.id);
    } catch (err) {
      showToast(err.message || 'Speichern fehlgeschlagen', true);
    }
  }

  async function submitRepairReport(event) {
    if (event) event.preventDefault();
    const f = event?.target;
    if (!f) return;
    try {
      await apiFetch('/api/maschinen/reparaturmeldung', {
        method: 'POST',
        body: JSON.stringify({
          maschine_id: Number(f.maschine_id.value),
          dringlichkeit: f.dringlichkeit.value,
          beschreibung: f.beschreibung.value.trim(),
          auswirkung: f.auswirkung.value.trim()
        })
      });
      mRepairOpen = false;
      showToast('Reparaturmeldung gespeichert & Vorgesetzte benachrichtigt.');
      await loadMaschinenData({ silent: true });
      mSubTab = 'wartungen';
      renderMaschinenView();
    } catch (err) {
      showToast(err.message || 'Meldung fehlgeschlagen', true);
    }
  }

  async function submitMaintenanceInterval(maschineId, event) {
    if (event) event.preventDefault();
    const f = event?.target;
    if (!f) return;
    try {
      await apiFetch(`/api/maschinen/${maschineId}/intervalle`, {
        method: 'POST',
        body: JSON.stringify({
          titel: f.titel.value.trim(),
          intervall_typ: f.intervall_typ.value,
          intervall_tage: Number(f.intervall_tage?.value || 30),
          naechste_faelligkeit: f.naechste_faelligkeit.value,
          verantwortlich_id: f.verantwortlich_id.value || null
        })
      });
      showToast('Wartungsintervall angelegt.');
      await openMaschineDetail(maschineId);
    } catch (err) {
      showToast(err.message || 'Intervall fehlgeschlagen', true);
    }
  }

  async function updateWartungStatus(auftragId, status, maschineId) {
    const body = { status };
    if (status === 'abgeschlossen') {
      const ergebnisEl = document.getElementById(`wErgebnis-${auftragId}`);
      const matEl = document.getElementById(`wMaterial-${auftragId}`);
      if (ergebnisEl) body.ergebnis = ergebnisEl.value.trim();
      if (matEl) body.materialverbrauch = matEl.value.trim();
    }
    try {
      await apiFetch(`/api/maschinen/wartungen/${auftragId}`, { method: 'PATCH', body: JSON.stringify(body) });
      showToast(`Wartungsstatus: ${W_STATUS_LABELS[status] || status}`);
      await loadMaschinenData({ silent: true });
      if (maschineId && mDetail) await openMaschineDetail(maschineId);
    } catch (err) {
      showToast(err.message || 'Aktualisierung fehlgeschlagen', true);
    }
  }

  async function createTaskFromWartung(auftragId) {
    try {
      const res = await apiFetch(`/api/maschinen/wartungen/${auftragId}/aufgabe`, { method: 'POST' });
      showToast(`Wartungsaufgabe #${res.aufgabe_id} angelegt.`);
      if (typeof loadTasks === 'function') loadTasks({ silent: true });
      await loadMaschinenData({ silent: true });
    } catch (err) {
      showToast(err.message || 'Aufgabe konnte nicht erstellt werden', true);
    }
  }

  async function changeMaschineStatus(id, status) {
    try {
      await apiFetch(`/api/maschinen/${id}`, { method: 'PATCH', body: JSON.stringify({ status }) });
      await Promise.all([loadMaschinenData({ silent: true }), openMaschineDetail(id)]);
    } catch (err) {
      showToast(err.message || 'Statusänderung fehlgeschlagen', true);
    }
  }

  function renderCreateMaschineHtml() {
    const abtOpts = (Array.isArray(allAbteilungen) ? allAbteilungen : [])
      .map(a => `<option value="${Number(a.id)}">${escapeHtml(a.name)}</option>`).join('');
    return `
      <div class="ops-card">
        <div class="ops-card-head">
          <h3 class="ops-card-title">Neue Maschine anlegen</h3>
          <button type="button" data-onclick="toggleMaschineCreate(false)" class="ds-btn-ghost">Abbrechen</button>
        </div>
        <form data-onsubmit="submitMaschineCreate(event)">
          <div class="ops-form-grid">
            <label class="ops-field"><span>Maschinenname *</span><input name="name" required maxlength="160" placeholder="z. B. Galvanik-Anlage Bad 2" /></label>
            <label class="ops-field"><span>Kennnummer (Inventar-ID) *</span><input name="kennnummer" required maxlength="60" placeholder="z. B. GALV-002" /></label>
            <label class="ops-field"><span>Abteilung</span><select name="abteilung_id">${abtOpts}</select></label>
            <label class="ops-field"><span>Standort</span><input name="standort" maxlength="160" placeholder="Halle 1, Platz 4" /></label>
            <label class="ops-field"><span>Hersteller</span><input name="hersteller" maxlength="120" /></label>
            <label class="ops-field"><span>Modell</span><input name="modell" maxlength="120" /></label>
            <label class="ops-field"><span>Seriennummer</span><input name="seriennummer" maxlength="120" /></label>
            <label class="ops-field"><span>Inbetriebnahme</span><input name="inbetriebnahme" type="date" /></label>
            <label class="ops-field"><span>Kritikalität (MaintainX-Muster)</span>
              <select name="kritikalitaet"><option value="niedrig">Niedrig</option><option value="mittel" selected>Mittel</option><option value="hoch">Hoch</option><option value="kritisch">Kritisch</option></select>
            </label>
            <label class="ops-field"><span>Status</span>
              <select name="status"><option value="in_betrieb">In Betrieb</option><option value="wartung_erforderlich">Wartung erforderlich</option><option value="in_wartung">In Wartung</option><option value="ausser_betrieb">Außer Betrieb</option></select>
            </label>
          </div>
          <div class="ops-form-actions">
            <button type="button" data-onclick="toggleMaschineCreate(false)" class="ds-btn-ghost">Abbrechen</button>
            <button type="submit" class="cal-primary-btn">Maschine speichern</button>
          </div>
        </form>
      </div>
    `;
  }

  function renderRepairFormHtml() {
    const mOpts = mList.map(m => `<option value="${Number(m.id)}">${escapeHtml(`${m.kennnummer} – ${m.name}`)}</option>`).join('');
    return `
      <div class="ops-card">
        <div class="ops-card-head">
          <h3 class="ops-card-title">Störung / Reparatur melden</h3>
          <button type="button" data-onclick="toggleRepairForm(false)" class="ds-btn-ghost">Abbrechen</button>
        </div>
        <form data-onsubmit="submitRepairReport(event)">
          <div class="ops-form-grid">
            <label class="ops-field"><span>Maschine *</span><select name="maschine_id" required>${mOpts}</select></label>
            <label class="ops-field"><span>Dringlichkeit</span>
              <select name="dringlichkeit"><option value="niedrig">Niedrig</option><option value="mittel">Mittel</option><option value="hoch" selected>Hoch</option><option value="kritisch">Kritisch (Stillstand)</option></select>
            </label>
            <label class="ops-field ops-field--full"><span>Fehlerbeschreibung *</span><textarea name="beschreibung" required rows="3" placeholder="Was ist defekt oder auffällig?"></textarea></label>
            <label class="ops-field ops-field--full"><span>Auswirkungen auf den Betrieb</span><input name="auswirkung" maxlength="500" placeholder="z. B. Linie verlangsamt / kompletter Stopp" /></label>
          </div>
          <div class="ops-form-actions">
            <button type="button" data-onclick="toggleRepairForm(false)" class="ds-btn-ghost">Abbrechen</button>
            <button type="submit" class="cal-primary-btn">Störung melden</button>
          </div>
        </form>
      </div>
    `;
  }

  function renderDetailHtml() {
    const m = mDetail.maschine;
    const isBoss = currentUser?.rolle === 'vorgesetzter';
    const intervalle = mDetail.intervalle || [];
    const auftraege = mDetail.auftraege || [];
    const today = new Date().toISOString().slice(0, 10);
    const empOpts = (Array.isArray(allMitarbeiter) ? allMitarbeiter : [])
      .map(e => `<option value="${Number(e.id)}">${escapeHtml(`${e.vorname} ${e.nachname}`)}</option>`).join('');

    return `
      <div class="ops-card ops-printable">
        <div class="ops-card-head">
          <div>
            <div class="ops-badges-row">
              <span class="ops-code">${escapeHtml(m.kennnummer)}</span>
              <span class="ops-badge ${statusClass(m.status)}">${escapeHtml(STATUS_LABELS[m.status] || m.status)}</span>
              <span class="ops-badge ${m.kritikalitaet === 'kritisch' ? 'is-danger' : m.kritikalitaet === 'hoch' ? 'is-warning' : 'is-neutral'}">Kritikalität: ${escapeHtml(KRIT_LABELS[m.kritikalitaet] || m.kritikalitaet)}</span>
              ${mDetail.avg_mttr_min ? `<span class="ops-badge is-accent">Ø MTTR: ${Number(mDetail.avg_mttr_min)} Min.</span>` : ''}
            </div>
            <h3 class="ops-card-title" style="margin-top:8px;">${escapeHtml(m.name)}</h3>
            <p class="ops-card-sub">${escapeHtml(m.abteilung_name || '–')} · Standort: ${escapeHtml(m.standort || '–')} · ${escapeHtml(m.hersteller || '–')} ${escapeHtml(m.modell || '')}</p>
          </div>
          <div class="ops-header-actions ops-no-print">
            ${isBoss ? `
              <select class="ops-select-sm" data-onchange="changeMaschineStatus(${Number(m.id)}, this.value)">
                ${Object.entries(STATUS_LABELS).map(([k, v]) => `<option value="${k}" ${m.status === k ? 'selected' : ''}>${escapeHtml(v)}</option>`).join('')}
              </select>
            ` : ''}
            <button type="button" data-onclick="printCurrentOpsView()" class="ds-btn-ghost">⎙ Asset-Etikett</button>
            <button type="button" data-onclick="closeMaschineDetail()" class="ds-btn-ghost">← Übersicht</button>
          </div>
        </div>

        ${mQr && mQr.dataUrl ? `
          <div class="ops-section" style="display:flex;flex-wrap:wrap;gap:16px;align-items:center;">
            <img src="${mQr.dataUrl}" alt="QR-Code ${escapeHtml(m.kennnummer)}" width="132" height="132" style="border:1px solid var(--ds-border-strong);border-radius:10px;background:#fff;padding:4px;" />
            <div>
              <h4 class="ops-section-title" style="margin-bottom:4px;">QR-Code / Asset-Etikett</h4>
              <div class="ops-item-meta">Direktzugriff auf dieses Maschinenprofil beim Scannen vor Ort:</div>
              <div class="ops-code" style="margin-top:6px;display:inline-block;">${escapeHtml(mQr.url)}</div>
            </div>
          </div>
        ` : ''}

        <div class="ops-section">
          <div class="ops-section-head">
            <h4 class="ops-section-title">Bilder &amp; Handbücher (${Array.isArray(mDetail.dateien) ? mDetail.dateien.length : 0})</h4>
            <div class="ops-item-actions ops-no-print">
              <select id="maschineDocKategorie" class="ops-select-sm">
                <option value="handbuch">Handbuch</option>
                <option value="bild">Bild</option>
                <option value="sonstige">Sonstiges</option>
              </select>
              <label class="ds-btn-ghost" style="cursor:pointer;">
                + Dokument hochladen
                <input type="file" style="display:none;" data-onchange="uploadMaschineDoc(${Number(m.id)}, this)" />
              </label>
            </div>
          </div>
          <div class="ops-list">
            ${(!Array.isArray(mDetail.dateien) || mDetail.dateien.length === 0) ? '<div class="ops-empty-sm">Noch keine Dokumente oder Bilder hinterlegt.</div>' : mDetail.dateien.map(d => `
              <div class="ops-list-item">
                <div>
                  <div class="ops-item-title">
                    <span class="ops-badge is-neutral">${escapeHtml(d.kategorie || 'sonstige')}</span>
                    ${escapeHtml(d.dateiname)}
                  </div>
                  <div class="ops-item-meta">${formatBytes(d.groesse_bytes)} · ${escapeHtml(d.hochgeladen_von_name || '–')}</div>
                </div>
                <button type="button" data-onclick="downloadMaschineDoc(${Number(d.id)}, '${escapeHtml(d.dateiname).replace(/'/g, '')}')" class="ds-btn-ghost ops-no-print">↓ Download</button>
              </div>
            `).join('')}
          </div>
        </div>

        <div class="ops-section">
          <h4 class="ops-section-title">Präventive Wartungsintervalle (${intervalle.length})</h4>
          <div class="ops-list">
            ${intervalle.length === 0 ? '<div class="ops-empty-sm">Noch keine Intervalle hinterlegt.</div>' : intervalle.map(i => `
              <div class="ops-list-item">
                <div>
                  <div class="ops-item-title">${escapeHtml(i.titel)}</div>
                  <div class="ops-item-meta">${escapeHtml(i.intervall_typ)} (${Number(i.intervall_tage)} Tage) · Nächste Fälligkeit: ${fmtDate(i.naechste_faelligkeit)} ${i.verantwortlich_name ? `· ${escapeHtml(i.verantwortlich_name)}` : ''}</div>
                </div>
              </div>
            `).join('')}
          </div>
          ${isBoss ? `
            <form class="ops-inline-form ops-no-print" data-onsubmit="submitMaintenanceInterval(${Number(m.id)}, event)">
              <input name="titel" type="text" required placeholder="z. B. Filterwechsel / pH-Kalibrierung" />
              <select name="intervall_typ">
                <option value="taeglich">Täglich</option>
                <option value="woechentlich">Wöchentlich</option>
                <option value="monatlich" selected>Monatlich</option>
                <option value="halbjaehrlich">Halbjährlich</option>
                <option value="jaehrlich">Jährlich</option>
                <option value="individuell">Individuell</option>
              </select>
              <input name="intervall_tage" type="number" min="1" max="3650" value="30" style="width:90px;" title="Tage (bei individuell)" />
              <input name="naechste_faelligkeit" type="date" value="${today}" required />
              <select name="verantwortlich_id"><option value="">Verantwortlicher…</option>${empOpts}</select>
              <button type="submit" class="cal-primary-btn">Intervall anlegen</button>
            </form>
          ` : ''}
        </div>

        <div class="ops-section">
          <h4 class="ops-section-title">Wartungs- &amp; Reparaturhistorie (${auftraege.length})</h4>
          <div class="ops-list">
            ${auftraege.length === 0 ? '<div class="ops-empty-sm">Noch keine Einträge.</div>' : auftraege.map(w => `
              <div class="ops-list-item">
                <div>
                  <div class="ops-item-title">${escapeHtml(w.titel)}</div>
                  <div class="ops-item-meta">${escapeHtml(w.typ)} · ${escapeHtml(W_STATUS_LABELS[w.status] || w.status)} · Geplant: ${fmtDate(w.geplant_am)}${w.dauer_minuten ? ` · Dauer: ${Number(w.dauer_minuten)} Min.` : ''}${w.ergebnis ? ` · Ergebnis: ${escapeHtml(w.ergebnis)}` : ''}</div>
                </div>
                <div class="ops-item-actions ops-no-print">
                  ${w.status === 'offen' ? `<button type="button" data-onclick="updateWartungStatus(${Number(w.id)}, 'in_bearbeitung', ${Number(m.id)})" class="ds-btn-ghost">Starten</button>` : ''}
                  ${w.status !== 'abgeschlossen' ? `<button type="button" data-onclick="updateWartungStatus(${Number(w.id)}, 'abgeschlossen', ${Number(m.id)})" class="cal-primary-btn">Abschließen</button>` : ''}
                </div>
              </div>
            `).join('')}
          </div>
        </div>
      </div>
    `;
  }

  function renderMaschinenView() {
    const root = document.getElementById('maschinenWorkspace');
    if (!root) return;
    if (mCreateOpen) { root.innerHTML = renderCreateMaschineHtml(); return; }
    if (mRepairOpen) { root.innerHTML = renderRepairFormHtml(); return; }
    if (mDetail) { root.innerHTML = renderDetailHtml(); return; }

    const isBoss = currentUser?.rolle === 'vorgesetzter';
    const today = new Date().toISOString().slice(0, 10);
    const overdueCount = mWartungen.filter(w => w.status !== 'abgeschlossen' && w.geplant_am && String(w.geplant_am).slice(0, 10) < today).length;

    root.innerHTML = `
      <div class="ops-header-row">
        <div>
          <h2 class="ops-title">Maschinen &amp; Wartung</h2>
          <p class="ops-subtitle">Anlagenverzeichnis, präventive Intervalle, MTTR-Erfassung &amp; Störungsmeldungen.</p>
        </div>
        <div class="ops-header-actions">
          <button type="button" data-onclick="loadMaschinenData()" class="ds-btn-ghost">↻ Aktualisieren</button>
          <button type="button" data-onclick="toggleRepairForm(true)" class="ds-btn-ghost">⚠ Störung melden</button>
          ${isBoss ? '<button type="button" data-onclick="toggleMaschineCreate(true)" class="cal-primary-btn">+ Maschine anlegen</button>' : ''}
        </div>
      </div>

      <div class="ops-kpi-grid">
        <div class="ops-kpi-card"><div class="ops-kpi-label">Maschinen</div><div class="ops-kpi-val">${mList.length}</div></div>
        <div class="ops-kpi-card is-warning"><div class="ops-kpi-label">Offene Wartungen</div><div class="ops-kpi-val">${mWartungen.length}</div></div>
        <div class="ops-kpi-card is-danger"><div class="ops-kpi-label">Überfällig</div><div class="ops-kpi-val">${overdueCount}</div></div>
      </div>

      <div class="ops-card">
        <div class="ops-toolbar">
          <button type="button" class="filter-pill ${mSubTab === 'maschinen' ? 'active' : ''}" data-onclick="setMaschinenSubTab('maschinen')">Maschinenübersicht</button>
          <button type="button" class="filter-pill ${mSubTab === 'wartungen' ? 'active' : ''}" data-onclick="setMaschinenSubTab('wartungen')">Offene Wartungen (${mWartungen.length})</button>
          <input type="search" class="ops-search" placeholder="Maschine, Kennnummer, Standort…" value="${escapeHtml(mSearch)}" data-oninput="onMaschinenSearchInput(this.value)" />
        </div>
        ${mError ? `<div class="ops-error">${escapeHtml(mError)}</div>` : ''}
        ${mLoading ? '<div class="ops-empty">Lädt…</div>' : mSubTab === 'maschinen' ? (
          mList.length === 0 ? '<div class="ops-empty">Noch keine Maschinen angelegt.</div>' : `
            <div class="ops-table-wrap">
              <table class="ops-table">
                <thead><tr><th>Kennnummer</th><th>Maschine</th><th>Abteilung</th><th>Kritikalität</th><th>Status</th><th>Offene Wartungen</th><th>Nächste Wartung</th></tr></thead>
                <tbody>
                  ${mList.map(m => `
                    <tr class="ops-row-click" data-onclick="openMaschineDetail(${Number(m.id)})">
                      <td><span class="ops-code">${escapeHtml(m.kennnummer)}</span></td>
                      <td><strong>${escapeHtml(m.name)}</strong></td>
                      <td>${escapeHtml(m.abteilung_name || '–')}</td>
                      <td>${escapeHtml(KRIT_LABELS[m.kritikalitaet] || m.kritikalitaet)}</td>
                      <td><span class="ops-badge ${statusClass(m.status)}">${escapeHtml(STATUS_LABELS[m.status] || m.status)}</span></td>
                      <td>${Number(m.offene_wartungen || 0)}</td>
                      <td>${fmtDate(m.naechste_wartung)}</td>
                    </tr>
                  `).join('')}
                </tbody>
              </table>
            </div>
          `
        ) : (
          mWartungen.length === 0 ? '<div class="ops-empty">Keine offenen Wartungen oder Reparaturen.</div>' : `
            <div class="ops-list">
              ${mWartungen.map(w => {
                const isOver = w.geplant_am && String(w.geplant_am).slice(0, 10) < today;
                return `
                  <div class="ops-list-item">
                    <div>
                      <div class="ops-badges-row">
                        <span class="ops-code">${escapeHtml(w.kennnummer)}</span>
                        <span class="ops-badge ${w.typ === 'reparatur' ? 'is-danger' : 'is-accent'}">${w.typ === 'reparatur' ? 'Reparatur' : 'Wartung'}</span>
                        ${isOver ? '<span class="ops-badge is-danger">Überfällig</span>' : ''}
                      </div>
                      <div class="ops-item-title" style="margin-top:4px;">${escapeHtml(w.titel)}</div>
                      <div class="ops-item-meta">${escapeHtml(w.maschine_name)} · Geplant: ${fmtDate(w.geplant_am)}${w.aufgabe_id ? ` · Aufgabe #${Number(w.aufgabe_id)}` : ''}</div>
                    </div>
                    <div class="ops-item-actions">
                      <input id="wErgebnis-${Number(w.id)}" type="text" placeholder="Ergebnis…" style="width:130px;padding:5px 8px;border:1px solid var(--ds-border-strong);border-radius:8px;font-size:12px;" />
                      <input id="wMaterial-${Number(w.id)}" type="text" placeholder="Material…" style="width:110px;padding:5px 8px;border:1px solid var(--ds-border-strong);border-radius:8px;font-size:12px;" />
                      ${!w.aufgabe_id ? `<button type="button" data-onclick="createTaskFromWartung(${Number(w.id)})" class="ds-btn-ghost">→ Aufgabe</button>` : ''}
                      ${w.status === 'offen' ? `<button type="button" data-onclick="updateWartungStatus(${Number(w.id)}, 'in_bearbeitung', 0)" class="ds-btn-ghost">Starten</button>` : ''}
                      <button type="button" data-onclick="updateWartungStatus(${Number(w.id)}, 'abgeschlossen', 0)" class="cal-primary-btn">Erledigt</button>
                    </div>
                  </div>
                `;
              }).join('')}
            </div>
          `
        )}
      </div>
    `;
  }

  window.loadMaschinenData = loadMaschinenData;
  window.renderMaschinenView = renderMaschinenView;
  window.setMaschinenSubTab = setMaschinenSubTab;
  window.onMaschinenSearchInput = onMaschinenSearchInput;
  window.toggleMaschineCreate = toggleMaschineCreate;
  window.toggleRepairForm = toggleRepairForm;
  window.openMaschineDetail = openMaschineDetail;
  window.closeMaschineDetail = closeMaschineDetail;
  window.submitMaschineCreate = submitMaschineCreate;
  window.submitRepairReport = submitRepairReport;
  window.submitMaintenanceInterval = submitMaintenanceInterval;
  window.updateWartungStatus = updateWartungStatus;
  window.createTaskFromWartung = createTaskFromWartung;
  window.changeMaschineStatus = changeMaschineStatus;
  window.uploadMaschineDoc = uploadMaschineDoc;
  window.downloadMaschineDoc = downloadMaschineDoc;
})();
