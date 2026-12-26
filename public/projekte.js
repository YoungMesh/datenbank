const MAX_PROJECT_FILE_BYTES = 50 * 1024 * 1024;
const PROJECT_COLORS = [
  '#0071e3', '#248a52', '#9c6b2e', '#6e56cf', '#c9302c', '#0e7490', '#515154'
];
const PROJECT_STATUS_LABELS = {
  aktiv: 'Aktiv',
  abgeschlossen: 'Abgeschlossen',
  archiviert: 'Archiviert'
};

let projects = [];
let activeProjectId = null;
let activeProjectSubTab = 'tasks';
let projectTasks = [];
let projectSearchQuery = '';
let projectStatusFilter = 'aktiv';

let projectContacts = [];
let projectModalMode = 'create';
let projectModalColor = '#0071e3';
let projectModalSelectedMemberIds = new Set();
let projectModalMemberSearch = '';
let projectIsSaving = false;

let projectMemberAddSearch = '';

let projectChatMessages = [];
let projectFiles = [];
let projectChatSnapshot = '';
let projectChatDraftById = new Map();
let projectPendingFile = null;
let projectIsUploading = false;
let projectIsSendingChat = false;
let projectChatPollTimer = null;
let projectLastSeenMsgIdById = new Map();
let projectDropzoneBound = false;

function resetProjectsState() {
  stopProjectChatPolling();
  projects = [];
  activeProjectId = null;
  activeProjectSubTab = 'tasks';
  projectTasks = [];
  projectSearchQuery = '';
  projectStatusFilter = 'aktiv';
  projectContacts = [];
  projectModalMode = 'create';
  projectModalColor = '#0071e3';
  projectModalSelectedMemberIds = new Set();
  projectModalMemberSearch = '';
  projectIsSaving = false;
  projectMemberAddSearch = '';
  projectChatMessages = [];
  projectFiles = [];
  projectChatSnapshot = '';
  projectChatDraftById = new Map();
  projectPendingFile = null;
  projectIsUploading = false;
  projectIsSendingChat = false;
  projectLastSeenMsgIdById = new Map();

  const searchEl = document.getElementById('projectSearchInput');
  if (searchEl) searchEl.value = '';
  const statusEl = document.getElementById('projectStatusFilter');
  if (statusEl) statusEl.value = 'aktiv';
  clearProjectPendingFile();
  closeProjectModal();
}

function getSafeProjectColor(color) {
  return PROJECT_COLORS.includes(color) ? color : '#0071e3';
}

function getActiveProject() {
  if (activeProjectId === null) return null;
  return projects.find(p => Number(p.id) === Number(activeProjectId)) || null;
}

