const ALLOWED_DESC_TAGS = new Set(['b', 'strong', 'i', 'em', 'u', 'ul', 'ol', 'li', 'br', 'p', 'div']);
const DROP_DESC_TAGS = new Set([
  'script', 'style', 'iframe', 'object', 'embed', 'svg', 'math',
  'noscript', 'template', 'head', 'textarea', 'title', 'xmp', 'noembed', 'noframes', 'plaintext'
]);

let currentUser = null;
let tasks = [];
let currentFilter = 'alle';
let activeView = 'mine';
let selectedEmployeeId = 'alle';
let selectedDeptFilter = 'alle';

let allMitarbeiter = [];
let lastMitarbeiterSnapshot = '';
let allAbteilungen = [];

let createSelectedIds = new Set();
let createPickerOpen = false;
let createSearch = '';
let createDeptFilter = 'alle';

let empFilterDropdownOpen = false;
let empFilterSearch = '';
let empFilterOnlyOpen = false;
let lastEmployeeTasksCache = [];

let openPopoverTaskId = null;
let openInfoTaskId = null;
let popoverDraftIds = new Set();
let popoverSearch = '';
let popoverDeptFilter = 'alle';

let openChatTaskId = null;
let chatMessagesByGroup = new Map();
let chatParticipantsByGroup = new Map();
let chatDraftsByGroup = new Map();
let chatSnapshotByGroup = new Map();
let chatErrorByGroup = new Map();
let chatLoadingTaskId = null;
let chatSendingTaskId = null;
let chatPollTimer = null;

let taskViewMode = 'list';
try {
  if (localStorage.getItem('becker_task_view') === 'kanban') taskViewMode = 'kanban';
} catch (_) {}
let draggedTaskId = null;

let openChecklistTaskId = null;
let checklistItemsByTaskId = new Map();
let checklistLoadingTaskId = null;
let checklistErrorByTaskId = new Map();
let checklistDraftByTaskId = new Map();

let lastTasksSnapshot = '';
let isLoadingTasks = false;
let knownTaskIds = new Set();
let hasLoadedInitialTasks = false;
let isSavingReassign = false;
let toastTimer = null;

const NOTIFICATION_SOUND_URL = '/notification.mp3';
const NOTIFICATION_SOUND_VOLUME = 0.6;
let notificationAudio = null;
let audioUnlocked = false;
let audioUnlockInFlight = false;
let lastSoundPlayedAt = 0;
let lastUnreadByGroup = new Map();
let hasUnreadBaseline = false;
let lastSeenChatMsgIdByGroup = new Map();
let backgroundPollTimer = null;

function initNotificationAudio() {
  if (!notificationAudio && typeof Audio !== 'undefined') {
    notificationAudio = new Audio(NOTIFICATION_SOUND_URL);
    notificationAudio.preload = 'auto';
    notificationAudio.volume = NOTIFICATION_SOUND_VOLUME;
  }
  return notificationAudio;
}

function tryUnlockNotificationAudio() {
  if (audioUnlocked || audioUnlockInFlight) return;
  const audio = initNotificationAudio();
  if (!audio) return;
  audioUnlockInFlight = true;
  audio.muted = true;
  const p = audio.play();
  if (p && typeof p.then === 'function') {
    p.then(() => {
      audio.pause();
      audio.currentTime = 0;
      audio.muted = false;
      audio.volume = NOTIFICATION_SOUND_VOLUME;
      audioUnlocked = true;
      document.removeEventListener('pointerdown', tryUnlockNotificationAudio);
      document.removeEventListener('keydown', tryUnlockNotificationAudio);
    }).catch(() => {
      audio.muted = false;
    }).finally(() => {
      audioUnlockInFlight = false;
    });
  } else {
    audio.muted = false;
    audioUnlockInFlight = false;
  }
}

const SOUND_PREF_KEY = 'becker_sound_enabled';
let soundEnabled = true;
try {
  soundEnabled = localStorage.getItem(SOUND_PREF_KEY) !== 'false';
} catch (_) {}

function saveSoundPreference(enabled) {
  soundEnabled = Boolean(enabled);
  try {
    localStorage.setItem(SOUND_PREF_KEY, soundEnabled ? 'true' : 'false');
  } catch (_) {}
  updateSoundToggleButton();
}

function updateSoundToggleButton() {
  const btn = document.getElementById('soundToggleBtn');
  if (!btn) return;
  if (soundEnabled) {
    btn.textContent = 'Ton an';
    btn.style.background = '#ffffff';
    btn.style.color = '#1d1d1f';
    btn.style.border = '1px solid #d2d2d7';
    btn.title = 'Benachrichtigungs-Sound ausschalten';
    btn.setAttribute('aria-pressed', 'true');
  } else {
    btn.textContent = 'Ton aus';
    btn.style.background = '#f2f2f7';
    btn.style.color = '#6e6e73';
    btn.style.border = '1px solid #d2d2d7';
    btn.title = 'Benachrichtigungs-Sound einschalten';
    btn.setAttribute('aria-pressed', 'false');
  }
}

function toggleNotificationSound() {
  saveSoundPreference(!soundEnabled);
  if (soundEnabled) {
    tryUnlockNotificationAudio();
    showToast('Benachrichtigungs-Sound eingeschaltet.');
  } else {
    showToast('Benachrichtigungs-Sound stummgeschaltet.');
  }
}

function ensureSoundToggleButton() {
  let btn = document.getElementById('soundToggleBtn');
  if (btn) return btn;
  const appScreen = document.getElementById('appScreen');
  if (!appScreen) return null;

  btn = document.createElement('button');
  btn.id = 'soundToggleBtn';
  btn.type = 'button';
  btn.onclick = toggleNotificationSound;
  btn.style.cssText = [
    'position:fixed',
    'bottom:18px',
    'right:18px',
    'z-index:45',
    'display:inline-flex',
    'align-items:center',
    'gap:6px',
    'padding:8px 14px',
    'border-radius:999px',
    'font-size:12px',
    'font-weight:600',
    'line-height:1',
    'cursor:pointer',
    'box-shadow:0 4px 14px rgba(0,0,0,0.08)',
    'transition:all 0.15s ease'
  ].join(';');

  appScreen.appendChild(btn);
  updateSoundToggleButton();
  return btn;
}

function playNotificationSound() {
  if (!soundEnabled) return;
  const now = Date.now();
  if (now - lastSoundPlayedAt < 1500) return;
  const audio = initNotificationAudio();
  if (!audio) return;
  lastSoundPlayedAt = now;
  try {
    audio.muted = false;
    audio.volume = NOTIFICATION_SOUND_VOLUME;
    audio.currentTime = 0;
    const p = audio.play();
    if (p && typeof p.catch === 'function') {
      p.catch(() => {});
    }
  } catch (_) {}
}

function syncUnreadSoundState(taskList, { allowSound = true } = {}) {
  const nextUnreadByGroup = new Map();
  (Array.isArray(taskList) ? taskList : []).forEach(t => {
    const key = getTaskChatKey(t);
    const cnt = Math.max(0, Number(t.chat_ungelesen || 0));
    if (cnt > (nextUnreadByGroup.get(key) || 0)) {
      nextUnreadByGroup.set(key, cnt);
    }
  });

  let hasNewUnread = false;
  if (hasUnreadBaseline && allowSound) {
    const openChatKey = openChatTaskId !== null ? getTaskChatKey(openChatTaskId) : null;
    for (const [key, cnt] of nextUnreadByGroup) {
      if (key === openChatKey) continue;
      if (cnt > (lastUnreadByGroup.get(key) || 0)) {
        hasNewUnread = true;
        break;
      }
    }
  }

  lastUnreadByGroup = nextUnreadByGroup;
  hasUnreadBaseline = true;

  if (hasNewUnread) {
    playNotificationSound();
  }
}

function stopBackgroundPoll() {
  if (backgroundPollTimer) {
    clearInterval(backgroundPollTimer);
    backgroundPollTimer = null;
  }
}

function startBackgroundPoll() {
  stopBackgroundPoll();

  backgroundPollTimer = setInterval(() => {
    if (!currentUser) return;
    loadTasks({ silent: true });
    if (typeof refreshCommUnreadCounts === 'function') {
      refreshCommUnreadCounts({ allowSound: true });
    }
  }, 10000);
}

function getToken() {
  return sessionStorage.getItem('becker_jwt');
}

function canAutoFocusSearch() {
  return window.matchMedia && window.matchMedia('(pointer: fine)').matches;
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeRichHtmlClient(raw) {
  if (raw == null || raw === '') return '';
  const doc = new DOMParser().parseFromString(String(raw), 'text/html');

  function walk(node) {
    if (node.nodeType === Node.TEXT_NODE) return escapeHtml(node.nodeValue || '');
    if (node.nodeType !== Node.ELEMENT_NODE) return '';
    const tag = node.tagName.toLowerCase();
    if (DROP_DESC_TAGS.has(tag)) return '';
    let inner = '';
    for (const child of node.childNodes) inner += walk(child);
    if (tag === 'br') return '<br>';
    if (ALLOWED_DESC_TAGS.has(tag)) return `<${tag}>${inner}</${tag}>`;
    return inner;
  }

  let html = '';
  for (const child of doc.body.childNodes) html += walk(child);
  const textCheck = html.replace(/<[^>]*>/g, '').replace(/&nbsp;/gi, ' ').replace(/\u00a0/g, ' ').trim();
  return textCheck.length > 0 ? html : '';
}

function showToast(msg, isError = false) {
  const el = document.getElementById('portalToast');
  if (!el) return;
  el.textContent = msg;
  el.className = isError ? 'visible error' : 'visible';
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = ''; }, 4000);
}

function getMitarbeiterMap() {
  const map = new Map();
  allMitarbeiter.forEach(m => map.set(Number(m.id), m));
  return map;
}

function isInsideProjectWorkspace() {
  return activeView === 'projects' && typeof activeProjectId === 'number' && activeProjectId !== null;
}

function getWorkspaceTasks() {
  if (isInsideProjectWorkspace() && Array.isArray(projectTasks)) {
    return projectTasks;
  }
  return getVisibleTasks();
}

function findTaskById(id) {
  const idNum = Number(id);
  if (isInsideProjectWorkspace() && Array.isArray(projectTasks)) {
    const inProj = projectTasks.find(t => Number(t.id) === idNum);
    if (inProj) return inProj;
  }
  return tasks.find(t => Number(t.id) === idNum) || (Array.isArray(projectTasks) ? projectTasks.find(t => Number(t.id) === idNum) : null) || null;
}

function getMitarbeiterName(id) {
  const found = allMitarbeiter.find(m => Number(m.id) === Number(id));
  if (found) return `${found.vorname} ${found.nachname}`;
  const fromTask = getWorkspaceTasks().find(t => Number(t.empfaenger_id) === Number(id))
    || tasks.find(t => Number(t.empfaenger_id) === Number(id));
  return fromTask ? fromTask.empfaenger_name : 'Mitarbeiter';
}

function getTaskAssignees(task) {
  if (Array.isArray(task.alle_empfaenger) && task.alle_empfaenger.length > 0) {
    return task.alle_empfaenger.map(a => ({
      id: Number(a.id),
      name: String(a.name || getMitarbeiterName(a.id)),
      status: a.status || 'offen'
    }));
  }
  return [{
    id: Number(task.empfaenger_id),
    name: String(task.empfaenger_name || ''),
    status: task.status || 'offen'
  }];
}

function getTaskChatKey(taskOrId) {
  if (taskOrId && typeof taskOrId === 'object') {
    return String(taskOrId.gruppe_id || `legacy-${Number(taskOrId.id)}`);
  }
  const idNum = Number(taskOrId);
  const found = findTaskById(idNum);
  return found && found.gruppe_id ? String(found.gruppe_id) : `legacy-${idNum}`;
}

function getVisibleTasks() {
  return tasks.filter(t => {
    if (currentUser.rolle !== 'vorgesetzter' && t.status === 'erledigt' && t.erledigt_am) {
      if (Date.now() - new Date(t.erledigt_am).getTime() > 24 * 60 * 60 * 1000) return false;
    }
    return true;
  });
}

async function apiFetch(url, options = {}) {
  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
  const token = getToken();
  if (token) headers['Authorization'] = `Bearer ${token}`;

  const res = await fetch(url, { ...options, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && token) logout();
    const err = new Error(data.error || 'Anfrage fehlgeschlagen');
    err.status = res.status;
    throw err;
  }
  return data;
}

function stopChatPolling() {
  if (chatPollTimer) {
    clearInterval(chatPollTimer);
    chatPollTimer = null;
  }
}

function startChatPolling() {
  stopChatPolling();
  chatPollTimer = setInterval(() => {
    if (!currentUser || openChatTaskId === null) {
      stopChatPolling();
      return;
    }
    loadTaskChat(openChatTaskId, { silent: true });
  }, 5000);
}

function resetChatState() {
  stopChatPolling();
  openChatTaskId = null;
  chatMessagesByGroup = new Map();
  chatParticipantsByGroup = new Map();
  chatDraftsByGroup = new Map();
  chatSnapshotByGroup = new Map();
  chatErrorByGroup = new Map();
  lastSeenChatMsgIdByGroup = new Map();
  lastUnreadByGroup = new Map();
  hasUnreadBaseline = false;
  chatLoadingTaskId = null;
}

function buildChatParticipantsHtml(chatKey) {
  const participants = chatParticipantsByGroup.get(chatKey) || [];
  if (participants.length === 0) {
    return '<span class="task-chat-part-muted">Nur für Zuweiser und alle Zugewiesenen sichtbar</span>';
  }
  return participants.map(p => {
    const isSelf = currentUser && Number(p.id) === Number(currentUser.id);
    const roleTag = p.ist_auftraggeber ? ' · Zuweiser' : (p.rolle === 'vorgesetzter' ? ' · Vorges.' : '');
    return `<span class="task-chat-part-chip ${isSelf ? 'is-self' : ''}">${escapeHtml(p.name)}${roleTag}</span>`;
  }).join('');
}

