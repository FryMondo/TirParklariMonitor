import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { parsePhoneNumberFromString, type CountryCode } from 'libphonenumber-js/max';
import { fallbackDates, istanbulDate, validDate } from '../src/core.js';
import { formatIsoIstanbul } from '../src/logger.js';
import { options } from '../src/booking/live-options.js';

export type MockSlot = {
  baslangicDakika: number;
  baslangic: string;
  bitis: string;
  kapasite: number;
  kalan: number;
  acik: boolean;
  kapali: boolean;
};

export type AvailabilityResponse = {
  gun: string;
  dilimDakika: 30;
  gunKapasite: number;
  gunKalan: number;
  gunAlinabilir: number;
  gunKapali: boolean;
  sunucuZamani: string;
  dilimler: MockSlot[];
};

export type ActiveHold = {
  otpId: string;
  gun: string;
  dilimBaslangicDakika: number;
  saat: string;
  cekiciPlaka: string;
  dorsePlaka: string;
  dorseYok: boolean;
  yuklu: boolean;
  belgeTuruId: string;
  mrn: string;
  kategoriId: string;
  uyrukId: string;
  ulke: string;
  telefon: string;
  maskeliTelefon: string;
  kanal: string;
  otpCode: string;
  createdAt: number;
  expiresAt: number;
  resendAvailableAt: number;
  attempts: number;
  external?: boolean;
};

export type ConfirmedBooking = {
  kod: string;
  siteAdi: string;
  tarih: string;
  dilimBaslangicDakika: number;
  saat: string;
  pencere: string;
  cekiciPlaka: string;
  dorsePlaka: string;
  yuklu: boolean;
  mrn: string;
  kategori: string;
  maskeliTelefon: string;
  qrAdresi: string;
  createdAt: number;
};

export type DataSourceMode = 'mock' | 'proxy';
export type FaultMode = 'none' | 'http_429' | 'http_503' | 'html_response' | 'delay';
export type OtpMode = 'fixed' | 'random';
export type DayPresetAction = 'fill_all' | 'random_open' | 'reset' | 'flash_slot';

export type ActiveFlash = {
  id: string;
  date: string;
  baslangicDakika: number;
  saat: string;
  kalan: number;
  startedAt: number;
  expiresAt: number;
  previous: Pick<MockSlot, 'kalan' | 'acik' | 'kapali'>;
};

export type MockStateConfig = {
  daysCount: number;
  defaultCapacity: number;
  holdSeconds: number;
  fixedOtp: string;
  otpMode: OtpMode;
  resendCooldownSeconds: number;
  validationEnabled: boolean;
  dataSource: DataSourceMode;
  faultMode: FaultMode;
  faultDelayMs: number;
  baseUrl: string;
};

export type MockStateOptions = {
  now?: () => Date;
  holdSeconds?: number;
  fixedOtp?: string;
  otpMode?: OtpMode;
  daysCount?: number;
  defaultCapacity?: number;
  resendCooldownSeconds?: number;
  validationEnabled?: boolean;
  dataSource?: DataSourceMode;
  faultMode?: FaultMode;
  faultDelayMs?: number;
  baseUrl?: string;
  seed?: 'default' | 'empty';
  proxyDisabled?: boolean;
};

export type StartHoldPayload = {
  site?: unknown;
  gun?: unknown;
  dilimBaslangicDakika?: unknown;
  cekiciPlaka?: unknown;
  dorsePlaka?: unknown;
  dorseYok?: unknown;
  yuklu?: unknown;
  belgeTuruId?: unknown;
  mrn?: unknown;
  mrnOnaylandi?: unknown;
  kategoriId?: unknown;
  uyrukId?: unknown;
  telefon?: unknown;
  ulke?: unknown;
  uyarilarOnaylandi?: unknown;
  kanal?: unknown;
  eposta?: unknown;
};

export type HandlerResult<T> =
  | ({ ok: true } & T)
  | {
      ok: false;
      status: number;
      hata: string;
      ayrinti: string;
      alan?: string;
      tekrarKalanSaniye?: number;
      sunucuZamani: string;
    };

const SLOT_MINUTES = 30;
const SLOTS_PER_DAY = 48;
const MAX_CSRF_TOKENS = 500;

function formatMinutes(min: number, allow24 = true): string {
  if (allow24 && min === 1440) return '24:00';
  const wrapped = ((min % 1440) + 1440) % 1440;
  const h = Math.floor(wrapped / 60);
  const m = wrapped % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function istanbulClockMinutes(now: Date): number {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Istanbul',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const h = Number(parts.find((p) => p.type === 'hour')?.value ?? '0');
  const m = Number(parts.find((p) => p.type === 'minute')?.value ?? '0');
  return h * 60 + m;
}

function normalizeOtpDigits(raw: string): string {
  let out = '';
  for (const ch of raw) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0x30 && code <= 0x39) out += ch;
    else if (code >= 0x0660 && code <= 0x0669) out += String(code - 0x0660);
    else if (code >= 0x06f0 && code <= 0x06f9) out += String(code - 0x06f0);
  }
  return out;
}

