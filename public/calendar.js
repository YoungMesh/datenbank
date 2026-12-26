let calMode = 'week';
let calAnchorDate = new Date();
let calScope = 'mine';
let calSelectedDept = 'alle';
let calSelectedEmpId = 'alle';
let calEmpDropdownOpen = false;
let calEmpSearch = '';
let calStatusFilter = 'alle';
let calSearchQuery = '';
let calNoDateOpen = false;
let calDetailTaskId = null;
let calCreateDraftIds = new Set();
let calCreateSearch = '';
let calCreateDept = 'alle';
let calIsSaving = false;

function resetCalendarState() {
  calMode = 'week';
  calAnchorDate = new Date();
  calScope = 'mine';
  calSelectedDept = 'alle';
  calSelectedEmpId = 'alle';
  calEmpDropdownOpen = false;
  calEmpSearch = '';
  calStatusFilter = 'alle';
  calSearchQuery = '';
  calNoDateOpen = false;
  calDetailTaskId = null;
  calCreateDraftIds = new Set();
  calCreateSearch = '';
  calCreateDept = 'alle';
  calIsSaving = false;

  const statusSel = document.getElementById('calStatusFilter');
  if (statusSel) statusSel.value = 'alle';
  const searchEl = document.getElementById('calSearchInput');
  if (searchEl) searchEl.value = '';
  closeCalModalsAndPopovers();
}

function isCalendarBlockingRefresh() {
  return calEmpDropdownOpen || calNoDateOpen || calDetailTaskId !== null || calIsSaving ||
    !document.getElementById('calCreateModal')?.classList.contains('hidden');
}

function toDateKey(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function parseLocalDateKey(value) {
  if (!value) return null;
  const s = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return null;
  return toDateKey(d);
}

function addDaysLocal(date, days) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
}

function getMondayOfWeek(date) {
  const d = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const day = d.getDay();
  const diff = day === 0 ? -6 : 1 - day;
  d.setDate(d.getDate() + diff);
  return d;
}

function diffDaysUTC(keyA, keyB) {
  const [yA, mA, dA] = keyA.split('-').map(Number);
  const [yB, mB, dB] = keyB.split('-').map(Number);
  return Math.round((Date.UTC(yB, mB - 1, dB) - Date.UTC(yA, mA - 1, dA)) / 86400000);
}

function formatPeriodTitle(weeks) {
  const first = weeks[0][0];
  const last = weeks[weeks.length - 1][6];
  if (calMode === 'month') {
    return calAnchorDate.toLocaleDateString('de-DE', { month: 'long', year: 'numeric' });
  }
  const fMonth = first.toLocaleDateString('de-DE', { month: 'long' });
  const lMonth = last.toLocaleDateString('de-DE', { month: 'long' });
  if (first.getFullYear() !== last.getFullYear()) {
    return `${fMonth} ${first.getFullYear()} – ${lMonth} ${last.getFullYear()}`;
  }
  if (first.getMonth() !== last.getMonth()) {
    return `${fMonth} / ${lMonth} ${last.getFullYear()}`;
  }
  return `${lMonth} ${last.getFullYear()}`;
}

function buildCalendarWeeks() {
  const weeks = [];
  if (calMode === 'week') {
    const start = getMondayOfWeek(calAnchorDate);
    weeks.push(Array.from({ length: 7 }, (_, i) => addDaysLocal(start, i)));
  } else if (calMode === 'twoweeks') {
    const start = getMondayOfWeek(calAnchorDate);
    for (let w = 0; w < 2; w++) {
      weeks.push(Array.from({ length: 7 }, (_, i) => addDaysLocal(start, w * 7 + i)));
    }
  } else {
    const firstOfMonth = new Date(calAnchorDate.getFullYear(), calAnchorDate.getMonth(), 1);
    const lastOfMonth = new Date(calAnchorDate.getFullYear(), calAnchorDate.getMonth() + 1, 0);
    let cursor = getMondayOfWeek(firstOfMonth);
    while (cursor <= lastOfMonth) {
      weeks.push(Array.from({ length: 7 }, (_, i) => addDaysLocal(cursor, i)));
      cursor = addDaysLocal(cursor, 7);
    }
  }
  return weeks;
}

function getCalendarScopedTasks() {
  if (!currentUser) return [];
  const inProject = typeof isInsideProjectWorkspace === 'function' && isInsideProjectWorkspace();
  const visible = inProject ? getWorkspaceTasks() : getVisibleTasks();
  const isBoss = currentUser.rolle === 'vorgesetzter';
  const empMap = getMitarbeiterMap();

  let scoped = visible;
  if (!inProject && isBoss) {
    if (calScope === 'mine') {
      scoped = visible.filter(t => Number(t.empfaenger_id) === Number(currentUser.id));
    } else {
      scoped = visible.filter(t => Number(t.empfaenger_id) !== Number(currentUser.id));
      if (calSelectedDept !== 'alle') {
        scoped = scoped.filter(t => {
          const m = empMap.get(Number(t.empfaenger_id));
          return getDeptKey(m ? m.abteilung : '') === calSelectedDept;
        });
      }
      if (calSelectedEmpId !== 'alle') {
        scoped = scoped.filter(t => Number(t.empfaenger_id) === Number(calSelectedEmpId));
      }
    }
  }

  return scoped.filter(t => {
    if (calStatusFilter === 'offen' && t.status === 'erledigt') return false;
    if (calStatusFilter === 'erledigt' && t.status !== 'erledigt') return false;
    if (calStatusFilter === 'vorgesetzter' && t.herkunft_typ !== 'vom_vorgesetzten') return false;
    if (calStatusFilter === 'selbst' && t.herkunft_typ !== 'selbst_festgelegt') return false;
    if (calSearchQuery.trim()) {
      const plainDesc = String(t.beschreibung || '').replace(/<[^>]*>/g, ' ');
      const hay = `${t.titel} ${plainDesc} ${t.empfaenger_name} ${t.auftraggeber_name}`;
      if (!matchesSearchTokens(calSearchQuery, hay)) return false;
    }
    return true;
  });
}

