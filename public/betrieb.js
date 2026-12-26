(() => {
  let notifOpen = false;
  let notifItems = [];
  let notifUnread = 0;
  let betriebKpis = null;

  function updateBellUi() {
    const badge = document.getElementById('notifBellBadge');
    if (badge) {
      badge.textContent = notifUnread > 99 ? '99+' : String(notifUnread);
      badge.classList.toggle('hidden', notifUnread === 0);
    }
    const panel = document.getElementById('notifBellPanel');
    if (!panel) return;
    panel.classList.toggle('hidden', !notifOpen);
    if (!notifOpen) return;

    panel.innerHTML = `
      <div class="ops-notif-head">
        <strong>Benachrichtigungen</strong>
        ${notifUnread > 0 ? '<button type="button" class="ds-btn-ghost" data-onclick="markAllNotificationsRead()">Alle gelesen</button>' : ''}
      </div>
      <div class="ops-notif-list">
        ${notifItems.length === 0 ? '<div class="ops-empty-sm" style="padding:12px;">Keine Benachrichtigungen vorhanden.</div>' : notifItems.map(n => `
          <button type="button" class="ops-notif-item ${n.gelesen_am ? '' : 'is-unread'}" data-onclick="openNotificationTarget(${Number(n.id)}, '${escapeHtml(n.ziel_typ)}', ${Number(n.ziel_id || 0)})">
            <div class="ops-item-title">${escapeHtml(n.titel)}</div>
            ${n.nachricht ? `<div class="ops-item-meta">${escapeHtml(n.nachricht)}</div>` : ''}
          </button>
        `).join('')}
      </div>
    `;
  }

  async function refreshNotifications() {
    if (!currentUser) return;
    try {
      const data = await apiFetch('/api/betrieb/benachrichtigungen');
      notifUnread = Number(data?.ungelesen || 0);
      notifItems = Array.isArray(data?.eintraege) ? data.eintraege : [];
      updateBellUi();
    } catch (_) {}
  }

  function toggleNotificationBell(event) {
    if (event) event.stopPropagation();
    notifOpen = !notifOpen;
    if (notifOpen) refreshNotifications();
    else updateBellUi();
  }

  function closeNotificationBell() {
    if (!notifOpen) return;
    notifOpen = false;
    updateBellUi();
  }

  async function markAllNotificationsRead() {
    try {
      await apiFetch('/api/betrieb/benachrichtigungen/alle-gelesen', { method: 'POST' });
      await refreshNotifications();
    } catch (_) {}
  }

  async function openNotificationTarget(notifId, zielTyp, zielId) {
    try {
      await apiFetch(`/api/betrieb/benachrichtigungen/${notifId}/gelesen`, { method: 'PATCH' });
    } catch (_) {}
    notifOpen = false;
    updateBellUi();
    await refreshNotifications();

    const allowed = new Set(['qualitaet', 'schichtberichte', 'maschinen', 'material', 'dashboard']);
    const target = allowed.has(zielTyp) ? zielTyp : 'dashboard';
    setActiveView(target);
    if (zielId > 0) {
      setTimeout(() => {
        if (target === 'qualitaet' && typeof openQmDetail === 'function') openQmDetail(zielId);
        if (target === 'schichtberichte' && typeof openSbDetail === 'function') openSbDetail(zielId);
        if (target === 'maschinen' && typeof openMaschineDetail === 'function') openMaschineDetail(zielId);
        if (target === 'material' && typeof openMaterialDetail === 'function') openMaterialDetail(zielId);
      }, 150);
    }
  }

  async function loadDashboardBetrieb() {
    if (!currentUser) return;
    try {
      betriebKpis = await apiFetch('/api/betrieb/dashboard');
      renderDashboardBetriebSection();
    } catch (_) {}
  }

  function renderDashboardBetriebSection() {
    const slot = document.getElementById('dashboardBetriebSection');
    if (!slot || !betriebKpis) return;
    const k = betriebKpis;
    const isBoss = currentUser?.rolle === 'vorgesetzter';
    slot.innerHTML = `
      <div class="ops-section" style="margin-top:20px;border-top:none;padding-top:0;">
        <h3 class="dash-panel-title" style="margin-bottom:10px;">Betrieb &amp; Anlagen</h3>
        <div class="dash-stats-grid">
          <button type="button" class="dash-stat-card" data-onclick="setActiveView('qualitaet')">
            <div class="dash-stat-head"><span class="dash-stat-label">Offene QM-Fälle</span></div>
            <div class="dash-stat-value ${k.qm_kritisch > 0 ? 'is-overdue' : ''}">${Number(k.qm_offen || 0)}</div>
            <div class="dash-stat-hint">${Number(k.qm_kritisch || 0)} kritisch</div>
          </button>
          <button type="button" class="dash-stat-card" data-onclick="setActiveView('schichtberichte')">
            <div class="dash-stat-head"><span class="dash-stat-label">Offene Schichtübergaben</span></div>
            <div class="dash-stat-value">${Number(k.schicht_offen || 0)}</div>
            <div class="dash-stat-hint">Warten auf Quittierung</div>
          </button>
          <button type="button" class="dash-stat-card" data-onclick="setActiveView('maschinen')">
            <div class="dash-stat-head"><span class="dash-stat-label">Fällige Wartungen</span></div>
            <div class="dash-stat-value ${k.wartung_ueberfaellig > 0 ? 'is-overdue' : ''}">${Number(k.wartung_faellig || 0)}</div>
            <div class="dash-stat-hint">${Number(k.wartung_ueberfaellig || 0)} überfällig</div>
          </button>
          <button type="button" class="dash-stat-card" data-onclick="setActiveView('material')">
            <div class="dash-stat-head"><span class="dash-stat-label">${isBoss ? 'Genehmigungen offen' : 'Materialanforderungen'}</span></div>
            <div class="dash-stat-value">${Number(isBoss ? k.material_genehmigungen : k.material_offen || 0)}</div>
            <div class="dash-stat-hint">${Number(k.material_offen || 0)} insgesamt offen</div>
          </button>
        </div>
      </div>
    `;
  }

  document.addEventListener('click', (e) => {
    if (notifOpen && !e.target.closest('.ops-notif-wrap')) closeNotificationBell();
  });

  window.refreshNotifications = refreshNotifications;
  window.toggleNotificationBell = toggleNotificationBell;
  window.markAllNotificationsRead = markAllNotificationsRead;
  window.openNotificationTarget = openNotificationTarget;
  window.loadDashboardBetrieb = loadDashboardBetrieb;
  window.renderDashboardBetriebSection = renderDashboardBetriebSection;
})();