function maskPhoneDisplay(dial: string, national: string): string {
  const digits = national.replace(/\D/g, '');
  const tail = digits.slice(-2) || '**';
  return `+${dial} *** ** ${tail}`;
}

function buildInlineQrSvg(code: string, url: string): string {
  // Deterministic 21x21 pseudo-QR pattern for offline local display
  let hash = 2166136261;
  const seed = `${code}|${url}`;
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const size = 21;
  const cells: string[] = [];
  const isFinder = (r: number, c: number) =>
    (r < 7 && c < 7) || (r < 7 && c >= size - 7) || (r >= size - 7 && c < 7);
  const finderBit = (r: number, c: number) => {
    const lr = r < 7 ? r : r - (size - 7);
    const lc = c < 7 ? c : c - (size - 7);
    return lr === 0 || lr === 6 || lc === 0 || lc === 6 || (lr >= 2 && lr <= 4 && lc >= 2 && lc <= 4);
  };
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      let dark = false;
      if (isFinder(r, c)) {
        dark = finderBit(r, c);
      } else {
        hash ^= (r * 31 + c * 17) & 0xff;
        hash = Math.imul(hash, 16777619);
        dark = (hash & 1) === 1;
      }
      if (dark) cells.push(`<rect x="${c + 2}" y="${r + 2}" width="1" height="1"/>`);
    }
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size + 4} ${size + 4}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#ffffff"/><g fill="#0f172a">${cells.join('')}</g></svg>`;
  return `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`;
}

export class MockState {
  private readonly now: () => Date;
  private readonly config: MockStateConfig;
  private readonly seedMode: 'default' | 'empty';
  private proxyDisabled: boolean;
  private readonly days = new Map<string, MockSlot[]>();
  private readonly holds = new Map<string, ActiveHold>();
  private readonly flashes = new Map<string, { flash: ActiveFlash; timer?: ReturnType<typeof setTimeout> }>();
  private readonly bookings: ConfirmedBooking[] = [];
  private readonly csrfTokens = new Set<string>();
  private bookingCounter = 0;

  constructor(opts: MockStateOptions = {}) {
    this.now = opts.now ?? (() => new Date());
    this.seedMode = opts.seed ?? 'default';
    this.proxyDisabled = Boolean(opts.proxyDisabled);
    this.config = {
      daysCount: 4,
      defaultCapacity: opts.defaultCapacity ?? 10,
      holdSeconds: opts.holdSeconds ?? 360,
      fixedOtp: opts.fixedOtp ?? '123456',
      otpMode: opts.otpMode ?? 'fixed',
      resendCooldownSeconds: opts.resendCooldownSeconds ?? 60,
      validationEnabled: opts.validationEnabled ?? true,
      dataSource: this.proxyDisabled ? 'mock' : (opts.dataSource ?? 'mock'),
      faultMode: opts.faultMode ?? 'none',
      faultDelayMs: opts.faultDelayMs ?? 0,
      baseUrl: (opts.baseUrl ?? 'http://localhost:8787').replace(/\/+$/, ''),
    };
    this.syncWindow();
  }

  getConfig(): MockStateConfig {
    return { ...this.config };
  }

  disableProxy(): void {
    this.proxyDisabled = true;
    this.config.dataSource = 'mock';
  }