function setCalendarMode(mode) {
  calMode = ['week', 'twoweeks', 'month'].includes(mode) ? mode : 'week';
  document.getElementById('calModeWeek')?.classList.toggle('active', calMode === 'week');
  document.getElementById('calModeTwoWeeks')?.classList.toggle('active', calMode === 'twoweeks');
  document.getElementById('calModeMonth')?.classList.toggle('active', calMode === 'month');
  renderCalendar();
}

function shiftCalendarPeriod(dir) {
  if (calMode === 'week') {
    calAnchorDate = addDaysLocal(calAnchorDate, dir * 7);
  } else if (calMode === 'twoweeks') {
    calAnchorDate = addDaysLocal(calAnchorDate, dir * 14);
  } else {
    calAnchorDate = new Date(calAnchorDate.getFullYear(), calAnchorDate.getMonth() + dir, 1);
  }
  renderCalendar();
}

function goCalendarToday() {
  calAnchorDate = new Date();
  renderCalendar();
}

function setCalScope(scope) {
  if (!currentUser || currentUser.rolle !== 'vorgesetzter') return;
  calScope = scope === 'employees' ? 'employees' : 'mine';
  calEmpDropdownOpen = false;
  renderCalendar();
}

function onCalDeptChange(val) {
  calSelectedDept = val || 'alle';
  if (calSelectedEmpId !== 'alle') {
    const m = getMitarbeiterMap().get(Number(calSelectedEmpId));
    if (!m || (calSelectedDept !== 'alle' && getDeptKey(m.abteilung) !== calSelectedDept)) {
      calSelectedEmpId = 'alle';
    }
  }
  renderCalendar();
}

function onCalStatusFilterChange(val) {
  calStatusFilter = val || 'alle';
  renderCalendar();
}

function onCalSearchInput(val) {
  calSearchQuery = val || '';
  renderCalendar();
}

async function exportCalendarIcs() {
  if (!currentUser || typeof downloadAuthenticatedFile !== 'function') return;
  const params = new URLSearchParams();
  const inProject = typeof isInsideProjectWorkspace === 'function' && isInsideProjectWorkspace();

  if (inProject && activeProjectId) {
    params.set('projekt_id', String(activeProjectId));
  } else if (currentUser.rolle === 'vorgesetzter') {
    params.set('alle', '1');
    params.set('bereich', calScope === 'employees' ? 'employees' : 'mine');
    if (calScope === 'employees') {
      if (calSelectedDept && calSelectedDept !== 'alle') params.set('abteilung', calSelectedDept);
      if (calSelectedEmpId && calSelectedEmpId !== 'alle') params.set('empfaenger_id', String(calSelectedEmpId));
    }
  }

  if (calStatusFilter && calStatusFilter !== 'alle') params.set('status', calStatusFilter);
  if (calSearchQuery.trim()) params.set('suche', calSearchQuery.trim());

  const qs = params.toString();
  try {
    await downloadAuthenticatedFile(`/api/aufgaben/kalender.ics${qs ? `?${qs}` : ''}`, 'becker-solingen-kalender.ics');
    showToast('iCal-Export (.ics) gestartet.');
  } catch (err) {
    showToast(err.message || 'iCal-Export fehlgeschlagen.', true);
  }
}

function renderCalEmpControls() {
  const isBoss = currentUser && currentUser.rolle === 'vorgesetzter';
  const scopeBar = document.getElementById('calScopeBar');
  const deptSel = document.getElementById('calEmpDeptSelect');
  const empWrap = document.getElementById('calEmpWrap');
  const banner = document.getElementById('calScopeBanner');

  const inProject = typeof isInsideProjectWorkspace === 'function' && isInsideProjectWorkspace();
  if (!scopeBar) return;
  if (!isBoss || inProject) {
    scopeBar.classList.add('hidden');
    banner?.classList.add('hidden');
    return;
  }

  scopeBar.classList.remove('hidden');
  document.getElementById('calScopeMine')?.classList.toggle('active', calScope === 'mine');
  document.getElementById('calScopeEmployees')?.classList.toggle('active', calScope === 'employees');

  const isEmpScope = calScope === 'employees';
  empWrap?.classList.toggle('hidden', !isEmpScope);

  if (!isEmpScope) {
    deptSel?.classList.add('hidden');
    banner?.classList.add('hidden');
    return;
  }

  const empTasks = getVisibleTasks().filter(t => Number(t.empfaenger_id) !== Number(currentUser.id));
  const empMap = getMitarbeiterMap();
  const hasDepts = populateDeptSelect(deptSel, calSelectedDept, {
    list: allMitarbeiter,
    tasksList: empTasks,
    empMap
  });
  if (!hasDepts) calSelectedDept = 'alle';

  const trigger = document.getElementById('calEmpTrigger');
  const triggerLabel = document.getElementById('calEmpTriggerLabel');
  const triggerDot = document.getElementById('calEmpTriggerDot');

  if (calSelectedEmpId !== 'alle') {
    const name = getMitarbeiterName(calSelectedEmpId);
    trigger?.classList.add('has-selection');
    if (triggerLabel) triggerLabel.textContent = name;
    triggerDot?.classList.remove('hidden');
    if (banner) {
      banner.innerHTML = `
        <span>Ansicht: Kalender von <strong>${escapeHtml(name)}</strong></span>
        <button type="button" data-onclick="selectCalEmployee('alle')" class="assignee-action-link">Alle Mitarbeiter zeigen</button>
      `;
      banner.classList.remove('hidden');
    }
  } else {
    trigger?.classList.remove('has-selection');
    const deptText = calSelectedDept === 'alle' ? 'Alle Mitarbeiter' : `Alle · ${getDeptLabel(calSelectedDept)}`;
    if (triggerLabel) triggerLabel.textContent = deptText;
    triggerDot?.classList.add('hidden');
    if (banner) {
      banner.innerHTML = `<span>Ansicht: Team-Kalender (${escapeHtml(deptText)})</span>`;
      banner.classList.remove('hidden');
    }
  }

  if (calEmpDropdownOpen) renderCalEmpDropdownList();
}