function buildChatMessagesHtml(taskIdNum, chatKey) {
  const messages = chatMessagesByGroup.get(chatKey) || [];
  const errMsg = chatErrorByGroup.get(chatKey) || '';

  if (chatLoadingTaskId === taskIdNum && messages.length === 0) {
    return '<div class="task-chat-state">Nachrichten werden geladen…</div>';
  }
  if (errMsg && messages.length === 0) {
    return `<div class="task-chat-state is-error">${escapeHtml(errMsg)}</div>`;
  }
  if (messages.length === 0) {
    return '<div class="task-chat-state">Noch keine Nachrichten. Hier können alle Zugewiesenen und der Zuweiser ungestört schreiben.</div>';
  }

  const selfId = currentUser ? Number(currentUser.id) : -1;
  return messages.map(m => {
    const isMine = Number(m.sender_id) === selfId;
    const roleLabel = !isMine && m.sender_rolle === 'vorgesetzter' ? ' · Vorges.' : '';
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
          <div class="task-chat-bubble">${escapeHtml(m.text)}</div>
        </div>
      </div>
    `;
  }).join('') + (errMsg ? `<div class="task-chat-state is-error">${escapeHtml(errMsg)}</div>` : '');
}

function updateTaskChatBadges(chatKey, unreadCount, totalCount = null) {
  const safeUnread = Math.max(0, Number(unreadCount) || 0);
  lastUnreadByGroup.set(chatKey, safeUnread);
  const lists = Array.isArray(projectTasks) ? [tasks, projectTasks] : [tasks];
  lists.forEach(list => {
    list.forEach(t => {
      if (getTaskChatKey(t) === chatKey) {
        t.chat_ungelesen = safeUnread;
        if (totalCount !== null) t.chat_anzahl = Math.max(0, Number(totalCount) || 0);

        const badge = document.getElementById(`chatCount-${Number(t.id)}`);
        if (badge) {
          badge.textContent = safeUnread > 0 ? String(safeUnread) : '';
          badge.classList.toggle('has-msgs', safeUnread > 0);
          badge.style.display = safeUnread > 0 ? '' : 'none';
        }
      }
    });
  });
}

function refreshOpenChatDom(taskIdNum, { scrollToBottom = false } = {}) {
  const chatKey = getTaskChatKey(taskIdNum);
  const msgEl = document.getElementById(`chatMessages-${taskIdNum}`);
  const partEl = document.getElementById(`chatParticipants-${taskIdNum}`);
  const wasNearBottom = msgEl ? (msgEl.scrollHeight - msgEl.scrollTop - msgEl.clientHeight < 70) : true;

  if (partEl) partEl.innerHTML = buildChatParticipantsHtml(chatKey);
  if (msgEl) {
    msgEl.innerHTML = buildChatMessagesHtml(taskIdNum, chatKey);
    if (scrollToBottom || wasNearBottom) {
      msgEl.scrollTop = msgEl.scrollHeight;
    }
  }
}

async function loadTaskChat(taskId, { silent = false, scrollToBottom = false } = {}) {
  const taskIdNum = Number(taskId);
  if (!currentUser || !Number.isInteger(taskIdNum)) return;
  const chatKey = getTaskChatKey(taskIdNum);

  if (!silent) {
    chatLoadingTaskId = taskIdNum;
    chatErrorByGroup.delete(chatKey);
    if (openChatTaskId === taskIdNum) refreshOpenChatDom(taskIdNum);
  }

  try {
    const data = await apiFetch(`/api/aufgaben/${taskIdNum}/nachrichten`);
    if (!currentUser) return;

    const resolvedKey = data.gruppe_id ? String(data.gruppe_id) : chatKey;
    const participants = Array.isArray(data.teilnehmer) ? data.teilnehmer : [];
    const messages = Array.isArray(data.nachrichten) ? data.nachrichten : [];
    const nextSnap = JSON.stringify({ participants, messages });

    chatErrorByGroup.delete(resolvedKey);
    if (chatLoadingTaskId === taskIdNum) chatLoadingTaskId = null;

    const selfId = Number(currentUser.id);
    const maxMsgId = messages.reduce((max, m) => Math.max(max, Number(m.id) || 0), 0);
    const prevMaxId = lastSeenChatMsgIdByGroup.get(resolvedKey);
    const hasIncomingNewMsg = silent && prevMaxId !== undefined && messages.some(
      m => Number(m.id) > prevMaxId && Number(m.sender_id) !== selfId
    );
    lastSeenChatMsgIdByGroup.set(resolvedKey, Math.max(prevMaxId || 0, maxMsgId));

    updateTaskChatBadges(resolvedKey, 0, messages.length);

    if (hasIncomingNewMsg) {
      playNotificationSound();
    }

    if (silent && chatSnapshotByGroup.get(resolvedKey) === nextSnap) {
      return;
    }

    chatSnapshotByGroup.set(resolvedKey, nextSnap);
    chatParticipantsByGroup.set(resolvedKey, participants);
    chatMessagesByGroup.set(resolvedKey, messages);

    if (openChatTaskId !== null && getTaskChatKey(openChatTaskId) === resolvedKey) {
      refreshOpenChatDom(openChatTaskId, { scrollToBottom });
    }
  } catch (err) {
    if (chatLoadingTaskId === taskIdNum) chatLoadingTaskId = null;
    if (!currentUser) return;

    if (err.status === 403 || err.status === 404) {
      stopChatPolling();
    }
    chatErrorByGroup.set(chatKey, err.message || 'Chat konnte nicht geladen werden.');
    if (openChatTaskId !== null && getTaskChatKey(openChatTaskId) === chatKey) {
      refreshOpenChatDom(openChatTaskId);
    }
  }
}

function toggleTaskChat(taskId, event) {
  if (event) event.stopPropagation();
  const numericId = Number(taskId);
  closeEmpFilterDropdown();

  if (openChatTaskId === numericId) {
    closeTaskChat();
    return;
  }

  openPopoverTaskId = null;
  openInfoTaskId = null;
  popoverDraftIds = new Set();
  openChatTaskId = numericId;

  updateTaskChatBadges(getTaskChatKey(numericId), 0);
  renderTasks();

  const msgEl = document.getElementById(`chatMessages-${numericId}`);
  if (msgEl) msgEl.scrollTop = msgEl.scrollHeight;

  loadTaskChat(numericId, { silent: false, scrollToBottom: true });
  startChatPolling();

  if (canAutoFocusSearch()) {
    setTimeout(() => document.getElementById(`chatInput-${numericId}`)?.focus(), 20);
  }
}

function closeTaskChat(event) {
  if (event) event.stopPropagation();
  if (openChatTaskId === null) return;
  openChatTaskId = null;
  stopChatPolling();
  renderTasks();
}

function onChatDraftInput(taskId, val) {
  chatDraftsByGroup.set(getTaskChatKey(taskId), val);
}

function onChatInputKeydown(taskId, event) {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    sendTaskChatMessage(taskId, event);
  }
}

async function sendTaskChatMessage(taskId, event) {
  if (event) {
    event.preventDefault();
    event.stopPropagation();
  }
  const taskIdNum = Number(taskId);
  if (!currentUser || chatSendingTaskId === taskIdNum) return;

  const chatKey = getTaskChatKey(taskIdNum);
  const inputEl = document.getElementById(`chatInput-${taskIdNum}`);
  const sendBtn = document.getElementById(`chatSendBtn-${taskIdNum}`);
  const rawText = inputEl ? inputEl.value : (chatDraftsByGroup.get(chatKey) || '');
  const text = rawText.trim();
  if (!text) return;

  chatSendingTaskId = taskIdNum;
  if (sendBtn) {
    sendBtn.disabled = true;
    sendBtn.textContent = 'Sendet…';
  }

  try {
    const created = await apiFetch(`/api/aufgaben/${taskIdNum}/nachrichten`, {
      method: 'POST',
      body: JSON.stringify({ text })
    });
    if (!currentUser) return;

    chatDraftsByGroup.set(chatKey, '');
    if (inputEl) inputEl.value = '';
    chatErrorByGroup.delete(chatKey);

    const existing = chatMessagesByGroup.get(chatKey) || [];
    const updated = [...existing, created];
    const participants = chatParticipantsByGroup.get(chatKey) || [];
    chatMessagesByGroup.set(chatKey, updated);
    chatSnapshotByGroup.set(chatKey, JSON.stringify({ participants, messages: updated }));
    updateTaskChatBadges(chatKey, 0, updated.length);

    if (openChatTaskId !== null && getTaskChatKey(openChatTaskId) === chatKey) {
      refreshOpenChatDom(openChatTaskId, { scrollToBottom: true });
      document.getElementById(`chatInput-${openChatTaskId}`)?.focus();
    }
  } catch (err) {
    if (!currentUser) return;
    chatErrorByGroup.set(chatKey, err.message || 'Nachricht konnte nicht gesendet werden.');
    if (openChatTaskId !== null && getTaskChatKey(openChatTaskId) === chatKey) {
      refreshOpenChatDom(openChatTaskId);
    }
    showToast(err.message || 'Nachricht konnte nicht gesendet werden.', true);
  } finally {
    if (chatSendingTaskId === taskIdNum) chatSendingTaskId = null;
    const btn = document.getElementById(`chatSendBtn-${taskIdNum}`);
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Senden';
    }
  }
}

function renderTaskChatDrawerHtml(task) {
  const taskIdNum = Number(task.id);
  const chatKey = getTaskChatKey(task);
  const draft = chatDraftsByGroup.get(chatKey) || '';
  const isSending = chatSendingTaskId === taskIdNum;

  return `
    <div id="chatDrawer-${taskIdNum}" class="task-chat-drawer" data-onclick="event.stopPropagation()">
      <div class="task-chat-header">
        <div class="task-chat-title-wrap">
          <span class="task-chat-title">Privater Ticket-Chat</span>
          <div id="chatParticipants-${taskIdNum}" class="task-chat-participants">
            ${buildChatParticipantsHtml(chatKey)}
          </div>
        </div>
        <button type="button" data-onclick="closeTaskChat(event)" class="task-chat-close" title="Chat schließen" aria-label="Chat schließen">✕</button>
      </div>
      <div id="chatMessages-${taskIdNum}" class="task-chat-messages">
        ${buildChatMessagesHtml(taskIdNum, chatKey)}
      </div>
      <form class="task-chat-form" data-onsubmit="sendTaskChatMessage(${taskIdNum}, event)">
        <textarea
          id="chatInput-${taskIdNum}"
          class="task-chat-input"
          rows="1"
          maxlength="2000"
          placeholder="Nachricht schreiben… (Enter = Senden)"
          data-oninput="onChatDraftInput(${taskIdNum}, this.value)"
          data-onkeydown="onChatInputKeydown(${taskIdNum}, event)"
        >${escapeHtml(draft)}</textarea>
        <button id="chatSendBtn-${taskIdNum}" type="submit" class="task-chat-send" ${isSending ? 'disabled' : ''}>
          ${isSending ? 'Sendet…' : 'Senden'}
        </button>
      </form>
    </div>
  `;
}

function updateChecklistTaskCounts(taskId, items) {
  const tid = Number(taskId);
  const task = tasks.find(t => Number(t.id) === tid);
  if (task) {
    task.teilschritte_gesamt = items.length;
    task.teilschritte_erledigt = items.filter(i => i.erledigt).length;
  }
}

function renderTaskChecklistDrawerHtml(task) {
  const taskIdNum = Number(task.id);
  const items = checklistItemsByTaskId.get(taskIdNum) || [];
  const isLoading = checklistLoadingTaskId === taskIdNum;
  const err = checklistErrorByTaskId.get(taskIdNum) || '';
  const draft = checklistDraftByTaskId.get(taskIdNum) || '';
  const doneCount = items.filter(i => i.erledigt).length;

  const listHtml = isLoading && items.length === 0
    ? '<div class="task-checklist-empty">Teilschritte werden geladen…</div>'
    : items.length === 0
      ? '<div class="task-checklist-empty">Noch keine Teilschritte angelegt.</div>'
      : items.map(item => `
          <div class="task-checklist-item ${item.erledigt ? 'is-done' : ''}">
            <label class="task-checklist-label">
              <input type="checkbox" class="assignee-check" ${item.erledigt ? 'checked' : ''} data-onchange="toggleChecklistStep(${taskIdNum}, ${Number(item.id)}, this.checked)" />
              <span class="task-checklist-text">${escapeHtml(item.text)}</span>
            </label>
            <button type="button" data-onclick="deleteChecklistStep(${taskIdNum}, ${Number(item.id)})" class="task-checklist-del" title="Teilschritt löschen" aria-label="Teilschritt löschen">✕</button>
          </div>
        `).join('');

  return `
    <div id="checklistDrawer-${taskIdNum}" class="task-checklist-drawer" data-onclick="event.stopPropagation()">
      <div class="task-checklist-header">
        <span class="task-checklist-title">Checkliste <span class="task-checklist-progress">${doneCount}/${items.length}</span></span>
        <button type="button" data-onclick="closeTaskChecklist(event)" class="task-chat-close" title="Checkliste schließen" aria-label="Checkliste schließen">✕</button>
      </div>
      ${err ? `<div class="task-checklist-error">${escapeHtml(err)}</div>` : ''}
      <div class="task-checklist-list">${listHtml}</div>
      <form class="task-checklist-form" data-onsubmit="addChecklistStep(${taskIdNum}, event)">
        <input
          id="checklistInput-${taskIdNum}"
          type="text"
          maxlength="300"
          autocomplete="off"
          placeholder="Neuer Teilschritt…"
          value="${escapeHtml(draft)}"
          data-oninput="onChecklistDraftInput(${taskIdNum}, this.value)"
          class="task-checklist-input"
        />
        <button type="submit" class="task-checklist-add">+</button>
      </form>
    </div>
  `;
}

async function toggleTaskChecklist(taskId, event) {
  if (event) event.stopPropagation();
  const tid = Number(taskId);
  if (openChecklistTaskId === tid) {
    openChecklistTaskId = null;
    renderTasks();
    return;
  }
  openChecklistTaskId = tid;
  openPopoverTaskId = null;
  openInfoTaskId = null;
  checklistErrorByTaskId.delete(tid);
  renderTasks();
  await loadTaskChecklist(tid);
}

function closeTaskChecklist(event) {
  if (event) event.stopPropagation();
  openChecklistTaskId = null;
  renderTasks();
}

function onChecklistDraftInput(taskId, value) {
  checklistDraftByTaskId.set(Number(taskId), String(value || ''));
}

async function loadTaskChecklist(taskId) {
  const tid = Number(taskId);
  checklistLoadingTaskId = tid;
  try {
    const items = await apiFetch(`/api/aufgaben/${tid}/teilschritte`);
    const safeItems = Array.isArray(items) ? items : [];
    checklistItemsByTaskId.set(tid, safeItems);
    checklistErrorByTaskId.delete(tid);
    updateChecklistTaskCounts(tid, safeItems);
  } catch (err) {
    checklistErrorByTaskId.set(tid, err.message || 'Teilschritte konnten nicht geladen werden');
  } finally {
    if (checklistLoadingTaskId === tid) checklistLoadingTaskId = null;
    if (openChecklistTaskId === tid) renderTasks();
  }
}

async function addChecklistStep(taskId, event) {
  if (event) event.preventDefault();
  const tid = Number(taskId);
  const input = document.getElementById(`checklistInput-${tid}`);
  const text = (input ? input.value : (checklistDraftByTaskId.get(tid) || '')).trim();
  if (!text) return;
  try {
    const created = await apiFetch(`/api/aufgaben/${tid}/teilschritte`, {
      method: 'POST',
      body: JSON.stringify({ text })
    });
    const list = [...(checklistItemsByTaskId.get(tid) || []), created];
    checklistItemsByTaskId.set(tid, list);
    checklistDraftByTaskId.set(tid, '');
    checklistErrorByTaskId.delete(tid);
    updateChecklistTaskCounts(tid, list);
    renderTasks();
    const nextInput = document.getElementById(`checklistInput-${tid}`);
    if (nextInput) nextInput.focus();
  } catch (err) {
    checklistErrorByTaskId.set(tid, err.message || 'Teilschritt konnte nicht gespeichert werden');
    renderTasks();
  }
}

async function toggleChecklistStep(taskId, schrittId, checked) {
  const tid = Number(taskId);
  const sid = Number(schrittId);
  try {
    const updated = await apiFetch(`/api/aufgaben/${tid}/teilschritte/${sid}`, {
      method: 'PATCH',
      body: JSON.stringify({ erledigt: Boolean(checked) })
    });
    const list = (checklistItemsByTaskId.get(tid) || []).map(item =>
      Number(item.id) === sid ? updated : item
    );
    checklistItemsByTaskId.set(tid, list);
    checklistErrorByTaskId.delete(tid);
    updateChecklistTaskCounts(tid, list);
    renderTasks();
  } catch (err) {
    showToast(err.message || 'Status konnte nicht gespeichert werden', true);
    await loadTaskChecklist(tid);
  }
}

async function deleteChecklistStep(taskId, schrittId) {
  const tid = Number(taskId);
  const sid = Number(schrittId);
  try {
    await apiFetch(`/api/aufgaben/${tid}/teilschritte/${sid}`, { method: 'DELETE' });
    const list = (checklistItemsByTaskId.get(tid) || []).filter(item => Number(item.id) !== sid);
    checklistItemsByTaskId.set(tid, list);
    checklistErrorByTaskId.delete(tid);
    updateChecklistTaskCounts(tid, list);
    renderTasks();
  } catch (err) {
    showToast(err.message || 'Teilschritt konnte nicht gelöscht werden', true);
  }
}

function switchAuthTab(tab) {
  document.getElementById('authError').classList.add('hidden');
  const isLogin = tab === 'login';
  ['authInfo', 'forgotForm', 'resetForm', 'verifyForm'].forEach(id => document.getElementById(id).classList.add('hidden'));
  document.getElementById('loginForm').classList.toggle('hidden', !isLogin);
  document.getElementById('registerForm').classList.toggle('hidden', isLogin);
  document.getElementById('tabLoginBtn').className = isLogin
    ? 'px-4 py-2 rounded-lg text-sm font-semibold bg-white text-ink shadow-sm'
    : 'px-4 py-2 rounded-lg text-sm font-medium text-muted hover:text-ink';
  document.getElementById('tabRegisterBtn').className = !isLogin
    ? 'px-4 py-2 rounded-lg text-sm font-semibold bg-white text-ink shadow-sm'
    : 'px-4 py-2 rounded-lg text-sm font-medium text-muted hover:text-ink';
}

function showAuthError(msg) {
  const el = document.getElementById('authError');
  el.textContent = msg;
  el.classList.remove('hidden');
}

async function handleLogin(e) {
  e.preventDefault();
  try {
    document.getElementById('authError').classList.add('hidden');
    const data = await apiFetch('/api/login', {
      method: 'POST',
      body: JSON.stringify({
        email: document.getElementById('loginEmail').value,
        passwort: document.getElementById('loginPassword').value
      })
    });
    sessionStorage.setItem('becker_jwt', data.token);
    sessionStorage.setItem('becker_user', JSON.stringify(data.user));
    await enterPortal(data.user);
  } catch (err) {
    showAuthError(err.message);
  }
}

async function handleRegister(e) {
  e.preventDefault();
  try {
    document.getElementById('authError').classList.add('hidden');
    const data = await apiFetch('/api/register', {
      method: 'POST',
      body: JSON.stringify({
        vorname: document.getElementById('regVorname').value,
        nachname: document.getElementById('regNachname').value,
        email: document.getElementById('regEmail').value,
        abteilung_id: document.getElementById('regAbteilung').value || null,
        passwort: document.getElementById('regPassword').value
      })
    });
    if (!data.token) {

      document.getElementById('registerForm').reset();
      switchAuthTab('login');
      showAuthInfo(data.message);
      return;
    }
    sessionStorage.setItem('becker_jwt', data.token);
    sessionStorage.setItem('becker_user', JSON.stringify(data.user));
    await enterPortal(data.user);
  } catch (err) {
    showAuthError(err.message);
  }
}

function logout() {
  sessionStorage.removeItem('becker_jwt');
  sessionStorage.removeItem('becker_user');
  currentUser = null;
  tasks = [];
  allMitarbeiter = [];
  lastMitarbeiterSnapshot = '';
  activeView = 'mine';
  selectedEmployeeId = 'alle';
  selectedDeptFilter = 'alle';
  createSelectedIds = new Set();
  createPickerOpen = false;
  createSearch = '';
  createDeptFilter = 'alle';
  empFilterDropdownOpen = false;
  empFilterSearch = '';
  empFilterOnlyOpen = false;
  lastEmployeeTasksCache = [];
  openPopoverTaskId = null;
  openInfoTaskId = null;
  popoverDraftIds = new Set();
  popoverSearch = '';
  popoverDeptFilter = 'alle';
  stopBackgroundPoll();
  resetChatState();
  lastTasksSnapshot = '';
  isLoadingTasks = false;
  knownTaskIds = new Set();
  hasLoadedInitialTasks = false;
  isSavingReassign = false;
  resetCalendarState();
  if (typeof resetEmployeeManagementState === 'function') resetEmployeeManagementState();
  if (typeof resetProjectsState === 'function') resetProjectsState();
  if (typeof resetDirectChatState === 'function') resetDirectChatState();

  document.getElementById('appScreen').classList.add('hidden');
  document.getElementById('calendarWorkspace').classList.add('hidden');
  document.getElementById('projectsListView')?.classList.add('hidden');
  document.getElementById('activeProjectHeader')?.classList.add('hidden');
  document.getElementById('projectChatView')?.classList.add('hidden');
  document.getElementById('projectMembersView')?.classList.add('hidden');
  document.getElementById('messagesWorkspace')?.classList.add('hidden');
  document.getElementById('tasksWorkspace').classList.remove('hidden');
  document.getElementById('employeeFilterBar').classList.add('hidden');
  document.getElementById('authScreen').classList.remove('hidden');
}

function syncCreateDeptUI() {
  const deptRow = document.getElementById('createDeptRow');
  const deptSel = document.getElementById('createDeptSelect');
  const addDeptBtn = document.getElementById('createAddDeptBtn');
  const hasDepts = populateDeptSelect(deptSel, createDeptFilter, { list: allMitarbeiter });

  if (!hasDepts) {
    createDeptFilter = 'alle';
    deptRow.classList.add('hidden');
    addDeptBtn.classList.add('hidden');
    return;
  }

  deptRow.classList.remove('hidden');
  if (createDeptFilter !== 'alle') {
    const count = allMitarbeiter.filter(m => getDeptKey(m.abteilung) === createDeptFilter).length;
    addDeptBtn.textContent = `+ Abteilung (${count})`;
    addDeptBtn.classList.remove('hidden');
  } else {
    addDeptBtn.classList.add('hidden');
  }
}

function renderCreateChips() {
  const chipsEl = document.getElementById('createSelectedChips');
  const countEl = document.getElementById('assigneeCount');
  const footerCount = document.getElementById('createPickerFooterCount');
  const clearBtn = document.getElementById('createChipsClearBtn');
  if (!chipsEl || !currentUser) return;

  createSelectedIds = new Set(
    Array.from(createSelectedIds).filter(id => allMitarbeiter.some(m => Number(m.id) === Number(id))).map(Number)
  );
  const count = createSelectedIds.size;
  if (countEl) countEl.textContent = `(${count})`;
  if (footerCount) footerCount.textContent = `${count} ausgewählt`;
  if (clearBtn) clearBtn.classList.toggle('hidden', count === 0 || (count === 1 && createSelectedIds.has(Number(currentUser.id))));

  if (count === 0) {
    chipsEl.innerHTML = `<span class="create-chips-empty">Bitte mindestens eine Person auswählen.</span>`;
    return;
  }

  const empMap = getMitarbeiterMap();
  chipsEl.innerHTML = Array.from(createSelectedIds).map(id => {
    const m = empMap.get(Number(id));
    if (!m) return '';
    return `
      <span class="selected-emp-chip">
        <span class="chip-name">${escapeHtml(m.vorname)} ${escapeHtml(m.nachname)}</span>
        <button type="button" class="chip-remove" data-onclick="removeCreateAssignee(${Number(m.id)}, event)" title="Entfernen">×</button>
      </span>
    `;
  }).join('');
}

function renderCreatePickerList() {
  const listEl = document.getElementById('createAssigneeList');
  if (!listEl || !currentUser) return;
  const selfId = Number(currentUser.id);
  const matches = allMitarbeiter.filter(m => {
    if (createDeptFilter !== 'alle' && getDeptKey(m.abteilung) !== createDeptFilter) return false;
    return matchesSearchTokens(createSearch, `${m.vorname} ${m.nachname} ${m.email || ''} ${m.abteilung || ''}`);
  });

  matches.sort((a, b) => {
    const aSelf = Number(a.id) === selfId ? 0 : 1;
    const bSelf = Number(b.id) === selfId ? 0 : 1;
    if (aSelf !== bSelf) return aSelf - bSelf;
    return `${a.vorname} ${a.nachname}`.localeCompare(`${b.vorname} ${b.nachname}`, 'de');
  });

  if (matches.length === 0) {
    listEl.innerHTML = `<div class="picker-empty">Keine Mitarbeiter gefunden.</div>`;
    return;
  }

  listEl.innerHTML = matches.slice(0, MAX_PICKER_ROWS).map(m =>
    renderAssigneeCheckboxRow({
      employee: m,
      isChecked: createSelectedIds.has(Number(m.id)),
      subText: [m.abteilung || '', Number(m.id) === selfId ? 'Du' : ''].filter(Boolean).join(' · '),
      onChangeCode: `toggleCreateAssignee(${Number(m.id)}, this.checked, this)`
    })
  ).join('') + renderPickerTruncNote(matches.length);
}

function toggleCreatePicker(event) {
  if (event) event.stopPropagation();
  createPickerOpen = !createPickerOpen;
  document.getElementById('createAssigneePanel').classList.toggle('hidden', !createPickerOpen);
  document.getElementById('createPickerTrigger').classList.toggle('is-open', createPickerOpen);
  if (createPickerOpen) {
    syncCreateDeptUI();
    renderCreatePickerList();
    if (canAutoFocusSearch()) setTimeout(() => document.getElementById('createAssigneeSearch')?.focus(), 10);
  }
}

function closeCreatePicker() {
  createPickerOpen = false;
  document.getElementById('createAssigneePanel')?.classList.add('hidden');
  document.getElementById('createPickerTrigger')?.classList.remove('is-open');
}

function onCreateSearchInput(val) {
  createSearch = val;
  document.getElementById('createSearchClearBtn')?.classList.toggle('hidden', !val);
  renderCreatePickerList();
}

function clearCreateSearch() {
  createSearch = '';
  const input = document.getElementById('createAssigneeSearch');
  if (input) { input.value = ''; input.focus(); }
  document.getElementById('createSearchClearBtn')?.classList.add('hidden');
  renderCreatePickerList();
}

function onCreateDeptChange(val) {
  createDeptFilter = val || 'alle';
  syncCreateDeptUI();
  renderCreatePickerList();
}

function addCreateSelectedDept() {
  if (createDeptFilter === 'alle') return;
  const targets = allMitarbeiter
    .filter(m => getDeptKey(m.abteilung) === createDeptFilter)
    .map(m => Number(m.id));
  const additions = targets.filter(id => !createSelectedIds.has(id));
  if (additions.length === 0) return showToast('Alle Personen dieser Abteilung sind bereits ausgewählt.');
  if (additions.length > BULK_CONFIRM_THRESHOLD &&
      !confirm(`Wirklich ${additions.length} weitere Personen aus „${getDeptLabel(createDeptFilter)}“ hinzufügen?`)) return;
  additions.forEach(id => createSelectedIds.add(id));
  renderCreateChips();
  renderCreatePickerList();
}

function toggleCreateAssignee(empId, checked, checkboxEl) {
  const idNum = Number(empId);
  if (checked) createSelectedIds.add(idNum);
  else createSelectedIds.delete(idNum);
  const row = checkboxEl?.closest('label');
  if (row) {
    row.classList.toggle('is-checked', checked);
    row.querySelector('.emp-avatar')?.classList.toggle('is-selected', checked);
  }
  renderCreateChips();
}

function removeCreateAssignee(empId, event) {
  if (event) event.stopPropagation();
  createSelectedIds.delete(Number(empId));
  renderCreateChips();
  if (createPickerOpen) renderCreatePickerList();
}

function setCreateAssigneesMode(mode) {
  if (!currentUser) return;
  const selfId = Number(currentUser.id);
  if (mode === 'clear') {
    createSelectedIds = new Set();
  } else if (mode === 'self') {
    createSelectedIds = new Set([selfId]);
  } else {
    const targets = allMitarbeiter
      .filter(m => (mode === 'all' || Number(m.id) !== selfId) &&
        (createDeptFilter === 'alle' || getDeptKey(m.abteilung) === createDeptFilter))
      .map(m => Number(m.id));
    if (targets.length > BULK_CONFIRM_THRESHOLD &&
        !confirm(`Aufgabe wirklich an alle ${targets.length} Personen zuweisen?`)) return;
    createSelectedIds = new Set(targets);
  }
  renderCreateChips();
  if (createPickerOpen) renderCreatePickerList();
}

async function refreshMitarbeiter() {
  if (!currentUser || currentUser.rolle !== 'vorgesetzter') return false;
  const fresh = await apiFetch('/api/mitarbeiter');
  const snap = JSON.stringify(fresh);
  if (snap === lastMitarbeiterSnapshot) return false;
  allMitarbeiter = fresh;
  lastMitarbeiterSnapshot = snap;
  return true;
}

function updateViewTabsUI() {
  if (!currentUser) return;
  const isBoss = currentUser.rolle === 'vorgesetzter';
  const isDash = activeView === 'dashboard';
  const isMine = activeView === 'mine';
  const isEmp = activeView === 'employees';
  const isCal = activeView === 'calendar';
  const isProj = activeView === 'projects';
  const isMsg = activeView === 'messages';
  const isQm = activeView === 'qualitaet';
  const isSchicht = activeView === 'schichtberichte';
  const isMasch = activeView === 'maschinen';
  const isMat = activeView === 'material';
  const isSettings = activeView === 'settings';
  const inOpenProj = isProj && typeof activeProjectId === 'number' && activeProjectId !== null;
  const projSub = inOpenProj ? activeProjectSubTab : null;

  const dashBtn = document.getElementById('navViewDashboard');
  const mineBtn = document.getElementById('tabViewMine');
  const empBtn = document.getElementById('tabViewEmployees');
  const calBtn = document.getElementById('tabViewCalendar');
  const projBtn = document.getElementById('tabViewProjects');
  const msgBtn = document.getElementById('tabViewMessages');
  const qmBtn = document.getElementById('tabViewQualitaet');
  const sbBtn = document.getElementById('tabViewSchicht');
  const maschBtn = document.getElementById('tabViewMaschinen');
  const matBtn = document.getElementById('tabViewMaterial');
  const setBtn = document.getElementById('navViewSettings');

  dashBtn?.classList.toggle('active', isDash);
  dashBtn?.setAttribute('aria-selected', String(isDash));
  mineBtn?.classList.toggle('active', isMine);
  mineBtn?.setAttribute('aria-selected', String(isMine));
  if (empBtn) {
    empBtn.classList.toggle('hidden', !isBoss);
    empBtn.hidden = !isBoss;
    empBtn.classList.toggle('active', isBoss && isEmp);
    empBtn.setAttribute('aria-selected', String(isBoss && isEmp));
  }
  calBtn?.classList.toggle('active', isCal);
  calBtn?.setAttribute('aria-selected', String(isCal));
  projBtn?.classList.toggle('active', isProj);
  projBtn?.setAttribute('aria-selected', String(isProj));
  msgBtn?.classList.toggle('active', isMsg);
  msgBtn?.setAttribute('aria-selected', String(isMsg));
  qmBtn?.classList.toggle('active', isQm);
  qmBtn?.setAttribute('aria-selected', String(isQm));
  sbBtn?.classList.toggle('active', isSchicht);
  sbBtn?.setAttribute('aria-selected', String(isSchicht));
  maschBtn?.classList.toggle('active', isMasch);
  maschBtn?.setAttribute('aria-selected', String(isMasch));
  matBtn?.classList.toggle('active', isMat);
  matBtn?.setAttribute('aria-selected', String(isMat));
  setBtn?.classList.toggle('active', isSettings);
  setBtn?.setAttribute('aria-selected', String(isSettings));

  const showTasksWs = isMine || isEmp || (inOpenProj && projSub === 'tasks');
  const showCalWs = isCal || (inOpenProj && projSub === 'calendar');
  const showProjList = isProj && !inOpenProj;
  const showProjHeader = inOpenProj;
  const showProjOverview = inOpenProj && projSub === 'overview';
  const showProjChat = inOpenProj && (projSub === 'chat' || projSub === 'files');
  const showProjMembers = inOpenProj && projSub === 'members';

  document.getElementById('dashboardView')?.classList.toggle('hidden', !isDash);
  document.getElementById('qmWorkspace')?.classList.toggle('hidden', !isQm);
  document.getElementById('schichtWorkspace')?.classList.toggle('hidden', !isSchicht);
  document.getElementById('maschinenWorkspace')?.classList.toggle('hidden', !isMasch);
  document.getElementById('materialWorkspace')?.classList.toggle('hidden', !isMat);
  document.getElementById('settingsView')?.classList.toggle('hidden', !isSettings);
  document.getElementById('tasksWorkspace').classList.toggle('hidden', !showTasksWs);
  document.getElementById('calendarWorkspace').classList.toggle('hidden', !showCalWs);
  document.getElementById('projectsListView')?.classList.toggle('hidden', !showProjList);
  document.getElementById('activeProjectHeader')?.classList.toggle('hidden', !showProjHeader);
  document.getElementById('projectOverviewView')?.classList.toggle('hidden', !showProjOverview);
  const chatViewEl = document.getElementById('projectChatView');
  if (chatViewEl) {
    chatViewEl.classList.toggle('hidden', !showProjChat);
    const layoutEl = chatViewEl.querySelector('.project-chat-layout');
    if (layoutEl) {
      layoutEl.classList.toggle('is-chat-only', projSub === 'chat');
      layoutEl.classList.toggle('is-files-only', projSub === 'files');
    }
  }
  document.getElementById('projectMembersView')?.classList.toggle('hidden', !showProjMembers);
  document.getElementById('messagesWorkspace')?.classList.toggle('hidden', !isMsg);
  document.getElementById('employeeFilterBar').classList.toggle('hidden', !isBoss || !isEmp);
  document.getElementById('employeesDirectoryCard')?.classList.toggle('hidden', !isBoss || !isEmp);
  if (!isEmp) closeEmpFilterDropdown();

  if (typeof updateTopbarMeta === 'function') updateTopbarMeta();
  if (typeof syncSidebarBadges === 'function') syncSidebarBadges();
}

function setActiveView(view) {
  if (!currentUser) return;
  const isBoss = currentUser.rolle === 'vorgesetzter';
  const prevView = activeView;
  if (view === 'employees' && !isBoss) return;
  const allowedViews = new Set(['dashboard', 'mine', 'employees', 'calendar', 'projects', 'messages', 'qualitaet', 'schichtberichte', 'maschinen', 'material', 'settings']);
  activeView = allowedViews.has(view) ? view : 'dashboard';
  if (typeof closeMobileSidebar === 'function') closeMobileSidebar();

  if (typeof stopProjectChatPolling === 'function') stopProjectChatPolling();
  if (typeof stopDmPolling === 'function') stopDmPolling();

  if (activeView === 'projects' && prevView === 'projects' && typeof activeProjectId === 'number' && activeProjectId !== null) {
    closeActiveProject();
    return;
  }
  if (activeView !== 'projects' && typeof activeProjectId === 'number' && activeProjectId !== null) {
    activeProjectId = null;
    activeProjectSubTab = 'tasks';
    projectTasks = [];
  }

  openPopoverTaskId = null;
  openInfoTaskId = null;
  openChatTaskId = null;
  stopChatPolling();
  popoverDraftIds = new Set();

  if (activeView === 'calendar' && prevView === 'employees' && isBoss) {
    calScope = 'employees';
    calSelectedDept = selectedDeptFilter;
    calSelectedEmpId = selectedEmployeeId;
  }

  updateViewTabsUI();
  if (activeView === 'dashboard') {
    if (typeof renderDashboard === 'function') renderDashboard();
    if (typeof loadDashboardBetrieb === 'function') loadDashboardBetrieb();
    if (typeof loadProjects === 'function') loadProjects({ silent: true });
    if (typeof loadDirectConversations === 'function') loadDirectConversations({ silent: true });
  } else if (activeView === 'qualitaet') {
    if (typeof loadQualitaetData === 'function') loadQualitaetData();
  } else if (activeView === 'schichtberichte') {
    if (typeof loadSchichtberichte === 'function') loadSchichtberichte();
  } else if (activeView === 'maschinen') {
    if (typeof loadMaschinenData === 'function') loadMaschinenData();
  } else if (activeView === 'material') {
    if (typeof loadMaterialData === 'function') loadMaterialData();
  } else if (activeView === 'settings') {
    if (typeof renderSettingsView === 'function') renderSettingsView();
  } else if (activeView === 'mine' || activeView === 'employees') {
    renderTasks();
    if (activeView === 'employees' && typeof renderEmployeesDirectory === 'function') {
      renderEmployeesDirectory();
    }
  } else if (activeView === 'calendar') {
    if (typeof loadCalendarMaintenance === 'function') loadCalendarMaintenance();
    renderCalendar();
  } else if (activeView === 'projects') {
    renderProjectsGrid();
    loadProjects();
  } else if (activeView === 'messages') {
    loadDirectConversations({ force: true });
    if (typeof startDmPolling === 'function') startDmPolling();
  }

  if (isBoss && (activeView === 'employees' || activeView === 'calendar')) {
    refreshMitarbeiter()
      .then(changed => {
        if (changed && currentUser) {
          renderCreateChips();
          syncCreateDeptUI();
          if (createPickerOpen) renderCreatePickerList();
          if (activeView === 'calendar') renderCalendar();
          else if (openPopoverTaskId === null && openInfoTaskId === null && openChatTaskId === null) renderTasks();
        }
      })
      .catch(() => {});
  }
  if (isBoss && activeView === 'employees') {
    loadPendingUsers();
    if (typeof showInactiveEmployees !== 'undefined' && showInactiveEmployees && typeof loadManagedEmployees === 'function') {
      loadManagedEmployees();
    }
  } else {
    document.getElementById('pendingUsersCard')?.classList.add('hidden');
  }
  if (activeView !== prevView && (activeView === 'mine' || activeView === 'employees' || activeView === 'calendar')) {
    loadTasks({ force: true });
  }
}

let pendingUsers = [];

async function loadPendingUsers() {
  if (!currentUser || currentUser.rolle !== 'vorgesetzter') return;
  try {
    const list = await apiFetch('/api/mitarbeiter/ausstehend');
    pendingUsers = Array.isArray(list) ? list : [];
    renderPendingUsersCard();
  } catch (_) {}
}

function renderPendingUsersCard() {
  const card = document.getElementById('pendingUsersCard');
  if (!card) return;
  if (!currentUser || currentUser.rolle !== 'vorgesetzter' || activeView !== 'employees' || pendingUsers.length === 0) {
    card.innerHTML = '';
    card.classList.add('hidden');
    return;
  }
  card.classList.remove('hidden');
  card.innerHTML = `
    <div class="pending-users-head">
      <div>
        <div class="pending-users-title">Offene Konto-Freigaben (${pendingUsers.length})</div>
        <div class="pending-users-sub">Neue Registrierungen sehen erst nach Ihrer Freigabe Kollegen, Aufgaben und Chats.</div>
      </div>
    </div>
    <div class="pending-users-list">
      ${pendingUsers.map(u => `
        <div class="pending-user-row">
          <div class="pending-user-info">
            <div class="pending-user-name">${escapeHtml(u.vorname)} ${escapeHtml(u.nachname)}</div>
            <div class="pending-user-meta">${escapeHtml(u.email)}${u.abteilung ? ' · ' + escapeHtml(u.abteilung) : ''}</div>
          </div>
          <div class="pending-user-actions">
            <button type="button" class="pending-approve-btn" data-onclick="approvePendingUser(${Number(u.id)})">Freigeben</button>
            <button type="button" class="pending-reject-btn" data-onclick="rejectPendingUser(${Number(u.id)})">Ablehnen</button>
          </div>
        </div>
      `).join('')}
    </div>
  `;
}

async function approvePendingUser(userId) {
  const uid = Number(userId);
  if (!Number.isInteger(uid) || uid <= 0) return;
  try {
    await apiFetch(`/api/mitarbeiter/${uid}/freigeben`, { method: 'POST' });
    pendingUsers = pendingUsers.filter(u => Number(u.id) !== uid);
    renderPendingUsersCard();
    await refreshMitarbeiter();
    renderCreateChips();
    syncCreateDeptUI();
    renderTasks();
    showToast('Konto freigegeben.');
  } catch (err) {
    showToast(err.message || 'Freigabe fehlgeschlagen.', true);
  }
}

async function rejectPendingUser(userId) {
  const uid = Number(userId);
  if (!Number.isInteger(uid) || uid <= 0) return;
  if (!confirm('Dieses ausstehende Konto wirklich ablehnen und löschen?')) return;
  try {
    await apiFetch(`/api/mitarbeiter/${uid}/ablehnen`, { method: 'DELETE' });
    pendingUsers = pendingUsers.filter(u => Number(u.id) !== uid);
    renderPendingUsersCard();
    showToast('Registrierung abgelehnt.');
  } catch (err) {
    showToast(err.message || 'Ablehnen fehlgeschlagen.', true);
  }
}

function buildEmployeeDirectory(employeeTasks) {
  const empMap = new Map();
  const selfId = Number(currentUser.id);

  allMitarbeiter.forEach(m => {
    const idNum = Number(m.id);
    if (idNum !== selfId) {
      empMap.set(idNum, {
        id: idNum, vorname: m.vorname, nachname: m.nachname,
        name: `${m.vorname} ${m.nachname}`, email: m.email || '',
        abteilung: m.abteilung || '', deptKey: getDeptKey(m.abteilung),
        isBoss: m.rolle === 'vorgesetzter', total: 0, open: 0
      });
    }
  });

  employeeTasks.forEach(t => {
    const idNum = Number(t.empfaenger_id);
    if (!empMap.has(idNum)) {
      empMap.set(idNum, {
        id: idNum, vorname: '', nachname: '', name: t.empfaenger_name || `ID ${idNum}`,
        email: '', abteilung: '', deptKey: '__none__', isBoss: false, total: 0, open: 0
      });
    }
    const entry = empMap.get(idNum);
    entry.total += 1;
    if (t.status !== 'erledigt') entry.open += 1;
  });
  return empMap;
}

function renderEmployeeFilterControls(employeeTasks) {
  lastEmployeeTasksCache = employeeTasks;
  const empMap = buildEmployeeDirectory(employeeTasks);
  const deptSel = document.getElementById('empFilterDeptSelect');
  const hasRealDepts = populateDeptSelect(deptSel, selectedDeptFilter, {
    list: allMitarbeiter, tasksList: employeeTasks, empMap: getMitarbeiterMap()
  });
  if (!hasRealDepts) selectedDeptFilter = 'alle';

  if (selectedEmployeeId !== 'alle') {
    const sel = empMap.get(Number(selectedEmployeeId));
    if (!sel || (selectedDeptFilter !== 'alle' && sel.deptKey !== selectedDeptFilter)) {
      selectedEmployeeId = 'alle';
    }
  }

  const deptTasks = selectedDeptFilter === 'alle'
    ? employeeTasks
    : employeeTasks.filter(t => empMap.get(Number(t.empfaenger_id))?.deptKey === selectedDeptFilter);

  const scopedTasks = selectedEmployeeId === 'alle'
    ? deptTasks
    : deptTasks.filter(t => Number(t.empfaenger_id) === Number(selectedEmployeeId));

  const trigger = document.getElementById('empFilterTrigger');
  const triggerLabel = document.getElementById('empFilterTriggerLabel');
  const triggerCount = document.getElementById('empFilterTriggerCount');
  const triggerDot = document.getElementById('empFilterTriggerDot');

  if (selectedEmployeeId !== 'alle') {
    const sel = empMap.get(Number(selectedEmployeeId));
    trigger.classList.add('has-selection');
    triggerLabel.textContent = sel ? sel.name : getMitarbeiterName(selectedEmployeeId);
    const openCnt = sel ? sel.open : scopedTasks.filter(t => t.status !== 'erledigt').length;
    triggerCount.textContent = openCnt;
    triggerDot.classList.toggle('hidden', openCnt === 0);
  } else {
    trigger.classList.remove('has-selection');
    triggerLabel.textContent = selectedDeptFilter === 'alle' ? 'Alle Mitarbeiter' : `Alle · ${getDeptLabel(selectedDeptFilter)}`;
    const openDept = deptTasks.filter(t => t.status !== 'erledigt').length;
    triggerCount.textContent = openDept;
    triggerDot.classList.toggle('hidden', openDept === 0);
  }

  document.getElementById('empFilterResetBtn').classList.toggle('hidden', selectedEmployeeId === 'alle' && selectedDeptFilter === 'alle');
  document.getElementById('empFilterChatBtn')?.classList.toggle('hidden', selectedEmployeeId === 'alle');
  const peopleCnt = new Set(scopedTasks.map(t => Number(t.empfaenger_id))).size;
  const taskWord = scopedTasks.length === 1 ? 'Aufgabe' : 'Aufgaben';
  document.getElementById('empFilterMeta').textContent = selectedEmployeeId === 'alle'
    ? `${scopedTasks.length} ${taskWord} · ${peopleCnt} ${peopleCnt === 1 ? 'Person' : 'Personen'}`
    : `${scopedTasks.length} ${taskWord}`;

  if (empFilterDropdownOpen) renderEmpFilterDropdownList(empMap, deptTasks);
}

function renderEmpFilterDropdownList(empMap = null, deptTasks = null) {
  const listEl = document.getElementById('empFilterList');
  if (!listEl) return;
  const map = empMap || buildEmployeeDirectory(lastEmployeeTasksCache);
  const tasksInDept = deptTasks || (selectedDeptFilter === 'alle'
    ? lastEmployeeTasksCache
    : lastEmployeeTasksCache.filter(t => map.get(Number(t.empfaenger_id))?.deptKey === selectedDeptFilter));

  const openAll = tasksInDept.filter(t => t.status !== 'erledigt').length;
  const entries = Array.from(map.values()).filter(emp => {
    if (selectedDeptFilter !== 'alle' && emp.deptKey !== selectedDeptFilter) return false;
    if (empFilterOnlyOpen && emp.open === 0) return false;
    return matchesSearchTokens(empFilterSearch, `${emp.name} ${emp.email} ${emp.abteilung}`);
  });

  entries.sort((a, b) => {
    if ((b.open > 0) !== (a.open > 0)) return b.open - a.open;
    if (b.open !== a.open) return b.open - a.open;
    return a.name.localeCompare(b.name, 'de');
  });

  const showAllRow = !empFilterSearch.trim() && !empFilterOnlyOpen;
  const allRow = showAllRow ? `
    <button type="button" data-onclick="selectEmployeeFilter('alle')" class="emp-filter-option ${selectedEmployeeId === 'alle' ? 'active' : ''}" role="option">
      <span class="emp-avatar ${selectedEmployeeId === 'alle' ? 'is-selected' : ''}">★</span>
      <span class="emp-row-text">
        <span class="emp-row-name">${escapeHtml(selectedDeptFilter === 'alle' ? 'Alle Mitarbeiter' : `Alle in ${getDeptLabel(selectedDeptFilter)}`)}</span>
        <span class="emp-row-sub">${tasksInDept.length} gesamt</span>
      </span>
      <span class="emp-opt-stat ${openAll > 0 ? 'has-open' : ''}">${openAll} offen</span>
    </button>
  ` : '';

  const visible = entries.slice(0, MAX_PICKER_ROWS);
  const rows = visible.map(emp => {
    const active = Number(selectedEmployeeId) === emp.id;
    const stat = emp.open > 0 ? `${emp.open} offen` : (emp.total > 0 ? `${emp.total} erl.` : '0');
    return `
      <button type="button" data-onclick="selectEmployeeFilter(${emp.id})" class="emp-filter-option ${active ? 'active' : ''}" role="option">
        <span class="emp-avatar ${active ? 'is-selected' : ''}">${escapeHtml(getInitials(emp.vorname, emp.nachname, emp.name))}</span>
        <span class="emp-row-text">
          <span class="emp-row-name">${escapeHtml(emp.name)}</span>
          ${emp.abteilung || emp.isBoss ? `<span class="emp-row-sub">${escapeHtml([emp.abteilung || '', emp.isBoss ? 'Vorges.' : ''].filter(Boolean).join(' · '))}</span>` : ''}
        </span>
        <span class="emp-opt-stat ${emp.open > 0 ? 'has-open' : ''}">${stat}</span>
      </button>
    `;
  }).join('');

  listEl.innerHTML = allRow + rows +
    (!showAllRow && visible.length === 0 ? '<div class="picker-empty">Keine passenden Mitarbeiter gefunden.</div>' : '') +
    renderPickerTruncNote(entries.length);
}

function toggleEmpFilterDropdown(event) {
  if (event) event.stopPropagation();
  empFilterDropdownOpen = !empFilterDropdownOpen;
  document.getElementById('empFilterDropdown').classList.toggle('hidden', !empFilterDropdownOpen);
  document.getElementById('empFilterTrigger').setAttribute('aria-expanded', String(empFilterDropdownOpen));
  if (empFilterDropdownOpen) {
    renderEmpFilterDropdownList();
    if (canAutoFocusSearch()) setTimeout(() => document.getElementById('empFilterSearch')?.focus(), 10);
  }
}

function closeEmpFilterDropdown() {
  empFilterDropdownOpen = false;
  document.getElementById('empFilterDropdown')?.classList.add('hidden');
  document.getElementById('empFilterTrigger')?.setAttribute('aria-expanded', 'false');
}

function onEmpFilterSearchInput(val) {
  empFilterSearch = val;
  document.getElementById('empFilterSearchClearBtn')?.classList.toggle('hidden', !val);
  renderEmpFilterDropdownList();
}

function clearEmpFilterSearch() {
  empFilterSearch = '';
  const input = document.getElementById('empFilterSearch');
  if (input) { input.value = ''; input.focus(); }
  document.getElementById('empFilterSearchClearBtn')?.classList.add('hidden');
  renderEmpFilterDropdownList();
}

function onEmpFilterOnlyOpenChange(checked) {
  empFilterOnlyOpen = checked;
  renderEmpFilterDropdownList();
}

function onEmpFilterDeptChange(val) {
  selectedDeptFilter = val || 'alle';
  openPopoverTaskId = null;
  openInfoTaskId = null;
  openChatTaskId = null;
  stopChatPolling();
  popoverDraftIds = new Set();
  renderTasks();
}

function selectEmployeeFilter(empId) {
  selectedEmployeeId = empId === 'alle' ? 'alle' : Number(empId);
  closeEmpFilterDropdown();
  openPopoverTaskId = null;
  openInfoTaskId = null;
  openChatTaskId = null;
  stopChatPolling();
  popoverDraftIds = new Set();
  renderTasks();
}

function resetEmployeeFilters() {
  selectedDeptFilter = 'alle';
  selectedEmployeeId = 'alle';
  empFilterSearch = '';
  empFilterOnlyOpen = false;
  const sInput = document.getElementById('empFilterSearch');
  if (sInput) sInput.value = '';
  document.getElementById('empFilterSearchClearBtn')?.classList.add('hidden');
  const openCb = document.getElementById('empFilterOnlyOpen');
  if (openCb) openCb.checked = false;
  closeEmpFilterDropdown();
  renderTasks();
}

let lastDefaultDueIso = '';

function getTaskDueTodayIso() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function setTaskDueToToday({ force = true } = {}) {
  const dueEl = document.getElementById('taskDue');
  if (!dueEl) return;
  const todayIso = getTaskDueTodayIso();
  if (force || !dueEl.value || dueEl.value === lastDefaultDueIso) {
    dueEl.value = todayIso;
    lastDefaultDueIso = todayIso;
  }
}

async function enterPortal(user) {
  currentUser = user;
  activeView = 'dashboard';
  selectedEmployeeId = 'alle';
  selectedDeptFilter = 'alle';
  createSelectedIds = new Set([Number(user.id)]);
  createPickerOpen = false;
  createSearch = '';
  createDeptFilter = 'alle';
  empFilterDropdownOpen = false;
  empFilterSearch = '';
  empFilterOnlyOpen = false;
  lastTasksSnapshot = '';
  lastMitarbeiterSnapshot = '';
  knownTaskIds = new Set();
  hasLoadedInitialTasks = false;
  openPopoverTaskId = null;
  openInfoTaskId = null;
  resetChatState();
  popoverDraftIds = new Set();
  popoverSearch = '';
  popoverDeptFilter = 'alle';
  resetCalendarState();
  if (typeof resetEmployeeManagementState === 'function') resetEmployeeManagementState();
  if (typeof resetProjectsState === 'function') resetProjectsState();
  if (typeof resetDirectChatState === 'function') resetDirectChatState();

  document.getElementById('authScreen').classList.add('hidden');
  document.getElementById('appScreen').classList.remove('hidden');

  const rolleLabel = user.rolle === 'vorgesetzter' ? 'Vorgesetzte/r' : 'Mitarbeiter/in';
  document.getElementById('currentUserName').textContent = `${user.vorname} ${user.nachname}`;
  document.getElementById('currentUserMeta').textContent = `${rolleLabel}${user.abteilung ? ' · ' + user.abteilung : ''}`;
  const avEl = document.getElementById('sidebarUserAvatar');
  if (avEl) avEl.textContent = getInitials(user.vorname, user.nachname, `${user.vorname} ${user.nachname}`);
  if (typeof syncSidebarUserAvatar === 'function') syncSidebarUserAvatar();
  if (typeof initSidebarState === 'function') initSidebarState();

  const assigneeWrap = document.getElementById('assigneeWrapper');
  if (user.rolle === 'vorgesetzter') {
    assigneeWrap.classList.remove('hidden');
    document.getElementById('taskFormHint').textContent = 'Für sich selbst oder mehrere Mitarbeiter erstellen';
    await refreshMitarbeiter();
    renderCreateChips();
    syncCreateDeptUI();
    closeCreatePicker();
  } else {
    assigneeWrap.classList.add('hidden');
    allMitarbeiter = [];
    document.getElementById('taskFormHint').textContent = 'Eigene Aufgabe festlegen';
  }

  updateViewTabsUI();
  ensureSoundToggleButton();
  setTaskDueToToday({ force: true });
  await loadTasks({ force: true });
  if (typeof loadProjects === 'function') await loadProjects({ silent: true });
  if (typeof loadDirectConversations === 'function') loadDirectConversations({ silent: true });
  if (typeof renderDashboard === 'function') renderDashboard();
  if (typeof syncSidebarBadges === 'function') syncSidebarBadges();
  if (typeof refreshCommUnreadCounts === 'function') {
    refreshCommUnreadCounts({ allowSound: false });
  }
  if (typeof refreshNotifications === 'function') refreshNotifications();
  if (typeof loadDashboardBetrieb === 'function') loadDashboardBetrieb();
  startBackgroundPoll();

  try {
    const params = new URLSearchParams(window.location.search);
    const linkView = params.get('view');
    const linkId = Number(params.get('id'));
    const allowedLinks = new Set(['maschinen', 'qualitaet', 'schichtberichte', 'material']);
    if (linkView && allowedLinks.has(linkView)) {
      setActiveView(linkView);
      if (Number.isInteger(linkId) && linkId > 0) {
        setTimeout(() => {
          if (linkView === 'maschinen' && typeof openMaschineDetail === 'function') openMaschineDetail(linkId);
          if (linkView === 'qualitaet' && typeof openQmDetail === 'function') openQmDetail(linkId);
          if (linkView === 'schichtberichte' && typeof openSbDetail === 'function') openSbDetail(linkId);
          if (linkView === 'material' && typeof openMaterialDetail === 'function') openMaterialDetail(linkId);
        }, 120);
      }
    }
  } catch (_) {}
}

function refreshTasks() {
  loadTasks({ force: true });
}

async function loadTasks({ silent = false, force = false } = {}) {
  if (!currentUser || isLoadingTasks) return;
  const uiBlocked = silent && (openPopoverTaskId !== null || openInfoTaskId !== null || openChatTaskId !== null || isSavingReassign || empFilterDropdownOpen || isCalendarBlockingRefresh());
  if (uiBlocked && document.visibilityState === 'visible') return;

  isLoadingTasks = true;
  try {

    const needsHistory = activeView !== 'mine' || currentFilter === 'erledigt';
    const freshTasks = await apiFetch(needsHistory ? '/api/aufgaben?alle=1' : '/api/aufgaben');
    const stillBlocked = silent && (openPopoverTaskId !== null || openInfoTaskId !== null || openChatTaskId !== null || isSavingReassign || empFilterDropdownOpen || isCalendarBlockingRefresh());

    syncUnreadSoundState(freshTasks, { allowSound: hasLoadedInitialTasks });

    if (stillBlocked) return;

    const nextSnapshot = JSON.stringify(freshTasks);
    const globalChanged = force || nextSnapshot !== lastTasksSnapshot;

    if (globalChanged) {
      tasks = freshTasks;
      lastTasksSnapshot = nextSnapshot;
    }

    if (isInsideProjectWorkspace() && typeof loadProjectTasks === 'function') {
      await loadProjectTasks({ silent, force });
      renderTasks({ animateNew: false });
      hasLoadedInitialTasks = true;
      return;
    }

    if (!globalChanged) return;

    renderTasks({ animateNew: hasLoadedInitialTasks });
    if (activeView === 'calendar') renderCalendar();
    hasLoadedInitialTasks = true;
  } catch (err) {
    if (!silent) showToast(err.message, true);
  } finally {
    isLoadingTasks = false;
  }
}

function formatDesc(command) {
  const editor = document.getElementById('taskDesc');
  editor.focus();
  document.execCommand(command, false, null);
}

async function handleCreateTask(e) {
  e.preventDefault();
  const descEl = document.getElementById('taskDesc');
  const cleanDesc = sanitizeRichHtmlClient(descEl.innerHTML);
  const selectedIds = currentUser.rolle === 'vorgesetzter'
    ? Array.from(createSelectedIds).map(Number).filter(n => Number.isInteger(n) && n > 0)
    : [Number(currentUser.id)];

  if (selectedIds.length === 0) return showToast('Bitte mindestens einen Mitarbeiter auswählen.', true);

  const submitBtn = document.getElementById('createTaskBtn');
  submitBtn.disabled = true;
  submitBtn.textContent = 'Speichert...';

  const currentProjectId = isInsideProjectWorkspace() ? activeProjectId : null;

  try {
    await apiFetch('/api/aufgaben', {
      method: 'POST',
      body: JSON.stringify({
        titel: document.getElementById('taskTitle').value,
        beschreibung: cleanDesc,
        prioritaet: document.getElementById('taskPriority').value,
        faellig_am: document.getElementById('taskDue').value || null,
        zugewiesen_an_ids: selectedIds,
        ...(currentProjectId ? { projekt_id: currentProjectId } : {})
      })
    });

    document.getElementById('taskTitle').value = '';
    descEl.innerHTML = '';
    setTaskDueToToday({ force: true });
    if (currentUser.rolle === 'vorgesetzter') {
      createSelectedIds = new Set([Number(currentUser.id)]);
      createSearch = '';
      createDeptFilter = 'alle';
      const sEl = document.getElementById('createAssigneeSearch');
      if (sEl) sEl.value = '';
      document.getElementById('createSearchClearBtn')?.classList.add('hidden');
      closeCreatePicker();
      renderCreateChips();
    }
    await loadTasks({ force: true });
    if (typeof closeCreateTaskDrawer === 'function') closeCreateTaskDrawer();
    if (activeView === 'dashboard' && typeof renderDashboard === 'function') renderDashboard();
    showToast(selectedIds.length > 1 ? `Aufgabe für ${selectedIds.length} Personen erstellt.` : 'Aufgabe gespeichert.');
  } catch (err) {
    showToast(err.message, true);
  } finally {
    submitBtn.disabled = false;
    submitBtn.textContent = 'Aufgabe speichern';
  }
}

async function updateTaskStatus(id, nextStatus) {
  openPopoverTaskId = null;
  openInfoTaskId = null;
  popoverDraftIds = new Set();
  if (!['offen', 'in_bearbeitung', 'erledigt'].includes(nextStatus)) return;
  try {
    await apiFetch(`/api/aufgaben/${id}/status`, {
      method: 'PATCH',
      body: JSON.stringify({ status: nextStatus })
    });
    await loadTasks({ force: true });
  } catch (err) {
    showToast(err.message, true);
  }
}

async function toggleTaskStatus(id, currentStatus) {
  await updateTaskStatus(id, currentStatus === 'erledigt' ? 'offen' : 'erledigt');
}

function setTaskViewMode(mode) {
  taskViewMode = mode === 'kanban' ? 'kanban' : 'list';
  try {
    localStorage.setItem('becker_task_view', taskViewMode);
  } catch (_) {}
  renderTasks();
}

function bindKanbanDragAndDrop(container) {
  if (!container) return;
  container.querySelectorAll('.kanban-card[draggable="true"]').forEach(card => {
    card.addEventListener('dragstart', e => {
      draggedTaskId = Number(card.dataset.taskId);
      card.classList.add('is-dragging');
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', String(draggedTaskId));
      }
    });
    card.addEventListener('dragend', () => {
      draggedTaskId = null;
      card.classList.remove('is-dragging');
      container.querySelectorAll('.kanban-column.is-drag-over').forEach(col => {
        col.classList.remove('is-drag-over');
      });
    });
  });

  container.querySelectorAll('.kanban-column[data-status]').forEach(col => {
    col.addEventListener('dragover', e => {
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
      col.classList.add('is-drag-over');
    });
    col.addEventListener('dragleave', e => {
      if (!col.contains(e.relatedTarget)) col.classList.remove('is-drag-over');
    });
    col.addEventListener('drop', async e => {
      e.preventDefault();
      col.classList.remove('is-drag-over');
      const targetStatus = col.dataset.status;
      const rawId = draggedTaskId || Number(e.dataTransfer?.getData('text/plain'));
      draggedTaskId = null;
      if (!Number.isInteger(rawId) || rawId <= 0) return;
      const task = tasks.find(t => Number(t.id) === rawId);
      if (!task || task.status === targetStatus) return;
      await updateTaskStatus(rawId, targetStatus);
    });
  });
}

async function deleteTask(id) {
  openPopoverTaskId = null;
  openInfoTaskId = null;
  if (openChatTaskId === Number(id)) {
    openChatTaskId = null;
    stopChatPolling();
  }
  popoverDraftIds = new Set();
  try {
    await apiFetch(`/api/aufgaben/${id}`, { method: 'DELETE' });
    await loadTasks({ force: true });
  } catch (err) {
    showToast(err.message, true);
  }
}

function buildPopoverListHtml(task) {
  const taskIdNum = Number(task.id);
  const matches = allMitarbeiter.filter(m => {
    if (popoverDeptFilter !== 'alle' && getDeptKey(m.abteilung) !== popoverDeptFilter) return false;
    return matchesSearchTokens(popoverSearch, `${m.vorname} ${m.nachname} ${m.email || ''} ${m.abteilung || ''}`);
  });

  matches.sort((a, b) => {
    const aSel = popoverDraftIds.has(Number(a.id)) ? 0 : 1;
    const bSel = popoverDraftIds.has(Number(b.id)) ? 0 : 1;
    if (aSel !== bSel) return aSel - bSel;
    return `${a.vorname} ${a.nachname}`.localeCompare(`${b.vorname} ${b.nachname}`, 'de');
  });

  if (matches.length === 0) return `<div class="picker-empty">Keine Mitarbeiter gefunden.</div>`;

  return matches.slice(0, MAX_PICKER_ROWS).map(m => {
    const empIdNum = Number(m.id);
    const alreadyHas = empIdNum !== Number(task.empfaenger_id) && tasks.some(other =>
      Number(other.id) !== taskIdNum && Number(other.empfaenger_id) === empIdNum &&
      other.status !== 'erledigt' && other.titel === task.titel &&
      (other.beschreibung || '') === (task.beschreibung || '') &&
      other.auftraggeber_name === task.auftraggeber_name
    );
    return renderAssigneeCheckboxRow({
      employee: m,
      isChecked: popoverDraftIds.has(empIdNum),
      subText: m.abteilung || '',
      extraTagHtml: alreadyHas ? `<span class="assignee-exists-tag">hat schon</span>` : '',
      onChangeCode: `togglePopoverDraft(${empIdNum}, this.checked, this)`
    });
  }).join('') + renderPickerTruncNote(matches.length);
}

function toggleAssigneePopover(taskId, event) {
  event.stopPropagation();
  if (isSavingReassign) return;
  closeEmpFilterDropdown();
  const numericId = Number(taskId);
  if (openPopoverTaskId === numericId) return closeAssigneePopover();

  const task = findTaskById(numericId);
  openPopoverTaskId = numericId;
  openInfoTaskId = null;
  popoverDraftIds = new Set(task ? [Number(task.empfaenger_id)] : []);
  popoverSearch = '';
  popoverDeptFilter = 'alle';
  renderTasks();
  if (canAutoFocusSearch()) setTimeout(() => document.getElementById(`popoverSearch-${numericId}`)?.focus(), 10);
}

function onPopoverSearchInput(taskId, val) {
  popoverSearch = val;
  const task = findTaskById(taskId);
  const listEl = document.getElementById(`popoverList-${taskId}`);
  if (task && listEl) listEl.innerHTML = buildPopoverListHtml(task);
}

function onPopoverDeptChange(taskId, val) {
  popoverDeptFilter = val || 'alle';
  const task = findTaskById(taskId);
  const listEl = document.getElementById(`popoverList-${taskId}`);
  if (task && listEl) listEl.innerHTML = buildPopoverListHtml(task);
}

function togglePopoverDraft(empId, checked, checkboxEl) {
  const idNum = Number(empId);
  if (checked) popoverDraftIds.add(idNum);
  else popoverDraftIds.delete(idNum);
  const row = checkboxEl?.closest('label');
  if (row) {
    row.classList.toggle('is-checked', checked);
    row.querySelector('.emp-avatar')?.classList.toggle('is-selected', checked);
  }
  const countEl = document.getElementById(`popoverCount-${openPopoverTaskId}`);
  if (countEl) countEl.textContent = `${popoverDraftIds.size} ausgew.`;
}

function closeAssigneePopover(event) {
  if (event) event.stopPropagation();
  if (isSavingReassign) return;
  openPopoverTaskId = null;
  openInfoTaskId = null;
  popoverDraftIds = new Set();
  popoverSearch = '';
  popoverDeptFilter = 'alle';
  renderTasks();
}

function toggleInfoPopover(taskId, event) {
  if (event) event.stopPropagation();
  if (isSavingReassign) return;
  closeEmpFilterDropdown();
  const numericId = Number(taskId);
  if (openInfoTaskId === numericId) {
    openInfoTaskId = null;
  } else {
    openPopoverTaskId = null;
    popoverDraftIds = new Set();
    openInfoTaskId = numericId;
  }
  renderTasks();
}

function closeInfoPopover() {
  if (openInfoTaskId === null) return;
  openInfoTaskId = null;
  renderTasks();
}

function openReassignFromInfo(taskId, event) {
  if (event) event.stopPropagation();
  openInfoTaskId = null;
  toggleAssigneePopover(taskId, event);
}

async function saveReassign(taskId, event) {
  event.stopPropagation();
  if (isSavingReassign) return;
  const numericTaskId = Number(taskId);
  const selectedIds = Array.from(popoverDraftIds).map(Number).filter(n => Number.isInteger(n) && n > 0);
  if (selectedIds.length === 0) return showToast('Bitte mindestens einen Mitarbeiter auswählen.', true);

  const saveBtn = document.querySelector(`#popover-${numericTaskId} button.popover-save`);
  if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = 'Speichert...'; }
  isSavingReassign = true;

  try {
    const result = await apiFetch(`/api/aufgaben/${numericTaskId}/zuweisen`, {
      method: 'PATCH',
      body: JSON.stringify({ zugewiesen_an_ids: selectedIds })
    });
    openPopoverTaskId = null;
    openInfoTaskId = null;
    popoverDraftIds = new Set();
    popoverSearch = '';
    popoverDeptFilter = 'alle';
    isSavingReassign = false;
    await loadTasks({ force: true });

    if (openChatTaskId !== null) {
      const changedKey = getTaskChatKey(numericTaskId);
      const openKey = getTaskChatKey(openChatTaskId);
      if (openChatTaskId === numericTaskId || changedKey === openKey) {
        chatSnapshotByGroup.delete(openKey);
        loadTaskChat(openChatTaskId, { silent: false });
      }
    }

    const parts = [];
    if (result?.transferred_to_id) parts.push(`Übertragen an: ${getMitarbeiterName(result.transferred_to_id)}`);
    if (Array.isArray(result?.created_for_ids) && result.created_for_ids.length > 0) {
      parts.push(`Zusätzlich gesendet an: ${result.created_for_ids.map(getMitarbeiterName).join(', ')}`);
    }
    if (Array.isArray(result?.skipped_existing_ids) && result.skipped_existing_ids.length > 0) {
      parts.push(`Bereits offen bei: ${result.skipped_existing_ids.map(getMitarbeiterName).join(', ')}`);
    }
    showToast(parts.length > 0 ? parts.join(' · ') : 'Zuweisung aktualisiert.');
  } catch (err) {
    showToast(err.message, true);
    if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = 'Speichern'; }
  } finally {
    isSavingReassign = false;
  }
}

