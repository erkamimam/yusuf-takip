/* ==========================================================================
   YUSUF TAKIP - ORTAK VERI MODELI, MIGRASYON & SUPABASE SENKRONIZASYON MOTORU
   ========================================================================== */
(function (global) {
  "use strict";

  const BIRTH_DATE = "2026-07-21";
  const TZ = "Europe/Istanbul";
  const CANONICAL_STATE_KEY = "yusuf_takip_state_v3";
  const LEGACY_BACKUP_KEY = "yusuf_takip_legacy_backup_v3";
  const DB_CFG_KEY = "yusuf_supabase_cfg_v1";
  const DEFAULT_SB_URL = "https://mgkplqxwmnvhikymvcrn.supabase.co";
  const DEFAULT_ROW_ID = "yusuf-erkam";

  const defaultState = {
    schemaVersion: 3,
    birthDate: BIRTH_DATE,
    activeSleepStart: null,
    activeTummyStart: null,
    activeFeedSide: null,
    activeFeedStart: null,
    activeFeedSession: null,
    lastSide: "R",
    growth: null,
    milestones: [false, false, false, false, false, false, false, false, false, false, false, false],
    exerciseChecks: {},
    dailySummaries: {},
    deletedIds: [],
    logs: []
  };

  function getTrDateKey(input) {
    const d = input ? new Date(input) : new Date();
    if (Number.isNaN(d.getTime())) {
      return new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(new Date());
    }
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: TZ,
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    }).format(d);
  }

  function getTrTimeStr(input) {
    const d = input ? new Date(input) : new Date();
    if (Number.isNaN(d.getTime())) return "00:00";
    return new Intl.DateTimeFormat("tr-TR", {
      timeZone: TZ,
      hour: "2-digit",
      minute: "2-digit",
      hour12: false
    }).format(d);
  }

  function calcAgeText(refDateKey) {
    const todayKey = refDateKey || getTrDateKey();
    const b = new Date(BIRTH_DATE + "T00:00:00");
    const r = new Date(todayKey + "T00:00:00");
    let months = (r.getFullYear() - b.getFullYear()) * 12 + (r.getMonth() - b.getMonth());
    let anchor = new Date(b.getFullYear(), b.getMonth() + months, b.getDate());
    if (anchor > r) {
      months -= 1;
      anchor = new Date(b.getFullYear(), b.getMonth() + months, b.getDate());
    }
    const days = Math.max(0, Math.round((r - anchor) / 86400000));
    return `${months} ay ${days} günlük`;
  }

  function normalizeType(t) {
    if (t === "feed") return "feeding";
    if (t === "care") return "vitamin";
    return t || "note";
  }

  function normalizeLogEntry(raw, fallbackIdx) {
    if (!raw || typeof raw !== "object") return null;
    const type = normalizeType(raw.type);
    const tsNum = Number(raw.ts || raw.endTs || raw.wakeTimestamp || (typeof raw.id === "number" ? raw.id : 0));
    const dateKey = (raw.date && /^\d{4}-\d{2}-\d{2}$/.test(raw.date))
      ? raw.date
      : ((raw.dateKey && /^\d{4}-\d{2}-\d{2}$/.test(raw.dateKey))
        ? raw.dateKey
        : (tsNum > 1700000000000 ? getTrDateKey(tsNum) : getTrDateKey()));
    const time = (raw.time && /^\d{2}:\d{2}/.test(raw.time))
      ? raw.time.slice(0, 5)
      : (tsNum > 1700000000000 ? getTrTimeStr(tsNum) : "09:00");
    const id = String(raw.id || `log-${dateKey}-${time}-${type}-${fallbackIdx || 0}`);

    return {
      ...raw,
      id,
      type,
      date: dateKey,
      dateKey,
      time,
      ts: tsNum > 1700000000000 ? tsNum : Date.parse(`${dateKey}T${time}:00+03:00`) || Date.now()
    };
  }

  function mergeLogs(listA, listB, deletedIds) {
    const delSet = new Set((deletedIds || []).map(String));
    const map = new Map();
    [...(listA || []), ...(listB || [])].forEach((item, idx) => {
      const norm = normalizeLogEntry(item, idx);
      if (!norm || delSet.has(norm.id)) return;
      const existing = map.get(norm.id);
      if (!existing) {
        map.set(norm.id, norm);
      } else {
        map.set(norm.id, { ...existing, ...norm });
      }
    });
    return Array.from(map.values()).sort((a, b) => (a.ts || 0) - (b.ts || 0));
  }

  function mergeStates(baseState, incomingState) {
    if (!incomingState || typeof incomingState !== "object") return baseState;
    const deletedIds = Array.from(new Set([
      ...(baseState.deletedIds || []).map(String),
      ...(incomingState.deletedIds || []).map(String)
    ]));
    return {
      ...defaultState,
      ...baseState,
      ...incomingState,
      birthDate: BIRTH_DATE,
      schemaVersion: 3,
      deletedIds,
      dailySummaries: {
        ...(baseState.dailySummaries || {}),
        ...(incomingState.dailySummaries || {})
      },
      exerciseChecks: {
        ...(baseState.exerciseChecks || {}),
        ...(incomingState.exerciseChecks || {})
      },
      milestones: Array.isArray(incomingState.milestones) && incomingState.milestones.length === 12
        ? incomingState.milestones.map((v, i) => Boolean(v || (baseState.milestones && baseState.milestones[i])))
        : (baseState.milestones || defaultState.milestones),
      logs: mergeLogs(baseState.logs, incomingState.logs, deletedIds)
    };
  }

  function loadAndMigrateLocalState() {
    let merged = structuredClone(defaultState);
    const candidateKeys = [
      CANONICAL_STATE_KEY,
      "yusuf_state_backup",
      "yusuf_takip_v2",
      "yusuf_state_cache"
    ];
    const snapshotForSafety = {};

    for (const key of candidateKeys) {
      try {
        const raw = localStorage.getItem(key);
        if (!raw) continue;
        snapshotForSafety[key] = raw;
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") {
          merged = mergeStates(merged, parsed);
        }
      } catch (_) {}
    }

    // Ilk geciste eski verilerin ham kopyasini guvenlik icin sakla
    try {
      if (Object.keys(snapshotForSafety).length > 0 && !localStorage.getItem(LEGACY_BACKUP_KEY)) {
        localStorage.setItem(LEGACY_BACKUP_KEY, JSON.stringify(snapshotForSafety));
      }
      localStorage.setItem(CANONICAL_STATE_KEY, JSON.stringify(merged));
    } catch (_) {}

    return merged;
  }

  function loadDbConfig() {
    try {
      const saved = JSON.parse(localStorage.getItem(DB_CFG_KEY) || "null");
      if (saved && (saved.url || saved.key)) {
        return {
          url: (saved.url || DEFAULT_SB_URL).replace(/\/+$/, ""),
          key: saved.key || "",
          rowId: saved.rowId || DEFAULT_ROW_ID
        };
      }
    } catch (_) {}

    // Eski anahtarlardan Supabase baglantisini otomatik kurtar
    let url = DEFAULT_SB_URL, key = "", rowId = DEFAULT_ROW_ID;
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      const v = localStorage.getItem(k) || "";
      if (v.startsWith("sb_publishable_") || v.startsWith("eyJ")) key = v;
      try {
        const obj = JSON.parse(v);
        if (obj && typeof obj === "object") {
          if (obj.url && obj.url.includes("supabase.co")) url = obj.url.replace(/\/+$/, "");
          if (obj.supabaseUrl && obj.supabaseUrl.includes("supabase.co")) url = obj.supabaseUrl.replace(/\/+$/, "");
          if (obj.key || obj.anonKey || obj.publishableKey) key = obj.key || obj.anonKey || obj.publishableKey;
          if (obj.rowId || obj.recordId || obj.syncId) rowId = obj.rowId || obj.recordId || obj.syncId;
        }
      } catch (_) {}
    }
    const cfg = { url, key, rowId };
    if (key) {
      try { localStorage.setItem(DB_CFG_KEY, JSON.stringify(cfg)); } catch (_) {}
    }
    return cfg;
  }

  let lastLocalMutationAt = 0;
  let state = loadAndMigrateLocalState();

  function saveLocalOnly() {
    lastLocalMutationAt = Date.now();
    state.logs = mergeLogs(state.logs, [], state.deletedIds);
    try {
      localStorage.setItem(CANONICAL_STATE_KEY, JSON.stringify(state));
      localStorage.setItem("yusuf_state_backup", JSON.stringify(state));
    } catch (_) {}
  }

  async function pushToCloud(onStatus) {
    saveLocalOnly();
    const cfg = loadDbConfig();
    if (!cfg.url || !cfg.key) {
      if (onStatus) onStatus("Yerel mod");
      return { ok: false, reason: "no_config" };
    }
    try {
      const res = await fetch(`${cfg.url}/rest/v1/yusuf_state?on_conflict=id`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "apikey": cfg.key,
          "Authorization": `Bearer ${cfg.key}`,
          "Prefer": "resolution=merge-duplicates,return=minimal"
        },
        body: JSON.stringify([{
          id: cfg.rowId || DEFAULT_ROW_ID,
          payload: state,
          updated_at: new Date().toISOString()
        }])
      });
      if (res.ok) {
        if (onStatus) onStatus("Supabase güncel");
        return { ok: true };
      }
      if (onStatus) onStatus(`DB hata (${res.status})`);
      return { ok: false, status: res.status };
    } catch (_) {
      if (onStatus) onStatus("Çevrimdışı (yerel)");
      return { ok: false, reason: "offline" };
    }
  }

  async function pullFromCloud(onUpdated, onStatus) {
    const cfg = loadDbConfig();
    if (!cfg.url || !cfg.key) {
      if (onStatus) onStatus("Yerel mod");
      return state;
    }
    const pullStartedAt = Date.now();
    try {
      const rowId = encodeURIComponent(cfg.rowId || DEFAULT_ROW_ID);
      const res = await fetch(`${cfg.url}/rest/v1/yusuf_state?id=eq.${rowId}&select=payload,updated_at`, {
        headers: {
          "apikey": cfg.key,
          "Authorization": `Bearer ${cfg.key}`
        }
      });
      if (!res.ok) {
        if (onStatus) onStatus(`DB hata (${res.status})`);
        return state;
      }
      const rows = await res.json();
      if (lastLocalMutationAt > pullStartedAt) {
        await pushToCloud(onStatus);
        return state;
      }
      if (Array.isArray(rows) && rows.length > 0 && rows[0].payload) {
        state = mergeStates(state, rows[0].payload);
        try {
          localStorage.setItem(CANONICAL_STATE_KEY, JSON.stringify(state));
          localStorage.setItem("yusuf_state_backup", JSON.stringify(state));
        } catch (_) {}
        if (onStatus) onStatus("Supabase güncel");
        if (onUpdated) onUpdated(state);
      } else {
        await pushToCloud(onStatus);
      }
    } catch (_) {
      if (onStatus) onStatus("Çevrimdışı (yerel)");
    }
    return state;
  }

  function computeDaySummary(dateKey) {
    const dKey = dateKey || getTrDateKey();
    const legacy = (state.dailySummaries && state.dailySummaries[dKey]) || {};
    const dayLogs = (state.logs || []).filter(l => (l.date || l.dateKey) === dKey);

    let sleepTotalMin = 0, nightSleepMin = 0, napSleepMin = 0;
    let feedsCount = 0, nursingMin = 0;
    let wetDiapers = 0, poopCount = 0;
    let tummyMin = 0, pumpMl = 0;

    for (const l of dayLogs) {
      const dur = Number(l.durationMin || 0);
      if (l.type === "sleep") {
        sleepTotalMin += dur;
        const hr = Number((l.time || "12:00").slice(0, 2));
        if (hr >= 20 || hr < 7) nightSleepMin += dur;
        else napSleepMin += dur;
      } else if (l.type === "feeding") {
        feedsCount += 1;
        nursingMin += dur;
      } else if (l.type === "diaper") {
        if (l.wet || /çiş/i.test(l.detail || l.title || "")) wetDiapers += 1;
        if (l.dirty || /kaka/i.test(l.detail || l.title || "")) poopCount += 1;
      } else if (l.type === "tummy") {
        tummyMin += dur;
      } else if (l.type === "pump") {
        pumpMl += Number(l.ml || 0);
      }
    }

    return {
      sleepTotalMin: sleepTotalMin || legacy.sleepTotalMin || 0,
      nightSleepMin: nightSleepMin || legacy.nightSleepMin || 0,
      napSleepMin: napSleepMin || legacy.napSleepMin || 0,
      feedsCount: feedsCount || legacy.feedsCount || 0,
      nursingMin: nursingMin || legacy.nursingMin || 0,
      wetDiapers: wetDiapers || legacy.wetDiapers || 0,
      poopNote: poopCount > 0 ? `${poopCount} kaka` : (legacy.poopNote || ""),
      tummyMin,
      pumpMl,
      note: legacy.note || ""
    };
  }

  global.YusufCore = {
    BIRTH_DATE,
    TZ,
    CANONICAL_STATE_KEY,
    DB_CFG_KEY,
    defaultState,
    getTrDateKey,
    getTrTimeStr,
    calcAgeText,
    normalizeType,
    normalizeLogEntry,
    mergeLogs,
    mergeStates,
    loadDbConfig,
    getState: () => state,
    setState: (next) => { state = mergeStates(state, next); saveLocalOnly(); return state; },
    mutate: async (fn, onStatus) => {
      if (typeof fn === "function") fn(state);
      return await pushToCloud(onStatus);
    },
    deleteLog: async (id, onStatus) => {
      const targetId = String(id);
      state.deletedIds = Array.from(new Set([...(state.deletedIds || []).map(String), targetId]));
      state.logs = (state.logs || []).filter(l => String(l.id) !== targetId);
      return await pushToCloud(onStatus);
    },
    pushToCloud,
    pullFromCloud,
    computeDaySummary
  };
})(window);