function renderCalEmpDropdownList() {
  const listEl = document.getElementById('calEmpList');
  if (!listEl || !currentUser) return;

  const selfId = Number(currentUser.id);
  const empTasks = getVisibleTasks().filter(t => Number(t.empfaenger_id) !== selfId);
  const dir = buildEmployeeDirectory(empTasks);

  const entries = Array.from(dir.values()).filter(emp => {
    if (calSelectedDept !== 'alle' && emp.deptKey !== calSelectedDept) return false;
    return matchesSearchTokens(calEmpSearch, `${emp.name} ${emp.email} ${emp.abteilung}`);
  });

  entries.sort((a, b) => {
    if ((b.open > 0) !== (a.open > 0)) return b.open - a.open;
    return a.name.localeCompare(b.name, 'de');
  });

  const allLabel = calSelectedDept === 'alle' ? 'Alle Mitarbeiter' : `Alle in ${getDeptLabel(calSelectedDept)}`;
  const allRow = !calEmpSearch.trim() ? `
    <button type="button" data-onclick="selectCalEmployee('alle')" class="emp-filter-option ${calSelectedEmpId === 'alle' ? 'active' : ''}">
      <span class="emp-avatar ${calSelectedEmpId === 'alle' ? 'is-selected' : ''}">★</span>
      <span class="emp-row-text"><span class="emp-row-name">${escapeHtml(allLabel)}</span></span>
    </button>
  ` : '';

  const rows = entries.slice(0, MAX_PICKER_ROWS).map(emp => {
    const active = Number(calSelectedEmpId) === emp.id;
    const stat = emp.open > 0 ? `${emp.open} offen` : '0';
    return `
      <button type="button" data-onclick="selectCalEmployee(${emp.id})" class="emp-filter-option ${active ? 'active' : ''}">
        <span class="emp-avatar ${active ? 'is-selected' : ''}">${escapeHtml(getInitials(emp.vorname, emp.nachname, emp.name))}</span>
        <span class="emp-row-text">
          <span class="emp-row-name">${escapeHtml(emp.name)}</span>
          ${emp.abteilung ? `<span class="emp-row-sub">${escapeHtml(emp.abteilung)}</span>` : ''}
        </span>
        <span class="emp-opt-stat ${emp.open > 0 ? 'has-open' : ''}">${stat}</span>
      </button>
    `;
  }).join('');

  listEl.innerHTML = allRow + rows +
    (entries.length === 0 ? '<div class="picker-empty">Keine Mitarbeiter gefunden.</div>' : '') +
    renderPickerTruncNote(entries.length);
}

function toggleCalEmpDropdown(event) {
  if (event) event.stopPropagation();
  calEmpDropdownOpen = !calEmpDropdownOpen;
  const dd = document.getElementById('calEmpDropdown');
  const trig = document.getElementById('calEmpTrigger');
  dd?.classList.toggle('hidden', !calEmpDropdownOpen);
  trig?.setAttribute('aria-expanded', String(calEmpDropdownOpen));
  if (calEmpDropdownOpen) {
    renderCalEmpDropdownList();
    if (canAutoFocusSearch()) setTimeout(() => document.getElementById('calEmpSearch')?.focus(), 10);
  }
}

function closeCalEmpDropdown() {
  calEmpDropdownOpen = false;
  document.getElementById('calEmpDropdown')?.classList.add('hidden');
  document.getElementById('calEmpTrigger')?.setAttribute('aria-expanded', 'false');
}

function onCalEmpSearchInput(val) {
  calEmpSearch = val || '';
  document.getElementById('calEmpSearchClearBtn')?.classList.toggle('hidden', !calEmpSearch);
  renderCalEmpDropdownList();
}

function clearCalEmpSearch() {
  calEmpSearch = '';
  const inp = document.getElementById('calEmpSearch');
  if (inp) { inp.value = ''; inp.focus(); }
  document.getElementById('calEmpSearchClearBtn')?.classList.add('hidden');
  renderCalEmpDropdownList();
}

function selectCalEmployee(empId) {
  calSelectedEmpId = empId === 'alle' ? 'alle' : Number(empId);
  closeCalEmpDropdown();
  renderCalendar();
}

