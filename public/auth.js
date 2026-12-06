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
