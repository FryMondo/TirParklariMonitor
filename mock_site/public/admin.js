(() => {
  'use strict';

  const pageBody = document.getElementById('adminPageBody');
  const drawer = document.getElementById('adminDrawer');
  const drawerBody = document.getElementById('adminDrawerBody');
  const openDrawerBtn = document.getElementById('btnAdminDrawer');
  const closeDrawerBtn = document.getElementById('btnAdminDrawerClose');
  const headerStatus = document.getElementById('adminHeaderStatus');
  const refreshBtn = document.getElementById('btnAdminRefresh');

  const mountEl = pageBody || drawerBody;
  if (!mountEl) return;

  const isDrawerMode = Boolean(drawer && drawerBody && !pageBody);
  const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('tirparklari-mock-admin') : null;

  const state = {
    snapshot: null,
    selectedDate: '',
    flashSlotMin: 900,
    flashDurationSec: 5,
    flashKalan: 2,
    advSlotMin: 900,
    advKalan: 2,
    advAcik: true,
    advKapali: false,
    feedback: '',
    feedbackError: false,
    pollTimerId: null,
    loading: false,
  };

  function escapeHtml(raw) {
    return String(raw ?? '')
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;');
  }

  function formatMinToRange(min) {
    const h1 = String(Math.floor(min / 60)).padStart(2, '0');
    const m1 = String(min % 60).padStart(2, '0');
    const end = min + 30;
    const h2 = end === 1440 ? '24' : String(Math.floor(end / 60)).padStart(2, '0');
    const m2 = end === 1440 ? '00' : String(end % 60).padStart(2, '0');
    return `${h1}:${m1}\u2013${h2}:${m2}`;
  }

  function isDrawerOpen() {
    if (!drawer) return false;
    if (typeof drawer.matches === 'function') {
      try {
        if (drawer.matches(':popover-open')) return true;
      } catch {
        // Ignore unsupported :popover-open selector
      }
    }
    return drawer.hasAttribute('open');
  }

  function openDrawer() {
    if (!drawer) return;
    if (typeof drawer.showPopover === 'function') {
      try {
        drawer.showPopover();
      } catch {
        drawer.setAttribute('open', '');
      }
    } else {
      drawer.setAttribute('open', '');
    }
    openDrawerBtn?.setAttribute('aria-expanded', 'true');
    void fetchAdminState(true);
    closeDrawerBtn?.focus();
  }

  function closeDrawer() {
    if (!drawer || !isDrawerOpen()) return;
    if (typeof drawer.hidePopover === 'function') {
      try {
        drawer.hidePopover();
      } catch {
        drawer.removeAttribute('open');
      }
    } else {
      drawer.removeAttribute('open');
    }
    openDrawerBtn?.setAttribute('aria-expanded', 'false');
    openDrawerBtn?.focus();
  }

  function notifyBookingPage(type) {
    if (channel) {
      channel.postMessage({ type, at: Date.now() });
    }
    window.dispatchEvent(new CustomEvent('mock-admin-changed', { detail: { type } }));
    if (window.MockRandevu) {
      if (type === 'config' || type === 'all') {
        void window.MockRandevu.syncRuntime?.();
      }
      void window.MockRandevu.refreshAvailability?.();
    }
  }

  async function apiRequest(url, opts = {}) {
    const res = await fetch(url, {
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...(opts.headers || {}),
      },
      cache: 'no-store',
      ...opts,
    });
    const json = await res.json();
    if (!res.ok || !json.ok) {
      throw new Error(json.ayrinti || json.hata || `HTTP ${res.status}`);
    }
    return json;
  }

  async function fetchAdminState(forceRender = false) {
    if (state.loading) return;
    state.loading = true;
    try {
      const data = await apiRequest('/admin/api/state', { method: 'GET' });
      state.snapshot = data;
      if (!state.selectedDate || !data.dates.includes(state.selectedDate)) {
        const pageDate = window.MockRandevu?.getSelectedDate?.();
        state.selectedDate = pageDate && data.dates.includes(pageDate) ? pageDate : data.dates[0] || '';
      }

      if (headerStatus) {
        headerStatus.textContent =
          data.config.dataSource === 'proxy' ? 'Реальні дані (Proxy)' : 'Mock-дані';
        headerStatus.classList.toggle('is-proxy', data.config.dataSource === 'proxy');
      }

      const active = document.activeElement;
      const userEditing =
        !forceRender &&
        active &&
        mountEl.contains(active) &&
        active.matches('input, select, textarea');

      if (!userEditing) {
        render();
      }
    } catch (err) {
      state.feedback = err instanceof Error ? err.message : String(err);
      state.feedbackError = true;
      render();
    } finally {
      state.loading = false;
    }
  }

  async function runAction(fn, notifyType = 'all') {
    state.feedback = '';
    state.feedbackError = false;
    try {
      const msg = await fn();
      if (msg) {
        state.feedback = msg;
        state.feedbackError = false;
      }
      await fetchAdminState(true);
      notifyBookingPage(notifyType);
    } catch (err) {
      state.feedback = err instanceof Error ? err.message : String(err);
      state.feedbackError = true;
      render();
    }
  }

  function buildSlotOptionsHtml(selectedMin) {
    let html = '';
    for (let min = 0; min < 1440; min += 30) {
      const selected = min === selectedMin ? ' selected' : '';
      html += `<option value="${min}"${selected}>${formatMinToRange(min)}</option>`;
    }
    return html;
  }

  function renderTurnstileLastVerify(last) {
    if (!last) {
      return '<p class="hint">Ще не було жодної перевірки <code>siteverify</code>.</p>';
    }
    const badgeClass = last.success ? 'badge-ok' : 'badge-err';
    const badgeText = last.success ? 'SUCCESS' : 'FAILED';
    const codes = last.errorCodes?.length ? last.errorCodes.join(', ') : '—';
    return `
      <div class="siteverify-box">
        <div class="siteverify-row">
          <span class="badge ${badgeClass}">${badgeText}</span>
          <span>Режим: <strong>${escapeHtml(last.mode)}</strong></span>
          <span>${escapeHtml(last.durationMs)} мс</span>
          <span>${last.skippedNetwork ? 'локально' : 'мережевий запит'}</span>
        </div>
        <div class="siteverify-meta">
          <span><strong>error-codes:</strong> ${escapeHtml(codes)}</span>
          <span><strong>action:</strong> ${escapeHtml(last.action || '—')}</span>
          <span><strong>hostname:</strong> ${escapeHtml(last.hostname || '—')}</span>
          <span><strong>challenge_ts:</strong> ${escapeHtml(last.challengeTs || '—')}</span>
          <span><strong>час:</strong> ${escapeHtml(last.checkedAt)}</span>
        </div>
      </div>
    `;
  }

  function renderSlotGrid(dayObj) {
    if (!dayObj || !dayObj.availability) return '';
    const slots = dayObj.availability.dilimler || [];
    const buttons = slots
      .map((s) => {
        const range = `${s.baslangic}\u2013${s.bitis}`;
        const isUnknown = !(s.kalan > 0 && s.acik && !s.kapali) && !(s.kalan === 0 && !s.acik && !s.kapali);
        let cls = 'admin-slot-btn ';
        if (isUnknown) cls += 'is-unknown';
        else if (s.kalan > 0 && s.acik && !s.kapali) cls += 'is-open';
        else cls += 'is-closed';

        return `<button type="button" class="${cls}" data-slot-min="${s.baslangicDakika}" title="Клік: 0→2→5→0 | Shift/ПКМ: 0">
          <span class="admin-slot-time">${escapeHtml(range)}</span>
          <span class="admin-slot-val">${isUnknown ? `? (${s.kalan})` : `${s.kalan} м.`}</span>
        </button>`;
      })
      .join('');

    return `
      <div class="admin-slot-wrap">
        <p class="hint">Клік по слоту: <code>0 → 2 → 5 → 0</code>. Shift+клік або ПКМ — миттєво зайняти (<code>0</code>).</p>
        <div class="admin-slot-grid">${buttons}</div>
      </div>
    `;
  }

  function render() {
    const snap = state.snapshot;
    if (!snap) {
      mountEl.innerHTML = state.feedback
        ? `<div class="alert" role="alert">${escapeHtml(state.feedback)}</div>`
        : '<p class="slot-durum">Завантаження...</p>';
      return;
    }

    const cfg = snap.config;
    const ts = snap.turnstile;
    const px = snap.proxy;
    const editMode = Boolean(window.MockRandevu?.getEditMode?.());
    const selectedDay = snap.days.find((d) => d.date === state.selectedDate) || snap.days[0];

    const feedbackHtml = state.feedback
      ? `<div class="${state.feedbackError ? 'alert' : 'info-box'}" role="status">${escapeHtml(state.feedback)}</div>`
      : '';

    const dayOptions = snap.days
      .map(
        (d) =>
          `<option value="${escapeHtml(d.date)}"${d.date === state.selectedDate ? ' selected' : ''}>${escapeHtml(d.label)} (${d.availability.gunAlinabilir} вільн.)</option>`,
      )
      .join('');

    const flashesHtml =
      snap.activeFlashes && snap.activeFlashes.length
        ? `<ul class="flash-list">${snap.activeFlashes
            .map(
              (f) =>
                `<li><strong>${escapeHtml(f.date)} ${escapeHtml(f.saat)}</strong> — ${f.kalan} місць, зникне через ${f.remainingSeconds} с</li>`,
            )
            .join('')}</ul>`
        : '<p class="hint">Активних спалахів немає.</p>';

    const holdsRows =
      snap.holds && snap.holds.length
        ? snap.holds
            .map(
              (h) => `<tr>
                <th>${escapeHtml(h.gun)} ${escapeHtml(h.saat)}</th>
                <td>${escapeHtml(h.cekiciPlaka)}</td>
                <td><span class="otp-code-badge">${escapeHtml(h.otpCode)}</span></td>
                <td>${h.remainingSeconds} с</td>
                <td><button type="button" class="btn-mini btn-danger" data-release-hold="${escapeHtml(h.otpId)}">Скинути</button></td>
              </tr>`,
            )
            .join('')
        : '<tr><td colspan="5" class="hint">Активних утримань немає.</td></tr>';

    const bookingsRows =
      snap.bookings && snap.bookings.length
        ? snap.bookings
            .map(
              (b) => `<tr>
                <th>${escapeHtml(b.kod)}</th>
                <td>${escapeHtml(b.tarih)} ${escapeHtml(b.saat)}</td>
                <td>${escapeHtml(b.cekiciPlaka)} / ${escapeHtml(b.dorsePlaka)}</td>
                <td>${escapeHtml(b.maskeliTelefon)}</td>
              </tr>`,
            )
            .join('')
        : '<tr><td colspan="4" class="hint">Підтверджених бронювань ще немає.</td></tr>';

    const turnstileModes = [
      ['off', 'Вимкнено (локальна заглушка)'],
      ['test_pass', 'Тестові ключі: Завжди успіх (Always Passes)'],
      ['test_block', 'Тестові ключі: Завжди помилка (Always Blocks)'],
      ['test_interactive', 'Тестові ключі: Інтерактивний клік (Interactive)'],
      ['custom', 'Власні ключі Cloudflare (із .env)'],
    ]
      .map(
        ([val, label]) =>
          `<option value="${val}"${cfg.turnstileMode === val ? ' selected' : ''}>${escapeHtml(label)}</option>`,
      )
      .join('');

    const faultModes = [
      ['none', 'Нормально (200)'],
      ['http_429', 'HTTP 429 (Rate Limit)'],
      ['http_503', 'HTTP 503 (Помилка сервера)'],
      ['html_response', 'HTML замість JSON'],
      ['delay', 'Штучна затримка (+N мс)'],
    ]
      .map(
        ([val, label]) =>
          `<option value="${val}"${cfg.faultMode === val ? ' selected' : ''}>${escapeHtml(label)}</option>`,
      )
      .join('');

    mountEl.innerHTML = `
      ${feedbackHtml}
      <div class="admin-grid ${isDrawerMode ? 'is-drawer' : ''}">
        <section class="card admin-section">
          <h3 class="card-title">1. Джерело даних і Proxy</h3>
          <div class="radio-row">
            <label class="radio-card">
              <input type="radio" name="adminDataSource" value="mock"${cfg.dataSource === 'mock' ? ' checked' : ''}>
              <span>Mock-дані</span>
            </label>
            <label class="radio-card">
              <input type="radio" name="adminDataSource" value="proxy"${cfg.dataSource === 'proxy' ? ' checked' : ''}>
              <span>Реальні дані (Proxy)</span>
            </label>
          </div>
          <div class="admin-inline-row">
            <label for="admProxyInterval">Інтервал Proxy (10–300 с)</label>
            <input id="admProxyInterval" type="number" min="10" max="300" value="${cfg.proxyIntervalSec}">
            <button type="button" class="btn-secondary" data-action="save-proxy-interval">Зберегти</button>
          </div>
          <p class="hint">
            Останній запит: <strong>${escapeHtml(px.lastFetchAt || '—')}</strong>
            ${px.lastStatus !== null ? `· HTTP ${px.lastStatus}` : ''}
            ${px.lastError ? `· <span class="text-danger">${escapeHtml(px.lastError)}</span>` : ''}
          </p>
          <div class="admin-actions-row">
            <button type="button" class="btn-primary" data-action="proxy-snapshot">Зробити знімок реальних даних у Mock</button>
          </div>
        </section>

        <section class="card admin-section">
          <h3 class="card-title">2. Керування днями та слотами</h3>
          ${
            isDrawerMode
              ? `<label class="checkbox-inline admin-edit-toggle">
                  <input type="checkbox" id="admEditModeToggle"${editMode ? ' checked' : ''}>
                  <span>Режим редагування слотів кліком на сторінці</span>
                </label>`
              : ''
          }
          <div class="admin-inline-row">
            <label for="admDaysCount">Днів у вікні</label>
            <input id="admDaysCount" type="number" min="1" max="14" value="${cfg.daysCount}">
            <button type="button" class="btn-secondary" data-action="save-days-count">Оновити</button>
          </div>
          <div class="form-group">
            <label for="admDaySelect">Обраний день</label>
            <select id="admDaySelect" class="randevu-select">${dayOptions}</select>
          </div>
          <div class="admin-actions-row">
            <button type="button" class="btn-secondary" data-preset="fill_all">Зайняти весь день (0)</button>
            <button type="button" class="btn-secondary" data-preset="random_open">Відкрити 3 випадкові</button>
            <button type="button" class="btn-secondary" data-preset="reset">Скинути день</button>
          </div>

          <fieldset class="admin-subbox">
            <legend>Спалах слота на N секунд</legend>
            <div class="admin-flash-row">
              <select id="admFlashSlot" class="randevu-select" aria-label="Слот для спалаху">${buildSlotOptionsHtml(state.flashSlotMin)}</select>
              <input id="admFlashSec" type="number" min="1" max="600" value="${state.flashDurationSec}" aria-label="Тривалість в секундах" title="Тривалість (с)">
              <input id="admFlashKalan" type="number" min="1" max="10" value="${state.flashKalan}" aria-label="Кількість місць" title="Місць">
              <button type="button" class="btn-primary" data-action="flash-slot">Спалах</button>
            </div>
            ${flashesHtml}
          </fieldset>

          <details class="admin-details">
            <summary>Точне редагування слота (включно з UNKNOWN)</summary>
            <div class="admin-adv-slot">
              <select id="admAdvSlot" class="randevu-select" aria-label="Слот">${buildSlotOptionsHtml(state.advSlotMin)}</select>
              <input id="admAdvKalan" type="number" min="0" max="50" value="${state.advKalan}" aria-label="Місць (kalan)">
              <label class="checkbox-inline"><input id="admAdvAcik" type="checkbox"${state.advAcik ? ' checked' : ''}><span>acik</span></label>
              <label class="checkbox-inline"><input id="admAdvKapali" type="checkbox"${state.advKapali ? ' checked' : ''}><span>kapali</span></label>
              <button type="button" class="btn-secondary" data-action="apply-adv-slot">Застосувати</button>
            </div>
          </details>

          ${!isDrawerMode ? renderSlotGrid(selectedDay) : ''}
        </section>

        <section class="card admin-section">
          <h3 class="card-title">3. Валідація, утримання та OTP</h3>
          <div class="radio-row">
            <label class="radio-card">
              <input type="radio" name="adminValidation" value="strict"${cfg.validationEnabled ? ' checked' : ''}>
              <span>Валідація: Увімкнено</span>
            </label>
            <label class="radio-card">
              <input type="radio" name="adminValidation" value="relaxed"${!cfg.validationEnabled ? ' checked' : ''}>
              <span>Спрощено (без перевірок)</span>
            </label>
          </div>
          <div class="admin-inline-row">
            <label for="admHoldSeconds">Утримання (сек)</label>
            <input id="admHoldSeconds" type="number" min="5" max="86400" value="${cfg.holdSeconds}">
            <button type="button" class="btn-secondary" data-action="save-hold-seconds">Зберегти</button>
          </div>
          <div class="admin-inline-row">
            <label for="admOtpMode">OTP режим</label>
            <select id="admOtpMode" class="randevu-select">
              <option value="fixed"${cfg.otpMode === 'fixed' ? ' selected' : ''}>Фіксований</option>
              <option value="random"${cfg.otpMode === 'random' ? ' selected' : ''}>Випадковий (6 цифр)</option>
            </select>
            <input id="admFixedOtp" type="text" maxlength="8" value="${escapeHtml(cfg.fixedOtp)}" aria-label="Фіксований OTP">
            <button type="button" class="btn-secondary" data-action="save-otp-settings">Зберегти</button>
          </div>
        </section>

        <section class="card admin-section">
          <h3 class="card-title">4. Cloudflare Turnstile</h3>
          <div class="form-group">
            <label for="admTurnstileMode">Режим Turnstile</label>
            <select id="admTurnstileMode" class="randevu-select">${turnstileModes}</select>
          </div>
          <p class="hint">
            Site Key: <code>${escapeHtml(ts.siteKey || '—')}</code>
            ${cfg.turnstileMode === 'custom' && !ts.customKeysConfigured ? ' · <span class="text-danger">Не задано TURNSTILE_SITE_KEY / TURNSTILE_SECRET_KEY у .env</span>' : ''}
          </p>
          ${renderTurnstileLastVerify(snap.lastSiteverify)}
        </section>

        <section class="card admin-section">
          <h3 class="card-title">5. Симулятор збоїв (Fault Injection)</h3>
          <div class="form-group">
            <label for="admFaultMode">Режим відповідей Availability API</label>
            <select id="admFaultMode" class="randevu-select">${faultModes}</select>
          </div>
          <div class="admin-inline-row">
            <label for="admFaultDelay">Затримка (мс)</label>
            <input id="admFaultDelay" type="number" min="0" max="30000" value="${cfg.faultDelayMs}">
            <button type="button" class="btn-secondary" data-action="save-fault">Застосувати</button>
          </div>
        </section>

        <section class="card admin-section admin-section-wide">
          <h3 class="card-title">6. Активні утримання (Hold) та бронювання</h3>
          <div class="table-wrapper admin-holds-table" tabindex="0" role="region" aria-label="Активні утримання">
            <table>
              <thead>
                <tr>
                  <th>Дата / Слот</th>
                  <th>Тягач</th>
                  <th>OTP-код</th>
                  <th>Залишок</th>
                  <th>Дія</th>
                </tr>
              </thead>
              <tbody>${holdsRows}</tbody>
            </table>
          </div>

          <div class="admin-bookings-head">
            <h4>Підтверджені бронювання (${snap.bookings.length})</h4>
            <button type="button" class="btn-mini btn-danger" data-action="clear-bookings">Очистити</button>
          </div>
          <div class="table-wrapper admin-bookings-table" tabindex="0" role="region" aria-label="Підтверджені бронювання">
            <table>
              <thead>
                <tr>
                  <th>Номер</th>
                  <th>Дата / Слот</th>
                  <th>Тягач / Причеп</th>
                  <th>Телефон</th>
                </tr>
              </thead>
              <tbody>${bookingsRows}</tbody>
            </table>
          </div>
        </section>
      </div>
    `;
  }

  // Event delegation inside mountEl
  mountEl.addEventListener('change', (e) => {
    const target = e.target;
    if (!(target instanceof HTMLElement)) return;

    if (target.matches('input[name="adminDataSource"]')) {
      const val = target.value;
      void runAction(async () => {
        await apiRequest('/admin/api/config', {
          method: 'PATCH',
          body: JSON.stringify({ dataSource: val }),
        });
        return `Джерело даних: ${val === 'proxy' ? 'Реальні дані (Proxy)' : 'Mock'}`;
      });
      return;
    }

    if (target.matches('input[name="adminValidation"]')) {
      const enabled = target.value === 'strict';
      void runAction(async () => {
        await apiRequest('/admin/api/config', {
          method: 'PATCH',
          body: JSON.stringify({ validationEnabled: enabled }),
        });
        return `Валідація форми: ${enabled ? 'Увімкнено' : 'Спрощено'}`;
      }, 'config');
      return;
    }

    if (target.id === 'admEditModeToggle') {
      const checked = target.checked;
      window.MockRandevu?.setEditMode?.(checked);
      return;
    }

    if (target.id === 'admDaySelect') {
      state.selectedDate = target.value;
      render();
      return;
    }

    if (target.id === 'admTurnstileMode') {
      const mode = target.value;
      void runAction(async () => {
        await apiRequest('/admin/api/config', {
          method: 'PATCH',
          body: JSON.stringify({ turnstileMode: mode }),
        });
        return `Режим Turnstile: ${mode}`;
      }, 'config');
      return;
    }

    if (target.id === 'admFaultMode') {
      const faultMode = target.value;
      const delayInput = mountEl.querySelector('#admFaultDelay');
      const faultDelayMs = delayInput ? Number(delayInput.value) : 0;
      void runAction(async () => {
        await apiRequest('/admin/api/config', {
          method: 'PATCH',
          body: JSON.stringify({ faultMode, faultDelayMs }),
        });
        return `Симулятор збоїв: ${faultMode}`;
      }, 'config');
    }
  });

  mountEl.addEventListener('click', (e) => {
    const target = e.target;
    if (!(target instanceof HTMLElement)) return;

    const slotBtn = target.closest('[data-slot-min]');
    if (slotBtn instanceof HTMLElement) {
      const min = Number(slotBtn.dataset.slotMin);
      const dayObj = state.snapshot?.days.find((d) => d.date === state.selectedDate);
      const current = dayObj?.availability?.dilimler?.find((s) => s.baslangicDakika === min);
      const curKalan = current?.kalan ?? 0;
      const nextKalan = e.shiftKey ? 0 : curKalan === 0 ? 2 : curKalan <= 2 ? 5 : 0;
      void runAction(async () => {
        await apiRequest('/admin/api/slot', {
          method: 'POST',
          body: JSON.stringify({
            date: state.selectedDate,
            baslangicDakika: min,
            kalan: nextKalan,
            acik: nextKalan > 0,
            kapali: false,
          }),
        });
        return `Слот ${formatMinToRange(min)}: ${nextKalan} місць`;
      }, 'slots');
      return;
    }

    const presetBtn = target.closest('[data-preset]');
    if (presetBtn instanceof HTMLElement) {
      const action = presetBtn.dataset.preset;
      void runAction(async () => {
        await apiRequest('/admin/api/day/preset', {
          method: 'POST',
          body: JSON.stringify({ date: state.selectedDate, action }),
        });
        return `Пресет ${action} застосовано до ${state.selectedDate}`;
      }, 'slots');
      return;
    }

    const releaseBtn = target.closest('[data-release-hold]');
    if (releaseBtn instanceof HTMLElement) {
      const otpId = releaseBtn.dataset.releaseHold;
      void runAction(async () => {
        await apiRequest(`/admin/api/holds/${encodeURIComponent(otpId)}`, { method: 'DELETE' });
        return 'Утримання скинуто.';
      }, 'slots');
      return;
    }

    const actionEl = target.closest('[data-action]');
    if (!(actionEl instanceof HTMLElement)) return;
    const action = actionEl.dataset.action;

    if (action === 'save-proxy-interval') {
      const sec = Number(mountEl.querySelector('#admProxyInterval')?.value);
      void runAction(async () => {
        await apiRequest('/admin/api/config', {
          method: 'PATCH',
          body: JSON.stringify({ proxyIntervalSec: sec }),
        });
        return `Інтервал Proxy: ${sec} с`;
      }, 'config');
    } else if (action === 'proxy-snapshot') {
      void runAction(async () => {
        const res = await apiRequest('/admin/api/proxy/snapshot', {
          method: 'POST',
          body: JSON.stringify({}),
        });
        return `Знімок збережено у Mock (${res.updatedDates.length} дн.)`;
      }, 'slots');
    } else if (action === 'save-days-count') {
      const daysCount = Number(mountEl.querySelector('#admDaysCount')?.value);
      void runAction(async () => {
        await apiRequest('/admin/api/config', {
          method: 'PATCH',
          body: JSON.stringify({ daysCount }),
        });
        return `Кількість днів: ${daysCount}`;
      }, 'all');
    } else if (action === 'flash-slot') {
      const dakika = Number(mountEl.querySelector('#admFlashSlot')?.value);
      const durationSec = Number(mountEl.querySelector('#admFlashSec')?.value);
      const kalan = Number(mountEl.querySelector('#admFlashKalan')?.value);
      state.flashSlotMin = dakika;
      state.flashDurationSec = durationSec;
      state.flashKalan = kalan;
      void runAction(async () => {
        await apiRequest('/admin/api/day/preset', {
          method: 'POST',
          body: JSON.stringify({
            date: state.selectedDate,
            action: 'flash_slot',
            baslangicDakika: dakika,
            durationSec,
            kalan,
          }),
        });
        return `Спалах ${formatMinToRange(dakika)} (${kalan} м.) на ${durationSec} с`;
      }, 'slots');
    } else if (action === 'apply-adv-slot') {
      const dakika = Number(mountEl.querySelector('#admAdvSlot')?.value);
      const kalan = Number(mountEl.querySelector('#admAdvKalan')?.value);
      const acik = Boolean(mountEl.querySelector('#admAdvAcik')?.checked);
      const kapali = Boolean(mountEl.querySelector('#admAdvKapali')?.checked);
      state.advSlotMin = dakika;
      state.advKalan = kalan;
      state.advAcik = acik;
      state.advKapali = kapali;
      void runAction(async () => {
        await apiRequest('/admin/api/slot', {
          method: 'POST',
          body: JSON.stringify({ date: state.selectedDate, baslangicDakika: dakika, kalan, acik, kapali }),
        });
        return `Слот ${formatMinToRange(dakika)} оновлено`;
      }, 'slots');
    } else if (action === 'save-hold-seconds') {
      const holdSeconds = Number(mountEl.querySelector('#admHoldSeconds')?.value);
      void runAction(async () => {
        await apiRequest('/admin/api/config', {
          method: 'PATCH',
          body: JSON.stringify({ holdSeconds }),
        });
        return `Час утримання: ${holdSeconds} с`;
      }, 'config');
    } else if (action === 'save-otp-settings') {
      const otpMode = mountEl.querySelector('#admOtpMode')?.value;
      const fixedOtp = mountEl.querySelector('#admFixedOtp')?.value;
      void runAction(async () => {
        await apiRequest('/admin/api/config', {
          method: 'PATCH',
          body: JSON.stringify({ otpMode, fixedOtp }),
        });
        return `OTP налаштування оновлено (${otpMode})`;
      }, 'config');
    } else if (action === 'save-fault') {
      const faultMode = mountEl.querySelector('#admFaultMode')?.value;
      const faultDelayMs = Number(mountEl.querySelector('#admFaultDelay')?.value);
      void runAction(async () => {
        await apiRequest('/admin/api/config', {
          method: 'PATCH',
          body: JSON.stringify({ faultMode, faultDelayMs }),
        });
        return `Симулятор збоїв: ${faultMode}`;
      }, 'config');
    } else if (action === 'clear-bookings') {
      void runAction(async () => {
        const res = await apiRequest('/admin/api/bookings', { method: 'DELETE' });
        return `Очищено бронювань: ${res.cleared}`;
      }, 'all');
    }
  });

  mountEl.addEventListener('contextmenu', (e) => {
    const target = e.target;
    if (!(target instanceof HTMLElement)) return;
    const slotBtn = target.closest('[data-slot-min]');
    if (!(slotBtn instanceof HTMLElement)) return;
    e.preventDefault();
    const min = Number(slotBtn.dataset.slotMin);
    void runAction(async () => {
      await apiRequest('/admin/api/slot', {
        method: 'POST',
        body: JSON.stringify({ date: state.selectedDate, baslangicDakika: min, kalan: 0, acik: false, kapali: false }),
      });
      return `Слот ${formatMinToRange(min)} зайнято (0)`;
    }, 'slots');
  });

  // Drawer wiring
  if (isDrawerMode) {
    openDrawerBtn?.addEventListener('click', () => {
      if (isDrawerOpen()) closeDrawer();
      else openDrawer();
    });
    closeDrawerBtn?.addEventListener('click', closeDrawer);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && isDrawerOpen()) {
        e.preventDefault();
        closeDrawer();
      }
    });
  } else {
    void fetchAdminState(true);
  }

  refreshBtn?.addEventListener('click', () => void fetchAdminState(true));

  if (channel) {
    channel.addEventListener('message', () => {
      if (!isDrawerMode || isDrawerOpen()) {
        void fetchAdminState(false);
      }
    });
  }

  state.pollTimerId = setInterval(() => {
    if (document.visibilityState !== 'visible') return;
    if (!isDrawerMode || isDrawerOpen()) {
      void fetchAdminState(false);
    }
  }, 2000);
})();