function toggleCalNoDatePopover(event) {
  if (event) event.stopPropagation();
  calNoDateOpen = !calNoDateOpen;
  document.getElementById('calNoDatePopover')?.classList.toggle('hidden', !calNoDateOpen);
}

function closeCalNoDatePopover() {
  calNoDateOpen = false;
  document.getElementById('calNoDatePopover')?.classList.add('hidden');
}

function renderCalNoDateList(noDateTasks) {
  const countEl = document.getElementById('calNoDateCount');
  const listEl = document.getElementById('calNoDateList');
  if (countEl) countEl.textContent = String(noDateTasks.length);
  if (!listEl) return;

  if (noDateTasks.length === 0) {
    listEl.innerHTML = `<div class="picker-empty">Alle Aufgaben haben eine Frist.</div>`;
    return;
  }

  listEl.innerHTML = noDateTasks.map(t => `
    <button type="button" class="cal-nodate-item" data-onclick="openCalDetailModal(${Number(t.id)})">
      <span class="cal-nodate-item-title">${escapeHtml(t.titel)}</span>
      <span class="cal-nodate-item-meta">${escapeHtml(t.empfaenger_name)} · ${escapeHtml(t.prioritaet)}</span>
    </button>
  `).join('');
}

function packWeekSegments(weekTasks, weekStartKey, weekEndKey) {
  const segments = [];
  for (const task of weekTasks) {
    const dueKey = parseLocalDateKey(task.faellig_am);
    if (!dueKey) continue;
    let startKey = parseLocalDateKey(task.erteilt_am) || dueKey;
    if (startKey > dueKey) startKey = dueKey;
    if (startKey > weekEndKey || dueKey < weekStartKey) continue;

    const clippedStart = startKey < weekStartKey;
    const clippedEnd = dueKey > weekEndKey;
    const startCol = clippedStart ? 1 : diffDaysUTC(weekStartKey, startKey) + 1;
    const endCol = clippedEnd ? 7 : diffDaysUTC(weekStartKey, dueKey) + 1;

    segments.push({
      task,
      dueKey,
      startCol,
      endCol,
      colSpan: endCol - startCol + 1,
      clippedStart,
      clippedEnd
    });
  }

  segments.sort((a, b) => {
    if (a.startCol !== b.startCol) return a.startCol - b.startCol;
    if (b.colSpan !== a.colSpan) return b.colSpan - a.colSpan;
    return Number(a.task.id) - Number(b.task.id);
  });

  const lanes = [];
  const laneEnds = [];
  for (const seg of segments) {
    let idx = laneEnds.findIndex(end => end < seg.startCol);
    if (idx === -1) {
      idx = lanes.length;
      lanes.push([]);
      laneEnds.push(0);
    }
    lanes[idx].push(seg);
    laneEnds[idx] = seg.endCol;
  }
  return lanes;
}

function getLaneSizingVars(laneCount, isMonth) {
  if (isMonth) {
    if (laneCount <= 1) return '--bar-h:30px;--bar-gap:6px;--bar-font:12px;--bar-pad-x:9px;--bar-radius:7px;';
    if (laneCount === 2) return '--bar-h:26px;--bar-gap:5px;--bar-font:11.5px;--bar-pad-x:8px;--bar-radius:6px;';
    if (laneCount <= 4) return '--bar-h:22px;--bar-gap:4px;--bar-font:11px;--bar-pad-x:7px;--bar-radius:6px;';
    return '--bar-h:19px;--bar-gap:3px;--bar-font:10px;--bar-pad-x:6px;--bar-radius:5px;';
  }
  if (laneCount <= 1) return '--bar-h:42px;--bar-gap:8px;--bar-font:13.5px;--bar-pad-x:12px;--bar-radius:9px;';
  if (laneCount === 2) return '--bar-h:36px;--bar-gap:7px;--bar-font:12.5px;--bar-pad-x:11px;--bar-radius:8px;';
  if (laneCount === 3) return '--bar-h:31px;--bar-gap:6px;--bar-font:12px;--bar-pad-x:10px;--bar-radius:7px;';
  if (laneCount === 4) return '--bar-h:27px;--bar-gap:5px;--bar-font:11.5px;--bar-pad-x:9px;--bar-radius:7px;';
  if (laneCount <= 6) return '--bar-h:23px;--bar-gap:4px;--bar-font:11px;--bar-pad-x:8px;--bar-radius:6px;';
  return '--bar-h:20px;--bar-gap:3px;--bar-font:10.5px;--bar-pad-x:7px;--bar-radius:5px;';
}

