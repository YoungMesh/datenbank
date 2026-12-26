let dmConversations = [];
let dmSearchQuery = '';
let activeDmPartnerId = null;
let activeDmPartner = null;
let dmMessages = [];
let dmMessagesSnapshot = '';
let dmDraftByPartner = new Map();
let dmPollTimer = null;
let dmIsSending = false;
let dmPendingFile = null;
let dmIsUploading = false;
let dmDropzoneBound = false;

let lastDmUnreadByPartner = new Map();
let lastSeenDmMsgIdByPartner = new Map();
let lastProjUnreadById = new Map();
let hasCommUnreadBaseline = false;

function resetDirectChatState() {
  stopDmPolling();
  dmConversations = [];
  dmSearchQuery = '';
  activeDmPartnerId = null;
  activeDmPartner = null;
  dmMessages = [];
  dmMessagesSnapshot = '';
  dmDraftByPartner = new Map();
  dmIsSending = false;
  dmPendingFile = null;
  dmIsUploading = false;
  lastDmUnreadByPartner = new Map();
  lastSeenDmMsgIdByPartner = new Map();
  lastProjUnreadById = new Map();
  hasCommUnreadBaseline = false;

  clearDmPendingFile();
  document.getElementById('dmUploadProgressWrap')?.classList.add('hidden');
  document.getElementById('dmDropOverlay')?.classList.add('hidden');
  const sEl = document.getElementById('dmSearchInput');
  if (sEl) sEl.value = '';
  document.getElementById('dmLayout')?.classList.remove('has-active-thread');
  document.getElementById('dmEmptyState')?.classList.remove('hidden');
  document.getElementById('dmActiveThread')?.classList.add('hidden');
}

function stopDmPolling() {
  if (dmPollTimer) {
    clearInterval(dmPollTimer);
    dmPollTimer = null;
  }
}

function startDmPolling() {
  stopDmPolling();
  dmPollTimer = setInterval(() => {
    if (!currentUser || activeView !== 'messages') {
      stopDmPolling();
      return;
    }
    loadDirectConversations({ silent: true });
    if (activeDmPartnerId !== null) {
      loadDirectMessages(activeDmPartnerId, { silent: true });
    }
  }, 4000);
}

async function refreshCommUnreadCounts({ allowSound = true } = {}) {
  if (!currentUser) return;
  try {
    const data = await apiFetch('/api/chat/ungelesen');
    const nextProj = new Map();
    Object.entries(data.projekte_by_id || {}).forEach(([k, v]) => nextProj.set(Number(k), Math.max(0, Number(v) || 0)));
    const nextDm = new Map();
    Object.entries(data.direkt_by_partner || {}).forEach(([k, v]) => nextDm.set(Number(k), Math.max(0, Number(v) || 0)));

    let hasNew = false;
    if (hasCommUnreadBaseline && allowSound) {
      for (const [pid, cnt] of nextProj) {
        if (activeView === 'projects' && Number(activeProjectId) === pid && activeProjectSubTab === 'chat') continue;
        if (cnt > (lastProjUnreadById.get(pid) || 0)) { hasNew = true; break; }
      }
      if (!hasNew) {
        for (const [partnerId, cnt] of nextDm) {
          if (activeView === 'messages' && Number(activeDmPartnerId) === partnerId) continue;
          if (cnt > (lastDmUnreadByPartner.get(partnerId) || 0)) { hasNew = true; break; }
        }
      }
    }

    lastProjUnreadById = nextProj;
    lastDmUnreadByPartner = nextDm;
    hasCommUnreadBaseline = true;

    const projBadge = document.getElementById('tabProjectsCount');
    const projTotal = Math.max(0, Number(data.projekte_ungelesen || 0));
    if (projBadge) {
      projBadge.textContent = projTotal;
      projBadge.classList.toggle('has-open', projTotal > 0);
    }

    const msgBadge = document.getElementById('tabMessagesCount');
    const dmTotal = Math.max(0, Number(data.direkt_ungelesen || 0));
    if (msgBadge) {
      msgBadge.textContent = dmTotal;
      msgBadge.classList.toggle('has-open', dmTotal > 0);
    }
    if (typeof syncSidebarBadges === 'function') syncSidebarBadges();

    if (Array.isArray(projects)) {
      projects.forEach(p => {
        p.chat_ungelesen = nextProj.get(Number(p.id)) || 0;
      });
      if (typeof updateProjectNavBadge === 'function') updateProjectNavBadge();
    }

    if (hasNew) {
      playNotificationSound();
    }
  } catch (_) {}
}

function formatShortTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) {
    return d.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
  }
  return d.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit' });
}

function refreshDirectConversations() {
  loadDirectConversations({ force: true });
}

function refreshDirectMessages() {
  if (activeDmPartnerId !== null) loadDirectMessages(activeDmPartnerId, { force: true });
}

async function loadDirectConversations({ silent = false, force = false } = {}) {
  if (!currentUser) return;
  try {
    const list = await apiFetch('/api/direkt-chats');
    dmConversations = Array.isArray(list) ? list : [];

    const nextDmUnread = new Map();
    let hasNewOtherDm = false;
    dmConversations.forEach(c => {
      const pid = Number(c.id);
      const cnt = Math.max(0, Number(c.ungelesen || 0));
      nextDmUnread.set(pid, cnt);
      if (hasCommUnreadBaseline && silent) {
        if (activeView === 'messages' && Number(activeDmPartnerId) === pid) return;
        if (cnt > (lastDmUnreadByPartner.get(pid) || 0)) {
          hasNewOtherDm = true;
        }
      }
    });
    lastDmUnreadByPartner = nextDmUnread;
    if (hasNewOtherDm) {
      playNotificationSound();
    }

    const totalUnread = dmConversations.reduce((sum, c) => sum + Math.max(0, Number(c.ungelesen || 0)), 0);
    const badge = document.getElementById('tabMessagesCount');
    if (badge) {
      badge.textContent = totalUnread;
      badge.classList.toggle('has-open', totalUnread > 0);
    }
    if (typeof syncSidebarBadges === 'function') syncSidebarBadges();
    if (force || activeView === 'messages') {
      renderDirectConversationsList();
    }
  } catch (err) {
    if (!silent) showToast(err.message || 'Chats konnten nicht geladen werden.', true);
  }
}

function onDmSearchInput(val) {
  dmSearchQuery = val || '';
  renderDirectConversationsList();
}

function renderDirectConversationsList() {
  const listEl = document.getElementById('dmConversationList');
  if (!listEl) return;

  const filtered = dmConversations.filter(c =>
    matchesSearchTokens(dmSearchQuery, `${c.name} ${c.abteilung || ''} ${c.letzte_nachricht || ''} ${c.letzte_dateiname || ''}`)
  );

  if (filtered.length === 0) {
    listEl.innerHTML = '<div class="picker-empty">Keine Mitarbeiter gefunden.</div>';
    return;
  }

  const withHistory = filtered.filter(c => Boolean(c.letzte_id));
  const withoutHistory = filtered.filter(c => !c.letzte_id);

  const renderItem = (c) => {
    const pid = Number(c.id);
    const active = Number(activeDmPartnerId) === pid;
    const unread = active ? 0 : Math.max(0, Number(c.ungelesen || 0));
    const isLastMine = currentUser && Number(c.letzte_sender_id) === Number(currentUser.id);
    const rawPreview = c.letzte_nachricht
      ? c.letzte_nachricht
      : (c.letzte_dateiname ? `📎 ${c.letzte_dateiname}` : '');
    const preview = rawPreview
      ? `${isLastMine ? 'Du: ' : ''}${rawPreview}`
      : [c.abteilung || '', c.rolle === 'vorgesetzter' ? 'Vorgesetzte/r' : 'Mitarbeiter/in'].filter(Boolean).join(' · ');

    const initials = getInitials(c.vorname, c.nachname, c.name);
    const hasImg = typeof getAvatarUrlForPerson === 'function' && Boolean(getAvatarUrlForPerson(c));
    const avatarHtml = typeof renderAvatarInnerHtml === 'function'
      ? renderAvatarInnerHtml(c, initials)
      : escapeHtml(initials);

    return `
      <button type="button" data-onclick="selectDirectChatPartner(${pid})" class="dm-conv-item ${active ? 'active' : ''}">
        <span class="emp-avatar ${active ? 'is-selected' : ''} ${hasImg ? 'has-img' : ''}">${avatarHtml}</span>
        <span class="dm-conv-body">
          <span class="dm-conv-top">
            <span class="dm-conv-name truncate">${escapeHtml(c.name)}</span>
            <span class="dm-conv-time">${c.letzte_am ? escapeHtml(formatShortTime(c.letzte_am)) : ''}</span>
          </span>
          <span class="dm-conv-bottom">
            <span class="dm-conv-preview truncate">${escapeHtml(preview || 'Nachricht starten…')}</span>
            ${unread > 0 ? `<span class="dm-unread-badge">${unread}</span>` : ''}
          </span>
        </span>
      </button>
    `;
  };

  let html = '';
  if (withHistory.length > 0) {
    html += '<div class="dm-section-label">Aktuelle Chats</div>' + withHistory.map(renderItem).join('');
  }
  if (withoutHistory.length > 0) {
    html += '<div class="dm-section-label">Alle Mitarbeiter</div>' + withoutHistory.map(renderItem).join('');
  }
  listEl.innerHTML = html;
}