function formatFileSize(bytes) {
  const b = Math.max(0, Number(bytes) || 0);
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1).replace('.', ',')} KB`;
  return `${(b / (1024 * 1024)).toFixed(2).replace('.', ',')} MB`;
}

function getFileIcon(filename, mimeType) {
  const ext = String(filename || '').split('.').pop().toLowerCase();
  const mime = String(mimeType || '').toLowerCase();
  if (mime.startsWith('image/') || ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'heic'].includes(ext)) return '🖼️';
  if (mime === 'application/pdf' || ext === 'pdf') return '📕';
  if (['doc', 'docx', 'odt', 'rtf', 'txt', 'md'].includes(ext)) return '📄';
  if (['xls', 'xlsx', 'csv', 'ods'].includes(ext)) return '📊';
  if (['ppt', 'pptx', 'odp', 'key'].includes(ext)) return '📽️';
  if (['zip', 'rar', '7z', 'tar', 'gz'].includes(ext)) return '🗜️';
  if (mime.startsWith('video/') || ['mp4', 'mov', 'avi', 'mkv', 'webm'].includes(ext)) return '🎬';
  if (mime.startsWith('audio/') || ['mp3', 'wav', 'm4a', 'ogg'].includes(ext)) return '🎵';
  if (['dwg', 'dxf', 'step', 'stp', 'stl', 'igs', 'iges'].includes(ext)) return '📐';
  return '📎';
}

function stopProjectChatPolling() {
  if (projectChatPollTimer) {
    clearInterval(projectChatPollTimer);
    projectChatPollTimer = null;
  }
}

function startProjectChatPolling() {
  stopProjectChatPolling();
  projectChatPollTimer = setInterval(() => {
    if (!currentUser || activeView !== 'projects' || activeProjectId === null || activeProjectSubTab !== 'chat') {
      stopProjectChatPolling();
      return;
    }
    loadProjectChat(activeProjectId, { silent: true });
  }, 4000);
}

async function ensureProjectContacts() {
  if (!currentUser) return [];
  try {
    const data = await apiFetch('/api/kontakte');
    projectContacts = Array.isArray(data) ? data : [];
  } catch (_) {}
  return projectContacts;
}

async function loadProjects({ silent = false } = {}) {
  if (!currentUser) return;
  try {
    const list = await apiFetch('/api/projekte');
    projects = Array.isArray(list) ? list : [];
    updateProjectNavBadge();
    if (activeView === 'projects') {
      if (activeProjectId === null) {
        renderProjectsGrid();
      } else {
        const current = getActiveProject();
        if (!current) {
          closeActiveProject();
        } else {
          renderActiveProjectHeader();
          if (activeProjectSubTab === 'members') renderProjectMembersView();
        }
      }
    }
  } catch (err) {
    if (!silent) showToast(err.message || 'Projekte konnten nicht geladen werden.', true);
  }
}

function updateProjectNavBadge() {
  const totalUnread = projects.reduce((sum, p) => sum + Math.max(0, Number(p.chat_ungelesen || 0)), 0);
  const badge = document.getElementById('tabProjectsCount');
  if (badge) {
    badge.textContent = totalUnread;
    badge.classList.toggle('has-open', totalUnread > 0);
  }
  if (typeof syncSidebarBadges === 'function') syncSidebarBadges();
  const activeProj = getActiveProject();
  const subBadge = document.getElementById('projSubChatBadge');
  if (subBadge && activeProj) {
    const cnt = Math.max(0, Number(activeProj.chat_ungelesen || 0));
    subBadge.textContent = cnt;
    subBadge.classList.toggle('has-open', cnt > 0);
  }
}

function onProjectSearchInput(val) {
  projectSearchQuery = val || '';
  renderProjectsGrid();
}

function onProjectStatusFilterChange(val) {
  projectStatusFilter = val || 'aktiv';
  renderProjectsGrid();
}

function renderProjectsGrid() {
  const gridEl = document.getElementById('projectsGrid');
  if (!gridEl) return;

  const filtered = projects.filter(p => {
    if (projectStatusFilter !== 'alle' && p.status !== projectStatusFilter) return false;
    if (projectSearchQuery.trim()) {
      const hay = `${p.name} ${p.beschreibung || ''} ${(p.mitglieder || []).map(m => m.name).join(' ')}`;
      if (!matchesSearchTokens(projectSearchQuery, hay)) return false;
    }
    return true;
  });

  if (filtered.length === 0) {
    const emptyMsg = projects.length === 0
      ? 'Noch keine Projekte angelegt. Erstellen Sie das erste Projekt, um Aufgaben, Kalender, Chat und Dateien zentral zu verwalten.'
      : 'Keine Projekte für diesen Filter gefunden.';
    gridEl.innerHTML = `
      <div class="projects-empty-card">
        <div class="text-3xl mb-2" aria-hidden="true">📁</div>
        <h3 class="text-base font-semibold text-ink">Keine Projekte angezeigt</h3>
        <p class="text-xs text-muted mt-1 max-w-md mx-auto">${escapeHtml(emptyMsg)}</p>
        ${projects.length === 0 ? `<button type="button" data-onclick="openCreateProjectModal()" class="cal-primary-btn mt-4">+ Erstes Projekt erstellen</button>` : ''}
      </div>
    `;
    return;
  }

  gridEl.innerHTML = filtered.map(p => {
    const pid = Number(p.id);
    const color = getSafeProjectColor(p.farbe);
    const statusLabel = PROJECT_STATUS_LABELS[p.status] || p.status;
    const members = Array.isArray(p.mitglieder) ? p.mitglieder : [];
    const shownMembers = members.slice(0, 5);
    const extraCount = Math.max(0, members.length - shownMembers.length);
    const totalTasks = Number(p.aufgaben_gesamt || 0);
    const openTasks = Number(p.aufgaben_offen || 0);
    const doneTasks = Number(p.aufgaben_erledigt || 0);
    const pct = totalTasks > 0 ? Math.round((doneTasks / totalTasks) * 100) : 0;
    const unread = Number(p.chat_ungelesen || 0);

    return `
      <button type="button" data-onclick="openProject(${pid})" class="project-card">
        <span class="project-card-accent" style="background:${color}"></span>
        <div class="project-card-head">
          <div class="min-w-0">
            <div class="flex items-center gap-2">
              <span class="project-dot" style="background:${color}"></span>
              <h3 class="project-card-title truncate">${escapeHtml(p.name)}</h3>
            </div>
            <span class="project-status-pill is-${escapeHtml(p.status)}">${escapeHtml(statusLabel)}</span>
          </div>
          ${unread > 0 ? `<span class="project-unread-pill">${unread} neu</span>` : ''}
        </div>

        <p class="project-card-desc">${p.beschreibung ? escapeHtml(p.beschreibung) : 'Keine Beschreibung hinterlegt.'}</p>

        <div class="project-progress-wrap">
          <div class="flex items-center justify-between text-[11px] text-muted mb-1">
            <span>${openTasks} offen · ${doneTasks} erledigt</span>
            <span class="font-semibold text-ink">${pct}%</span>
          </div>
          <div class="project-progress-track">
            <div class="project-progress-fill" style="width:${pct}%;background:${color}"></div>
          </div>
        </div>

        <div class="project-card-foot">
          <div class="project-avatar-stack">
            ${shownMembers.map(m => `<span class="project-mini-avatar" title="${escapeHtml(m.name)}">${escapeHtml(getInitials(m.vorname, m.nachname, m.name))}</span>`).join('')}
            ${extraCount > 0 ? `<span class="project-mini-avatar is-more">+${extraCount}</span>` : ''}
          </div>
          <div class="project-card-metrics">
            <span title="Aufgaben">✓ ${totalTasks}</span>
            <span title="Nachrichten">💬 ${Number(p.chat_anzahl || 0)}</span>
            <span title="Dateien">📎 ${Number(p.dateien_anzahl || 0)}</span>
          </div>
        </div>
      </button>
    `;
  }).join('');
}

async function openProject(projektId, subTab = 'overview') {
  const pid = Number(projektId);
  if (!currentUser || !Number.isInteger(pid) || pid <= 0) return;

  activeView = 'projects';
  activeProjectId = pid;
  activeProjectSubTab = ['overview', 'tasks', 'calendar', 'chat', 'files', 'members'].includes(subTab) ? subTab : 'overview';
  projectTasks = [];
  projectChatMessages = [];
  projectFiles = [];
  projectChatSnapshot = '';
  projectPendingFile = null;
  clearProjectPendingFile();

  openPopoverTaskId = null;
  openInfoTaskId = null;
  openChatTaskId = null;
  stopChatPolling();
  stopProjectChatPolling();

  if (!projects.some(p => Number(p.id) === pid)) {
    await loadProjects({ silent: true });
  }
  const proj = getActiveProject();
  if (!proj) {
    try {
      const single = await apiFetch(`/api/projekte/${pid}`);
      projects = [single, ...projects.filter(p => Number(p.id) !== pid)];
    } catch (err) {
      showToast(err.message || 'Projekt konnte nicht geöffnet werden.', true);
      activeProjectId = null;
      updateViewTabsUI();
      renderProjectsGrid();
      return;
    }
  }

  updateViewTabsUI();
  renderActiveProjectHeader();
  bindProjectDropzone();
  await loadProjectTasks({ force: true });

  if (activeProjectSubTab === 'overview') {
    renderProjectOverview();
  } else if (activeProjectSubTab === 'chat' || activeProjectSubTab === 'files') {
    await loadProjectChat(pid, { force: true, scrollToBottom: activeProjectSubTab === 'chat' });
    if (activeProjectSubTab === 'chat') startProjectChatPolling();
  } else if (activeProjectSubTab === 'members') {
    await ensureProjectContacts();
    renderProjectMembersView();
  } else if (activeProjectSubTab === 'calendar') {
    renderCalendar();
  }
}

function closeActiveProject() {
  stopProjectChatPolling();
  activeProjectId = null;
  activeProjectSubTab = 'tasks';
  projectTasks = [];
  projectChatMessages = [];
  projectFiles = [];
  projectChatSnapshot = '';
  clearProjectPendingFile();
  openPopoverTaskId = null;
  openInfoTaskId = null;
  openChatTaskId = null;
  stopChatPolling();
  updateViewTabsUI();
  renderProjectsGrid();
  loadProjects({ silent: true });
  loadTasks({ silent: true });
}

async function setProjectSubTab(subTab) {
  if (activeProjectId === null) return;
  const next = ['overview', 'tasks', 'calendar', 'chat', 'files', 'members'].includes(subTab) ? subTab : 'overview';
  activeProjectSubTab = next;

  openPopoverTaskId = null;
  openInfoTaskId = null;
  openChatTaskId = null;
  stopChatPolling();
  stopProjectChatPolling();

  updateViewTabsUI();
  renderActiveProjectHeader();

  if (next === 'overview') {
    await loadProjectTasks({ force: true });
    renderProjectOverview();
  } else if (next === 'tasks') {
    await loadProjectTasks({ force: true });
  } else if (next === 'calendar') {
    await loadProjectTasks({ force: true });
    renderCalendar();
  } else if (next === 'chat' || next === 'files') {
    bindProjectDropzone();
    const draft = projectChatDraftById.get(Number(activeProjectId)) || '';
    const input = document.getElementById('projectChatInput');
    if (input) input.value = draft;
    await loadProjectChat(activeProjectId, { force: true, scrollToBottom: next === 'chat' });
    if (next === 'chat') startProjectChatPolling();
  } else if (next === 'members') {
    await ensureProjectContacts();
    renderProjectMembersView();
  }
}

function renderProjectOverview() {
  const root = document.getElementById('projectOverviewView');
  const proj = getActiveProject();
  if (!root || !proj) return;

  const pid = Number(proj.id);
  const color = getSafeProjectColor(proj.farbe);
  const total = projectTasks.length || Number(proj.aufgaben_gesamt || 0);
  const open = projectTasks.length > 0
    ? projectTasks.filter(t => t.status !== 'erledigt').length
    : Number(proj.aufgaben_offen || 0);
  const done = Math.max(0, total - open);
  const pct = total > 0 ? Math.round((done / total) * 100) : 0;
  const members = Array.isArray(proj.mitglieder) ? proj.mitglieder : [];
  const recent = [...projectTasks]
    .sort((a, b) => new Date(b.erledigt_am || b.erteilt_am || 0) - new Date(a.erledigt_am || a.erteilt_am || 0))
    .slice(0, 5);

  root.innerHTML = `
    <div class="proj-overview-grid">
      <div class="dash-panel">
        <div class="dash-panel-head">
          <h3 class="dash-panel-title">Projektfortschritt</h3>
          <span class="dash-pill is-info">${pct} % abgeschlossen</span>
        </div>
        <div class="dash-progress-track" style="height:8px;margin-top:0;">
          <div class="dash-progress-fill" style="width:${pct}%;background:${color};"></div>
        </div>
        <div class="proj-overview-stats">
          <div class="proj-overview-stat">
            <div class="proj-overview-stat-label">Gesamt</div>
            <div class="proj-overview-stat-val">${total}</div>
          </div>
          <div class="proj-overview-stat">
            <div class="proj-overview-stat-label">Offen</div>
            <div class="proj-overview-stat-val" style="color:var(--ds-warning);">${open}</div>
          </div>
          <div class="proj-overview-stat">
            <div class="proj-overview-stat-label">Erledigt</div>
            <div class="proj-overview-stat-val" style="color:var(--ds-success);">${done}</div>
          </div>
        </div>
        <div class="dash-panel-head" style="margin-top:6px;">
          <h3 class="dash-panel-title">Letzte Aktivitäten</h3>
          <button type="button" class="dash-panel-link" data-onclick="setProjectSubTab('tasks')">Zu den Aufgaben →</button>
        </div>
        <div class="dash-list">
          ${recent.length === 0 ? '<div class="dash-empty">Noch keine Aufgaben in diesem Projekt.</div>' : recent.map(t => {
            const isDone = t.status === 'erledigt';
            return `
              <button type="button" class="dash-list-item" data-onclick="openDashboardTask(${Number(t.id)})">
                <div class="dash-item-main">
                  <div class="dash-item-title">${escapeHtml(t.titel)}</div>
                  <div class="dash-item-meta">${isDone ? 'Erledigt' : 'Offen'} · ${escapeHtml(t.empfaenger_name)}</div>
                </div>
                <span class="dash-pill ${isDone ? 'is-done' : 'is-info'}">${isDone ? 'Erledigt' : escapeHtml(t.prioritaet)}</span>
              </button>
            `;
          }).join('')}
        </div>
      </div>

      <div class="dash-side-stack">
        <div class="dash-panel">
          <div class="dash-panel-head">
            <h3 class="dash-panel-title">Projektmitglieder (${members.length})</h3>
            <button type="button" class="dash-panel-link" data-onclick="setProjectSubTab('members')">Verwalten →</button>
          </div>
          <div class="dash-list">
            ${members.length === 0 ? '<div class="dash-empty">Keine Mitglieder zugeordnet.</div>' : members.slice(0, 6).map(m => `
              <div class="dash-list-item" style="cursor:default;">
                <span class="emp-avatar" style="width:28px;height:28px;font-size:10.5px;">${escapeHtml(getInitials(m.vorname, m.nachname, m.name))}</span>
                <div class="dash-item-main">
                  <div class="dash-item-title">${escapeHtml(m.name)}</div>
                  <div class="dash-item-meta">${escapeHtml(m.abteilung || (m.projekt_rolle === 'leitung' ? 'Projektleitung' : 'Mitglied'))}</div>
                </div>
              </div>
            `).join('')}
          </div>
        </div>

        <div class="dash-panel">
          <div class="dash-panel-head">
            <h3 class="dash-panel-title">Schnellzugriff</h3>
          </div>
          <div style="display:flex;flex-wrap:wrap;gap:8px;">
            <button type="button" class="ds-btn-primary" data-onclick="openCreateTaskDrawer()">+ Aufgabe</button>
            <button type="button" class="ds-btn-ghost" data-onclick="setProjectSubTab('chat')">Nachrichten</button>
            <button type="button" class="ds-btn-ghost" data-onclick="setProjectSubTab('files')">Dateien (${Number(proj.dateien_anzahl || projectFiles.length || 0)})</button>
            <button type="button" class="ds-btn-ghost" data-onclick="setProjectSubTab('calendar')">Kalender</button>
          </div>
        </div>
      </div>
    </div>
  `;
}

function renderActiveProjectHeader() {
  const el = document.getElementById('activeProjectHeader');
  const proj = getActiveProject();
  if (!el || !proj) return;

  const pid = Number(proj.id);
  const color = getSafeProjectColor(proj.farbe);
  const statusLabel = PROJECT_STATUS_LABELS[proj.status] || proj.status;
  const openTasks = projectTasks.length > 0
    ? projectTasks.filter(t => t.status !== 'erledigt').length
    : Number(proj.aufgaben_offen || 0);
  const unreadChat = activeProjectSubTab === 'chat' ? 0 : Math.max(0, Number(proj.chat_ungelesen || 0));
  const membersCount = Array.isArray(proj.mitglieder) ? proj.mitglieder.length : 0;

  el.innerHTML = `
    <div class="project-header-top">
      <div class="min-w-0 flex-1">
        <button type="button" data-onclick="closeActiveProject()" class="project-back-link">
          ← Alle Projekte
        </button>
        <div class="flex flex-wrap items-center gap-2.5 mt-1.5">
          <span class="project-dot-lg" style="background:${color}"></span>
          <h2 class="font-serif text-xl sm:text-2xl font-medium text-ink truncate">${escapeHtml(proj.name)}</h2>
          <span class="project-status-pill is-${escapeHtml(proj.status)}">${escapeHtml(statusLabel)}</span>
        </div>
        ${proj.beschreibung ? `<p class="text-xs sm:text-sm text-muted mt-1.5 max-w-3xl leading-relaxed">${escapeHtml(proj.beschreibung)}</p>` : ''}
      </div>
      ${proj.kann_verwalten ? `
        <div class="flex items-center gap-2 flex-shrink-0">
          <button type="button" data-onclick="openEditProjectModal(${pid})" class="cal-ghost-btn">Bearbeiten</button>
          <button type="button" data-onclick="deleteProject(${pid})" class="cal-ghost-btn text-red-600" title="Projekt löschen">Löschen</button>
        </div>
      ` : ''}
    </div>

    <div class="project-subtabs" role="tablist" aria-label="Projektbereich">
      <button type="button" role="tab" aria-selected="${activeProjectSubTab === 'overview'}" data-onclick="setProjectSubTab('overview')" class="project-subtab-btn ${activeProjectSubTab === 'overview' ? 'active' : ''}">
        <span>Übersicht</span>
      </button>
      <button type="button" role="tab" aria-selected="${activeProjectSubTab === 'tasks'}" data-onclick="setProjectSubTab('tasks')" class="project-subtab-btn ${activeProjectSubTab === 'tasks' ? 'active' : ''}">
        <span>Aufgaben</span>
        <span class="tab-badge ${openTasks > 0 ? 'has-open' : ''}">${openTasks}</span>
      </button>
      <button type="button" role="tab" aria-selected="${activeProjectSubTab === 'calendar'}" data-onclick="setProjectSubTab('calendar')" class="project-subtab-btn ${activeProjectSubTab === 'calendar' ? 'active' : ''}">
        <span>Kalender</span>
      </button>
      <button type="button" role="tab" aria-selected="${activeProjectSubTab === 'chat'}" data-onclick="setProjectSubTab('chat')" class="project-subtab-btn ${activeProjectSubTab === 'chat' ? 'active' : ''}">
        <span>Nachrichten</span>
        <span id="projSubChatBadge" class="tab-badge ${unreadChat > 0 ? 'has-open' : ''}">${unreadChat}</span>
      </button>
      <button type="button" role="tab" aria-selected="${activeProjectSubTab === 'files'}" data-onclick="setProjectSubTab('files')" class="project-subtab-btn ${activeProjectSubTab === 'files' ? 'active' : ''}">
        <span>Dateien</span>
        <span class="tab-badge">${Number(proj.dateien_anzahl || projectFiles.length || 0)}</span>
      </button>
      <button type="button" role="tab" aria-selected="${activeProjectSubTab === 'members'}" data-onclick="setProjectSubTab('members')" class="project-subtab-btn ${activeProjectSubTab === 'members' ? 'active' : ''}">
        <span>Mitglieder</span>
        <span class="tab-badge">${membersCount}</span>
      </button>
    </div>
  `;
}

async function loadProjectTasks({ silent = false, force = false } = {}) {
  if (!currentUser || activeProjectId === null) return;
  const pid = activeProjectId;
  try {
    const fresh = await apiFetch(`/api/projekte/${pid}/aufgaben`);
    if (activeProjectId !== pid) return;
    projectTasks = Array.isArray(fresh) ? fresh : [];
    const proj = getActiveProject();
    if (proj) {
      proj.aufgaben_gesamt = projectTasks.length;
      proj.aufgaben_offen = projectTasks.filter(t => t.status !== 'erledigt').length;
      proj.aufgaben_erledigt = projectTasks.filter(t => t.status === 'erledigt').length;
    }
    renderActiveProjectHeader();
    if (activeView === 'projects' && activeProjectSubTab === 'tasks') {
      renderTasks({ animateNew: !force && hasLoadedInitialTasks });
    } else if (activeView === 'projects' && activeProjectSubTab === 'calendar') {
      renderCalendar();
    }
  } catch (err) {
    if (!silent) showToast(err.message || 'Projektaufgaben konnten nicht geladen werden.', true);
  }
}

function renderProjectColorPicker() {
  const wrap = document.getElementById('projectColorPicker');
  if (!wrap) return;
  wrap.innerHTML = PROJECT_COLORS.map(color => `
    <button
      type="button"
      data-onclick="selectProjectColor('${color}')"
      class="project-color-swatch ${projectModalColor === color ? 'is-selected' : ''}"
      style="background:${color}"
      aria-label="Farbe ${color}"
      aria-pressed="${projectModalColor === color}"
    ></button>
  `).join('');
}

function selectProjectColor(color) {
  projectModalColor = getSafeProjectColor(color);
  renderProjectColorPicker();
}

function renderProjectModalMembers() {
  const listEl = document.getElementById('projectModalMemberList');
  if (!listEl || !currentUser) return;
  const selfId = Number(currentUser.id);
  const candidates = projectContacts.filter(c => {
    if (Number(c.id) === selfId) return false;
    return matchesSearchTokens(projectModalMemberSearch, `${c.vorname} ${c.nachname} ${c.abteilung || ''}`);
  });
  if (candidates.length === 0) {
    listEl.innerHTML = '<div class="picker-empty">Keine weiteren Mitarbeiter gefunden.</div>';
    return;
  }
  listEl.innerHTML = candidates.slice(0, MAX_PICKER_ROWS).map(c =>
    renderAssigneeCheckboxRow({
      employee: c,
      isChecked: projectModalSelectedMemberIds.has(Number(c.id)),
      subText: c.abteilung || '',
      onChangeCode: `toggleProjectModalMember(${Number(c.id)}, this.checked, this)`
    })
  ).join('') + renderPickerTruncNote(candidates.length);
}

function onProjectModalMemberSearch(val) {
  projectModalMemberSearch = val || '';
  renderProjectModalMembers();
}

function toggleProjectModalMember(empId, checked, checkboxEl) {
  const idNum = Number(empId);
  if (checked) projectModalSelectedMemberIds.add(idNum);
  else projectModalSelectedMemberIds.delete(idNum);
  const row = checkboxEl?.closest('label');
  if (row) {
    row.classList.toggle('is-checked', checked);
    row.querySelector('.emp-avatar')?.classList.toggle('is-selected', checked);
  }
}

async function openCreateProjectModal() {
  projectModalMode = 'create';
  projectModalColor = PROJECT_COLORS[0];
  projectModalSelectedMemberIds = new Set();
  projectModalMemberSearch = '';

  document.getElementById('projectModalTitle').textContent = 'Neues Projekt anlegen';
  document.getElementById('projectModalSubmitBtn').textContent = 'Projekt erstellen';
  document.getElementById('projectNameInput').value = '';
  document.getElementById('projectDescInput').value = '';
  document.getElementById('projectStatusWrap').classList.add('hidden');
  document.getElementById('projectMembersPickerWrap').classList.remove('hidden');
  document.getElementById('projectModalMemberSearch').value = '';
  renderProjectColorPicker();

  document.getElementById('projectModal').classList.remove('hidden');
  await ensureProjectContacts();
  renderProjectModalMembers();
  if (canAutoFocusSearch()) setTimeout(() => document.getElementById('projectNameInput')?.focus(), 10);
}

function openEditProjectModal(projektId) {
  const proj = projects.find(p => Number(p.id) === Number(projektId));
  if (!proj) return;
  projectModalMode = 'edit';
  projectModalColor = getSafeProjectColor(proj.farbe);

  document.getElementById('projectModalTitle').textContent = 'Projekt bearbeiten';
  document.getElementById('projectModalSubmitBtn').textContent = 'Änderungen speichern';
  document.getElementById('projectNameInput').value = proj.name || '';
  document.getElementById('projectDescInput').value = proj.beschreibung || '';
  document.getElementById('projectStatusSelect').value = proj.status || 'aktiv';
  document.getElementById('projectStatusWrap').classList.remove('hidden');
  document.getElementById('projectMembersPickerWrap').classList.add('hidden');
  renderProjectColorPicker();
  document.getElementById('projectModal').classList.remove('hidden');
  if (canAutoFocusSearch()) setTimeout(() => document.getElementById('projectNameInput')?.focus(), 10);
}

function closeProjectModal() {
  document.getElementById('projectModal')?.classList.add('hidden');
}

async function handleProjectModalSubmit(e) {
  e.preventDefault();
  if (!currentUser || projectIsSaving) return;
  const name = document.getElementById('projectNameInput').value.trim();
  const beschreibung = document.getElementById('projectDescInput').value.trim();
  if (!name) return showToast('Bitte einen Projektnamen eingeben.', true);

  const btn = document.getElementById('projectModalSubmitBtn');
  projectIsSaving = true;
  if (btn) btn.disabled = true;

  try {
    if (projectModalMode === 'create') {
      const created = await apiFetch('/api/projekte', {
        method: 'POST',
        body: JSON.stringify({
          name,
          beschreibung,
          farbe: projectModalColor,
          mitglieder_ids: Array.from(projectModalSelectedMemberIds)
        })
      });
      projects = [created, ...projects.filter(p => Number(p.id) !== Number(created.id))];
      closeProjectModal();
      showToast(`Projekt „${created.name}“ erstellt.`);
      await openProject(created.id, 'tasks');
    } else {
      const pid = activeProjectId;
      const status = document.getElementById('projectStatusSelect').value;
      const updated = await apiFetch(`/api/projekte/${pid}`, {
        method: 'PATCH',
        body: JSON.stringify({
          name,
          beschreibung,
          farbe: projectModalColor,
          status
        })
      });
      projects = projects.map(p => Number(p.id) === Number(pid) ? updated : p);
      closeProjectModal();
      renderActiveProjectHeader();
      showToast('Projekt aktualisiert.');
    }
  } catch (err) {
    showToast(err.message || 'Projekt konnte nicht gespeichert werden.', true);
  } finally {
    projectIsSaving = false;
    if (btn) btn.disabled = false;
  }
}

async function deleteProject(projektId) {
  const proj = projects.find(p => Number(p.id) === Number(projektId));
  if (!proj) return;
  if (!confirm(`Projekt „${proj.name}“ wirklich löschen?\n\nAlle Projekt-Chat-Nachrichten und hochgeladenen Dateien werden gelöscht. Bestehende Aufgaben bleiben ohne Projektzuordnung erhalten.`)) {
    return;
  }
  try {
    await apiFetch(`/api/projekte/${projektId}`, { method: 'DELETE' });
    projects = projects.filter(p => Number(p.id) !== Number(projektId));
    closeActiveProject();
    showToast('Projekt gelöscht.');
  } catch (err) {
    showToast(err.message || 'Projekt konnte nicht gelöscht werden.', true);
  }
}

function renderProjectMembersView() {
  const proj = getActiveProject();
  const listEl = document.getElementById('projectMembersList');
  const addBar = document.getElementById('projectAddMemberBar');
  if (!proj || !listEl || !currentUser) return;

  const selfId = Number(currentUser.id);
  const members = Array.isArray(proj.mitglieder) ? proj.mitglieder : [];
  addBar?.classList.toggle('hidden', !proj.kann_verwalten);
  if (proj.kann_verwalten) renderProjectAddMemberResults();

  if (members.length === 0) {
    listEl.innerHTML = '<div class="picker-empty">Noch keine Mitglieder im Projekt.</div>';
    return;
  }

  listEl.innerHTML = members.map(m => {
    const mid = Number(m.id);
    const isSelf = mid === selfId;
    const isLead = m.projekt_rolle === 'leitung' || mid === Number(proj.erstellt_von);
    const canRemove = (proj.kann_verwalten && (mid !== Number(proj.erstellt_von) || currentUser.rolle === 'vorgesetzter')) || (isSelf && mid !== Number(proj.erstellt_von));
    return `
      <div class="project-member-row">
        <div class="flex items-center gap-3 min-w-0">
          <span class="emp-avatar ${isSelf ? 'is-selected' : ''}">${escapeHtml(getInitials(m.vorname, m.nachname, m.name))}</span>
          <div class="min-w-0">
            <div class="flex flex-wrap items-center gap-2">
              <span class="text-sm font-semibold text-ink truncate">${escapeHtml(m.name)}${isSelf ? ' (Du)' : ''}</span>
              ${isLead ? '<span class="project-role-chip is-lead">Projektleitung</span>' : '<span class="project-role-chip">Mitglied</span>'}
              ${m.rolle === 'vorgesetzter' ? '<span class="project-role-chip is-boss">Vorges.</span>' : ''}
            </div>
            ${m.abteilung ? `<div class="text-xs text-muted truncate">${escapeHtml(m.abteilung)}</div>` : ''}
          </div>
        </div>
        <div class="flex items-center gap-2 flex-shrink-0">
          ${!isSelf ? `<button type="button" data-onclick="openDirectChat(${mid})" class="cal-ghost-btn">💬 Chat</button>` : ''}
          ${canRemove ? `<button type="button" data-onclick="removeProjectMember(${mid})" class="cal-ghost-btn text-red-600">${isSelf ? 'Verlassen' : 'Entfernen'}</button>` : ''}
        </div>
      </div>
    `;
  }).join('');
}

function onProjectMemberSearchInput(val) {
  projectMemberAddSearch = val || '';
  renderProjectAddMemberResults();
}

function renderProjectAddMemberResults() {
  const proj = getActiveProject();
  const wrap = document.getElementById('projectAddMemberResults');
  if (!proj || !wrap) return;
  const query = projectMemberAddSearch.trim();
  const existingIds = new Set((proj.mitglieder || []).map(m => Number(m.id)));
  const available = projectContacts.filter(c => {
    if (existingIds.has(Number(c.id))) return false;
    return matchesSearchTokens(query, `${c.vorname} ${c.nachname} ${c.abteilung || ''}`);
  });
  if (available.length === 0) {
    wrap.innerHTML = query ? '<div class="text-xs text-muted py-1">Keine weiteren Mitarbeiter gefunden.</div>' : '';
    return;
  }
  wrap.innerHTML = available.slice(0, 6).map(c => `
    <button type="button" data-onclick="addProjectMember(${Number(c.id)})" class="project-add-chip">
      <span>+ ${escapeHtml(c.vorname)} ${escapeHtml(c.nachname)}</span>
      ${c.abteilung ? `<span class="text-[10.5px] text-muted">${escapeHtml(c.abteilung)}</span>` : ''}
    </button>
  `).join('');
}

async function addProjectMember(mitarbeiterId) {
  if (activeProjectId === null) return;
  try {
    const updated = await apiFetch(`/api/projekte/${activeProjectId}/mitglieder`, {
      method: 'POST',
      body: JSON.stringify({ mitarbeiter_ids: [Number(mitarbeiterId)] })
    });
    projects = projects.map(p => Number(p.id) === Number(activeProjectId) ? updated : p);
    projectMemberAddSearch = '';
    const input = document.getElementById('projectMemberSearch');
    if (input) input.value = '';
    renderActiveProjectHeader();
    renderProjectMembersView();
    showToast('Mitglied hinzugefügt.');
  } catch (err) {
    showToast(err.message || 'Mitglied konnte nicht hinzugefügt werden.', true);
  }
}

async function removeProjectMember(mitarbeiterId) {
  if (activeProjectId === null || !currentUser) return;
  const isSelf = Number(mitarbeiterId) === Number(currentUser.id);
  if (!confirm(isSelf ? 'Dieses Projekt wirklich verlassen?' : 'Mitglied wirklich aus diesem Projekt entfernen?')) return;
  try {
    const updated = await apiFetch(`/api/projekte/${activeProjectId}/mitglieder/${mitarbeiterId}`, {
      method: 'DELETE'
    });
    if (isSelf && currentUser.rolle !== 'vorgesetzter') {
      projects = projects.filter(p => Number(p.id) !== Number(activeProjectId));
      closeActiveProject();
      showToast('Projekt verlassen.');
      return;
    }
    projects = projects.map(p => Number(p.id) === Number(activeProjectId) ? updated : p);
    renderActiveProjectHeader();
    renderProjectMembersView();
    showToast(isSelf ? 'Aus der Mitgliederliste entfernt.' : 'Mitglied entfernt.');
  } catch (err) {
    showToast(err.message || 'Entfernen fehlgeschlagen.', true);
  }
}

function triggerProjectFilePicker() {
  if (projectIsUploading) {
    showToast('Bitte warten, bis der aktuelle Upload abgeschlossen ist.');
    return;
  }
  const input = document.getElementById('projectFileInput');
  if (input) input.click();
}

function setProjectPendingFile(file) {
  if (!file) return;
  if (file.size === 0) {
    showToast('Leere Dateien können nicht hochgeladen werden.', true);
    return;
  }
  if (file.size > MAX_PROJECT_FILE_BYTES) {
    showToast(`Datei ist zu groß (${formatFileSize(file.size)}). Maximal 50 MB erlaubt.`, true);
    return;
  }
  projectPendingFile = file;
  if (activeProjectSubTab === 'files') {
    activeProjectSubTab = 'chat';
    updateViewTabsUI();
    renderActiveProjectHeader();
    startProjectChatPolling();
  }
  document.getElementById('projectPendingFileName').textContent = file.name;
  document.getElementById('projectPendingFileSize').textContent = `(${formatFileSize(file.size)})`;
  document.getElementById('projectPendingFileBar').classList.remove('hidden');
  if (canAutoFocusSearch()) document.getElementById('projectChatInput')?.focus();
}

function onProjectFileSelected(inputEl) {
  const file = inputEl?.files?.[0];
  if (file) setProjectPendingFile(file);
  if (inputEl) inputEl.value = '';
}

function clearProjectPendingFile() {
  projectPendingFile = null;
  document.getElementById('projectPendingFileBar')?.classList.add('hidden');
  const input = document.getElementById('projectFileInput');
  if (input) input.value = '';
}

function bindProjectDropzone() {
  if (projectDropzoneBound) return;
  const dz = document.getElementById('projectChatDropzone');
  const overlay = document.getElementById('projectDropOverlay');
  if (!dz || !overlay) return;
  projectDropzoneBound = true;

  let dragCounter = 0;
  dz.addEventListener('dragenter', (e) => {
    e.preventDefault();
    dragCounter += 1;
    overlay.classList.remove('hidden');
  });
  dz.addEventListener('dragover', (e) => {
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
  });
  dz.addEventListener('dragleave', (e) => {
    e.preventDefault();
    dragCounter = Math.max(0, dragCounter - 1);
    if (dragCounter === 0) overlay.classList.add('hidden');
  });
  dz.addEventListener('drop', (e) => {
    e.preventDefault();
    dragCounter = 0;
    overlay.classList.add('hidden');
    const file = e.dataTransfer?.files?.[0];
    if (file) setProjectPendingFile(file);
  });
}

function refreshProjectChat() {
  if (activeProjectId !== null) loadProjectChat(activeProjectId, { force: true });
}

async function loadProjectChat(projektId, { silent = false, force = false, scrollToBottom = false } = {}) {
  const pid = Number(projektId);
  if (!currentUser || !Number.isInteger(pid) || pid <= 0) return;

  try {
    const [chatData, filesData] = await Promise.all([
      apiFetch(`/api/projekte/${pid}/nachrichten`),
      apiFetch(`/api/projekte/${pid}/dateien`)
    ]);
    if (activeProjectId !== pid) return;

    const msgs = Array.isArray(chatData.nachrichten) ? chatData.nachrichten : [];
    const files = Array.isArray(filesData) ? filesData : [];
    const snap = JSON.stringify({ msgs, files });

    const selfId = Number(currentUser.id);
    const maxMsgId = msgs.reduce((max, m) => Math.max(max, Number(m.id) || 0), 0);
    const prevMaxId = projectLastSeenMsgIdById.get(pid);
    const hasIncomingNew = silent && prevMaxId !== undefined && msgs.some(m => Number(m.id) > prevMaxId && Number(m.sender_id) !== selfId);
    projectLastSeenMsgIdById.set(pid, Math.max(prevMaxId || 0, maxMsgId));

    const proj = getActiveProject();
    if (proj) {
      proj.chat_ungelesen = 0;
      proj.chat_anzahl = msgs.length;
      proj.dateien_anzahl = files.length;
    }
    updateProjectNavBadge();

    if (hasIncomingNew) {
      playNotificationSound();
    }

    if (!force && silent && projectChatSnapshot === snap) return;
    projectChatSnapshot = snap;
    projectChatMessages = msgs;
    projectFiles = files;
    renderProjectChatMessages({ scrollToBottom });
    renderProjectFilesList();
  } catch (err) {
    if (!silent) showToast(err.message || 'Projekt-Chat konnte nicht geladen werden.', true);
  }
}

function renderProjectChatMessages({ scrollToBottom = false } = {}) {
  const container = document.getElementById('projectChatMessages');
  if (!container || !currentUser) return;

  const wasNearBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 90;
  if (projectChatMessages.length === 0) {
    container.innerHTML = `
      <div class="task-chat-state">
        Noch keine Nachrichten in diesem Projekt.<br/>
        Schreiben Sie eine Nachricht oder ziehen Sie eine Datei (bis 50 MB) hierher.
      </div>
    `;
    return;
  }

  const selfId = Number(currentUser.id);
  container.innerHTML = projectChatMessages.map(m => {
    const isMine = Number(m.sender_id) === selfId;
    const roleLabel = !isMine && m.sender_rolle === 'vorgesetzter' ? ' · Vorges.' : '';
    const filesHtml = (Array.isArray(m.dateien) && m.dateien.length > 0) ? m.dateien.map(f => `
      <div class="chat-file-card ${isMine ? 'is-mine' : ''}">
        <span class="chat-file-icon" aria-hidden="true">${getFileIcon(f.dateiname, f.mime_type)}</span>
        <div class="chat-file-meta">
          <div class="chat-file-name" title="${escapeHtml(f.dateiname)}">${escapeHtml(f.dateiname)}</div>
          <div class="chat-file-size">${formatFileSize(f.groesse_bytes)}</div>
        </div>
        <button type="button" data-onclick="downloadProjectFile(${Number(f.id)})" class="chat-file-dl-btn" title="Herunterladen">↓</button>
      </div>
    `).join('') : '';

    const senderPerson = {
      id: m.sender_id,
      hat_profilbild: Boolean(m.sender_hat_profilbild),
      profilbild_version: Number(m.sender_profilbild_version || 0)
    };
    const senderInitials = getInitials('', '', m.sender_name);
    const hasImg = typeof getAvatarUrlForPerson === 'function' && Boolean(getAvatarUrlForPerson(senderPerson));
    const avatarHtml = typeof renderAvatarInnerHtml === 'function'
      ? renderAvatarInnerHtml(senderPerson, senderInitials)
      : escapeHtml(senderInitials);

    return `
      <div class="task-chat-msg-row ${isMine ? 'is-mine' : 'is-other'}">
        <span class="emp-avatar task-chat-avatar ${isMine ? 'is-selected' : ''} ${hasImg ? 'has-img' : ''}" aria-hidden="true">${avatarHtml}</span>
        <div class="task-chat-msg ${isMine ? 'is-mine' : 'is-other'}">
          <div class="task-chat-meta">
            <span class="task-chat-sender">${isMine ? 'Du' : escapeHtml(m.sender_name)}${roleLabel}</span>
            <span class="task-chat-time">${formatDateTime(m.erstellt_am)}</span>
          </div>
          ${m.text ? `<div class="task-chat-bubble">${escapeHtml(m.text)}</div>` : ''}
          ${filesHtml}
        </div>
      </div>
    `;
  }).join('');

  if (scrollToBottom || wasNearBottom) {
    container.scrollTop = container.scrollHeight;
  }
}

function renderProjectFilesList() {
  const listEl = document.getElementById('projectFilesList');
  const sumEl = document.getElementById('projectFilesSummary');
  if (!listEl) return;

  const totalBytes = projectFiles.reduce((sum, f) => sum + (Number(f.groesse_bytes) || 0), 0);
  if (sumEl) {
    const word = projectFiles.length === 1 ? 'Datei' : 'Dateien';
    sumEl.textContent = `${projectFiles.length} ${word}${totalBytes > 0 ? ' · ' + formatFileSize(totalBytes) : ''} · max. 50 MB`;
  }

  if (projectFiles.length === 0) {
    listEl.innerHTML = '<div class="picker-empty">Noch keine Dateien geteilt.</div>';
    return;
  }

  listEl.innerHTML = projectFiles.map(f => `
    <div class="project-file-row">
      <span class="project-file-row-icon" aria-hidden="true">${getFileIcon(f.dateiname, f.mime_type)}</span>
      <div class="min-w-0 flex-1">
        <div class="text-xs font-semibold text-ink truncate" title="${escapeHtml(f.dateiname)}">${escapeHtml(f.dateiname)}</div>
        <div class="text-[11px] text-muted truncate">${formatFileSize(f.groesse_bytes)} · ${escapeHtml(f.hochgeladen_von_name)}</div>
      </div>
      <div class="flex items-center gap-1 flex-shrink-0">
        <button type="button" data-onclick="downloadProjectFile(${Number(f.id)})" class="file-icon-btn" title="Herunterladen" aria-label="Herunterladen">↓</button>
        ${f.kann_loeschen ? `<button type="button" data-onclick="deleteProjectFile(${Number(f.id)})" class="file-icon-btn is-danger" title="Löschen" aria-label="Löschen">✕</button>` : ''}
      </div>
    </div>
  `).join('');
}

function onProjectChatDraftInput(val) {
  if (activeProjectId !== null) {
    projectChatDraftById.set(Number(activeProjectId), val);
  }
}

function onProjectChatInputKeydown(event) {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    handleSendProjectChat(event);
  }
}

function uploadProjectFileWithProgress(projektId, file, text) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/projekte/${projektId}/dateien`);
    const token = getToken();
    if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);

    xhr.upload.onprogress = (ev) => {
      if (!ev.lengthComputable) return;
      const pct = Math.min(100, Math.round((ev.loaded / ev.total) * 100));
      const bar = document.getElementById('projectUploadProgressBar');
      const pctEl = document.getElementById('projectUploadProgressPct');
      const lblEl = document.getElementById('projectUploadProgressLabel');
      if (bar) bar.style.width = `${pct}%`;
      if (pctEl) pctEl.textContent = `${pct} %`;
      if (lblEl) lblEl.textContent = pct >= 100 ? 'Wird gespeichert…' : `Lade „${file.name}“ hoch…`;
    };

    xhr.onload = () => {
      let data = {};
      try { data = JSON.parse(xhr.responseText || '{}'); } catch (_) {}
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(data);
      } else {
        if (xhr.status === 401 && token) logout();
        reject(new Error(data.error || 'Upload fehlgeschlagen'));
      }
    };
    xhr.onerror = () => reject(new Error('Netzwerkfehler beim Datei-Upload'));

    const fd = new FormData();
    fd.append('text', text || '');
    fd.append('datei', file, file.name);
    xhr.send(fd);
  });
}