function renderCalendar() {
  if (!currentUser) return;
  const container = document.getElementById('calGridContainer');
  if (!container) return;

  renderCalEmpControls();

  const scopedTasks = getCalendarScopedTasks();
  const datedTasks = scopedTasks.filter(t => parseLocalDateKey(t.faellig_am) !== null);
  const noDateTasks = scopedTasks.filter(t => parseLocalDateKey(t.faellig_am) === null);
  renderCalNoDateList(noDateTasks);

  const weeks = buildCalendarWeeks();
  const periodLabel = document.getElementById('calPeriodLabel');
  if (periodLabel) periodLabel.textContent = formatPeriodTitle(weeks);

  const todayKey = toDateKey(new Date());
  const currentMonth = calAnchorDate.getMonth();
  const showOwnerChip = currentUser.rolle === 'vorgesetzter' && calScope === 'employees' && calSelectedEmpId === 'alle';

  container.classList.toggle('is-month', calMode === 'month');

  const weekdayNames = ['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So'];
  const headerHtml = `
    <div class="cal-weekdays-head cal-grid-cols">
      ${weekdayNames.map((name, i) => `
        <div class="cal-weekday-label ${i >= 5 ? 'is-weekend' : ''}">${name}</div>
      `).join('')}
    </div>
  `;

  const weeksHtml = weeks.map(days => {
    const weekStartKey = toDateKey(days[0]);
    const weekEndKey = toDateKey(days[6]);
    const lanes = packWeekSegments(datedTasks, weekStartKey, weekEndKey);
    const laneStyle = getLaneSizingVars(lanes.length, calMode === 'month');

    const bgHtml = `
      <div class="cal-week-bg cal-grid-cols">
        ${days.map((d, i) => {
          const outside = calMode === 'month' && d.getMonth() !== currentMonth;
          return `<div class="cal-week-bg-cell ${i >= 5 ? 'is-weekend' : ''} ${outside ? 'is-outside-month' : ''}"></div>`;
        }).join('')}
      </div>
    `;

    const dayNumsHtml = `
      <div class="cal-day-numbers cal-grid-cols">
        ${days.map(d => {
          const key = toDateKey(d);
          const isToday = key === todayKey;
          const outside = calMode === 'month' && d.getMonth() !== currentMonth;
          const showMonth = d.getDate() === 1 && calMode !== 'week';
          return `
            <div class="cal-day-cell-head">
              <span class="cal-day-num ${isToday ? 'is-today' : ''} ${outside ? 'is-outside' : ''}">${d.getDate()}</span>
              ${showMonth ? `<span class="cal-day-month-tag">${escapeHtml(d.toLocaleDateString('de-DE', { month: 'short' }))}</span>` : ''}
              ${calMode === 'month' ? `<button type="button" class="cal-day-quick-add" data-onclick="openCalCreateModal('${key}')" title="Aufgabe am ${d.toLocaleDateString('de-DE')} anlegen" aria-label="Aufgabe am ${d.toLocaleDateString('de-DE')} anlegen">+</button>` : ''}
            </div>
          `;
        }).join('')}
      </div>
    `;

    const lanesHtml = lanes.length === 0
      ? ''
      : lanes.map(lane => `
          <div class="cal-lane-row cal-grid-cols">
            ${lane.map(seg => {
              const t = seg.task;
              const isDone = t.status === 'erledigt';
              const isBossTask = t.herkunft_typ === 'vom_vorgesetzten';
              const isOverdue = !isDone && seg.dueKey < todayKey;
              const dotClass = isDone
                ? 'prio-done'
                : (t.prioritaet === 'hoch' ? 'prio-hoch' : (t.prioritaet === 'niedrig' ? 'prio-niedrig' : 'prio-mittel'));

              const barClasses = [
                'cal-bar',
                isDone ? 'is-done' : (isBossTask ? 'origin-boss' : 'origin-self'),
                isOverdue ? 'is-overdue' : '',
                seg.clippedStart ? 'is-start-clipped' : '',
                seg.clippedEnd ? 'is-end-clipped' : ''
              ].filter(Boolean).join(' ');

              const tooltip = `${t.titel} · ${t.empfaenger_name} · Fällig: ${new Date(seg.dueKey + 'T12:00:00').toLocaleDateString('de-DE')}`;
              return `
                <button type="button"
                  class="${barClasses}"
                  style="grid-column: ${seg.startCol} / span ${seg.colSpan};"
                  title="${escapeHtml(tooltip)}"
                  data-onclick="openCalDetailModal(${Number(t.id)})">
                  <span class="cal-bar-left">
                    ${seg.clippedStart ? '<span class="cal-bar-cont-mark" aria-hidden="true">◂</span>' : ''}
                    ${showOwnerChip ? `<span class="cal-bar-owner">${escapeHtml(getInitials('', '', t.empfaenger_name))}</span>` : ''}
                    <span class="cal-bar-title">${escapeHtml(t.titel)}</span>
                  </span>
                  ${!seg.clippedEnd ? `<span class="cal-prio-dot ${dotClass}" aria-hidden="true"></span>` : ''}
                </button>
              `;
            }).join('')}
          </div>
        `).join('');

    const addRowHtml = calMode === 'month' ? '' : `
      <div class="cal-add-row cal-grid-cols">
        ${days.map((d, i) => `
          <button type="button" class="cal-day-add-btn" data-onclick="openCalCreateModal('${toDateKey(d)}')">
            ${i >= 5 ? '+ Neu' : '+ Aufgabe hinzufügen'}
          </button>
        `).join('')}
      </div>
    `;

    const maintItems = Array.isArray(window._calMaintenanceItems) ? window._calMaintenanceItems : [];
    const maintHtml = days.map(d => {
      const dk = toDateKey(d);
      const dayMaint = maintItems.filter(w => w.status !== 'abgeschlossen' && w.geplant_am && String(w.geplant_am).slice(0, 10) === dk);
      if (dayMaint.length === 0) return '<div></div>';
      return `<div class="cal-maint-cell">${dayMaint.map(w => `
        <button type="button" class="cal-maint-chip ${w.typ === 'reparatur' ? 'is-repair' : ''}" data-onclick="setActiveView('maschinen')" title="${escapeHtml(`${w.maschine_name}: ${w.titel}`)}">
          ⚙ ${escapeHtml(w.kennnummer || w.maschine_name)}
        </button>
      `).join('')}</div>`;
    }).join('');
    const hasDayMaint = days.some(d => maintItems.some(w => w.status !== 'abgeschlossen' && w.geplant_am && String(w.geplant_am).slice(0, 10) === toDateKey(d)));

    return `
      <div class="cal-week-block">
        ${bgHtml}
        <div class="cal-week-content">
          ${dayNumsHtml}
          ${hasDayMaint ? `<div class="cal-maint-row cal-grid-cols">${maintHtml}</div>` : ''}
          <div class="cal-lanes-wrap" style="${laneStyle}">${lanesHtml}</div>
          ${addRowHtml}
        </div>
      </div>
    `;
  }).join('');

  container.innerHTML = headerHtml + weeksHtml;
}

