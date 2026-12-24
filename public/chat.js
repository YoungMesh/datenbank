// ============================================================================
// BECKER SOLINGEN – DIREKTE 1:1 MITARBEITER-CHATS & UNGELESEN-SYNC
// ============================================================================
let dmConversations = [];
let dmSearchQuery = '';
let activeDmPartnerId = null;
let activeDmPartner = null;
let dmMessages = [];
let dmMessagesSnapshot = '';
let dmDraftByPartner = new Map();
let dmPollTimer = null;
let dmIsSending = false;

let lastDmUnreadByPartner = new Map();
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
  lastDmUnreadByPartner = new Map();
  lastProjUnreadById = new Map();
  hasCommUnreadBaseline = false;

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

    // Projekt-Karten synchron halten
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
    const totalUnread = dmConversations.reduce((sum, c) => sum + Math.max(0, Number(c.ungelesen || 0)), 0);
    const badge = document.getElementById('tabMessagesCount');
    if (badge) {
      badge.textContent = totalUnread;
      badge.classList.toggle('has-open', totalUnread > 0);
    }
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
    matchesSearchTokens(dmSearchQuery, `${c.name} ${c.abteilung || ''} ${c.letzte_nachricht || ''}`)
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
    const preview = c.letzte_nachricht
      ? `${isLastMine ? 'Du: ' : ''}${c.letzte_nachricht}`
      : [c.abteilung || '', c.rolle === 'vorgesetzter' ? 'Vorgesetzte/r' : 'Mitarbeiter/in'].filter(Boolean).join(' · ');

    return `
      <button type="button" data-onclick="selectDirectChatPartner(${pid})" class="dm-conv-item ${active ? 'active' : ''}">
        <span class="emp-avatar ${active ? 'is-selected' : ''}">${escapeHtml(getInitials(c.vorname, c.nachname, c.name))}</span>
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

  renderDirectConversationsList();
  await loadDirectMessages(pid, { force: true, scrollToBottom: true });
  startDmPolling();
  if (canAutoFocusSearch()) setTimeout(() => input?.focus(), 20);
}

function closeActiveDirectChatMobile() {
  activeDmPartnerId = null;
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
  if (av) av.textContent = getInitials(partner.vorname, partner.nachname, partner.name);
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

    const conv = dmConversations.find(c => Number(c.id) === pid);
    if (conv) conv.ungelesen = 0;

    if (!force && silent && dmMessagesSnapshot === snap) return;
    dmMessagesSnapshot = snap;
    dmMessages = msgs;
    renderDirectMessagesList({ scrollToBottom });
    refreshCommUnreadCounts({ allowSound: false });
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
    container.innerHTML = `<div class="task-chat-state">Noch keine Nachrichten mit ${escapeHtml(name)}. Schreiben Sie einfach los!</div>`;
    return;
  }

  const selfId = Number(currentUser.id);
  container.innerHTML = dmMessages.map(m => {
    const isMine = Number(m.sender_id) === selfId;
    return `
      <div class="task-chat-msg ${isMine ? 'is-mine' : 'is-other'}">
        <div class="task-chat-meta">
          <span class="task-chat-sender">${isMine ? 'Du' : escapeHtml(m.sender_name)}</span>
          <span class="task-chat-time">${formatDateTime(m.erstellt_am)}</span>
        </div>
        <div class="task-chat-bubble">${escapeHtml(m.text)}</div>
      </div>
    `;
  }).join('');

  if (scrollToBottom || wasNearBottom) {
    container.scrollTop = container.scrollHeight;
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
  if (!currentUser || activeDmPartnerId === null || dmIsSending) return;

  const pid = Number(activeDmPartnerId);
  const input = document.getElementById('dmMessageInput');
  const btn = document.getElementById('dmSendBtn');
  const text = (input ? input.value : (dmDraftByPartner.get(pid) || '')).trim();
  if (!text) return;

  dmIsSending = true;
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Sendet…';
  }

  try {
    const created = await apiFetch(`/api/direkt-chats/${pid}/nachrichten`, {
      method: 'POST',
      body: JSON.stringify({ text })
    });
    dmDraftByPartner.set(pid, '');
    if (input) input.value = '';
    dmMessages = [...dmMessages, created];
    dmMessagesSnapshot = JSON.stringify(dmMessages);
    renderDirectMessagesList({ scrollToBottom: true });
    await loadDirectConversations({ silent: true, force: true });
    if (canAutoFocusSearch()) input?.focus();
  } catch (err) {
    showToast(err.message || 'Nachricht konnte nicht gesendet werden.', true);
  } finally {
    dmIsSending = false;
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Senden';
    }
  }
}