async function handleSendProjectChat(e) {
  if (e) {
    e.preventDefault();
    e.stopPropagation();
  }
  if (!currentUser || activeProjectId === null || projectIsSendingChat || projectIsUploading) return;

  const pid = Number(activeProjectId);
  const input = document.getElementById('projectChatInput');
  const sendBtn = document.getElementById('projectChatSendBtn');
  const text = (input ? input.value : (projectChatDraftById.get(pid) || '')).trim();
  const file = projectPendingFile;

  if (!text && !file) return;

  projectIsSendingChat = true;
  if (sendBtn) {
    sendBtn.disabled = true;
    sendBtn.textContent = file ? 'Lädt hoch…' : 'Sendet…';
  }

  try {
    if (file) {
      projectIsUploading = true;
      const progWrap = document.getElementById('projectUploadProgressWrap');
      const bar = document.getElementById('projectUploadProgressBar');
      const pctEl = document.getElementById('projectUploadProgressPct');
      const lblEl = document.getElementById('projectUploadProgressLabel');
      if (bar) bar.style.width = '0%';
      if (pctEl) pctEl.textContent = '0 %';
      if (lblEl) lblEl.textContent = `Lade „${file.name}“ hoch…`;
      progWrap?.classList.remove('hidden');

      await uploadProjectFileWithProgress(pid, file, text);
      clearProjectPendingFile();
      showToast('Datei erfolgreich geteilt.');
    } else {
      await apiFetch(`/api/projekte/${pid}/nachrichten`, {
        method: 'POST',
        body: JSON.stringify({ text })
      });
    }

    projectChatDraftById.set(pid, '');
    if (input) input.value = '';
    await loadProjectChat(pid, { force: true, scrollToBottom: true });
    if (canAutoFocusSearch()) input?.focus();
  } catch (err) {
    showToast(err.message || 'Senden fehlgeschlagen.', true);
  } finally {
    projectIsUploading = false;
    projectIsSendingChat = false;
    document.getElementById('projectUploadProgressWrap')?.classList.add('hidden');
    if (sendBtn) {
      sendBtn.disabled = false;
      sendBtn.textContent = 'Senden';
    }
  }
}

