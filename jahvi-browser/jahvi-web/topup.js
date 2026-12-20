// Top-up page: loads the packs from the backend (prices live in the database), starts a Paystack
// payment, and confirms the payment when Paystack sends the user back.
import { API_BASE_URL } from './url.js';

const $ = id => document.getElementById(id);
const state = { currencies: {}, perExport: 2, currency: 'NGN', selected: null, paying: false };

// ---------- helpers ----------
async function api(path, options = {}) {
  const opts = { credentials: 'include', ...options };
  let response = await fetch(`${API_BASE_URL}${path}`, opts);
  if (response.status === 401) {                       // login expired: try the refresh cookie once
    const refresh = await fetch(`${API_BASE_URL}/auth/refresh`, { method: 'POST', credentials: 'include' }).catch(() => null);
    if (refresh && refresh.ok) {
      response = await fetch(`${API_BASE_URL}${path}`, opts);
    } else {
      window.JahviAuth?.clearSession();
      window.location.replace('login.html');
      throw new Error('Please sign in again.');
    }
  }
  return response;
}

function money(minor, currency) {
  const value = minor / 100;
  if (currency === 'USD') return `$${value.toFixed(2)}`;
  if (currency === 'NGN') return `₦${value.toLocaleString('en-NG', { maximumFractionDigits: 2 })}`;
  return `${currency} ${value.toFixed(2)}`;
}

function perVideoPrice(pack) {
  const each = pack.price_minor / Math.max(1, pack.exports);
  if (pack.currency === 'USD') return `$${(each / 100).toFixed(2)}`;
  return `₦${Math.round(each / 100).toLocaleString('en-NG')}`;
}

const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

function updateBalanceNote() {
  const credits = Number($('creditsLeft').textContent);
  $('balVideos').textContent = Number.isFinite(credits)
    ? `≈ ${Math.floor(credits / state.perExport)} videos`
    : '';
}

// ---------- packs ----------
function renderCurrencySwitch() {
  const codes = Object.keys(state.currencies);
  const seg = $('currencySeg');
  seg.replaceChildren();
  seg.hidden = codes.length < 2;
  if (codes.length < 2) return;
  const labels = { NGN: '₦  Naira', USD: '$  Dollars' };
  codes.forEach(code => {
    const button = el('button', '', labels[code] || code);
    button.type = 'button';
    button.setAttribute('role', 'tab');
    button.setAttribute('aria-selected', String(code === state.currency));
    button.addEventListener('click', () => {
      state.currency = code;
      state.selected = null;
      renderCurrencySwitch();
      renderPacks();
    });
    seg.appendChild(button);
  });
}

function renderPacks() {
  const packs = state.currencies[state.currency] || [];
  const box = $('packs');
  box.replaceChildren();
  if (!packs.length) {
    $('packsError').textContent = 'No packs are on sale right now. Please check back soon.';
    $('packsError').hidden = false;
    updateCheckout();
    return;
  }
  $('packsError').hidden = true;

  const base = packs[0].price_minor / Math.max(1, packs[0].exports);
  packs.forEach((pack, index) => {
    const card = el('button', 'pack');
    card.type = 'button';
    card.setAttribute('role', 'radio');
    card.setAttribute('aria-checked', 'false');
    card.dataset.id = pack.id;
    if (pack.badge) card.appendChild(el('span', index === packs.length - 1 && packs.length > 2 ? 'ribbon alt' : 'ribbon', pack.badge));
    card.appendChild(el('span', 'tick', '✓'));
    card.appendChild(el('span', 'pack-name', pack.name));
    const credits = el('span', 'pack-credits');
    credits.appendChild(el('b', '', String(pack.credits)));
    credits.appendChild(el('i', '', 'credits'));
    card.appendChild(credits);
    card.appendChild(el('span', 'pack-videos', `≈ ${pack.exports} videos`));
    card.appendChild(el('span', 'pack-price', money(pack.price_minor, pack.currency)));
    card.appendChild(el('span', 'pack-per', `${perVideoPrice(pack)} per video`));
    const saving = Math.round((1 - (pack.price_minor / Math.max(1, pack.exports)) / base) * 100);
    if (index > 0 && saving >= 3) card.appendChild(el('span', 'save', `Save ${saving}%`));
    card.addEventListener('click', () => select(pack.id));
    box.appendChild(card);
  });

  const preferred = packs.find(p => p.badge === 'Most popular') || packs[1] || packs[0];
  select(state.selected && packs.some(p => p.id === state.selected) ? state.selected : preferred.id);
}

function select(id) {
  state.selected = id;
  document.querySelectorAll('.pack').forEach(card => card.setAttribute('aria-checked', String(Number(card.dataset.id) === id)));
  updateCheckout();
}

function selectedPack() {
  return (state.currencies[state.currency] || []).find(p => p.id === state.selected) || null;
}

function updateCheckout() {
  const pack = selectedPack();
  const button = $('payBtn');
  if (!pack) {
    $('coText').textContent = 'Select a pack';
    $('payLabel').textContent = 'Choose a pack';
    button.disabled = true;
    return;
  }
  $('coText').textContent = `${pack.credits} credits · ≈ ${pack.exports} videos`;
  const usdNote = $('usdNote');
  if (usdNote) {
    usdNote.hidden = pack.currency !== 'USD';
    if (pack.currency === 'USD') usdNote.textContent = `Shown in dollars. Your card is charged ${money(pack.ngn_minor, 'NGN')} on Paystack, and your bank converts it.`;
  }
  $('payLabel').textContent = `Pay ${money(pack.price_minor, pack.currency)} securely`;
  button.disabled = state.paying;
}

