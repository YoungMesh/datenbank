const SIDEBAR_PREF_KEY = 'becker_sidebar_collapsed';
let taskSearchQuery = '';
let empDirectorySearch = '';

function initSidebarState() {
  const shell = document.getElementById('appShell');
  if (!shell) return;
  try {
    const collapsed = localStorage.getItem(SIDEBAR_PREF_KEY) === 'true';
    shell.classList.toggle('sidebar-collapsed', collapsed);
  } catch (_) {}
  syncSidebarCollapseUi();
}

function toggleSidebarCollapse() {
  const shell = document.getElementById('appShell');
  if (!shell) return;
  const next = !shell.classList.contains('sidebar-collapsed');
  shell.classList.toggle('sidebar-collapsed', next);
  try {
    localStorage.setItem(SIDEBAR_PREF_KEY, next ? 'true' : 'false');
  } catch (_) {}
  syncSidebarCollapseUi();
}

function syncSidebarCollapseUi() {
  const shell = document.getElementById('appShell');
  const collapsed = Boolean(shell?.classList.contains('sidebar-collapsed'));
  const btn = document.getElementById('sidebarCollapseBtn');
  if (btn) {
    btn.setAttribute('aria-pressed', String(collapsed));
    btn.title = collapsed ? 'Sidebar ausklappen' : 'Sidebar einklappen';
  }
  const settingBtn = document.getElementById('settingsSidebarToggleBtn');
  if (settingBtn) {
    settingBtn.textContent = collapsed ? 'Ausklappen' : 'Einklappen';
  }
}

function toggleMobileSidebar() {
  const shell = document.getElementById('appShell');
  const backdrop = document.getElementById('sidebarBackdrop');
  if (!shell) return;
  const open = !shell.classList.contains('mobile-sidebar-open');
  shell.classList.toggle('mobile-sidebar-open', open);
  backdrop?.classList.toggle('is-open', open);
}

function closeMobileSidebar() {
  document.getElementById('appShell')?.classList.remove('mobile-sidebar-open');
  document.getElementById('sidebarBackdrop')?.classList.remove('is-open');
}

function openCreateTaskDrawer() {
  if (!currentUser) return;
  const bd = document.getElementById('createTaskDrawerBackdrop');
  if (!bd) return;
  bd.classList.remove('hidden');
  setTaskDueToToday({ force: false });
  if (canAutoFocusSearch()) {
    setTimeout(() => document.getElementById('taskTitle')?.focus(), 40);
  }
}

function closeCreateTaskDrawer() {
  document.getElementById('createTaskDrawerBackdrop')?.classList.add('hidden');
  closeCreatePicker();
}

function handleCreateTaskDrawerBackdrop(event) {
  if (event && event.target && event.target.id === 'createTaskDrawerBackdrop') {
    closeCreateTaskDrawer();
  }
}

function updateTopbarMeta() {
  const titleEl = document.getElementById('topbarTitle');
  const subEl = document.getElementById('topbarSubtitle');
  if (!titleEl || !subEl) return;

  const map = {
    dashboard: ['Dashboard', 'Übersicht über Aufgaben, Termine und Projekte'],
    mine: ['Aufgaben', 'Alle zugewiesenen und eigenen Aufgaben'],
    employees: ['Mitarbeiter', 'Teamübersicht, Aufgaben, Projekte & Konto-Freigaben'],
    calendar: ['Kalender', 'Wochen-, Zwei-Wochen- und Monatsansicht inkl. Wartungen'],
    projects: ['Projekte', 'Arbeitsbereiche, Dateien & Teamkommunikation'],
    messages: ['Nachrichten', 'Direkte 1:1-Chats mit Kolleginnen und Kollegen'],
    qualitaet: ['Qualitätsmanagement', 'Fehlerberichte, 8D-Ursachenanalyse & Korrekturmaßnahmen'],
    schichtberichte: ['Schichtberichte', 'Digitale Übergabe mit Fokus-Punkten & Quittierung'],
    maschinen: ['Maschinen & Wartung', 'Anlagenverzeichnis, Intervalle, MTTR & Störungen'],
    material: ['Materialanforderungen', 'Mehrpositionen-Anforderungen & Genehmigungsprozess'],
    settings: ['Einstellungen', 'Profil, Benachrichtigungen und Darstellung']
  };

  let [title, sub] = map[activeView] || ['Aufgabenportal', 'Becker Solingen'];
  if (activeView === 'projects' && typeof activeProjectId === 'number' && activeProjectId !== null) {
    const p = typeof getActiveProject === 'function' ? getActiveProject() : null;
    if (p) {
      title = p.name;
      const subMap = {
        overview: 'Projektübersicht & Fortschritt',
        tasks: 'Projektaufgaben',
        calendar: 'Projektkalender',
        chat: 'Projektnachrichten',
        files: 'Projektdateien (max. 50 MB)',
        members: 'Projektmitglieder'
      };
      sub = subMap[activeProjectSubTab] || 'Projekt';
    }
  }
  titleEl.textContent = title;
  subEl.textContent = sub;
}