async function openDirectChat(partnerId) {
  const pid = Number(partnerId);
  if (!currentUser || !Number.isInteger(pid) || pid <= 0 || pid === Number(currentUser.id)) return;
  activeView = 'messages';
  if (typeof stopProjectChatPolling === 'function') stopProjectChatPolling();
  updateViewTabsUI();
  await loadDirectConversations({ silent: true, force: true });
  await selectDirectChatPartner(pid);
  startDmPolling();
}

function chatWithSelectedEmployee() {
  if (selectedEmployeeId === 'alle') return;
  openDirectChat(selectedEmployeeId);
}

async function selectDirectChatPartner(partnerId) {
  const pid = Number(partnerId);
  if (!currentUser || !Number.isInteger(pid) || pid <= 0) return;

  activeDmPartnerId = pid;
  dmMessagesSnapshot = '';
  clearDmPendingFile();
  const cached = dmConversations.find(c => Number(c.id) === pid);
  if (cached) {
    cached.ungelesen = 0;
    activeDmPartner = cached;
    renderDmPartnerHeader(cached);
  }

  document.getElementById('dmLayout')?.classList.add('has-active-thread');
  document.getElementById('dmEmptyState')?.classList.add('hidden');
  document.getElementById('dmActiveThread')?.classList.remove('hidden');

  const input = document.getElementById('dmMessageInput');
  if (input) input.value = dmDraftByPartner.get(pid) || '';

  bindDmDropzone();
  renderDirectConversationsList();
  await loadDirectMessages(pid, { force: true, scrollToBottom: true });
  startDmPolling();
  if (canAutoFocusSearch()) setTimeout(() => input?.focus(), 20);
}

function closeActiveDirectChatMobile() {
  activeDmPartnerId = null;
  clearDmPendingFile();
  document.getElementById('dmLayout')?.classList.remove('has-active-thread');
  document.getElementById('dmEmptyState')?.classList.remove('hidden');
  document.getElementById('dmActiveThread')?.classList.add('hidden');
  renderDirectConversationsList();
}

function renderDmPartnerHeader(partner) {
  if (!partner) return;
  const av = document.getElementById('dmPartnerAvatar');
  const name = document.getElementById('dmPartnerName');
  const meta = document.getElementById('dmPartnerMeta');
  if (av) {
    const initials = getInitials(partner.vorname, partner.nachname, partner.name);
    const hasImg = typeof getAvatarUrlForPerson === 'function' && Boolean(getAvatarUrlForPerson(partner));
    av.classList.toggle('has-img', hasImg);
    av.innerHTML = typeof renderAvatarInnerHtml === 'function'
      ? renderAvatarInnerHtml(partner, initials)
      : escapeHtml(initials);
  }
  if (name) name.textContent = partner.name || `${partner.vorname || ''} ${partner.nachname || ''}`.trim();
  const roleLabel = partner.rolle === 'vorgesetzter' ? 'Vorgesetzte/r' : 'Mitarbeiter/in';
  if (meta) meta.textContent = `${roleLabel}${partner.abteilung ? ' · ' + partner.abteilung : ''}`;
}

