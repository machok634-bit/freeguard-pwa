import { AUDIO_MANIFEST } from "./audio_manifest.js";
import { MBSR_CURRICULUM } from "./curriculum.js";
import { createStrictCameraController } from "./strict_camera.js";

const API_BASE = "https://1399613645-1b149ktql1.ap-guangzhou.tencentscf.com";
const TOKEN_KEY = "fg_guard_token_v1";
const LOCAL_STATE_KEY = "mbsr_local_state_v1";
const DIRTY_KEY = "mbsr_local_dirty_v1";
const PENDING_YOGA_KEY = "mbsr_pending_yoga_v1";
const IDB_NAME = "mbsr_offline_audio_v1";
const IDB_STORE = "tracks";
const IDB_HANDLE_STORE = "handles";
const SHORTCUT_NAME = "播放正念视频";

function relPathInsideRoot(localFile) {
  return String(localFile || "").replace(/^MBSR_8Week_Media\//, "");
}

const BODY_HOTSPOTS = [
  "头部/眉心", "下巴/咬牙", "喉咙发紧", "肩颈酸沉",
  "胸口/心跳", "胃腹紧缩", "腰背酸痛", "全身舒展",
];

const BODY_TAGS = ["平稳", "放松", "走神多但拉回了", "胸口微紧", "有点犯困", "比开始前更安稳"];

const GOALS_PRESETS = [
  "缓解日常压力与焦虑",
  "减少冲动性刷手机/娱乐",
  "提升专注力与情绪觉察",
  "改善睡眠与身体放松",
  "学着更温柔对待自己",
];

const INFORMAL_LABELS = {
  simple_awareness: "日常简单觉知",
  pleasant: "愉快事件日历",
  unpleasant: "不愉快事件日历",
  stop: "STOP 觉察",
  turning_toward: "转向困难",
  communication: "人际沟通日历",
  free: "慈悲与整合",
};

// ---------- 工具函数 ----------
function getToken() {
  return (localStorage.getItem(TOKEN_KEY) || "").trim();
}

function getLogicalTodayStr() {
  const now = new Date();
  const utcMs = now.getTime() + now.getTimezoneOffset() * 60000;
  const bj = new Date(utcMs + 8 * 3600000);
  if (bj.getHours() < 6) bj.setDate(bj.getDate() - 1);
  return bj.toISOString().slice(0, 10);
}

function getNowHHMM() {
  const now = new Date();
  const utcMs = now.getTime() + now.getTimezoneOffset() * 60000;
  const bj = new Date(utcMs + 8 * 3600000);
  return `${String(bj.getHours()).padStart(2, "0")}:${String(bj.getMinutes()).padStart(2, "0")}`;
}

function fmtMMSS(sec) {
  sec = Math.max(0, Math.floor(sec));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;",
  }[c]));
}

function showToast(msg, ms = 2800) {
  const el = document.getElementById("toast");
  if (!el) return;
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(window._mbsrToastTimer);
  window._mbsrToastTimer = setTimeout(() => el.classList.remove("show"), ms);
}

function findMediaById(mediaId) {
  const w0 = MBSR_CURRICULUM.week0;
  for (const v of w0.videos || []) {
    if (v.id === mediaId) return { item: v, week: 0, kind: "video" };
  }
  for (const r of w0.readings || []) {
    if (r.id === mediaId) return { item: r, week: 0, kind: "reading" };
  }
  for (const w of MBSR_CURRICULUM.weeks || []) {
    for (const v of w.videos || []) {
      if (v.id === mediaId) return { item: v, week: w.week, kind: "video" };
    }
    for (const r of w.readings || []) {
      if (r.id === mediaId) return { item: r, week: w.week, kind: "reading" };
    }
  }
  return null;
}

function countAllCoreMedia() {
  let total = (MBSR_CURRICULUM.week0.videos?.length || 0) + (MBSR_CURRICULUM.week0.readings?.length || 0);
  for (const w of MBSR_CURRICULUM.weeks || []) {
    total += (w.videos?.length || 0) + (w.readings?.length || 0);
  }
  return total;
}

function collectCompletedMediaSet(st) {
  const s = new Set();
  for (let w = 0; w <= 8; w++) {
    const ids = st?.weeks?.[String(w)]?.completed_media_ids || [];
    ids.forEach((id) => s.add(id));
  }
  return s;
}

// ---------- 颂钵音效合成（零外部依赖，兼容 iOS Safari） ----------
const Chime = (() => {
  let urls = null;
  let audioEl = null;

  function buildWav(freqs, durationSec, volume = 0.42) {
    const sampleRate = 22050;
    const total = Math.floor(sampleRate * durationSec);
    const buf = new ArrayBuffer(44 + total * 2);
    const v = new DataView(buf);
    const ws = (off, str) => { for (let i = 0; i < str.length; i++) v.setUint8(off + i, str.charCodeAt(i)); };
    ws(0, "RIFF"); v.setUint32(4, 36 + total * 2, true);
    ws(8, "WAVE"); ws(12, "fmt "); v.setUint32(16, 16, true);
    v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2, true);
    v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    ws(36, "data"); v.setUint32(40, total * 2, true);
    for (let i = 0; i < total; i++) {
      const t = i / sampleRate;
      const env = Math.min(1, t / 0.04) * Math.exp(-t * (3.0 / durationSec));
      let s = 0;
      freqs.forEach((f, idx) => { s += (1 / (idx + 1)) * Math.sin(2 * Math.PI * f * t); });
      const val = Math.max(-1, Math.min(1, s * 0.55 * volume * env));
      v.setInt16(44 + i * 2, Math.floor(val * 32767), true);
    }
    return URL.createObjectURL(new Blob([buf], { type: "audio/wav" }));
  }

  function ensure() {
    if (!audioEl) {
      audioEl = new Audio();
      audioEl.playsInline = true;
    }
    if (!urls) {
      urls = {
        soft: buildWav([432, 864, 1296], 2.4, 0.38),
        finish: buildWav([396, 528, 792], 3.4, 0.45),
      };
    }
  }

  function play(kind = "soft") {
    ensure();
    try {
      audioEl.pause();
      audioEl.currentTime = 0;
      audioEl.src = urls[kind] || urls.soft;
      const p = audioEl.play();
      if (p && p.catch) p.catch(() => {});
    } catch {}
  }

  return { ensure, play };
})();

// ---------- IndexedDB 本地离线音频库 ----------
const OfflineAudioDB = (() => {
  function openDB() {
    return new Promise((resolve, reject) => {
      if (!window.indexedDB) return reject(new Error("IndexedDB unavailable"));
      const req = indexedDB.open(IDB_NAME, 2);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE, { keyPath: "id" });
        }
        if (!db.objectStoreNames.contains(IDB_HANDLE_STORE)) {
          db.createObjectStore(IDB_HANDLE_STORE, { keyPath: "key" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function saveDirHandle(handle) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_HANDLE_STORE, "readwrite");
      tx.objectStore(IDB_HANDLE_STORE).put({ key: "root_dir", handle, name: handle.name, savedAt: Date.now() });
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error);
    });
  }

  async function getDirHandle() {
    try {
      const db = await openDB();
      return await new Promise((resolve) => {
        const tx = db.transaction(IDB_HANDLE_STORE, "readonly");
        const req = tx.objectStore(IDB_HANDLE_STORE).get("root_dir");
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
      });
    } catch {
      return null;
    }
  }

  async function saveTrack(id, file) {
    const db = await openDB();
    const buf = await file.arrayBuffer();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).put({
        id,
        name: file.name,
        type: file.type || "audio/mpeg",
        size: file.size,
        blob: new Blob([buf], { type: file.type || "audio/mpeg" }),
        savedAt: Date.now(),
      });
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error);
    });
  }

  async function getTrack(id) {
    try {
      const db = await openDB();
      return await new Promise((resolve) => {
        const tx = db.transaction(IDB_STORE, "readonly");
        const req = tx.objectStore(IDB_STORE).get(id);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
      });
    } catch {
      return null;
    }
  }

  async function listTrackIds() {
    try {
      const db = await openDB();
      return await new Promise((resolve) => {
        const tx = db.transaction(IDB_STORE, "readonly");
        const req = tx.objectStore(IDB_STORE).getAllKeys();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => resolve([]);
      });
    } catch {
      return [];
    }
  }

  return { saveTrack, getTrack, listTrackIds, saveDirHandle, getDirHandle };
})();

// ---------- Mac 桌面端本地目录持久化读取 ----------
const LocalDirBridge = (() => {
  let cachedHandle = null;
  let cachedName = "";

  async function init() {
    const rec = await OfflineAudioDB.getDirHandle();
    if (rec && rec.handle) {
      cachedHandle = rec.handle;
      cachedName = rec.name || rec.handle.name || "MBSR_8Week_Media";
    }
  }

  function hasBinding() { return !!cachedHandle; }
  function getName() { return cachedName; }

  async function pickRootDir() {
    if (!window.showDirectoryPicker) {
      showToast("当前浏览器不支持绑定本地目录；iPhone 请用「播放正念视频」快捷指令直开", 3200);
      return false;
    }
    try {
      const h = await window.showDirectoryPicker({ mode: "read" });
      cachedHandle = h;
      cachedName = h.name || "MBSR_8Week_Media";
      await OfflineAudioDB.saveDirHandle(h);
      showToast(`已永久绑定本地目录：${cachedName} ✅`);
      return true;
    } catch {
      return false;
    }
  }

  async function resolveFile(localFile) {
    if (!cachedHandle || !localFile) return null;
    try {
      if (cachedHandle.queryPermission) {
        let perm = await cachedHandle.queryPermission({ mode: "read" });
        if (perm !== "granted" && cachedHandle.requestPermission) {
          perm = await cachedHandle.requestPermission({ mode: "read" });
        }
        if (perm !== "granted") return null;
      }
      const rel = relPathInsideRoot(localFile);
      const parts = rel.split("/").filter(Boolean);
      let dir = cachedHandle;
      if (parts.length > 0 && cachedHandle.name !== "MBSR_8Week_Media") {
        try {
          dir = await cachedHandle.getDirectoryHandle("MBSR_8Week_Media");
        } catch {}
      }
      for (let i = 0; i < parts.length - 1; i++) {
        dir = await dir.getDirectoryHandle(parts[i]);
      }
      const fh = await dir.getFileHandle(parts[parts.length - 1]);
      return await fh.getFile();
    } catch {
      return null;
    }
  }

  return { init, hasBinding, getName, pickRootDir, resolveFile };
})();

// ---------- 状态模型、单调防丢合并与云端同步 ----------
function makeDefaultWeekEntry(startedDate = "") {
  return {
    started_date: startedDate,
    completed_date: "",
    formal_dates: [],
    formal_sessions_count: 0,
    spark_count: 0,
    completed_media_ids: [],
    reflection: null,
  };
}

function makeEmptyLocalState() {
  const today = getLogicalTodayStr();
  const weeks = {};
  for (let w = 0; w <= 8; w++) {
    weeks[String(w)] = makeDefaultWeekEntry("");
  }
  return {
    logical_date: today,
    config: {
      onboarded: false,
      goals: [],
      daily_anchor_time: "20:00",
      daily_anchor_cue: "晚饭后 1 小时",
      remind_enabled: false,
      sleep_warning_hour: 22,
      loose_sync_meditation: true,
      strict_mode_enabled: false,
      strict_deadline_hour: 10,
      strict_deadline_minute: 0,
      strict_penalty_minutes: 90,
      strict_temp_unlock_quota: 2,
      strict_temp_unlock_minutes: 10,
      strict_exempt_rest_day: true,
      strict_min_minutes: 20,
    },
    current_week: 0,
    graduated: false,
    graduated_at: "",
    weeks,
    formal_logs: [],
    informal_logs: [],
    stop_count_total: 0,
    audio_feedback: {},
    media_timestamps: {},
    history_log: [],
    personal_plan: null,
    meditation_sync: { daily_done: false, today_valid_minutes: 0, daily_target_minutes: 5 },
  };
}

function normalizeState(raw) {
  const base = makeEmptyLocalState();
  const st = (raw && typeof raw === "object") ? { ...base, ...raw } : base;
  st.config = { ...base.config, ...(raw?.config || {}) };
  st.weeks = st.weeks && typeof st.weeks === "object" ? { ...st.weeks } : {};
  for (let w = 0; w <= 8; w++) {
    const wk = String(w);
    st.weeks[wk] = { ...makeDefaultWeekEntry(""), ...(st.weeks[wk] || {}) };
    if (!Array.isArray(st.weeks[wk].formal_dates)) st.weeks[wk].formal_dates = [];
    if (!Array.isArray(st.weeks[wk].completed_media_ids)) st.weeks[wk].completed_media_ids = [];
  }
  // 将历史版本错误记在 weeks["1"] 的 w0_ 导学 ID 迁移到 weeks["0"]
  const w1Ids = st.weeks["1"].completed_media_ids || [];
  const strayW0 = w1Ids.filter((id) => String(id).startsWith("w0_"));
  if (strayW0.length) {
    st.weeks["0"].completed_media_ids = Array.from(new Set([...st.weeks["0"].completed_media_ids, ...strayW0]));
    st.weeks["1"].completed_media_ids = w1Ids.filter((id) => !String(id).startsWith("w0_"));
  }
  if (!Array.isArray(st.formal_logs)) st.formal_logs = [];
  if (!Array.isArray(st.informal_logs)) st.informal_logs = [];
  if (!Array.isArray(st.history_log)) st.history_log = [];
  if (!st.audio_feedback || typeof st.audio_feedback !== "object") st.audio_feedback = {};
  if (!st.media_timestamps || typeof st.media_timestamps !== "object") st.media_timestamps = {};
  st.meditation_sync = { ...base.meditation_sync, ...(st.meditation_sync || {}) };
  if (raw?.strict && typeof raw.strict === "object") {
    st.strict = raw.strict;
  } else {
    st.strict = {
      enabled: !!st.config.strict_mode_enabled,
      deadline_str: `${String(st.config.strict_deadline_hour ?? 10).padStart(2, "0")}:${String(st.config.strict_deadline_minute ?? 0).padStart(2, "0")}`,
      penalty_minutes: Number(st.config.strict_penalty_minutes || 90),
      temp_unlock_quota: Number(st.config.strict_temp_unlock_quota ?? 2),
      temp_unlock_minutes: Number(st.config.strict_temp_unlock_minutes || 10),
      exempt_rest_day: st.config.strict_exempt_rest_day !== false,
      exempt_today: false,
      min_minutes: Number(st.config.strict_min_minutes || 20),
      capture_interval_sec: 20,
      collage_frames: 6,
      pending_config: {},
      pending_target_date: "",
      pending_reasons: [],
      runtime: { lock_status: "UNLOCKED", temp_unlock_used: 0 },
      ai: { configured: false, model: "" },
      mac_online: false,
    };
  }
  st.current_week = Math.max(0, Math.min(8, Number(st.current_week || 0)));
  if (st.config.onboarded && st.current_week === 0) st.current_week = 1;
  if (st.current_week >= 1 && !st.weeks[String(st.current_week)].started_date) {
    st.weeks[String(st.current_week)].started_date = st.logical_date || getLogicalTodayStr();
  }
  st.week_progress = computeLocalProgress(st);
  return st;
}

function mergeLogArrays(arrA, arrB, kind, maxLen) {
  const out = [];
  const seen = new Set();
  const keyOf = (r) => {
    if (!r || typeof r !== "object") return "";
    if (r.id) return `id:${r.id}`;
    return kind === "formal"
      ? `f:${r.date || ""}:${r.time || ""}:${r.week || 0}:${r.practice_type || ""}:${r.duration_sec || 0}`
      : `i:${r.date || ""}:${r.time || ""}:${r.week || 0}:${r.calendar_type || ""}:${(r.event_summary || "").slice(0, 40)}`;
  };
  for (const list of [arrA || [], arrB || []]) {
    for (const item of list) {
      const k = keyOf(item);
      if (!k || seen.has(k)) continue;
      seen.add(k);
      out.push(item);
    }
  }
  out.sort((a, b) => {
    const ka = `${a.date || ""} ${a.time || ""}`;
    const kb = `${b.date || ""} ${b.time || ""}`;
    return kb.localeCompare(ka);
  });
  return out.slice(0, maxLen);
}

function mergeStatesLocally(localRaw, cloudRaw) {
  const local = normalizeState(localRaw);
  const cloud = normalizeState(cloudRaw);
  const out = normalizeState(cloud);

  out.config.onboarded = !!(cloud.config.onboarded || local.config.onboarded);
  if (!cloud.config.onboarded && local.config.onboarded) {
    out.config = { ...local.config, onboarded: true };
  } else if ((!out.config.goals || !out.config.goals.length) && local.config.goals?.length) {
    out.config.goals = [...local.config.goals];
  }

  out.current_week = Math.max(cloud.current_week || 0, local.current_week || 0);
  if (out.config.onboarded && out.current_week === 0) out.current_week = 1;
  out.graduated = !!(cloud.graduated || local.graduated);
  out.graduated_at = cloud.graduated_at || local.graduated_at || "";
  out.stop_count_total = Math.max(cloud.stop_count_total || 0, local.stop_count_total || 0);

  for (let w = 0; w <= 8; w++) {
    const wk = String(w);
    const cw = cloud.weeks[wk];
    const lw = local.weeks[wk];
    const starts = [cw.started_date, lw.started_date].filter(Boolean).sort();
    const fDates = Array.from(new Set([...(cw.formal_dates || []), ...(lw.formal_dates || [])])).sort();
    const mIds = Array.from(new Set([...(cw.completed_media_ids || []), ...(lw.completed_media_ids || [])]));
    const cwRef = cw.reflection && Object.values(cw.reflection).some((v) => String(v || "").trim()) ? cw.reflection : null;
    const lwRef = lw.reflection && Object.values(lw.reflection).some((v) => String(v || "").trim()) ? lw.reflection : null;
    out.weeks[wk] = {
      started_date: starts[0] || "",
      completed_date: cw.completed_date || lw.completed_date || "",
      formal_dates: fDates,
      formal_sessions_count: Math.max(cw.formal_sessions_count || 0, lw.formal_sessions_count || 0, fDates.length),
      spark_count: Math.max(cw.spark_count || 0, lw.spark_count || 0),
      completed_media_ids: mIds,
      reflection: cwRef || lwRef || null,
    };
  }

  out.formal_logs = mergeLogArrays(local.formal_logs, cloud.formal_logs, "formal", 120);
  out.informal_logs = mergeLogArrays(local.informal_logs, cloud.informal_logs, "informal", 150);
  out.audio_feedback = { ...(cloud.audio_feedback || {}), ...(local.audio_feedback || {}) };
  out.media_timestamps = { ...(cloud.media_timestamps || {}), ...(local.media_timestamps || {}) };
  out.history_log = Array.from(new Set([...(local.history_log || []), ...(cloud.history_log || [])])).slice(0, 60);
  if (cloud.strict) out.strict = cloud.strict;
  out.week_progress = computeLocalProgress(out);
  return out;
}