async function loadCalendarMaintenance() {
  if (!currentUser) return;
  try {
    const items = await apiFetch('/api/maschinen/kalender');
    window._calMaintenanceItems = Array.isArray(items) ? items : [];
    if (typeof activeView !== 'undefined' && activeView === 'calendar') renderCalendar();
  } catch (_) {}
}
window.loadCalendarMaintenance = loadCalendarMaintenance;

function openCalDetailModal(taskId) {
  closeCalNoDatePopover();
  const numericId = Number(taskId);
  const task = typeof findTaskById === 'function' ? findTaskById(numericId) : tasks.find(t => Number(t.id) === numericId);
  if (!task || !currentUser) return;

  calDetailTaskId = numericId;
  const isBoss = currentUser.rolle === 'vorgesetzter';
  const isMyTask = Number(task.empfaenger_id) === Number(currentUser.id);
  const isDone = task.status === 'erledigt';
  const isBossTask = task.herkunft_typ === 'vom_vorgesetzten';
  const canToggle = isBoss || isMyTask;
  const canDelete = isBoss || (!isBossTask && isMyTask);
  const safeDesc = task.beschreibung ? sanitizeRichHtmlClient(task.beschreibung) : '';
  const dueKey = parseLocalDateKey(task.faellig_am);
  const dueLabel = dueKey ? new Date(dueKey + 'T12:00:00').toLocaleDateString('de-DE') : 'Keine Frist';
  const projColor = typeof getSafeProjectColor === 'function' ? getSafeProjectColor(task.projekt_farbe) : '#0071e3';
  const projBadge = task.projekt_id && task.projekt_name
    ? `<span class="task-project-pill"><span class="project-dot-xs" style="background:${projColor}"></span>${escapeHtml(task.projekt_name)}</span>`
    : '';

  const reassignHtml = isBoss && allMitarbeiter.length > 0 ? `
    <div class="cal-detail-reassign-wrap">
      <label class="cal-detail-reassign-label" for="calDetailReassignSelect">Mitarbeiter neu zuweisen</label>
      <div class="cal-detail-reassign">
        <select id="calDetailReassignSelect" class="cal-select flex-1" aria-label="Mitarbeiter neu zuweisen">
          ${allMitarbeiter.map(m => `
            <option value="${Number(m.id)}" ${Number(m.id) === Number(task.empfaenger_id) ? 'selected' : ''}>
              ${escapeHtml(m.vorname)} ${escapeHtml(m.nachname)}${m.abteilung ? ' · ' + escapeHtml(m.abteilung) : ''}
            </option>
          `).join('')}
        </select>
        <button type="button" data-onclick="handleCalReassign(${numericId})" class="cal-ghost-btn">Zuweisen</button>
      </div>
    </div>
  ` : '';

  document.getElementById('calDetailBody').innerHTML = `
    <div class="flex flex-wrap items-center gap-2 mb-2">
      <span class="inline-flex items-center text-[11px] font-semibold px-2.5 py-0.5 rounded-full ${isBossTask ? 'bg-bronze/15 text-bronze border border-bronze/30' : 'bg-sage/15 text-sage border border-sage/30'}">
        ${isBossTask ? 'Vom Vorgesetzten erteilt' : 'Selbst festgelegt'}
      </span>
      <span class="text-[11px] font-semibold uppercase px-2 py-0.5 rounded-full border border-sandBorder bg-sand text-ink">
        Priorität: ${escapeHtml(task.prioritaet)}
      </span>
      ${projBadge}
    </div>

    <h3 class="text-lg font-semibold text-ink ${isDone ? 'line-through text-subtle' : ''}">${escapeHtml(task.titel)}</h3>
    ${safeDesc ? `<div class="task-desc-content text-sm text-muted mt-2 leading-relaxed">${safeDesc}</div>` : '<p class="text-xs text-subtle mt-2">Keine Beschreibung hinterlegt.</p>'}

    <div class="cal-detail-meta">
      <div><strong>Zugewiesen an:</strong><br>${escapeHtml(task.empfaenger_name)}</div>
      <div><strong>Erteilt von:</strong><br>${escapeHtml(task.auftraggeber_name)}</div>
      <div><strong>Erteilt am:</strong><br>${formatDateTime(task.erteilt_am)}</div>
      <div><strong>${isDone && task.erledigt_am ? 'Erledigt am:' : 'Fällig am:'}</strong><br>${isDone && task.erledigt_am ? formatDateTime(task.erledigt_am) : escapeHtml(dueLabel)}</div>
    </div>

    ${reassignHtml}

    <div class="cal-modal-actions mt-4">
      ${canDelete ? `<button type="button" data-onclick="handleCalDelete(${numericId})" class="cal-ghost-btn text-red-600">Löschen</button>` : ''}
      ${canToggle ? `
        <button type="button" data-onclick="handleCalToggleStatus(${numericId}, '${isDone ? 'erledigt' : 'offen'}')" class="cal-primary-btn">
          ${isDone ? '↺ Wieder öffnen' : '✓ Erledigt'}
        </button>
      ` : ''}
    </div>
  `;

  document.getElementById('calDetailModal')?.classList.remove('hidden');
}

