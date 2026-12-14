(function (global) {
  "use strict";

  const LEGACY_STORAGE_KEY = "yusuf_takip_v2";
  const BACKUP_STORAGE_KEY = "yusuf_state_backup";
  const CANONICAL_KEY = "yusuf_takip_state_v3";
  const DB_CFG_KEY = "yusuf_supabase_cfg_v1";
  const BIRTH_DATE_ISO = "2026-07-21";

  let isSavingLock = false;
  let lastLocalMutationAt = 0;

  function getTrDateKey(input) {
    const dt = input ? new Date(input) : new Date();
    if (Number.isNaN(dt.getTime())) return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Istanbul" }).format(new Date());
    return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Istanbul" }).format(dt);
  }

  function getTrTimeStr(input) {
    const dt = input ? new Date(input) : new Date();
    return new Intl.DateTimeFormat("tr-TR", {
      timeZone: "Europe/Istanbul",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false
    }).format(dt);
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
    const [by, bm, bd] = BIRTH_DATE_ISO.split("-").map(Number);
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

  function normalizeLog(raw) {
    if (!raw || typeof raw !== "object") return null;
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

  function persistAllStorageKeys(st) {
    const clean = sanitizeActiveTimers(st);
    clean.logs = mergeLogs(clean.logs, [], clean.deletedIds);
    const serialized = JSON.stringify(clean);
    try { localStorage.setItem(CANONICAL_KEY, serialized); } catch (_) {}
    try { localStorage.setItem(LEGACY_STORAGE_KEY, serialized); } catch (_) {}
    try { localStorage.setItem(BACKUP_STORAGE_KEY, serialized); } catch (_) {}
    currentState = clean;
    return currentState;
  }

  // Ilk acilista tum anahtarlari tutarli hale getir
  persistAllStorageKeys(currentState);

  function getDbConfig() {
    const raw = safeParseJson(localStorage.getItem(DB_CFG_KEY));
    if (!raw || !raw.url || !raw.key) return null;
    return {
      url: String(raw.url).replace(/\/+$/, ""),
      key: String(raw.key).trim(),
      table: String(raw.table || "baby_tracker_state").trim(),
      rowId: String(raw.rowId || "yusuf-erkam").trim()
    };
  }

  async function pushToCloud(onStatus) {
    const cfg = getDbConfig();
    if (!cfg) {
      if (onStatus) onStatus("Yerel mod");
      return false;
    }
    if (!navigator.onLine) {
      if (onStatus) onStatus("Çevrimdışı · Yerelde korundu");
      return false;
    }
    try {
      if (onStatus) onStatus("Eşitleniyor...");
      const res = await fetch(`${cfg.url}/rest/v1/${cfg.table}?on_conflict=id`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "apikey": cfg.key,
          "Authorization": `Bearer ${cfg.key}`,
          "Prefer": "resolution=merge-duplicates,return=minimal"
        },
        body: JSON.stringify([{
          id: cfg.rowId,
          payload: currentState,
          updated_at: new Date().toISOString()
        }])
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      if (onStatus) onStatus("Supabase güncel");
      return true;
    } catch (_) {
      if (onStatus) onStatus("Bağlantı hatası · Yerel korundu");
      return false;
    }
  }

  async function pullFromCloud(onUpdated, onStatus) {
    const cfg = getDbConfig();
    if (!cfg) {
      if (onStatus) onStatus("Yerel mod");
      return currentState;
    }
    if (!navigator.onLine) {
      if (onStatus) onStatus("Çevrimdışı · Yerel veri");
      return currentState;
    }
    const pullStartedAt = Date.now();
    try {
      const res = await fetch(`${cfg.url}/rest/v1/${cfg.table}?id=eq.${encodeURIComponent(cfg.rowId)}&select=payload,updated_at`, {
        headers: {
          "apikey": cfg.key,
          "Authorization": `Bearer ${cfg.key}`
        }
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const rows = await res.json();
      if (!Array.isArray(rows) || !rows.length || !rows[0].payload) {
        await pushToCloud(onStatus);
        return currentState;
      }
      // Pull sirasinda kullanici yeni kayit girdiyse once yereli buluta gonder
      if (lastLocalMutationAt > pullStartedAt) {
        await pushToCloud(onStatus);
        return currentState;
      }

      const remote = rows[0].payload;
      const mergedDeleted = Array.from(new Set([...(currentState.deletedIds || []), ...(remote.deletedIds || [])].map(String)));
      const mergedLogs = mergeLogs(currentState.logs, remote.logs || [], mergedDeleted);

      const merged = sanitizeActiveTimers({
        ...remote,
        ...currentState,
        logs: mergedLogs,
        deletedIds: mergedDeleted,
        dailySummaries: { ...(remote.dailySummaries || {}), ...(currentState.dailySummaries || {}) },
        activeSleepStart: currentState.activeSleepStart || remote.activeSleepStart || null,
        activeFeedSession: currentState.activeFeedSession || remote.activeFeedSession || null,
        activeFeedStart: currentState.activeFeedStart || remote.activeFeedStart || null,
        activeTummyStart: currentState.activeTummyStart || remote.activeTummyStart || null
      });

      persistAllStorageKeys(merged);
      if (onUpdated) onUpdated(currentState);
      if (onStatus) onStatus("Supabase güncel");
      return currentState;
    } catch (_) {
      if (onStatus) onStatus("Çevrimdışı · Yerel korundu");
      return currentState;
    }
  }

  // Gece yarisini asan uykular dahil belirli bir gune dusen gercek ozeti hesaplar
  function computeDaySummary(targetDateKey) {
    const dk = targetDateKey || getTrDateKey();
    const prevDk = shiftDateKey(dk, -1);
    const todayDk = getTrDateKey();
    const nowTs = Date.now();
    const logs = currentState.logs || [];

    let sleepTotalMin = 0;
    let nightSleepMin = 0;
    let napSleepMin = 0;
    let feedsCount = 0;
    let nursingMin = 0;
    let wetDiapers = 0;
    let poopCount = 0;
    let tummyMin = 0;

    logs.forEach(l => {
      const logDate = l.date || l.dateKey;
      const dur = Number(l.durationMin || 0);

      if (l.type === "sleep") {
        const stMin = parseClockToMin(l.time);
        if (logDate === dk) {
          if (stMin !== null && dur > 0 && stMin + dur > 1440) {
            // Gece yarisini asan uykunun sadece bugune dusen kismi
            const todayPortion = 1440 - stMin;
            sleepTotalMin += todayPortion;
            nightSleepMin += todayPortion;
          } else {
            sleepTotalMin += dur;
            if (stMin !== null && (stMin >= 1200 || stMin < 420)) nightSleepMin += dur;
            else napSleepMin += dur;
          }
        } else if (logDate === prevDk && stMin !== null && dur > 0 && stMin + dur > 1440) {
          // Dun gece baslayip bugune sarkan uyku suresi
          const spilloverMin = Math.min(dur, (stMin + dur) - 1440);
          sleepTotalMin += spilloverMin;
          nightSleepMin += spilloverMin;
        }
      }

      if (logDate === dk) {
        if (l.type === "feeding") {
          feedsCount += 1;
          nursingMin += dur;
        } else if (l.type === "diaper") {
          wetDiapers += Number(l.wet !== undefined ? l.wet : 1);
          if (l.dirty) poopCount += 1;
        } else if (l.type === "tummy") {
          tummyMin += dur;
        }
      }
    });

    // Devam eden aktif islemleri bugunun ozetine canli ekle
    if (dk === todayDk) {
      if (currentState.activeSleepStart) {
        const liveSleepMin = Math.max(0, Math.floor((nowTs - Number(currentState.activeSleepStart)) / 60000));
        sleepTotalMin += liveSleepMin;
      }
      if (currentState.activeFeedSession || currentState.activeFeedStart) {
        const sess = currentState.activeFeedSession;
        const liveSec = sess
          ? Number(sess.leftSec || 0) + Number(sess.rightSec || 0) + Math.max(0, Math.floor((nowTs - Number(sess.segmentStart || nowTs)) / 1000))
          : Math.max(0, Math.floor((nowTs - Number(currentState.activeFeedStart)) / 1000));
        nursingMin += Math.floor(liveSec / 60);
      }
      if (currentState.activeTummyStart) {
        tummyMin += Math.max(0, Math.floor((nowTs - Number(currentState.activeTummyStart)) / 60000));
      }
    }

    const manual = (currentState.dailySummaries && currentState.dailySummaries[dk]) || {};
    return {
      sleepTotalMin,
      nightSleepMin,
      napSleepMin,
      feedsCount,
      nursingMin,
      wetDiapers,
      poopCount,
      poopNote: poopCount > 0 ? `${poopCount} kaka` : "",
      tummyMin,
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

  async function mutate(mutatorFn, onStatus) {
    if (isSavingLock) return currentState;
    isSavingLock = true;
    try {
      lastLocalMutationAt = Date.now();
      mutatorFn(currentState);
      persistAllStorageKeys(currentState);
    } finally {
      isSavingLock = false;
    }
    await pushToCloud(onStatus);
    return currentState;
  }

  async function deleteLog(id, onStatus) {
    const targetId = String(id);
    return mutate(st => {
      st.deletedIds = Array.from(new Set([...(st.deletedIds || []).map(String), targetId]));
      st.logs = (st.logs || []).filter(item => String(item.id) !== targetId);
    }, onStatus);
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
    setState: (nextSt) => {
      lastLocalMutationAt = Date.now();
      return persistAllStorageKeys(nextSt);
    },
    mutate,
    deleteLog,
    computeDaySummary,
    getLatestCompletedSleep,
    pushToCloud,
    pullFromCloud
  };
})(window);