function hasMoreLocalProgress(localRaw, cloudRaw) {
  if (!localRaw || !cloudRaw) return false;
  const local = normalizeState(localRaw);
  const cloud = normalizeState(cloudRaw);
  if (local.config.onboarded && !cloud.config.onboarded) return true;
  if (local.current_week > cloud.current_week) return true;
  if (local.graduated && !cloud.graduated) return true;
  if ((local.stop_count_total || 0) > (cloud.stop_count_total || 0)) return true;
  for (let w = 0; w <= 8; w++) {
    const wk = String(w);
    const lMedia = new Set(local.weeks[wk].completed_media_ids || []);
    const cMedia = new Set(cloud.weeks[wk].completed_media_ids || []);
    for (const id of lMedia) if (!cMedia.has(id)) return true;
    const lDates = new Set(local.weeks[wk].formal_dates || []);
    const cDates = new Set(cloud.weeks[wk].formal_dates || []);
    for (const d of lDates) if (!cDates.has(d)) return true;
    const lRef = local.weeks[wk].reflection && Object.values(local.weeks[wk].reflection).some((v) => String(v || "").trim());
    const cRef = cloud.weeks[wk].reflection && Object.values(cloud.weeks[wk].reflection).some((v) => String(v || "").trim());
    if (lRef && !cRef) return true;
  }
  if ((local.formal_logs || []).length > (cloud.formal_logs || []).length) return true;
  if ((local.informal_logs || []).length > (cloud.informal_logs || []).length) return true;
  return false;
}

function buildMergeSnapshot(st) {
  return {
    config: st.config,
    current_week: st.current_week,
    graduated: st.graduated,
    graduated_at: st.graduated_at,
    stop_count_total: st.stop_count_total,
    weeks: st.weeks,
    formal_logs: st.formal_logs,
    informal_logs: st.informal_logs,
    audio_feedback: st.audio_feedback,
    media_timestamps: st.media_timestamps,
  };
}

let STATE = null;
let CACHED_AUDIO_IDS = new Set();
let ACTIVE_TAB = "today";
let JOURNEY_EXPANDED_WEEK = null;
let TIMELINE_FILTER = "all";
let EDITING_CONTRACT = false;
let CLOUD_REACHABLE = false;
let CLOUD_AUTH_OK = false;
let MUTATION_SEQ = 0;

function isDirty() {
  return localStorage.getItem(DIRTY_KEY) === "1";
}

function setDirty(flag) {
  try {
    if (flag) localStorage.setItem(DIRTY_KEY, "1");
    else localStorage.removeItem(DIRTY_KEY);
  } catch {}
}

function loadLocalFallback() {
  try {
    const raw = localStorage.getItem(LOCAL_STATE_KEY);
    if (raw) return normalizeState(JSON.parse(raw));
  } catch {}
  return makeEmptyLocalState();
}

function saveLocalMirror(st) {
  try {
    localStorage.setItem(LOCAL_STATE_KEY, JSON.stringify(st));
  } catch {}
}

function computeLocalProgress(st) {
  const cw = Number(st.current_week || 0);
  if (cw <= 0) {
    return {
      week: 0, days_elapsed: 0, formal_count: 0, target_formal_count: 6,
      practiced_today: false, is_rest_day: false, reflection_done: false,
      completed_media_count: 0, required_media_count: 0, core_media_done: false,
      can_advance: false, advance_blockers: [],
    };
  }
  const wk = (st.weeks && st.weeks[String(cw)]) || {};
  const today = st.logical_date || getLogicalTodayStr();
  const startStr = wk.started_date || today;
  const daysElapsed = Math.max(1, Math.floor((new Date(today) - new Date(startStr)) / 86400000) + 1);
  const fDates = Array.from(new Set(wk.formal_dates || []));
  const wData = MBSR_CURRICULUM.weeks.find((x) => x.week === cw);
  const reqIds = wData ? [...wData.videos.map((v) => v.id), ...wData.readings.map((r) => r.id)] : [];
  const doneSet = new Set(wk.completed_media_ids || []);
  const doneMediaCount = reqIds.filter((id) => doneSet.has(id)).length;
  const reflectionDone = !!(wk.reflection && Object.values(wk.reflection).some((v) => String(v || "").trim()));
  const blockers = [];
  if (cw < 8) {
    if (fDates.length < 6) blockers.push(`本周正式练习已完成 ${fDates.length}/6 天`);
    if (daysElapsed < 7) blockers.push(`自然跨度需满 7 天（当前第 ${daysElapsed}/7 天）`);
    if (cw === 4 && !reflectionDone) blockers.push("请先完成第 4 周中期自我评估");
  } else {
    if (daysElapsed < 5) blockers.push(`第 8 周收官建议满 5 天（当前第 ${daysElapsed}/5 天）`);
    if (!reflectionDone) blockers.push("请先完成第 8 周结课反思");
  }
  return {
    week: cw,
    days_elapsed: daysElapsed,
    formal_count: fDates.length,
    target_formal_count: cw === 8 ? 5 : 6,
    practiced_today: fDates.includes(today),
    is_rest_day: (cw < 8 && fDates.length >= 6 && !fDates.includes(today)) || (cw === 8 && daysElapsed >= 6),
    completed_media_count: doneMediaCount,
    required_media_count: reqIds.length,
    core_media_done: doneMediaCount >= reqIds.length,
    reflection_done: reflectionDone,
    can_advance: blockers.length === 0,
    advance_blockers: blockers,
  };
}

function updateSyncBanner() {
  const el = document.getElementById("syncStatus");
  if (!el) return;
  const dStr = (STATE && STATE.logical_date) || getLogicalTodayStr();
  const tok = getToken();
  el.classList.remove("warn", "ok");
  if (!CLOUD_REACHABLE) {
    el.textContent = `逻辑日 ${dStr} · 离线本机保存（联网自动同步）`;
    return;
  }
  if (!tok || !CLOUD_AUTH_OK) {
    el.classList.add("warn");
    el.textContent = !tok
      ? "⚠️ 仅本机保存（未绑定密钥 · 点此绑定云同步）"
      : "⚠️ 仅本机保存（密钥无效 · 点此重新绑定）";
    return;
  }
  if (isDirty()) {
    el.classList.add("warn");
    el.textContent = `逻辑日 ${dStr} · 待同步本机改动（点此重试）`;
    return;
  }
  el.classList.add("ok");
  el.textContent = `逻辑日 ${dStr} · 云端实时同步 ✅`;
}

