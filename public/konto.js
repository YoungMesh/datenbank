// Passwort ändern / vergessen / zurücksetzen und E-Mail-Bestätigung
let linkToken = '';

function showAuthInfo(msg) {
  const el = document.getElementById('authInfo');
  el.textContent = msg;
  el.classList.remove('hidden');
}

function showAuthForm(id) {
  ['loginForm', 'registerForm', 'forgotForm', 'resetForm', 'verifyForm'].forEach(f =>
    document.getElementById(f).classList.toggle('hidden', f !== id));
  ['authError', 'authInfo'].forEach(f => document.getElementById(f).classList.add('hidden'));
}

async function submitAuth(url, body) {
  document.getElementById('authError').classList.add('hidden');
  try {
    const data = await apiFetch(url, { method: 'POST', body: JSON.stringify(body) });
    switchAuthTab('login');
    showAuthInfo(data.message);
  } catch (err) {
    showAuthError(err.message);
  }
}

async function handleForgot(e) {
  e.preventDefault();
  await submitAuth('/api/passwort-vergessen', { email: document.getElementById('forgotEmail').value });
}

async function handleReset(e) {
  e.preventDefault();
  await submitAuth('/api/passwort-zuruecksetzen', {
    token: linkToken, passwort: document.getElementById('resetPassword').value
  });
}

async function handleVerify(e) {
  e.preventDefault();
  await submitAuth('/api/verify', {
    token: linkToken, passwort: document.getElementById('verifyPassword').value
  });
}

function openPasswordDialog() {
  document.getElementById('passwordForm').reset();
  document.getElementById('pwError').textContent = '';
  document.getElementById('passwordDialog').showModal();
}

function closePasswordDialog() {
  document.getElementById('passwordDialog').close();
}

async function handlePasswordChange(e) {
  e.preventDefault();
  try {
    const data = await apiFetch('/api/passwort', {
      method: 'POST',
      body: JSON.stringify({
        alt: document.getElementById('pwOld').value,
        neu: document.getElementById('pwNew').value
      })
    });
    sessionStorage.setItem('becker_jwt', data.token);
    closePasswordDialog();
    showToast('Passwort geändert');
  } catch (err) {
    document.getElementById('pwError').textContent = err.message;
  }
}

// Links aus E-Mails: #reset=<token> oder #verify=<token>
window.addEventListener('hashchange', () => {
  if (/^#(reset|verify)=/.test(location.hash)) location.reload();
});

(() => {
  const match = location.hash.match(/^#(reset|verify)=([a-f0-9]{64})$/);
  if (match) {
    linkToken = match[2];
    history.replaceState(null, '', location.pathname);
    sessionStorage.removeItem('becker_jwt');
    sessionStorage.removeItem('becker_user');
    showAuthForm(`${match[1]}Form`);
  }
  fetch('/api/config')
    .then(r => r.json())
    .then(c => document.getElementById('forgotLink').classList.toggle('hidden', !c.passwortReset))
    .catch(() => {});
})();