  updateConfig(
    patch: Partial<
      Pick<
        MockStateConfig,
        | 'holdSeconds'
        | 'fixedOtp'
        | 'otpMode'
        | 'validationEnabled'
        | 'dataSource'
        | 'faultMode'
        | 'faultDelayMs'
        | 'resendCooldownSeconds'
      >
    >,
  ): MockStateConfig {
    if (patch.holdSeconds !== undefined) {
      if (!Number.isInteger(patch.holdSeconds) || patch.holdSeconds < 5 || patch.holdSeconds > 86400) {
        throw new Error('holdSeconds: очікується ціле число 5–86400.');
      }
    }
    if (patch.fixedOtp !== undefined) {
      if (typeof patch.fixedOtp !== 'string' || !/^\d{4,8}$/.test(patch.fixedOtp.trim())) {
        throw new Error('fixedOtp: очікується 4–8 цифр.');
      }
    }
    if (patch.otpMode !== undefined && patch.otpMode !== 'fixed' && patch.otpMode !== 'random') {
      throw new Error('otpMode: очікується fixed або random.');
    }
    if (patch.validationEnabled !== undefined && typeof patch.validationEnabled !== 'boolean') {
      throw new Error('validationEnabled: очікується boolean.');
    }
    if (patch.dataSource !== undefined && patch.dataSource !== 'mock' && patch.dataSource !== 'proxy') {
      throw new Error('dataSource: очікується mock або proxy.');
    }
    if (patch.dataSource === 'proxy' && this.proxyDisabled) {
      throw new Error('dataSource: proxy mode is disabled.');
    }
    if (
      patch.faultMode !== undefined &&
      patch.faultMode !== 'none' &&
      patch.faultMode !== 'http_429' &&
      patch.faultMode !== 'http_503' &&
      patch.faultMode !== 'html_response' &&
      patch.faultMode !== 'delay'
    ) {
      throw new Error('faultMode: некоректне значення.');
    }
    if (patch.faultDelayMs !== undefined) {
      if (!Number.isInteger(patch.faultDelayMs) || patch.faultDelayMs < 0 || patch.faultDelayMs > 30000) {
        throw new Error('faultDelayMs: очікується ціле число 0–30000.');
      }
    }
    if (patch.resendCooldownSeconds !== undefined) {
      if (!Number.isInteger(patch.resendCooldownSeconds) || patch.resendCooldownSeconds < 0 || patch.resendCooldownSeconds > 600) {
        throw new Error('resendCooldownSeconds: очікується ціле число 0–600.');
      }
    }

    if (patch.holdSeconds !== undefined) this.config.holdSeconds = patch.holdSeconds;
    if (patch.fixedOtp !== undefined) this.config.fixedOtp = patch.fixedOtp.trim();
    if (patch.otpMode !== undefined) this.config.otpMode = patch.otpMode;
    if (patch.validationEnabled !== undefined) this.config.validationEnabled = patch.validationEnabled;
    if (patch.dataSource !== undefined) this.config.dataSource = patch.dataSource;
    if (patch.faultMode !== undefined) this.config.faultMode = patch.faultMode;
    if (patch.faultDelayMs !== undefined) this.config.faultDelayMs = patch.faultDelayMs;
    if (patch.resendCooldownSeconds !== undefined) this.config.resendCooldownSeconds = patch.resendCooldownSeconds;

    return this.getConfig();
  }

  getWindowDates(): string[] {
    return fallbackDates(this.config.daysCount, [], this.now());
  }

  getPastCutoffMinutes(date: string): number {
    const now = this.now();
    const today = istanbulDate(now);
    if (date < today) return 1440;
    if (date === today) return istanbulClockMinutes(now);
    return -1;
  }

  isSlotPast(date: string, baslangicDakika: number): boolean {
    return baslangicDakika <= this.getPastCutoffMinutes(date);
  }

  private createEmptyDay(): MockSlot[] {
    return Array.from({ length: SLOTS_PER_DAY }, (_, idx) => {
      const startMin = idx * SLOT_MINUTES;
      return {
        baslangicDakika: startMin,
        baslangic: formatMinutes(startMin, false),
        bitis: formatMinutes(startMin + SLOT_MINUTES, true),
        kapasite: this.config.defaultCapacity,
        kalan: 0,
        acik: false,
        kapali: false,
      };
    });
  }

  private createSeededDay(date: string, dayIndex: number): MockSlot[] {
    const slots = this.createEmptyDay();
    if (this.seedMode === 'empty') return slots;

    if (dayIndex === 0) {
      const floor = istanbulClockMinutes(this.now());
      const openOffsets = [1, 2, 4, 6, 9];
      const openCounts = [2, 5, 1, 4, 2];
      let placed = 0;
      for (let i = 0; i < slots.length && placed < openOffsets.length; i++) {
        if (slots[i].baslangicDakika > floor && i % 3 === 1) {
          const kalan = openCounts[placed % openCounts.length];
          slots[i].kalan = kalan;
          slots[i].acik = true;
          placed++;
        }
      }
      return slots;
    }

    // Days 1..3: deterministic realistic distribution with guaranteed open slots (including 15:00 and 18:00)
    const daySeed: Record<number, number> =
      dayIndex === 1
        ? {
            540: 2, // 09:00–09:30 (low)
            600: 5, // 10:00–10:30 (plenty)
            720: 1, // 12:00–12:30 (low)
            900: 4, // 15:00–15:30 (plenty)
            960: 2, // 16:00–16:30 (low)
            1080: 6, // 18:00–18:30 (plenty)
            1140: 3, // 19:00–19:30 (low)
            1260: 5, // 21:00–21:30 (plenty)
          }
        : dayIndex === 2
          ? {
              480: 3,
              630: 6,
              840: 2,
              930: 7,
              1050: 1,
              1200: 4,
            }
          : {
              510: 4,
              750: 2,
              990: 5,
              1170: 3,
            };

    for (const slot of slots) {
      const kalan = daySeed[slot.baslangicDakika];
      if (kalan && kalan > 0) {
        slot.kalan = Math.min(kalan, slot.kapasite);
        slot.acik = true;
        slot.kapali = false;
      }
    }
    void date;
    return slots;
  }