async function apiCall(action, payload = {}, opts = {}) {
  const token = getToken();
  if (!token) {
    CLOUD_AUTH_OK = false;
    return { ok: false, noToken: true, authError: true };
  }
  try {
    const resp = await fetch(`${API_BASE}/?action=${encodeURIComponent(action)}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Guard-Token": token,
      },
      body: JSON.stringify({ action, token, ...payload }),
      keepalive: opts.keepalive !== false,
    });
    const data = await resp.json();
    CLOUD_REACHABLE = true;
    if (resp.status === 403 || (data && data.code === 403)) {
      CLOUD_AUTH_OK = false;
      return { ok: false, authError: true, status: 403, msg: data?.msg || "密钥无效" };
    }
    if (data && data.ok) {
      CLOUD_AUTH_OK = true;
    }
    return data || { ok: false };
  } catch (err) {
    CLOUD_REACHABLE = false;
    return { offline: true, ok: false, error: err.message };
  }
}

function applyLocalMutation(fn, extraLog = "") {
  if (!STATE) STATE = loadLocalFallback();
  MUTATION_SEQ += 1;
  fn(STATE);
  if (extraLog) {
    STATE.history_log = [`[${getLogicalTodayStr()} ${getNowHHMM()}] ${extraLog}`, ...(STATE.history_log || [])].slice(0, 60);
  }
  STATE = normalizeState(STATE);
  saveLocalMirror(STATE);
  setDirty(true);
  updateSyncBanner();
  return MUTATION_SEQ;
}

async function commitWithCloud(mutator, action, payload, opts = {}) {
  const seqAtStart = applyLocalMutation(mutator, opts.logText || "");
  renderAll();
  const res = await apiCall(action, payload, { keepalive: true });
  if (res.ok && res.mbsr) {
    if (MUTATION_SEQ === seqAtStart && !hasMoreLocalProgress(STATE, res.mbsr)) {
      STATE = normalizeState(res.mbsr);
      saveLocalMirror(STATE);
      setDirty(false);
    } else {
      // 期间又有新改动，做一次静默合并且后台 sync_merge
      STATE = normalizeState(mergeStatesLocally(STATE, res.mbsr));
      saveLocalMirror(STATE);
      pushLocalMergeQuietly();
    }
    updateSyncBanner();
    renderAll();
    if (opts.successToast) showToast(res.msg || opts.successToast, opts.toastMs || 2400);
    return res;
  }
  updateSyncBanner();
  renderAll();
  if (res.authError) {
    if (opts.authToast !== false) {
      showToast(res.noToken
        ? "已保存在本机（未绑定自由监督密钥，点顶部状态条可开启云同步）"
        : "已保存在本机（同步密钥无效，点顶部状态条重绑即可上云）", 3200);
    }
  } else if (res.offline) {
    if (opts.offlineToast) showToast(opts.offlineToast, 2200);
  } else if (res.msg && opts.warnOnReject !== false) {
    showToast(res.msg, 3000);
  }
  return res;
}

let MERGE_IN_FLIGHT = false;
async function pushLocalMergeQuietly() {
  if (MERGE_IN_FLIGHT || !STATE || !getToken()) return false;
  MERGE_IN_FLIGHT = true;
  const seqAtStart = MUTATION_SEQ;
  try {
    const res = await apiCall("mbsr_sync_merge", { snapshot: buildMergeSnapshot(STATE) });
    if (res.ok && res.mbsr) {
      if (MUTATION_SEQ === seqAtStart) {
        STATE = normalizeState(res.mbsr);
        saveLocalMirror(STATE);
        setDirty(false);
      } else {
        STATE = normalizeState(mergeStatesLocally(STATE, res.mbsr));
        saveLocalMirror(STATE);
      }
      updateSyncBanner();
      renderAll();
      return true;
    }
  } finally {
    MERGE_IN_FLIGHT = false;
  }
  return false;
}

let REFRESH_IN_FLIGHT = false;
let LAST_AUTO_REFRESH_MS = 0;
let BG_VERDICT_TIMER = null;
let BG_VERDICT_UNTIL_MS = 0;

function stopPendingVerdictRefresh() {
  if (BG_VERDICT_TIMER) {
    clearInterval(BG_VERDICT_TIMER);
    BG_VERDICT_TIMER = null;
  }
  BG_VERDICT_UNTIL_MS = 0;
}

function startPendingVerdictRefresh() {
  if (BG_VERDICT_TIMER) {
    BG_VERDICT_UNTIL_MS = Math.max(BG_VERDICT_UNTIL_MS, Date.now() + 180000);
    return;
  }
  const prevPracticed = !!STATE?.week_progress?.practiced_today;
  BG_VERDICT_UNTIL_MS = Date.now() + 180000;
  BG_VERDICT_TIMER = setInterval(async () => {
    if (Date.now() > BG_VERDICT_UNTIL_MS) {
      stopPendingVerdictRefresh();
      return;
    }
    if (document.visibilityState !== "visible") return;
    if (MBSRStrictCam && MBSRStrictCam.isActive && MBSRStrictCam.isActive()) return;
    await refresh(false);
    const hasPending = !!STATE?.strict?.runtime?.pending_vision_job;
    const nowPracticed = !!STATE?.week_progress?.practiced_today;
    if (!hasPending || (!prevPracticed && nowPracticed)) {
      stopPendingVerdictRefresh();
      if (!prevPracticed && nowPracticed) {
        showToast("🎉 Mac Codex 终审已通过，今日正念已完成！", 3600);
      } else {
        const lv = STATE?.strict?.runtime?.last_vision_verdict;
        if (lv && lv.passed === false && lv.reason) {
          showToast(lv.reason, 4000);
        }
      }
    }
  }, 4000);
}

async function refresh(manual = false) {
  if (REFRESH_IN_FLIGHT && !manual) return;
  REFRESH_IN_FLIGHT = true;
  LAST_AUTO_REFRESH_MS = Date.now();
  try {
    await LocalDirBridge.init();
    CACHED_AUDIO_IDS = new Set(await OfflineAudioDB.listTrackIds());
    const localSt = loadLocalFallback();
    if (!STATE) {
      STATE = localSt;
      renderAll();
    }

    const token = getToken();
    const headers = {};
    if (token) headers["X-Guard-Token"] = token;

    try {
      const resp = await fetch(`${API_BASE}/?action=mbsr_status&t=${Date.now()}`, { headers });
      const data = await resp.json();
      if (data && data.ok && data.mbsr) {
        CLOUD_REACHABLE = true;
        CLOUD_AUTH_OK = !!data.auth_ok;
        const cloudSt = normalizeState(data.mbsr);
        const needMerge = isDirty() || hasMoreLocalProgress(localSt, cloudSt);
        if (needMerge) {
          STATE = mergeStatesLocally(localSt, cloudSt);
          saveLocalMirror(STATE);
          setDirty(true);
          if (CLOUD_AUTH_OK) {
            const mergedOk = await pushLocalMergeQuietly();
            if (manual) showToast(mergedOk ? "已将本机记录合并同步至云端 ✅" : "合并同步稍后重试", 2200);
          } else if (manual) {
            showToast("已保留本机进度；绑定有效密钥后自动同步云端", 2600);
          }
        } else {
          STATE = cloudSt;
          saveLocalMirror(STATE);
          setDirty(false);
          if (manual) showToast("已同步云端最新进度 ✅", 1600);
        }
        updateSyncBanner();
        renderAll();
        if (STATE?.strict?.runtime?.pending_vision_job && !BG_VERDICT_TIMER) {
          startPendingVerdictRefresh();
        }
        return;
      }
    } catch {
      CLOUD_REACHABLE = false;
    }

    STATE = normalizeState(localSt);
    updateSyncBanner();
    if (manual) showToast("当前离线，所有改动均安全保存在本机", 2000);
    renderAll();
  } finally {
    REFRESH_IN_FLIGHT = false;
  }
}

// ---------- 课程日程与练习推算 ----------
function getPracticeForSlot(weekNum, slotIdx) {
  const wData = MBSR_CURRICULUM.weeks.find((w) => w.week === weekNum);
  if (!wData) return { primary: AUDIO_MANIFEST.silent30, fallback: AUDIO_MANIFEST.silent20 };
  const idx = Math.max(1, Math.min(6, slotIdx));
  const map = wData.practices || {};
  const spec = map[`day${idx}`] || map.default || { id: "sitting", alt20: "sitting_20m" };
  return {
    primary: AUDIO_MANIFEST[spec.id] || AUDIO_MANIFEST.sitting,
    fallback: spec.alt20 ? AUDIO_MANIFEST[spec.alt20] : null,
  };
}

function getTodayAndNextPracticeSpec(weekNum, prog) {
  const target = weekNum === 8 ? 5 : 6;
  const fCount = Number(prog.formal_count || 0);
  const currentIdx = prog.practiced_today
    ? Math.max(1, Math.min(target, fCount))
    : Math.min(target, fCount + 1);
  const nextIdx = prog.practiced_today
    ? (fCount < target ? fCount + 1 : null)
    : (fCount + 1 < target ? fCount + 2 : null);

  return {
    currentIdx,
    current: getPracticeForSlot(weekNum, currentIdx),
    nextIdx,
    next: nextIdx ? getPracticeForSlot(weekNum, nextIdx) : null,
  };
}

// ---------- 视图渲染 ----------
function renderSyncBannerHtml() {
  const tok = getToken();
  if (CLOUD_REACHABLE && tok && CLOUD_AUTH_OK && !isDirty()) return "";
  if (!CLOUD_REACHABLE) {
    return `
      <div class="sync-banner">
        <div style="font-weight:700;font-size:13.5px">📴 当前离线 · 记录已暂存本机</div>
        <div class="card-meta" style="margin-top:3px">联网后打开页面将自动把所有进度合并上传至云端，不会丢失。</div>
      </div>
    `;
  }
  if (!tok || !CLOUD_AUTH_OK) {
    return `
      <div class="sync-banner">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
          <div>
            <div style="font-weight:700;font-size:13.5px;color:var(--clay)">
              ${!tok ? "⚠️ 尚未绑定「自由监督」密钥" : "⚠️ 密钥验证未通过"}
            </div>
            <div class="card-meta" style="margin-top:2px">
              你昨晚的操作未同步上云，可能正是因为缺少有效密钥！现在所有进度已保护在本机，绑定密钥后立刻自动合并上云。
            </div>
          </div>
          <button class="btn btn-amber btn-sm" style="flex-shrink:0" onclick="MBSRApp.openTokenModal()">🔑 绑定</button>
        </div>
      </div>
    `;
  }
  if (isDirty()) {
    return `
      <div class="sync-banner">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
          <div style="font-size:13px">⏳ 有本机记录等待同步到云端</div>
          <button class="btn btn-sage btn-sm" onclick="MBSRApp.forceSyncNow()">☁️ 立即合并同步</button>
        </div>
      </div>
    `;
  }
  return "";
}

function renderAll() {
  if (!STATE) return;
  const cw = Number(STATE.current_week || 0);
  const isDay0Mode = cw === 0 || !STATE.config?.onboarded || EDITING_CONTRACT;
  const tabbar = document.getElementById("mainTabbar");
  const todayNavLabel = document.querySelector("#nav-today span:last-child");
  if (todayNavLabel) todayNavLabel.textContent = isDay0Mode ? "开营" : "今日";
  if (tabbar) tabbar.style.display = "block";

  if (isDay0Mode) {
    renderDay0(document.getElementById("view-day0"));
  }
  if (!isDay0Mode) {
    renderToday();
  }
  renderJourney();
  renderToolkit();
  renderProfile();
  switchTab(ACTIVE_TAB, true);
}

function switchTab(tab, silent = false) {
  ACTIVE_TAB = tab;
  const cw = Number(STATE?.current_week || 0);
  const isDay0Mode = cw === 0 || !STATE?.config?.onboarded || EDITING_CONTRACT;

  document.querySelectorAll(".page").forEach((p) => p.classList.remove("active"));
  document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));

  let targetPageId = `tab-${tab}`;
  if (tab === "today" && isDay0Mode) {
    targetPageId = "view-day0";
  }
  const page = document.getElementById(targetPageId);
  const nav = document.getElementById(`nav-${tab}`);
  if (page) page.classList.add("active");
  if (nav) nav.classList.add("active");

  const titles = {
    today: isDay0Mode ? "正念 8 周 · 开营准备" : "正念 8 周 · 今日",
    journey: "8 周全景路线",
    toolkit: "练习与急救工具",
    profile: "过往历程与档案",
  };
  document.getElementById("pageTitle").textContent = titles[tab] || "正念 8 周";
  if (!silent) window.scrollTo({ top: 0, behavior: "instant" });
}

function getMediaTimestampBadge(mediaId) {
  const ts = STATE?.media_timestamps?.[mediaId];
  if (!ts) return "";
  return `<span class="badge">✅ ${esc((ts.date || "").slice(5))} ${esc(ts.time || "")}</span>`;
}

function renderMediaItemCard(item, weekNum, isDone) {
  const tagBadge = item.mustWatch
    ? `<span class="badge clay">👁️ 必看画面/字幕</span>`
    : `<span class="badge">🎧 可当播客听</span>`;
  const tsBadge = isDone ? (getMediaTimestampBadge(item.id) || `<span class="badge">✅ 已看完</span>`) : "";
  return `
    <div class="media-item ${isDone ? "done" : ""}">
      <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;flex-wrap:wrap">
        <div class="media-title">${isDone ? "✅ " : ""}${esc(item.title)}</div>
        <div style="display:flex;gap:4px;flex-wrap:wrap">${tsBadge}${tagBadge}</div>
      </div>
      <div class="media-sub">${esc(item.speaker)} · ${esc(item.duration)} · ${esc(item.note || "")}</div>
      <div class="local-path">📁 ${esc(item.localFile)}</div>
      <div class="btn-row" style="margin-top:8px">
        <button class="btn ${isDone ? "btn-soft" : "btn-sage"} btn-sm" style="flex:1.5"
                onclick="MBSRTools.openMediaById('${item.id}')">
          ${isDone ? "▶ 再看一遍" : "▶ 一键直开本地（自动记录）"}
        </button>
        <label class="btn btn-soft btn-sm" style="cursor:pointer;flex:0.65">
          📂 手选
          <input type="file" accept="video/*,.mp4,.mov,.mkv" style="display:none"
                 onchange="MBSRTools.playPickedVideoById('${item.id}', this)" />
        </label>
        <button class="btn ${isDone ? "btn-soft" : "btn-amber"} btn-sm" style="flex:0.75"
                onclick="MBSRApp.toggleMedia('${item.id}', ${weekNum}, ${!isDone})">
          ${isDone ? "撤销已看" : "✅ 标记已看"}
        </button>
      </div>
    </div>
  `;
}

function renderReadingCard(r, weekNum, isDone) {
  const pts = (r.summaryPoints || []).map((p) => `<li>${esc(p)}</li>`).join("");
  const tsBadge = isDone ? (getMediaTimestampBadge(r.id) || `<span class="badge">✅ 已读完</span>`) : "";
  return `
    <div class="media-item ${isDone ? "done" : ""}">
      <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;flex-wrap:wrap">
        <div class="media-title">${isDone ? "✅ " : "📖 "}${esc(r.title)}</div>
        <div style="display:flex;gap:4px">${tsBadge}<span class="badge gray">3分钟精读</span></div>
      </div>
      <div class="media-sub">${esc(r.author)} · 本地：${esc(r.localFile)}</div>
      <div class="reading-summary">
        <strong>核心要点提炼：</strong>
        <ul>${pts}</ul>
      </div>
      <div class="btn-row" style="margin-top:8px">
        <button class="btn ${isDone ? "btn-soft" : "btn-sage"} btn-sm"
                onclick="MBSRTools.openMediaById('${r.id}')">📱 直开本地 PDF（自动记录）</button>
        <a class="btn btn-soft btn-sm" href="${esc(r.pdfUrl)}" target="_blank" rel="noopener"
           onclick="MBSRApp.autoMarkMedia('${r.id}')">📄 在线 PDF</a>
        <button class="btn ${isDone ? "btn-soft" : "btn-amber"} btn-sm"
                onclick="MBSRApp.toggleMedia('${r.id}', ${weekNum}, ${!isDone})">
          ${isDone ? "撤销已读" : "✅ 标记已读"}
        </button>
      </div>
    </div>
  `;
}

function renderDay0(container) {
  const cfg = STATE.config || {};
  const selectedGoals = new Set(cfg.goals || []);
  const w0 = MBSR_CURRICULUM.week0;
  const wk0Done = new Set((STATE.weeks?.["0"]?.completed_media_ids) || []);
  const doneCount = w0.videos.filter((v) => wk0Done.has(v.id)).length + w0.readings.filter((r) => wk0Done.has(r.id)).length;
  const totalW0 = w0.videos.length + w0.readings.length;
  const cw = Number(STATE.current_week || 0);

  container.innerHTML = `
    ${renderSyncBannerHtml()}
    ${EDITING_CONTRACT && cw >= 1 ? `
      <div style="margin-bottom:12px">
        <button class="btn btn-soft btn-sm" onclick="MBSRApp.exitEditContract()">← 返回第 ${cw} 周今日练习</button>
      </div>
    ` : ""}
    <div class="card hero">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
        <span class="badge">🌿 Day 0 · 开营准备</span>
        <span class="badge gray">导学已看 ${doneCount}/${totalW0}</span>
      </div>
      <h2 style="margin:8px 0 6px;font-size:20px">欢迎开启 8 周正念减压之旅</h2>
      <div class="card-meta" style="font-size:13.5px;color:var(--text)">${esc(w0.essence)}</div>
      <div class="reading-summary" style="margin-top:10px">
        <strong>防弃坑核心约定：</strong>
        <ul>
          <li>每周只需满 <strong>6 次</strong>正式练习且跨度满 7 天，断练<strong>不惩罚、不清零</strong>；</li>
          <li>点击视频或 PDF <strong>自动记录进度</strong>，零消耗 B 站 / YouTube 30 分钟娱乐额度；</li>
          <li>可随时点底部「🗺️ 路线」预览未来 8 周全部每日课程，或去「📖 档案」查看所有历史足迹。</li>
        </ul>
      </div>
      <div class="btn-row" style="margin-top:10px">
        <button class="btn btn-soft btn-sm" onclick="MBSRApp.switchTab('journey')">🗺️ 先预览完整 8 周课程计划 →</button>
      </div>
    </div>

    <div class="card">
      <div class="card-head">
        <div class="card-title">🎬 先看 3 个导学短片 & 1 篇概览（点开即自动记为已学）</div>
        <span class="badge">${doneCount}/${totalW0}</span>
      </div>
      ${w0.videos.map((v) => renderMediaItemCard(v, 0, wk0Done.has(v.id))).join("")}
      ${w0.readings.map((r) => renderReadingCard(r, 0, wk0Done.has(r.id))).join("")}
    </div>

    <div class="card">
      <div class="card-head">
        <div class="card-title">✍️ 签下你的 8 周个人契约</div>
        <span class="badge amber">${cfg.onboarded ? "已签约 ✅ 可随时调整" : "决定坚持率的关键一步"}</span>
      </div>
      <div style="font-size:13px;font-weight:600;margin-bottom:4px">1. 你最希望通过这 8 周改善什么？（可多选）</div>
      <div class="chip-wrap" id="day0GoalsWrap">
        ${GOALS_PRESETS.map((g) => `<span class="chip ${selectedGoals.has(g) ? "selected" : ""}" onclick="this.classList.toggle('selected')">${esc(g)}</span>`).join("")}
      </div>

      <div style="font-size:13px;font-weight:600;margin:12px 0 6px">2. 固定每天什么时候练？（绑定生活锚点最稳）</div>
      <div style="display:grid;grid-template-columns:130px 1fr;gap:8px">
        <input type="time" id="day0Time" value="${esc(cfg.daily_anchor_time || "20:00")}" />
        <input type="text" id="day0Cue" value="${esc(cfg.daily_anchor_cue || "晚饭后 1 小时")}" placeholder="触发场景，如：晚饭后/晨起洗漱后" />
      </div>

      <label style="display:flex;align-items:center;justify-content:space-between;margin-top:12px;font-size:13.5px">
        <span>到点未练时发送温柔邮件提醒（跳过休息日）</span>
        <input type="checkbox" id="day0Remind" ${cfg.remind_enabled ? "checked" : ""} />
      </label>

      <label style="display:flex;align-items:center;justify-content:space-between;margin-top:10px;font-size:13.5px">
        <span>练完正式练习，自动同步「自由监督」每日冥想达标</span>
        <input type="checkbox" id="day0LooseSync" ${cfg.loose_sync_meditation !== false ? "checked" : ""} />
      </label>

      <div class="reading-summary" style="margin-top:12px;background:var(--card-warm)">
        🧺 <strong>明天 Day 1 唯一实物准备</strong>：请提前备好 <strong>2 颗葡萄干</strong>（或坚果/蓝莓/黑巧）和 <strong>1 杯水</strong>。
      </div>

      ${(!getToken() || !CLOUD_AUTH_OK) ? `
        <div style="margin-top:12px">
          <div class="card-meta" style="margin-bottom:4px;color:var(--clay)">🔑 请粘贴「自由监督」GUARD_TOKEN，否则契约只能存在当前浏览器本机：</div>
          <input type="password" id="day0TokenInput" placeholder="粘贴自由监督 GUARD_TOKEN 以跨设备云端同步" />
        </div>
      ` : ""}

      <button class="btn btn-sage" style="margin-top:14px" onclick="MBSRApp.submitDay0()">
        ${cfg.onboarded ? "💾 保存契约更新并返回练习" : "🌿 立下契约，正式开启第 1 周"}
      </button>
    </div>
  `;
}

function getPendingYogaBanner() {
  try {
    const raw = localStorage.getItem(PENDING_YOGA_KEY);
    if (!raw) return "";
    const p = JSON.parse(raw);
    if (!p || !p.id || Date.now() - (p.ts || 0) > 6 * 3600000) {
      localStorage.removeItem(PENDING_YOGA_KEY);
      return "";
    }
    return `
      <div class="card warm">
        <div class="card-head">
          <div class="card-title">🧘 刚刚打开了「${esc(p.title)}」</div>
          <span class="badge amber">待打卡</span>
        </div>
        <div class="card-meta" style="margin-bottom:8px">如果已经跟着视频练完了，点下面直接记入今日正式练习并同步「自由监督」：</div>
        <div class="btn-row" style="margin-top:0">
          <button class="btn btn-sage btn-sm" onclick="MBSRApp.openPendingYogaCheckin()">✅ 我已练完 · 立即打卡</button>
          <button class="btn btn-soft btn-sm" onclick="MBSRApp.dismissPendingYoga()">稍后再练</button>
        </div>
      </div>
    `;
  } catch {
    return "";
  }
}

function renderStrictBannerHtml(cw, primary, prog) {
  const s = STATE?.strict || {};
  const rt = s.runtime || {};
  if (!s.enabled) {
    return `
      <div class="card" style="padding:10px 14px;display:flex;justify-content:space-between;align-items:center;gap:8px">
        <span class="card-meta">🛡️ 严格模式未开启（可设每日 10 点死线 + 手机电脑联锁 + AI 监考）</span>
        <button class="btn btn-soft btn-sm" onclick="MBSRApp.switchTab('toolkit')">去设置 →</button>
      </div>
    `;
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const quota = Number(s.temp_unlock_quota ?? 2);
  const used = Number(rt.temp_unlock_used || 0);
  const tempLeft = Math.max(0, quota - used);
  const tempMin = Number(s.temp_unlock_minutes || 10);

  if (rt.lock_status === "LOCKED") {
    const remSec = Math.max(0, Number(rt.lock_ends_ts || 0) - nowSec);
    return `
      <div class="strict-banner locked">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
          <div style="font-weight:800;color:var(--clay);font-size:15px">🔒 严格模式封锁中（手机 + 电脑同步）</div>
          <span class="badge clay" id="strictLockCountdown" data-ends="${rt.lock_ends_ts || 0}">${fmtMMSS(remSec)}</span>
        </div>
        <div class="card-meta" style="margin:6px 0 10px">
          今日 ${esc(s.deadline_str || "10:00")} 前未完成正式练习，已封锁娱乐/社交，仅放行基础刚需与正念页。完成摄像头练习验收立刻解锁！
        </div>
        <div class="btn-row" style="margin-top:0">
          <button class="btn btn-sage btn-sm" onclick="MBSRApp.startFormalPractice('${primary.id}', 'standard', ${cw})">
            📷 立即摆机位练「${esc(primary.title)}」解锁
          </button>
          ${tempLeft > 0 ? `
            <button class="btn btn-amber btn-sm" onclick="MBSRApp.requestTempUnlock()">
              🔓 临时解锁 ${tempMin} 分钟（剩 ${tempLeft}/${quota} 次）
            </button>
          ` : `<span class="badge gray">今日临时解锁次数已用完</span>`}
        </div>
      </div>
    `;
  }

  if (rt.lock_status === "TEMP_UNLOCKED") {
    const remSec = Math.max(0, Number(rt.temp_unlock_ends_ts || 0) - nowSec);
    return `
      <div class="strict-banner temp">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
          <div style="font-weight:800;color:#8B5329;font-size:15px">⏳ 临时解锁生效中（已停表暂停封锁）</div>
          <span class="badge amber" id="strictTempCountdown" data-ends="${rt.temp_unlock_ends_ts || 0}">${fmtMMSS(remSec)}</span>
        </div>
        <div class="card-meta" style="margin:6px 0 10px">
          请在倒计时结束前完成摆机位正式练习与视觉验收，否则将自动恢复手机与电脑剩余封锁！（今日剩 ${tempLeft}/${quota} 次临时解锁）
        </div>
        <button class="btn btn-sage btn-sm" onclick="MBSRApp.startFormalPractice('${primary.id}', 'standard', ${cw})">
          📷 立刻开始正式练习并通过验收
        </button>
      </div>
    `;
  }

  if (prog.practiced_today) {
    const lv = rt.last_vision_verdict;
    return `
      <div class="strict-banner">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
          <div style="font-weight:700;color:var(--sage-dark)">✅ 今日严格模式已达标（安全解锁）</div>
          <span class="badge">死线 ${esc(s.deadline_str || "10:00")} 已过关</span>
        </div>
        ${lv?.brief_comment ? `<div class="card-meta" style="margin-top:4px">AI 评语：${esc(lv.brief_comment)}</div>` : ""}
      </div>
    `;
  }

  if (s.exempt_today) {
    return `
      <div class="strict-banner">
        <div style="font-weight:700;color:var(--sage-dark)">🌴 今日为第 7 天休息日，严格模式已自动豁免</div>
        <div class="card-meta" style="margin-top:4px">本周已满 6 次正式练习，今天不会被 10 点死线封锁；也可自由练或做 1 分钟试跑。</div>
      </div>
    `;
  }

  const dlSec = Math.max(0, Number(s.deadline_ts || 0) - nowSec);
  return `
    <div class="strict-banner">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
        <div style="font-weight:700;color:var(--sage-dark)">🛡️ 严格模式守卫中 · 每日 ${esc(s.deadline_str || "10:00")} 死线</div>
        <span class="badge amber" id="strictDeadlineCountdown" data-ends="${s.deadline_ts || 0}">${dlSec > 0 ? `距截止 ${fmtMMSS(dlSec)}` : "已到截止点"}</span>
      </div>
      <div class="card-meta" style="margin-top:5px">
        须在 ${esc(s.deadline_str || "10:00")} 前通过摄像头抓拍+视觉 AI 完成正式练习（至少 ${s.min_minutes || 20}m，逾期将同步封锁手机+电脑 ${s.penalty_minutes || 90} 分钟）。
      </div>
    </div>
  `;
}

function renderToday() {
  const el = document.getElementById("tab-today");
  const cw = Number(STATE.current_week || 1);
  const prog = STATE.week_progress || computeLocalProgress(STATE);
  const wData = MBSR_CURRICULUM.weeks.find((w) => w.week === cw) || MBSR_CURRICULUM.weeks[0];
  const wkState = (STATE.weeks && STATE.weeks[String(cw)]) || {};
  const doneMedia = new Set(wkState.completed_media_ids || []);
  const fDates = Array.from(new Set(wkState.formal_dates || []));

  const dots = [];
  for (let i = 0; i < prog.target_formal_count; i++) {
    dots.push(`<div class="puzzle-dot ${i < prog.formal_count ? "filled" : ""}"></div>`);
  }

  const slotInfo = getTodayAndNextPracticeSpec(cw, prog);
  const primary = slotInfo.current.primary;
  const fallback = slotInfo.current.fallback;
  const cachedMark = CACHED_AUDIO_IDS.has(primary.id) ? `<span class="badge">⚡ 已离线缓存</span>` : "";

  const medSync = STATE.meditation_sync || {};
  const syncChip = medSync.daily_done
    ? `<span class="badge">🛡️ 自由监督今日冥想已达标 (${medSync.today_valid_minutes}m)</span>`
    : `<span class="badge gray">🛡️ 自由监督同步待完成</span>`;

  const datePillsHtml = fDates.length
    ? `<div class="date-pills">${fDates.map((d) => `<span class="date-pill">✅ ${esc(d.slice(5))}</span>`).join("")}</div>`
    : `<div class="card-meta" style="margin-top:6px">本周还没有正式练习打卡记录，今天就是第 1 块拼图！</div>`;

  let progressCard = `
    <div class="card ${prog.is_rest_day ? "rest" : "hero"}">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
        <span class="badge">${esc(wData.title)} · 第 ${prog.days_elapsed} 天</span>
        ${syncChip}
      </div>
      <div style="margin-top:8px;font-weight:700;font-size:15px">
        本周正式练习拼图：${prog.formal_count} / ${prog.target_formal_count} 天
        ${prog.practiced_today ? "（今日已达成 ✅）" : ""}
      </div>
      <div class="puzzle-row">${dots.join("")}</div>
      ${datePillsHtml}
      <div class="card-meta" style="margin-top:8px">${esc(wData.essence)}</div>
      ${prog.is_rest_day ? `
        <div class="reading-summary" style="margin-top:10px;background:#FFFDF9">
          🌴 <strong>今日是本周自由休息日</strong>：你已经攒够本周主要剂量！今天 0 强制任务，可补看未学视频，或放心休息；跨度满 7 天即可解锁下一周。
        </div>
      ` : ""}
      ${prog.can_advance ? `
        <button class="btn btn-amber" style="margin-top:12px" onclick="MBSRApp.advanceWeek()">
          ${cw < 8 ? (prog.is_rest_day ? `✨ 提前解锁第 ${cw + 1} 周（今日仍享休息日豁免）→` : `✨ 本周已圆满！解锁第 ${cw + 1} 周 →`) : "🎓 完成第 8 周毕业仪式 →"}
        </button>
      ` : `
        <div class="card-meta" style="margin-top:10px">
          📌 解锁下一周条件：${prog.advance_blockers.length ? esc(prog.advance_blockers.join("；")) : "已全部满足"}
        </div>
      `}
    </div>
  `;

  let reflectionBanner = "";
  if (cw === 4 && prog.formal_count >= 5 && !prog.reflection_done) {
    reflectionBanner = `
      <div class="card warm">
        <div class="card-title">📝 第 4 周半程里程碑</div>
        <div class="card-meta" style="margin:6px 0 10px">第 4 周快结束啦，花 2 分钟填好 3 个中期自评问题即可解锁第 5 周。</div>
        <button class="btn btn-amber btn-sm" onclick="MBSRApp.switchTab('profile')">去填写中期自我评估 →</button>
      </div>
    `;
  }

  const todayDoneFormal = (STATE.formal_logs || []).filter(
    (l) => l.date === (STATE.logical_date || getLogicalTodayStr()) && l.dosage_tier !== "spark_stop"
  );
  const doneTitleStr = todayDoneFormal.length
    ? todayDoneFormal.map((x) => `${x.practice_label} (${Math.max(1, Math.round((x.duration_sec || 0) / 60))}分钟)`).join("、")
    : primary.title;

  const mainPracticeCard = `
    <div class="card">
      <div class="card-head">
        <div class="card-title">${prog.practiced_today ? "✅ 今日已完成正式练习" : `🎧 今日正式练习：${esc(primary.title)}`}</div>
        <span class="badge">${esc(primary.durationLabel)}</span>
      </div>
      ${prog.practiced_today ? `
        <div class="reading-summary" style="margin-bottom:10px;background:#F4F8F4">
          今日已记录：<strong>${esc(doneTitleStr)}</strong>。<br/>
          <span class="card-meta">${slotInfo.next ? `📅 明天预计练习（第 ${slotInfo.nextIdx} 天）：${esc(slotInfo.next.primary.title)}（${esc(slotInfo.next.primary.durationLabel)}）` : "📅 本周 6 次正式练习目标已达成，接下来进入自由休息日！"}</span>
        </div>
      ` : ""}
      <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px">
        <span class="badge gray">${esc(primary.langBadge)}</span>
        ${cachedMark}
      </div>
      <div class="card-meta" style="margin-bottom:10px">${esc(primary.prepTip || "")}</div>
      <div class="card-meta" style="margin-bottom:10px;color:var(--sage-dark)">💡 今日推荐仅作引导，实际做静坐冥想 / 身体扫描 / 瑜伽任一正念练习均可合格通过。</div>
      ${primary.localFile ? `<div class="local-path">📁 ${esc(primary.localFile)}</div>` : ""}

      <button class="btn ${prog.practiced_today ? "btn-soft" : "btn-sage"}" style="margin-top:8px" onclick="MBSRApp.startFormalPractice('${primary.id}', 'standard', ${cw})">
        ${STATE?.strict?.enabled
          ? `📷 摆机位开始今日正式练习（${esc(primary.title)}）`
          : (primary.isVideo ? "🧘 打开瑜伽跟练（本地文件/记录）" : (prog.practiced_today ? `▶ 再练一遍「${esc(primary.title)}」` : `▶ 开始今日练习（${esc(primary.durationLabel)}）`))}
      </button>

      <div class="btn-row" style="margin-top:10px">
        ${primary.id !== "sitting" ? `
          <button class="btn btn-soft btn-sm" onclick="MBSRApp.startFormalPractice('sitting', 'standard', ${cw})">
            🪷 改做自由静坐冥想
          </button>
        ` : ""}
        ${fallback ? `
          <button class="btn btn-soft btn-sm" onclick="MBSRApp.startFormalPractice('${fallback.id}', 'fallback_20m', ${cw})">
            ⏱️ 太忙？切保底版 (${esc(fallback.durationLabel)})
          </button>
        ` : ""}
        <button class="btn btn-soft btn-sm" onclick="MBSRTools.openStop()">
          🔥 极忙急救：1 分钟 STOP 火种
        </button>
      </div>
    </div>
  `;

  // 今日轻输入：保留已看过的条目，不再一勾就消失
  const todayMaxDay = Math.min(4, prog.days_elapsed || 1);
  const dueVideos = wData.videos.filter((v) => (v.day || 1) <= todayMaxDay);
  const dueReadings = wData.readings.filter((r) => (r.day || 1) <= todayMaxDay);
  const sortedDueVideos = [...dueVideos].sort((a, b) => Number(doneMedia.has(a.id)) - Number(doneMedia.has(b.id)));
  const sortedDueReadings = [...dueReadings].sort((a, b) => Number(doneMedia.has(a.id)) - Number(doneMedia.has(b.id)));
  const dueDoneCount = dueVideos.filter((v) => doneMedia.has(v.id)).length + dueReadings.filter((r) => doneMedia.has(r.id)).length;
  const dueTotal = dueVideos.length + dueReadings.length;
  const allWeekDoneCount = wData.videos.filter((v) => doneMedia.has(v.id)).length + wData.readings.filter((r) => doneMedia.has(r.id)).length;
  const allWeekTotal = wData.videos.length + wData.readings.length;

  const inputCard = `
    <div class="card">
      <div class="card-head">
        <div class="card-title">🎬 今日轻输入（看 1 遍即可 · 点开即自动记录）</div>
        <span class="badge ${dueDoneCount >= dueTotal ? "" : "amber"}">
          今日 ${dueDoneCount}/${dueTotal} · 本周 ${allWeekDoneCount}/${allWeekTotal}
        </span>
      </div>
      ${dueDoneCount >= dueTotal ? `
        <div class="card-meta" style="margin-bottom:8px">
          ✅ 截止第 ${todayMaxDay} 天的核心视频与精读已全部学习并记档（可在下方重看或撤销）。
        </div>
      ` : ""}
      ${sortedDueVideos.map((v) => renderMediaItemCard(v, cw, doneMedia.has(v.id))).join("")}
      ${sortedDueReadings.map((r) => renderReadingCard(r, cw, doneMedia.has(r.id))).join("")}
    </div>
  `;

  // 本周接下来几天安排预览 + 下一周预告
  const futureDaysHtml = buildUpcomingDaysHtml(cw, prog, wData, doneMedia);

  // 今日足迹汇总
  const todayStr = STATE.logical_date || getLogicalTodayStr();
  const todayTimelineHtml = buildDayTimelineRowsHtml(todayStr);

  // 今日生活觉察（30 秒微日志）
  const todayInfCount = (STATE.informal_logs || []).filter((l) => l.date === todayStr).length;
  let extraInformalFields = "";
  if (["pleasant", "unpleasant", "turning_toward"].includes(wData.informalType)) {
    extraInformalFields += `
      <div style="font-size:12.5px;font-weight:600;margin:10px 0 4px">当时身体哪个部位有反应？（可多选）</div>
      <div class="hotspot-grid" id="todayHotspots">
        ${BODY_HOTSPOTS.map((h) => `<div class="hotspot-btn" onclick="this.classList.toggle('selected')">${esc(h)}</div>`).join("")}
      </div>
    `;
  }
  if (wData.informalType === "turning_toward") {
    extraInformalFields += `
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin:8px 0">
        <div>
          <label class="card-meta">转向靠近前紧绷度 (1-10)</label>
          <input type="range" id="infBefore" min="1" max="10" value="7" oninput="this.nextElementSibling.textContent=this.value" />
          <span class="badge gray">7</span>
        </div>
        <div>
          <label class="card-meta">观察 1 分钟后紧绷度 (1-10)</label>
          <input type="range" id="infAfter" min="1" max="10" value="4" oninput="this.nextElementSibling.textContent=this.value" />
          <span class="badge">4</span>
        </div>
      </div>
    `;
  }
  if (wData.informalType === "communication") {
    extraInformalFields += `
      <div style="font-size:12.5px;font-weight:600;margin:10px 0 4px">冲突发生时，你当时倾向于哪种反应？</div>
      <div class="chip-wrap" id="todayConflictChips">
        ${["迁就讨好", "强硬反驳", "冷处理撤退", "先听懂对方(融合)"].map((c) =>
          `<span class="chip" onclick="document.querySelectorAll('#todayConflictChips .chip').forEach(x=>x.classList.remove('warm-sel'));this.classList.add('warm-sel')">${c}</span>`
        ).join("")}
      </div>
    `;
  }

  const informalCard = `
    <div class="card">
      <div class="card-head">
        <div class="card-title">🌿 今日生活觉察 · ${esc(wData.informalTitle)}</div>
        <span class="badge ${todayInfCount > 0 ? "" : "gray"}">${todayInfCount > 0 ? `今日已记 ${todayInfCount} 条 ✅` : "30秒微记录"}</span>
      </div>
      <div class="card-meta" style="margin-bottom:8px">${esc(wData.informalPrompt)}</div>
      <input type="text" id="infEventInput" placeholder="一句话记下发生了什么（可直接用手机键盘语音输入）" />
      ${extraInformalFields}
      <input type="text" id="infThoughtInput" style="margin-top:8px" placeholder="可选：当时脑中冒出的念头或情绪（例：我觉得又要搞砸了）" />
      <button class="btn btn-soft" style="margin-top:10px" onclick="MBSRApp.submitInformal(${cw}, '${wData.informalType}')">
        📝 保存生活觉察（30 秒完成）
      </button>
    </div>
  `;

  const todayActivityCard = `
    <div class="card">
      <div class="card-head">
        <div class="card-title">📝 今日已记足迹 (${esc(todayStr.slice(5))})</div>
        <button class="btn btn-soft btn-sm" onclick="MBSRApp.switchTab('profile')">全部过往历史 →</button>
      </div>
      ${todayTimelineHtml || `<div class="card-meta">今天还没有记录，上面点开视频或开始练习就会实时写在这里。</div>`}
    </div>
  `;

  el.innerHTML =
    renderSyncBannerHtml() +
    renderStrictBannerHtml(cw, primary, prog) +
    getPendingYogaBanner() +
    progressCard +
    reflectionBanner +
    mainPracticeCard +
    inputCard +
    informalCard +
    futureDaysHtml +
    todayActivityCard;
}

function buildUpcomingDaysHtml(cw, prog, wData, doneMedia) {
  const startDay = Math.min(7, (prog.days_elapsed || 1) + 1);
  const rows = [];
  for (let d = startDay; d <= 7; d++) {
    if (d === 7) {
      rows.push(`
        <div class="day-block">
          <div class="day-block-head"><span>第 7 天 · 自由休息 / 补课日</span><span class="badge gray">满 7 天可解锁下周</span></div>
          <div class="card-meta">0 强制正式练习；可补看本周尚未打勾的视频或精读，放心让身心沉淀。</div>
        </div>
      `);
      continue;
    }
    const slotP = getPracticeForSlot(cw, d).primary;
    const dayVideos = (wData.videos || []).filter((v) => (v.day || 1) === d);
    const dayReadings = (wData.readings || []).filter((r) => (r.day || 1) === d);
    const itemsHtml = [
      `<div class="mini-item"><span>🎧 正式练习：${esc(slotP.title)} (${esc(slotP.durationLabel)})</span></div>`,
      ...dayVideos.map((v) => `<div class="mini-item ${doneMedia.has(v.id) ? "done" : ""}"><span>${doneMedia.has(v.id) ? "✅" : "🎬"} 视频：${esc(v.title)} (${esc(v.duration)})</span><button class="btn btn-soft btn-sm" onclick="MBSRTools.openMediaById('${v.id}')">提前看</button></div>`),
      ...dayReadings.map((r) => `<div class="mini-item ${doneMedia.has(r.id) ? "done" : ""}"><span>${doneMedia.has(r.id) ? "✅" : "📖"} 精读：${esc(r.title)}</span><button class="btn btn-soft btn-sm" onclick="MBSRTools.openMediaById('${r.id}')">提前读</button></div>`),
    ].join("");
    rows.push(`
      <div class="day-block">
        <div class="day-block-head"><span>第 ${d} 天安排</span><span class="badge gray">后续日程</span></div>
        ${itemsHtml}
      </div>
    `);
  }
  const nextW = MBSR_CURRICULUM.weeks.find((w) => w.week === cw + 1);
  const nextHint = nextW
    ? `<div class="card-meta" style="margin-top:6px">🔮 <strong>下一阶段预告（${esc(nextW.title)}）</strong>：${esc(nextW.subtitle)} — 点底部「🗺️ 路线」可随时查看全部 8 周每日详情。</div>`
    : "";
  return `
    <div class="card warm">
      <div class="card-head">
        <div class="card-title">📅 本周接下来要做什么</div>
        <button class="btn btn-soft btn-sm" onclick="MBSRApp.switchTab('journey')">8 周全景 →</button>
      </div>
      ${rows.length ? rows.join("") : `<div class="card-meta">本周第 1~7 天已走完，满足条件后即可开启下一周！</div>`}
      ${nextHint}
    </div>
  `;
}

function renderWeekScheduleSection(wData, doneMedia, cw, prog) {
  const dayBlocks = [];
  const totalPracticeDays = wData.week === 8 ? 5 : 6;
  for (let d = 1; d <= 7; d++) {
    const isCurrentDay = wData.week === cw && (prog.days_elapsed || 1) === d;
    if (d > totalPracticeDays) {
      dayBlocks.push(`
        <div class="day-block ${isCurrentDay ? "current-day" : ""}">
          <div class="day-block-head">
            <span>🌴 第 ${d} 天 · 沉淀与休息日</span>
            ${isCurrentDay ? `<span class="badge">今天</span>` : ""}
          </div>
          <div class="card-meta">${wData.week === 8 ? "自由整合并完成结课反思，延续长期个人习惯。" : "本周期休息与补学日：不设强制正式练习，放松整合即可。"}</div>
        </div>
      `);
      continue;
    }

    const slotSpec = getPracticeForSlot(wData.week, d);
    const p = slotSpec.primary;
    const alt = slotSpec.fallback;
    const dayVideos = (wData.videos || []).filter((v) => (v.day || 1) === d);
    const dayReadings = (wData.readings || []).filter((r) => (r.day || 1) === d);

    dayBlocks.push(`
      <div class="day-block ${isCurrentDay ? "current-day" : ""}">
        <div class="day-block-head">
          <span>Day ${d}${isCurrentDay ? "（当前进度所在日）" : ""}</span>
          <span class="badge ${isCurrentDay ? "" : "gray"}">${esc(p.title)}</span>
        </div>
        <div class="mini-item">
          <div>
            <div><strong>🎧 正式练习：</strong>${esc(p.title)} · ${esc(p.durationLabel)}</div>
            ${alt ? `<div class="card-meta">忙碌保底：${esc(alt.title)} (${esc(alt.durationLabel)})</div>` : ""}
          </div>
          <button class="btn btn-sage btn-sm" onclick="MBSRPlayer.open('${p.id}', 'standard', ${wData.week})">▶ 开始</button>
        </div>
        ${dayVideos.map((v) => {
          const vDone = doneMedia.has(v.id);
          return `
            <div class="mini-item ${vDone ? "done" : ""}">
              <div>
                <div>${vDone ? "✅" : "🎬"} ${esc(v.title)} <span class="card-meta">(${esc(v.duration)})</span></div>
                <div class="card-meta">📁 ${esc(v.localFile)}</div>
              </div>
              <div style="display:flex;gap:4px;flex-shrink:0">
                <button class="btn ${vDone ? "btn-soft" : "btn-sage"} btn-sm" onclick="MBSRTools.openMediaById('${v.id}')">${vDone ? "重看" : "▶ 直开"}</button>
                <button class="btn btn-soft btn-sm" onclick="MBSRApp.toggleMedia('${v.id}', ${wData.week}, ${!vDone})">${vDone ? "撤销" : "✅"}</button>
              </div>
            </div>
          `;
        }).join("")}
        ${dayReadings.map((r) => {
          const rDone = doneMedia.has(r.id);
          return `
            <div class="mini-item ${rDone ? "done" : ""}">
              <div>
                <div>${rDone ? "✅" : "📖"} ${esc(r.title)} <span class="card-meta">(精读 · ${esc(r.author)})</span></div>
                <div class="card-meta">📁 ${esc(r.localFile)}</div>
              </div>
              <div style="display:flex;gap:4px;flex-shrink:0">
                <button class="btn btn-soft btn-sm" onclick="MBSRTools.openMediaById('${r.id}')">📱 PDF</button>
                <button class="btn btn-soft btn-sm" onclick="MBSRApp.toggleMedia('${r.id}', ${wData.week}, ${!rDone})">${rDone ? "撤销" : "✅"}</button>
              </div>
            </div>
          `;
        }).join("")}
      </div>
    `);
  }
  return dayBlocks.join("");
}

function renderJourney() {
  const el = document.getElementById("tab-journey");
  const cw = Number(STATE.current_week || 0);
  const prog = STATE.week_progress || computeLocalProgress(STATE);
  if (JOURNEY_EXPANDED_WEEK === null) JOURNEY_EXPANDED_WEEK = cw;

  // Day 0 card
  const w0 = MBSR_CURRICULUM.week0;
  const wk0Done = new Set((STATE.weeks?.["0"]?.completed_media_ids) || []);
  const w0DoneTotal = w0.videos.filter((v) => wk0Done.has(v.id)).length + w0.readings.filter((r) => wk0Done.has(r.id)).length;
  const w0Total = w0.videos.length + w0.readings.length;
  const isW0Exp = JOURNEY_EXPANDED_WEEK === 0;
  const day0Card = `
    <div class="card ${cw === 0 ? "hero" : ""}">
      <div class="card-head" style="margin-bottom:4px;cursor:pointer" onclick="MBSRApp.toggleJourneyWeek(0)">
        <div>
          <div class="card-title">Day 0 · ${esc(w0.title)}</div>
          <div class="card-meta">3 个开营导学短片 · 1 篇概览 · 个人契约</div>
        </div>
        <span class="badge ${STATE.config?.onboarded ? "" : "amber"}">
          ${STATE.config?.onboarded ? `✅ 已签约 (${w0DoneTotal}/${w0Total})` : `进行中 (${w0DoneTotal}/${w0Total})`} ${isW0Exp ? "▴" : "▾"}
        </span>
      </div>
      ${isW0Exp ? `
        <div style="margin-top:12px;border-top:1px solid var(--border);padding-top:12px">
          <div class="card-meta" style="margin-bottom:10px;color:var(--text)">${esc(w0.essence)}</div>
          ${w0.videos.map((v) => renderMediaItemCard(v, 0, wk0Done.has(v.id))).join("")}
          ${w0.readings.map((r) => renderReadingCard(r, 0, wk0Done.has(r.id))).join("")}
        </div>
      ` : ""}
    </div>
  `;

  const cards = MBSR_CURRICULUM.weeks.map((w) => {
    const wk = (STATE.weeks && STATE.weeks[String(w.week)]) || {};
    const doneDates = Array.from(new Set(wk.formal_dates || []));
    const doneMedia = new Set(wk.completed_media_ids || []);
    const totalM = (w.videos?.length || 0) + (w.readings?.length || 0);
    const doneMCount = [...w.videos, ...w.readings].filter((m) => doneMedia.has(m.id)).length;
    const isCurrent = w.week === cw;
    const isDone = !!wk.completed_date || (cw > 0 && w.week < cw);
    const isExpanded = JOURNEY_EXPANDED_WEEK === w.week;
    const targetF = w.week === 8 ? 5 : 6;
    const statusBadge = isDone
      ? `<span class="badge">✅ 已完成 (${doneDates.length}天) ${isExpanded ? "▴" : "▾"}</span>`
      : isCurrent
        ? `<span class="badge amber">🔥 进行中 (${doneDates.length}/${targetF} · ${doneMCount}/${totalM}) ${isExpanded ? "▴" : "▾"}</span>`
        : `<span class="badge gray">📅 未来第 ${w.week} 周 · 预览 ${isExpanded ? "▴" : "▾"}</span>`;

    let bodyHtml = "";
    if (isExpanded) {
      const supHtml = (w.supplementary || []).map((s) =>
        `<li><a href="${esc(s.url)}" target="_blank" rel="noopener">${esc(s.title)}</a></li>`
      ).join("");
      const weekDatesSummary = doneDates.length
        ? `<div class="date-pills" style="margin-bottom:10px">${doneDates.map((d) => `<span class="date-pill">✅ ${esc(d)}</span>`).join("")}</div>`
        : "";
      bodyHtml = `
        <div style="margin-top:12px;border-top:1px solid var(--border);padding-top:12px">
          <div class="card-meta" style="margin-bottom:8px;color:var(--text)">${esc(w.essence)}</div>
          <div class="reading-summary" style="margin-bottom:10px">
            <strong>🌿 本周生活觉察：</strong>${esc(w.informalTitle)} — ${esc(w.informalPrompt)}
          </div>
          ${weekDatesSummary}
          <div style="font-weight:700;font-size:13.5px;margin:8px 0">🗓️ 本周逐日计划（Day 1 ~ Day 7 · 课程 ${doneMCount}/${totalM} 已完成）</div>
          ${renderWeekScheduleSection(w, doneMedia, cw, prog)}
          <details style="margin-top:10px">
            <summary class="card-meta" style="cursor:pointer;font-weight:600">📚 展开本周全部精读摘要 & 好奇心加餐</summary>
            <div style="margin-top:8px">
              ${w.readings.map((r) => renderReadingCard(r, w.week, doneMedia.has(r.id))).join("")}
              <ul style="font-size:12.5px;margin:6px 0;padding-left:18px">${supHtml}</ul>
            </div>
          </details>
        </div>
      `;
    }

    return `
      <div class="card ${isCurrent ? "hero" : ""}">
        <div class="card-head" style="margin-bottom:4px;cursor:pointer" onclick="MBSRApp.toggleJourneyWeek(${w.week})">
          <div>
            <div class="card-title">${esc(w.title)}</div>
            <div class="card-meta">${esc(w.subtitle)}</div>
          </div>
          ${statusBadge}
        </div>
        ${bodyHtml}
      </div>
    `;
  }).join("");

  el.innerHTML = `
    ${renderSyncBannerHtml()}
    <div class="card warm">
      <div class="card-title">🗺️ 8 周课程全景路线（过往 · 今日 · 未来全可见）</div>
      <div class="card-meta">任意点击 Day 0 或第 1～8 周即可展开每一天的正式练习、视频和 3 分钟精读，支持随时预习或补卡。</div>
    </div>
    ${day0Card}
    ${cards}
  `;
}

function renderStrictSettingsCardHtml() {
  const s = STATE?.strict || {};
  const cfg = STATE?.config || {};
  const rt = s.runtime || {};
  const ai = s.ai || {};
  const isLocked = rt.lock_status && rt.lock_status !== "UNLOCKED";
  const pendingReasons = s.pending_reasons || [];

  return `
    <div class="card hero">
      <div class="card-head">
        <div class="card-title">🛡️ 严格模式与 AI 视觉终审</div>
        <span class="badge ${s.enabled ? "" : "gray"}">${s.enabled ? "已开启守护" : "未开启"}</span>
      </div>
      <div class="card-meta" style="margin-bottom:10px">
        每天在死线前须摆好手机机位完成一次<strong>正式练习</strong>（20 分钟保底或标准版；看视频/读文档/STOP不算）。逾期将同步触发手机 Jomo (MOVE-LOCK) + 电脑闭关锁机。
      </div>

      <label style="display:flex;align-items:center;gap:8px;font-weight:700;font-size:14px;margin-bottom:10px">
        <input type="checkbox" id="scEnabled" ${s.enabled ? "checked" : ""} />
        开启每日严格模式监督（收紧立即生效，放宽走次日 06:00 T+1）
      </label>

      <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:8px">
        <div>
          <label class="card-meta">每日死线时间</label>
          <input type="time" id="scDeadline" value="${esc(s.deadline_str || "10:00")}" />
        </div>
        <div>
          <label class="card-meta">逾期双端封锁(分钟)</label>
          <input type="number" id="scPenalty" min="15" max="360" value="${Number(s.penalty_minutes || 90)}" />
        </div>
        <div>
          <label class="card-meta">临时解锁次数/天</label>
          <input type="number" id="scUnlockQuota" min="0" max="5" value="${Number(s.temp_unlock_quota ?? 2)}" />
        </div>
        <div>
          <label class="card-meta">每次临时解锁(分钟)</label>
          <input type="number" id="scUnlockMin" min="3" max="30" value="${Number(s.temp_unlock_minutes || 10)}" />
        </div>
        <div>
          <label class="card-meta">最低正式练习(分钟)</label>
          <input type="number" id="scMinMinutes" min="5" max="60" value="${Number(s.min_minutes || 20)}" />
        </div>
        <div style="display:flex;align-items:flex-end;padding-bottom:6px">
          <label style="display:flex;align-items:center;gap:6px;font-size:13px">
            <input type="checkbox" id="scExemptRest" ${(s.exempt_rest_day ?? cfg.strict_exempt_rest_day ?? true) ? "checked" : ""} />
            第7天休息日豁免
          </label>
        </div>
      </div>

      ${pendingReasons.length ? `
        <div class="sync-banner" style="margin:8px 0">
          <div style="font-size:12.5px;font-weight:700;color:#8B5329">⏳ 已触发 T+1 冷静期（将于明日 06:00 生效）：</div>
          <div class="card-meta" style="margin:4px 0">${esc(pendingReasons.join("；"))}</div>
          <button class="btn btn-soft btn-sm" onclick="MBSRApp.cancelStrictPending()">撤销预约放宽</button>
        </div>
      ` : ""}

      <button class="btn btn-sage" onclick="MBSRApp.saveStrictConfig()">💾 保存严格模式规则</button>

      <div style="margin-top:12px;padding-top:12px;border-top:1px dashed var(--border)">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:6px">
          <strong style="font-size:13.5px">🤖 视觉 AI 双通道状态</strong>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            <span class="badge ${ai.configured ? "" : "gray"}">
              ${ai.configured ? `☁️ 云端 API: ${esc(ai.model)}` : "☁️ 云端 API 未配"}
            </span>
            <span class="badge ${s.mac_online ? "" : "gray"}">
              ${s.mac_online ? "💻 Mac Codex 在线兜底" : "💻 Mac Codex 离线"}
            </span>
          </div>
        </div>
        <div class="card-meta" style="margin-bottom:8px">
          优先使用云端视觉大模型直审（快且不依赖 Mac 开机）；未配 API 时自动由在线 Mac 上的 ChatGPT Codex CLI 兜底终审。
        </div>
        ${!isLocked ? `
          <button class="btn btn-soft btn-sm" style="margin-bottom:8px" onclick="MBSRApp.openStrictTestRun()">
            🧪 测试机位预览 + 1 分钟 AI 终审试跑
          </button>
        ` : `<div class="card-meta" style="color:var(--clay);margin-bottom:8px">🔒 当前处于封锁中，请回「今日」页直接做正式练习解锁</div>`}

        <details style="margin-top:4px">
          <summary style="cursor:pointer;font-size:12.5px;font-weight:600;color:var(--sage-dark)">⚙️ 配置/更新云端视觉 AI Key（OpenAI 兼容接口）</summary>
          <div style="margin-top:8px;display:flex;flex-direction:column;gap:8px">
            <input type="text" id="scAiUrl" placeholder="API URL（例：https://你的中转站/v1/chat/completions）" />
            <input type="password" id="scAiKey" placeholder="API Key（sk-...，仅安全存于后端）" />
            <input type="text" id="scAiModel" placeholder="模型名（例：gpt-4o / gemini-2.5-flash / glm-4v-flash）" />
            <button class="btn btn-soft btn-sm" onclick="MBSRApp.saveStrictAiConfig()">☁️ 保存云端视觉 AI 配置</button>
          </div>
        </details>
      </div>
    </div>
  `;
}

function renderToolkit() {
  const el = document.getElementById("tab-toolkit");
  const cw = Math.max(1, Number(STATE.current_week || 1));
  const allTracks = Object.values(AUDIO_MANIFEST);

  const trackCards = allTracks.map((t) => {
    const isCached = CACHED_AUDIO_IDS.has(t.id);
    const fb = (STATE.audio_feedback || {})[t.id];
    const fbBadge = fb === "redub" ? `<span class="badge clay">🎙️ 待重配</span>`
      : fb === "ok" ? `<span class="badge">👍 顺耳</span>` : "";

    return `
      <div class="media-item">
        <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px">
          <div class="media-title">${esc(t.title)} · ${esc(t.durationLabel)}</div>
          <span class="badge ${isCached ? "" : "gray"}">${isCached ? "⚡ 已离线" : esc(t.langBadge)}</span>
        </div>
        ${fbBadge}
        ${t.localFile ? `<div class="local-path">📁 ${esc(t.localFile)}</div>` : ""}
        <div class="btn-row" style="margin-top:8px">
          <button class="btn btn-sage btn-sm" onclick="MBSRApp.startFormalPractice('${t.id}', 'standard', ${cw})">
            ${STATE?.strict?.enabled ? "📷 摆机位练习" : (t.isWalkingTimer ? "🚶 开启行禅计时器" : "▶ 打开练习")}
          </button>
          ${!t.isVideo ? `
            <label class="btn btn-soft btn-sm" style="cursor:pointer">
              📥 缓存本地音频
              <input type="file" accept="audio/*,.mp3,.wav,.m4a" style="display:none"
                     onchange="MBSRApp.importOfflineAudio('${t.id}', this)" />
            </label>
          ` : ""}
        </div>
      </div>
    `;
  }).join("");

  el.innerHTML = `
    ${renderSyncBannerHtml()}
    ${renderStrictSettingsCardHtml()}
    <div class="card hero">
      <div class="card-head">
        <div class="card-title">🛑 STOP 一分钟呼吸空间</div>
        <span class="badge">全天候急救</span>
      </div>
      <div class="card-meta" style="margin-bottom:10px">
        当娱乐冷却倒计时烦躁、工作压力炸裂或情绪上头时，随时花 60 秒停下来把主动权拿回手中。
      </div>
      <button class="btn btn-sage" onclick="MBSRTools.openStop()">🧘 立即进入 60 秒 STOP 引导</button>
    </div>

    <div class="card warm">
      <div class="card-head">
        <div class="card-title">📁 本地媒体直连中心（免选文件）</div>
        <span class="badge ${LocalDirBridge.hasBinding() ? "" : "gray"}">${LocalDirBridge.hasBinding() ? `已绑定 ${esc(LocalDirBridge.getName())}` : "快捷指令 / 一次绑定"}</span>
      </div>
      <div class="card-meta" style="margin-bottom:10px">
        · <strong>iPhone 端</strong>：已配好名为 <code>${SHORTCUT_NAME}</code> 的快捷指令后，点任意视频/PDF 即直接全屏播放并自动记录。<br/>
        · <strong>离线音频一次全导入</strong>：从 <code>MBSR_8Week_Media/00_引导音频库</code> 多选所有音频，一次全部存入手机离线库！
      </div>
      <div class="btn-row" style="margin-top:0">
        ${window.showDirectoryPicker ? `
          <button class="btn btn-soft btn-sm" onclick="MBSRApp.bindLocalRootDir()">
            📂 ${LocalDirBridge.hasBinding() ? "重新绑定 Mac 本地目录" : "Mac 一键绑定本地目录"}
          </button>
        ` : ""}
        <label class="btn btn-sage btn-sm" style="cursor:pointer">
          📥 一键多选导入全部音频 (00_引导音频库)
          <input type="file" multiple accept="audio/*,.mp3,.wav,.m4a" style="display:none"
                 onchange="MBSRApp.batchImportAudio(this)" />
        </label>
      </div>
    </div>

    <div class="card">
      <div class="card-head">
        <div class="card-title">🎧 全部引导音频 & 离线管家</div>
        <span class="badge gray">已缓存 ${CACHED_AUDIO_IDS.size} 条</span>
      </div>
      <div class="card-meta" style="margin-bottom:10px">
        也支持下方逐条缓存或直接点击「▶ 打开练习」联网播放。
      </div>
      ${trackCards}
    </div>
  `;
}

// ---------- 过往历程时间线构建 ----------
function collectAllTimelineEvents() {
  const events = [];
  const seenMedia = new Set();

  for (const l of STATE.formal_logs || []) {
    const isStop = l.dosage_tier === "spark_stop" || l.practice_type === "stop";
    const mins = Math.max(1, Math.round((l.duration_sec || 0) / 60));
    const tags = (l.body_tags || []).length ? `感受：${l.body_tags.join(" / ")}` : "";
    const note = l.note_text ? `心得：${l.note_text}` : "";
    const syncText = l.synced_meditation ? "🛡️ 已同步自由监督" : "";
    events.push({
      date: l.date || "未知日期",
      time: l.time || "--:--",
      kind: isStop ? "stop" : "formal",
      icon: isStop ? "🛑" : "🎧",
      badge: isStop ? "STOP 火种" : `W${l.week || 1} 正式练习`,
      title: isStop ? "STOP 一分钟呼吸空间" : `${l.practice_label || l.practice_type}（${mins} 分钟）`,
      detail: [tags, note, syncText].filter(Boolean).join(" · "),
    });
  }

  for (const l of STATE.informal_logs || []) {
    const isStop = l.calendar_type === "stop";
    const spots = (l.body_hotspots || []).length ? `身体：${l.body_hotspots.join("/")}` : "";
    const tension = (l.intensity_before != null && l.intensity_after != null)
      ? `紧绷度 ${l.intensity_before}→${l.intensity_after}` : "";
    const cStyle = l.conflict_style ? `倾向：${l.conflict_style}` : "";
    const thought = l.emotion_and_thoughts ? `念头：${l.emotion_and_thoughts}` : "";
    events.push({
      date: l.date || "未知日期",
      time: l.time || "--:--",
      kind: isStop ? "stop" : "informal",
      icon: isStop ? "🛑" : "🌿",
      badge: `W${l.week || 1} ${INFORMAL_LABELS[l.calendar_type] || "生活觉察"}`,
      title: l.event_summary || "完成一次生活觉察",
      detail: [spots, tension, cStyle, thought].filter(Boolean).join(" · "),
    });
  }

  const mts = STATE.media_timestamps || {};
  for (const [mid, rec] of Object.entries(mts)) {
    seenMedia.add(mid);
    const meta = findMediaById(mid);
    const title = rec.title || meta?.item?.title || mid;
    const isReading = rec.kind === "reading" || meta?.kind === "reading";
    events.push({
      date: rec.date || "未知日期",
      time: rec.time || "--:--",
      kind: "media",
      icon: isReading ? "📖" : "🎬",
      badge: `W${rec.week ?? meta?.week ?? 0} ${isReading ? "精读" : "视频"}`,
      title,
      detail: "已学习并自动记录",
    });
  }

  // 兜底展示尚未写入 media_timestamps 的历史已完成视频/精读
  for (let w = 0; w <= 8; w++) {
    const wk = STATE.weeks?.[String(w)];
    for (const mid of wk?.completed_media_ids || []) {
      if (seenMedia.has(mid)) continue;
      seenMedia.add(mid);
      const meta = findMediaById(mid);
      const isReading = meta?.kind === "reading" || mid.includes("_r");
      events.push({
        date: wk.started_date || STATE.logical_date || "历史记录",
        time: "—",
        kind: "media",
        icon: isReading ? "📖" : "🎬",
        badge: `W${w} ${isReading ? "精读" : "视频"}`,
        title: meta?.item?.title || mid,
        detail: "已完成",
      });
    }
  }

  // 从 history_log 提取签约、周晋级、反思等里程碑
  for (const line of STATE.history_log || []) {
    const str = String(line || "");
    if (!/(契约|解锁第|反思|毕业|合并同步)/.test(str)) continue;
    const m = str.match(/^\[(\d{4}-\d{2}-\d{2})\s*(\d{2}:\d{2})?[^\]]*\]\s*(.+)$/);
    const mAlt = !m ? str.match(/^\[(\d{2}-\d{2})\s+(\d{2}:\d{2})[^\]]*\]\s*(.+)$/) : null;
    const dateStr = m ? m[1] : (mAlt ? `${(STATE.logical_date || "2026-12-08").slice(0, 5)}${mAlt[1]}` : (STATE.logical_date || "记录"));
    const timeStr = (m && m[2]) || (mAlt && mAlt[2]) || "—";
    const text = (m && m[3]) || (mAlt && mAlt[3]) || str;
    events.push({
      date: dateStr,
      time: timeStr,
      kind: "stop",
      icon: "✨",
      badge: "里程碑",
      title: text,
      detail: "",
    });
  }

  events.sort((a, b) => `${b.date} ${b.time}`.localeCompare(`${a.date} ${a.time}`));
  return events;
}

function buildDayTimelineRowsHtml(targetDate) {
  const dayEvents = collectAllTimelineEvents().filter((e) => e.date === targetDate);
  if (!dayEvents.length) return "";
  return dayEvents.map((ev) => `
    <div class="timeline-row">
      <div class="timeline-time">${esc(ev.time)}</div>
      <div class="timeline-body">
        <div><span>${ev.icon}</span> <strong>${esc(ev.title)}</strong> <span class="badge gray">${esc(ev.badge)}</span></div>
        ${ev.detail ? `<div class="timeline-note">${esc(ev.detail)}</div>` : ""}
      </div>
    </div>
  `).join("");
}

function renderTimelineCardHtml() {
  const allEvents = collectAllTimelineEvents();
  const filters = [
    { key: "all", label: `全部 (${allEvents.length})` },
    { key: "formal", label: "🎧 正式练习" },
    { key: "informal", label: "🌿 生活觉察" },
    { key: "media", label: "🎬 视频精读" },
    { key: "stop", label: "🛑 STOP / 里程碑" },
  ];
  const filtered = TIMELINE_FILTER === "all"
    ? allEvents
    : allEvents.filter((e) => e.kind === TIMELINE_FILTER);

  const byDate = new Map();
  for (const ev of filtered.slice(0, 80)) {
    if (!byDate.has(ev.date)) byDate.set(ev.date, []);
    byDate.get(ev.date).push(ev);
  }

  let bodyHtml = "";
  if (filtered.length === 0) {
    bodyHtml = `<div class="card-meta">这一分类下暂时还没有记录，去「今日」或「路线」完成第一项就会立刻出现在这里。</div>`;
  } else {
    bodyHtml = Array.from(byDate.entries()).map(([dt, list]) => `
      <div class="timeline-day">
        <div class="timeline-date">
          <span>📅 ${esc(dt)}</span>
          <span class="card-meta">${list.length} 项记录</span>
        </div>
        ${list.map((ev) => `
          <div class="timeline-row">
            <div class="timeline-time">${esc(ev.time)}</div>
            <div class="timeline-body">
              <div><span>${ev.icon}</span> <strong>${esc(ev.title)}</strong> <span class="badge gray">${esc(ev.badge)}</span></div>
              ${ev.detail ? `<div class="timeline-note">${esc(ev.detail)}</div>` : ""}
            </div>
          </div>
        `).join("")}
      </div>
    `).join("");
  }

  return `
    <div class="card">
      <div class="card-head">
        <div class="card-title">📜 我的过往正念历程（全部可追溯）</div>
        <span class="badge">${allEvents.length} 条足迹</span>
      </div>
      <div class="filter-row">
        ${filters.map((f) => `
          <button class="filter-pill ${TIMELINE_FILTER === f.key ? "active" : ""}"
                  onclick="MBSRApp.setTimelineFilter('${f.key}')">${esc(f.label)}</button>
        `).join("")}
      </div>
      ${bodyHtml}
    </div>
  `;
}

function renderProfile() {
  const el = document.getElementById("tab-profile");
  const logsF = STATE.formal_logs || [];
  const logsI = STATE.informal_logs || [];
  const totalMin = Math.round(logsF.reduce((acc, x) => acc + (x.duration_sec || 0), 0) / 60);
  const completedWeeks = Object.entries(STATE.weeks || {}).filter(([k, w]) => Number(k) >= 1 && !!w.completed_date).length;
  const doneMediaSet = collectCompletedMediaSet(STATE);
  const totalMedia = countAllCoreMedia();

  const hotCounts = {};
  logsI.forEach((l) => (l.body_hotspots || []).forEach((h) => { hotCounts[h] = (hotCounts[h] || 0) + 1; }));
  const hotList = Object.entries(hotCounts).sort((a, b) => b[1] - a[1]);

  const fb = STATE.audio_feedback || {};
  const redubIds = Object.keys(fb).filter((k) => fb[k] === "redub");

  const w4Ref = (STATE.weeks?.["4"]?.reflection) || {};
  const w8Ref = (STATE.weeks?.["8"]?.reflection) || {};
  const cw = Number(STATE.current_week || 0);

  el.innerHTML = `
    ${renderSyncBannerHtml()}
    <div class="card hero">
      <div class="card-head">
        <div class="card-title">📊 我的 8 周正念足迹</div>
        <span class="badge">${STATE.graduated ? "🎓 已结业" : (cw === 0 ? "🌿 Day 0 准备中" : `第 ${cw} 周进行中`)}</span>
      </div>
      <div class="kpi-grid">
        <div class="kpi-box"><div class="kpi-val">${completedWeeks}/8</div><div class="kpi-lbl">已完成周数</div></div>
        <div class="kpi-box"><div class="kpi-val">${logsF.length} 次 · ${totalMin}m</div><div class="kpi-lbl">累计正式练习</div></div>
        <div class="kpi-box"><div class="kpi-val">${doneMediaSet.size}/${totalMedia}</div><div class="kpi-lbl">已完成视频与精读</div></div>
        <div class="kpi-box"><div class="kpi-val">${STATE.stop_count_total || 0}</div><div class="kpi-lbl">STOP 踩刹车次数</div></div>
      </div>
    </div>

    ${renderTimelineCardHtml()}

    <div class="card">
      <div class="card-head">
        <div class="card-title">🫧 身体觉察热区统计</div>
        <span class="card-meta">最常向你发出信号的部位</span>
      </div>
      ${hotList.length
        ? `<div class="chip-wrap">${hotList.map(([k, v]) => `<span class="badge amber">${esc(k)} · ${v}次</span>`).join("")}</div>`
        : `<div class="card-meta">第 2～5 周在「今日生活觉察」点选身体反应后，这里会自动绘出你的压力地图。</div>`}
    </div>

    <div class="card">
      <div class="card-head">
        <div class="card-title">🎙️ 引导音色反馈清单（供后续统一重配）</div>
        <span class="badge ${redubIds.length ? "clay" : "gray"}">待重配 ${redubIds.length} 条</span>
      </div>
      <div class="card-meta">
        ${redubIds.length
          ? `已标记用 Rami 广东男声重配：${redubIds.map((id) => AUDIO_MANIFEST[id]?.title || id).join("、")}`
          : "你在播放器点击「🎙️ 待重配」的条目会自动汇总到这里，最后统一一次性配音替换。"}
      </div>
    </div>

    <div class="card">
      <div class="card-head">
        <div class="card-title">📝 第 4 周中期自评（解锁 W5 必填）</div>
        <span class="badge ${Object.keys(w4Ref).length ? "" : "gray"}">${Object.keys(w4Ref).length ? "已完成 ✅" : "第4周填"}</span>
      </div>
      <textarea id="w4q1" placeholder="1. 到目前为止，你在身体或情绪反应上有什么最细微的变化？">${esc(w4Ref.q1 || "")}</textarea>
      <textarea id="w4q2" style="margin-top:8px" placeholder="2. 什么困难最容易让你中断？接下来准备怎么温柔应对？">${esc(w4q2Value(w4Ref))}</textarea>
      <textarea id="w4q3" style="margin-top:8px" placeholder="3. 哪一个练习（身体扫描/静坐/瑜伽/STOP）目前对你帮助最大？">${esc(w4Ref.q3 || "")}</textarea>
      <button class="btn btn-soft" style="margin-top:10px" onclick="MBSRApp.saveReflection(4)">保存第 4 周中期自评</button>
    </div>

    <div class="card">
      <div class="card-head">
        <div class="card-title">🎓 第 8 周结课反思与长期极简配方</div>
        <span class="badge ${Object.keys(w8Ref).length ? "" : "gray"}">${Object.keys(w8Ref).length ? "已完成 ✅" : "第8周填"}</span>
      </div>
      <textarea id="w8letter" placeholder="写给 8 周后的自己一封短反思信（回顾变化 + 以后最想留下的 1-2 个习惯，如早起15分钟静坐 + 随时STOP）">${esc(w8Ref.letter || "")}</textarea>
      <div class="btn-row" style="margin-top:10px">
        <button class="btn btn-soft" onclick="MBSRApp.saveReflection(8)">保存结课反思</button>
        <button class="btn btn-sage" onclick="MBSRApp.exportCertificatePack()">📄 导出结业申请包</button>
      </div>
    </div>

    <div class="card">
      <div class="card-head">
        <div class="card-title">⚙️ 契约调整与自由监督同步</div>
        <span class="badge ${CLOUD_AUTH_OK ? "" : "gray"}">${CLOUD_AUTH_OK ? "云端密钥已验证 ✅" : (getToken() ? "密钥待验证" : "未绑密钥")}</span>
      </div>
      <div class="card-meta" style="margin-bottom:8px">
        每日固定时间锚点：<strong>${esc(STATE.config?.daily_anchor_time || "20:00")}</strong>（${esc(STATE.config?.daily_anchor_cue || "")}）
      </div>
      <input type="password" id="profileTokenInput" placeholder="粘贴自由监督 GUARD_TOKEN 以绑定/更换密钥" />
      <div class="btn-row" style="margin-top:10px">
        <button class="btn btn-sage btn-sm" onclick="MBSRApp.saveTokenFromProfile()">💾 保存密钥并立即合并同步云端</button>
        <button class="btn btn-soft btn-sm" onclick="MBSRApp.reopenDay0()">✍️ 查看/修改个人契约</button>
      </div>
    </div>
  `;
}

function w4q2Value(w4Ref) {
  return w4Ref.q2 || "";
}

// ---------- 沉浸播放器（Audio + Walk Timer + Yoga + 墙钟校准） ----------
const MBSRPlayer = (() => {
  let track = null;
  let dosageTier = "standard";
  let weekNum = 1;
  let audio = new Audio();
  audio.playsInline = true;
  let timerId = null;
  let elapsedSec = 0;
  let baseElapsedSec = 0;
  let playStartWallMs = 0;
  let totalSec = 1920;
  let isPlaying = false;
  let isDim = false;
  let speeds = [1.0, 0.9, 1.15, 1.25];
  let speedIdx = 0;
  let wakeLock = null;
  let startChimed = false;
  let objectUrl = "";
  let lastWalkBell = 0;

  audio.addEventListener("ended", () => {
    if (!track || !isPlaying) return;
    if (track.isWalkingTimer) {
      // 行禅 6 分钟引导播完后转入静默计时直到 30 分钟
      baseElapsedSec = Math.max(baseElapsedSec, Math.floor(audio.currentTime || 360));
      playStartWallMs = Date.now();
      document.getElementById("playerStatusText").textContent = "引导结束 · 继续静默慢走觉察双脚（10m/20m/30m 轻响钵）";
      return;
    }
    Chime.play("finish");
    finishNow();
  });

  async function reqWakeLock() {
    try {
      if ("wakeLock" in navigator && !wakeLock) {
        wakeLock = await navigator.wakeLock.request("screen");
      }
    } catch {}
  }

  function releaseWakeLock() {
    try { if (wakeLock) { wakeLock.release(); wakeLock = null; } } catch {}
  }

  function currentWallElapsed() {
    if (audio.src && !audio.ended && !audio.paused && Number.isFinite(audio.duration) && audio.duration > 30) {
      return Math.floor(audio.currentTime);
    }
    if (!isPlaying || !playStartWallMs) return baseElapsedSec;
    return baseElapsedSec + Math.floor(((Date.now() - playStartWallMs) / 1000) * speeds[speedIdx]);
  }

  function updateUI() {
    document.getElementById("playerTimer").textContent = fmtMMSS(elapsedSec);
    document.getElementById("playerRemain").textContent = `剩余 ${fmtMMSS(Math.max(0, totalSec - elapsedSec))}`;
    document.getElementById("playerPlayBtn").textContent = isPlaying ? "⏸ 暂停" : "▶ 继续 / 开始";
    document.getElementById("breathCircle").classList.toggle("paused", !isPlaying);
    document.getElementById("playerSpeedBtn").textContent = `${speeds[speedIdx]}x`;

    const fb = ((STATE && STATE.audio_feedback) || {})[track?.id];
    document.getElementById("fbOkBtn").style.background = fb === "ok" ? "var(--sage-soft)" : "";
    document.getElementById("fbRedubBtn").style.background = fb === "redub" ? "var(--clay-soft)" : "";
  }

  async function open(trackId, tier = "standard", wk = 1) {
    Chime.ensure();
    track = AUDIO_MANIFEST[trackId] || AUDIO_MANIFEST.bodyscan;
    dosageTier = tier;
    weekNum = wk;
    elapsedSec = 0;
    baseElapsedSec = 0;
    playStartWallMs = 0;
    lastWalkBell = 0;
    totalSec = track.durationSec || 1800;
    isPlaying = false;
    startChimed = false;
    if (objectUrl) { URL.revokeObjectURL(objectUrl); objectUrl = ""; }

    if (track.isVideo) {
      MBSRModal.openYogaGuide(track, weekNum);
      return;
    }

    document.getElementById("playerWeekSub").textContent = `第 ${wk} 周 · ${tier === "fallback_20m" ? "忙碌 20 分钟保底版" : "标准正式练习"}`;
    document.getElementById("playerTitle").textContent = track.title;
    document.getElementById("playerPrepTip").textContent = track.prepTip || "";
    document.getElementById("playerLangBadge").textContent = CACHED_AUDIO_IDS.has(track.id) ? "⚡ 本地离线音频" : track.langBadge;

    const scBtn = document.getElementById("playerShortcutBtn");
    if (scBtn) scBtn.style.display = track.localFile ? "inline-flex" : "none";

    const hr = new Date().getHours();
    const lateHour = Number(STATE?.config?.sleep_warning_hour || 22);
    document.getElementById("playerLateWarn").style.display =
      (track.id.startsWith("bodyscan") && hr >= lateHour) ? "inline-flex" : "none";
    document.getElementById("groundingBtn").style.display =
      (wk >= 5 || track.id.startsWith("turning")) ? "inline-flex" : "none";

    audio.pause();
    audio.src = "";
    const cached = await OfflineAudioDB.getTrack(track.id);
    let resolvedLocalFile = null;
    if (!cached && LocalDirBridge.hasBinding() && track.localFile) {
      resolvedLocalFile = await LocalDirBridge.resolveFile(track.localFile);
    }

    if (cached && cached.blob) {
      objectUrl = URL.createObjectURL(cached.blob);
      audio.src = objectUrl;
      document.getElementById("playerStatusText").textContent = `已加载离线音频：${cached.name}（熄屏可播）`;
    } else if (resolvedLocalFile) {
      objectUrl = URL.createObjectURL(resolvedLocalFile);
      audio.src = objectUrl;
      document.getElementById("playerLangBadge").textContent = "📂 Mac 本地目录直连";
      document.getElementById("playerStatusText").textContent = `已直连本地文件：${resolvedLocalFile.name}`;
    } else if (track.officialUrl) {
      audio.src = track.officialUrl;
      document.getElementById("playerStatusText").textContent = track.officialUrl.startsWith("./audio/")
        ? "🎙️ 已加载内置 Rami 定制引导音频（点击开始即可播放）"
        : "已连接官方引导音频（或点下方“快捷指令播本地”）";
    } else if (track.localFile) {
      document.getElementById("playerStatusText").textContent = "该音频已存在本地目录：可点下方“快捷指令播本地”或“选本地音频文件”，也可直接纯静默计时";
    } else {
      document.getElementById("playerStatusText").textContent = "纯静默颂钵模式：开始与结束自动响钵";
    }

    if ("mediaSession" in navigator) {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: track.title,
        artist: "正念 8 周 · MBSR",
        album: `第 ${wk} 周`,
      });
      navigator.mediaSession.setActionHandler("play", () => togglePlay(true));
      navigator.mediaSession.setActionHandler("pause", () => togglePlay(false));
    }

    document.getElementById("playerOverlay").classList.add("show");
    updateUI();
  }

  function loadLocalAudioFile(input) {
    const file = input.files && input.files[0];
    if (!file || !track) return;
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = URL.createObjectURL(file);
    audio.src = objectUrl;
    OfflineAudioDB.saveTrack(track.id, file).then(() => {
      CACHED_AUDIO_IDS.add(track.id);
      document.getElementById("playerLangBadge").textContent = "⚡ 已存离线缓存";
      document.getElementById("playerStatusText").textContent = `已加载并缓存本地文件：${file.name}`;
      showToast("已缓存到离线音频库，以后可离线秒开");
    }).catch(() => {});
  }

  function openViaShortcut() {
    if (!track || !track.localFile) return;
    MBSRTools.openViaShortcut(track.localFile);
  }

  function startTick() {
    clearInterval(timerId);
    timerId = setInterval(() => {
      if (!isPlaying) return;
      elapsedSec = currentWallElapsed();
      if (audio.src && !audio.ended && !audio.paused && Number.isFinite(audio.duration) && audio.duration > 30 && !track.isWalkingTimer) {
        totalSec = Math.floor(audio.duration);
      }
      if (track.isWalkingTimer) {
        if (elapsedSec >= 600 && lastWalkBell < 600) { lastWalkBell = 600; Chime.play("soft"); }
        if (elapsedSec >= 1200 && lastWalkBell < 1200) { lastWalkBell = 1200; Chime.play("soft"); }
      }
      if (elapsedSec >= totalSec && (!audio.src || audio.ended || track.isWalkingTimer || !track.officialUrl)) {
        Chime.play("finish");
        finishNow();
        return;
      }
      updateUI();
    }, 1000);
  }

  function togglePlay(forceState = null) {
    Chime.ensure();
    const next = forceState !== null ? forceState : !isPlaying;
    if (next === isPlaying) return;
    isPlaying = next;
    if (isPlaying) {
      reqWakeLock();
      playStartWallMs = Date.now();
      if (!startChimed) { Chime.play("soft"); startChimed = true; }
      if (audio.src) {
        audio.playbackRate = speeds[speedIdx];
        const p = audio.play();
        if (p && p.catch) {
          p.catch(() => {
            showToast("音频加载受限：已为你切为静音计时或点“快捷指令播本地”");
          });
        }
      }
      startTick();
    } else {
      baseElapsedSec = currentWallElapsed();
      elapsedSec = baseElapsedSec;
      playStartWallMs = 0;
      clearInterval(timerId);
      try { audio.pause(); } catch {}
    }
    updateUI();
  }

  function seekBy(delta) {
    if (audio.src && Number.isFinite(audio.duration)) {
      audio.currentTime = Math.max(0, Math.min(audio.duration - 1, audio.currentTime + delta));
      elapsedSec = Math.floor(audio.currentTime);
      baseElapsedSec = elapsedSec;
      playStartWallMs = isPlaying ? Date.now() : 0;
    } else {
      elapsedSec = Math.max(0, Math.min(totalSec, currentWallElapsed() + delta));
      baseElapsedSec = elapsedSec;
      playStartWallMs = isPlaying ? Date.now() : 0;
    }
    updateUI();
  }

  function cycleSpeed() {
    baseElapsedSec = currentWallElapsed();
    playStartWallMs = isPlaying ? Date.now() : 0;
    speedIdx = (speedIdx + 1) % speeds.length;
    audio.playbackRate = speeds[speedIdx];
    updateUI();
  }

  function toggleDim() {
    isDim = !isDim;
    document.getElementById("playerOverlay").classList.toggle("dark-dim", isDim);
    document.getElementById("dimToggleBtn").textContent = isDim ? "☀️ 恢复暖白" : "🌙 暗屏护眼";
  }

  function closeInternal() {
    isPlaying = false;
    clearInterval(timerId);
    try { audio.pause(); } catch {}
    releaseWakeLock();
    document.getElementById("playerOverlay").classList.remove("show");
  }

  function closeWithConfirm() {
    const cur = currentWallElapsed();
    if (cur >= 60 && isPlaying) {
      if (!confirm("练习正在进行中，确定先收起不记录本次吗？")) return;
    }
    closeInternal();
  }

  function finishNow() {
    const cur = currentWallElapsed();
    closeInternal();
    MBSRModal.openPostPracticeLog(track, dosageTier, weekNum, cur);
  }

  function getCurrentTrack() { return track; }

  return {
    open, togglePlay, seekBy, cycleSpeed, toggleDim,
    loadLocalAudioFile, openViaShortcut, closeWithConfirm, finishNow, getCurrentTrack, updateUI,
  };
})();

// ---------- 弹窗与急救工具 ----------
const MBSRModal = (() => {
  let stopTimer = null;

  function openHtml(html) {
    document.getElementById("modalSheet").innerHTML = html;
    document.getElementById("modalMask").classList.add("show");
  }

  function close() {
    clearInterval(stopTimer);
    document.getElementById("modalMask").classList.remove("show");
    document.getElementById("modalSheet").innerHTML = "";
  }

  function openPostPracticeLog(track, dosageTier, weekNum, measuredSec) {
    const fullMin = Math.max(5, Math.round((track?.durationSec || 1200) / 60));
    const measuredMin = Math.round((measuredSec || 0) / 60);
    // 若用户通过本地快捷键播放后回来手动打卡（计时 < 5 分钟），默认使用曲目完整时长，避免误记成几秒
    const defaultMin = (measuredSec >= 300) ? measuredMin : fullMin;
    const minLooseMin = track?.id === "raisin" ? 8 : 10;

    openHtml(`
      <h3 style="margin:0 0 6px">🌿 练完啦 · 15 秒微记录</h3>
      <div class="card-meta" style="margin-bottom:8px">${esc(track.title)}</div>
      <div style="background:var(--bg);border:1px solid var(--border);border-radius:12px;padding:10px;margin-bottom:10px">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px">
          <span style="font-size:13px;font-weight:600">本次练习时长（分钟）：</span>
          <input type="number" id="postDurationMin" min="1" max="180" value="${defaultMin}"
                 style="width:88px;text-align:center;font-weight:700"
                 oninput="MBSRModal.updateLooseBadge(${minLooseMin})" />
        </div>
        <div class="btn-row" style="margin-top:8px">
          <button class="btn btn-soft btn-sm" onclick="MBSRModal.setPostMin(${fullMin}, ${minLooseMin})">完整版 (${fullMin}m)</button>
          <button class="btn btn-soft btn-sm" onclick="MBSRModal.setPostMin(20, ${minLooseMin})">保底版 (20m)</button>
          ${measuredMin >= 1 ? `<button class="btn btn-soft btn-sm" onclick="MBSRModal.setPostMin(${measuredMin}, ${minLooseMin})">实测 (${measuredMin}m)</button>` : ""}
        </div>
      </div>
      <div id="postLooseBadge" class="badge" style="margin-bottom:10px">
        ${(STATE?.config?.loose_sync_meditation !== false && defaultMin >= minLooseMin)
          ? `🛡️ 保存后将同步记为「自由监督」今日冥想达标 (+${defaultMin}分钟)`
          : `时长满 ${minLooseMin} 分钟可同步「自由监督」每日冥想`}
      </div>
      <div style="font-size:13px;font-weight:600;margin-bottom:4px">此刻感受标签（可多选）：</div>
      <div class="chip-wrap" id="postBodyTags">
        ${BODY_TAGS.map((t) => `<span class="chip" onclick="this.classList.toggle('selected')">${esc(t)}</span>`).join("")}
      </div>
      <input type="text" id="postNoteInput" style="margin-top:8px" placeholder="一句话记下本次最深的体验或发现（可选）" />
      <div class="btn-row" style="margin-top:12px">
        <button class="btn btn-soft" onclick="MBSRModal.close()">暂不保存</button>
        <button class="btn btn-sage" onclick="MBSRApp.commitFormalLog('${track.id}', '${dosageTier}', ${weekNum})">✅ 完成保存</button>
      </div>
    `);
  }

  function setPostMin(m, minLooseMin) {
    const el = document.getElementById("postDurationMin");
    if (el) el.value = m;
    updateLooseBadge(minLooseMin);
  }

  function updateLooseBadge(minLooseMin) {
    const m = Math.max(1, parseInt(document.getElementById("postDurationMin")?.value || "0", 10) || 0);
    const badge = document.getElementById("postLooseBadge");
    if (!badge) return;
    if (STATE?.config?.loose_sync_meditation !== false && m >= minLooseMin) {
      badge.textContent = `🛡️ 保存后将同步记为「自由监督」今日冥想达标 (+${m}分钟)`;
    } else {
      badge.textContent = `时长满 ${minLooseMin} 分钟可同步「自由监督」每日冥想`;
    }
  }

  function openYogaGuide(track, weekNum) {
    openHtml(`
      <h3 style="margin:0 0 6px">🧘 ${esc(track.title)}</h3>
      <div class="card-meta" style="margin-bottom:8px">${esc(track.prepTip)}</div>
      <div class="local-path">📁 ${esc(track.localFile)}</div>
      <button class="btn btn-sage" style="margin-top:10px"
              onclick="MBSRTools.launchYogaVideo('${track.id}', ${weekNum})">
        ▶ 一键直开本地高清瑜伽视频
      </button>
      <div class="btn-row" style="margin-top:10px">
        <label class="btn btn-soft btn-sm" style="cursor:pointer">
          📂 手选视频
          <input type="file" accept="video/*,.mp4,.mov" style="display:none"
                 onchange="MBSRTools.playPickedYoga('${track.id}', ${weekNum}, this)" />
        </label>
        <button class="btn btn-amber btn-sm" onclick="MBSRApp.openYogaCheckin('${track.id}', ${weekNum})">
          ✅ 我已跟着练完 · 打卡
        </button>
        <button class="btn btn-soft btn-sm" onclick="MBSRModal.close()">取消</button>
      </div>
    `);
  }

  function setStopTimer(id) { stopTimer = id; }

  function openPostStrictNote(recordId, title) {
    openHtml(`
      <h3 style="margin:0 0 6px">📝 补充感受微记录</h3>
      <div class="card-meta" style="margin-bottom:8px">${esc(title || "今日正念正式练习")}</div>
      <div style="font-size:13px;font-weight:600;margin-bottom:4px">此刻感受标签（可多选）：</div>
      <div class="chip-wrap" id="strictNoteTags">
        ${BODY_TAGS.map((t) => `<span class="chip" onclick="this.classList.toggle('selected')">${esc(t)}</span>`).join("")}
      </div>
      <input type="text" id="strictNoteInput" style="margin-top:8px" placeholder="一句话记下本次最深的体验（可选）" />
      <div class="btn-row" style="margin-top:12px">
        <button class="btn btn-soft" onclick="MBSRModal.close()">跳过</button>
        <button class="btn btn-sage" onclick="MBSRApp.commitPostStrictNote('${esc(recordId)}')">✅ 保存记录</button>
      </div>
    `);
  }

  return {
    openHtml, close, openPostPracticeLog, setPostMin, updateLooseBadge, openYogaGuide, openPostStrictNote, setStopTimer,
  };
})();

const MBSRTools = (() => {
  function openViaShortcut(localFile) {
    const rel = relPathInsideRoot(localFile);
    if (!rel) return;
    showToast(`正在唤起快捷指令「${SHORTCUT_NAME}」...`, 2200);
    window.location.href = `shortcuts://run-shortcut?name=${encodeURIComponent(SHORTCUT_NAME)}&input=text&text=${encodeURIComponent(rel)}`;
  }

  function showLocalVideoPlayer(file, title, mediaId, weekNum, isYogaPractice = false) {
    const url = URL.createObjectURL(file);
    MBSRModal.openHtml(`
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
        <strong style="font-size:15px">${esc(title)}</strong>
        <button class="btn btn-soft btn-sm" onclick="MBSRModal.close()">关闭</button>
      </div>
      <video id="localCourseVideo" src="${url}" controls playsinline autoplay
             style="width:100%;max-height:56vh;border-radius:14px;background:#111"></video>
      <div class="btn-row" style="margin-top:10px">
        <button class="btn btn-soft btn-sm" onclick="document.getElementById('localCourseVideo').playbackRate=1.0">1.0x</button>
        <button class="btn btn-soft btn-sm" onclick="document.getElementById('localCourseVideo').playbackRate=1.25">1.25x</button>
        <button class="btn btn-soft btn-sm" onclick="document.getElementById('localCourseVideo').playbackRate=1.5">1.5x</button>
        ${isYogaPractice ? `
          <button class="btn btn-sage btn-sm" onclick="MBSRApp.openYogaCheckin('${mediaId}', ${weekNum})">✅ 练完打卡</button>
        ` : `
          <button class="btn btn-sage btn-sm" onclick="MBSRModal.close()">✅ 已自动记为看完</button>
        `}
      </div>
    `);
  }

  async function openMediaById(mediaId) {
    const meta = findMediaById(mediaId);
    if (!meta) return;
    const { item, week, kind } = meta;

    // 无论跳转 Mac 本地文件还是 iOS 快捷指令，先立刻写入已看/已读状态（页面跳转不中断上报）
    MBSRApp.autoMarkMedia(mediaId);

    if (LocalDirBridge.hasBinding()) {
      const file = await LocalDirBridge.resolveFile(item.localFile);
      if (file) {
        if (kind === "reading") {
          const url = URL.createObjectURL(file);
          window.open(url, "_blank", "noopener");
          return;
        }
        showLocalVideoPlayer(file, item.title, mediaId, week, false);
        return;
      }
      showToast("已绑定目录中未找到该文件，转用快捷指令打开...", 2000);
    }
    openViaShortcut(item.localFile);
  }

  async function launchYogaVideo(trackId, weekNum) {
    const tr = AUDIO_MANIFEST[trackId];
    if (!tr) return;
    try {
      localStorage.setItem(PENDING_YOGA_KEY, JSON.stringify({ id: trackId, title: tr.title, weekNum, ts: Date.now() }));
    } catch {}
    if (LocalDirBridge.hasBinding()) {
      const file = await LocalDirBridge.resolveFile(tr.localFile);
      if (file) {
        showLocalVideoPlayer(file, tr.title, tr.id, weekNum, true);
        return;
      }
    }
    openViaShortcut(tr.localFile);
  }

  function playPickedVideoById(mediaId, input) {
    const file = input.files && input.files[0];
    const meta = findMediaById(mediaId);
    if (!file || !meta) return;
    MBSRApp.autoMarkMedia(mediaId);
    showLocalVideoPlayer(file, meta.item.title, mediaId, meta.week, false);
  }

  function playPickedYoga(trackId, weekNum, input) {
    const file = input.files && input.files[0];
    const tr = AUDIO_MANIFEST[trackId];
    if (!file || !tr) return;
    showLocalVideoPlayer(file, tr.title, tr.id, weekNum, true);
  }

  function openStop() {
    Chime.ensure();
    Chime.play("soft");
    let left = 60;
    const steps = [
      { min: 50, tag: "S · Stop（停下）", text: "立刻停下手头动作，哪怕只有 1 秒。离开手机或键盘半步，让身体知道你已接管。" },
      { min: 30, tag: "T · Take a breath（呼吸）", text: "不急不赶，顺其自然地做两次深长而温柔的呼吸，感受空气进出鼻腔与腹部起伏。" },
      { min: 10, tag: "O · Observe（觉察）", text: "默默扫描自己：肩膀有没有耸起？胸口是不是发紧？此刻是什么情绪和念头在说话？" },
      { min: 0,  tag: "P · Proceed（继续）", text: "带着清醒的视角问自己：此刻真正重要的是什么？从容迈出下一步。" },
    ];
    const renderStep = () => {
      const cur = steps.find((s) => left >= s.min) || steps[steps.length - 1];
      const cw = Math.max(1, Number(STATE?.current_week || 1));
      MBSRModal.openHtml(`
        <div style="text-align:center">
          <span class="badge">🛑 STOP 一分钟呼吸空间</span>
          <div style="font-size:46px;font-weight:800;color:var(--sage-dark);margin:8px 0">${left}s</div>
          <h3 style="margin:4px 0">${cur.tag}</h3>
          <p class="card-meta" style="font-size:14px;color:var(--text);line-height:1.6">${cur.text}</p>
          <div class="btn-row" style="margin-top:14px">
            <button class="btn btn-soft" onclick="MBSRModal.close()">收起</button>
            <button class="btn btn-sage" onclick="MBSRApp.logStopSpark(${cw})">🔥 记 1 次 STOP 觉察</button>
          </div>
        </div>
      `);
    };
    renderStep();
    const tid = setInterval(() => {
      left -= 1;
      if (left <= 0) {
        clearInterval(tid);
        Chime.play("finish");
        left = 0;
        renderStep();
      } else {
        const numEl = document.querySelector("#modalSheet div[style*='46px']");
        if (numEl) numEl.textContent = `${left}s`;
        if (left === 50 || left === 30 || left === 10) renderStep();
      }
    }, 1000);
    MBSRModal.setStopTimer(tid);
  }

  function openGrounding() {
    Chime.play("soft");
    let left = 60;
    MBSRModal.openHtml(`
      <div style="text-align:center">
        <span class="badge amber">🌿 60 秒稳态落地安全键</span>
        <h3 style="margin:8px 0">如果此刻情绪过强，我们先回到外部安全点</h3>
        <div class="reading-summary" style="text-align:left">
          <ul>
            <li><strong>双脚踩实地面</strong>：感受鞋底或脚掌与地板接触的踏实支撑感；</li>
            <li><strong>睁眼看看房间里 3 样物体</strong>，在心里默念它们的颜色与形状；</li>
            <li><strong>把手轻轻放在大腿或胸口</strong>，对自己说一句：“我现在是安全的，可以随时暂停。”</li>
          </ul>
        </div>
        <div id="groundTimer" style="font-size:28px;font-weight:700;margin:10px 0;color:var(--sage-dark)">${left}s</div>
        <button class="btn btn-sage" onclick="MBSRModal.close()">我好一点了 · 返回</button>
      </div>
    `);
    const tid = setInterval(() => {
      left -= 1;
      const g = document.getElementById("groundTimer");
      if (g) g.textContent = `${Math.max(0, left)}s`;
      if (left <= 0) clearInterval(tid);
    }, 1000);
    MBSRModal.setStopTimer(tid);
  }

  return {
    openViaShortcut, openMediaById, launchYogaVideo, playPickedVideoById, playPickedYoga, openStop, openGrounding,
  };
})();