function closeCalDetailModal() {
  calDetailTaskId = null;
  document.getElementById('calDetailModal')?.classList.add('hidden');
}

async function handleCalToggleStatus(id, currentStatus) {
  await toggleTaskStatus(id, currentStatus);
  closeCalDetailModal();
}

async function handleCalDelete(id) {
  await deleteTask(id);
  closeCalDetailModal();
}

async function handleCalReassign(taskId) {
  if (calIsSaving) return;
  const sel = document.getElementById('calDetailReassignSelect');
  const targetId = Number(sel?.value);
  if (!Number.isInteger(targetId) || targetId <= 0) return;

  calIsSaving = true;
  try {
    await apiFetch(`/api/aufgaben/${taskId}/zuweisen`, {
      method: 'PATCH',
      body: JSON.stringify({ zugewiesen_an_id: targetId })
    });
    calIsSaving = false;
    closeCalDetailModal();
    await loadTasks({ force: true });
    showToast(`Aufgabe neu zugewiesen an ${getMitarbeiterName(targetId)}.`);
  } catch (err) {
    showToast(err.message, true);
  } finally {
    calIsSaving = false;
  }
}

function openCalCreateModal(prefillDateKey = null) {
  if (!currentUser) return;
  closeCalNoDatePopover();
  closeCalEmpDropdown();

  const dueEl = document.getElementById('calCreateDue');
  if (dueEl) dueEl.value = prefillDateKey || toDateKey(new Date());

  const titleEl = document.getElementById('calCreateTitle');
  if (titleEl) titleEl.value = '';
  const descEl = document.getElementById('calCreateDesc');
  if (descEl) descEl.value = '';

  const projBadge = document.getElementById('calCreateProjectBadge');
  if (projBadge) {
    const inProj = typeof isInsideProjectWorkspace === 'function' && isInsideProjectWorkspace();
    const proj = inProj && typeof getActiveProject === 'function' ? getActiveProject() : null;
    if (proj && proj.name) {
      projBadge.textContent = proj.name;
      projBadge.classList.remove('hidden');
    } else {
      projBadge.textContent = '';
      projBadge.classList.add('hidden');
    }
  }

  const isBoss = currentUser.rolle === 'vorgesetzter';
  const wrap = document.getElementById('calCreateAssigneeWrap');
  wrap?.classList.toggle('hidden', !isBoss);

  if (isBoss) {
    const defaultId = (calScope === 'employees' && calSelectedEmpId !== 'alle')
      ? Number(calSelectedEmpId)
      : Number(currentUser.id);
    calCreateDraftIds = new Set([defaultId]);
    calCreateSearch = '';
    calCreateDept = 'alle';
    const sEl = document.getElementById('calCreateSearch');
    if (sEl) sEl.value = '';
    document.getElementById('calCreateSearchClearBtn')?.classList.add('hidden');
    const deptSel = document.getElementById('calCreateDeptSelect');
    if (deptSel) {
      populateDeptSelect(deptSel, calCreateDept, { list: allMitarbeiter, tasksList: [], empMap: getMitarbeiterMap() });
    }
    renderCalCreateAssigneeSummary();
    renderCalCreateAssigneeList();
  } else {
    calCreateDraftIds = new Set([Number(currentUser.id)]);
  }

  document.getElementById('calCreateModal')?.classList.remove('hidden');
  if (canAutoFocusSearch()) setTimeout(() => titleEl?.focus(), 10);
}

function closeCalCreateModal() {
  document.getElementById('calCreateModal')?.classList.add('hidden');
}

function onCalCreateSearchInput(val) {
  calCreateSearch = val || '';
  document.getElementById('calCreateSearchClearBtn')?.classList.toggle('hidden', !calCreateSearch);
  renderCalCreateAssigneeList();
}

function clearCalCreateSearch() {
  calCreateSearch = '';
  const inp = document.getElementById('calCreateSearch');
  if (inp) { inp.value = ''; inp.focus(); }
  document.getElementById('calCreateSearchClearBtn')?.classList.add('hidden');
  renderCalCreateAssigneeList();
}

function onCalCreateDeptChange(val) {
  calCreateDept = val || 'alle';
  renderCalCreateAssigneeList();
}

function getFilteredCalCreateEmployees() {
  if (!currentUser) return [];
  const selfId = Number(currentUser.id);
  const matches = allMitarbeiter.filter(m => {
    if (calCreateDept !== 'alle' && getDeptKey(m.abteilung) !== calCreateDept) return false;
    return matchesSearchTokens(calCreateSearch, `${m.vorname} ${m.nachname} ${m.email || ''} ${m.abteilung || ''}`);
  });
  matches.sort((a, b) => {
    const aSelf = Number(a.id) === selfId ? 0 : 1;
    const bSelf = Number(b.id) === selfId ? 0 : 1;
    if (aSelf !== bSelf) return aSelf - bSelf;
    return `${a.vorname} ${a.nachname}`.localeCompare(`${b.vorname} ${b.nachname}`, 'de');
  });
  return matches;
}