// ---------- paying ----------
async function startPayment() {
  const pack = selectedPack();
  if (!pack || state.paying) return;
  state.paying = true;
  $('payError').hidden = true;
  $('payBtn').disabled = true;
  $('payBtn').classList.add('busy');
  $('payLabel').textContent = 'Opening Paystack…';
  try {
    const response = await api('/api/payments/checkout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pack_id: pack.id }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.authorization_url) throw new Error(data.detail || 'We couldn’t start the payment. Please try again.');
    window.location.href = data.authorization_url;       // Paystack's own page: card details are never entered here
  } catch (error) {
    state.paying = false;
    $('payBtn').classList.remove('busy');
    $('payError').textContent = error.message;
    $('payError').hidden = false;
    updateCheckout();
  }
}

// ---------- coming back from Paystack ----------
function setOverlay(stateName, title, text, { balance = null, primary = false, close = false, reference = '' } = {}) {
  $('ovCard').dataset.state = stateName;
  $('ovTitle').textContent = title;
  $('ovText').textContent = text;
  $('ovBalance').hidden = balance === null;
  if (balance !== null) $('ovBalanceNum').textContent = balance;
  $('ovPrimary').hidden = !primary;
  $('ovSecondary').hidden = !close;
  $('ovRef').textContent = reference ? `Reference: ${reference}` : '';
}

async function confirmPayment(reference) {
  $('overlay').hidden = false;
  setOverlay('verifying', 'Confirming your payment…', 'This usually takes a few seconds. Please don’t close this page.');
  window.history.replaceState(null, '', window.location.pathname);   // tidy the address bar

  for (let attempt = 0; attempt < 10; attempt++) {
    let result = null;
    try {
      const response = await api(`/api/payments/verify?reference=${encodeURIComponent(reference)}`);
      if (response.ok) result = await response.json();
      else if (response.status === 404) break;
    } catch (error) { /* network blip: try again */ }

    if (result?.status === 'success') {
      setOverlay('success', `+${result.credits_added} credits added`, 'Payment confirmed. You’re ready to make your next video.',
        { balance: result.balance, primary: true, close: true, reference });
      $('creditsLeft').textContent = result.balance;
      updateBalanceNote();
      loadHistory();
      return;
    }
    if (result && ['failed', 'mismatch'].includes(result.status)) {
      setOverlay('failed', 'Payment not completed', 'No credits were added. If you were charged, it will show up here within a few minutes — keep the reference below if you need help.',
        { close: true, reference });
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 2500));
  }
  setOverlay('pending', 'Still confirming…', 'Your payment is taking longer than usual. If it went through, your credits will appear automatically — you can safely close this page.',
    { close: true, reference });
}

// ---------- history ----------
async function loadHistory() {
  try {
    const response = await api('/api/payments/history');
    if (!response.ok) return;
    const { payments } = await response.json();
    $('historyBox').hidden = !payments.length;
    const list = $('historyList');
    list.replaceChildren();
    payments.forEach(payment => {
      const item = el('li');
      item.appendChild(el('b', '', `+${payment.credits} credits`));
      const when = payment.paid_at ? new Date(payment.paid_at).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '';
      item.appendChild(el('span', '', `${money(payment.amount_minor, payment.currency)} · ${when}`));
      list.appendChild(item);
    });
  } catch (error) { /* history is optional */ }
}

// ---------- start ----------
async function init() {
  const user = await window.JahviAuth?.initialize();
  if (!user) { window.location.replace('login.html'); return; }
  updateBalanceNote();

  try {
    const response = await api('/api/credit-packs');
    if (!response.ok) throw new Error();
    const data = await response.json();
    // Every pack is CHARGED in naira. NGN mode shows the local packs; USD mode shows the international pack with a
    // dollar price (display only). Checkout only ever sends the pack id.
    const all = data.packs || [];
    state.currencies = {
      NGN: all.filter(p => p.audience === 'local').map(p => ({ ...p, currency: 'NGN', price_minor: p.price_ngn_minor, ngn_minor: p.price_ngn_minor })),
      USD: all.filter(p => p.audience === 'intl' && p.price_usd_minor).map(p => ({ ...p, currency: 'USD', price_minor: p.price_usd_minor, ngn_minor: p.price_ngn_minor })),
    };
    if (!state.currencies.USD.length) delete state.currencies.USD;
    state.perExport = data.credits_per_export || 2;
    state.currency = 'NGN';
    $('perVideo').textContent = state.perExport;
    updateBalanceNote();
    renderCurrencySwitch();
    renderPacks();
  } catch (error) {
    $('packs').replaceChildren();
    $('packsError').textContent = 'We couldn’t load the packs. Please refresh the page.';
    $('packsError').hidden = false;
  }

  $('payBtn').addEventListener('click', startPayment);
  $('ovSecondary').addEventListener('click', () => { $('overlay').hidden = true; });
  loadHistory();

  const params = new URLSearchParams(window.location.search);
  const reference = params.get('reference') || params.get('trxref');
  if (reference) confirmPayment(reference);
}

init();