async function downloadProjectFile(dateiId) {
  if (!currentUser || activeProjectId === null) return;
  const file = projectFiles.find(f => Number(f.id) === Number(dateiId));
  const filename = file?.dateiname || 'datei';
  try {
    const headers = {};
    const token = getToken();
    if (token) headers['Authorization'] = `Bearer ${token}`;

    showToast(`Lade „${filename}“ herunter…`);
    const res = await fetch(`/api/projekte/${activeProjectId}/dateien/${dateiId}/download`, { headers });
    if (!res.ok) {
      if (res.status === 401 && token) logout();
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.error || 'Download fehlgeschlagen');
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  } catch (err) {
    showToast(err.message || 'Download fehlgeschlagen.', true);
  }
}

async function deleteProjectFile(dateiId) {
  if (!currentUser || activeProjectId === null) return;
  const file = projectFiles.find(f => Number(f.id) === Number(dateiId));
  if (!confirm(`Datei „${file?.dateiname || ''}“ wirklich löschen?`)) return;
  try {
    await apiFetch(`/api/projekte/${activeProjectId}/dateien/${dateiId}`, { method: 'DELETE' });
    await loadProjectChat(activeProjectId, { force: true });
    showToast('Datei gelöscht.');
  } catch (err) {
    showToast(err.message || 'Datei konnte nicht gelöscht werden.', true);
  }
}
