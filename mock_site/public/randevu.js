(() => {
  'use strict';

  const YENILEME_MS = 20000;
  const app = document.getElementById('randevuApp');
  if (!app) return;

  const musaitlikUrl = app.dataset.musaitlik || '/api/v1/randevu/musaitlik/hamzabeyli';
  const postUrl = app.dataset.post || '/randevu/al';
  const yogunUrl = app.dataset.yogun || '/randevu/yogun?lang=uk';
  const csrfInput = app.querySelector('input[name="__RequestVerificationToken"]');

  const gunSekmeleri = document.getElementById('gunSekmeleri');
  const slotPanel = document.getElementById('slotPanel');
  const slotIzgara = document.getElementById('slotIzgara');
  const slotDurum = document.getElementById('slotDurum');
  const slotUyari = document.getElementById('slotUyari');
  const secimMetin = document.getElementById('secimMetin');

  const formUst = document.getElementById('formUst');
  const viewForm = document.getElementById('viewForm');
  const viewOtp = document.getElementById('viewOtp');
  const viewDone = document.getElementById('viewDone');
  const randevuForm = document.getElementById('randevuForm');

  const inCekici = document.getElementById('inCekici');
  const inDorse = document.getElementById('inDorse');
  const inDorseYok = document.getElementById('inDorseYok');
  const yukVar = document.getElementById('yukVar');
  const yukYok = document.getElementById('yukYok');
  const belgeAlani = document.getElementById('belgeAlani');
  const inBelgeTuru = document.getElementById('inBelgeTuru');
  const mrnAlani = document.getElementById('mrnAlani');
  const inMrn = document.getElementById('inMrn');
  const mrnEtiket = document.getElementById('mrnEtiket');
  const karneEtiket = document.getElementById('karneEtiket');
  const ipucuMrn = document.getElementById('ipucuMrn');
  const inKategori = document.getElementById('inKategori');
  const inUyruk = document.getElementById('inUyruk');
  const countrySearch = document.getElementById('countrySearch');
  const inCountry = document.getElementById('inCountry');
  const inPhone = document.getElementById('inPhone');
  const kanalWhatsApp = document.getElementById('kanalWhatsApp');
  const kanalSms = document.getElementById('kanalSms');
  const inUyari = document.getElementById('inUyari');
  const turnstileBox = document.getElementById('turnstile');
  const turnstileNote = document.getElementById('turnstileNote');
  const formHata = document.getElementById('formHata');
  const editModeBanner = document.getElementById('editModeBanner');
  const mockStatusBadges = document.getElementById('mockStatusBadges');
  const adminDrawer = document.getElementById('adminDrawer');

  const kapiOnay = document.getElementById('kapiOnay');
  const kapiOnayZaman = document.getElementById('kapiOnayZaman');
  const inKapiOnay = document.getElementById('inKapiOnay');
  const btnKapiEvet = document.getElementById('btnKapiEvet');
  const btnKapiIptal = document.getElementById('btnKapiIptal');

  const otpForm = document.getElementById('otpForm');
  const inKod = document.getElementById('inKod');
  const otpKalan = document.getElementById('otpKalan');
  const otpNumaraNot = document.getElementById('otpNumaraNot');
  const otpHata = document.getElementById('otpHata');
  const otpBilgi = document.getElementById('otpBilgi');
  const btnDogrula = document.getElementById('btnDogrula');
  const btnTekrar = document.getElementById('btnTekrar');

  const onayBaslik = document.getElementById('onayBaslik');
  const onayBildirimNot = document.getElementById('onayBildirimNot');
  const onayOzet = document.getElementById('onayOzet');
  const qrImg = document.getElementById('qrImg');
  const qrLink = document.getElementById('qrLink');
  const btnKopyala = document.getElementById('btnKopyala');
  const btnYazdir = document.querySelector('[data-yazdir]');

  const allCountryOptions = inCountry
    ? Array.from(inCountry.options).map((o) => ({
        value: o.value,
        text: o.textContent || '',
        dial: o.dataset.dial || '',
      }))
    : [];

  const durum = {
    gun: '',
    etiket: '',
    secilenDakika: null,
    secilenSaat: '',
    istek: 0,
    ofset: 0,
    otpId: '',
    holdExpiresAt: 0,
    resendAvailableAt: 0,
    holdTimerId: null,
    refreshTimerId: null,
    lastBookingCode: '',
    validationEnabled: app.dataset.validationEnabled !== 'false',
    otpMode: app.dataset.otpMode || 'fixed',
    fixedOtp: app.dataset.defaultOtp || '123456',
    dataSource: app.dataset.dataSource || 'mock',
    turnstileMode: app.dataset.turnstileMode || 'off',
    turnstileSiteKey: app.dataset.turnstileSitekey || '',
    editMode: false,
    turnstileWidgetId: null,
    turnstileScriptPromise: null,
  };

  const adminChannel =
    typeof BroadcastChannel === 'function' ? new BroadcastChannel('tirparklari-mock-admin') : null;

  window.addEventListener('pageshow', (event) => {
    if (event.persisted) window.location.reload();
  });

  function setStep(step) {
    document.querySelectorAll('.randevu-adimlar .adim').forEach((li) => {
      const n = Number(li.dataset.step || '0');
      li.classList.toggle('is-current', n === step);
      li.classList.toggle('is-done', n < step);
      if (n === step) li.setAttribute('aria-current', 'step');
      else li.removeAttribute('aria-current');
    });
  }

  function showAlert(el, message) {
    if (!el) return;
    if (!message) {
      el.hidden = true;
      el.textContent = '';
    } else {
      el.textContent = message;
      el.hidden = false;
    }
  }

  function clearFieldErrors() {
    randevuForm.querySelectorAll('p.alan-hata').forEach((el) => el.remove());
    randevuForm.querySelectorAll('[aria-invalid="true"]').forEach((el) => {
      el.removeAttribute('aria-invalid');
    });
    showAlert(formHata, '');
  }

  function setFieldError(control, message) {
    if (!control) {
      showAlert(formHata, message);
      return;
    }
    control.setAttribute('aria-invalid', 'true');
    const group = control.closest('.form-group, .form-fieldset, .uyari-kutusu') || control.parentElement;
    if (group) {
      const err = document.createElement('p');
      err.className = 'alert alan-hata';
      err.setAttribute('role', 'alert');
      err.textContent = message;
      group.appendChild(err);
    }
    showAlert(formHata, message);
    if (typeof control.focus === 'function') control.focus();
  }

  function renderStatusBadges() {
    if (!mockStatusBadges) return;
    const badges = [];
    if (durum.dataSource === 'proxy') {
      badges.push('<span class="status-pill is-proxy">Proxy реальних даних</span>');
    }
    if (!durum.validationEnabled) {
      badges.push('<span class="status-pill is-warn">Спрощена валідація</span>');
    }
    if (durum.editMode) {
      badges.push('<span class="status-pill is-edit">Редагування слотів</span>');
    }
    if (durum.turnstileMode !== 'off') {
      badges.push(`<span class="status-pill">Turnstile: ${durum.turnstileMode}</span>`);
    }
    mockStatusBadges.innerHTML = badges.join('');
  }

  function isAdminDrawerOpen() {
    if (!adminDrawer) return false;
    try {
      if (adminDrawer.matches(':popover-open')) return true;
    } catch {
      // ignore
    }
    return adminDrawer.hasAttribute('open');
  }

  function renderTurnstileStub() {
    if (!turnstileBox) return;
    turnstileBox.innerHTML = '';
    const badge = document.createElement('div');
    badge.className = 'turnstile-stub';
    const dot = document.createElement('span');
    dot.className = 'turnstile-dot';
    dot.setAttribute('aria-hidden', 'true');
    const label = document.createElement('span');
    label.textContent = 'Cloudflare Turnstile (локальна заглушка: пройдено)';
    const hidden = document.createElement('input');
    hidden.type = 'hidden';
    hidden.name = 'cf-turnstile-response';
    hidden.value = 'mock-local-token';
    badge.append(dot, label, hidden);
    turnstileBox.appendChild(badge);
    if (turnstileNote) {
      turnstileNote.hidden = true;
      turnstileNote.textContent = '';
    }
  }

  function loadCloudflareTurnstileScript() {
    if (window.turnstile && typeof window.turnstile.render === 'function') {
      return Promise.resolve();
    }
    if (durum.turnstileScriptPromise) return durum.turnstileScriptPromise;
    durum.turnstileScriptPromise = new Promise((resolve, reject) => {
      const existing = document.querySelector('script[data-cf-turnstile-api]');
      if (existing) {
        existing.addEventListener('load', () => resolve(), { once: true });
        existing.addEventListener('error', () => reject(new Error('Turnstile script failed')), { once: true });
        return;
      }
      const script = document.createElement('script');
      script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
      script.async = true;
      script.defer = true;
      script.dataset.cfTurnstileApi = '1';
      script.addEventListener('load', () => resolve(), { once: true });
      script.addEventListener('error', () => reject(new Error('Turnstile script failed')), { once: true });
      document.head.appendChild(script);
    });
    return durum.turnstileScriptPromise;
  }

  async function initTurnstileWidget() {
    if (!turnstileBox) return;
    if (durum.turnstileMode === 'off') {
      durum.turnstileWidgetId = null;
      renderTurnstileStub();
      return;
    }

    if (!durum.turnstileSiteKey) {
      durum.turnstileWidgetId = null;
      turnstileBox.innerHTML = '';
      if (turnstileNote) {
        turnstileNote.textContent =
          'Для режиму "custom" не задано TURNSTILE_SITE_KEY / TURNSTILE_SECRET_KEY у .env.';
        turnstileNote.hidden = false;
      }
      return;
    }

    if (turnstileNote) {
      turnstileNote.textContent = `Cloudflare Turnstile (${durum.turnstileMode}) · Site Key: ${durum.turnstileSiteKey}`;
      turnstileNote.hidden = false;
    }

    try {
      await loadCloudflareTurnstileScript();
      if (durum.turnstileMode === 'off') {
        renderTurnstileStub();
        return;
      }
      turnstileBox.innerHTML = '';
      if (window.turnstile && typeof window.turnstile.render === 'function') {
        durum.turnstileWidgetId = window.turnstile.render(turnstileBox, {
          sitekey: durum.turnstileSiteKey,
          action: 'baslat',
          theme: 'light',
          size: 'flexible',
          callback: () => {
            if (formHata && !formHata.hidden && /turnstile|захисн/i.test(formHata.textContent || '')) {
              showAlert(formHata, '');
            }
          },
          'error-callback': (errorCode) => {
            const code = errorCode ? String(errorCode) : 'unknown';
            showAlert(formHata, `Помилка захисної перевірки Turnstile (код: ${code}).`);
          },
          'expired-callback': () => {
            if (turnstileNote) {
              turnstileNote.textContent = 'Термін дії перевірки Turnstile минув — виконується оновлення.';
              turnstileNote.hidden = false;
            }
            resetTurnstile();
          },
        });
      }
    } catch {
      if (turnstileNote) {
        turnstileNote.textContent = 'Не вдалося завантажити скрипт Cloudflare Turnstile (api.js).';
        turnstileNote.hidden = false;
      }
    }
  }

  function resetTurnstile() {
    if (durum.turnstileMode === 'off') {
      const input = turnstileBox?.querySelector('input[name="cf-turnstile-response"]');
      if (input) input.value = 'mock-local-token';
      return;
    }
    if (durum.turnstileWidgetId !== null && window.turnstile && typeof window.turnstile.reset === 'function') {
      window.turnstile.reset(durum.turnstileWidgetId);
    }
  }

  function getTurnstileToken() {
    const input = turnstileBox?.querySelector('input[name="cf-turnstile-response"]');
    return input ? input.value.trim() : '';
  }

  function updateSummary() {
    if (!secimMetin) return;
    if (durum.secilenDakika !== null && durum.secilenSaat) {
      secimMetin.textContent = `${durum.etiket || durum.gun} · ${durum.secilenSaat}`;
    } else {
      secimMetin.textContent = 'Оберіть дату та часовий інтервал';
    }
  }

  function updateTabCount(gun, count) {
    const tab = gunSekmeleri?.querySelector(`[data-gun="${gun}"]`);
    if (!tab) return;
    const badge = tab.querySelector('.gun-bos');
    if (!badge) return;
    if (count > 0) {
      badge.textContent = `${count} місць`;
      badge.classList.remove('is-dolu');
    } else {
      badge.textContent = 'Зайнято';
      badge.classList.add('is-dolu');
    }
  }

  function renderSlots(data) {
    if (!slotIzgara) return;
    slotIzgara.innerHTML = '';
    const dilimDakika = data.dilimDakika || 30;
    const dilimler = Array.isArray(data.dilimler) ? data.dilimler : [];
    slotIzgara.setAttribute('data-anahtar', `${data.gun}|${dilimDakika}|${dilimler.length}`);

    const blocks = [
      { title: '00:00–06:00', from: 0, to: 360 },
      { title: '06:00–12:00', from: 360, to: 720 },
      { title: '12:00–18:00', from: 720, to: 1080 },
      { title: '18:00–24:00', from: 1080, to: 1440 },
    ];

    let stillAvailable = false;

    for (const block of blocks) {
      const groupSlots = dilimler.filter(
        (s) => s.baslangicDakika >= block.from && s.baslangicDakika < block.to,
      );
      if (!groupSlots.length) continue;

      const wrap = document.createElement('div');
      wrap.className = 'slot-grup';

      const heading = document.createElement('h3');
      heading.className = 'slot-grup-baslik';
      heading.textContent = block.title;

      const grid = document.createElement('div');
      grid.className = 'slot-izgara';

      for (const s of groupSlots) {
        const saat = `${s.baslangic}\u2013${s.bitis}`;
        const available = Boolean(s.acik && !s.kapali && s.kalan > 0);
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'slot';
        btn.dataset.dakika = String(s.baslangicDakika);
        btn.dataset.saat = saat;

        const isSelected = available && durum.secilenDakika === s.baslangicDakika;
        if (isSelected) stillAvailable = true;
        btn.setAttribute('aria-pressed', isSelected ? 'true' : 'false');

        if (!available) {
          btn.classList.add('slot-dolu');
          if (!durum.editMode) btn.disabled = true;
        } else if (s.kapasite > 0 && s.kalan * 3 <= s.kapasite) {
          btn.classList.add('slot-az');
        } else {
          btn.classList.add('slot-bol');
        }

        const spanSaat = document.createElement('span');
        spanSaat.className = 'slot-saat';
        spanSaat.dir = 'ltr';
        spanSaat.textContent = saat;

        const spanYer = document.createElement('span');
        spanYer.className = 'slot-yer';
        spanYer.textContent = available ? `${s.kalan} місць` : 'Зайнято';

        btn.append(spanSaat, spanYer);
        btn.addEventListener('click', (event) => {
          if (durum.editMode) {
            const nextKalan = event.shiftKey ? 0 : s.kalan === 0 ? 2 : s.kalan <= 2 ? 5 : 0;
            void editSlotFromGrid(s.baslangicDakika, nextKalan);
            return;
          }
          if (btn.disabled) return;
          slotIzgara.querySelectorAll('.slot[aria-pressed="true"]').forEach((other) => {
            other.setAttribute('aria-pressed', 'false');
          });
          btn.setAttribute('aria-pressed', 'true');
          durum.secilenDakika = s.baslangicDakika;
          durum.secilenSaat = saat;
          updateSummary();
          showAlert(slotUyari, '');
        });

        btn.addEventListener('contextmenu', (event) => {
          if (!durum.editMode) return;
          event.preventDefault();
          void editSlotFromGrid(s.baslangicDakika, 0);
        });

        grid.appendChild(btn);
      }

      wrap.append(heading, grid);
      slotIzgara.appendChild(wrap);
    }

    if (durum.secilenDakika !== null && !stillAvailable) {
      durum.secilenDakika = null;
      durum.secilenSaat = '';
    }
    updateSummary();
    updateTabCount(data.gun, data.gunAlinabilir || 0);
    if (slotDurum) {
      slotDurum.textContent =
        (data.gunAlinabilir || 0) > 0
          ? `Доступно місць на ${data.gun}: ${data.gunAlinabilir}`
          : `На ${data.gun} вільних місць наразі немає.`;
    }
  }

  async function editSlotFromGrid(baslangicDakika, nextKalan) {
    if (!durum.gun) return;
    try {
      const res = await fetch('/admin/api/slot', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          date: durum.gun,
          baslangicDakika,
          kalan: nextKalan,
          acik: nextKalan > 0,
          kapali: false,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json.ok) {
        showAlert(slotUyari, json.ayrinti || 'Не вдалося оновити слот.');
        return;
      }
      if (json.availability) renderSlots(json.availability);
      adminChannel?.postMessage({ type: 'slots', at: Date.now() });
    } catch {
      showAlert(slotUyari, 'Помилка мережі під час редагування слота.');
    }
  }

  async function loadAvailability(gun) {
    if (!gun) return;
    const reqId = ++durum.istek;
    try {
      const res = await fetch(`${musaitlikUrl}?gun=${encodeURIComponent(gun)}`, {
        headers: { Accept: 'application/json' },
        credentials: 'same-origin',
        cache: 'no-store',
      });
      if (res.status === 429) {
        if (isAdminDrawerOpen() || durum.editMode) {
          showAlert(slotUyari, 'HTTP 429 — Rate Limit (активна симуляція збоїв або перевантаження).');
          return;
        }
        window.location.assign(yogunUrl);
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (reqId !== durum.istek) return;
      if (data.sunucuZamani) {
        const srv = Date.parse(data.sunucuZamani);
        if (!Number.isNaN(srv)) durum.ofset = srv - Date.now();
      }
      showAlert(slotUyari, '');
      renderSlots(data);
    } catch {
      if (reqId !== durum.istek) return;
      showAlert(slotUyari, 'Не вдалося оновити доступність слотів. Спробуйте ще раз.');
    }
  }

  function selectDateTab(tab) {
    if (!tab) return;
    const gun = tab.dataset.gun || '';
    const changed = durum.gun !== gun;
    durum.gun = gun;
    durum.etiket = tab.dataset.etiket || gun;
    if (changed) {
      durum.secilenDakika = null;
      durum.secilenSaat = '';
      updateSummary();
    }
    gunSekmeleri.querySelectorAll('.gun-sekme').forEach((btn) => {
      btn.setAttribute('aria-selected', btn === tab ? 'true' : 'false');
    });
    if (slotPanel && tab.id) slotPanel.setAttribute('aria-labelledby', tab.id);
    void loadAvailability(gun);
  }

  function syncCargoFields() {
    const loaded = yukVar.checked;
    belgeAlani.hidden = !loaded;
    if (!loaded) {
      mrnAlani.hidden = true;
      inBelgeTuru.value = '';
      inMrn.value = '';
      return;
    }
    const docVal = inBelgeTuru.value;
    if (!docVal) {
      mrnAlani.hidden = true;
      return;
    }
    mrnAlani.hidden = false;
    const opt = inBelgeTuru.options[inBelgeTuru.selectedIndex];
    const isKarne = opt?.dataset.mrn === '0';
    mrnEtiket.hidden = isKarne;
    karneEtiket.hidden = !isKarne;
    ipucuMrn.hidden = isKarne;
  }

  function syncSmsAvailability() {
    const opt = inCountry.options[inCountry.selectedIndex];
    const dial = opt?.dataset.dial || '';
    const smsAllowed = dial === '90';
    kanalSms.disabled = !smsAllowed;
    if (!smsAllowed && kanalSms.checked) {
      kanalWhatsApp.checked = true;
    }
  }

  function filterCountryOptions(query) {
    const q = query.trim().toLowerCase();
    const current = inCountry.value;
    inCountry.innerHTML = '';
    const matches = allCountryOptions.filter(
      (item) =>
        !q ||
        item.text.toLowerCase().includes(q) ||
        item.value.toLowerCase().includes(q) ||
        item.value === current,
    );
    for (const item of matches) {
      const opt = document.createElement('option');
      opt.value = item.value;
      opt.textContent = item.text;
      opt.dataset.dial = item.dial;
      if (item.value === current) opt.selected = true;
      inCountry.appendChild(opt);
    }
    syncSmsAvailability();
  }

  function formatCountdown(sec) {
    const s = Math.max(0, Math.floor(sec));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${m}:${String(r).padStart(2, '0')}`;
  }

  function stopHoldTimer() {
    if (durum.holdTimerId !== null) {
      clearInterval(durum.holdTimerId);
      durum.holdTimerId = null;
    }
  }

  function expireHoldToForm() {
    stopHoldTimer();
    durum.otpId = '';
    viewOtp.hidden = true;
    viewForm.hidden = false;
    setStep(1);
    showAlert(formUst, 'Час вийшов. Утримання слота завершилося — оберіть інтервал повторно.');
    void loadAvailability(durum.gun);
  }

  function updateHoldTimerTick() {
    const nowServer = Date.now() + durum.ofset;
    const remSec = Math.max(0, Math.ceil((durum.holdExpiresAt - nowServer) / 1000));
    otpKalan.textContent = `Обраний час закріплено за вами. Залишилось: ${formatCountdown(remSec)}`;
    otpKalan.classList.toggle('is-son', remSec <= 30);
    const resendWait = Math.max(0, Math.ceil((durum.resendAvailableAt - nowServer) / 1000));
    if (resendWait > 0) {
      btnTekrar.disabled = true;
      btnTekrar.textContent = `Надіслати код повторно (${resendWait} с)`;
    } else {
      btnTekrar.disabled = false;
      btnTekrar.textContent = 'Надіслати код повторно';
    }
    if (remSec <= 0) {
      expireHoldToForm();
    }
  }

  function startHoldTimer(tutmaKalanSaniye, tekrarKalanSaniye) {
    stopHoldTimer();
    const nowServer = Date.now() + durum.ofset;
    durum.holdExpiresAt = nowServer + tutmaKalanSaniye * 1000;
    durum.resendAvailableAt = nowServer + (tekrarKalanSaniye || 0) * 1000;
    updateHoldTimerTick();
    durum.holdTimerId = setInterval(updateHoldTimerTick, 1000);
  }

  function normalizeOtpInput(value) {
    let out = '';
    for (const ch of value) {
      const code = ch.codePointAt(0) || 0;
      if (code >= 0x30 && code <= 0x39) out += ch;
      else if (code >= 0x0660 && code <= 0x0669) out += String(code - 0x0660);
      else if (code >= 0x06f0 && code <= 0x06f9) out += String(code - 0x06f0);
    }
    return out.slice(0, 6);
  }

  async function postHandler(handler, body, turnstileToken) {
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      RequestVerificationToken: csrfInput ? csrfInput.value : '',
    };
    if (turnstileToken) headers['X-Turnstile'] = turnstileToken;
    const res = await fetch(`${postUrl}?handler=${encodeURIComponent(handler)}&lang=uk`, {
      method: 'POST',
      headers,
      credentials: 'same-origin',
      body: JSON.stringify(body),
    });
    if (res.status === 429) {
      window.location.assign(yogunUrl);
      return null;
    }
    const json = await res.json();
    if (json && json.hata === 'traffic_blocked') {
      window.location.assign(yogunUrl);
      return null;
    }
    return { status: res.status, json };
  }

  function validateFormBeforeDialog() {
    clearFieldErrors();
    if (!durum.gun || durum.secilenDakika === null) {
      showAlert(slotUyari, 'Оберіть дату та часовий інтервал перед надсиланням.');
      slotIzgara.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return false;
    }

    if (durum.validationEnabled) {
      inCekici.value = inCekici.value.trim().toUpperCase();
      if (!inCekici.value) {
        setFieldError(inCekici, 'Введіть номер тягача.');
        return false;
      }
      if (!inDorseYok.checked) {
        inDorse.value = inDorse.value.trim().toUpperCase();
        if (!inDorse.value) {
          setFieldError(inDorse, 'Введіть номер причепа або відмітьте, що причепа немає.');
          return false;
        }
      }
      if (!yukVar.checked && !yukYok.checked) {
        setFieldError(yukVar, 'Оберіть наявність вантажу.');
        return false;
      }
      if (yukVar.checked) {
        if (!inBelgeTuru.value) {
          setFieldError(inBelgeTuru, 'Оберіть тип документа.');
          return false;
        }
        const opt = inBelgeTuru.options[inBelgeTuru.selectedIndex];
        const isKarne = opt?.dataset.mrn === '0';
        inMrn.value = inMrn.value.trim().toUpperCase();
        if (!inMrn.value || (isKarne && !/\d/.test(inMrn.value))) {
          setFieldError(inMrn, isKarne ? 'Введіть номер книжки (мінімум 1 цифра).' : 'Введіть номер MRN.');
          return false;
        }
      }
      if (!inKategori.value) {
        setFieldError(inKategori, 'Оберіть категорію транспортного засобу.');
        return false;
      }
      const phoneDigits = inPhone.value.replace(/\D/g, '');
      if (phoneDigits.length < 6) {
        setFieldError(inPhone, 'Введіть коректний номер телефону.');
        return false;
      }
      if (!inUyari.checked) {
        setFieldError(inUyari, 'Потрібно погодитися з правилами TIR-парку.');
        return false;
      }
    }

    if (!getTurnstileToken()) {
      showAlert(formHata, 'Не пройдено захисну перевірку Turnstile (captcha_failed).');
      return false;
    }
    return true;
  }

  // Wire up events
  gunSekmeleri?.querySelectorAll('.gun-sekme').forEach((tab) => {
    tab.addEventListener('click', () => selectDateTab(tab));
  });

  inCekici?.addEventListener('input', () => {
    const pos = inCekici.selectionStart;
    inCekici.value = inCekici.value.toUpperCase();
    if (pos !== null) inCekici.setSelectionRange(pos, pos);
    inCekici.removeAttribute('aria-invalid');
  });

  inDorse?.addEventListener('input', () => {
    const pos = inDorse.selectionStart;
    inDorse.value = inDorse.value.toUpperCase();
    if (pos !== null) inDorse.setSelectionRange(pos, pos);
    inDorse.removeAttribute('aria-invalid');
  });

  inDorseYok?.addEventListener('change', () => {
    const noTrailer = inDorseYok.checked;
    inDorse.disabled = noTrailer;
    inDorse.required = !noTrailer;
    if (noTrailer) {
      inDorse.value = '';
      inDorse.removeAttribute('aria-invalid');
    }
  });

  yukVar?.addEventListener('change', syncCargoFields);
  yukYok?.addEventListener('change', syncCargoFields);
  inBelgeTuru?.addEventListener('change', syncCargoFields);
  countrySearch?.addEventListener('input', () => filterCountryOptions(countrySearch.value));
  inCountry?.addEventListener('change', syncSmsAvailability);

  inKapiOnay?.addEventListener('change', () => {
    btnKapiEvet.disabled = !inKapiOnay.checked;
  });

  btnKapiIptal?.addEventListener('click', () => {
    kapiOnay.close();
  });

  async function submitBaslat() {
    const token = getTurnstileToken();
    const payload = {
      site: app.dataset.site || 'hamzabeyli',
      gun: durum.gun,
      dilimBaslangicDakika: durum.secilenDakika,
      cekiciPlaka: inCekici.value.trim().toUpperCase(),
      dorsePlaka: inDorseYok.checked ? '' : inDorse.value.trim().toUpperCase(),
      dorseYok: inDorseYok.checked,
      yuklu: yukVar.checked,
      belgeTuruId: yukVar.checked ? inBelgeTuru.value : '',
      mrn: yukVar.checked ? inMrn.value.trim().toUpperCase() : '',
      mrnOnaylandi: yukVar.checked,
      kategoriId: inKategori.value,
      uyrukId: inUyruk.value,
      telefon: inPhone.value.trim(),
      ulke: inCountry.value,
      uyarilarOnaylandi: inUyari.checked,
      kanal: kanalSms.checked ? 'sms' : 'whatsapp',
    };

    try {
      const result = await postHandler('Baslat', payload, token);
      resetTurnstile();
      if (!result) return;
      const { json } = result;
      if (!json.ok) {
        if (kapiOnay.open) kapiOnay.close();
        showAlert(formHata, json.ayrinti || `Помилка: ${json.hata}`);
        if (json.hata === 'slot_full' || json.hata === 'slot_expired') {
          void loadAvailability(durum.gun);
        }
        return;
      }
      if (kapiOnay.open) kapiOnay.close();
      durum.otpId = json.otpId;
      viewForm.hidden = true;
      viewOtp.hidden = false;
      setStep(2);
      showAlert(otpHata, '');
      showAlert(otpBilgi, '');
      inKod.value = '';
      if (otpNumaraNot) {
        const otpHint =
          durum.otpMode === 'random'
            ? 'код згенеровано випадково — дивіться в адмін-панелі'
            : `тестовий код: ${durum.fixedOtp}`;
        otpNumaraNot.textContent = `Код надіслано на номер ${json.maskeliTelefon} (${otpHint}).`;
      }
      startHoldTimer(json.tutmaKalanSaniye || 360, json.tekrarKalanSaniye || 60);
      adminChannel?.postMessage({ type: 'holds', at: Date.now() });
      inKod.focus();
    } catch {
      if (kapiOnay.open) kapiOnay.close();
      showAlert(formHata, 'Мережева помилка під час надсилання заявки.');
    }
  }

  randevuForm?.addEventListener('submit', (e) => {
    e.preventDefault();
    showAlert(formUst, '');
    if (!validateFormBeforeDialog()) return;
    if (!durum.validationEnabled) {
      void submitBaslat();
      return;
    }
    kapiOnayZaman.textContent = `${durum.etiket || durum.gun} · ${durum.secilenSaat}`;
    inKapiOnay.checked = false;
    btnKapiEvet.disabled = true;
    kapiOnay.showModal();
  });

  btnKapiEvet?.addEventListener('click', async () => {
    if (!inKapiOnay.checked) return;
    btnKapiEvet.disabled = true;
    await submitBaslat();
  });

  inKod?.addEventListener('input', () => {
    inKod.value = normalizeOtpInput(inKod.value);
    showAlert(otpHata, '');
  });

  otpForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const kod = normalizeOtpInput(inKod.value);
    inKod.value = kod;
    if (!kod) {
      showAlert(otpHata, 'Введіть 6-значний код підтвердження.');
      inKod.focus();
      return;
    }
    btnDogrula.disabled = true;
    try {
      const result = await postHandler('Dogrula', { otpId: durum.otpId, kod });
      if (!result) return;
      const { json } = result;
      if (!json.ok) {
        if (json.hata === 'otp_expired') {
          expireHoldToForm();
          return;
        }
        showAlert(otpHata, json.ayrinti || 'Невірний код підтвердження.');
        inKod.focus();
        return;
      }

      stopHoldTimer();
      const r = json.randevu;
      durum.lastBookingCode = r.kod;
      viewOtp.hidden = true;
      viewDone.hidden = false;
      setStep(3);

      onayBildirimNot.textContent = `Сповіщення надіслано на ${r.maskeliTelefon}`;
      onayOzet.innerHTML = '';
      const rows = [
        ['Номер запису', r.kod],
        ['Митний пункт', r.siteAdi],
        ['Дата та інтервал', `${r.tarih} · ${r.saat}`],
        ['Вікно вʼїзду', r.pencere],
        ['Тягач / причеп', `${r.cekiciPlaka} / ${r.dorsePlaka}`],
        ['Вантаж / MRN', r.yuklu ? r.mrn || 'Так' : 'Без вантажу'],
        ['Категорія', r.kategori],
      ];
      for (const [k, v] of rows) {
        const div = document.createElement('div');
        const strong = document.createElement('strong');
        strong.textContent = `${k}: `;
        div.append(strong, document.createTextNode(v));
        onayOzet.appendChild(div);
      }
      qrImg.src = json.qr;
      qrLink.href = r.qrAdresi;
      qrLink.textContent = r.qrAdresi;
      onayBaslik.focus();
    } catch {
      showAlert(otpHata, 'Мережева помилка під час перевірки коду.');
    } finally {
      btnDogrula.disabled = false;
    }
  });

  btnTekrar?.addEventListener('click', async () => {
    if (!durum.otpId) return;
    try {
      const result = await postHandler('TekrarGonder', {
        otpId: durum.otpId,
        kanal: kanalSms.checked ? 'sms' : 'whatsapp',
      });
      if (!result) return;
      const { json } = result;
      if (!json.ok) {
        if (json.hata === 'otp_expired') {
          expireHoldToForm();
          return;
        }
        showAlert(otpHata, json.ayrinti || 'Не вдалося надіслати код повторно.');
        return;
      }
      durum.resendAvailableAt = Date.now() + durum.ofset + (json.tekrarKalanSaniye || 60) * 1000;
      showAlert(otpBilgi, 'Код повторно надіслано.');
      updateHoldTimerTick();
    } catch {
      showAlert(otpHata, 'Мережева помилка повторного надсилання.');
    }
  });

  btnKopyala?.addEventListener('click', async () => {
    if (!durum.lastBookingCode) return;
    try {
      await navigator.clipboard.writeText(durum.lastBookingCode);
      btnKopyala.textContent = 'Скопійовано';
      setTimeout(() => {
        btnKopyala.textContent = 'Скопіювати номер';
      }, 2000);
    } catch {
      btnKopyala.textContent = durum.lastBookingCode;
    }
  });

  btnYazdir?.addEventListener('click', () => {
    window.print();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && !viewForm.hidden && durum.gun) {
      void loadAvailability(durum.gun);
    }
  });

  async function syncRuntime() {
    try {
      const res = await fetch('/api/v1/mock/runtime', { cache: 'no-store' });
      if (!res.ok) return;
      const rt = await res.json();
      durum.validationEnabled = Boolean(rt.validationEnabled);
      app.dataset.validationEnabled = String(durum.validationEnabled);
      durum.otpMode = rt.otpMode || 'fixed';
      durum.fixedOtp = rt.fixedOtp || '123456';
      durum.dataSource = rt.dataSource || 'mock';
      const tsChanged =
        rt.turnstile &&
        (rt.turnstile.mode !== durum.turnstileMode || rt.turnstile.siteKey !== durum.turnstileSiteKey);
      if (rt.turnstile) {
        durum.turnstileMode = rt.turnstile.mode;
        durum.turnstileSiteKey = rt.turnstile.siteKey || '';
      }
      renderStatusBadges();
      if (tsChanged) {
        await initTurnstileWidget();
      }
    } catch {
      // Ignore transient runtime sync error
    }
  }

  function setEditMode(enabled) {
    durum.editMode = Boolean(enabled);
    slotIzgara?.classList.toggle('is-edit-mode', durum.editMode);
    if (editModeBanner) editModeBanner.hidden = !durum.editMode;
    renderStatusBadges();
    if (durum.gun) void loadAvailability(durum.gun);
  }

  window.MockRandevu = {
    setEditMode,
    getEditMode: () => durum.editMode,
    getSelectedDate: () => durum.gun,
    refreshAvailability: () => (durum.gun ? loadAvailability(durum.gun) : Promise.resolve()),
    syncRuntime,
  };

  if (adminChannel) {
    adminChannel.addEventListener('message', (event) => {
      const type = event.data?.type || 'all';
      if (type === 'config' || type === 'all') {
        void syncRuntime();
      }
      if (!viewForm.hidden && durum.gun) {
        void loadAvailability(durum.gun);
      }
    });
  }

  // Init
  renderStatusBadges();
  void initTurnstileWidget();
  syncCargoFields();
  syncSmsAvailability();

  const initialTab =
    gunSekmeleri?.querySelector('.gun-sekme[aria-selected="true"]') ||
    gunSekmeleri?.querySelector('.gun-sekme');
  if (initialTab) {
    selectDateTab(initialTab);
  }

  durum.refreshTimerId = setInterval(() => {
    if (!viewForm.hidden && durum.gun) {
      void loadAvailability(durum.gun);
    }
  }, YENILEME_MS);
})();
