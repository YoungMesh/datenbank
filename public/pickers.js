// ============================================================================
// BECKER SOLINGEN – GEMEINSAME MITARBEITER- & ABTEILUNGS-PICKER-HILFSFUNKTIONEN
// ============================================================================
const MAX_PICKER_ROWS = 80;
const BULK_CONFIRM_THRESHOLD = 15;

function getDeptKey(abteilung) {
  return abteilung && String(abteilung).trim() ? String(abteilung).trim() : '__none__';
}

function getDeptLabel(key) {
  if (key === 'alle') return 'Alle Abteilungen';
  return key === '__none__' ? 'Ohne Abteilung' : key;
}

function getInitials(vorname, nachname, fallbackName = '') {
  const v = String(vorname || '').trim();
  const n = String(nachname || '').trim();
  if (v || n) return ((v[0] || '') + (n[0] || '')).toUpperCase();
  const parts = String(fallbackName || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  return (parts[0]?.slice(0, 2) || '?').toUpperCase();
}

function matchesSearchTokens(query, haystack) {
  const tokens = String(query || '').toLowerCase().trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return true;
  const lower = String(haystack || '').toLowerCase();
  return tokens.every(tok => lower.includes(tok));
}

function getRealDepartmentsFromList(list) {
  const set = new Set();
  (list || []).forEach(m => {
    if (m.abteilung && String(m.abteilung).trim()) {
      set.add(String(m.abteilung).trim());
    }
  });
  return Array.from(set).sort((a, b) => a.localeCompare(b, 'de'));
}

function hasUnassignedInList(list, tasksList = [], empMap = null) {
  if ((list || []).some(m => !m.abteilung || !String(m.abteilung).trim())) return true;
  if (tasksList.length > 0 && empMap) {
    return tasksList.some(t => {
      const m = empMap.get(Number(t.empfaenger_id));
      return !m || !m.abteilung || !String(m.abteilung).trim();
    });
  }
  return false;
}

function populateDeptSelect(selectEl, currentValue, { list, tasksList = [], empMap = null }) {
  if (!selectEl) return false;
  const realDepts = getRealDepartmentsFromList(list);
  if (realDepts.length === 0) {
    selectEl.classList.add('hidden');
    return false;
  }

  const options = ['alle', ...realDepts];
  if (hasUnassignedInList(list, tasksList, empMap)) options.push('__none__');

  selectEl.innerHTML = options.map(key => `
    <option value="${escapeHtml(key)}" ${key === currentValue ? 'selected' : ''}>${escapeHtml(getDeptLabel(key))}</option>
  `).join('');
  selectEl.classList.remove('hidden');
  return true;
}

function renderPickerTruncNote(totalMatches) {
  if (totalMatches <= MAX_PICKER_ROWS) return '';
  return `<div class="picker-trunc-note">Zeige ${MAX_PICKER_ROWS} von ${totalMatches} – bitte über die Suche weiter eingrenzen.</div>`;
}

function renderAssigneeCheckboxRow({ employee, isChecked, subText = '', extraTagHtml = '', onChangeCode }) {
  const idNum = Number(employee.id);
  return `
    <label class="assignee-item ${isChecked ? 'is-checked' : ''}" data-emp-row="${idNum}">
      <input type="checkbox" class="assignee-check" value="${idNum}"
        ${isChecked ? 'checked' : ''}
        data-onchange="${onChangeCode}" />
      <span class="emp-avatar ${isChecked ? 'is-selected' : ''}">${escapeHtml(getInitials(employee.vorname, employee.nachname))}</span>
      <span class="emp-row-text">
        <span class="emp-row-name">${escapeHtml(employee.vorname)} ${escapeHtml(employee.nachname)}</span>
        ${subText ? `<span class="emp-row-sub">${escapeHtml(subText)}</span>` : ''}
      </span>
      <span class="assignee-meta">
        ${extraTagHtml}
        <span class="assignee-role">${employee.rolle === 'vorgesetzter' ? 'Vorges.' : 'MA'}</span>
      </span>
    </label>
  `;
}