  private syncWindow(): string[] {
    const window = this.getWindowDates();
    const validSet = new Set(window);
    for (const existing of this.days.keys()) {
      if (!validSet.has(existing)) {
        this.days.delete(existing);
      }
    }
    window.forEach((date, idx) => {
      if (!this.days.has(date)) {
        this.days.set(date, this.createSeededDay(date, idx));
      }
    });
    return window;
  }

  releaseExpiredHolds(): number {
    const nowMs = this.now().valueOf();
    let released = 0;
    for (const [otpId, hold] of this.holds.entries()) {
      if (nowMs >= hold.expiresAt) {
        this.holds.delete(otpId);
        if (!hold.external) {
          const daySlots = this.days.get(hold.gun);
          const slot = daySlots?.find((s) => s.baslangicDakika === hold.dilimBaslangicDakika);
          if (slot && !slot.kapali) {
            slot.kalan = Math.min(slot.kapasite, slot.kalan + 1);
            if (slot.kalan > 0) slot.acik = true;
          }
        }
        released++;
      }
    }
    return released;
  }

  private clearFlashForSlot(date: string, baslangicDakika: number): void {
    const key = `${date}|${baslangicDakika}`;
    const entry = this.flashes.get(key);
    if (entry) {
      if (entry.timer) clearTimeout(entry.timer);
      this.flashes.delete(key);
    }
  }

  private clearFlashesForDate(date: string): void {
    for (const [key, entry] of this.flashes.entries()) {
      if (entry.flash.date === date) {
        if (entry.timer) clearTimeout(entry.timer);
        this.flashes.delete(key);
      }
    }
  }

  expireFlashes(): number {
    const nowMs = this.now().valueOf();
    let expired = 0;
    for (const [key, entry] of this.flashes.entries()) {
      if (nowMs >= entry.flash.expiresAt) {
        if (entry.timer) clearTimeout(entry.timer);
        this.flashes.delete(key);
        const daySlots = this.days.get(entry.flash.date);
        const slot = daySlots?.find((s) => s.baslangicDakika === entry.flash.baslangicDakika);
        if (slot) {
          slot.kalan = entry.flash.previous.kalan;
          slot.acik = entry.flash.previous.acik;
          slot.kapali = entry.flash.previous.kapali;
        }
        expired++;
      }
    }
    return expired;
  }

  flashSlot(date: string, baslangicDakika: number, durationSec: number, kalan = 2): ActiveFlash {
    this.expireFlashes();
    const window = this.syncWindow();
    if (!window.includes(date)) {
      throw new Error(`Дата ${date} поза активним вікном.`);
    }
    if (this.isSlotPast(date, baslangicDakika)) {
      throw new Error('Неможливо запустити спалах для слота, час якого вже минув.');
    }
    if (!Number.isInteger(durationSec) || durationSec < 1 || durationSec > 600) {
      throw new Error('durationSec: очікується ціле число 1–600.');
    }
    const daySlots = this.days.get(date);
    const slot = daySlots?.find((s) => s.baslangicDakika === baslangicDakika);
    if (!slot) {
      throw new Error(`Слот ${baslangicDakika} не знайдено для ${date}.`);
    }
    if (!Number.isInteger(kalan) || kalan < 1 || kalan > slot.kapasite) {
      throw new Error(`kalan: очікується ціле число 1–${slot.kapasite}.`);
    }

    const key = `${date}|${baslangicDakika}`;
    const existing = this.flashes.get(key);
    const previous = existing
      ? existing.flash.previous
      : { kalan: slot.kalan, acik: slot.acik, kapali: slot.kapali };
    if (existing?.timer) clearTimeout(existing.timer);

    const startedAt = this.now().valueOf();
    const expiresAt = startedAt + durationSec * 1000;
    const flash: ActiveFlash = {
      id: randomUUID(),
      date,
      baslangicDakika,
      saat: `${slot.baslangic}–${slot.bitis}`,
      kalan,
      startedAt,
      expiresAt,
      previous,
    };

    slot.kalan = kalan;
    slot.acik = true;
    slot.kapali = false;

    const timer = setTimeout(() => {
      this.expireFlashes();
    }, durationSec * 1000);
    timer.unref();

    this.flashes.set(key, { flash, timer });
    return { ...flash, previous: { ...flash.previous } };
  }

  getActiveFlashes(): ActiveFlash[] {
    this.expireFlashes();
    return [...this.flashes.values()].map((entry) => ({
      ...entry.flash,
      previous: { ...entry.flash.previous },
    }));
  }

