'use strict';

const el = id => document.getElementById(id);

function applyTheme(dark) {
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  const btn = el('theme');
  if (btn) {
    btn.textContent = dark ? 'Light mode' : 'Dark mode';
    btn.setAttribute('aria-pressed', String(dark));
  }
}

let savedTheme;
try { savedTheme = localStorage.getItem('solstice-theme'); } catch {}
applyTheme(savedTheme !== 'light');

el('theme')?.addEventListener('click', () => {
  const dark = document.documentElement.dataset.theme !== 'dark';
  applyTheme(dark);
  try { localStorage.setItem('solstice-theme', dark ? 'dark' : 'light'); } catch {}
});

const authConfig = window.SOLSTICE_SUPABASE_CONFIG || {};
const authConfigured = /^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(authConfig.url || '') &&
  typeof authConfig.publishableKey === 'string' && authConfig.publishableKey.length > 20 &&
  !authConfig.publishableKey.includes('PASTE_');

const supabaseClient = (authConfigured && window.supabase?.createClient)
  ? window.supabase.createClient(authConfig.url, authConfig.publishableKey, {
      auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true }
    })
  : null;

const params = new URLSearchParams(location.search);
let mode = params.get('mode') === 'signup' ? 'signup' : 'signin';

function setMode(nextMode) {
  mode = nextMode === 'signup' ? 'signup' : 'signin';
  el('signInTab')?.classList.toggle('primary', mode === 'signin');
  el('signUpTab')?.classList.toggle('primary', mode === 'signup');
  el('signInTab')?.setAttribute('aria-selected', String(mode === 'signin'));
  el('signUpTab')?.setAttribute('aria-selected', String(mode === 'signup'));

  el('authPageTitle').textContent = mode === 'signin' ? 'Welcome back' : 'Create your account';
  el('authPageSubtitle').textContent = mode === 'signin'
    ? 'Sign in to connect your ESP8266 solar tracker and view live telemetry.'
    : 'Register a new account to pair your ESP8266 solar tracker and save settings.';
  el('authSubmitBtn').textContent = mode === 'signin' ? 'Sign In' : 'Create Account';
  el('authPassword').autocomplete = mode === 'signin' ? 'current-password' : 'new-password';
  el('authErrorMessage').textContent = '';
  el('authStatusMessage').textContent = '';
}

setMode(mode);

el('signInTab')?.addEventListener('click', () => setMode('signin'));
el('signUpTab')?.addEventListener('click', () => setMode('signup'));

function renderSessionState(user) {
  el('authFormPanel').hidden = Boolean(user);
  el('alreadySignedInPanel').hidden = !user;
  if (user) {
    el('authPageTitle').textContent = 'Account active';
    el('authPageSubtitle').textContent = 'You are signed in and ready to access your live solar tracker.';
    el('signedInUserEmail').textContent = user.email || '';
  } else {
    setMode(mode);
  }
}

async function ensureProfile(user) {
  if (!supabaseClient || !user?.id) return;
  try {
    await supabaseClient.from('user_profiles').upsert(
      { id: user.id, email: user.email || '' },
      { onConflict: 'id' }
    );
  } catch { /* Handled by DB trigger */ }
}

if (!supabaseClient) {
  el('authErrorMessage').textContent = 'Supabase is not configured. Check public/supabase-config.js.';
  el('authSubmitBtn').disabled = true;
} else {
  supabaseClient.auth.getSession().then(({ data }) => {
    renderSessionState(data.session?.user || null);
  }).catch(() => {});
}

el('authPageForm')?.addEventListener('submit', async event => {
  event.preventDefault();
  if (!supabaseClient) return;

  const email = el('authEmail').value.trim();
  const password = el('authPassword').value;
  el('authErrorMessage').textContent = '';
  el('authStatusMessage').textContent = '';
  el('authSubmitBtn').disabled = true;

  try {
    const result = mode === 'signin'
      ? await supabaseClient.auth.signInWithPassword({ email, password })
      : await supabaseClient.auth.signUp({ email, password });

    if (result.error) throw result.error;

    if (mode === 'signup' && !result.data.session) {
      el('authStatusMessage').textContent = 'Account created! Please check your email to confirm your address, then sign in.';
      return;
    }

    if (result.data.user) {
      await ensureProfile(result.data.user);
    }

    el('authStatusMessage').textContent = 'Signed in! Redirecting to dashboard…';
    location.replace('/');
  } catch (err) {
    el('authErrorMessage').textContent = err.message || 'Authentication failed. Please try again.';
  } finally {
    el('authSubmitBtn').disabled = false;
  }
});

el('authSignOutBtn')?.addEventListener('click', async () => {
  if (!supabaseClient) return;
  await supabaseClient.auth.signOut().catch(() => {});
  renderSessionState(null);
});

/* ===== Liquid Glass UI: password show/hide (UI only; values are never read or changed) ===== */
(() => {
  const NS = 'http://www.w3.org/2000/svg';
  const icon = off => {
    const s = document.createElementNS(NS, 'svg');
    s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('aria-hidden', 'true');
    const add = (tag, attrs) => { const n = document.createElementNS(NS, tag); for (const k in attrs) n.setAttribute(k, attrs[k]); s.append(n); };
    add('path', { d: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z' });
    add('circle', { cx: 12, cy: 12, r: 3 });
    if (off) add('path', { d: 'M4 4l16 16' });
    return s;
  };
  document.querySelectorAll('input[type="password"]').forEach(input => {
    if (input.closest('.pw-field')) return;
    const wrap = document.createElement('div');
    wrap.className = 'pw-field';
    input.parentNode.insertBefore(wrap, input);
    wrap.append(input);
    const btn = document.createElement('button');
    btn.type = 'button'; btn.className = 'pw-toggle';
    btn.setAttribute('aria-label', 'Show password'); btn.setAttribute('aria-pressed', 'false'); btn.title = 'Show password';
    btn.append(icon(false));
    btn.addEventListener('mousedown', e => e.preventDefault()); // keep input focus & caret
    btn.addEventListener('click', () => {
      const show = input.type === 'password';
      const a = input.selectionStart, b = input.selectionEnd;
      input.type = show ? 'text' : 'password';
      try { if (a !== null) input.setSelectionRange(a, b); } catch {}
      btn.setAttribute('aria-pressed', String(show));
      const label = show ? 'Hide password' : 'Show password';
      btn.setAttribute('aria-label', label); btn.title = label;
      btn.replaceChildren(icon(show));
    });
    wrap.append(btn);
  });
  // Re-hide passwords whenever a dialog closes
  document.querySelectorAll('dialog').forEach(d => d.addEventListener('close', () => {
    d.querySelectorAll('.pw-toggle[aria-pressed="true"]').forEach(b => b.click());
  }));
})();
