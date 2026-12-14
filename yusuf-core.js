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

  const DEFAULT_SB_CFG = {
    url: "https://mgkplqxwmnvhikymvcrn.supabase.co",
    key: "sb_publishable_FkQV78ZQjJRTfTwkKsCj4w_ra33UA_J",
    table: "yusuf_state",
    rowId: "yusuf-erkam"
  };

  function getDbConfig() {
    const raw = safeParseJson(localStorage.getItem(DB_CFG_KEY)) || {};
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

  function buildSupabaseHeaders(key, extra = {}) {
    const cleanKey = String(key || "").trim();
    const headers = {
      "apikey": cleanKey,
      ...extra
    };
    if (cleanKey.startsWith("eyJ")) {
      headers["Authorization"] = `Bearer ${cleanKey}`;
    }
    return headers;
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
        devCenter: {
          milestoneRecords: {
            ...((remote.devCenter && remote.devCenter.milestoneRecords) || {}),
            ...((currentState.devCenter && currentState.devCenter.milestoneRecords) || {})
          },
          journalEntries: (() => {
            const map = new Map();
            [...((remote.devCenter && remote.devCenter.journalEntries) || []), ...((currentState.devCenter && currentState.devCenter.journalEntries) || [])]
              .forEach(item => {
                if (!item || mergedDeleted.includes(String(item.id))) return;
                const prev = map.get(String(item.id));
                if (!prev || Number(item.updatedAt || 0) >= Number(prev.updatedAt || 0)) map.set(String(item.id), item);
              });
            return Array.from(map.values());
          })()
        },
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


  // =========================================================================
  // AKILLI ANALIZ MOTORU (FAZ 1) - Cevrimdisi, Gercek Kayit Bazli Analiz
  // =========================================================================

  function computeCompletedDayMetrics(dk) {
    const prevDk = shiftDateKey(dk, -1);
    const delSet = new Set((currentState.deletedIds || []).map(String));
    const logs = (currentState.logs || []).filter(l => l && !delSet.has(String(l.id)));

    let hasAnyRecord = false;
    let sleepTotalMin = 0;
    let nightSleepMin = 0;
    let napSleepMin = 0;
    let sleepCount = 0;
    let feedsCount = 0;
    let nursingMin = 0;
    let leftMin = 0;
    let rightMin = 0;
    let wetDiapers = 0;
    let poopCount = 0;
    let tummyMin = 0;
    let vitaminDone = false;

    logs.forEach(l => {
      const logDate = l.date || l.dateKey;
      const dur = Math.max(0, Number(l.durationMin || 0));

      if (l.type === "sleep") {
        const stMin = parseClockToMin(l.time);
        if (logDate === dk) {
          hasAnyRecord = true;
          sleepCount += 1;
          if (stMin !== null && dur > 0 && stMin + dur > 1440) {
            const todayPortion = 1440 - stMin;
            sleepTotalMin += todayPortion;
            nightSleepMin += todayPortion;
          } else {
            sleepTotalMin += dur;
            if (stMin !== null && (stMin >= 1200 || stMin < 420)) nightSleepMin += dur;
            else napSleepMin += dur;
          }
        } else if (logDate === prevDk && stMin !== null && dur > 0 && stMin + dur > 1440) {
          hasAnyRecord = true;
          const spilloverMin = Math.min(dur, (stMin + dur) - 1440);
          sleepTotalMin += spilloverMin;
          nightSleepMin += spilloverMin;
        }
      }

      if (logDate === dk) {
        hasAnyRecord = true;
        if (l.type === "feeding") {
          feedsCount += 1;
          nursingMin += dur;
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
      leftMin,
      rightMin,
      wetDiapers,
      poopCount,
      tummyMin,
      vitaminDone
    };
  }

  function getWindowDays(refDateKey, count, offsetBack) {
    const endKey = shiftDateKey(refDateKey || getTrDateKey(), -(offsetBack || 0));
    const days = [];
    for (let i = count - 1; i >= 0; i--) {
      const dk = shiftDateKey(endKey, -i);
      days.push(computeCompletedDayMetrics(dk));
    }
    return days;
  }

  function avgOf(arr, selector) {
    if (!arr.length) return null;
    const sum = arr.reduce((acc, item) => acc + Number(selector(item) || 0), 0);
    return Math.round((sum / arr.length) * 10) / 10;
  }

  function getWeeklySummary(refDateKey) {
    const today = refDateKey || getTrDateKey();
    const days = getWindowDays(today, 7, 0);
    const recordedDaysList = days.filter(d => d.hasData);
    const recordedDays = recordedDaysList.length;
    const missingDays = 7 - recordedDays;

    const sleepDays = recordedDaysList.filter(d => d.sleepTotalMin > 0);
    const feedDays = recordedDaysList.filter(d => d.feedsCount > 0);
    const diaperDays = recordedDaysList.filter(d => d.wetDiapers > 0 || d.poopCount > 0);
    const tummyDays = recordedDaysList.filter(d => d.tummyMin > 0);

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
        avgDailyMin: sleepDays.length ? Math.round(avgOf(sleepDays, d => d.sleepTotalMin)) : null,
        dayOverDayDeltaMin: sleepDayDeltaMin
      },
      feeding: {
        activeDays: feedDays.length,
        totalCount: feedDays.reduce((a, b) => a + b.feedsCount, 0),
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
        totalTummyMin: tummyDays.reduce((a, b) => a + b.tummyMin, 0),
        avgDailyTummyMin: tummyDays.length ? Math.round(avgOf(tummyDays, d => d.tummyMin)) : null
      }
    };
  }

  function getSleepAnalysis(refDateKey) {
    const today = refDateKey || getTrDateKey();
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
        const isNight = stMin !== null ? (stMin >= 1200 || stMin < 420) : false;
        return { id: l.id, date, startTime: l.time, endTime: endClock, durationMin: dur, startTs, endTs, isNight };
      })
      .filter(s => s.date >= startWindow && s.date <= today)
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

    const nightStarts = nights.map(n => {
      const m = parseClockToMin(n.startTime);
      if (m === null) return null;
      return m < 720 ? m + 1440 : m;
    }).filter(v => v !== null);

    const morningWakes = nights.map(n => parseClockToMin(n.endTime)).filter(m => m !== null && m >= 300 && m <= 660);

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
    const today = refDateKey || getTrDateKey();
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
        return { id: l.id, date, time: l.time, ts, durationMin: dur, leftMin: lMin, rightMin: rMin };
      })
      .filter(f => f.date >= startWindow && f.date <= today)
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
      if (weekFeeds[i].date === weekFeeds[i - 1].date) {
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
    const today = refDateKey || getTrDateKey();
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
    const today = refDateKey || getTrDateKey();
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
        if (Math.abs(diff) >= 20) {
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
    const today = refDateKey || getTrDateKey();
    const nowTs = Date.now();
    const delSet = new Set((currentState.deletedIds || []).map(String));
    const logs = (currentState.logs || []).filter(l => l && !delSet.has(String(l.id)));

    const todayMetrics = computeCompletedDayMetrics(today);
    const weekly = getWeeklySummary(today);
    const sleepAn = getSleepAnalysis(today);
    const feedAn = getFeedingAnalysis(today);
    const latestSleep = getLatestCompletedSleep();

    const todayFeeds = logs
      .filter(l => l.type === "feeding" && (l.date || l.dateKey) === today)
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
      const dayPrefix = endDate === today ? `Bugün ${latestSleep.endClock}` : `${endDate} ${latestSleep.endClock}`;
      let detailSentence = `Son uyku kaydından (${dayPrefix}) sonra ${elapsedMin} dakika (${fmtHoursMins(elapsedMin)}) geçti.`;

      if (todayMetrics.sleepTotalMin > 0 && weekly.sleep.avgDailyMin !== null && weekly.sleep.activeDays >= 2) {
        const diff = todayMetrics.sleepTotalMin - weekly.sleep.avgDailyMin;
        if (Math.abs(diff) >= 25) {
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

      let feedText = fDate === today
        ? `Son beslenme kaydı ${fClock} saatinde girildi${elapsedMin !== null ? ` (${fmtHoursMins(elapsedMin)} önce)` : ""}.`
        : `Bugün henüz beslenme kaydı girilmedi; en son kayıt ${fDate} ${fClock} tarihinde görünüyor.`;

      if (feedAn.hasEnoughData && weekly.feeding.activeDays >= 2 && weekly.feeding.avgDailyCount !== null) {
        if (todayFeeds.length > 0 && Math.abs(todayFeeds.length - weekly.feeding.avgDailyCount) >= 2) {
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
    if (todayMetrics.wetDiapers === 0 && todayMetrics.poopCount === 0) missingCare.push("bez değişimi");
    if (todayMetrics.tummyMin === 0) missingCare.push("karın üstü aktivitesi");
    if (!todayMetrics.vitaminDone) missingCare.push("D vitamini");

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
      text: careParts.join(" "),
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
    // Geriye donuk uyumluluk: Eski 12 maddelik boolean milestones dizisinden isaretli olanlari koru
    if (Array.isArray(st.milestones)) {
      st.milestones.forEach((checked, idx) => {
        if (checked && DEV_MILESTONES_CATALOG[idx]) {
          const mId = DEV_MILESTONES_CATALOG[idx].id;
          if (!st.devCenter.milestoneRecords[mId]) {
            st.devCenter.milestoneRecords[mId] = {
              status: "completed",
              observedDate: getTrDateKey(),
              note: ""
            };
          }
        }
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
      const idx = DEV_MILESTONES_CATALOG.findIndex(x => x.id === milestoneId);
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
    const endKey = refDateKey || getTrDateKey();
    const [y, m, d] = endKey.split("-").map(Number);
    const dailySeries = [];
    let sleepTotal = 0, sleepDays = 0;
    let feedTotal = 0, feedDays = 0;
    let wetTotal = 0, poopTotal = 0, diaperDays = 0;
    let tummyTotal = 0, tummyDays = 0;
    let activeDays = 0;
    let longestSleepDay = null;

    for (let i = days - 1; i >= 0; i--) {
      const dt = new Date(Date.UTC(y, m - 1, d - i));
      const key = dt.toISOString().slice(0, 10);
      const met = computeCompletedDayMetrics(key);
      if (met.hasData) activeDays += 1;
      if (met.sleepTotalMin > 0) {
        sleepTotal += met.sleepTotalMin;
        sleepDays += 1;
        if (!longestSleepDay || met.sleepTotalMin > longestSleepDay.minutes) {
          longestSleepDay = { date: key, minutes: met.sleepTotalMin };
        }
      }
      if (met.feedCount > 0) {
        feedTotal += met.feedCount;
        feedDays += 1;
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
        feedCount: met.feedCount,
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
        avgDailyMin: sleepDays > 0 ? Math.round(sleepTotal / sleepDays) : null,
        longestSleepDay
      },
      feeding: {
        recordedDays: feedDays,
        totalCount: feedTotal,
        avgDailyCount: feedDays > 0 ? Number((feedTotal / feedDays).toFixed(1)) : null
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
    const today = refDateKey || getTrDateKey();
    const ageInfo = typeof getAgeMonthsAndDays === "function"
      ? getAgeMonthsAndDays(today)
      : { hasBirthDate: true, label: calcAgeText(today), period: "4-6" };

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
          avgDailyMin: sleepAn.avgDailyMin,
          avgSessionMin: sleepAn.avgSessionMin,
          longestSession: sleepAn.longestSession,
          nightRatioPct: sleepAn.nightRatioPct
        },
        feedingAnalysis: {
          avgDailyCount: feedAn.avgDailyCount,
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
    let url = "https://mgkplqxwmnvhikymvcrn.supabase.co";
    let anonKey = "";
    try {
      const rawCfg = localStorage.getItem("yusuf_cloud_cfg") || localStorage.getItem("sb_config") || localStorage.getItem("yusuf_sb_config");
      if (rawCfg) {
        const parsed = JSON.parse(rawCfg);
        if (parsed && parsed.url) url = parsed.url;
        if (parsed && (parsed.anonKey || parsed.key)) anonKey = parsed.anonKey || parsed.key;
      }
      url = localStorage.getItem("yusuf_sb_url") || localStorage.getItem("supabase_url") || localStorage.getItem("supabaseUrl") || url;
      anonKey = localStorage.getItem("yusuf_sb_key") || localStorage.getItem("supabase_anon_key") || localStorage.getItem("supabaseAnonKey") || anonKey;
      for (let i = 0; !anonKey && i < localStorage.length; i++) {
        const v = String(localStorage.getItem(localStorage.key(i)) || "");
        const m = v.match(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/);
        if (m) anonKey = m[0];
      }
    } catch (_) {}
    const cleanUrl = String(url || "").trim().replace(/\/+$/, "");
    const cleanKey = String(anonKey || "").trim();
    return { url: cleanUrl, anonKey: cleanKey, key: cleanKey };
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
    setState: (nextSt) => {
      lastLocalMutationAt = Date.now();
      return persistAllStorageKeys(nextSt);
    },
    mutate,
    deleteLog,
    computeDaySummary,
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


// === MEAL ASSISTANT V61 START ===
(function () {
  const MEAL_STORAGE_KEY = "yusuf_meal_assistant_v1";

  function defaultMealState() {
    return {
      FamilyMealPreferences: {
        allergies: "",
        dietaryRestrictions: "",
        dislikedIngredients: "",
        preferredStyle: "pratik ve ekonomik",
        householdSize: 3
      },
      SavedRecipes: [],
      WeeklyMealPlans: [],
      BabyFoodRecords: [],
      BabyFoodObservations: [],
      BabyReadiness: {
        confirmed: false,
        confirmedAt: null
      },
      SuggestedHistory: []
    };
  }

  function loadMealState() {
    try {
      const raw = localStorage.getItem(MEAL_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        return Object.assign(defaultMealState(), parsed);
      }
    } catch (_) {}
    return defaultMealState();
  }

  function saveMealState(st) {
    try {
      localStorage.setItem(MEAL_STORAGE_KEY, JSON.stringify(st));
    } catch (_) {}
    // Mevcut bulut senkronizasyonu varsa tetikle
    try {
      if (window.YusufCore && typeof window.YusufCore.syncToCloud === "function") {
        window.YusufCore.syncToCloud();
      }
    } catch (_) {}
    return st;
  }

  function getBabyProfileInfo() {
    let birthDate = "2026-07-21";
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        const val = localStorage.getItem(k) || "";
        const m = val.match(/"(?:birthDate|dob|dogumTarihi|babyBirthDate)"\s*:\s*"(\d{4}-\d{2}-\d{2})"/);
        if (m && m[1]) {
          birthDate = m[1];
          break;
        }
      }
    } catch (_) {}

    const dob = new Date(birthDate + "T00:00:00");
    const now = new Date();
    const diffDays = Math.max(0, Math.floor((now.getTime() - dob.getTime()) / 86400000));
    const ageMonths = Math.floor(diffDays / 30.4375);
    const remDays = Math.max(0, Math.round(diffDays - ageMonths * 30.4375));
    return { birthDate, ageDays: diffDays, ageMonths, remDays };
  }

  function filterBabyRecipeSafety(recipe, ageMonths) {
    if (!recipe || typeof recipe !== "object") return null;
    const text = [
      recipe.title,
      recipe.shortDesc,
      ...(Array.isArray(recipe.ingredients) ? recipe.ingredients : []),
      ...(Array.isArray(recipe.steps) ? recipe.steps : [])
    ].join(" ").toLowerCase();

    // 12 ay alti yasakli bilesen filtresi
    if (ageMonths < 12) {
      const banned = ["bal", "süzme bal", "çiçek balı", "kestane balı", "tuz", "rafine şeker", "toz şeker", "bütün fındık", "bütün ceviz", "bütün fıstık", "bütün üzüm", "inek sütü"];
      for (const word of banned) {
        const rx = new RegExp("(^|[^a-zçğıöşü])" + word + "([^a-zçğıöşü]|$)", "i");
        if (rx.test(text)) return null;
      }
    }
    return recipe;
  }

  async function callMealEdge(mode, context) {
    let baseUrl = "https://mgkplqxwmnvhikymvcrn.supabase.co";
    let anonKey = "";
    try {
      const rawCfg = localStorage.getItem("yusuf_cloud_cfg") || localStorage.getItem("sb_config");
      if (rawCfg) {
        const parsed = JSON.parse(rawCfg);
        if (parsed && parsed.url) baseUrl = parsed.url;
        if (parsed && (parsed.anonKey || parsed.key)) anonKey = parsed.anonKey || parsed.key;
      }
      baseUrl = localStorage.getItem("yusuf_sb_url") || localStorage.getItem("supabase_url") || baseUrl;
      anonKey = localStorage.getItem("yusuf_sb_key") || localStorage.getItem("supabase_anon_key") || anonKey;
    } catch (_) {}

    baseUrl = String(baseUrl || "").trim().replace(/\/+$/, "");
    const headers = { "Content-Type": "application/json" };
    if (anonKey) {
      headers["apikey"] = anonKey;
      headers["Authorization"] = "Bearer " + anonKey;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 28000);
    try {
      const res = await fetch(baseUrl + "/functions/v1/yusuf-ai", {
        method: "POST",
        headers,
        body: JSON.stringify({ mode, context }),
        signal: controller.signal
      });
      clearTimeout(timer);
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        return { ok: false, error: data.error || ("Sunucu yanıt hatası (" + res.status + ")") };
      }
      return { ok: true, result: data.result };
    } catch (e) {
      clearTimeout(timer);
      return { ok: false, error: e.name === "AbortError" ? "İstek zaman aşımına uğradı." : ("Bağlantı hatası: " + e.message) };
    }
  }

  window.YusufMealAssistant = {
    getState: loadMealState,
    saveState: saveMealState,
    getBabyProfile: getBabyProfileInfo,

    // Tercihler
    updatePreferences(prefs) {
      const st = loadMealState();
      st.FamilyMealPreferences = Object.assign({}, st.FamilyMealPreferences, prefs);
      return saveMealState(st);
    },

    // Hazir olus onayi
    setBabyReadiness(confirmed) {
      const st = loadMealState();
      st.BabyReadiness = {
        confirmed: Boolean(confirmed),
        confirmedAt: confirmed ? new Date().toISOString() : null
      };
      return saveMealState(st);
    },

    // Favori tarif CRUD
    toggleFavoriteRecipe(recipe, scope) {
      const st = loadMealState();
      const idx = st.SavedRecipes.findIndex(r => r.title === recipe.title && r.scope === scope);
      if (idx >= 0) {
        st.SavedRecipes.splice(idx, 1);
      } else {
        st.SavedRecipes.unshift(Object.assign({}, recipe, {
          id: "rec_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6),
          scope,
          savedAt: new Date().toISOString()
        }));
      }
      return saveMealState(st);
    },
    deleteFavoriteRecipe(id) {
      const st = loadMealState();
      st.SavedRecipes = st.SavedRecipes.filter(r => r.id !== id);
      return saveMealState(st);
    },

    // Haftalik menu CRUD
    saveWeeklyPlan(planItems, note) {
      const st = loadMealState();
      st.WeeklyMealPlans.unshift({
        id: "plan_" + Date.now(),
        createdAt: new Date().toISOString(),
        note: note || "Haftalık Menü",
        days: planItems
      });
      st.WeeklyMealPlans = st.WeeklyMealPlans.slice(0, 10);
      return saveMealState(st);
    },
    deleteWeeklyPlan(id) {
      const st = loadMealState();
      st.WeeklyMealPlans = st.WeeklyMealPlans.filter(p => p.id !== id);
      return saveMealState(st);
    },

    // Bebek ek gida kaydi CRUD
    addBabyFoodRecord(rec) {
      const st = loadMealState();
      const item = {
        id: "bf_" + Date.now() + "_" + Math.random().toString(36).slice(2, 5),
        foodName: String(rec.foodName || "").trim(),
        category: String(rec.category || "Sebze"),
        triedDate: rec.triedDate || new Date().toISOString().slice(0, 10),
        reaction: String(rec.reaction || "Sorunsuz"),
        notes: String(rec.notes || "").trim()
      };
      if (!item.foodName) return st;
      st.BabyFoodRecords.unshift(item);
      if (item.notes) {
        st.BabyFoodObservations.unshift({
          id: "obs_" + Date.now(),
          recordId: item.id,
          foodName: item.foodName,
          date: item.triedDate,
          observation: item.notes
        });
      }
      return saveMealState(st);
    },
    updateBabyFoodRecord(id, patch) {
      const st = loadMealState();
      const idx = st.BabyFoodRecords.findIndex(r => r.id === id);
      if (idx >= 0) {
        st.BabyFoodRecords[idx] = Object.assign({}, st.BabyFoodRecords[idx], patch);
      }
      return saveMealState(st);
    },
    deleteBabyFoodRecord(id) {
      const st = loadMealState();
      st.BabyFoodRecords = st.BabyFoodRecords.filter(r => r.id !== id);
      st.BabyFoodObservations = st.BabyFoodObservations.filter(o => o.recordId !== id);
      return saveMealState(st);
    },

    // AI Istekleri
    async generateFamilySuggestions(params) {
      const st = loadMealState();
      const excludedTitles = [
        ...st.SavedRecipes.filter(r => r.scope === "family").map(r => r.title),
        ...st.SuggestedHistory.slice(-25)
      ];
      const ctx = {
        requestType: params.requestType || "Bugün ne pişirsem?",
        mealType: params.mealType || "farketmez",
        ingredients: params.ingredients || [],
        budgetOrStyle: params.budgetOrStyle || st.FamilyMealPreferences.preferredStyle,
        preferences: st.FamilyMealPreferences,
        excludedTitles
      };
      const res = await callMealEdge("meal_family", ctx);
      if (res.ok && res.result) {
        const titles = (res.result.recipes || []).map(r => r.title).filter(Boolean);
        if (titles.length) {
          st.SuggestedHistory = Array.from(new Set([...st.SuggestedHistory, ...titles])).slice(-40);
          saveMealState(st);
        }
      }
      return res;
    },

    async generateBabyRecipes(params) {
      const st = loadMealState();
      const profile = getBabyProfileInfo();
      if (profile.ageMonths < 6 || !st.BabyReadiness.confirmed) {
        return {
          ok: true,
          result: {
            safetyBlocked: true,
            guidance: `Yusuf şu an ${profile.ageMonths} aylık (${profile.ageDays} günlük). Pediatrik rehberliğe göre ek gıda önerileri yalnızca 6. ay tamamlandığında ve yukarıdaki ebeveyn hazır oluş onayı işaretlendiğinde etkinleştirilir. İlk 6 ay yalnızca anne sütü (yokluğunda uygun formül mama) önerilir.`,
            recipes: []
          }
        };
      }
      const triedFoods = st.BabyFoodRecords.map(r => `${r.foodName} (${r.category}, ${r.reaction})`);
      const excludedTitles = st.SavedRecipes.filter(r => r.scope === "baby").map(r => r.title);
      const ctx = {
        ageMonths: profile.ageMonths,
        ageDays: profile.ageDays,
        readinessConfirmed: st.BabyReadiness.confirmed,
        focusCategory: params.category || "Genel",
        availableIngredients: params.ingredients || [],
        triedFoods,
        excludedTitles
      };
      const res = await callMealEdge("meal_baby", ctx);
      if (res.ok && res.result && Array.isArray(res.result.recipes)) {
        res.result.recipes = res.result.recipes
          .map(r => filterBabyRecipeSafety(r, profile.ageMonths))
          .filter(Boolean);
      }
      return res;
    }
  };
})();
// === MEAL ASSISTANT V61 END ===