  dispose(): void {
    for (const entry of this.flashes.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    this.flashes.clear();
  }

  getAvailability(date: string): AvailabilityResponse {
    this.expireFlashes();
    this.releaseExpiredHolds();
    const window = this.syncWindow();
    const now = this.now();
    const sunucuZamani = formatIsoIstanbul(now);

    if (!window.includes(date)) {
      const closedSlots = this.createEmptyDay();
      const gunKapasite = closedSlots.reduce((sum, s) => sum + s.kapasite, 0);
      return {
        gun: date,
        dilimDakika: SLOT_MINUTES,
        gunKapasite,
        gunKalan: 0,
        gunAlinabilir: 0,
        gunKapali: true,
        sunucuZamani,
        dilimler: closedSlots,
      };
    }

    const cutoff = this.getPastCutoffMinutes(date);
    const rawSlots = this.days.get(date)!;
    const dilimler = rawSlots.map((slot) => {
      if (slot.baslangicDakika <= cutoff) {
        return { ...slot, kalan: 0, acik: false, kapali: false };
      }
      return { ...slot };
    });

    const gunKapasite = dilimler.reduce((sum, s) => sum + s.kapasite, 0);
    const gunKalan = dilimler.reduce((sum, s) => sum + s.kalan, 0);
    const gunAlinabilir = dilimler.reduce(
      (sum, s) => sum + (s.kalan > 0 && s.acik && !s.kapali ? s.kalan : 0),
      0,
    );

    return {
      gun: date,
      dilimDakika: SLOT_MINUTES,
      gunKapasite,
      gunKalan,
      gunAlinabilir,
      gunKapali: false,
      sunucuZamani,
      dilimler,
    };
  }

  setSlot(
    date: string,
    baslangicDakika: number,
    patch: Partial<Pick<MockSlot, 'kalan' | 'acik' | 'kapali' | 'kapasite'>>,
  ): MockSlot | undefined {
    this.syncWindow();
    if (this.isSlotPast(date, baslangicDakika)) return undefined;
    const slots = this.days.get(date);
    const slot = slots?.find((s) => s.baslangicDakika === baslangicDakika);
    if (!slot) return undefined;

    this.clearFlashForSlot(date, baslangicDakika);

    if (patch.kapasite !== undefined && patch.kapasite >= 0) {
      slot.kapasite = patch.kapasite;
    }
    if (patch.kapali !== undefined) {
      slot.kapali = patch.kapali;
    }
    if (patch.kalan !== undefined) {
      slot.kalan = Math.max(0, Math.min(slot.kapasite, patch.kalan));
      if (patch.acik === undefined) {
        slot.acik = slot.kalan > 0 && !slot.kapali;
      }
    }
    if (patch.acik !== undefined) {
      slot.acik = patch.acik;
    }
    if (patch.kapali === true && patch.kalan === undefined && patch.acik === undefined) {
      slot.kalan = 0;
      slot.acik = false;
    }
    return { ...slot };
  }

  applyDayPreset(
    date: string,
    opts: {
      action: DayPresetAction;
      count?: number;
      baslangicDakika?: number;
      durationSec?: number;
      kalan?: number;
    },
  ): { availability: AvailabilityResponse; flash?: ActiveFlash } {
    const window = this.syncWindow();
    const dayIndex = window.indexOf(date);
    if (dayIndex === -1) {
      throw new Error(`Дата ${date} поза активним вікном.`);
    }

    if (opts.action === 'flash_slot') {
      const dakika = opts.baslangicDakika ?? 900;
      const durationSec = opts.durationSec ?? 5;
      const kalan = opts.kalan ?? 2;
      const flash = this.flashSlot(date, dakika, durationSec, kalan);
      return { availability: this.getAvailability(date), flash };
    }

    this.clearFlashesForDate(date);

    if (opts.action === 'fill_all') {
      const slots = this.days.get(date)!;
      for (const slot of slots) {
        slot.kalan = 0;
        slot.acik = false;
        slot.kapali = false;
      }
      return { availability: this.getAvailability(date) };
    }

    if (opts.action === 'reset') {
      this.days.set(date, this.createSeededDay(date, dayIndex));
      return { availability: this.getAvailability(date) };
    }

    if (opts.action === 'random_open') {
      const count = opts.count ?? 3;
      if (!Number.isInteger(count) || count < 1 || count > SLOTS_PER_DAY) {
        throw new Error(`count: очікується ціле число 1–${SLOTS_PER_DAY}.`);
      }
      const now = this.now();
      const today = istanbulDate(now);
      const floor = date === today ? istanbulClockMinutes(now) : -1;
      const slots = this.createEmptyDay();
      const eligible = slots.filter((s) => s.baslangicDakika > floor);
      for (let i = eligible.length - 1; i > 0; i--) {
        const j = randomInt(0, i + 1);
        [eligible[i], eligible[j]] = [eligible[j], eligible[i]];
      }
      const chosen = eligible.slice(0, Math.min(count, eligible.length));
      for (const slot of chosen) {
        slot.kalan = Math.min(slot.kapasite, randomInt(1, 6));
        slot.acik = true;
        slot.kapali = false;
      }
      this.days.set(date, slots);
      return { availability: this.getAvailability(date) };
    }

    throw new Error(`Невідома дія пресету: ${String(opts.action)}`);
  }

  applySnapshot(snapshots: Map<string, AvailabilityResponse>): { updatedDates: string[] } {
    this.syncWindow();
    const updatedDates: string[] = [];
    for (const [date, avail] of snapshots.entries()) {
      if (!this.days.has(date)) continue;
      this.clearFlashesForDate(date);
      this.days.set(
        date,
        avail.dilimler.map((s) => ({ ...s })),
      );
      updatedDates.push(date);
    }
    return { updatedDates };
  }

  countExternalHoldsForSlot(gun: string, baslangicDakika: number): number {
    this.releaseExpiredHolds();
    let count = 0;
    for (const hold of this.holds.values()) {
      if (hold.external && hold.gun === gun && hold.dilimBaslangicDakika === baslangicDakika) {
        count += 1;
      }
    }
    return count;
  }

  issueCsrfToken(): string {
    const token = randomBytes(24).toString('hex');
    if (this.csrfTokens.size >= MAX_CSRF_TOKENS) {
      const oldest = this.csrfTokens.values().next().value;
      if (oldest) this.csrfTokens.delete(oldest);
    }
    this.csrfTokens.add(token);
    return token;
  }

  verifyCsrfToken(token: string | undefined): boolean {
    return typeof token === 'string' && this.csrfTokens.has(token);
  }

  private errorResponse(
    status: number,
    hata: string,
    ayrinti: string,
    extra: { alan?: string; tekrarKalanSaniye?: number } = {},
  ): HandlerResult<never> {
    return {
      ok: false,
      status,
      hata,
      ayrinti,
      ...extra,
      sunucuZamani: formatIsoIstanbul(this.now()),
    };
  }

  startHold(
    payload: StartHoldPayload,
    opts: { externalSlot?: MockSlot } = {},
  ): HandlerResult<{
    otpId: string;
    maskeliTelefon: string;
    tutmaBitis: string;
    tutmaKalanSaniye: number;
    tekrarGonderim: boolean;
    tekrarKalanSaniye: number;
    sunucuZamani: string;
  }> {
    this.expireFlashes();
    this.releaseExpiredHolds();
    const window = this.syncWindow();
    const now = this.now();
    const gun = typeof payload.gun === 'string' ? payload.gun.trim() : '';
    const dakika =
      typeof payload.dilimBaslangicDakika === 'number'
        ? payload.dilimBaslangicDakika
        : Number(payload.dilimBaslangicDakika);

    if (!validDate(gun) || !window.includes(gun)) {
      return this.errorResponse(400, 'invalid_date', 'Обрана дата недоступна для запису.');
    }
    if (!Number.isInteger(dakika) || dakika < 0 || dakika >= 1440 || dakika % SLOT_MINUTES !== 0) {
      return this.errorResponse(400, 'invalid_slot', 'Оберіть коректний часовий інтервал.');
    }
    if (this.isSlotPast(gun, dakika)) {
      return this.errorResponse(409, 'slot_expired', 'Обраний часовий інтервал уже минув.');
    }

    const cekiciPlaka =
      typeof payload.cekiciPlaka === 'string' ? payload.cekiciPlaka.trim().toUpperCase() : '';
    const dorseYok = Boolean(payload.dorseYok);
    const dorsePlaka = dorseYok
      ? ''
      : typeof payload.dorsePlaka === 'string'
        ? payload.dorsePlaka.trim().toUpperCase()
        : '';
    const yuklu = typeof payload.yuklu === 'boolean' ? payload.yuklu : true;
    const belgeTuruId = typeof payload.belgeTuruId === 'string' ? payload.belgeTuruId.trim() : '';
    const mrn = typeof payload.mrn === 'string' ? payload.mrn.trim().toUpperCase() : '';
    const kategoriId = typeof payload.kategoriId === 'string' ? payload.kategoriId.trim() : '';
    const uyrukId = typeof payload.uyrukId === 'string' ? payload.uyrukId.trim() : '';
    const ulke = typeof payload.ulke === 'string' ? payload.ulke.trim().toUpperCase() : 'UA';
    const rawTelefon = typeof payload.telefon === 'string' ? payload.telefon.trim() : '';
    const uyarilarOnaylandi = payload.uyarilarOnaylandi === true;
    const kanal = typeof payload.kanal === 'string' ? payload.kanal.trim() : 'whatsapp';

    let nationalPhone = rawTelefon.replace(/\D/g, '');
    const countryMeta = options.inCountry.find((c) => c.value === ulke);

    if (this.config.validationEnabled) {
      if (!cekiciPlaka || cekiciPlaka.length > 20) {
        return this.errorResponse(400, 'validation_error', 'Введіть коректний номер тягача.', { alan: 'inCekici' });
      }
      if (!dorseYok && (!dorsePlaka || dorsePlaka.length > 20)) {
        return this.errorResponse(400, 'validation_error', 'Введіть номер причепа або відмітьте відсутність.', { alan: 'inDorse' });
      }
      if (typeof payload.yuklu !== 'boolean') {
        return this.errorResponse(400, 'validation_error', 'Оберіть наявність вантажу.', { alan: 'yukVar' });
      }
      if (yuklu) {
        if (!options.inBelgeTuru.some((b) => b.value === belgeTuruId)) {
          return this.errorResponse(400, 'validation_error', 'Оберіть тип супровідного документа.', { alan: 'inBelgeTuru' });
        }
        if (belgeTuruId === '1' && (!mrn || mrn.length > 30)) {
          return this.errorResponse(400, 'validation_error', 'Введіть номер MRN для транзитної декларації T1.', { alan: 'inMrn' });
        }
        if (belgeTuruId === '2' && (!mrn || !/\d/.test(mrn) || mrn.length > 30)) {
          return this.errorResponse(400, 'validation_error', 'Введіть номер книжки ATA / МДП (мінімум 1 цифра).', { alan: 'inMrn' });
        }
      }
      if (!options.inKategori.some((k) => k.value === kategoriId)) {
        return this.errorResponse(400, 'validation_error', 'Оберіть категорію транспортного засобу.', { alan: 'inKategori' });
      }
      if (uyrukId && !options.inUyruk.some((u) => u.value === uyrukId)) {
        return this.errorResponse(400, 'validation_error', 'Некоректне значення громадянства.', { alan: 'inUyruk' });
      }
      if (!countryMeta) {
        return this.errorResponse(400, 'validation_error', 'Оберіть країну номера телефону.', { alan: 'inCountry' });
      }
      const parsedPhone = parsePhoneNumberFromString(rawTelefon, {
        defaultCountry: ulke as CountryCode,
        extract: false,
      });
      if (!parsedPhone?.isValid() || parsedPhone.country !== ulke || parsedPhone.ext) {
        return this.errorResponse(400, 'validation_error', 'Номер телефону не відповідає обраній країні.', { alan: 'inPhone' });
      }
      nationalPhone = String(parsedPhone.nationalNumber);
    }

    if (!uyarilarOnaylandi) {
      return this.errorResponse(400, 'validation_error', 'Потрібно погодитися з правилами TIR-парку.', { alan: 'inUyari' });
    }

    let slot: MockSlot | undefined;
    const isExternal = Boolean(opts.externalSlot);
    if (opts.externalSlot) {
      const ext = opts.externalSlot;
      const used = this.countExternalHoldsForSlot(gun, dakika);
      const effectiveKalan = Math.max(0, ext.kalan - used);
      if (effectiveKalan <= 0 || !ext.acik || ext.kapali) {
        return this.errorResponse(409, 'slot_full', 'Обраний часовий інтервал уже зайнятий.');
      }
      slot = ext;
    } else {
      const daySlots = this.days.get(gun);
      slot = daySlots?.find((s) => s.baslangicDakika === dakika);
      if (!slot || slot.kalan <= 0 || !slot.acik || slot.kapali) {
        return this.errorResponse(409, 'slot_full', 'Обраний часовий інтервал уже зайнятий.');
      }
      slot.kalan -= 1;
      if (slot.kalan === 0) slot.acik = false;
    }

    const nowMs = now.valueOf();
    const expiresAt = nowMs + this.config.holdSeconds * 1000;
    const resendAvailableAt = nowMs + this.config.resendCooldownSeconds * 1000;
    const dial = countryMeta?.dial ?? '380';
    const maskeliTelefon = maskPhoneDisplay(dial, nationalPhone);
    const otpId = randomUUID();
    const otpCode =
      this.config.otpMode === 'random'
        ? String(randomInt(100000, 1000000))
        : this.config.fixedOtp;

    this.holds.set(otpId, {
      otpId,
      gun,
      dilimBaslangicDakika: dakika,
      saat: `${slot.baslangic}–${slot.bitis}`,
      cekiciPlaka: cekiciPlaka || 'TEST01',
      dorsePlaka,
      dorseYok,
      yuklu,
      belgeTuruId,
      mrn,
      kategoriId: kategoriId || '5',
      uyrukId,
      ulke,
      telefon: nationalPhone,
      maskeliTelefon,
      kanal,
      otpCode,
      createdAt: nowMs,
      expiresAt,
      resendAvailableAt,
      attempts: 0,
      external: isExternal,
    });

    return {
      ok: true,
      otpId,
      maskeliTelefon,
      tutmaBitis: formatIsoIstanbul(new Date(expiresAt)),
      tutmaKalanSaniye: this.config.holdSeconds,
      tekrarGonderim: true,
      tekrarKalanSaniye: this.config.resendCooldownSeconds,
      sunucuZamani: formatIsoIstanbul(now),
    };
  }

  resendOtp(
    otpId: string,
  ): HandlerResult<{
    tekrarKalanSaniye: number;
    tutmaKalanSaniye: number;
    sunucuZamani: string;
  }> {
    this.releaseExpiredHolds();
    const hold = this.holds.get(otpId);
    if (!hold) {
      return this.errorResponse(410, 'otp_expired', 'Час вийшов. Утримання слота завершилося.');
    }
    const now = this.now();
    const nowMs = now.valueOf();
    if (nowMs < hold.resendAvailableAt) {
      const waitSec = Math.max(1, Math.ceil((hold.resendAvailableAt - nowMs) / 1000));
      return this.errorResponse(400, 'resend_wait', `Повторне надсилання доступне через ${waitSec} с.`, {
        tekrarKalanSaniye: waitSec,
      });
    }
    hold.resendAvailableAt = nowMs + this.config.resendCooldownSeconds * 1000;
    const tutmaKalanSaniye = Math.max(1, Math.ceil((hold.expiresAt - nowMs) / 1000));
    return {
      ok: true,
      tekrarKalanSaniye: this.config.resendCooldownSeconds,
      tutmaKalanSaniye,
      sunucuZamani: formatIsoIstanbul(now),
    };
  }

  verifyOtp(
    otpId: string,
    rawCode: string,
  ): HandlerResult<{
    sunucuZamani: string;
    qr: string;
    randevu: ConfirmedBooking;
  }> {
    this.releaseExpiredHolds();
    const hold = this.holds.get(otpId);
    if (!hold) {
      return this.errorResponse(410, 'otp_expired', 'Час вийшов. Утримання слота завершилося.');
    }
    const code = normalizeOtpDigits(rawCode);
    if (!code || code !== hold.otpCode) {
      hold.attempts += 1;
      return this.errorResponse(400, 'otp_invalid', 'Невірний код підтвердження. Перевірте код і спробуйте ще раз.');
    }

    this.holds.delete(otpId);
    const now = this.now();
    this.bookingCounter += 1;
    const compactDate = hold.gun.replaceAll('-', '');
    const kod = `HB-${compactDate}-${String(this.bookingCounter).padStart(4, '0')}`;
    const pencere = `${formatMinutes(hold.dilimBaslangicDakika - 60, false)}–${formatMinutes(
      hold.dilimBaslangicDakika + SLOT_MINUTES + 180,
      false,
    )}`;
    const kategoriLabel =
      options.inKategori.find((k) => k.value === hold.kategoriId)?.label ?? hold.kategoriId;
    const qrAdresi = `${this.config.baseUrl}/randevu/al?park=hamzabeyli&lang=uk&kod=${encodeURIComponent(kod)}`;
    const qr = buildInlineQrSvg(kod, qrAdresi);

    const randevu: ConfirmedBooking = {
      kod,
      siteAdi: 'Hamzabeyli',
      tarih: hold.gun,
      dilimBaslangicDakika: hold.dilimBaslangicDakika,
      saat: hold.saat,
      pencere,
      cekiciPlaka: hold.cekiciPlaka,
      dorsePlaka: hold.dorseYok ? '—' : hold.dorsePlaka,
      yuklu: hold.yuklu,
      mrn: hold.yuklu ? hold.mrn : '—',
      kategori: kategoriLabel,
      maskeliTelefon: hold.maskeliTelefon,
      qrAdresi,
      createdAt: now.valueOf(),
    };
    this.bookings.unshift(randevu);

    return {
      ok: true,
      sunucuZamani: formatIsoIstanbul(now),
      qr,
      randevu,
    };
  }

  getActiveHolds(): ActiveHold[] {
    this.releaseExpiredHolds();
    return [...this.holds.values()].map((h) => ({ ...h }));
  }

  releaseHold(otpId: string): boolean {
    this.releaseExpiredHolds();
    const hold = this.holds.get(otpId);
    if (!hold) return false;
    this.holds.delete(otpId);
    if (!hold.external) {
      const daySlots = this.days.get(hold.gun);
      const slot = daySlots?.find((s) => s.baslangicDakika === hold.dilimBaslangicDakika);
      if (slot && !slot.kapali) {
        slot.kalan = Math.min(slot.kapasite, slot.kalan + 1);
        if (slot.kalan > 0) slot.acik = true;
      }
    }
    return true;
  }

  getBookings(): ConfirmedBooking[] {
    return this.bookings.map((b) => ({ ...b }));
  }

  clearBookings(): number {
    const count = this.bookings.length;
    this.bookings.length = 0;
    return count;
  }
}