async function loadDirectMessages(partnerId, { silent = false, force = false, scrollToBottom = false } = {}) {
  const pid = Number(partnerId);
  if (!currentUser || !Number.isInteger(pid) || pid <= 0) return;

  try {
    const data = await apiFetch(`/api/direkt-chats/${pid}/nachrichten`);
    if (Number(activeDmPartnerId) !== pid) return;

    const partner = data.partner || activeDmPartner;
    const msgs = Array.isArray(data.nachrichten) ? data.nachrichten : [];
    const snap = JSON.stringify(msgs);

    activeDmPartner = partner;
    renderDmPartnerHeader(partner);

    const selfId = Number(currentUser.id);
    const maxMsgId = msgs.reduce((max, m) => Math.max(max, Number(m.id) || 0), 0);
    const prevMaxId = lastSeenDmMsgIdByPartner.get(pid);
    const hasIncomingNewMsg = silent && prevMaxId !== undefined && msgs.some(
      m => Number(m.id) > prevMaxId && Number(m.sender_id) !== selfId
    );
    lastSeenDmMsgIdByPartner.set(pid, Math.max(prevMaxId || 0, maxMsgId));

    const conv = dmConversations.find(c => Number(c.id) === pid);
    if (conv) conv.ungelesen = 0;
    lastDmUnreadByPartner.set(pid, 0);

    if (hasIncomingNewMsg) {
      playNotificationSound();
    }

    if (!force && silent && dmMessagesSnapshot === snap) return;
    dmMessagesSnapshot = snap;
    dmMessages = msgs;
    renderDirectMessagesList({ scrollToBottom });
    refreshCommUnreadCounts({ allowSound: true });
  } catch (err) {
    if (!silent) showToast(err.message || 'Nachrichten konnten nicht geladen werden.', true);
  }
}

