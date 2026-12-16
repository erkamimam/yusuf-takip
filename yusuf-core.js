(function (global) {
  "use strict";

  const LEGACY_STORAGE_KEY = "yusuf_takip_v2";
  const BACKUP_STORAGE_KEY = "yusuf_state_backup";
  const CANONICAL_KEY = "yusuf_takip_state_v3";
  const DB_CFG_KEY = "yusuf_supabase_cfg_v1";
  const BIRTH_DATE_ISO = "2026-07-21";

  const DIRTY_KEY = "yusuf_dirty_v1";
  const VIEW_ONLY_KEY = "yusuf_view_only_v1";
  const DAY_MS = 86400000;

  let isSavingLock = false;
  let storageOk = true;

  // Bicimlendiriciler pahali oldugu icin bir kez olusturulur
  const trDateFmt = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Istanbul" });
  const trTimeFmt = new Intl.DateTimeFormat("tr-TR", {
    timeZone: "Europe/Istanbul",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  });

  function getTrDateKey(input) {
    const dt = input ? new Date(input) : new Date();
    return trDateFmt.format(Number.isNaN(dt.getTime()) ? new Date() : dt);
  }

  function getTrTimeStr(input) {
    return trTimeFmt.format(input ? new Date(input) : new Date());
  }

  function tsFromClock(dateKey, hhmm) {
    return Date.parse(`${dateKey}T${hhmm}:00+03:00`);
  }

  // Elle girilen saat araligini gercek zamana cevirir. Bitis gelecekte kaliyorsa
  // aralik dune aittir; baslangic bitisten buyukse gece yarisini asmistir.
  function resolvePastRange(startClock, endClock, nowTs) {
    const now = nowTs || Date.now();
    let endTs = tsFromClock(getTrDateKey(now), endClock);
    if (endTs > now + 60000) endTs -= DAY_MS;
    let startTs = tsFromClock(getTrDateKey(endTs), startClock);
    if (startTs > endTs) startTs -= DAY_MS;
    return { startTs, endTs, durationMin: Math.round((endTs - startTs) / 60000) };
  }

  function parseClockToMin(hhmm) {
    if (!hhmm || !/^\d{1,2}:\d{2}/.test(String(hhmm))) return null;
    const [h, m] = String(hhmm).split(":").map(Number);
    if (Number.isNaN(h) || Number.isNaN(m)) return null;
    return h * 60 + m;
  }

  function formatMinToClock(totalMin) {
    const norm = ((Math.round(totalMin) % 1440) + 1440) % 1440;
    return `${String(Math.floor(norm / 60)).padStart(2, "0")}:${String(norm % 60).padStart(2, "0")}`;
  }

  function shiftDateKey(dateKey, deltaDays) {
    const [y, m, d] = dateKey.split("-").map(Number);
    const dt = new Date(y, m - 1, d + Number(deltaDays || 0));
    return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
  }

  function calcAgeText(refDateKey) {
    const target = refDateKey || getTrDateKey();
    const [by, bm, bd] = (getBabyBirthDate() || BIRTH_DATE_ISO).split("-").map(Number);
    const [ty, tm, td] = target.split("-").map(Number);
    let months = (ty - by) * 12 + (tm - bm);
    let days = td - bd;
    if (days < 0) {
      months -= 1;
      const prevMonthDays = new Date(ty, tm - 1, 0).getDate();
      days += prevMonthDays;
    }
    if (months < 0) return "0 günlük";
    return `${months} ay ${days} günlük`;
  }

  // v127 ve oncesinde hatali kaydedilmis kayitlari, icindeki dogru bilgiden onarir
  function repairLegacyLog(raw) {
    const createdTs = Number(raw.id) > 1700000000000 ? Number(raw.id) : 0;
    const detail = String(raw.detail || "");

    if (raw.type === "sleep") {
      // Elle girilen uyku: baslangic yerine bitis saati yazilmisti
      const m = detail.match(/^(\d{2}:\d{2}) – (\d{2}:\d{2}) \((\d+) dk\)$/);
      if (m && raw.wakeTimestamp && m[1] !== m[2] && raw.time === m[2]) {
        let endTs = Number(raw.wakeTimestamp);
        if (createdTs && endTs > createdTs + 5 * 60000) endTs -= DAY_MS;
        const ts = endTs - Number(m[3]) * 60000;
        const date = getTrDateKey(ts);
        return { ...raw, time: m[1], endTime: m[2], date, dateKey: date, ts, endTs, wakeTimestamp: endTs, durationMin: Number(m[3]) };
      }
      // Panelden bitirilen sayac: gercek baslangic ts alaninda duruyor
      if (/^\d+ dk sürdü$/.test(detail) && raw.ts && raw.endTs && raw.time !== getTrTimeStr(Number(raw.ts))) {
        const date = getTrDateKey(Number(raw.ts));
        return { ...raw, time: getTrTimeStr(Number(raw.ts)), endTime: getTrTimeStr(Number(raw.endTs)), date, dateKey: date };
      }
    }

    if (raw.type === "tummy" && createdTs && raw.title === "Karın Üstü" &&
        Number(raw.durationMin) > 0 && detail === `${raw.durationMin} dk` && raw.time === getTrTimeStr(createdTs)) {
      const ts = createdTs - Number(raw.durationMin) * 60000;
      const date = getTrDateKey(ts);
      return { ...raw, time: getTrTimeStr(ts), endTime: getTrTimeStr(createdTs), date, dateKey: date, ts, endTs: createdTs };
    }

    if (raw.type === "feeding" && createdTs) {
      // Biberon kaydi: sabit 10 dk emzirme sayiliyor, ml yalnizca metinde duruyordu
      const ml = detail.match(/^(\d+) ml$/);
      if (!raw.feedKind && Number(raw.durationMin) === 10 && (ml || detail === "Kaydedildi") && !/^Emzirme/.test(raw.title || "")) {
        return { ...raw, feedKind: "bottle", ml: ml ? Number(ml[1]) : undefined, durationMin: undefined, endTime: undefined, endTs: undefined };
      }
      // Gece yarisindan sonra girilen dunku emzirme bugune yazilmisti
      const start = raw.ts || (raw.date && raw.time ? tsFromClock(raw.date, raw.time) : 0);
      if (/\(Manuel\)$/.test(detail) && Number(start) > createdTs + 5 * 60000) {
        const ts = Number(start) - DAY_MS;
        const date = getTrDateKey(ts);
        return { ...raw, ts, endTs: undefined, date, dateKey: date };
      }
    }

    if (raw.type === "diaper" && raw.dirty === undefined && /^Bez: (Kakalı|Karışık)$/.test(raw.title || "")) {
      return { ...raw, dirty: true };
    }
    return raw;
  }

  function normalizeLog(input) {
    if (!input || typeof input !== "object") return null;
    const raw = repairLegacyLog(input);
    const date = raw.date || raw.dateKey || (raw.ts ? getTrDateKey(raw.ts) : getTrDateKey());
    const time = (raw.time && /^\d{1,2}:\d{2}/.test(raw.time)) ? raw.time.slice(0, 5) : (raw.ts ? getTrTimeStr(raw.ts) : "00:00");
    const ts = Number(raw.ts) || Date.parse(`${date}T${time}:00+03:00`) || Date.now();
    const durationMin = Math.max(0, Number(raw.durationMin || 0));

    let endTime = raw.endTime && /^\d{1,2}:\d{2}/.test(raw.endTime) ? raw.endTime.slice(0, 5) : null;
    let endTs = Number(raw.endTs) || null;

    if (!endTs && durationMin > 0) {
      endTs = ts + durationMin * 60000;
    }
    if (!endTime && durationMin > 0) {
      const stMin = parseClockToMin(time);
      if (stMin !== null) endTime = formatMinToClock(stMin + durationMin);
    }

    const id = String(raw.id || `log-${ts}-${raw.type || "item"}-${time}`);
    return {
      ...raw,
      id,
      date,
      dateKey: date,
      time,
      endTime: endTime || undefined,
      durationMin: durationMin || undefined,
      ts,
      endTs: endTs || undefined
    };
  }

  function mergeLogs(listA, listB, deletedIds) {
    const delSet = new Set((deletedIds || []).map(String));
    const map = new Map();
    [...(listA || []), ...(listB || [])].forEach(item => {
      const norm = normalizeLog(item);
      if (!norm || delSet.has(norm.id)) return;
      const existing = map.get(norm.id);
      if (!existing || Number(norm.updatedAt || norm.ts || 0) >= Number(existing.updatedAt || existing.ts || 0)) {
        map.set(norm.id, norm);
      }
    });
    return Array.from(map.values()).sort((a, b) => Number(a.ts || 0) - Number(b.ts || 0));
  }

  function safeParseJson(str) {
    if (!str) return null;
    try { return JSON.parse(str); } catch (_) { return null; }
  }

  function sanitizeActiveTimers(st) {
    const now = Date.now();
    const maxFutureDrift = 5 * 60 * 1000;
    if (st.activeSleepStart && Number(st.activeSleepStart) > now + maxFutureDrift) {
      st.activeSleepStart = null;
    }
    if (st.activeTummyStart && Number(st.activeTummyStart) > now + maxFutureDrift) {
      st.activeTummyStart = null;
    }
    if (st.activeFeedSession && Number(st.activeFeedSession.startedAt) > now + maxFutureDrift) {
      st.activeFeedSession = null;
      st.activeFeedStart = null;
    }
    if (st.activeFeedStart && Number(st.activeFeedStart) > now + maxFutureDrift) {
      st.activeFeedStart = null;
    }
    // Geriye donuk uyumlu activeFeedStart -> activeFeedSession migrasyonu
    if (st.activeFeedStart && !st.activeFeedSession) {
      st.activeFeedSession = {
        startedAt: Number(st.activeFeedStart),
        currentSide: st.activeFeedSide === "R" ? "R" : "L",
        segmentStart: Number(st.activeFeedStart),
        leftSec: 0,
        rightSec: 0
      };
    }
    return st;
  }

  function loadInitialState() {
    const sCanonical = safeParseJson(localStorage.getItem(CANONICAL_KEY));
    const sLegacy = safeParseJson(localStorage.getItem(LEGACY_STORAGE_KEY));
    const sBackup = safeParseJson(localStorage.getItem(BACKUP_STORAGE_KEY));

    const base = {
      logs: [],
      dailySummaries: {},
      deletedIds: [],
      milestones: Array(12).fill(false),
      growth: null,
      lastSide: "L",
      activeSleepStart: null,
      activeFeedStart: null,
      activeFeedSide: null,
      activeFeedSession: null,
      activeTummyStart: null,
      ...(sLegacy || {}),
      ...(sBackup || {}),
      ...(sCanonical || {})
    };

    const allDeleted = Array.from(new Set([
      ...((sLegacy && sLegacy.deletedIds) || []),
      ...((sBackup && sBackup.deletedIds) || []),
      ...((sCanonical && sCanonical.deletedIds) || [])
    ].map(String)));

    base.deletedIds = allDeleted;
    base.logs = mergeLogs(
      [...((sLegacy && sLegacy.logs) || []), ...((sBackup && sBackup.logs) || [])],
      (sCanonical && sCanonical.logs) || [],
      allDeleted
    );
    base.dailySummaries = {
      ...((sLegacy && sLegacy.dailySummaries) || {}),
      ...((sBackup && sBackup.dailySummaries) || {}),
      ...((sCanonical && sCanonical.dailySummaries) || {})
    };

    return sanitizeActiveTimers(base);
  }

  let currentState = loadInitialState();

  // Bulut birlestirmesinde alan bazinda "en son degistiren kazanir" icin gruplar
  const FIELD_GROUPS = {
    sleepTimer: ["activeSleepStart", "activeSleepKind"],
    feedTimer: ["activeFeedSession", "activeFeedStart", "activeFeedSide", "lastSide"],
    tummyTimer: ["activeTummyStart"],
    growth: ["growth"],
    milestones: ["milestones"],
    birthDate: ["birthDate"],
    exerciseChecks: ["exerciseChecks"]
  };
  let groupSnapshot = {};

  function snapshotGroup(st, group) {
    return JSON.stringify(FIELD_GROUPS[group].map(k => (st[k] === undefined ? null : st[k])));
  }

  function takeGroupSnapshot(st) {
    Object.keys(FIELD_GROUPS).forEach(g => { groupSnapshot[g] = snapshotGroup(st, g); });
  }

  // isLocalChange: degisiklik bu telefonda yapildiysa degisen alanlara zaman damgasi vurulur
  function persistState(st, isLocalChange) {
    const clean = sanitizeActiveTimers(st);
    clean.logs = mergeLogs(clean.logs, [], clean.deletedIds);
    if (isLocalChange) {
      clean.fieldTs = clean.fieldTs || {};
      Object.keys(FIELD_GROUPS).forEach(g => {
        if (snapshotGroup(clean, g) !== groupSnapshot[g]) clean.fieldTs[g] = Date.now();
      });
    }
    takeGroupSnapshot(clean);
    try {
      localStorage.setItem(CANONICAL_KEY, JSON.stringify(clean));
      storageOk = true;
      // Ayni verinin eski iki kopyasi hafizayi uc kat dolduruyordu
      localStorage.removeItem(LEGACY_STORAGE_KEY);
      localStorage.removeItem(BACKUP_STORAGE_KEY);
    } catch (_) {
      storageOk = false;
    }
    currentState = clean;
    return currentState;
  }

  // Ilk acilista tum anahtarlari tutarli hale getir
  persistState(currentState, false);

  const DEFAULT_SB_CFG = {
    url: "https://mgkplqxwmnvhikymvcrn.supabase.co",
    key: "sb_publishable_FkQV78ZQjJRTfTwkKsCj4w_ra33UA_J",
    table: "yusuf_state",
    rowId: "yusuf-erkam"
  };

  function getDbConfig() {
    const raw = safeParseJson(localStorage.getItem(DB_CFG_KEY)) || {};
    if (raw.disabled) return null;
    const url = String(raw.url || DEFAULT_SB_CFG.url).replace(/\/+$/, "").trim();
    const rawKey = String(raw.key || "").trim();
    const key = (rawKey && (rawKey.startsWith("eyJ") || rawKey.startsWith("sb_publishable_"))) ? rawKey : DEFAULT_SB_CFG.key;
    return {
      url,
      key,
      table: "yusuf_state",
      rowId: String(raw.rowId || DEFAULT_SB_CFG.rowId).trim()
    };
  }

  // =========================================================================
  // ESITLEME (v128): once buluttaki yenilikler alinir, sonra yerel degisiklik gonderilir
  // =========================================================================

  let dirty = localStorage.getItem(DIRTY_KEY) === "1";
  let mutationSeq = 0;
  let cloudUpdatedMs = null;
  let runningSync = null;
  let rerunSync = false;
  let autoSyncTimer = null;
  const listeners = { change: [], status: [] };

  function setDirty(val) {
    dirty = val;
    try {
      if (val) localStorage.setItem(DIRTY_KEY, "1");
      else localStorage.removeItem(DIRTY_KEY);
    } catch (_) {}
  }

  function isViewOnly() {
    return localStorage.getItem(VIEW_ONLY_KEY) === "1";
  }

  function emitStatus(msg, savedInCloud) {
    let text = msg;
    if (!storageOk && !isViewOnly()) {
      text = savedInCloud
        ? "⚠️ Telefon hafızası dolu · yalnızca bulutta"
        : "⚠️ KAYDEDİLEMEDİ · telefon hafızası dolu";
    }
    listeners.status.forEach(fn => { try { fn(text); } catch (_) {} });
    return text;
  }

  function emitChange() {
    listeners.change.forEach(fn => { try { fn(currentState); } catch (_) {} });
  }

  function newerOf(a, b) {
    return Number((b && b.updatedAt) || 0) > Number((a && a.updatedAt) || 0) ? b : a;
  }

  function mergeByKey(local, remote) {
    const out = { ...(remote || {}) };
    Object.keys(local || {}).forEach(k => {
      out[k] = out[k] ? newerOf(local[k], out[k]) : local[k];
    });
    return out;
  }

  function mergeRemote(remote) {
    if (isViewOnly()) {
      // Takip modu: ekran buluttakinin birebir aynasidir
      return { ...remote, logs: mergeLogs(remote.logs, [], remote.deletedIds) };
    }
    const local = currentState;
    const deletedIds = Array.from(new Set([...(local.deletedIds || []), ...(remote.deletedIds || [])].map(String)));
    const merged = {
      ...remote,
      ...local,
      deletedIds,
      logs: mergeLogs(local.logs, remote.logs, deletedIds),
      dailySummaries: mergeByKey(local.dailySummaries, remote.dailySummaries)
    };

    const localDev = local.devCenter || {};
    const remoteDev = remote.devCenter || {};
    const journal = new Map();
    [...(remoteDev.journalEntries || []), ...(localDev.journalEntries || [])].forEach(item => {
      if (!item || deletedIds.includes(String(item.id))) return;
      const prev = journal.get(String(item.id));
      if (!prev || Number(item.updatedAt || 0) >= Number(prev.updatedAt || 0)) journal.set(String(item.id), item);
    });
    merged.devCenter = {
      milestoneRecords: mergeByKey(localDev.milestoneRecords, remoteDev.milestoneRecords),
      journalEntries: Array.from(journal.values())
    };

    // Ilac listesi: her ilac icin en son duzenleyen kazanir (silinenler "removed" olarak kalir)
    const meds = new Map();
    [...(remote.meds || []), ...(local.meds || [])].forEach(m => {
      if (!m || !m.id) return;
      const prev = meds.get(m.id);
      if (!prev || Number(m.updatedAt || 0) >= Number(prev.updatedAt || 0)) meds.set(m.id, m);
    });
    if (meds.size) merged.meds = Array.from(meds.values()).sort((a, b) => (a.id < b.id ? -1 : 1));

    const localTs = local.fieldTs || {};
    const remoteTs = remote.fieldTs || {};
    merged.fieldTs = {};
    Object.keys(FIELD_GROUPS).forEach(g => {
      const lt = Number(localTs[g] || 0), rt = Number(remoteTs[g] || 0);
      const isTimer = /Timer$/.test(g);
      FIELD_GROUPS[g].forEach(k => {
        if (rt > lt) merged[k] = remote[k];
        else if (lt > rt) merged[k] = local[k];
        else if (isTimer) merged[k] = remote[k] === undefined ? local[k] : remote[k];
        else merged[k] = (remote[k] === undefined || remote[k] === null) ? local[k] : remote[k];
      });
      if (Math.max(lt, rt)) merged.fieldTs[g] = Math.max(lt, rt);
    });
    return merged;
  }

  // Buluttaki her satirin son gorulen surumu ve icerigi. Telefon saatleri karsilastirilmaz.
  const MAX_SYNC_ATTEMPTS = 5;
  const remoteRevs = new Map(); // satir id -> updated_at (sunucudan geldigi haliyle)
  const remoteDays = new Map(); // gun -> o gunun kayitlari (canonical metin)
  let remoteMeta = null;        // ana satirin icerigi (canonical metin)
  let remoteDeletedIds = new Set();
  let remoteSource = "";

  function resetRemoteCache() {
    remoteRevs.clear();
    remoteDays.clear();
    remoteMeta = null;
    remoteDeletedIds = new Set();
  }

  // Anahtar sirasindan bagimsiz metin: Postgres jsonb alanlarin sirasini degistirir
  function canonical(v) {
    if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
    if (v && typeof v === "object") {
      return `{${Object.keys(v).filter(k => v[k] !== undefined).sort()
        .map(k => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
    }
    return JSON.stringify(v === undefined ? null : v);
  }

  function canonicalLogs(logs) {
    return canonical([...logs].sort((a, b) => (String(a.id) < String(b.id) ? -1 : 1)));
  }

  function getLogDayKeyCore(l) {
    if (l && l.date && /^\d{4}-\d{2}-\d{2}$/.test(String(l.date))) return String(l.date);
    return getTrDateKey(Number(l && l.ts) || Date.now());
  }

  async function fetchPartitionedRows(cfg, columns) {
    const orFilter = encodeURIComponent(`(id.eq.${cfg.rowId},id.like.${cfg.rowId}:*)`);
    const res = await fetch(`${cfg.url}/rest/v1/${cfg.table}?or=${orFilter}&select=${columns}`, {
      headers: { "apikey": cfg.key }
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const rows = await res.json();
    return Array.isArray(rows) ? rows : [];
  }

  function remoteChanged(heads) {
    return heads.length !== remoteRevs.size || heads.some(r => remoteRevs.get(r.id) !== r.updated_at);
  }

  function updateCloudTime() {
    cloudUpdatedMs = [...remoteRevs.values()].reduce((m, rev) => Math.max(m, Date.parse(rev) || 0), 0) || null;
  }

  // Satirlari tek duruma birlestirir ve bulutta ne oldugunu not eder
  function readRemoteRows(cfg, rows) {
    resetRemoteCache();
    let meta = {};
    const logs = [];
    rows.forEach(r => {
      const payload = (r.payload && typeof r.payload === "object") ? r.payload : {};
      const rowLogs = Array.isArray(payload.logs) ? payload.logs : [];
      remoteRevs.set(r.id, r.updated_at);
      // Eski surumdeki telefonlar kayitlari hala ana satira yazar; onlar da birlestirilir
      logs.push(...rowLogs);
      if (r.id === cfg.rowId) {
        meta = payload;
        remoteMeta = canonical(payload);
        remoteDeletedIds = new Set((payload.deletedIds || []).map(String));
      } else {
        remoteDays.set(r.id.slice(cfg.rowId.length + 1), canonicalLogs(rowLogs));
      }
    });
    updateCloudTime();
    return { ...meta, logs: mergeLogs(logs, [], meta.deletedIds) };
  }

  // Buluttan farkli olan satirlari hazirlar. Bu telefonda degisiklik olmasa bile bulutta
  // eksik kalan kayit varsa (or. eski surum uzerine yazdiysa) yeniden gonderilir.
  function collectChangedRows(cfg) {
    const isNew = !remoteRevs.size;
    if (!dirty && !isNew && !remoteDays.size) return []; // eski duzen: ilk degisiklikte bolunur

    const items = [];
    const meta = canonical({ ...currentState, logs: [], dailyPartitioned: true });
    const missingDeletes = (currentState.deletedIds || []).some(id => !remoteDeletedIds.has(String(id)));
    if ((dirty || isNew || missingDeletes) && meta !== remoteMeta) {
      items.push({
        id: cfg.rowId,
        json: meta,
        saved: () => { remoteMeta = meta; remoteDeletedIds = new Set(JSON.parse(meta).deletedIds || []); }
      });
    }

    const byDay = new Map([...remoteDays.keys()].map(dk => [dk, []]));
    (currentState.logs || []).forEach(l => {
      const dk = getLogDayKeyCore(l);
      if (!byDay.has(dk)) byDay.set(dk, []);
      byDay.get(dk).push(l);
    });
    byDay.forEach((logs, dk) => {
      const json = canonicalLogs(logs);
      if (remoteDays.get(dk) === json) return;
      items.push({
        id: `${cfg.rowId}:${dk}`,
        json: `{"date":${JSON.stringify(dk)},"logs":${json}}`,
        saved: () => remoteDays.set(dk, json)
      });
    });
    return items;
  }

  async function writeRows(cfg, method, query, prefer, body) {
    const res = await fetch(`${cfg.url}/rest/v1/${cfg.table}?${query}&select=id,updated_at`, {
      method,
      headers: { "Content-Type": "application/json", "apikey": cfg.key, "Prefer": prefer },
      body
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const rows = await res.json();
    return Array.isArray(rows) ? rows : [];
  }

  // Satir yalnizca son gordugumuz haliyle duruyorsa yazilir. Arada baska telefon yazdiysa
  // false doner; cagiran once yeniligi alip birlestirir, sonra tekrar dener.
  async function pushRows(cfg, items) {
    const accept = (item, row) => { remoteRevs.set(item.id, row.updated_at); item.saved(); };

    // Yeni gunler once eklenir; eski duzenden geciste kayitlar ana satirdan silinmeden yerine yazilmis olur
    const inserts = items.filter(i => !remoteRevs.has(i.id));
    if (inserts.length) {
      const now = JSON.stringify(new Date().toISOString());
      const rows = await writeRows(cfg, "POST", "on_conflict=id", "resolution=ignore-duplicates,return=representation",
        `[${inserts.map(i => `{"id":${JSON.stringify(i.id)},"payload":${i.json},"updated_at":${now}}`).join(",")}]`);
      inserts.forEach(i => {
        const row = rows.find(r => r.id === i.id);
        if (row) accept(i, row);
      });
      if (rows.length < inserts.length) return false;
    }

    // Ana satir (silinenler listesi) gunlerden once gider; silinen kayit baska telefondan geri gelmez
    for (const item of items.filter(i => !inserts.includes(i))) {
      const rev = remoteRevs.get(item.id);
      const now = Date.now();
      const stamp = new Date(now === Date.parse(rev) ? now + 1 : now).toISOString();
      const rows = await writeRows(cfg, "PATCH",
        `id=eq.${encodeURIComponent(item.id)}&updated_at=eq.${encodeURIComponent(rev)}`,
        "return=representation", `{"payload":${item.json},"updated_at":${JSON.stringify(stamp)}}`);
      if (!rows.length) return false;
      accept(item, rows[0]);
    }
    return true;
  }

  async function syncOnce() {
    const cfg = getDbConfig();
    if (!cfg) { emitStatus("Yalnızca bu telefonda"); return false; }
    if (!navigator.onLine) { emitStatus(isViewOnly() ? "Çevrimdışı · Son görülen veri" : "Çevrimdışı · Yerelde korundu"); return false; }

    const source = `${cfg.url}|${cfg.rowId}`;
    if (source !== remoteSource) { resetRemoteCache(); remoteSource = source; }

    const auth = global.YusufAuth;
    const hasSession = Boolean(auth && auth.getSession && auth.getSession());
    try {
      // Oturum var ama anahtar yenilenemediyse kimliksiz istek gonderme
      if (hasSession && !(await auth.getValidToken())) throw new Error("token");

      for (let attempt = 1; ; attempt++) {
        const heads = await fetchPartitionedRows(cfg, "id,updated_at");
        if (!heads.length) {
          resetRemoteCache();
          if (!hasSession) { emitStatus("Giriş gerekli · Yerelde korundu"); return false; }
          if (isViewOnly()) { emitStatus("Bulutta kayıt yok"); return false; }
          if (!dirty && !(currentState.logs || []).length) break;
        } else if (remoteChanged(heads)) {
          const rows = await fetchPartitionedRows(cfg, "id,payload,updated_at");
          if (rows.length) {
            persistState(mergeRemote(readRemoteRows(cfg, rows)), false);
            emitChange();
          }
        }
        if (isViewOnly()) break;

        const seq = mutationSeq;
        const items = collectChangedRows(cfg);
        if (items.length) emitStatus("Eşitleniyor...");
        if (!items.length || await pushRows(cfg, items)) {
          updateCloudTime();
          if (seq === mutationSeq) setDirty(false);
          else rerunSync = true;
          break;
        }
        if (attempt >= MAX_SYNC_ATTEMPTS) throw new Error("conflict");
      }
      emitStatus("Supabase güncel", true);
      return true;
    } catch (_) {
      emitStatus(isViewOnly() ? "Bağlantı hatası · Son görülen veri" : "Bağlantı hatası · Yerelde korundu");
      return false;
    }
  }

  // Ayni anda tek esitleme calisir; arada gelen istekler bir tur daha dondurur
  function sync() {
    if (runningSync) { rerunSync = true; return runningSync; }
    runningSync = (async () => {
      let ok;
      do {
        rerunSync = false;
        ok = await syncOnce();
      } while (rerunSync && ok);
      return ok;
    })().finally(() => { runningSync = null; });
    return runningSync;
  }

  async function withStatus(onStatus) {
    if (!onStatus) return sync();
    listeners.status.push(onStatus);
    try { return await sync(); }
    finally { listeners.status = listeners.status.filter(fn => fn !== onStatus); }
  }

  function pushToCloud(onStatus) {
    return withStatus(onStatus);
  }

  async function pullFromCloud(onUpdated, onStatus) {
    await withStatus(onStatus);
    if (onUpdated) onUpdated(currentState);
    return currentState;
  }

  // Acikken duzenli, one gelince ve internet donunce hemen kontrol eder
  function startAutoSync(intervalMs) {
    if (autoSyncTimer) clearInterval(autoSyncTimer);
    autoSyncTimer = setInterval(() => {
      if (document.visibilityState === "visible") sync();
    }, intervalMs || 30000);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") sync();
    });
    global.addEventListener("online", () => sync());
  }

  async function setViewOnly(on) {
    if (!on) {
      localStorage.removeItem(VIEW_ONLY_KEY);
      return { ok: true };
    }
    if (dirty) await sync();
    if (dirty) return { ok: false, error: "Bu telefonda buluta gönderilmemiş kayıt var. Önce internete bağlanıp eşitleyin." };
    localStorage.setItem(VIEW_ONLY_KEY, "1");
    resetRemoteCache();
    await sync();
    emitChange();
    return { ok: true };
  }

  function subscribe({ onChange, onStatus }) {
    if (onChange) listeners.change.push(onChange);
    if (onStatus) listeners.status.push(onStatus);
  }

  // =========================================================================
  // GUN SINIRI (v129): gun, aksam uykusuyla baslar ve ertesi aksam uykusuna kadar surer.
  // Adini sabahindan alir: 15'ini 16'sina baglayan gece "16"dir. Kayitlarin tarihi degismez,
  // yalnizca hangi gune sayildiklari degisir. D vitamini ve ilaclar takvim gunune gore kalir.
  // =========================================================================
  const HOUR_MS = 3600000;
  let dayCache = null;

  function logStartTs(l) {
    return tsFromClock(l.date || l.dateKey, l.time) || Number(l.ts) || 0;
  }

  function getDayCache() {
    const logs = currentState.logs || [];
    const active = Number(currentState.activeSleepStart) || 0;
    const now = Date.now();
    const minute = Math.floor(now / 60000);
    const c = dayCache;
    if (c && c.logs === logs && c.len === logs.length && c.active === active && c.kind === (currentState.activeSleepKind || null) && c.minute === minute) return c;
    const sleeps = logs.filter(l => l.type === "sleep").map(l => {
      const start = logStartTs(l);
      return { start, end: start + Number(l.durationMin || 0) * 60000, kind: l.sleepKind, wake: l.wake };
    });
    const activeKind = currentState.activeSleepKind || null;
    if (active) sleeps.push({ start: active, end: Math.max(active, now), kind: activeKind });
    sleeps.sort((a, b) => a.start - b.start);
    dayCache = { logs, len: logs.length, active, kind: activeKind, minute, now, sleeps, starts: new Map() };
    return dayCache;
  }

  // source: "sleep" = aksam uykusu bulundu, "open" = henuz uyumadi, "default" = kayit yok, 20:00 sayilir
  function getDayStart(dk) {
    const c = getDayCache();
    if (c.starts.has(dk)) return c.starts.get(dk);
    const eve = shiftDateKey(dk, -1);
    const eight = tsFromClock(eve, "20:00");
    const until = tsFromClock(dk, "03:00");
    let found = null;
    for (let i = 0; i < c.sleeps.length && !found; i++) {
      const start = c.sleeps[i].start;
      if (start < eight - 3 * HOUR_MS || start >= until) continue;
      // Bir saatten kisa uyanmalar ayni uykunun devamidir
      let end = c.sleeps[i].end, j = i + 1;
      while (j < c.sleeps.length && c.sleeps[j].start - end < HOUR_MS) end = Math.max(end, c.sleeps[j++].end);
      const awakeAfter = (j < c.sleeps.length ? c.sleeps[j].start : c.now) - end;
      const long = end - start >= 3 * HOUR_MS;
      // Once verilen cevap gecerlidir; "kestirme" denip uzun suren uyku yine gecedir
      const kind = c.sleeps[i].kind;
      const isNight = kind === "night" ? true : kind === "nap" ? long : start >= eight
        ? !(end - start < 1.5 * HOUR_MS && awakeAfter >= HOUR_MS) // kisa surup uzun uyanikliksa sekerleme
        : long;                                                   // 20:00'den once: ancak uzun surerse gece
      if (isNight) found = { ts: start, source: "sleep" };
    }
    if (!found) found = c.now < until ? { ts: until, source: "open" } : { ts: eight, source: "default" };
    c.starts.set(dk, found);
    return found;
  }

  function dayKeyOfTs(ts) {
    const dk = getTrDateKey(ts);
    const next = shiftDateKey(dk, 1);
    if (ts >= getDayStart(next).ts) return next;
    return ts < getDayStart(dk).ts ? shiftDateKey(dk, -1) : dk;
  }

  // Aksam 19-20 arasi baslayan uyku ve sabah 07-08 arasi uyanma icin sorulacak soru
  function getSleepQuestion() {
    const now = Date.now();
    const hour = ts => Number(getTrTimeStr(ts).slice(0, 2));
    const active = Number(currentState.activeSleepStart) || 0;
    if (active) {
      const ask = !currentState.activeSleepKind && hour(active) === 19 && now - active < 3 * HOUR_MS;
      return ask ? { type: "evening" } : null;
    }
    const last = getLatestCompletedSleep();
    if (!last || last.log.wake || hour(last.endTs) !== 7 || now - last.endTs > 2 * HOUR_MS) return null;
    const start = logStartTs(last.log);
    return isNightSleep(start, Number(last.log.durationMin || 0), last.log.sleepKind, getTrDateKey(last.endTs))
      ? { type: "morning", logId: last.log.id } : null;
  }

  async function setSleepWake(id, wake) {
    return mutate(st => {
      const log = st.logs.find(l => String(l.id) === String(id));
      if (log) { log.wake = wake || undefined; log.updatedAt = Date.now(); }
      dayCache = null;
    });
  }

  // =========================================================================
  // ILAC VE VITAMIN: liste state.meds'te, verilen dozlar kayitlarda (type "medicine") durur.
  // D vitamini eskiden beri type "vitamin" ile kaydedildigi icin listede hazir gelir.
  // times: gunde kac kez; 0 = yalnizca gerektiginde (hatirlatilmaz)
  // =========================================================================
  const D_VITAMIN = { id: "dvit", name: "D vitamini", times: 1, builtin: true };

  function getMeds() {
    return [D_VITAMIN, ...(currentState.meds || []).filter(m => m && !m.removed)];
  }

  function isDoseOf(l, med) {
    if (med.builtin) return l.type === "vitamin";
    if (l.type !== "medicine") return false;
    return l.medId ? l.medId === med.id
      : String(l.title || "").trim().toLocaleLowerCase("tr") === med.name.toLocaleLowerCase("tr");
  }

  // Her ilacin verilen gundeki dozlari ve tum zamanlardaki son dozu
  function getMedStatus(dateKey) {
    const dk = dateKey || getTrDateKey();
    return getMeds().map(med => {
      const all = (currentState.logs || []).filter(l => isDoseOf(l, med)).sort((a, b) => Number(a.ts) - Number(b.ts));
      const doses = all.filter(l => (l.date || l.dateKey) === dk);
      return { ...med, doses, last: all[all.length - 1] || null, due: med.times > 0 && doses.length < med.times };
    });
  }

  async function saveMed({ id, name, dose, times, removed }) {
    return mutate(st => {
      const meds = [...(st.meds || [])];
      const i = meds.findIndex(m => m.id === id);
      const med = {
        ...(i < 0 ? { id: "med-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6) } : meds[i]),
        name, dose, times, updatedAt: Date.now(), ...(removed ? { removed: true } : {})
      };
      if (i < 0) meds.push(med); else meds[i] = med;
      st.meds = meds;
    });
  }

  // Su an icinde bulunulan gun
  function getDayKey() {
    return dayKeyOfTs(Date.now());
  }

  // Bir kaydin hangi gune sayildigi
  function getLogDayKey(l) {
    return l.type === "vitamin" || l.type === "medicine" ? (l.date || l.dateKey) : dayKeyOfTs(logStartTs(l));
  }

  function getDayRange(dk) {
    const start = getDayStart(dk), end = getDayStart(shiftDateKey(dk, 1));
    return { startTs: start.ts, endTs: end.source === "open" ? null : end.ts, source: start.source };
  }

  function overlapMinutes(startTs, endTs, dk) {
    const r = getDayRange(dk);
    return Math.max(0, Math.round((Math.min(endTs, r.endTs || Infinity) - Math.max(startTs, r.startTs)) / 60000));
  }

  // Sabahin baslangici: "gune basladi" denen uyanis, yoksa 07:00.
  // "Tekrar uyuyacak" denirse sonraki iki saatte baslayan uyku da geceye sayilir.
  function getNightEnd(dk) {
    let end = tsFromClock(dk, "07:00");
    const from = tsFromClock(dk, "04:00"), to = tsFromClock(dk, "12:00");
    getDayCache().sleeps.filter(s => s.wake && s.end >= from && s.end < to).forEach(s => {
      end = s.wake === "day" ? s.end : Math.max(end, s.end + 2 * HOUR_MS);
    });
    return end;
  }

  function isNightSleep(startTs, durationMin, kind, dk) {
    if (kind === "night") return true;
    if (kind === "nap" && durationMin < 180) return false;
    return startTs < getNightEnd(dk);
  }

  // Tamamlanmis kayitlara devam eden sayaclari ekler
  function computeDaySummary(targetDateKey) {
    const dk = targetDateKey || getDayKey();
    const nowTs = Date.now();
    const m = computeCompletedDayMetrics(dk);
    let { sleepTotalMin, nightSleepMin, napSleepMin, nursingMin, tummyMin } = m;

    if (currentState.activeSleepStart) {
      const activeStart = Number(currentState.activeSleepStart);
      const liveSleepMin = overlapMinutes(activeStart, nowTs, dk);
      sleepTotalMin += liveSleepMin;
      if (isNightSleep(activeStart, (nowTs - activeStart) / 60000, currentState.activeSleepKind, dk)) nightSleepMin += liveSleepMin;
      else napSleepMin += liveSleepMin;
    }

    if (dk === getDayKey()) {
      if (currentState.activeFeedSession || currentState.activeFeedStart) {
        const sess = currentState.activeFeedSession;
        const activeSegSec = (sess && !sess.paused && sess.segmentStart)
          ? Math.max(0, Math.floor((nowTs - Number(sess.segmentStart)) / 1000))
          : 0;
        const liveSec = sess
          ? Number(sess.leftSec || 0) + Number(sess.rightSec || 0) + activeSegSec
          : Math.max(0, Math.floor((nowTs - Number(currentState.activeFeedStart)) / 1000));
        nursingMin += Math.floor(liveSec / 60);
      }
      if (currentState.activeTummyStart) {
        tummyMin += Math.max(0, Math.floor((nowTs - Number(currentState.activeTummyStart)) / 60000));
      }
    }

    const manual = (currentState.dailySummaries && currentState.dailySummaries[dk]) || {};
    return {
      ...m,
      sleepTotalMin,
      nightSleepMin,
      napSleepMin,
      nursingMin,
      tummyMin,
      poopNote: m.poopCount > 0 ? `${m.poopCount} kaka` : "",
      note: manual.note || ""
    };
  }

  // Kronolojik siradan bagimsiz olarak en son tamamlanmis uykunun gercek bitis zamanini bulur
  function getLatestCompletedSleep() {
    const sleepLogs = (currentState.logs || []).filter(l => l.type === "sleep");
    if (!sleepLogs.length) return null;

    const enriched = sleepLogs.map(l => {
      const date = l.date || l.dateKey || getTrDateKey();
      const stMin = parseClockToMin(l.time);
      const dur = Number(l.durationMin || 0);
      const startTs = Number(l.ts) || Date.parse(`${date}T${l.time || "00:00"}:00+03:00`) || 0;
      const endTs = Number(l.endTs) || (dur > 0 ? startTs + dur * 60000 : startTs);
      const endClock = (l.endTime && /^\d{1,2}:\d{2}/.test(l.endTime))
        ? l.endTime.slice(0, 5)
        : (stMin !== null && dur > 0 ? formatMinToClock(stMin + dur) : getTrTimeStr(endTs));
      return { log: l, startTs, endTs, endClock };
    });

    enriched.sort((a, b) => b.endTs - a.endTs);
    return enriched[0];
  }

  function commitLocal(nextState) {
    persistState(nextState, true);
    mutationSeq += 1;
    setDirty(true);
  }

  async function mutate(mutatorFn, onStatus) {
    if (isSavingLock || isViewOnly()) return currentState;
    isSavingLock = true;
    try {
      mutatorFn(currentState);
      commitLocal(currentState);
    } finally {
      isSavingLock = false;
    }
    emitChange();
    await withStatus(onStatus);
    return currentState;
  }

  function setState(nextSt) {
    if (isViewOnly()) {
      // Takip modunda ekrandaki nesne degismis olsa bile kayitli son hale don
      if (storageOk) currentState = loadInitialState();
      takeGroupSnapshot(currentState);
      return currentState;
    }
    commitLocal(nextSt);
    return currentState;
  }

  function latestGrowth(logs) {
    const last = (logs || []).filter(l => l.type === "growth").sort((a, b) => Number(b.ts || 0) - Number(a.ts || 0))[0];
    if (!last) return null;
    const fromText = (rx) => { const m = String(last.detail || "").match(rx); return m ? m[1] : ""; };
    return {
      kg: last.weight ?? fromText(/([\d.,]+)\s*kg/),
      cm: last.height ?? fromText(/([\d.,]+)\s*cm/)
    };
  }

  async function deleteLog(id, onStatus) {
    const targetId = String(id);
    return mutate(st => {
      const target = (st.logs || []).find(item => String(item.id) === targetId);
      st.deletedIds = Array.from(new Set([...(st.deletedIds || []).map(String), targetId]));
      st.logs = (st.logs || []).filter(item => String(item.id) !== targetId);
      if (target && target.type === "growth") st.growth = latestGrowth(st.logs);
    }, onStatus);
  }

  // Silinen kimlik buluttaki silinenler listesinde kaldigi icin kayit yeni kimlikle geri gelir
  async function restoreLog(log, onStatus) {
    return mutate(st => {
      st.logs.push({ ...log, id: `${String(log.id).replace(/-r\d+$/, "")}-r${Date.now()}`, updatedAt: Date.now() });
      if (log.type === "growth") st.growth = latestGrowth(st.logs);
    }, onStatus);
  }

  // Tarih/saat/sure birlikte guncellenir; yoksa eski bitis zamani kayitta kalir
  async function updateLog(id, patch, onStatus) {
    const targetId = String(id);
    return mutate(st => {
      st.logs = (st.logs || []).map(item => {
        if (String(item.id) !== targetId) return item;
        const next = { ...item, ...patch, updatedAt: Date.now() };
        next.dateKey = next.date;
        next.ts = tsFromClock(next.date, next.time) || item.ts;
        next.endTs = undefined;
        next.endTime = undefined;
        next.wakeTimestamp = undefined;
        return next;
      });
      const edited = st.logs.find(item => String(item.id) === targetId);
      if (edited && edited.type === "growth") st.growth = latestGrowth(st.logs);
    }, onStatus);
  }

  // =========================================================================
  // AKILLI ANALIZ MOTORU (FAZ 1) - Cevrimdisi, Gercek Kayit Bazli Analiz
  // =========================================================================

  function computeCompletedDayMetrics(dk) {
    const delSet = new Set((currentState.deletedIds || []).map(String));
    const logs = (currentState.logs || []).filter(l => l && !delSet.has(String(l.id)));

    let hasAnyRecord = false;
    let sleepTotalMin = 0;
    let nightSleepMin = 0;
    let napSleepMin = 0;
    let sleepCount = 0;
    let feedsCount = 0;
    let nursingMin = 0;
    let bottleMl = 0;
    let leftMin = 0;
    let rightMin = 0;
    let wetDiapers = 0;
    let poopCount = 0;
    let tummyMin = 0;
    let vitaminDone = false;

    logs.forEach(l => {
      const dur = Math.max(0, Number(l.durationMin || 0));

      if (l.type === "sleep") {
        const startTs = logStartTs(l);
        const mins = overlapMinutes(startTs, startTs + dur * 60000, dk);
        const startsHere = getLogDayKey(l) === dk;
        if (startsHere || mins > 0) hasAnyRecord = true;
        if (startsHere) sleepCount += 1;
        sleepTotalMin += mins;
        if (isNightSleep(startTs, dur, l.sleepKind, dk)) nightSleepMin += mins;
        else napSleepMin += mins;
        return;
      }

      if (getLogDayKey(l) === dk) {
        hasAnyRecord = true;
        if (l.type === "feeding") {
          feedsCount += 1;
          if (l.feedKind === "bottle") bottleMl += Number(l.ml || 0);
          else nursingMin += dur;
          if (Number(l.leftMin) > 0) leftMin += Number(l.leftMin);
          else if ((l.title || "").includes("Sol") && !Number(l.rightMin)) leftMin += dur;
          if (Number(l.rightMin) > 0) rightMin += Number(l.rightMin);
          else if ((l.title || "").includes("Sağ") && !Number(l.leftMin)) rightMin += dur;
        } else if (l.type === "diaper") {
          wetDiapers += Number(l.wet !== undefined ? l.wet : 1);
          if (l.dirty) poopCount += 1;
        } else if (l.type === "tummy") {
          tummyMin += dur;
        } else if (l.type === "vitamin") {
          vitaminDone = true;
        }
      }
    });

    const manual = (currentState.dailySummaries && currentState.dailySummaries[dk]) || {};
    if (manual.note) hasAnyRecord = true;

    return {
      dateKey: dk,
      hasData: hasAnyRecord,
      sleepTotalMin,
      nightSleepMin,
      napSleepMin,
      sleepCount,
      feedsCount,
      nursingMin,
      bottleMl,
      leftMin,
      rightMin,
      wetDiapers,
      poopCount,
      tummyMin,
      vitaminDone
    };
  }

  function getWindowDays(refDateKey, count, offsetBack) {
    const endKey = shiftDateKey(refDateKey || getDayKey(), -(offsetBack || 0));
    const days = [];
    for (let i = count - 1; i >= 0; i--) {
      const dk = shiftDateKey(endKey, -i);
      days.push(computeCompletedDayMetrics(dk));
    }
    return days;
  }

  // Devam eden gun ortalamayi dusurmesin; baska kayitli gun yoksa yine de kullanilir
  function finishedDays(days) {
    const current = getDayKey();
    const done = days.filter(d => d.dateKey !== current);
    return done.length ? done : days;
  }

  function avgOf(arr, selector) {
    if (!arr.length) return null;
    const sum = arr.reduce((acc, item) => acc + Number(selector(item) || 0), 0);
    return Math.round((sum / arr.length) * 10) / 10;
  }

  function getWeeklySummary(refDateKey) {
    const today = refDateKey || getDayKey();
    const days = getWindowDays(today, 7, 0);
    const recordedDaysList = days.filter(d => d.hasData);
    const recordedDays = recordedDaysList.length;
    const missingDays = 7 - recordedDays;

    const sleepDays = finishedDays(recordedDaysList.filter(d => d.sleepTotalMin > 0));
    const feedDays = finishedDays(recordedDaysList.filter(d => d.feedsCount > 0));
    const diaperDays = finishedDays(recordedDaysList.filter(d => d.wetDiapers > 0 || d.poopCount > 0));
    const tummyDays = finishedDays(recordedDaysList.filter(d => d.tummyMin > 0));

    // Gunler arasi uyku degisimi (kayitli son iki gun arasinda)
    let sleepDayDeltaMin = null;
    if (sleepDays.length >= 2) {
      const prevD = sleepDays[sleepDays.length - 2];
      const lastD = sleepDays[sleepDays.length - 1];
      sleepDayDeltaMin = lastD.sleepTotalMin - prevD.sleepTotalMin;
    }

    const totalLeftMin = recordedDaysList.reduce((a, b) => a + b.leftMin, 0);
    const totalRightMin = recordedDaysList.reduce((a, b) => a + b.rightMin, 0);

    let sufficiencyLevel = "insufficient";
    let sufficiencyLabel = "Yetersiz veri (0/7 gün)";
    if (recordedDays >= 5) {
      sufficiencyLevel = "high";
      sufficiencyLabel = `Yüksek veri yeterliliği (${recordedDays}/7 gün)`;
    } else if (recordedDays >= 2) {
      sufficiencyLevel = "partial";
      sufficiencyLabel = `Kısmi veri (${recordedDays}/7 gün · ${missingDays} gün eksik)`;
    } else if (recordedDays === 1) {
      sufficiencyLevel = "minimal";
      sufficiencyLabel = "Sınırlı veri (1/7 gün · 6 gün eksik)";
    }

    return {
      periodStart: days[0].dateKey,
      periodEnd: days[6].dateKey,
      days,
      recordedDays,
      missingDays,
      sufficiencyLevel,
      sufficiencyLabel,
      sleep: {
        activeDays: sleepDays.length,
        totalMin: sleepDays.reduce((a, b) => a + b.sleepTotalMin, 0),
        dayMin: sleepDays.reduce((a, b) => a + b.napSleepMin, 0),
        nightMin: sleepDays.reduce((a, b) => a + b.nightSleepMin, 0),
        avgDayMin: Math.round(sleepDays.reduce((a, b) => a + b.napSleepMin, 0) / Math.max(1, sleepDays.length)),
        avgNightMin: Math.round(sleepDays.reduce((a, b) => a + b.nightSleepMin, 0) / Math.max(1, sleepDays.length)),
        avgDailyMin: sleepDays.length ? Math.round(avgOf(sleepDays, d => d.sleepTotalMin)) : null,
        dayOverDayDeltaMin: sleepDayDeltaMin
      },
      feeding: {
        activeDays: feedDays.length,
        totalCount: recordedDaysList.reduce((a, b) => a + b.feedsCount, 0),
        totalNursingMin: feedDays.reduce((a, b) => a + b.nursingMin, 0),
        totalLeftMin,
        totalRightMin,
        hasSideSplit: (totalLeftMin + totalRightMin) > 0,
        avgDailyCount: feedDays.length ? avgOf(feedDays, d => d.feedsCount) : null,
        avgDailyNursingMin: feedDays.length ? Math.round(avgOf(feedDays, d => d.nursingMin)) : null
      },
      care: {
        activeDays: diaperDays.length,
        totalWet: recordedDaysList.reduce((a, b) => a + b.wetDiapers, 0),
        totalPoop: recordedDaysList.reduce((a, b) => a + b.poopCount, 0),
        avgDailyWet: diaperDays.length ? avgOf(diaperDays, d => d.wetDiapers) : null,
        avgDailyPoop: diaperDays.length ? avgOf(diaperDays, d => d.poopCount) : null,
        tummyActiveDays: tummyDays.length,
        totalTummyMin: recordedDaysList.reduce((a, b) => a + b.tummyMin, 0),
        avgDailyTummyMin: tummyDays.length ? Math.round(avgOf(tummyDays, d => d.tummyMin)) : null
      }
    };
  }

  function getSleepAnalysis(refDateKey) {
    const today = refDateKey || getDayKey();
    const startWindow = shiftDateKey(today, -6);
    const delSet = new Set((currentState.deletedIds || []).map(String));

    const weekSleeps = (currentState.logs || [])
      .filter(l => l && l.type === "sleep" && !delSet.has(String(l.id)))
      .map(l => {
        const date = l.date || l.dateKey || today;
        const stMin = parseClockToMin(l.time);
        const dur = Math.max(0, Number(l.durationMin || 0));
        const startTs = Number(l.ts) || Date.parse(`${date}T${l.time || "00:00"}:00+03:00`) || 0;
        const endTs = Number(l.endTs) || (dur > 0 ? startTs + dur * 60000 : startTs);
        const endClock = (l.endTime && /^\d{1,2}:\d{2}/.test(l.endTime))
          ? l.endTime.slice(0, 5)
          : (stMin !== null && dur > 0 ? formatMinToClock(stMin + dur) : getTrTimeStr(endTs));
        const day = getLogDayKey(l);
        const isNight = isNightSleep(startTs, dur, l.sleepKind, day);
        return { id: l.id, day, date, startTime: l.time, endTime: endClock, durationMin: dur, startTs, endTs, isNight };
      })
      .filter(s => s.day >= startWindow && s.day <= today)
      .sort((a, b) => a.startTs - b.startTs);

    if (!weekSleeps.length) {
      return {
        hasEnoughData: false,
        sessionCount: 0,
        napCount: 0,
        nightCount: 0,
        avgDurationMin: null,
        avgWakeIntervalMin: null,
        typicalBedtime: null,
        typicalWakeTime: null,
        latestSleep: getLatestCompletedSleep()
      };
    }

    // Uyaniklik araliklari (ayni gun icindeki ardisik uykular arasi)
    const wakeIntervals = [];
    for (let i = 1; i < weekSleeps.length; i++) {
      const prev = weekSleeps[i - 1];
      const curr = weekSleeps[i];
      const gapMin = Math.round((curr.startTs - prev.endTs) / 60000);
      if (gapMin >= 30 && gapMin <= 420) {
        wakeIntervals.push(gapMin);
      }
    }

    const naps = weekSleeps.filter(s => !s.isNight);
    const nights = weekSleeps.filter(s => s.isNight);
    const validDurs = weekSleeps.filter(s => s.durationMin > 0);

    // Yatis: gunun baslangici. Uyanis: o gecenin son uykusunun bitisi.
    const nightDays = Array.from(new Set(nights.map(n => n.day)));
    const nightStarts = nightDays.map(getDayStart).filter(s => s.source === "sleep").map(s => {
      const m = parseClockToMin(getTrTimeStr(s.ts));
      return m < 720 ? m + 1440 : m;
    });
    const morningWakes = nightDays
      .map(day => Math.max(...nights.filter(n => n.day === day).map(n => n.endTs)))
      .map(ts => parseClockToMin(getTrTimeStr(ts)))
      .filter(m => m >= 240 && m <= 660);

    return {
      hasEnoughData: validDurs.length >= 1,
      sessionCount: weekSleeps.length,
      napCount: naps.length,
      nightCount: nights.length,
      avgDurationMin: validDurs.length ? Math.round(avgOf(validDurs, s => s.durationMin)) : null,
      avgNapMin: naps.length ? Math.round(avgOf(naps, s => s.durationMin)) : null,
      avgNightMin: nights.length ? Math.round(avgOf(nights, s => s.durationMin)) : null,
      avgWakeIntervalMin: wakeIntervals.length ? Math.round(avgOf(wakeIntervals, x => x)) : null,
      typicalBedtime: nightStarts.length ? formatMinToClock(avgOf(nightStarts, x => x)) : null,
      typicalWakeTime: morningWakes.length ? formatMinToClock(avgOf(morningWakes, x => x)) : null,
      latestSleep: getLatestCompletedSleep()
    };
  }

  function getFeedingAnalysis(refDateKey) {
    const today = refDateKey || getDayKey();
    const startWindow = shiftDateKey(today, -6);
    const delSet = new Set((currentState.deletedIds || []).map(String));

    const weekFeeds = (currentState.logs || [])
      .filter(l => l && l.type === "feeding" && !delSet.has(String(l.id)))
      .map(l => {
        const date = l.date || l.dateKey || today;
        const ts = Number(l.ts) || Date.parse(`${date}T${l.time || "00:00"}:00+03:00`) || 0;
        const dur = Math.max(0, Number(l.durationMin || 0));
        let lMin = Number(l.leftMin || 0);
        let rMin = Number(l.rightMin || 0);
        if (!lMin && !rMin && dur > 0) {
          if ((l.title || "").includes("Sol")) lMin = dur;
          else if ((l.title || "").includes("Sağ")) rMin = dur;
        }
        return { id: l.id, day: getLogDayKey(l), time: l.time, ts, durationMin: dur, leftMin: lMin, rightMin: rMin };
      })
      .filter(f => f.day >= startWindow && f.day <= today)
      .sort((a, b) => a.ts - b.ts);

    if (!weekFeeds.length) {
      return {
        hasEnoughData: false,
        sessionCount: 0,
        avgIntervalMin: null,
        avgSessionMin: null,
        leftPct: null,
        rightPct: null,
        totalLeftMin: 0,
        totalRightMin: 0
      };
    }

    const intervals = [];
    for (let i = 1; i < weekFeeds.length; i++) {
      if (weekFeeds[i].day === weekFeeds[i - 1].day) {
        const diff = Math.round((weekFeeds[i].ts - weekFeeds[i - 1].ts) / 60000);
        if (diff >= 20 && diff <= 480) intervals.push(diff);
      }
    }

    const totalLeftMin = weekFeeds.reduce((a, b) => a + b.leftMin, 0);
    const totalRightMin = weekFeeds.reduce((a, b) => a + b.rightMin, 0);
    const sideTotal = totalLeftMin + totalRightMin;
    const durFeeds = weekFeeds.filter(f => f.durationMin > 0);

    return {
      hasEnoughData: true,
      sessionCount: weekFeeds.length,
      avgIntervalMin: intervals.length ? Math.round(avgOf(intervals, x => x)) : null,
      avgSessionMin: durFeeds.length ? Math.round(avgOf(durFeeds, f => f.durationMin)) : null,
      totalLeftMin,
      totalRightMin,
      leftPct: sideTotal > 0 ? Math.round((totalLeftMin / sideTotal) * 100) : null,
      rightPct: sideTotal > 0 ? Math.round((totalRightMin / sideTotal) * 100) : null
    };
  }

  function getTrendAnalysis(refDateKey) {
    const today = refDateKey || getDayKey();
    const currWeek = getWeeklySummary(today);
    const prevDays = getWindowDays(today, 7, 7);
    const prevRecorded = prevDays.filter(d => d.hasData);

    if (currWeek.recordedDays < 2 || prevRecorded.length < 2) {
      return {
        comparable: false,
        reason: prevRecorded.length < 2
          ? `Önceki 7 günlük dönemde yalnızca ${prevRecorded.length} gün kayıt bulunduğu için dönem karşılaştırması oluşturulmadı.`
          : `Mevcut 7 günlük dönemde yalnızca ${currWeek.recordedDays} gün kayıt bulunduğu için dönem karşılaştırması oluşturulmadı.`,
        currentRecordedDays: currWeek.recordedDays,
        previousRecordedDays: prevRecorded.length
      };
    }

    const prevSleepDays = prevRecorded.filter(d => d.sleepTotalMin > 0);
    const prevFeedDays = prevRecorded.filter(d => d.feedsCount > 0);
    const prevTummyDays = prevRecorded.filter(d => d.tummyMin > 0);

    const prevAvgSleep = prevSleepDays.length ? Math.round(avgOf(prevSleepDays, d => d.sleepTotalMin)) : null;
    const prevAvgFeed = prevFeedDays.length ? avgOf(prevFeedDays, d => d.feedsCount) : null;
    const prevAvgTummy = prevTummyDays.length ? Math.round(avgOf(prevTummyDays, d => d.tummyMin)) : null;

    return {
      comparable: true,
      currentRecordedDays: currWeek.recordedDays,
      previousRecordedDays: prevRecorded.length,
      sleepDeltaMin: (currWeek.sleep.avgDailyMin !== null && prevAvgSleep !== null)
        ? currWeek.sleep.avgDailyMin - prevAvgSleep
        : null,
      feedDeltaCount: (currWeek.feeding.avgDailyCount !== null && prevAvgFeed !== null)
        ? Math.round((currWeek.feeding.avgDailyCount - prevAvgFeed) * 10) / 10
        : null,
      tummyDeltaMin: (currWeek.care.avgDailyTummyMin !== null && prevAvgTummy !== null)
        ? currWeek.care.avgDailyTummyMin - prevAvgTummy
        : null
    };
  }

  function getDailyInsights(refDateKey) {
    const today = refDateKey || getDayKey();
    const todayMetrics = computeCompletedDayMetrics(today);
    const weekly = getWeeklySummary(today);
    const latestSleep = getLatestCompletedSleep();
    const nowTs = Date.now();
    const insights = [];

    if (!todayMetrics.hasData && weekly.recordedDays === 0) {
      return {
        hasEnoughData: false,
        items: ["Henüz analiz oluşturmak için yeterli kayıt bulunmuyor. Günlük kayıtlar eklendikçe özet ve karşılaştırmalar otomatik oluşur."]
      };
    }

    // 1. Uyku degerlendirmesi
    if (todayMetrics.sleepTotalMin > 0) {
      const h = Math.floor(todayMetrics.sleepTotalMin / 60), m = todayMetrics.sleepTotalMin % 60;
      const durTxt = h > 0 ? `${h} sa ${m} dk` : `${m} dk`;
      if (weekly.sleep.avgDailyMin !== null && weekly.sleep.activeDays >= 2) {
        const diff = todayMetrics.sleepTotalMin - weekly.sleep.avgDailyMin;
        if (diff < 0 && today === getDayKey()) {
          insights.push(`Bugün şu ana kadar ${durTxt} uyku kaydedildi (günlük ortalama ${fmtHoursMins(weekly.sleep.avgDailyMin)}).`);
        } else if (Math.abs(diff) >= 20) {
          insights.push(`Bugünkü tamamlanmış uyku toplamı (${durTxt}), kayıt girilen son ${weekly.sleep.activeDays} günün ortalamasının ${Math.abs(diff)} dk ${diff > 0 ? "üzerinde" : "altında"} seyrediyor.`);
        } else {
          insights.push(`Bugünkü tamamlanmış uyku toplamı (${durTxt}), son ${weekly.sleep.activeDays} günlük ortalamaya yakın seyrediyor.`);
        }
      } else {
        insights.push(`Bugün toplam ${durTxt} tamamlanmış uyku kaydedildi.`);
      }
    } else {
      insights.push("Bugün henüz tamamlanmış uyku kaydı girilmedi.");
    }

    // 2. Son uykudan itibaren gecen sure
    if (!currentState.activeSleepStart && latestSleep && latestSleep.endTs) {
      const elapsedMin = Math.max(0, Math.floor((nowTs - latestSleep.endTs) / 60000));
      if (elapsedMin < 720) {
        const eh = Math.floor(elapsedMin / 60), em = elapsedMin % 60;
        insights.push(`Son uyanış (${latestSleep.endClock}) üzerinden ${eh > 0 ? `${eh} sa ${em} dk` : `${em} dk`} geçti.`);
      }
    }

    // 3. Beslenme degerlendirmesi
    if (todayMetrics.feedsCount > 0) {
      if (weekly.feeding.avgDailyCount !== null && weekly.feeding.activeDays >= 2) {
        insights.push(`Bugün ${todayMetrics.feedsCount} beslenme kaydı girildi (kayıtlı son ${weekly.feeding.activeDays} gün ortalaması: ${weekly.feeding.avgDailyCount} öğün/gün).`);
      } else {
        insights.push(`Bugün ${todayMetrics.feedsCount} beslenme kaydı bulunuyor.`);
      }
    } else {
      insights.push("Bugün henüz tamamlanmış beslenme kaydı bulunmuyor.");
    }

    // 4. Karin ustu & bakim durumu
    if (todayMetrics.tummyMin > 0) {
      insights.push(`Bugün ${todayMetrics.tummyMin} dk karın üstü aktivite kaydedildi.`);
    } else {
      insights.push("Bugün henüz karın üstü aktivite kaydı girilmedi.");
    }

    // 5. Eksik gun bilgilendirmesi
    if (weekly.missingDays > 0 && weekly.recordedDays > 0) {
      insights.push(`Son 7 takvim gününün ${weekly.recordedDays} gününde kayıt mevcut (${weekly.missingDays} günde kayıt girilmemiş; ortalamalar yalnızca kayıtlı günlerden hesaplanır).`);
    }

    return {
      hasEnoughData: true,
      items: insights
    };
  }


  function fmtHoursMins(totalMin) {
    const m = Math.max(0, Math.round(Number(totalMin || 0)));
    const h = Math.floor(m / 60);
    const rem = m % 60;
    if (h > 0 && rem > 0) return `${h} saat ${rem} dakika`;
    if (h > 0) return `${h} saat`;
    return `${rem} dakika`;
  }

  function getDailyAssistant(refDateKey) {
    const today = refDateKey || getDayKey();
    const nowTs = Date.now();
    const delSet = new Set((currentState.deletedIds || []).map(String));
    const logs = (currentState.logs || []).filter(l => l && !delSet.has(String(l.id)));

    const todayMetrics = computeCompletedDayMetrics(today);
    const weekly = getWeeklySummary(today);
    const sleepAn = getSleepAnalysis(today);
    const feedAn = getFeedingAnalysis(today);
    const latestSleep = getLatestCompletedSleep();

    const todayFeeds = logs
      .filter(l => l.type === "feeding" && getLogDayKey(l) === today)
      .sort((a, b) => Number(b.endTs || b.ts || 0) - Number(a.endTs || a.ts || 0));

    const allCompletedFeeds = logs
      .filter(l => l.type === "feeding")
      .sort((a, b) => Number(b.endTs || b.ts || 0) - Number(a.endTs || a.ts || 0));

    const hasAnyCompleted = logs.length > 0 || todayMetrics.hasData;
    if (!hasAnyCompleted) {
      return {
        hasEnoughData: false,
        emptyMessage: "Henüz değerlendirme yapmak için yeterli kayıt yok. Kayıtlar eklendikçe günlük değerlendirmeler oluşacak.",
        items: []
      };
    }

    const items = [];

    // 1. ONCELIK: UYKU DEGERLENDIRMESI
    if (currentState.activeSleepStart) {
      const startClock = getTrTimeStr(Number(currentState.activeSleepStart));
      items.push({
        category: "sleep",
        icon: "😴",
        title: "Uyku süreci devam ediyor",
        text: `Uyku kaydı ${startClock} itibarıyla açık görünüyor. Uyku tamamlandığında günlük toplam ve uyanıklık süresi güncellenecek.`,
        actionLabel: "Uyku kaydına git",
        actionTarget: "sleep"
      });
    } else if (latestSleep && latestSleep.endTs) {
      const elapsedMin = Math.max(0, Math.floor((nowTs - latestSleep.endTs) / 60000));
      const endDate = getTrDateKey(latestSleep.endTs);
      const dayPrefix = endDate === getTrDateKey() ? `Bugün ${latestSleep.endClock}` : `${endDate} ${latestSleep.endClock}`;
      let detailSentence = `Son uyku kaydından (${dayPrefix}) sonra ${elapsedMin} dakika (${fmtHoursMins(elapsedMin)}) geçti.`;

      if (todayMetrics.sleepTotalMin > 0 && weekly.sleep.avgDailyMin !== null && weekly.sleep.activeDays >= 2) {
        const diff = todayMetrics.sleepTotalMin - weekly.sleep.avgDailyMin;
        if (diff < 0 && today === getDayKey()) {
          detailSentence += ` Bugün şu ana kadar ${fmtHoursMins(todayMetrics.sleepTotalMin)} uyku kaydedildi; günlük ortalama ${fmtHoursMins(weekly.sleep.avgDailyMin)}.`;
        } else if (Math.abs(diff) >= 25) {
          detailSentence += ` Bugünkü toplam ${fmtHoursMins(todayMetrics.sleepTotalMin)} uyku, son ${weekly.sleep.activeDays} kayıtlı gün ortalamasının ${diff > 0 ? "üzerinde" : "altında"} yer alıyor.`;
        } else {
          detailSentence += ` Bugünkü toplam uyku (${fmtHoursMins(todayMetrics.sleepTotalMin)}) son ${weekly.sleep.activeDays} günlük ortalamaya yakın seyrediyor.`;
        }
      } else if (todayMetrics.sleepTotalMin > 0) {
        detailSentence += ` Bugün toplam ${fmtHoursMins(todayMetrics.sleepTotalMin)} tamamlanmış uyku kaydedildi.`;
      }

      items.push({
        category: "sleep",
        icon: "🌙",
        title: "Uyku durumu",
        text: detailSentence,
        actionLabel: "Uyku ekle / incele",
        actionTarget: "sleep"
      });
    } else {
      items.push({
        category: "sleep",
        icon: "🌙",
        title: "Uyku kaydı bulunmuyor",
        text: "Henüz tamamlanmış uyku kaydı girilmediği için uyanıklık süresi ve uyku tahmini oluşturulamıyor.",
        actionLabel: "Uyku kaydı ekle",
        actionTarget: "sleep"
      });
    }

    // 2. ONCELIK: BESLENME DEGERLENDIRMESI
    const lastFeed = todayFeeds[0] || allCompletedFeeds[0] || null;
    if (lastFeed) {
      const fEndTs = Number(lastFeed.endTs || lastFeed.ts || 0);
      const fClock = lastFeed.endTime || lastFeed.time || "";
      const fDate = lastFeed.date || lastFeed.dateKey || today;
      const elapsedMin = fEndTs > 0 ? Math.max(0, Math.floor((nowTs - fEndTs) / 60000)) : null;

      let feedText = elapsedMin !== null && elapsedMin < 1440
        ? `Son beslenme kaydı ${fClock} saatinde girildi${elapsedMin !== null ? ` (${fmtHoursMins(elapsedMin)} önce)` : ""}.`
        : `Bugün henüz beslenme kaydı girilmedi; en son kayıt ${fDate} ${fClock} tarihinde görünüyor.`;

      if (feedAn.hasEnoughData && weekly.feeding.activeDays >= 2 && weekly.feeding.avgDailyCount !== null) {
        if (todayFeeds.length - weekly.feeding.avgDailyCount >= 2) {
          feedText += ` Bugünkü ${todayFeeds.length} öğün, son ${weekly.feeding.activeDays} günün ${weekly.feeding.avgDailyCount} öğünlük ortalamasından farklı seyrediyor.`;
        } else if (feedAn.avgIntervalMin) {
          feedText += ` Son 7 günde kayıtlı günlerde ortalama ${fmtHoursMins(feedAn.avgIntervalMin)} aralıkla beslenme kaydedilmiş.`;
        }
      }

      if (feedAn.leftPct !== null && feedAn.rightPct !== null && (feedAn.totalLeftMin + feedAn.totalRightMin) > 0) {
        feedText += ` Emzirme sürelerinde sol taraf %${feedAn.leftPct}, sağ taraf %${feedAn.rightPct} oranında kaydedilmiş.`;
      }

      items.push({
        category: "feeding",
        icon: "🤱",
        title: "Beslenme takibi",
        text: feedText,
        actionLabel: "Beslenme ekle",
        actionTarget: "feeding"
      });
    } else {
      items.push({
        category: "feeding",
        icon: "🤱",
        title: "Beslenme kaydı bulunmuyor",
        text: "Henüz tamamlanmış beslenme kaydı olmadığı için sıklık ve taraf dağılımı değerlendirilemiyor.",
        actionLabel: "Beslenme ekle",
        actionTarget: "feeding"
      });
    }

    // 3. ONCELIK: GUNLUK BAKIM DEGERLENDIRMESI
    const missingCare = [];
    const morningPassed = nowTs >= tsFromClock(today, "09:00"); // gece boyunca eksik hatirlatma
    if (morningPassed) {
      if (todayMetrics.wetDiapers === 0 && todayMetrics.poopCount === 0) missingCare.push("bez değişimi");
      if (todayMetrics.tummyMin === 0) missingCare.push("karın üstü aktivitesi");
      getMedStatus(today).filter(m => m.due).forEach(m => missingCare.push(m.name));
    }

    const careParts = [];
    if (todayMetrics.wetDiapers > 0 || todayMetrics.poopCount > 0) {
      careParts.push(`Bugün ${todayMetrics.wetDiapers} ıslak bez${todayMetrics.poopCount > 0 ? ` ve ${todayMetrics.poopCount} kaka` : ""} kaydı girildi.`);
    }
    if (todayMetrics.tummyMin > 0) {
      careParts.push(`Karın üstü aktivite süresi toplam ${todayMetrics.tummyMin} dakika olarak kaydedildi.`);
    }
    if (missingCare.length > 0) {
      careParts.push(`Bugün ${missingCare.join(", ")} kaydı henüz bulunmuyor.`);
    }

    items.push({
      category: "care",
      icon: "🧷",
      title: "Günlük bakım özeti",
      text: careParts.join(" ") || "Yeni gün akşam uykusuyla başladı. Kayıt girdikçe bakım özeti burada oluşur.",
      actionLabel: missingCare.includes("bez değişimi") ? "Bez kaydı ekle" : "Karın üstü ekle",
      actionTarget: missingCare.includes("bez değişimi") ? "diaper" : "tummy"
    });

    return {
      hasEnoughData: true,
      emptyMessage: "",
      items: items.slice(0, 3)
    };
  }


  // =========================================================================
  // GELISIM MERKEZI MOTORU (v49) - Cevrimdisi, Geriye Donuk Uyumlu
  // =========================================================================

  const DEV_CATEGORIES = [
    { id: "motor", label: "Fiziksel ve Motor Gelişim", icon: "💪", color: "#c68538", bg: "#fbf1e4" },
    { id: "cognitive", label: "Bilişsel Gelişim", icon: "🧩", color: "#6b5b95", bg: "#efecf7" },
    { id: "language", label: "Dil ve İletişim Gelişimi", icon: "🗣️", color: "#4976a3", bg: "#e9f1f8" },
    { id: "social", label: "Sosyal ve Duygusal Gelişim", icon: "💛", color: "#4c7c59", bg: "#e9f3ec" }
  ];

  const DEV_MILESTONES_CATALOG = [
    // 0-3 Ay
    { id: "m-0-3-head", period: "0-3", ageLabel: "0–3 Ay", category: "motor", title: "Karın üstünde başını kısa süre kaldırma", desc: "Gözlem altında karın üstü dururken başını ve göğsünü hafifçe yukarı kaldırabilir." },
    { id: "m-0-3-track", period: "0-3", ageLabel: "0–3 Ay", category: "cognitive", title: "Hareket eden nesneleri gözle takip etme", desc: "Yüzleri ve yüksek kontrastlı nesneleri sağa sola yavaşça takip edebilir." },
    { id: "m-0-3-coo", period: "0-3", ageLabel: "0–3 Ay", category: "language", title: "Agulama ve yumuşak sesler çıkarma", desc: "Ağlama dışında 'agu', 'ooh' gibi sesli harf denemeleri yapabilir." },
    { id: "m-0-3-smile", period: "0-3", ageLabel: "0–3 Ay", category: "social", title: "Sosyal gülümseme", desc: "Tanıdık bir yüz veya sesle karşılaştığında bilinçli gülümsemeyle karşılık verebilir." },

    // 4-6 Ay (Mevcut donem)
    { id: "m-4-6-roll", period: "4-6", ageLabel: "4–6 Ay", category: "motor", title: "Sırtüstünden yana veya karın üstüne dönme", desc: "Oyun matı üzerinde ağırlığını aktararak yan dönme veya yuvarlanma denemeleri yapabilir." },
    { id: "m-4-6-reach", period: "4-6", ageLabel: "4–6 Ay", category: "motor", title: "Nesnelere uzanma ve iki elle kavrama", desc: "Uzattığınız yumuşak bir oyuncağa uzanıp kavrayabilir ve ağzına götürerek keşfedebilir." },
    { id: "m-4-6-cause", period: "4-6", ageLabel: "4–6 Ay", category: "cognitive", title: "Neden-sonuç ilişkisini fark etme", desc: "Çıngırağı salladığında ses çıktığını veya yere düşen nesneyi bakışıyla aramayı fark edebilir." },
    { id: "m-4-6-babble", period: "4-6", ageLabel: "4–6 Ay", category: "language", title: "Ses tonuna tepki ve hece denemeleri", desc: "İsmi söylendiğinde sese yönelebilir; 'ba', 'ma', 'da' gibi sessiz-sesli kombinasyonlar deneyebilir." },
    { id: "m-4-6-laugh", period: "4-6", ageLabel: "4–6 Ay", category: "social", title: "Kahkaha atma ve etkileşim arayışı", desc: "Oyun ve ce-ee etkinliklerinde yüksek sesle gülebilir, ebeveynin mimiklerine tepki verebilir." },

    // 7-9 Ay
    { id: "m-7-9-sit", period: "7-9", ageLabel: "7–9 Ay", category: "motor", title: "Desteksiz kısa süreli oturma", desc: "Dengeli biçimde ellerinden destek alarak veya desteksiz oturmaya başlayabilir." },
    { id: "m-7-9-perm", period: "7-9", ageLabel: "7–9 Ay", category: "cognitive", title: "Nesne sürekliliği", desc: "Örtü altına saklanan bir oyuncağın kaybolmadığını fark edip örtüyü kaldırabilir." },
    { id: "m-7-9-resp", period: "7-9", ageLabel: "7–9 Ay", category: "language", title: "Tekrarlı heceleme ve jestler", desc: "'Bababa', 'dedede' gibi tekrarlı heceler çıkarabilir ve el sallama gibi hareketleri taklit edebilir." },
    { id: "m-7-9-stranger", period: "7-9", ageLabel: "7–9 Ay", category: "social", title: "Tanıdık ve yabancıyı ayırt etme", desc: "Birincil bakım verenlere güçlü bağlılık gösterip yeni ortamlarda temkinli davranabilir." },

    // 10-12 Ay
    { id: "m-10-12-stand", period: "10-12", ageLabel: "10–12 Ay", category: "motor", title: "Tutunarak ayağa kalkma ve sıralama", desc: "Alçak ve sabit eşyalara tutunarak ayağa kalkabilir ve yan adımlar atabilir." },
    { id: "m-10-12-pincer", period: "10-12", ageLabel: "10–12 Ay", category: "cognitive", title: "Baş ve işaret parmağıyla kavrama", desc: "Büyük ve güvenli nesneleri parmak uçlarıyla kontrollü biçimde tutabilir ve kutuya koyabilir." },
    { id: "m-10-12-word", period: "10-12", ageLabel: "10–12 Ay", category: "language", title: "Anlamlı ilk kelime denemeleri", desc: "Basit yönergeleri ('gel', 'ver') anlayabilir ve 1–2 anlamlı kelime kullanmaya başlayabilir." },
    { id: "m-10-12-imitate", period: "10-12", ageLabel: "10–12 Ay", category: "social", title: "Ortak dikkat ve taklit oyunları", desc: "İlgisini çeken bir nesneyi işaret ederek ebeveyniyle paylaşabilir." }
  ];

  const DEV_ACTIVITIES_CATALOG = [
    {
      id: "act-0-3-contrast",
      period: "0-3",
      category: "cognitive",
      title: "Yüksek Kontrastlı Kart Takibi",
      desc: "Siyah-beyaz desenli büyük kartları bebeğin görüş mesafesinde yavaşça sağa ve sola hareket ettirin.",
      materials: "Büyük siyah-beyaz desenli kart veya bez kitap",
      duration: "3–5 dakika",
      safety: "Kartı göz hizasından 20–30 cm uzakta tutun; bebeğin yorulma sinyallerinde mola verin."
    },
    {
      id: "act-4-6-tummy-mirror",
      period: "4-6",
      category: "motor",
      title: "Kırılmaz Ayna ile Karın Üstü Oyun",
      desc: "Oyun matı üzerinde bebeğin önüne kırılmaz bebek aynası yerleştirerek başını kaldırmasını ve uzanmasını teşvik edin.",
      materials: "Yumuşak oyun matı, geniş kırılmaz bebek aynası",
      duration: "5–10 dakika (gözlem altında)",
      safety: "Her zaman doğrudan ebeveyn gözetiminde uygulayın; yatak/koltuk gibi yüksek yüzeylerde yapmayın."
    },
    {
      id: "act-4-6-peekaboo",
      period: "4-6",
      category: "social",
      title: "Yumuşak Tülbentle Ce-Ee Oyunu",
      desc: "İnce, nefes alabilen pamuklu bir tülbenti kendi yüzünüze veya bebeğin eline hafifçe örtüp açarak gülümseme ve bekleme oyunu oynayın.",
      materials: "İnce, nefes alabilen pamuklu müslin bez",
      duration: "5 dakika",
      safety: "Bebeğin yüzünü asla örtülü bırakmayın; yalnızca ebeveyn elindeyken anlık kullanın."
    },
    {
      id: "act-4-6-sound-echo",
      period: "4-6",
      category: "language",
      title: "Ses Taklidi ve Sohbet Sırası",
      desc: "Bebeğin çıkardığı sesleri sevgiyle tekrarlayın ve cevap vermesi için birkaç saniye sessizce bekleyerek sıra alma alışkanlığı kazandırın.",
      materials: "Malzeme gerekmez (göz teması ve ses tonu)",
      duration: "5–8 dakika",
      safety: "Sakin, dikkat dağıtıcı yüksek seslerden uzak bir ortam tercih edin."
    },
    {
      id: "act-7-9-hidden-toy",
      period: "7-9",
      category: "cognitive",
      title: "Örtü Altında Oyuncak Bulmaca",
      desc: "Büyük bir peluş oyuncağın yarısını pamuklu bir örtünün altına saklayıp bebeğin çekip bulmasına fırsat tanıyın.",
      materials: "Büyük tek parça peluş oyuncak, pamuklu örtü",
      duration: "5–10 dakika",
      safety: "Ağza sığabilecek küçük parçalı oyuncaklar kesinlikle kullanmayın."
    },
    {
      id: "act-10-12-cup-stack",
      period: "10-12",
      category: "motor",
      title: "Büyük Kapları İç İçe Koyma",
      desc: "BPA içermeyen büyük silikon kapları iç içe yerleştirip çıkararak el-göz koordinasyonunu destekleyin.",
      materials: "Büyük boy bebek silikon kapları",
      duration: "8–10 dakika",
      safety: "Kapların çapının bebeğin ağzına giremeyecek kadar büyük olduğundan emin olun ve gözetim altında oynatın."
    }
  ];

  const JOURNAL_PRESETS = [
    { label: "İlk gülümseme", category: "social" },
    { label: "İlk dönme", category: "motor" },
    { label: "İlk oturma", category: "motor" },
    { label: "İlk emekleme", category: "motor" },
    { label: "İlk adımlar", category: "motor" },
    { label: "İlk kelimeler", category: "language" },
    { label: "İlk ek gıda", category: "cognitive" },
    { label: "Özel an", category: "social" }
  ];

  function getBabyBirthDate() {
    if (currentState.birthDate === "") return "";
    return currentState.birthDate || currentState.babyBirthDate || BIRTH_DATE_ISO;
  }

  function getAgeMonthsAndDays(refDateKey) {
    const bDate = getBabyBirthDate();
    if (!bDate || !/^\d{4}-\d{2}-\d{2}$/.test(bDate)) {
      return { hasBirthDate: false, months: null, days: null, period: "4-6", label: "Doğum tarihi girilmedi" };
    }
    const target = refDateKey || getTrDateKey();
    const [by, bm, bd] = bDate.split("-").map(Number);
    const [ty, tm, td] = target.split("-").map(Number);
    let months = (ty - by) * 12 + (tm - bm);
    let days = td - bd;
    if (days < 0) {
      months -= 1;
      days += new Date(ty, tm - 1, 0).getDate();
    }
    if (months < 0) months = 0;
    if (days < 0) days = 0;

    let period = "4-6";
    if (months <= 3) period = "0-3";
    else if (months <= 6) period = "4-6";
    else if (months <= 9) period = "7-9";
    else period = "10-12";

    return {
      hasBirthDate: true,
      birthDate: bDate,
      months,
      days,
      period,
      label: `${months} ay ${days} günlük`
    };
  }

  // Eski listedeki sira -> gelisim merkezi adimi (karsiligi olmayanlar yok)
  const LEGACY_MILESTONE_MAP = {
    0: "m-0-3-head", 1: "m-4-6-roll", 2: "m-4-6-babble", 3: "m-4-6-reach",
    4: "m-4-6-laugh", 8: "m-0-3-smile", 9: "m-0-3-track"
  };

  function ensureDevCenterState(st) {
    if (!st.devCenter || typeof st.devCenter !== "object") {
      st.devCenter = {
        milestoneRecords: {},
        journalEntries: []
      };
    }
    if (!st.devCenter.milestoneRecords || typeof st.devCenter.milestoneRecords !== "object") {
      st.devCenter.milestoneRecords = {};
    }
    if (!Array.isArray(st.devCenter.journalEntries)) {
      st.devCenter.journalEntries = [];
    }
    // Eski 12 maddelik listede isaretlenenleri, karsiligi olan gelisim adimina aktar
    if (Array.isArray(st.milestones)) {
      const records = st.devCenter.milestoneRecords;
      const linked = new Set();
      st.milestones.forEach((checked, idx) => {
        const mId = LEGACY_MILESTONE_MAP[idx];
        const sameIdx = DEV_MILESTONES_CATALOG[idx];
        // Bu isaret eski surumde baska bir adimin kaydindan yazilmis olabilir
        const ambiguous = sameIdx && sameIdx.id !== mId && records[sameIdx.id] && records[sameIdx.id].updatedAt;
        if (checked && mId && !ambiguous) linked.add(mId);
      });
      // Eski surumun yanlis adima otomatik actigi kayitlar (elle kaydedilenlerde updatedAt var)
      Object.keys(records).forEach(mId => {
        const rec = records[mId];
        if (rec && !rec.updatedAt && !rec.note && !linked.has(mId)) delete records[mId];
      });
      linked.forEach(mId => {
        if (!records[mId]) records[mId] = { status: "completed", observedDate: getTrDateKey(), note: "" };
      });
    }
    return st.devCenter;
  }

  function getDevelopmentCenterData(selectedPeriod, refDateKey) {
    const dev = ensureDevCenterState(currentState);
    const delSet = new Set((currentState.deletedIds || []).map(String));
    const ageInfo = getAgeMonthsAndDays(refDateKey);
    const activePeriod = selectedPeriod || ageInfo.period || "4-6";

    const milestones = DEV_MILESTONES_CATALOG.map(m => {
      const rec = dev.milestoneRecords[m.id] || { status: "pending", observedDate: "", note: "" };
      return {
        ...m,
        status: rec.status || "pending", // pending | observed | completed
        observedDate: rec.observedDate || "",
        note: rec.note || ""
      };
    });

    const periodMilestones = milestones.filter(m => m.period === activePeriod);

    const categoryProgress = DEV_CATEGORIES.map(cat => {
      const catItems = milestones.filter(m => m.category === cat.id);
      const observedCount = catItems.filter(m => m.status === "observed").length;
      const completedCount = catItems.filter(m => m.status === "completed").length;
      const recordedCount = observedCount + completedCount;
      const pct = catItems.length ? Math.round((recordedCount / catItems.length) * 100) : 0;
      return {
        ...cat,
        total: catItems.length,
        observedCount,
        completedCount,
        recordedCount,
        pct
      };
    });

    const totalObserved = milestones.filter(m => m.status === "observed").length;
    const totalCompleted = milestones.filter(m => m.status === "completed").length;
    const overallPct = milestones.length ? Math.round(((totalObserved + totalCompleted) / milestones.length) * 100) : 0;

    const journalEntries = (dev.journalEntries || [])
      .filter(e => e && !delSet.has(String(e.id)))
      .sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")) || Number(b.createdAt || 0) - Number(a.createdAt || 0));

    const periodOrder = ["0-3", "4-6", "7-9", "10-12"];
    const curIdx = periodOrder.indexOf(ageInfo.period || "4-6");
    const nextPeriod = curIdx >= 0 && curIdx < periodOrder.length - 1 ? periodOrder[curIdx + 1] : null;
    const upcomingTitles = nextPeriod
      ? milestones.filter(m => m.period === nextPeriod).map(m => m.title)
      : [];

    const activities = DEV_ACTIVITIES_CATALOG.filter(a => a.period === activePeriod);

    return {
      ageInfo,
      activePeriod,
      categories: DEV_CATEGORIES,
      journalPresets: JOURNAL_PRESETS,
      allMilestones: milestones,
      periodMilestones,
      categoryProgress,
      summary: {
        totalObserved,
        totalCompleted,
        overallPct,
        journalCount: journalEntries.length,
        upcomingPeriod: nextPeriod,
        upcomingTitles
      },
      journalEntries,
      activities
    };
  }

  async function saveMilestoneStatus(milestoneId, status, observedDate, note, onStatus) {
    return mutate(st => {
      const dev = ensureDevCenterState(st);
      dev.milestoneRecords[milestoneId] = {
        status: status || "pending",
        observedDate: (status && status !== "pending") ? (observedDate || getTrDateKey()) : "",
        note: String(note || "").trim(),
        updatedAt: Date.now()
      };
      // Eski boolean dizisiyle senkron tut
      const idx = Number(Object.keys(LEGACY_MILESTONE_MAP).find(k => LEGACY_MILESTONE_MAP[k] === milestoneId) ?? -1);
      if (idx >= 0 && Array.isArray(st.milestones) && idx < st.milestones.length) {
        st.milestones[idx] = (status === "completed" || status === "observed");
      }
    }, onStatus);
  }

  async function saveJournalEntry(entry, onStatus) {
    return mutate(st => {
      const dev = ensureDevCenterState(st);
      const now = Date.now();
      const id = entry.id ? String(entry.id) : `devj-${now}`;
      const record = {
        id,
        date: entry.date || getTrDateKey(),
        title: String(entry.title || "").trim(),
        description: String(entry.description || "").trim(),
        category: entry.category || "social",
        photoDataUrl: entry.photoDataUrl || "",
        createdAt: Number(entry.createdAt) || now,
        updatedAt: now
      };
      const existingIdx = dev.journalEntries.findIndex(x => String(x.id) === id);
      if (existingIdx >= 0) {
        dev.journalEntries[existingIdx] = record;
      } else {
        dev.journalEntries.unshift(record);
      }
    }, onStatus);
  }

  async function deleteJournalEntry(id, onStatus) {
    const targetId = String(id);
    return mutate(st => {
      const dev = ensureDevCenterState(st);
      st.deletedIds = Array.from(new Set([...(st.deletedIds || []).map(String), targetId]));
      dev.journalEntries = dev.journalEntries.filter(x => String(x.id) !== targetId);
    }, onStatus);
  }

  async function setBabyBirthDate(isoDate, onStatus) {
    return mutate(st => {
      st.birthDate = isoDate ? String(isoDate).trim() : "";
    }, onStatus);
  }


  // =========================================================================
  // YUSUF AI VERI HAZIRLAMA VE SUPABASE EDGE FUNCTION ISTEMCISI (v55)
  // =========================================================================

  function computeWindowStats(days, refDateKey) {
    const endKey = refDateKey || getDayKey();
    const [y, m, d] = endKey.split("-").map(Number);
    const dailySeries = [];
    let sleepTotal = 0, sleepDays = 0;
    let feedTotal = 0, feedDays = 0;
    let wetTotal = 0, poopTotal = 0, diaperDays = 0;
    let tummyTotal = 0, tummyDays = 0;
    let activeDays = 0;
    let longestSleepDay = null;
    const series = { sleep: [], feed: [] };

    for (let i = days - 1; i >= 0; i--) {
      const dt = new Date(Date.UTC(y, m - 1, d - i));
      const key = dt.toISOString().slice(0, 10);
      const met = computeCompletedDayMetrics(key);
      if (met.hasData) activeDays += 1;
      if (met.sleepTotalMin > 0) {
        sleepTotal += met.sleepTotalMin;
        sleepDays += 1;
        series.sleep.push({ dateKey: key, v: met.sleepTotalMin });
        if (!longestSleepDay || met.sleepTotalMin > longestSleepDay.minutes) {
          longestSleepDay = { date: key, minutes: met.sleepTotalMin };
        }
      }
      if (met.feedsCount > 0) {
        feedTotal += met.feedsCount;
        feedDays += 1;
        series.feed.push({ dateKey: key, v: met.feedsCount });
      }
      if (met.wetDiapers > 0 || met.poopCount > 0) {
        wetTotal += met.wetDiapers;
        poopTotal += met.poopCount;
        diaperDays += 1;
      }
      if (met.tummyMin > 0) {
        tummyTotal += met.tummyMin;
        tummyDays += 1;
      }
      dailySeries.push({
        date: key,
        hasData: met.hasData,
        sleepMin: met.sleepTotalMin,
        feedCount: met.feedsCount,
        wetDiapers: met.wetDiapers,
        poopCount: met.poopCount,
        tummyMin: met.tummyMin
      });
    }

    return {
      periodDays: days,
      activeDays,
      missingDays: days - activeDays,
      sleep: {
        recordedDays: sleepDays,
        totalMin: sleepTotal,
        avgDailyMin: sleepDays > 0 ? Math.round(avgOf(finishedDays(series.sleep), x => x.v)) : null,
        longestSleepDay
      },
      feeding: {
        recordedDays: feedDays,
        totalCount: feedTotal,
        avgDailyCount: avgOf(finishedDays(series.feed), x => x.v)
      },
      care: {
        diaperRecordedDays: diaperDays,
        totalWet: wetTotal,
        totalPoop: poopTotal,
        tummyRecordedDays: tummyDays,
        totalTummyMin: tummyTotal
      },
      dailySeries
    };
  }

  function shiftDateKey(dateKey, deltaDays) {
    const [y, m, d] = dateKey.split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
    return dt.toISOString().slice(0, 10);
  }

  function buildAiContextPayload(refDateKey) {
    const today = refDateKey || getDayKey();
    const ageInfo = typeof getAgeMonthsAndDays === "function"
      ? getAgeMonthsAndDays(getTrDateKey())
      : { hasBirthDate: true, label: calcAgeText(), period: "4-6" };

    const last7 = computeWindowStats(7, today);
    const prev7 = computeWindowStats(7, shiftDateKey(today, -7));
    const last30 = computeWindowStats(30, today);
    const prev30 = computeWindowStats(30, shiftDateKey(today, -30));

    const weekly = getWeeklySummary(today);
    const sleepAn = getSleepAnalysis(today);
    const feedAn = getFeedingAnalysis(today);
    const devData = typeof getDevelopmentCenterData === "function"
      ? getDevelopmentCenterData(ageInfo.period, today)
      : null;

    // Yalnizca gerekli anonimlestirilmis/ozet veriler gonderilir (fotograflar ve ozel kimlik bilgileri haric)
    return {
      referenceDate: today,
      dayDefinition: "Gün, akşam uykusuyla başlar ve ertesi akşam uykusuna kadar sürer; tarihi sabahının tarihidir. Son gün henüz tamamlanmamıştır.",
      babyAge: ageInfo.hasBirthDate ? ageInfo.label : "Doğum tarihi girilmedi",
      agePeriod: ageInfo.period || "bilinmiyor",
      windows: {
        last7Days: last7,
        previous7Days: prev7,
        last30Days: last30,
        previous30Days: prev30
      },
      existingSmartAnalysis: {
        weeklySummary: weekly,
        sleepAnalysis: {
          avgSessionMin: sleepAn.avgDurationMin,
          avgNapMin: sleepAn.avgNapMin,
          avgNightSessionMin: sleepAn.avgNightMin,
          avgWakeIntervalMin: sleepAn.avgWakeIntervalMin,
          typicalBedtime: sleepAn.typicalBedtime,
          typicalWakeTime: sleepAn.typicalWakeTime
        },
        feedingAnalysis: {
          avgDailyCount: weekly.feeding.avgDailyCount,
          avgSessionMin: feedAn.avgSessionMin,
          avgIntervalMin: feedAn.avgIntervalMin,
          leftPct: feedAn.leftPct,
          rightPct: feedAn.rightPct
        }
      },
      developmentContext: devData ? {
        activePeriod: devData.activePeriod,
        observedCount: devData.summary.totalObserved,
        completedCount: devData.summary.totalCompleted,
        suggestedActivities: devData.activities.map(a => ({
          title: a.title,
          category: a.category,
          duration: a.duration,
          materials: a.materials
        }))
      } : null
    };
  }

  function getCloudConfig() {
    const db = getDbConfig();
    if (!db) return { url: "", anonKey: "", key: "" };
    return { url: db.url, anonKey: db.key, key: db.key };
  }

  async function askYusufAi({ mode = "chat", question = "", periodDays = 7, refDateKey } = {}) {
    try {
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      return { ok: false, error: "İnternet bağlantısı bulunmuyor. Yusuf AI için çevrimiçi bağlantı gereklidir." };
    }

    const cfg = getCloudConfig();
    if (!cfg.url || !cfg.key) {
      return { ok: false, error: "Supabase bağlantısı yapılandırılmamış. Sağ üstteki bulut (☁️) ikonundan proje ayarlarını kaydedin." };
    }

    const cleanUrl = cfg.url.replace(/\/+$/, "");
    const fnUrl = `${cleanUrl}/functions/v1/yusuf-ai`;
    const context = buildAiContextPayload(refDateKey);

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 22000);

    try {
      const resp = await fetch(fnUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "apikey": cfg.key,
          },
        body: JSON.stringify({ mode, question, periodDays, context }),
        signal: controller.signal
      });
      clearTimeout(timeoutId);

      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || data.error) {
        return {
          ok: false,
          error: data.error || `Yusuf AI servisine ulaşılamadı (HTTP ${resp.status}).`
        };
      }
      return {
        ok: true,
        answer: data.answer,
        model: data.model || "",
        context
      };
    } catch (err) {
      clearTimeout(timeoutId);
      if (err && err.name === "AbortError") {
        return { ok: false, error: "İstek zaman aşımına uğradı (22 sn). Lütfen tekrar deneyin." };
      }
      return { ok: false, error: "Yusuf AI Edge Function bağlantısı kurulamadı: " + (err && err.message ? err.message : String(err)) };
    }
    } catch (outerErr) {
      return { ok: false, error: "İstemci hazırlık hatası: " + (outerErr && outerErr.message ? outerErr.message : String(outerErr)) };
    }
  }

  global.YusufCore = {
    LEGACY_STORAGE_KEY,
    BACKUP_STORAGE_KEY,
    CANONICAL_KEY,
    DB_CFG_KEY,
    getTrDateKey,
    getTrTimeStr,
    parseClockToMin,
    formatMinToClock,
    calcAgeText,
    getState: () => currentState,
    setState,
    mutate,
    deleteLog,
    restoreLog,
    updateLog,
    resolvePastRange,
    getDbConfig,
    getCloudConfig,
    subscribe,
    sync,
    startAutoSync,
    isViewOnly,
    setViewOnly,
    isStorageOk: () => storageOk,
    hasUnsentChanges: () => dirty,
    getCloudUpdatedAt: () => cloudUpdatedMs,
    computeDaySummary,
    getDayKey,
    getMeds,
    getMedStatus,
    saveMed,
    getSleepQuestion,
    setSleepWake,
    getLogDayKey,
    getDayRange,
    dayKeyOfTs,
    shiftDateKey,
    getLatestCompletedSleep,
    getWeeklySummary,
    getSleepAnalysis,
    getFeedingAnalysis,
    getTrendAnalysis,
    getDailyInsights,
    getDailyAssistant,
    buildAiContextPayload,
    askYusufAi,
    getAgeMonthsAndDays,
    getDevelopmentCenterData,
    saveMilestoneStatus,
    saveJournalEntry,
    deleteJournalEntry,
    setBabyBirthDate,
    pushToCloud,
    pullFromCloud
  };
})(window);


// === BEBEK TARIFI GUVENLIK FILTRESI START ===
(function () {
  // Suphede kalinca tarif gosterilmez: yanlis ret yalnizca "tekrar deneyin" demektir.
  const SUFFIX = "\\p{L}*";
  const NUT = `(?:fındı[kğ]|fıstı[kğ]|ceviz|badem|kaju)${SUFFIX}`;

  // 12 ay altinda yasakli icerikler (butun Turkce ekleriyle)
  const BANNED = [
    `bal(?!ık|kab|kon|do(?!\\p{L})|on|sız)${SUFFIX}`,
    `tuz(?!suz|ak)${SUFFIX}`,
    `şeker(?!siz)${SUFFIX}`,
    `(?:inek\\s+)?süt(?!süz|un)${SUFFIX}`,
    `bulyon${SUFFIX}`, `hazır\\s+çorba${SUFFIX}`, `pekmez${SUFFIX}`, `reçel${SUFFIX}`, `çikolata${SUFFIX}`, `şuru[pb]${SUFFIX}`,
    `sosis${SUFFIX}`, `salam${SUFFIX}`, `sucu[kğ]${SUFFIX}`, `pastırma${SUFFIX}`,
    `kuruyemiş${SUFFIX}`, `kuru\\s+yemiş${SUFFIX}`, NUT,
    `(?:bütün|tam|tane)\\s+(?:üzüm|kiraz)${SUFFIX}`,
    `patlamış\\s+mısır${SUFFIX}`, `çiğ\\s+(?:havu[çc]|elma|yumurta)${SUFFIX}`
  ].join("|");

  const START = "(^|[^\\p{L}])", END = "(?!\\p{L})";
  const rx = (src, flags) => new RegExp(`${START}(?:${src})${END}`, flags);
  const BANNED_RX = rx(BANNED, "u");

  // Yasakli kelimeyi iceren ama guvenli olan ifadeler
  const SAFE_PHRASES = rx([
    `bal\\s+kaba[kğ]${SUFFIX}`,
    `(?:anne|devam|formül|formula)\\s+süt${SUFFIX}`, `süt\\s+ürün${SUFFIX}`,
    `tuzu(?:nu)?\\s+(?:alınmış|giderilmiş)`, `doğal\\s+şeker${SUFFIX}`,
    `(?:hindistan|muskat)\\s+ceviz${SUFFIX}`,
    `(?:çekilmiş|öğütülmüş)\\s+(?:çiğ\\s+)?${NUT}`,
    `${NUT}(?:\\s+içi)?\\s+(?:tozu|unu|ezmesi|püresi)${SUFFIX}`
  ].join("|"), "gu");

  // "Tuz, seker ve bal eklemeyin": yalnizca olumsuz fiile dogrudan bagli malzemeler sayilmaz
  const NEG_VERB = "(?:(?:eklen?|kullan(?:ıl)?|ver(?:il)?|koy|kon(?:ul)?|kat(?:ıl)?|tüket(?:il)?|içer|öner(?:il)?)" +
    "(?:m[ea](?:y[iı]n(?:[iı]z)?|m[ea]l[iı]\\p{L}*|d[ea]n(?!\\s+önce))?|m[ea]z\\p{L}*)|yok(?:tur)?|olmadan)";
  const ITEM = `(?:(?:ilave|rafine|ekstra)\\s+)?(?:${BANNED}|baharat|karabiber)`;
  const NEGATED = rx(`${ITEM}(?:(?:\\s*,\\s*|\\s+(?:ve|veya|ya\\s+da)\\s+)${ITEM})*` +
    `(?:\\s+(?:kesinlikle|asla|hiç|ilave|ilavesi))*\\s+${NEG_VERB}`, "gu");

  // Bogulma riski: yalnizca ezildigi veya bolundugu acikca yaziyorsa uygun
  const ROUND_FRUITS = ["üzüm", "kiraz", "vişne", "yaban\\s+mersini", "(?:çeri|kiraz)\\s+domates"].map(f => rx(f + SUFFIX, "u"));
  const CUT = /ikiye böl|dörde böl|dörde kes|uzunlamasına|ezin|ezip|ezerek|ezilmiş|ezilir|püre|blender|rondo/;

  function isRecipeSafeForBaby(recipe, ageMonths) {
    if (!recipe || typeof recipe !== "object") return false;
    if (ageMonths >= 12) return true;
    const list = v => (Array.isArray(v) ? v : (v ? [v] : []));
    const sentences = [recipe.title, recipe.shortDesc, ...list(recipe.ingredients), ...list(recipe.steps)]
      .flatMap(t => (t && typeof t === "object" ? JSON.stringify(t) : String(t || "")).toLocaleLowerCase("tr").split(/[.;!?\n]+/));

    const hasBanned = sentences.some(sentence =>
      BANNED_RX.test(sentence.replace(SAFE_PHRASES, "$1 ").replace(NEGATED, "$1 ")));
    if (hasBanned) return false;
    return ROUND_FRUITS.every(fruit => {
      const mentions = sentences.filter(s => fruit.test(s));
      return !mentions.length || mentions.some(s => CUT.test(s));
    });
  }

  window.YusufBabySafety = { isRecipeSafeForBaby };
})();
// === BEBEK TARIFI GUVENLIK FILTRESI END ===