function syncSidebarBadges() {
  const setBadge = (id, count) => {
    const el = document.getElementById(id);
    if (!el) return;
    const n = Math.max(0, Number(count) || 0);
    el.textContent = n;
    el.classList.toggle('has-open', n > 0);
    el.classList.toggle('is-zero', n === 0);
  };

  const mineCount = document.getElementById('tabMineCount')?.textContent || '0';
  const empCount = document.getElementById('tabEmployeesCount')?.textContent || '0';
  const calCount = document.getElementById('tabCalendarCount')?.textContent || '0';
  const projCount = document.getElementById('tabProjectsCount')?.textContent || '0';
  const msgCount = document.getElementById('tabMessagesCount')?.textContent || '0';

  setBadge('navMineCount', mineCount);
  setBadge('navEmployeesCount', empCount);
  setBadge('navCalendarCount', calCount);
  setBadge('navProjectsCount', projCount);
  setBadge('navMessagesCount', msgCount);
}

function onTaskSearchInput(val) {
  taskSearchQuery = val || '';
  document.getElementById('taskSearchClearBtn')?.classList.toggle('hidden', !taskSearchQuery);
  renderTasks();
}

function clearTaskSearch() {
  taskSearchQuery = '';
  const el = document.getElementById('taskSearchInput');
  if (el) {
    el.value = '';
    el.focus();
  }
  document.getElementById('taskSearchClearBtn')?.classList.add('hidden');
  renderTasks();
}

function resetAllTaskFilters() {
  currentFilter = 'alle';
  taskSearchQuery = '';
  const el = document.getElementById('taskSearchInput');
  if (el) el.value = '';
  document.getElementById('taskSearchClearBtn')?.classList.add('hidden');
  document.querySelectorAll('.filter-pill').forEach(btn => btn.classList.remove('active'));
  document.getElementById('f-alle')?.classList.add('active');
  if (activeView === 'employees') {
    selectedDeptFilter = 'alle';
    selectedEmployeeId = 'alle';
  }
  renderTasks();
}

function renderTaskFilterChips() {
  const wrap = document.getElementById('taskActiveFilterChips');
  if (!wrap) return;
  const chips = [];
  const filterLabels = {
    offen: 'Status: Offen',
    erledigt: 'Status: Erledigt',
    vorgesetzter: 'Vom Vorgesetzten',
    selbst: 'Selbst festgelegt'
  };
  if (currentFilter !== 'alle' && filterLabels[currentFilter]) {
    chips.push(`
      <span class="active-filter-chip">
        <span>${escapeHtml(filterLabels[currentFilter])}</span>
        <button type="button" data-onclick="setFilter('alle')" aria-label="Filter entfernen">×</button>
      </span>
    `);
  }
  if (taskSearchQuery.trim()) {
    chips.push(`
      <span class="active-filter-chip">
        <span>Suche: „${escapeHtml(taskSearchQuery.trim())}“</span>
        <button type="button" data-onclick="clearTaskSearch()" aria-label="Suche entfernen">×</button>
      </span>
    `);
  }
  if (chips.length === 0) {
    wrap.innerHTML = '';
    wrap.classList.add('hidden');
    return;
  }
  wrap.classList.remove('hidden');
  wrap.innerHTML = chips.join('') + `
    <button type="button" class="filter-reset-link" data-onclick="resetAllTaskFilters()">Alle zurücksetzen</button>
  `;
}

function getDashboardGreeting() {
  const h = new Date().getHours();
  if (h < 11) return 'Guten Morgen';
  if (h < 18) return 'Guten Tag';
  return 'Guten Abend';
}