function renderDirectMessagesList({ scrollToBottom = false } = {}) {
  const container = document.getElementById('dmMessagesList');
  if (!container || !currentUser) return;

  const wasNearBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 90;
  if (dmMessages.length === 0) {
    const name = activeDmPartner?.name || 'dieser Person';
    container.innerHTML = `<div class="task-chat-state">Noch keine Nachrichten mit ${escapeHtml(name)}.<br/>Schreiben Sie los oder ziehen Sie eine Datei (bis 50 MB) hierher.</div>`;
    return;
  }

  const selfId = Number(currentUser.id);
  container.innerHTML = dmMessages.map(m => {
    const isMine = Number(m.sender_id) === selfId;
    const filesHtml = (Array.isArray(m.dateien) && m.dateien.length > 0) ? m.dateien.map(f => `
      <div class="chat-file-card ${isMine ? 'is-mine' : ''}">
        <span class="chat-file-icon" aria-hidden="true">${getFileIcon(f.dateiname, f.mime_type)}</span>
        <div class="chat-file-meta">
          <div class="chat-file-name" title="${escapeHtml(f.dateiname)}">${escapeHtml(f.dateiname)}</div>
          <div class="chat-file-size">${formatFileSize(f.groesse_bytes)}</div>
        </div>
        <div class="chat-file-actions">
          <button type="button" data-onclick="downloadDmFile(${Number(f.id)})" class="chat-file-dl-btn" title="Herunterladen" aria-label="Herunterladen">↓</button>
          ${f.kann_loeschen ? `<button type="button" data-onclick="deleteDmFile(${Number(f.id)})" class="file-icon-btn is-danger" title="Löschen" aria-label="Löschen">✕</button>` : ''}
        </div>
      </div>
    `).join('') : '';

    const senderPerson = {
      id: m.sender_id,
      hat_profilbild: Boolean(m.sender_hat_profilbild ?? (isMine ? currentUser.hat_profilbild : activeDmPartner?.hat_profilbild)),
      profilbild_version: Number(m.sender_profilbild_version ?? (isMine ? currentUser.profilbild_version : activeDmPartner?.profilbild_version) ?? 0)
    };
    const senderInitials = isMine
      ? getInitials(currentUser.vorname, currentUser.nachname, currentUser.name)
      : getInitials(activeDmPartner?.vorname, activeDmPartner?.nachname, m.sender_name);
    const hasImg = typeof getAvatarUrlForPerson === 'function' && Boolean(getAvatarUrlForPerson(senderPerson));
    const avatarHtml = typeof renderAvatarInnerHtml === 'function'
      ? renderAvatarInnerHtml(senderPerson, senderInitials)
      : escapeHtml(senderInitials);

    return `
      <div class="task-chat-msg-row ${isMine ? 'is-mine' : 'is-other'}">
        <span class="emp-avatar task-chat-avatar ${isMine ? 'is-selected' : ''} ${hasImg ? 'has-img' : ''}" aria-hidden="true">${avatarHtml}</span>
        <div class="task-chat-msg ${isMine ? 'is-mine' : 'is-other'}">
          <div class="task-chat-meta">
            <span class="task-chat-sender">${isMine ? 'Du' : escapeHtml(m.sender_name)}</span>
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

function triggerDmFilePicker() {
  if (dmIsUploading) {
    showToast('Bitte warten, bis der aktuelle Upload abgeschlossen ist.');
    return;
  }
  const input = document.getElementById('dmFileInput');
  if (input) input.click();
}

function setDmPendingFile(file) {
  if (!file) return;
  if (file.size === 0) {
    showToast('Leere Dateien können nicht hochgeladen werden.', true);
    return;
  }
  const maxBytes = typeof MAX_PROJECT_FILE_BYTES === 'number' ? MAX_PROJECT_FILE_BYTES : 50 * 1024 * 1024;
  if (file.size > maxBytes) {
    showToast(`Datei ist zu groß (${formatFileSize(file.size)}). Maximal 50 MB erlaubt.`, true);
    return;
  }
  dmPendingFile = file;
  const nameEl = document.getElementById('dmPendingFileName');
  const sizeEl = document.getElementById('dmPendingFileSize');
  if (nameEl) nameEl.textContent = file.name;
  if (sizeEl) sizeEl.textContent = `(${formatFileSize(file.size)})`;
  document.getElementById('dmPendingFileBar')?.classList.remove('hidden');
  if (canAutoFocusSearch()) document.getElementById('dmMessageInput')?.focus();
}

function onDmFileSelected(inputEl) {
  const file = inputEl?.files?.[0];
  if (file) setDmPendingFile(file);
  if (inputEl) inputEl.value = '';
}

function clearDmPendingFile() {
  dmPendingFile = null;
  document.getElementById('dmPendingFileBar')?.classList.add('hidden');
  const input = document.getElementById('dmFileInput');
  if (input) input.value = '';
}

function bindDmDropzone() {
  if (dmDropzoneBound) return;
  const dz = document.getElementById('dmActiveThread');
  const overlay = document.getElementById('dmDropOverlay');
  if (!dz || !overlay) return;
  dmDropzoneBound = true;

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
    if (file) setDmPendingFile(file);
  });
}

function uploadDmFileWithProgress(partnerId, file, text) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/direkt-chats/${partnerId}/dateien`);
    const token = getToken();
    if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);

    xhr.upload.onprogress = (ev) => {
      if (!ev.lengthComputable) return;
      const pct = Math.min(100, Math.round((ev.loaded / ev.total) * 100));
      const bar = document.getElementById('dmUploadProgressBar');
      const pctEl = document.getElementById('dmUploadProgressPct');
      const lblEl = document.getElementById('dmUploadProgressLabel');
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

function findDmFileById(dateiId) {
  const fid = Number(dateiId);
  for (const m of dmMessages) {
    if (Array.isArray(m.dateien)) {
      const hit = m.dateien.find(f => Number(f.id) === fid);
      if (hit) return hit;
    }
  }
  return null;
}

async function downloadDmFile(dateiId) {
  if (!currentUser || activeDmPartnerId === null) return;
  const file = findDmFileById(dateiId);
  const filename = file?.dateiname || 'datei';
  try {
    const headers = {};
    const token = getToken();
    if (token) headers['Authorization'] = `Bearer ${token}`;

    showToast(`Lade „${filename}“ herunter…`);
    const res = await fetch(`/api/direkt-chats/${activeDmPartnerId}/dateien/${dateiId}/download`, { headers });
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

async function deleteDmFile(dateiId) {
  if (!currentUser || activeDmPartnerId === null) return;
  const file = findDmFileById(dateiId);
  if (!confirm(`Datei „${file?.dateiname || ''}“ wirklich löschen?`)) return;
  try {
    await apiFetch(`/api/direkt-chats/${activeDmPartnerId}/dateien/${dateiId}`, { method: 'DELETE' });
    await loadDirectMessages(activeDmPartnerId, { force: true });
    await loadDirectConversations({ silent: true, force: true });
    showToast('Datei gelöscht.');
  } catch (err) {
    showToast(err.message || 'Datei konnte nicht gelöscht werden.', true);
  }
}

function onDmDraftInput(val) {
  if (activeDmPartnerId !== null) {
    dmDraftByPartner.set(Number(activeDmPartnerId), val);
  }
}

function onDmInputKeydown(event) {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    handleSendDirectMessage(event);
  }
}

async function handleSendDirectMessage(e) {
  if (e) {
    e.preventDefault();
    e.stopPropagation();
  }
  if (!currentUser || activeDmPartnerId === null || dmIsSending || dmIsUploading) return;

  const pid = Number(activeDmPartnerId);
  const input = document.getElementById('dmMessageInput');
  const btn = document.getElementById('dmSendBtn');
  const text = (input ? input.value : (dmDraftByPartner.get(pid) || '')).trim();
  const file = dmPendingFile;
  if (!text && !file) return;

  dmIsSending = true;
  if (btn) {
    btn.disabled = true;
    btn.textContent = file ? 'Lädt hoch…' : 'Sendet…';
  }

  try {
    let created;
    if (file) {
      dmIsUploading = true;
      const progWrap = document.getElementById('dmUploadProgressWrap');
      const bar = document.getElementById('dmUploadProgressBar');
      const pctEl = document.getElementById('dmUploadProgressPct');
      const lblEl = document.getElementById('dmUploadProgressLabel');
      if (bar) bar.style.width = '0%';
      if (pctEl) pctEl.textContent = '0 %';
      if (lblEl) lblEl.textContent = `Lade „${file.name}“ hoch…`;
      progWrap?.classList.remove('hidden');

      created = await uploadDmFileWithProgress(pid, file, text);
      clearDmPendingFile();
      showToast('Datei erfolgreich gesendet.');
    } else {
      created = await apiFetch(`/api/direkt-chats/${pid}/nachrichten`, {
        method: 'POST',
        body: JSON.stringify({ text })
      });
    }
    dmDraftByPartner.set(pid, '');
    if (input) input.value = '';
    const prevMaxId = lastSeenDmMsgIdByPartner.get(pid) || 0;
    lastSeenDmMsgIdByPartner.set(pid, Math.max(prevMaxId, Number(created?.id) || 0));
    dmMessages = [...dmMessages, created];
    dmMessagesSnapshot = JSON.stringify(dmMessages);
    renderDirectMessagesList({ scrollToBottom: true });
    await loadDirectConversations({ silent: true, force: true });
    if (canAutoFocusSearch()) input?.focus();
  } catch (err) {
    showToast(err.message || 'Nachricht konnte nicht gesendet werden.', true);
  } finally {
    dmIsUploading = false;
    dmIsSending = false;
    document.getElementById('dmUploadProgressWrap')?.classList.add('hidden');
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Senden';
    }
  }
}