function renderCalCreateAssigneeSummary() {
  const countEl = document.getElementById('calCreateSelectedCount');
  const chipsEl = document.getElementById('calCreateSelectedChips');
  const ids = Array.from(calCreateDraftIds).map(Number).filter(n => Number.isInteger(n) && n > 0);

  if (countEl) {
    countEl.textContent = ids.length === 1 ? '1 ausgewählt' : `${ids.length} ausgewählt`;
    countEl.classList.toggle('is-empty', ids.length === 0);
  }
  if (!chipsEl) return;
  if (ids.length === 0) {
    chipsEl.innerHTML = '';
    chipsEl.classList.add('hidden');
    return;
  }
  const empMap = getMitarbeiterMap();
  chipsEl.classList.remove('hidden');
  chipsEl.innerHTML = ids.slice(0, 8).map(id => {
    const emp = empMap.get(id);
    const label = emp ? `${emp.vorname} ${emp.nachname}` : getMitarbeiterName(id);
    return `
      <span class="cal-selected-chip">
        <span>${escapeHtml(label)}</span>
        <button type="button" class="cal-selected-chip-remove" data-onclick="removeCalCreateAssignee(${id})" aria-label="${escapeHtml(label)} entfernen">×</button>
      </span>
    `;
  }).join('') + (ids.length > 8 ? `<span class="cal-selected-chip">+${ids.length - 8} weitere</span>` : '');
}

function removeCalCreateAssignee(empId) {
  calCreateDraftIds.delete(Number(empId));
  renderCalCreateAssigneeSummary();
  renderCalCreateAssigneeList();
}

function selectAllVisibleCalAssignees() {
  const matches = getFilteredCalCreateEmployees();
  for (const m of matches) {
    calCreateDraftIds.add(Number(m.id));
  }
  renderCalCreateAssigneeSummary();
  renderCalCreateAssigneeList();
}

function clearCalAssignees() {
  calCreateDraftIds.clear();
  renderCalCreateAssigneeSummary();
  renderCalCreateAssigneeList();
}

function toggleCalCreateDraft(empId, checked, checkboxEl) {
  const idNum = Number(empId);
  if (checked) calCreateDraftIds.add(idNum);
  else calCreateDraftIds.delete(idNum);
  const row = checkboxEl?.closest('label');
  if (row) {
    row.classList.toggle('is-checked', checked);
    row.querySelector('.emp-avatar')?.classList.toggle('is-selected', checked);
  }
  renderCalCreateAssigneeSummary();
}

function renderCalCreateAssigneeList() {
  const listEl = document.getElementById('calCreateAssigneeList');
  if (!listEl || !currentUser) return;
  const selfId = Number(currentUser.id);
  const matches = getFilteredCalCreateEmployees();

  if (matches.length === 0) {
    listEl.innerHTML = `<div class="picker-empty">Keine Mitarbeiter gefunden.</div>`;
    return;
  }

  listEl.innerHTML = matches.slice(0, MAX_PICKER_ROWS).map(m =>
    renderAssigneeCheckboxRow({
      employee: m,
      isChecked: calCreateDraftIds.has(Number(m.id)),
      subText: [m.abteilung || '', Number(m.id) === selfId ? 'Du' : ''].filter(Boolean).join(' · '),
      onChangeCode: `toggleCalCreateDraft(${Number(m.id)}, this.checked, this)`
    })
  ).join('') + renderPickerTruncNote(matches.length);
}

async function handleCalCreateSubmit(e) {
  e.preventDefault();
  if (!currentUser || calIsSaving) return;

  const selectedIds = currentUser.rolle === 'vorgesetzter'
    ? Array.from(calCreateDraftIds).map(Number).filter(n => Number.isInteger(n) && n > 0)
    : [Number(currentUser.id)];

  if (selectedIds.length === 0) {
    showToast('Bitte mindestens einen Mitarbeiter auswählen.', true);
    return;
  }

  const submitBtn = document.getElementById('calCreateSubmitBtn');
  if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = 'Speichert...'; }
  calIsSaving = true;

  try {
    const rawDesc = document.getElementById('calCreateDesc').value.trim();
    const formattedDesc = rawDesc ? escapeHtml(rawDesc).replace(/\n/g, '<br>') : null;

    const currentProjectId = typeof isInsideProjectWorkspace === 'function' && isInsideProjectWorkspace() ? activeProjectId : null;
    await apiFetch('/api/aufgaben', {
      method: 'POST',
      body: JSON.stringify({
        titel: document.getElementById('calCreateTitle').value,
        beschreibung: formattedDesc,
        prioritaet: document.getElementById('calCreatePriority').value,
        faellig_am: document.getElementById('calCreateDue').value || null,
        zugewiesen_an_ids: selectedIds,
        ...(currentProjectId ? { projekt_id: currentProjectId } : {})
      })
    });

    calIsSaving = false;
    closeCalCreateModal();
    await loadTasks({ force: true });
    showToast(selectedIds.length > 1 ? `Aufgabe für ${selectedIds.length} Personen im Kalender angelegt.` : 'Aufgabe im Kalender gespeichert.');
  } catch (err) {
    showToast(err.message, true);
  } finally {
    calIsSaving = false;
    if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = 'Aufgabe speichern'; }
  }
}

function closeCalModalsAndPopovers() {
  closeCalDetailModal();
  closeCalCreateModal();
  closeCalNoDatePopover();
  closeCalEmpDropdown();
}