function getLocalTodayKeySafe() {
  if (typeof toDateKey === 'function') return toDateKey(new Date());
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function getTaskDueKeySafe(value) {
  if (!value) return null;
  if (typeof parseLocalDateKey === 'function') return parseLocalDateKey(value);
  const s = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return null;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function renderDashboard() {
  const root = document.getElementById('dashboardView');
  if (!root || !currentUser) return;

  const isBoss = currentUser.rolle === 'vorgesetzter';
  const selfId = Number(currentUser.id);
  const todayKey = getLocalTodayKeySafe();
  const visible = typeof getVisibleTasks === 'function' ? getVisibleTasks() : [];
  const relevantTasks = isBoss ? visible : visible.filter(t => Number(t.empfaenger_id) === selfId);

  const openTasks = relevantTasks.filter(t => t.status !== 'erledigt');
  const overdueTasks = openTasks.filter(t => {
    const dk = getTaskDueKeySafe(t.faellig_am);
    return dk !== null && dk < todayKey;
  });
  const todayTasks = openTasks.filter(t => getTaskDueKeySafe(t.faellig_am) === todayKey);

  const unreadDm = Array.isArray(dmConversations) && dmConversations.length > 0
    ? dmConversations.reduce((s, c) => s + Math.max(0, Number(c.ungelesen || 0)), 0)
    : Number(document.getElementById('tabMessagesCount')?.textContent || 0);
  const unreadProj = Array.isArray(projects)
    ? projects.reduce((s, p) => s + Math.max(0, Number(p.chat_ungelesen || 0)), 0)
    : 0;
  const totalUnread = unreadDm + unreadProj;

  const dateLabel = new Date().toLocaleDateString('de-DE', {
    weekday: 'long', day: 'numeric', month: 'long', year: 'numeric'
  });

  const priorityList = [...overdueTasks, ...todayTasks, ...openTasks.filter(t => !overdueTasks.includes(t) && !todayTasks.includes(t))].slice(0, 6);
  const activeProjects = (Array.isArray(projects) ? projects : []).filter(p => p.status === 'aktiv').slice(0, 4);

  const recentActivities = [...relevantTasks]
    .sort((a, b) => new Date(b.erledigt_am || b.erteilt_am || 0) - new Date(a.erledigt_am || a.erteilt_am || 0))
    .slice(0, 5);

  root.innerHTML = `
    <div class="dash-hero">
      <div>
        <h2 class="dash-greeting">${getDashboardGreeting()}, ${escapeHtml(currentUser.vorname)}</h2>
        <div class="dash-date">${escapeHtml(dateLabel)}${currentUser.abteilung ? ' · ' + escapeHtml(currentUser.abteilung) : ''}</div>
      </div>
      <div class="dash-actions">
        <button type="button" class="ds-btn-ghost" data-onclick="setActiveView('calendar')">Kalender öffnen</button>
        <button type="button" class="ds-btn-primary" data-onclick="openCreateTaskDrawer()">+ Neue Aufgabe</button>
      </div>
    </div>

    <div class="dash-stats-grid">
      <button type="button" class="dash-stat-card" data-onclick="setActiveView('mine')">
        <div class="dash-stat-head">
          <span class="dash-stat-label">Offene Aufgaben</span>
          <span class="dash-stat-icon is-open">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 11l3 3L22 4"></path><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"></path></svg>
          </span>
        </div>
        <div class="dash-stat-value">${openTasks.length}</div>
        <div class="dash-stat-hint">${isBoss ? 'Im gesamten Team' : 'Dir zugewiesen'}</div>
      </button>

      <button type="button" class="dash-stat-card" data-onclick="openTasksWithFilter('offen')">
        <div class="dash-stat-head">
          <span class="dash-stat-label">Überfällig</span>
          <span class="dash-stat-icon is-overdue">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="8" x2="12" y2="12"></line><line x1="12" y1="16" x2="12.01" y2="16"></line></svg>
          </span>
        </div>
        <div class="dash-stat-value ${overdueTasks.length > 0 ? 'is-overdue' : ''}">${overdueTasks.length}</div>
        <div class="dash-stat-hint">${overdueTasks.length > 0 ? 'Bitte priorisieren' : 'Alles im Zeitplan'}</div>
      </button>

      <button type="button" class="dash-stat-card" data-onclick="setActiveView('calendar')">
        <div class="dash-stat-head">
          <span class="dash-stat-label">Heute fällig</span>
          <span class="dash-stat-icon is-today">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="2"></rect><line x1="16" y1="2" x2="16" y2="6"></line><line x1="8" y1="2" x2="8" y2="6"></line><line x1="3" y1="10" x2="21" y2="10"></line></svg>
          </span>
        </div>
        <div class="dash-stat-value">${todayTasks.length}</div>
        <div class="dash-stat-hint">${todayTasks.length === 1 ? '1 Termin heute' : `${todayTasks.length} Termine heute`}</div>
      </button>

      <button type="button" class="dash-stat-card" data-onclick="setActiveView('messages')">
        <div class="dash-stat-head">
          <span class="dash-stat-label">Neue Nachrichten</span>
          <span class="dash-stat-icon is-msg">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"></path></svg>
          </span>
        </div>
        <div class="dash-stat-value">${totalUnread}</div>
        <div class="dash-stat-hint">${unreadDm} Direkt · ${unreadProj} Projekt</div>
      </button>
    </div>

    <div class="dash-main-grid">
      <div class="dash-panel">
        <div class="dash-panel-head">
          <h3 class="dash-panel-title">Nächste Aufgaben &amp; Termine</h3>
          <button type="button" class="dash-panel-link" data-onclick="setActiveView('mine')">Alle anzeigen →</button>
        </div>
        <div class="dash-list">
          ${priorityList.length === 0 ? '<div class="dash-empty">Aktuell stehen keine offenen Aufgaben an.</div>' : priorityList.map(t => {
            const dk = getTaskDueKeySafe(t.faellig_am);
            const isOverdue = dk !== null && dk < todayKey;
            const isToday = dk === todayKey;
            const pill = isOverdue
              ? '<span class="dash-pill is-overdue">Überfällig</span>'
              : isToday
                ? '<span class="dash-pill is-today">Heute</span>'
                : t.prioritaet === 'hoch'
                  ? '<span class="dash-pill is-high">Hoch</span>'
                  : (dk ? `<span class="dash-pill is-info">${escapeHtml(new Date(dk + 'T12:00:00').toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit' }))}</span>` : '');
            return `
              <button type="button" class="dash-list-item" data-onclick="openDashboardTask(${Number(t.id)})">
                <div class="dash-item-main">
                  <div class="dash-item-title">${escapeHtml(t.titel)}</div>
                  <div class="dash-item-meta">${escapeHtml(t.empfaenger_name)}${t.projekt_name ? ' · ' + escapeHtml(t.projekt_name) : ''}</div>
                </div>
                ${pill}
              </button>
            `;
          }).join('')}
        </div>
      </div>

      <div class="dash-side-stack">
        <div class="dash-panel">
          <div class="dash-panel-head">
            <h3 class="dash-panel-title">Aktuelle Projekte</h3>
            <button type="button" class="dash-panel-link" data-onclick="setActiveView('projects')">Alle →</button>
          </div>
          <div class="dash-list">
            ${activeProjects.length === 0 ? '<div class="dash-empty">Noch keine aktiven Projekte.</div>' : activeProjects.map(p => {
              const total = Number(p.aufgaben_gesamt || 0);
              const done = Math.max(0, total - Number(p.aufgaben_offen || 0));
              const pct = total > 0 ? Math.round((done / total) * 100) : 0;
              const col = typeof getSafeProjectColor === 'function' ? getSafeProjectColor(p.farbe) : '#0071e3';
              return `
                <button type="button" class="dash-list-item" data-onclick="openProjectFromDashboard(${Number(p.id)})">
                  <div class="dash-item-main">
                    <div class="dash-item-title" style="display:flex;align-items:center;gap:7px;">
                      <span style="width:8px;height:8px;border-radius:999px;background:${col};flex-shrink:0;"></span>
                      <span class="truncate">${escapeHtml(p.name)}</span>
                    </div>
                    <div class="dash-item-meta">${done} von ${total} erledigt · ${pct} %</div>
                    <div class="dash-progress-track"><div class="dash-progress-fill" style="width:${pct}%;background:${col};"></div></div>
                  </div>
                </button>
              `;
            }).join('')}
          </div>
        </div>

        <div class="dash-panel">
          <div class="dash-panel-head">
            <h3 class="dash-panel-title">Letzte Aktivitäten</h3>
          </div>
          <div class="dash-list">
            ${recentActivities.length === 0 ? '<div class="dash-empty">Noch keine Aktivitäten vorhanden.</div>' : recentActivities.map(t => {
              const isDone = t.status === 'erledigt';
              const ts = isDone && t.erledigt_am ? t.erledigt_am : t.erteilt_am;
              return `
                <div class="dash-list-item" style="cursor:default;">
                  <div class="dash-item-main">
                    <div class="dash-item-title">${escapeHtml(t.titel)}</div>
                    <div class="dash-item-meta">${isDone ? 'Erledigt' : 'Erstellt'} · ${escapeHtml(t.empfaenger_name)} · ${ts ? formatDateTime(ts) : ''}</div>
                  </div>
                  <span class="dash-pill ${isDone ? 'is-done' : 'is-info'}">${isDone ? 'Erledigt' : 'Offen'}</span>
                </div>
              `;
            }).join('')}
          </div>
        </div>
      </div>
    </div>
    <div id="dashboardBetriebSection"></div>
  `;
  if (typeof renderDashboardBetriebSection === 'function') renderDashboardBetriebSection();
}

function openTasksWithFilter(f) {
  currentFilter = f || 'alle';
  setActiveView('mine');
  document.querySelectorAll('.filter-pill').forEach(btn => btn.classList.remove('active'));
  document.getElementById(`f-${currentFilter}`)?.classList.add('active');
  renderTasks();
}

function openDashboardTask(taskId) {
  if (typeof openCalDetailModal === 'function') {
    openCalDetailModal(Number(taskId));
  } else {
    setActiveView('mine');
  }
}

async function openProjectFromDashboard(projektId) {
  activeView = 'projects';
  updateViewTabsUI();
  if (typeof openProject === 'function') {
    await openProject(Number(projektId), 'overview');
  }
}

function onEmpDirectorySearchInput(val) {
  empDirectorySearch = val || '';
  renderEmployeesDirectory();
}

let showInactiveEmployees = false;
let allManagedEmployees = [];

function resetEmployeeManagementState() {
  showInactiveEmployees = false;
  allManagedEmployees = [];
  const toggle = document.getElementById('empShowInactiveToggle');
  if (toggle) toggle.checked = false;
  closeEmployeeEditModal();
}

function getManagedEmployeePool() {
  if (showInactiveEmployees && allManagedEmployees.length > 0) return allManagedEmployees;
  return allMitarbeiter;
}

async function loadManagedEmployees() {
  if (!currentUser || currentUser.rolle !== 'vorgesetzter') return;
  try {
    const list = await apiFetch('/api/mitarbeiter?inkl_inaktiv=1');
    allManagedEmployees = Array.isArray(list) ? list : [];
    if (activeView === 'employees') renderEmployeesDirectory();
  } catch (err) {
    showToast(err.message || 'Mitarbeiterliste konnte nicht geladen werden.', true);
  }
}

async function toggleShowInactiveEmployees(checked) {
  showInactiveEmployees = Boolean(checked);
  if (showInactiveEmployees) {
    await loadManagedEmployees();
  } else {
    renderEmployeesDirectory();
  }
}

async function downloadAuthenticatedFile(url, fallbackFilename) {
  const headers = {};
  const token = getToken();
  if (token) headers['Authorization'] = `Bearer ${token}`;

  const res = await fetch(url, { headers });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && token) logout();
    throw new Error(data.error || 'Download fehlgeschlagen');
  }

  let filename = fallbackFilename;
  const disp = res.headers.get('Content-Disposition') || '';
  const utf8Match = disp.match(/filename\*=UTF-8''([^;]+)/i);
  const asciiMatch = disp.match(/filename="([^"]+)"/i);
  if (utf8Match) {
    try { filename = decodeURIComponent(utf8Match[1]); } catch (_) {}
  } else if (asciiMatch) {
    filename = asciiMatch[1];
  }

  const blob = await res.blob();
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 1500);
}

async function exportTasksCsv() {
  if (!currentUser) return;
  const params = new URLSearchParams();
  const inProject = typeof isInsideProjectWorkspace === 'function' && isInsideProjectWorkspace();

  if (inProject && activeProjectId) {
    params.set('projekt_id', String(activeProjectId));
  } else if (currentUser.rolle === 'vorgesetzter') {
    params.set('alle', '1');
    if (activeView === 'mine') {
      params.set('bereich', 'mine');
    } else if (activeView === 'employees') {
      params.set('bereich', 'employees');
      if (selectedDeptFilter && selectedDeptFilter !== 'alle') params.set('abteilung', selectedDeptFilter);
      if (selectedEmployeeId && selectedEmployeeId !== 'alle') params.set('empfaenger_id', String(selectedEmployeeId));
    }
  }

  if (currentFilter && currentFilter !== 'alle') params.set('status', currentFilter);
  const q = (typeof taskSearchQuery === 'string' ? taskSearchQuery : '').trim();
  if (q) params.set('suche', q);

  const qs = params.toString();
  try {
    await downloadAuthenticatedFile(`/api/aufgaben/export.csv${qs ? `?${qs}` : ''}`, 'becker-solingen-aufgaben.csv');
    showToast('CSV-Export gestartet.');
  } catch (err) {
    showToast(err.message || 'CSV-Export fehlgeschlagen.', true);
  }
}

async function ensureAbteilungenLoaded() {
  if (Array.isArray(allAbteilungen) && allAbteilungen.length > 0) return allAbteilungen;
  try {
    const list = await apiFetch('/api/abteilungen');
    allAbteilungen = Array.isArray(list) ? list : [];
  } catch (_) {
    allAbteilungen = [];
  }
  return allAbteilungen;
}

async function openEmployeeEditModal(empId) {
  if (!currentUser || currentUser.rolle !== 'vorgesetzter') return;
  const mid = Number(empId);
  const person = getManagedEmployeePool().find(m => Number(m.id) === mid)
    || allMitarbeiter.find(m => Number(m.id) === mid);
  if (!person) return;

  const depts = await ensureAbteilungenLoaded();
  const abtSel = document.getElementById('empEditAbteilung');
  if (abtSel) {
    abtSel.innerHTML = '<option value="">Keine Abteilung</option>' +
      depts.map(a => `<option value="${Number(a.id)}">${escapeHtml(a.name)}</option>`).join('');
    abtSel.value = person.abteilung_id != null ? String(person.abteilung_id) : '';
  }

  const isSelf = mid === Number(currentUser.id);
  document.getElementById('empEditId').value = String(mid);
  document.getElementById('empEditSubtitle').textContent = `${person.vorname} ${person.nachname} · ${person.email || ''}`;

  const roleSel = document.getElementById('empEditRolle');
  roleSel.value = person.rolle === 'vorgesetzter' ? 'vorgesetzter' : 'mitarbeiter';
  roleSel.disabled = isSelf;

  const aktivCheck = document.getElementById('empEditAktiv');
  const isActive = person.aktiv !== false;
  aktivCheck.checked = isActive;
  aktivCheck.disabled = isSelf;

  const hintEl = document.getElementById('empEditHint');
  if (hintEl) {
    hintEl.textContent = isSelf
      ? 'Hinweis: Eigene Rolle und eigener Konto-Status können nur durch andere Vorgesetzte geändert werden.'
      : 'Bei Rollenwechsel oder Deaktivierung werden bestehende Sitzungen sofort beendet.';
  }
  const errEl = document.getElementById('empEditError');
  if (errEl) {
    errEl.textContent = '';
    errEl.classList.add('hidden');
  }

  document.getElementById('employeeEditModal')?.classList.remove('hidden');
}

function closeEmployeeEditModal() {
  document.getElementById('employeeEditModal')?.classList.add('hidden');
}

async function handleEmployeeEditSubmit(e) {
  e.preventDefault();
  const mid = Number(document.getElementById('empEditId').value);
  if (!Number.isInteger(mid) || mid <= 0) return;

  const errEl = document.getElementById('empEditError');
  const btn = document.getElementById('empEditSubmitBtn');
  const isSelf = mid === Number(currentUser.id);
  const abtVal = document.getElementById('empEditAbteilung').value;
  const payload = {
    abteilung_id: abtVal ? Number(abtVal) : null
  };
  if (!isSelf) {
    payload.rolle = document.getElementById('empEditRolle').value;
    payload.aktiv = document.getElementById('empEditAktiv').checked;
  }

  errEl?.classList.add('hidden');
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Speichert…';
  }
  try {
    const res = await apiFetch(`/api/mitarbeiter/${mid}`, {
      method: 'PATCH',
      body: JSON.stringify(payload)
    });
    const updated = res?.user;
    if (isSelf && updated) {
      currentUser.abteilung = updated.abteilung || null;
      currentUser.abteilung_id = updated.abteilung_id ?? null;
      sessionStorage.setItem('becker_user', JSON.stringify(currentUser));
      const rolleLabel = currentUser.rolle === 'vorgesetzter' ? 'Vorgesetzte/r' : 'Mitarbeiter/in';
      const metaEl = document.getElementById('currentUserMeta');
      if (metaEl) metaEl.textContent = `${rolleLabel}${currentUser.abteilung ? ' · ' + currentUser.abteilung : ''}`;
    }

    lastMitarbeiterSnapshot = '';
    await refreshMitarbeiter();
    if (showInactiveEmployees) await loadManagedEmployees();
    else allManagedEmployees = [];

    renderCreateChips();
    syncCreateDeptUI();
    renderEmployeesDirectory();
    if (typeof renderTasks === 'function') renderTasks();
    closeEmployeeEditModal();
    showToast(res?.changed === false ? 'Keine Änderungen vorgenommen.' : 'Mitarbeiterkonto aktualisiert.');
  } catch (err) {
    if (errEl) {
      errEl.textContent = err.message || 'Änderung fehlgeschlagen.';
      errEl.classList.remove('hidden');
    } else {
      showToast(err.message || 'Änderung fehlgeschlagen.', true);
    }
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Speichern';
    }
  }
}

function renderEmployeesDirectory() {
  const wrap = document.getElementById('employeesDirectoryCard');
  if (!wrap || !currentUser || currentUser.rolle !== 'vorgesetzter') return;
  if (activeView !== 'employees') {
    wrap.classList.add('hidden');
    return;
  }
  wrap.classList.remove('hidden');

  const selfId = Number(currentUser.id);
  const empTasks = (typeof getVisibleTasks === 'function' ? getVisibleTasks() : [])
    .filter(t => Number(t.empfaenger_id) !== selfId);

  const openByEmp = new Map();
  const doneByEmp = new Map();
  empTasks.forEach(t => {
    const eid = Number(t.empfaenger_id);
    if (t.status === 'erledigt') doneByEmp.set(eid, (doneByEmp.get(eid) || 0) + 1);
    else openByEmp.set(eid, (openByEmp.get(eid) || 0) + 1);
  });

  const projCountByEmp = new Map();
  if (Array.isArray(projects)) {
    projects.forEach(p => {
      if (!Array.isArray(p.mitglieder)) return;
      p.mitglieder.forEach(m => {
        const mid = Number(m.id);
        projCountByEmp.set(mid, (projCountByEmp.get(mid) || 0) + 1);
      });
    });
  }

  const sourceList = getManagedEmployeePool();
  const filtered = sourceList
    .filter(m => matchesSearchTokens(empDirectorySearch, `${m.vorname} ${m.nachname} ${m.email || ''} ${m.abteilung || ''}`))
    .sort((a, b) => {
      const aAct = a.aktiv === false ? 1 : 0;
      const bAct = b.aktiv === false ? 1 : 0;
      if (aAct !== bAct) return aAct - bAct;
      return `${a.vorname} ${a.nachname}`.localeCompare(`${b.vorname} ${b.nachname}`, 'de');
    });

  const gridEl = document.getElementById('employeesDirectoryGrid');
  const countEl = document.getElementById('employeesDirectoryCount');
  if (countEl) countEl.textContent = `${filtered.length} ${filtered.length === 1 ? 'Person' : 'Personen'}`;
  if (!gridEl) return;

  if (filtered.length === 0) {
    gridEl.innerHTML = '<div class="dash-empty" style="grid-column:1/-1;">Keine Mitarbeiter gefunden.</div>';
    return;
  }

  gridEl.innerHTML = filtered.map(m => {
    const mid = Number(m.id);
    const isSelf = mid === selfId;
    const isInactive = m.aktiv === false;
    const open = openByEmp.get(mid) || 0;
    const done = doneByEmp.get(mid) || 0;
    const pCnt = projCountByEmp.get(mid) || 0;
    const initials = getInitials(m.vorname, m.nachname, `${m.vorname} ${m.nachname}`);
    const roleLabel = m.rolle === 'vorgesetzter' ? 'Vorgesetzte/r' : 'Mitarbeiter/in';
    return `
      <div class="employee-profile-card ${isInactive ? 'is-inactive' : ''}">
        <div class="employee-profile-top">
          <span class="emp-avatar ${isSelf ? 'is-selected' : ''} ${getAvatarUrlForPerson(m) ? 'has-img' : ''}">${renderAvatarInnerHtml(m, initials)}</span>
          <div class="min-w-0 flex-1">
            <div class="employee-profile-name">${escapeHtml(m.vorname)} ${escapeHtml(m.nachname)}${isSelf ? ' (Du)' : ''}</div>
            <div class="employee-profile-sub">${escapeHtml(m.abteilung || 'Keine Abteilung')} · ${escapeHtml(roleLabel)}</div>
          </div>
          ${isInactive ? '<span class="dash-pill is-overdue">Inaktiv</span>' : ''}
        </div>
        <div class="employee-profile-metrics">
          <span class="dash-pill ${open > 0 ? 'is-high' : 'is-done'}">${open} offen</span>
          <span class="dash-pill is-info">${done} erledigt</span>
          <span class="task-mini-stat" style="padding:2px 8px;font-size:10.5px;"><strong>${pCnt}</strong> Projekte</span>
        </div>
        <div class="employee-profile-actions">
          ${!isSelf ? `<button type="button" class="ds-btn-ghost" style="padding:5px 10px;font-size:11.5px;" data-onclick="selectEmployeeFilter(${mid})">Aufgaben</button>` : ''}
          ${!isSelf && !isInactive ? `<button type="button" class="ds-btn-ghost" style="padding:5px 10px;font-size:11.5px;" data-onclick="openDirectChat(${mid})">Chat</button>` : ''}
          <button type="button" class="ds-btn-ghost" style="padding:5px 10px;font-size:11.5px;margin-left:auto;" data-onclick="openEmployeeEditModal(${mid})">Verwalten</button>
        </div>
      </div>
    `;
  }).join('');
}

function syncSidebarUserAvatar() {
  const avEl = document.getElementById('sidebarUserAvatar');
  if (!avEl || !currentUser) return;
  const initials = getInitials(currentUser.vorname, currentUser.nachname, `${currentUser.vorname} ${currentUser.nachname}`);
  const hasImg = Boolean(getAvatarUrlForPerson(currentUser));
  avEl.classList.toggle('has-img', hasImg);
  avEl.innerHTML = renderAvatarInnerHtml(currentUser, initials);
}

function triggerAvatarPicker() {
  const inp = document.getElementById('avatarFileInput');
  if (inp) inp.click();
}

async function handleAvatarFileSelected(inputEl) {
  const file = inputEl?.files?.[0];
  if (inputEl) inputEl.value = '';
  if (!file || !currentUser) return;
  if (file.size > 5 * 1024 * 1024) {
    showToast('Das Bild darf maximal 5 MB groß sein.', true);
    return;
  }
  const allowed = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
  if (!allowed.includes(file.type)) {
    showToast('Nur JPG, PNG, WebP oder GIF Bilder sind erlaubt.', true);
    return;
  }
  try {
    const fd = new FormData();
    fd.append('bild', file, file.name);
    const headers = {};
    const token = getToken();
    if (token) headers['Authorization'] = `Bearer ${token}`;
    const res = await fetch('/api/profilbild', { method: 'POST', headers, body: fd });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Profilbild konnte nicht hochgeladen werden');

    currentUser.hat_profilbild = true;
    currentUser.profilbild_version = Number(data.profilbild_version || 1);
    sessionStorage.setItem('becker_user', JSON.stringify(currentUser));

    const selfEntry = allMitarbeiter.find(m => Number(m.id) === Number(currentUser.id));
    if (selfEntry) {
      selfEntry.hat_profilbild = true;
      selfEntry.profilbild_version = currentUser.profilbild_version;
    }

    syncSidebarUserAvatar();
    renderSettingsView();
    if (activeView === 'employees') renderEmployeesDirectory();
    showToast('Profilbild aktualisiert.');
  } catch (err) {
    showToast(err.message || 'Upload fehlgeschlagen.', true);
  }
}

async function removeUserAvatar() {
  if (!currentUser || !currentUser.hat_profilbild) return;
  try {
    const data = await apiFetch('/api/profilbild', { method: 'DELETE' });
    currentUser.hat_profilbild = false;
    currentUser.profilbild_version = Number(data.profilbild_version || 0);
    sessionStorage.setItem('becker_user', JSON.stringify(currentUser));

    const selfEntry = allMitarbeiter.find(m => Number(m.id) === Number(currentUser.id));
    if (selfEntry) {
      selfEntry.hat_profilbild = false;
      selfEntry.profilbild_version = currentUser.profilbild_version;
    }

    syncSidebarUserAvatar();
    renderSettingsView();
    if (activeView === 'employees') renderEmployeesDirectory();
    showToast('Profilbild entfernt.');
  } catch (err) {
    showToast(err.message || 'Entfernen fehlgeschlagen.', true);
  }
}

function renderSettingsView() {
  const root = document.getElementById('settingsView');
  if (!root || !currentUser) return;
  const roleLabel = currentUser.rolle === 'vorgesetzter' ? 'Vorgesetzte/r' : 'Mitarbeiter/in';
  const collapsed = Boolean(document.getElementById('appShell')?.classList.contains('sidebar-collapsed'));
  const initials = getInitials(currentUser.vorname, currentUser.nachname, `${currentUser.vorname} ${currentUser.nachname}`);
  const hasImg = Boolean(getAvatarUrlForPerson(currentUser));

  root.innerHTML = `
    <div class="settings-grid">
      <div class="settings-card">
        <div>
          <h3 class="settings-card-title">Mein Profil</h3>
          <p class="settings-card-sub">Profilbild und angemeldetes Benutzerkonto</p>
        </div>
        <div class="settings-avatar-row">
          <span id="settingsAvatarPreview" class="settings-avatar-lg ${hasImg ? 'has-img' : ''}">${renderAvatarInnerHtml(currentUser, initials)}</span>
          <div class="settings-avatar-actions">
            <input id="avatarFileInput" type="file" accept="image/jpeg,image/png,image/webp,image/gif" class="hidden" data-onchange="handleAvatarFileSelected(this)" />
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <button type="button" class="ds-btn-primary" data-onclick="triggerAvatarPicker()">Profilbild hochladen</button>
              ${hasImg ? '<button type="button" class="ds-btn-ghost" style="color:var(--ds-danger);" data-onclick="removeUserAvatar()">Entfernen</button>' : ''}
            </div>
            <div class="settings-row-desc">JPG, PNG, WebP oder GIF · max. 5 MB</div>
          </div>
        </div>
        <dl class="settings-kv">
          <dt>Name</dt>
          <dd>${escapeHtml(currentUser.vorname)} ${escapeHtml(currentUser.nachname)}</dd>
          <dt>E-Mail</dt>
          <dd>${escapeHtml(currentUser.email || '—')}</dd>
          <dt>Rolle</dt>
          <dd>${escapeHtml(roleLabel)}</dd>
          <dt>Abteilung</dt>
          <dd>${escapeHtml(currentUser.abteilung || 'Nicht zugewiesen')}</dd>
        </dl>
        <div style="display:flex;gap:8px;flex-wrap:wrap;padding-top:8px;border-top:1px solid var(--ds-border);">
          <button type="button" class="ds-btn-ghost" data-onclick="openPasswordDialog()">Passwort ändern</button>
          <button type="button" class="ds-btn-ghost" style="color:var(--ds-danger);" data-onclick="logout()">Abmelden</button>
        </div>
      </div>

      <div class="settings-card">
        <div>
          <h3 class="settings-card-title">Darstellung &amp; Benachrichtigungen</h3>
          <p class="settings-card-sub">Persönliche Einstellungen für dieses Gerät</p>
        </div>
        <div>
          <div class="settings-row">
            <div>
              <div class="settings-row-label">Benachrichtigungston</div>
              <div class="settings-row-desc">Ton bei neuen Aufgaben- und Direktnachrichten</div>
            </div>
            <button type="button" id="settingsSoundBtn" class="ds-btn-ghost" data-onclick="toggleSoundFromSettings()">
              ${soundEnabled ? 'Ton an' : 'Ton aus'}
            </button>
          </div>
          <div class="settings-row">
            <div>
              <div class="settings-row-label">Linke Sidebar</div>
              <div class="settings-row-desc">Kompakte Symbolleiste oder volle Breite</div>
            </div>
            <button type="button" id="settingsSidebarToggleBtn" class="ds-btn-ghost" data-onclick="toggleSidebarCollapse()">
              ${collapsed ? 'Ausklappen' : 'Einklappen'}
            </button>
          </div>
        </div>
      </div>
    </div>
  `;
}

function toggleSoundFromSettings() {
  toggleNotificationSound();
  syncSettingsSoundButton();
}

function syncSettingsSoundButton() {
  const btn = document.getElementById('settingsSoundBtn');
  if (btn) btn.textContent = soundEnabled ? 'Ton an' : 'Ton aus';
}