function setFilter(f) {
  currentFilter = f;
  openPopoverTaskId = null;
  openInfoTaskId = null;
  openChatTaskId = null;
  stopChatPolling();
  popoverDraftIds = new Set();
  ['alle', 'offen', 'vorgesetzter', 'selbst', 'erledigt'].forEach(key => {
    const btn = document.getElementById('f-' + key);
    if (btn) btn.className = key === f ? 'filter-pill active' : 'filter-pill';
  });
  renderTasks();
  loadTasks({ force: true });
}

function formatDateTime(iso) {
  if (!iso) return '–';
  return new Date(iso).toLocaleString('de-DE', {
    day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit'
  }) + ' Uhr';
}

function renderTasks({ animateNew = false } = {}) {
  if (!currentUser) return;
  const visibleTasks = getVisibleTasks();
  const isBoss = currentUser.rolle === 'vorgesetzter';
  const selfId = Number(currentUser.id);

  const mineTasks = isBoss ? visibleTasks.filter(t => Number(t.empfaenger_id) === selfId) : visibleTasks;
  const mineOpen = mineTasks.filter(t => t.status !== 'erledigt').length;
  const mineBadge = document.getElementById('tabMineCount');
  mineBadge.textContent = mineOpen;
  mineBadge.classList.toggle('has-open', mineOpen > 0);

  const calOpen = visibleTasks.filter(t => t.status !== 'erledigt' && parseLocalDateKey(t.faellig_am) !== null && (!isBoss || Number(t.empfaenger_id) === selfId)).length;
  const calBadge = document.getElementById('tabCalendarCount');
  calBadge.textContent = calOpen;
  calBadge.classList.toggle('has-open', calOpen > 0);

  const inProject = isInsideProjectWorkspace();
  let scopedTasks = inProject ? getWorkspaceTasks() : mineTasks;
  if (isBoss) {
    const employeeTasks = visibleTasks.filter(t => Number(t.empfaenger_id) !== selfId);
    const empOpen = employeeTasks.filter(t => t.status !== 'erledigt').length;
    const empBadge = document.getElementById('tabEmployeesCount');
    empBadge.textContent = empOpen;
    empBadge.classList.toggle('has-open', empOpen > 0);

    if (!inProject && activeView === 'employees') {
      renderEmployeeFilterControls(employeeTasks);
      const empMap = getMitarbeiterMap();
      scopedTasks = employeeTasks.filter(t => {
        if (selectedDeptFilter !== 'alle') {
          const m = empMap.get(Number(t.empfaenger_id));
          if (getDeptKey(m ? m.abteilung : '') !== selectedDeptFilter) return false;
        }
        return selectedEmployeeId === 'alle' || Number(t.empfaenger_id) === Number(selectedEmployeeId);
      });
    }
  }

  const todayKeyIso = typeof toDateKey === 'function' ? toDateKey(new Date()) : '';
  const openScoped = scopedTasks.filter(t => t.status !== 'erledigt');
  const overdueScoped = openScoped.filter(t => {
    const dk = parseLocalDateKey(t.faellig_am);
    return dk !== null && todayKeyIso && dk < todayKeyIso;
  });
  const doneScoped = scopedTasks.filter(t => t.status === 'erledigt');

  document.getElementById('kpiTotal').textContent = scopedTasks.length;
  document.getElementById('kpiOpen').textContent = openScoped.length;
  document.getElementById('kpiAssigned').textContent = scopedTasks.filter(t => t.herkunft_typ === 'vom_vorgesetzten').length;
  document.getElementById('kpiDone').textContent = doneScoped.length;

  const miniTot = document.getElementById('miniKpiTotal');
  const miniOpen = document.getElementById('miniKpiOpen');
  const miniOver = document.getElementById('miniKpiOverdue');
  const miniDone = document.getElementById('miniKpiDone');
  if (miniTot) miniTot.textContent = scopedTasks.length;
  if (miniOpen) miniOpen.textContent = openScoped.length;
  if (miniOver) miniOver.textContent = overdueScoped.length;
  if (miniDone) miniDone.textContent = doneScoped.length;

  if (typeof syncSidebarBadges === 'function') syncSidebarBadges();
  if (typeof renderTaskFilterChips === 'function') renderTaskFilterChips();
  if (activeView === 'dashboard' && typeof renderDashboard === 'function') renderDashboard();
  if (activeView === 'employees' && typeof renderEmployeesDirectory === 'function') renderEmployeesDirectory();

  const activeTaskSearch = (typeof taskSearchQuery === 'string' ? taskSearchQuery : '').trim();
  const filtered = scopedTasks.filter(t => {
    if (currentFilter === 'offen' && t.status === 'erledigt') return false;
    if (currentFilter === 'erledigt' && t.status !== 'erledigt') return false;
    if (currentFilter === 'vorgesetzter' && t.herkunft_typ !== 'vom_vorgesetzten') return false;
    if (currentFilter === 'selbst' && t.herkunft_typ !== 'selbst_festgelegt') return false;
    if (activeTaskSearch) {
      const plain = String(t.beschreibung || '').replace(/<[^>]*>/g, ' ');
      const hay = `${t.titel} ${plain} ${t.empfaenger_name} ${t.auftraggeber_name} ${t.projekt_name || ''}`;
      if (!matchesSearchTokens(activeTaskSearch, hay)) return false;
    }
    return true;
  });

  if (openChatTaskId !== null && !filtered.some(t => Number(t.id) === openChatTaskId)) {
    openChatTaskId = null;
    stopChatPolling();
  }

  if (openChecklistTaskId !== null && !filtered.some(t => Number(t.id) === openChecklistTaskId)) {
    openChecklistTaskId = null;
  }

  const listModeBtn = document.getElementById('viewModeListBtn');
  const kanbanModeBtn = document.getElementById('viewModeKanbanBtn');
  if (listModeBtn) {
    listModeBtn.classList.toggle('active', taskViewMode === 'list');
    listModeBtn.setAttribute('aria-pressed', String(taskViewMode === 'list'));
  }
  if (kanbanModeBtn) {
    kanbanModeBtn.classList.toggle('active', taskViewMode === 'kanban');
    kanbanModeBtn.setAttribute('aria-pressed', String(taskViewMode === 'kanban'));
  }

  const listEl = document.getElementById('taskList');
  listEl.classList.toggle('is-kanban', taskViewMode === 'kanban');
  if (filtered.length === 0) {
    let emptyText = 'Keine Aufgaben in dieser Ansicht vorhanden.';
    if (inProject) {
      emptyText = 'Noch keine Aufgaben in diesem Projekt. Legen Sie links die erste Aufgabe an.';
    } else if (isBoss && activeView === 'employees') {
      emptyText = selectedEmployeeId !== 'alle'
        ? `Keine Aufgaben für ${getMitarbeiterName(selectedEmployeeId)} in dieser Ansicht vorhanden.`
        : 'Keine Mitarbeiter-Aufgaben in dieser Ansicht vorhanden.';
    } else if (isBoss && activeView === 'mine') {
      emptyText = 'Du hast derzeit keine eigenen Aufgaben in dieser Ansicht.';
    }
    listEl.innerHTML = `<div class="bg-white border border-sandBorder rounded-2xl p-8 text-center text-sm text-muted">${escapeHtml(emptyText)}</div>`;
    knownTaskIds = new Set(getWorkspaceTasks().map(t => Number(t.id)));
    return;
  }

  const openChatKey = openChatTaskId !== null ? getTaskChatKey(openChatTaskId) : null;
  const prevChatEl = openChatTaskId !== null ? document.getElementById(`chatMessages-${openChatTaskId}`) : null;
  const prevChatScroll = prevChatEl ? prevChatEl.scrollTop : null;

  const realDepts = getRealDepartmentsFromList(allMitarbeiter);
  const showPopoverDept = realDepts.length > 0;
  const popoverDeptOptions = ['alle', ...realDepts];
  if (showPopoverDept && hasUnassignedInList(allMitarbeiter)) popoverDeptOptions.push('__none__');

  const prioColors = {
    hoch: 'bg-red-50 text-red-700 border-red-200',
    mittel: 'bg-amber-50 text-amber-800 border-amber-200',
    niedrig: 'bg-stone-100 text-stone-600 border-stone-200'
  };

  const buildTaskCardHtml = (t, { isKanban = false } = {}) => {
    const taskIdNum = Number(t.id);
    const chatKey = getTaskChatKey(t);
    const isDone = t.status === 'erledigt';
    const isBossTask = t.herkunft_typ === 'vom_vorgesetzten';
    const isMyTask = Number(t.empfaenger_id) === selfId;
    const isErsteller = Number(t.erteilt_von_id) === selfId;
    const canToggle = isBoss || isMyTask;
    const canChecklist = isBoss || isMyTask || isErsteller;
    const canDelete = isBoss || (!isBossTask && isMyTask);
    const isPopoverOpen = openPopoverTaskId === taskIdNum;
    const isInfoOpen = openInfoTaskId === taskIdNum;
    const isChatOpen = openChatTaskId === taskIdNum;
    const isChecklistOpen = openChecklistTaskId === taskIdNum;
    const isNewCard = animateNew && !knownTaskIds.has(taskIdNum);
    const tsTotal = Math.max(0, Number(t.teilschritte_gesamt || 0));
    const tsDone = Math.max(0, Number(t.teilschritte_erledigt || 0));
    const safeDescHtml = t.beschreibung ? sanitizeRichHtmlClient(t.beschreibung) : '';
    const prioClass = Object.hasOwn(prioColors, t.prioritaet) ? prioColors[t.prioritaet] : prioColors.mittel;
    const dueKey = parseLocalDateKey(t.faellig_am);
    const dueText = dueKey ? new Date(dueKey + 'T12:00:00').toLocaleDateString('de-DE') : 'Keine Frist';
    const isOverdueTask = !isDone && dueKey !== null && todayKeyIso && dueKey < todayKeyIso;
    const projColor = (typeof getSafeProjectColor === 'function') ? getSafeProjectColor(t.projekt_farbe) : '#0071e3';
    const projectBadgeHtml = (!inProject && t.projekt_id && t.projekt_name)
      ? `<button type="button" data-onclick="openProject(${Number(t.projekt_id)})" class="task-project-pill" title="Projekt öffnen"><span class="project-dot-xs" style="background:${projColor}"></span>${escapeHtml(t.projekt_name)}</button>`
      : '';

    const assignees = getTaskAssignees(t);
    const hasMultipleAssignees = assignees.length > 1;
    const unreadCount = (openChatKey !== null && chatKey === openChatKey)
      ? 0
      : Math.max(0, Number(t.chat_ungelesen || 0));
    const showChat = (isBoss || isMyTask) && (isBossTask || hasMultipleAssignees || Number(t.chat_anzahl || 0) > 0 || unreadCount > 0);

    const buildReassignPopoverHtml = (alignRight = false) => isPopoverOpen ? `
      <div id="popover-${taskIdNum}" class="assignee-popover ${alignRight ? 'assignee-popover--right' : ''}" data-onclick="event.stopPropagation()">
        <div style="font-size:11px;font-weight:600;color:#6e6e73;margin:0 2px 6px;">Übertragen oder zusätzlich senden:</div>
        ${showPopoverDept ? `
          <select data-onchange="onPopoverDeptChange(${taskIdNum}, this.value)" class="picker-dept-select" aria-label="Abteilung filtern">
            ${popoverDeptOptions.map(k => `<option value="${escapeHtml(k)}" ${k === popoverDeptFilter ? 'selected' : ''}>${escapeHtml(getDeptLabel(k))}</option>`).join('')}
          </select>
        ` : ''}
        <div class="picker-search-wrap" style="margin-bottom:6px;">
          <svg class="picker-search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line>
          </svg>
          <input id="popoverSearch-${taskIdNum}" type="text" autocomplete="off" value="${escapeHtml(popoverSearch)}" placeholder="Mitarbeiter suchen…" data-oninput="onPopoverSearchInput(${taskIdNum}, this.value)" class="picker-search-input" />
        </div>
        <div id="popoverList-${taskIdNum}" style="max-height:185px;overflow-y:auto;">${buildPopoverListHtml(t)}</div>
        <div class="create-picker-footer">
          <span id="popoverCount-${taskIdNum}">${popoverDraftIds.size} ausgew.</span>
          <div style="display:flex;gap:6px;">
            <button type="button" data-onclick="closeAssigneePopover(event)" class="popover-cancel">Abbrechen</button>
            <button type="button" data-onclick="saveReassign(${taskIdNum}, event)" class="popover-save">Speichern</button>
          </div>
        </div>
      </div>
    ` : '';

    const assigneePillsHtml = assignees.map(a => {
      const aDone = a.status === 'erledigt';
      const isSelf = a.id === selfId;
      return `<span class="assignee-chip ${aDone ? 'is-done' : ''} ${isSelf ? 'is-self' : ''}" title="${aDone ? 'Erledigt' : 'Offen'}">${escapeHtml(a.name)}${aDone ? ' <span class="assignee-chip-check" aria-hidden="true">✓</span>' : ''}</span>`;
    }).join('');

    const assigneeBlock = isBoss && allMitarbeiter.length > 0
      ? (hasMultipleAssignees
          ? `
            <span class="assignee-multi-wrap">
              ${assigneePillsHtml}
              <span class="assignee-popover-wrap">
                <button type="button" data-onclick="toggleAssigneePopover(${taskIdNum}, event)" class="assignee-change-btn" title="Zuweisung ändern">Ändern ▾</button>
                ${buildReassignPopoverHtml(false)}
              </span>
            </span>
          `
          : `
            <span class="assignee-popover-wrap">
              <button type="button" data-onclick="toggleAssigneePopover(${taskIdNum}, event)" class="assignee-trigger">
                ${escapeHtml(t.empfaenger_name)} <span class="picker-caret">▾</span>
              </button>
              ${buildReassignPopoverHtml(false)}
            </span>
          `)
      : (hasMultipleAssignees
          ? `<span class="assignee-multi-wrap">${assigneePillsHtml}</span>`
          : `<strong class="text-ink">${escapeHtml(t.empfaenger_name)}</strong>`);

    const infoActionHtml = !isBossTask ? `
      <span class="task-info-wrap assignee-popover-wrap">
        <button type="button"
          data-onclick="toggleInfoPopover(${taskIdNum}, event)"
          class="task-info-btn ${isInfoOpen ? 'active' : ''}"
          title="Aufgaben-Infos anzeigen"
          aria-label="Aufgaben-Infos anzeigen"
          aria-expanded="${isInfoOpen}">i</button>
        ${isInfoOpen ? `
          <div class="task-info-popover" data-onclick="event.stopPropagation()">
            <div class="task-info-popover-title">Aufgabendetails</div>
            <div class="task-info-row">
              <span class="task-info-label">Erteilt von</span>
              <span class="task-info-value">${escapeHtml(t.auftraggeber_name)} (${t.auftraggeber_rolle === 'vorgesetzter' ? 'Vorgesetzte/r' : 'Mitarbeiter/in'})</span>
            </div>
            <div class="task-info-row">
              <span class="task-info-label">Zugewiesen an${hasMultipleAssignees ? ` (${assignees.length})` : ''}</span>
              <span class="task-info-value-row">
                <span class="task-info-value">${escapeHtml(assignees.map(a => a.name).join(', '))}</span>
                ${isBoss && allMitarbeiter.length > 0 ? `<button type="button" data-onclick="openReassignFromInfo(${taskIdNum}, event)" class="assignee-action-link">Ändern</button>` : ''}
              </span>
            </div>
            <div class="task-info-row">
              <span class="task-info-label">Erteilt am</span>
              <span class="task-info-value">${formatDateTime(t.erteilt_am)}</span>
            </div>
            <div class="task-info-row">
              <span class="task-info-label">${isDone && t.erledigt_am ? 'Erledigt am' : 'Fällig am'}</span>
              <span class="task-info-value ${isDone && t.erledigt_am ? 'text-sage' : ''}">${isDone && t.erledigt_am ? formatDateTime(t.erledigt_am) : escapeHtml(dueText)}</span>
            </div>
          </div>
        ` : ''}
        ${isBoss && allMitarbeiter.length > 0 ? buildReassignPopoverHtml(true) : ''}
      </span>
    ` : '';

    const chatBarHtml = showChat ? `
      <div class="task-chat-bar ${isBossTask ? '' : 'task-chat-bar--standalone'}">
        <button
          type="button"
          data-onclick="toggleTaskChat(${taskIdNum}, event)"
          class="task-chat-toggle ${isChatOpen ? 'active' : ''}"
          aria-expanded="${isChatOpen}"
        >
          <span aria-hidden="true">💬</span>
          <span>Chat</span>
          <span id="chatCount-${taskIdNum}" class="task-chat-count ${unreadCount > 0 ? 'has-msgs' : ''}"${unreadCount > 0 ? '' : ' style="display:none"'}>${unreadCount > 0 ? unreadCount : ''}</span>
        </button>
        <span class="task-chat-hint">${hasMultipleAssignees ? `Privat · Zuweiser + ${assignees.length} Zugewiesene` : 'Privat · Zuweiser & Zugewiesene/r'}</span>
      </div>
      ${isChatOpen ? renderTaskChatDrawerHtml(t) : ''}
    ` : '';

    const checklistBarHtml = (canChecklist || tsTotal > 0) ? `
      <div class="task-checklist-bar">
        <button
          type="button"
          data-onclick="toggleTaskChecklist(${taskIdNum}, event)"
          class="task-checklist-toggle ${isChecklistOpen ? 'active' : ''} ${tsTotal > 0 && tsDone === tsTotal ? 'is-complete' : ''}"
          aria-expanded="${isChecklistOpen}"
          title="Checkliste / Teilschritte öffnen"
        >
          <span aria-hidden="true">☑</span>
          <span>Checkliste${tsTotal > 0 ? ` ${tsDone}/${tsTotal}` : ''}</span>
        </button>
      </div>
      ${isChecklistOpen ? renderTaskChecklistDrawerHtml(t) : ''}
    ` : '';

    const kanbanAttrs = isKanban
      ? ` data-task-id="${taskIdNum}"${canToggle ? ' draggable="true"' : ''}`
      : '';

    return `
      <div${kanbanAttrs} class="bg-white border border-sandBorder rounded-2xl p-5 shadow-sm transition ${isKanban ? 'kanban-card' : ''} ${isDone ? 'opacity-70' : ''} ${(isPopoverOpen || isInfoOpen || isChatOpen || isChecklistOpen) ? 'card-popover-open' : ''} ${isNewCard ? 'task-card-enter' : ''}">
        <div class="flex flex-wrap items-start justify-between gap-3">
          <div class="space-y-1.5">
            <div class="flex flex-wrap items-center gap-2">
              <span class="inline-flex items-center text-[11px] font-semibold px-2.5 py-0.5 rounded-full ${isBossTask ? 'bg-bronze/15 text-bronze border border-bronze/30' : 'bg-sage/15 text-sage border border-sage/30'}">
                ${isBossTask ? 'Vom Vorgesetzten erteilt' : 'Selbst festgelegt'}
              </span>
              <span class="text-[11px] font-semibold uppercase px-2 py-0.5 rounded-full border ${prioClass}">
                Priorität: ${escapeHtml(t.prioritaet)}
              </span>
              ${tsTotal > 0 ? `<span class="task-progress-pill ${tsDone === tsTotal ? 'is-complete' : ''}" title="Erledigte Teilschritte">${tsDone}/${tsTotal}</span>` : ''}
              ${isOverdueTask ? '<span class="dash-pill is-overdue">Überfällig</span>' : ''}
              ${projectBadgeHtml}
            </div>
            <h3 class="font-serif text-lg font-medium ${isDone ? 'line-through text-subtle' : 'text-ink'}">${escapeHtml(t.titel)}</h3>
          </div>
          <div class="flex items-center gap-2">
            ${canToggle ? `
              <button type="button" data-onclick="toggleTaskStatus(${taskIdNum}, '${isDone ? 'erledigt' : 'offen'}')" class="px-3 py-1.5 rounded-xl text-xs font-semibold border transition ${isDone ? 'bg-sand border-sandBorder text-muted' : 'bg-sage text-white border-sage hover:opacity-90'}">
                ${isDone ? '↺ Wieder öffnen' : '✓ Erledigt'}
              </button>
            ` : `<span class="text-[11px] font-medium px-2.5 py-1 rounded-xl bg-sand text-muted">${isDone ? 'Erledigt' : 'Offen'}</span>`}
            ${infoActionHtml}
            ${canDelete ? `<button type="button" data-onclick="deleteTask(${taskIdNum})" class="px-2.5 py-1.5 rounded-xl text-xs text-red-600 hover:bg-red-50 border border-transparent hover:border-red-200" title="Löschen">✕</button>` : ''}
          </div>
        </div>
        ${safeDescHtml ? `<div class="task-desc-content text-sm text-muted mt-2 leading-relaxed">${safeDescHtml}</div>` : ''}
        ${isBossTask ? `
          <div class="mt-4 pt-3 border-t border-sandBorder grid sm:grid-cols-2 gap-2 text-xs text-muted">
            <div><span class="text-subtle">Erteilt von:</span> <strong class="text-ink">${escapeHtml(t.auftraggeber_name)}</strong> (${t.auftraggeber_rolle === 'vorgesetzter' ? 'Vorgesetzte/r' : 'Mitarbeiter/in'})</div>
            <div class="assignee-meta-cell"><span class="text-subtle">Zugewiesen an${hasMultipleAssignees ? ` (${assignees.length})` : ''}:</span> ${assigneeBlock}</div>
            <div><span class="text-subtle">Erteilt am:</span> <strong class="text-ink">${formatDateTime(t.erteilt_am)}</strong></div>
            <div>${isDone && t.erledigt_am ? `<span class="text-sage font-semibold">Erledigt am: ${formatDateTime(t.erledigt_am)}</span>` : `<span class="text-subtle">Fällig am:</span> <strong class="text-ink">${escapeHtml(dueText)}</strong>`}</div>
          </div>
        ` : ''}
        ${checklistBarHtml}
        ${chatBarHtml}
      </div>
    `;
  };

  if (taskViewMode === 'kanban') {
    const columns = [
      { key: 'offen', label: 'Offen' },
      { key: 'in_bearbeitung', label: 'In Bearbeitung' },
      { key: 'erledigt', label: 'Erledigt' }
    ];
    listEl.innerHTML = `<div class="kanban-board">${columns.map(col => {
      const colTasks = filtered.filter(t => (t.status || 'offen') === col.key);
      return `
        <section class="kanban-column" data-status="${col.key}" aria-label="${escapeHtml(col.label)}">
          <div class="kanban-column-head">
            <span class="kanban-column-title">${escapeHtml(col.label)}</span>
            <span class="kanban-column-count">${colTasks.length}</span>
          </div>
          <div class="kanban-column-body">
            ${colTasks.length > 0
              ? colTasks.map(t => buildTaskCardHtml(t, { isKanban: true })).join('')
              : '<div class="kanban-empty">Keine Aufgaben</div>'}
          </div>
        </section>
      `;
    }).join('')}</div>`;
    bindKanbanDragAndDrop(listEl);
  } else {
    listEl.innerHTML = filtered.map(t => buildTaskCardHtml(t, { isKanban: false })).join('');
  }

  if (openChatTaskId !== null && prevChatScroll !== null) {
    const nextChatEl = document.getElementById(`chatMessages-${openChatTaskId}`);
    if (nextChatEl) nextChatEl.scrollTop = prevChatScroll;
  }

  knownTaskIds = new Set(getWorkspaceTasks().map(t => Number(t.id)));
}