// ---------- 主应用控制器 ----------
const MBSRApp = {
  switchTab,
  refresh,

  toggleJourneyWeek(w) {
    JOURNEY_EXPANDED_WEEK = JOURNEY_EXPANDED_WEEK === w ? null : w;
    renderJourney();
  },

  setTimelineFilter(f) {
    TIMELINE_FILTER = f;
    renderProfile();
  },

  onSyncStatusClick() {
    if (!getToken() || !CLOUD_AUTH_OK) {
      this.openTokenModal();
    } else if (isDirty()) {
      this.forceSyncNow();
    } else {
      this.refresh(true);
    }
  },

  openTokenModal() {
    MBSRModal.openHtml(`
      <h3 style="margin:0 0 6px">🔑 绑定「自由监督」云同步密钥</h3>
      <div class="card-meta" style="margin-bottom:10px">
        绑定后，你在手机/Mac 看过的视频、立下的契约、每日冥想打卡会实时双端云同步，且练完正式练习自动同步「自由监督」每日冥想达标。
      </div>
      <input type="password" id="modalTokenInput" placeholder="粘贴 GUARD_TOKEN 密钥" value="${esc(getToken())}" />
      <div class="btn-row" style="margin-top:12px">
        <button class="btn btn-soft" onclick="MBSRModal.close()">稍后再说</button>
        <button class="btn btn-sage" onclick="MBSRApp.saveTokenFromModal()">💾 验证并合并同步到云端</button>
      </div>
    `);
  },

  async saveTokenFromModal() {
    const v = (document.getElementById("modalTokenInput")?.value || "").trim();
    if (!v) { showToast("请先粘贴密钥"); return; }
    localStorage.setItem(TOKEN_KEY, v);
    MBSRModal.close();
    showToast("正在验证并把本机记录合并同步云端...", 2000);
    setDirty(true);
    await refresh(true);
  },

  async forceSyncNow() {
    if (!getToken()) { this.openTokenModal(); return; }
    const ok = await pushLocalMergeQuietly();
    showToast(ok ? "☁️ 已将本机全部进度同步到云端！" : "同步失败，请检查网络或密钥", 2500);
  },

  async submitDay0() {
    const tokInput = document.getElementById("day0TokenInput");
    if (tokInput && tokInput.value.trim()) {
      localStorage.setItem(TOKEN_KEY, tokInput.value.trim());
    }
    const goals = Array.from(document.querySelectorAll("#day0GoalsWrap .chip.selected")).map((el) => el.textContent.trim());
    const daily_anchor_time = document.getElementById("day0Time").value || "20:00";
    const daily_anchor_cue = document.getElementById("day0Cue").value.trim() || daily_anchor_time;
    const remind_enabled = !!document.getElementById("day0Remind").checked;
    const loose_sync_meditation = !!document.getElementById("day0LooseSync").checked;

    const payload = { onboarded: true, goals, daily_anchor_time, daily_anchor_cue, remind_enabled, loose_sync_meditation };
    EDITING_CONTRACT = false;
    ACTIVE_TAB = "today";

    await commitWithCloud(
      (s) => {
        Object.assign(s.config, payload);
        if (s.current_week === 0) s.current_week = 1;
        if (!s.weeks["1"].started_date) s.weeks["1"].started_date = getLogicalTodayStr();
      },
      "mbsr_save_config",
      payload,
      {
        logText: `完成 Day 0 个人契约（锚点 ${daily_anchor_time}）`,
        successToast: "🌿 契约已立下，正式开启第 1 周！",
      }
    );
  },

  exitEditContract() {
    EDITING_CONTRACT = false;
    renderAll();
  },

  reopenDay0() {
    EDITING_CONTRACT = true;
    ACTIVE_TAB = "today";
    renderAll();
  },

  autoMarkMedia(mediaId) {
    const meta = findMediaById(mediaId);
    if (!meta) return;
    const doneSet = new Set((STATE?.weeks?.[String(meta.week)]?.completed_media_ids) || []);
    if (doneSet.has(mediaId)) return;
    this.toggleMedia(mediaId, meta.week, true, { silent: true });
    showToast(`✅ 已自动记录「${meta.item.title}」`, 2200);
  },

  async toggleMedia(mediaId, weekNum, done, opts = {}) {
    const meta = findMediaById(mediaId);
    const title = meta?.item?.title || mediaId;
    const kind = meta?.kind || (mediaId.includes("_r") ? "reading" : "video");
    const today = getLogicalTodayStr();
    const hhmm = getNowHHMM();

    await commitWithCloud(
      (s) => {
        const wk = s.weeks[String(weekNum)] || makeDefaultWeekEntry();
        s.weeks[String(weekNum)] = wk;
        const ids = wk.completed_media_ids || [];
        if (done) {
          if (!ids.includes(mediaId)) ids.push(mediaId);
          s.media_timestamps[mediaId] = s.media_timestamps[mediaId] || {
            date: today, time: hhmm, week: weekNum, title, kind,
          };
        } else {
          wk.completed_media_ids = ids.filter((x) => x !== mediaId);
          delete s.media_timestamps[mediaId];
        }
      },
      "mbsr_mark_media",
      { media_id: mediaId, week: weekNum, title, kind, done },
      {
        successToast: opts.silent ? "" : (done ? "✅ 已记为完成并同步云端" : "已取消完成标记"),
        toastMs: 1400,
      }
    );
  },

  openYogaCheckin(trackId, weekNum) {
    try { localStorage.removeItem(PENDING_YOGA_KEY); } catch {}
    const tr = AUDIO_MANIFEST[trackId] || AUDIO_MANIFEST.yoga1;
    MBSRModal.openPostPracticeLog(tr, "standard", weekNum, tr.durationSec || 1860);
  },

  openPendingYogaCheckin() {
    try {
      const p = JSON.parse(localStorage.getItem(PENDING_YOGA_KEY) || "null");
      if (p && p.id) {
        this.openYogaCheckin(p.id, p.weekNum || Math.max(1, Number(STATE?.current_week || 1)));
      }
    } catch {}
  },

  dismissPendingYoga() {
    try { localStorage.removeItem(PENDING_YOGA_KEY); } catch {}
    renderToday();
  },

  async commitFormalLog(practiceId, dosageTier, weekNum) {
    if (STATE?.strict?.enabled && dosageTier !== "spark_stop") {
      showToast("严格模式下正式练习需通过摄像头摆机位与 AI 终审记账", 3000);
      MBSRModal.close();
      return;
    }
    const tr = AUDIO_MANIFEST[practiceId];
    const practiceLabel = tr?.title || practiceId;
    const mins = Math.max(1, parseInt(document.getElementById("postDurationMin")?.value || "20", 10) || 20);
    const durationSec = mins * 60;
    const body_tags = Array.from(document.querySelectorAll("#postBodyTags .chip.selected")).map((el) => el.textContent.trim());
    const note_text = (document.getElementById("postNoteInput")?.value || "").trim();
    const today = getLogicalTodayStr();
    const hhmm = getNowHHMM();

    MBSRModal.close();
    await commitWithCloud(
      (s) => {
        if (s.current_week === 0) s.current_week = 1;
        s.config.onboarded = true;
        const wk = s.weeks[String(weekNum)] || makeDefaultWeekEntry(today);
        s.weeks[String(weekNum)] = wk;
        if (!wk.started_date) wk.started_date = today;
        if (!wk.formal_dates.includes(today)) wk.formal_dates.push(today);
        wk.formal_sessions_count = (wk.formal_sessions_count || 0) + 1;
        s.formal_logs.unshift({
          id: `loc_f_${Date.now()}`,
          date: today, time: hhmm, week: weekNum,
          practice_type: practiceId, practice_label: practiceLabel, dosage_tier: dosageTier,
          duration_sec: durationSec, body_tags, note_text,
        });
      },
      "mbsr_log_formal",
      {
        practice_type: practiceId,
        practice_label: practiceLabel,
        dosage_tier: dosageTier,
        week: weekNum,
        duration_sec: durationSec,
        body_tags,
        note_text,
      },
      {
        logText: `[W${weekNum} 正式练习] ${practiceLabel} (${mins}分钟)`,
        successToast: "已完成今日正式练习 ✅",
        toastMs: 3000,
      }
    );
  },

  async logStopSpark(weekNum) {
    const today = getLogicalTodayStr();
    const hhmm = getNowHHMM();
    MBSRModal.close();
    await commitWithCloud(
      (s) => {
        s.stop_count_total = (s.stop_count_total || 0) + 1;
        s.formal_logs.unshift({
          id: `loc_stop_${Date.now()}`,
          date: today, time: hhmm, week: weekNum,
          practice_type: "stop", practice_label: "STOP 一分钟呼吸空间",
          dosage_tier: "spark_stop", duration_sec: 60, body_tags: [], note_text: "",
        });
      },
      "mbsr_log_formal",
      {
        practice_type: "stop",
        practice_label: "STOP 一分钟呼吸空间",
        dosage_tier: "spark_stop",
        week: weekNum,
        duration_sec: 60,
      },
      { successToast: "🔥 已记录 1 次 STOP 呼吸空间", toastMs: 2200 }
    );
  },

  async submitInformal(weekNum, calType) {
    const event_summary = (document.getElementById("infEventInput")?.value || "").trim();
    const emotion_and_thoughts = (document.getElementById("infThoughtInput")?.value || "").trim();
    const body_hotspots = Array.from(document.querySelectorAll("#todayHotspots .hotspot-btn.selected")).map((e) => e.textContent.trim());
    const intensity_before = document.getElementById("infBefore")?.value ?? null;
    const intensity_after = document.getElementById("infAfter")?.value ?? null;
    const conflict_style = document.querySelector("#todayConflictChips .chip.warm-sel")?.textContent.trim() || "";

    if (!event_summary && !emotion_and_thoughts && body_hotspots.length === 0) {
      showToast("随便写一句或点个身体部位就好啦");
      return;
    }

    const today = getLogicalTodayStr();
    const hhmm = getNowHHMM();
    await commitWithCloud(
      (s) => {
        s.informal_logs.unshift({
          id: `loc_i_${Date.now()}`,
          date: today, time: hhmm, week: weekNum,
          calendar_type: calType, event_summary, body_hotspots, emotion_and_thoughts,
          intensity_before, intensity_after, conflict_style,
        });
      },
      "mbsr_log_informal",
      {
        week: weekNum,
        calendar_type: calType,
        event_summary,
        body_hotspots,
        emotion_and_thoughts,
        intensity_before,
        intensity_after,
        conflict_style,
      },
      { successToast: "✅ 今日生活觉察已记录" }
    );
  },

  async advanceWeek() {
    const p = computeLocalProgress(STATE);
    if (!p.can_advance) {
      showToast((p.advance_blockers || []).join("；"), 3500);
      return;
    }
    if (p.is_rest_day && Number(STATE.current_week || 1) < 8) {
      const ok = window.confirm("今天是本周第 7 天休息日，你可以直接休息一整天，明天再解锁下一周。\n\n确定现在提前进入下一周吗？（即使现在解锁，今天依然享有休息日豁免，不会被严格模式死线封锁）");
      if (!ok) return;
    }
    const today = getLogicalTodayStr();
    await commitWithCloud(
      (s) => {
        const cw = s.current_week;
        s.weeks[String(cw)].completed_date = today;
        if (cw < 8) {
          s.current_week = cw + 1;
          if (!s.weeks[String(cw + 1)].started_date) s.weeks[String(cw + 1)].started_date = today;
        } else {
          s.graduated = true;
          s.graduated_at = today;
        }
      },
      "mbsr_advance_week",
      {},
      { successToast: "🎉 恭喜晋级新一周！" }
    );
  },

  async flagCurrentAudio(status) {
    const tr = MBSRPlayer.getCurrentTrack();
    if (!tr) return;
    const cur = ((STATE && STATE.audio_feedback) || {})[tr.id];
    const nextStatus = cur === status ? "" : status;
    await commitWithCloud(
      (s) => {
        if (!nextStatus) delete s.audio_feedback[tr.id];
        else s.audio_feedback[tr.id] = nextStatus;
      },
      "mbsr_flag_audio",
      { audio_id: tr.id, status: nextStatus },
      {
        successToast: nextStatus === "redub"
          ? "🎙️ 已加入待用 Rami 重配清单"
          : (nextStatus === "ok" ? "👍 已标记顺耳" : "已取消标记"),
        authToast: false,
      }
    );
    MBSRPlayer.updateUI();
  },

  async importOfflineAudio(trackId, input) {
    const file = input.files && input.files[0];
    if (!file) return;
    await OfflineAudioDB.saveTrack(trackId, file);
    CACHED_AUDIO_IDS.add(trackId);
    showToast(`⚡ 已缓存「${AUDIO_MANIFEST[trackId]?.title || trackId}」到离线库`);
    renderAll();
  },

  async bindLocalRootDir() {
    const ok = await LocalDirBridge.pickRootDir();
    if (ok) renderAll();
  },

  async batchImportAudio(input) {
    const files = Array.from(input.files || []);
    if (!files.length) return;
    let matched = 0;
    const allTracks = Object.values(AUDIO_MANIFEST).filter((t) => !t.isVideo && t.localFile);
    for (const f of files) {
      const fn = f.name.toLowerCase();
      const hit = allTracks.find((t) => {
        const base = t.localFile.split("/").pop().toLowerCase();
        const prefix = base.split("_").slice(0, 2).join("_");
        return fn === base || fn.includes(prefix) || (t.id === "mountain" && fn.includes("mountain"))
          || (t.id === "lake" && fn.includes("lake"))
          || (t.id === "walking" && fn.includes("walking"))
          || (t.id === "rain" && fn.includes("rain"))
          || (t.id === "soften_soothe_allow" && fn.includes("soften"));
      });
      if (hit) {
        await OfflineAudioDB.saveTrack(hit.id, f);
        CACHED_AUDIO_IDS.add(hit.id);
        matched += 1;
      }
    }
    showToast(`⚡ 批量匹配并离线缓存了 ${matched} 条引导音频！`, 3200);
    renderAll();
  },

  async saveReflection(weekNum) {
    const reflection = weekNum === 4
      ? {
          q1: document.getElementById("w4q1")?.value || "",
          q2: document.getElementById("w4q2")?.value || "",
          q3: document.getElementById("w4q3")?.value || "",
        }
      : { letter: document.getElementById("w8letter")?.value || "" };
    await commitWithCloud(
      (s) => { s.weeks[String(weekNum)].reflection = reflection; },
      "mbsr_submit_reflection",
      { week: weekNum, reflection },
      { successToast: `第 ${weekNum} 周反思已保存` }
    );
  },

  exportCertificatePack() {
    const lines = [
      "# Palouse Mindfulness (MBSR) 8周结业申请材料汇总",
      `导出日期：${getLogicalTodayStr()}`,
      `当前进度：第 ${STATE.current_week} 周 ${STATE.graduated ? "(已毕业)" : ""}`,
      "",
      "## 一、每周正式练习汇总 (1-7周)",
    ];
    for (let w = 1; w <= 7; w++) {
      const wk = STATE.weeks[String(w)] || {};
      lines.push(`- **Week ${w}**：开始 ${wk.started_date || "-"} ｜ 完成 ${wk.formal_dates?.length || 0} 天 (${(wk.formal_dates || []).join(", ")})`);
    }
    lines.push("", "## 二、第 4 周中期自评");
    const r4 = STATE.weeks?.["4"]?.reflection || {};
    lines.push(`1. 变化：${r4.q1 || "-"}`, `2. 应对困难：${r4.q2 || "-"}`, `3. 最受用练习：${r4.q3 || "-"}`);
    lines.push("", "## 三、第 8 周结课反思信");
    lines.push(STATE.weeks?.["8"]?.reflection?.letter || "(尚未填写)");
    lines.push("", "## 四、生活觉察精选日志");
    (STATE.informal_logs || []).slice(0, 60).forEach((l) => {
      lines.push(`- [W${l.week} ${l.date}] (${l.calendar_type}) ${l.event_summary} ${(l.body_hotspots || []).join("/")} ${l.emotion_and_thoughts || ""}`);
    });
    const blob = new Blob([lines.join("\n")], { type: "text/markdown;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `Palouse_MBSR_8Week_Completion_${getLogicalTodayStr()}.md`;
    a.click();
    showToast("已导出结业申请档案 (.md)");
  },

  async saveTokenFromProfile() {
    const v = (document.getElementById("profileTokenInput")?.value || "").trim();
    if (!v) { showToast("请先粘贴密钥"); return; }
    localStorage.setItem(TOKEN_KEY, v);
    setDirty(true);
    showToast("正在验证并把本机全部记录同步到云端...");
    await refresh(true);
  },

  startFormalPractice(trackId, dosageTier = "standard", weekNum = null) {
    const wk = Number(weekNum || STATE?.current_week || 1);
    const tr = AUDIO_MANIFEST[trackId] || AUDIO_MANIFEST.bodyscan;
    if (STATE?.strict?.enabled) {
      MBSRStrictCam.openSetup(tr, dosageTier, wk, { isTestRun: false });
    } else {
      MBSRPlayer.open(trackId, dosageTier, wk);
    }
  },

  openStrictTestRun() {
    const cw = Math.max(1, Number(STATE?.current_week || 1));
    const slotP = getPracticeForSlot(cw, STATE?.week_progress?.days_elapsed || 1).primary;
    MBSRStrictCam.openSetup(slotP || AUDIO_MANIFEST.sitting, "standard", cw, { isTestRun: true });
  },

  async requestTempUnlock() {
    if (!getToken()) { this.openTokenModal(); return; }
    const res = await apiCall("mbsr_strict_temp_unlock", {});
    if (res?.ok && res.mbsr) {
      STATE = normalizeState(res.mbsr);
      saveLocalMirror(STATE);
      renderAll();
      showToast(res.msg || "已临时解锁手机与电脑 10 分钟", 3200);
    } else {
      showToast(res?.msg || "临时解锁失败", 2800);
    }
  },

  async saveStrictConfig() {
    if (!getToken()) { this.openTokenModal(); return; }
    const dlVal = document.getElementById("scDeadline")?.value || "10:00";
    const rawQuota = parseInt(document.getElementById("scUnlockQuota")?.value ?? "2", 10);
    const payload = {
      strict_mode_enabled: !!document.getElementById("scEnabled")?.checked,
      strict_deadline_time: dlVal,
      strict_penalty_minutes: parseInt(document.getElementById("scPenalty")?.value || "90", 10) || 90,
      strict_temp_unlock_quota: Number.isNaN(rawQuota) ? 2 : rawQuota,
      strict_temp_unlock_minutes: parseInt(document.getElementById("scUnlockMin")?.value || "10", 10) || 10,
      strict_min_minutes: parseInt(document.getElementById("scMinMinutes")?.value || "20", 10) || 20,
      strict_exempt_rest_day: !!document.getElementById("scExemptRest")?.checked,
    };
    const res = await apiCall("mbsr_strict_config", payload);
    if (res?.ok && res.mbsr) {
      STATE = normalizeState(res.mbsr);
      saveLocalMirror(STATE);
      renderAll();
      showToast(res.msg || "严格模式规则已保存", 3200);
    } else {
      showToast(res?.msg || "保存严格模式规则失败", 3200);
    }
  },

  async cancelStrictPending() {
    const res = await apiCall("mbsr_strict_cancel_pending", {});
    if (res?.ok && res.mbsr) {
      STATE = normalizeState(res.mbsr);
      saveLocalMirror(STATE);
      renderAll();
      showToast(res.msg || "已撤销预约放宽", 2400);
    } else {
      showToast(res?.msg || "撤销失败", 2400);
    }
  },

  async saveStrictAiConfig() {
    if (!getToken()) { this.openTokenModal(); return; }
    const api_url = (document.getElementById("scAiUrl")?.value || "").trim();
    const api_key = (document.getElementById("scAiKey")?.value || "").trim();
    const model = (document.getElementById("scAiModel")?.value || "").trim();
    if (!api_key) {
      showToast("请先输入视觉 AI API Key");
      return;
    }
    const res = await apiCall("update_meditation_ai", { api_url, api_key, model });
    if (res?.ok) {
      showToast(res.msg || "云端视觉 AI 已激活", 2800);
      await refresh(false);
    } else {
      showToast(res?.msg || "配置保存失败", 2800);
    }
  },

  async commitPostStrictNote(recordId) {
    const body_tags = Array.from(document.querySelectorAll("#strictNoteTags .chip.selected")).map((el) => el.textContent.trim());
    const note_text = (document.getElementById("strictNoteInput")?.value || "").trim();
    MBSRModal.close();
    const res = await apiCall("mbsr_update_formal_note", { record_id: recordId, body_tags, note_text });
    if (res?.ok && res.mbsr) {
      STATE = normalizeState(res.mbsr);
      saveLocalMirror(STATE);
      renderAll();
      showToast("✅ 已补充感受笔记", 2200);
    } else {
      showToast(res?.msg || "补充保存失败", 2400);
    }
  },
};

const MBSRStrictCam = createStrictCameraController({
  apiCall,
  getState: () => STATE,
  onStateSynced: (mbsrObj) => {
    if (!mbsrObj) return;
    STATE = normalizeState(mbsrObj);
    saveLocalMirror(STATE);
    setDirty(false);
    updateSyncBanner();
    renderAll();
  },
  getToken,
  showToast,
  esc,
  fmtMMSS,
  Chime,
  OfflineAudioDB,
  LocalDirBridge,
  openNoteModal: (recordId, title) => MBSRModal.openPostStrictNote(recordId, title),
  onBackgroundWait: () => startPendingVerdictRefresh(),
});

window.MBSRApp = MBSRApp;
window.MBSRPlayer = MBSRPlayer;
window.MBSRModal = MBSRModal;
window.MBSRTools = MBSRTools;
window.MBSRStrictCam = MBSRStrictCam;

setInterval(() => {
  const nowSec = Math.floor(Date.now() / 1000);
  ["strictLockCountdown", "strictTempCountdown"].forEach((id) => {
    const node = document.getElementById(id);
    if (!node) return;
    const ends = Number(node.getAttribute("data-ends") || 0);
    if (ends > 0) node.textContent = fmtMMSS(Math.max(0, ends - nowSec));
  });
  const dlNode = document.getElementById("strictDeadlineCountdown");
  if (dlNode) {
    const ends = Number(dlNode.getAttribute("data-ends") || 0);
    if (ends > 0) {
      const rem = ends - nowSec;
      dlNode.textContent = rem > 0 ? `距截止 ${fmtMMSS(rem)}` : "已到截止点";
    }
  }
}, 1000);

// 初始化：支持 #token=... 自动导入 & #stop 直达一分钟急救
(function init() {
  try {
    const h = window.location.hash || "";
    const m = h.match(/token=([^&]+)/);
    if (m && m[1]) {
      localStorage.setItem(TOKEN_KEY, decodeURIComponent(m[1]));
      history.replaceState(null, "", window.location.pathname + window.location.search + (h.includes("stop") ? "#stop" : ""));
    }
  } catch {}
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  }
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      if (isDirty() && getToken()) pushLocalMergeQuietly();
      if (!(MBSRStrictCam && MBSRStrictCam.isActive && MBSRStrictCam.isActive())) {
        if (Date.now() - LAST_AUTO_REFRESH_MS >= 3000) {
          refresh(false);
        } else if (STATE && STATE.current_week >= 1 && ACTIVE_TAB === "today") {
          renderToday();
        }
      }
    }
  });
  setInterval(() => {
    if (document.visibilityState === "visible" && !(MBSRStrictCam && MBSRStrictCam.isActive && MBSRStrictCam.isActive())) {
      if (Date.now() - LAST_AUTO_REFRESH_MS >= 25000) refresh(false);
    }
  }, 30000);
  refresh(false).then(() => {
    if ((window.location.hash || "").includes("stop")) {
      switchTab("toolkit");
      setTimeout(() => MBSRTools.openStop(), 180);
    }
  });
})();