document.addEventListener('click', (e) => {
  if (openPopoverTaskId !== null && !isSavingReassign && !e.target.closest('.assignee-popover-wrap')) {
    closeAssigneePopover();
  }
  if (openInfoTaskId !== null && !e.target.closest('.task-info-wrap')) {
    closeInfoPopover();
  }
  if (empFilterDropdownOpen && !e.target.closest('#empFilterComboboxWrap')) {
    closeEmpFilterDropdown();
  }
  if (createPickerOpen && !e.target.closest('#assigneeWrapper')) {
    closeCreatePicker();
  }
  if (calNoDateOpen && !e.target.closest('.cal-nodate-wrap')) {
    closeCalNoDatePopover();
  }
  if (calEmpDropdownOpen && !e.target.closest('#calEmpWrap')) {
    closeCalEmpDropdown();
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!document.getElementById('employeeEditModal')?.classList.contains('hidden')) {
    if (typeof closeEmployeeEditModal === 'function') closeEmployeeEditModal();
  } else if (!document.getElementById('projectModal')?.classList.contains('hidden')) {
    closeProjectModal();
  } else if (calDetailTaskId !== null || !document.getElementById('calCreateModal')?.classList.contains('hidden')) {
    closeCalDetailModal();
    closeCalCreateModal();
  } else if (calNoDateOpen) {
    closeCalNoDatePopover();
  } else if (calEmpDropdownOpen) {
    closeCalEmpDropdown();
  } else if (openPopoverTaskId !== null && !isSavingReassign) {
    closeAssigneePopover();
  } else if (openInfoTaskId !== null) {
    closeInfoPopover();
  } else if (openChatTaskId !== null) {
    closeTaskChat();
  } else if (empFilterDropdownOpen) {
    closeEmpFilterDropdown();
  } else if (createPickerOpen) {
    closeCreatePicker();
  }
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && currentUser) {
    setTaskDueToToday({ force: false });
    if (typeof refreshCommUnreadCounts === 'function') {
      refreshCommUnreadCounts({ allowSound: true });
    }
    if (activeView === 'projects' && activeProjectId !== null && activeProjectSubTab === 'chat' && typeof loadProjectChat === 'function') {
      loadProjectChat(activeProjectId, { silent: true });
    } else if (activeView === 'messages' && activeDmPartnerId !== null && typeof loadDirectMessages === 'function') {
      loadDirectMessages(activeDmPartnerId, { silent: true });
    } else if (openChatTaskId !== null) {
      loadTaskChat(openChatTaskId, { silent: true });
    } else if (openPopoverTaskId === null && openInfoTaskId === null && !isSavingReassign && !empFilterDropdownOpen && !isCalendarBlockingRefresh()) {
      loadTasks({ silent: true });
    }
  }
});

(async function init() {
  document.addEventListener('pointerdown', tryUnlockNotificationAudio);
  document.addEventListener('keydown', tryUnlockNotificationAudio);
  try {
    const abteilungen = await apiFetch('/api/abteilungen');
    allAbteilungen = Array.isArray(abteilungen) ? abteilungen : [];
    document.getElementById('regAbteilung').innerHTML =
      '<option value="">Abteilung wählen...</option>' +
      allAbteilungen.map(a => `<option value="${Number(a.id)}">${escapeHtml(a.name)}</option>`).join('');
  } catch (_) {}

  const savedUser = sessionStorage.getItem('becker_user');
  if (savedUser && getToken()) {
    await enterPortal(JSON.parse(savedUser));
  }

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js').catch(err => {
        console.warn('Service Worker Registrierung fehlgeschlagen:', err);
      });
    });
  }
})();
