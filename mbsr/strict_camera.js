// 正念 8 周 · 严格模式全屏机位预览、每 20 秒静默抓拍、6 帧 3x2 拼图与双通道 AI 终审模块

export function createStrictCameraController(deps) {
  const {
    apiCall,
    getState,
    onStateSynced,
    getToken,
    showToast,
    esc,
    fmtMMSS,
    Chime,
    OfflineAudioDB,
    LocalDirBridge,
    openNoteModal,
    onBackgroundWait,
  } = deps;

  // 持久化音频元素 + 静音 WAV，用于在用户点击瞬间解锁 iOS Safari 自动播放
  const persistentAudio = new Audio();
  persistentAudio.playsInline = true;
  persistentAudio.preload = "auto";
  const SILENT_WAV_URL = (() => {
    const dataLen = 256;
    const buf = new ArrayBuffer(44 + dataLen);
    const v = new DataView(buf);
    const ws = (off, str) => { for (let i = 0; i < str.length; i++) v.setUint8(off + i, str.charCodeAt(i)); };
    ws(0, "RIFF"); v.setUint32(4, 36 + dataLen, true);
    ws(8, "WAVE"); ws(12, "fmt "); v.setUint32(16, 16, true);
    v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, 22050, true); v.setUint32(28, 44100, true);
    v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    ws(36, "data"); v.setUint32(40, dataLen, true);
    return URL.createObjectURL(new Blob([buf], { type: "audio/wav" }));
  })();
  let activeAudioKind = ""; // "" | "unlock" | "preview" | "practice"

  const ST = {
    phase: "idle", // idle | setup | delay | running | submitting | polling | done
    track: null,
    dosageTier: "standard",
    weekNum: 1,
    isTestRun: false,
    facingMode: localStorage.getItem("mbsr_strict_facing") || "user",
    delaySec: Number(localStorage.getItem("mbsr_strict_delay_sec") || "10"),
    yogaMode: "inline_video", // inline_video | pc_monitor
    previewOpenInRun: false,
    dimDark: true,

    stream: null,
    wakeLock: null,
    yogaObjectUrl: "",
    yogaFile: null,
    audioObjectUrl: "",
    audioBaseLabel: "",

    session: null,
    delayTimer: null,
    delayRemain: 0,
    runTimer: null,
    pollTimer: null,
    pollInFlight: false,
    previewAudioTimer: null,

    startWallMs: 0,
    elapsedSec: 0,
    minReqSec: 1200,
    targetSec: 1800,
    tabSwitches: 0,
    lastTabSwitchTs: 0,

    // 20s 抓拍与 3x2 拼图缓存
    nextCaptureSec: 20,
    captureIntervalSec: 20,
    framesCount: 0,
    darkFrames: 0,
    staticFrames: 0,
    prevTinyGray: null,
    pendingTiles: [], // up to 6 canvases of 240x180
    collages: [], // JPEG data URLs (720x360)
    sampledCollages: [],
    lastSubmitPayload: null,
    pendingJobId: "",
    isStarting: false,
  };

  function el(id) { return document.getElementById(id); }

  function stopPreviewAudio() {
    if (ST.previewAudioTimer) {
      clearTimeout(ST.previewAudioTimer);
      ST.previewAudioTimer = null;
    }
    if (activeAudioKind === "preview") {
      try {
        persistentAudio.pause();
        persistentAudio.currentTime = 0;
      } catch {}
      activeAudioKind = "";
    }
  }

  function unlockAudioForIOS() {
    if (activeAudioKind === "preview" || activeAudioKind === "practice") return;
    try {
      activeAudioKind = "unlock";
      persistentAudio.muted = true;
      persistentAudio.src = SILENT_WAV_URL;
      const p = persistentAudio.play();
      if (p && p.then) {
        p.then(() => {
          if (activeAudioKind === "unlock") {
            persistentAudio.pause();
            persistentAudio.currentTime = 0;
            persistentAudio.muted = false;
            activeAudioKind = "";
          }
        }).catch(() => {
          if (activeAudioKind === "unlock") {
            persistentAudio.muted = false;
            activeAudioKind = "";
          }
        });
      } else {
        persistentAudio.muted = false;
      }
    } catch {
      persistentAudio.muted = false;
    }
  }

  function releaseMedia() {
    if (ST.delayTimer) { clearInterval(ST.delayTimer); ST.delayTimer = null; }
    if (ST.runTimer) { clearInterval(ST.runTimer); ST.runTimer = null; }
    if (ST.pollTimer) { clearInterval(ST.pollTimer); ST.pollTimer = null; }
    ST.pollInFlight = false;
    if (ST.previewAudioTimer) { clearTimeout(ST.previewAudioTimer); ST.previewAudioTimer = null; }
    if (ST.stream) {
      ST.stream.getTracks().forEach((t) => { try { t.stop(); } catch {} });
      ST.stream = null;
    }
    ["strictSetupVideo", "strictRunVideo"].forEach((vidId) => {
      const v = el(vidId);
      if (v) v.srcObject = null;
    });
    activeAudioKind = "";
    persistentAudio.onplay = null;
    persistentAudio.onpause = null;
    persistentAudio.onended = null;
    try {
      persistentAudio.pause();
      persistentAudio.muted = false;
      persistentAudio.removeAttribute("src");
      persistentAudio.load();
    } catch {}
    const yv = el("strictYogaVideo");
    if (yv) { try { yv.pause(); yv.src = ""; } catch {} }
    if (ST.audioObjectUrl) { URL.revokeObjectURL(ST.audioObjectUrl); ST.audioObjectUrl = ""; }
    if (ST.yogaObjectUrl) { URL.revokeObjectURL(ST.yogaObjectUrl); ST.yogaObjectUrl = ""; }
    try { if (ST.wakeLock) { ST.wakeLock.release(); ST.wakeLock = null; } } catch {}
  }

  async function reqWakeLock() {
    try {
      if ("wakeLock" in navigator && !ST.wakeLock) {
        ST.wakeLock = await navigator.wakeLock.request("screen");
      }
    } catch {}
  }

  async function startCameraStream(videoElemId) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showToast("当前浏览器不支持摄像头 API，请用 Safari / Chrome 打开", 3200);
      return false;
    }
    if (ST.stream) {
      const v = el(videoElemId);
      if (v) {
        v.srcObject = ST.stream;
        v.style.transform = ST.facingMode === "user" ? "scaleX(-1)" : "none";
        try { await v.play(); } catch {}
      }
      return true;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: ST.facingMode, width: { ideal: 640 }, height: { ideal: 480 } },
        audio: false,
      });
      ST.stream = stream;
      const v = el(videoElemId);
      if (v) {
        v.srcObject = stream;
        v.style.transform = ST.facingMode === "user" ? "scaleX(-1)" : "none";
        try { await v.play(); } catch {}
      }
      return true;
    } catch (err) {
      showToast(`无法打开摄像头：${err?.message || "请检查浏览器相机权限"}`, 3400);
      return false;
    }
  }

  function postureGuidanceFor(track) {
    const id = track?.id || "";
    if (id.startsWith("bodyscan")) {
      return "🛏️ <strong>躺姿/身体扫描机位建议</strong>：手机立在床头柜、瑜珈垫斜侧支架，让镜头拍到你的上半身或侧身躺卧；平躺盖薄毯闭眼休息完全合规！";
    }
    if (track?.isVideo) {
      return "🧘 <strong>瑜伽拉伸机位建议</strong>：手机立在垫前 1.2–2 米，尽量拍全瑜伽垫；同屏播本地 MP4 不离开网页，就不会中断抓拍。";
    }
    if (track?.isWalkingTimer) {
      return "🚶 <strong>正念行禅机位建议</strong>：把手机放在能拍到你室内来回慢走走廊或客厅的角落，来回走动偶尔出镜边缘没关系。";
    }
    return "🪷 <strong>静坐/品尝机位建议</strong>：手机立在面前 0.5–1 米，能看到静坐上半身即可，闭眼或微垂眼帘、喝口水整理衣服都正常合规。";
  }

  function attachVideoStreamTo(videoElemId) {
    const v = el(videoElemId);
    if (!v || !ST.stream) return;
    v.srcObject = ST.stream;
    v.style.transform = ST.facingMode === "user" ? "scaleX(-1)" : "none";
    v.play().catch(() => {});
  }

  async function resolveTrackAudioSource(track) {
    if (!track || track.isVideo) return { url: "", label: "", kind: "none" };
    const cached = await OfflineAudioDB.getTrack(track.id);
    if (cached && cached.blob) {
      if (ST.audioObjectUrl) URL.revokeObjectURL(ST.audioObjectUrl);
      ST.audioObjectUrl = URL.createObjectURL(cached.blob);
      return { url: ST.audioObjectUrl, label: `⚡ 离线音频引导中：${cached.name}`, kind: "offline", name: cached.name };
    }
    if (LocalDirBridge.hasBinding() && track.localFile) {
      const lf = await LocalDirBridge.resolveFile(track.localFile);
      if (lf) {
        if (ST.audioObjectUrl) URL.revokeObjectURL(ST.audioObjectUrl);
        ST.audioObjectUrl = URL.createObjectURL(lf);
        return { url: ST.audioObjectUrl, label: `📂 本地直连音频引导中：${lf.name}`, kind: "local", name: lf.name };
      }
    }
    if (track.officialUrl) {
      const isBundled = track.officialUrl.startsWith("./audio/");
      return {
        url: track.officialUrl,
        label: isBundled ? "🎙️ 内置 Rami 引导播放中" : "🌐 在线官方音频引导中...",
        kind: isBundled ? "bundled" : "online",
      };
    }
    return { url: "", label: "🔔 纯静默颂钵计时中（请安心跟随呼吸）", kind: "chime" };
  }

  async function resolveTrackMediaHint(track) {
    if (!track) return "";
    if (track.isVideo) {
      if (!ST.yogaFile && LocalDirBridge.hasBinding() && track.localFile) {
        const f = await LocalDirBridge.resolveFile(track.localFile);
        if (f) ST.yogaFile = f;
      }
      return ST.yogaFile ? `⚡ 已就绪本地视频：${ST.yogaFile.name}` : "请选择本地瑜伽 MP4（同屏播不跳出网页）";
    }
    const cached = await OfflineAudioDB.getTrack(track.id);
    if (cached && cached.blob) return `⚡ 已加载离线音频：${cached.name}`;
    if (LocalDirBridge.hasBinding() && track.localFile) {
      const f = await LocalDirBridge.resolveFile(track.localFile);
      if (f) return `📂 已直连 Mac 本地音频：${f.name}`;
    }
    if (track.officialUrl && track.officialUrl.startsWith("./audio/")) {
      return "🎙️ 已内置 Rami 定制广东男声（点开始自动播放）";
    }
    if (track.officialUrl) return "🌐 将使用在线引导音频";
    return "🔔 纯静默颂钵计时（无音频，可下方选本地文件）";
  }

  async function renderSetupView() {
    const ov = el("strictOverlay");
    if (!ov) return;
    ov.classList.remove("dark-dim");
    ov.classList.add("show");
    const tr = ST.track;
    const state = getState() || {};
    const strictRuntime = state?.strict?.runtime || {};
    const isLocked = strictRuntime.lock_status && strictRuntime.lock_status !== "UNLOCKED";
    const aiInfo = state?.strict?.ai || {};
    const macOn = !!state?.strict?.mac_online;
    const mediaHint = await resolveTrackMediaHint(tr);

    const minStrictMin = Number(state?.strict?.min_minutes || 20);
    const reqMinDisplay = tr.id === "raisin" ? Math.min(minStrictMin, 8) : minStrictMin;

    const aiChannelHint = aiInfo.configured
      ? `☁️ 优先云端视觉 AI (${esc(aiInfo.model || "API")})`
      : (macOn
        ? "💻 云端 API 未配 · 当前 Mac 在线，将由 Codex 自动视觉终审"
        : "⚠️ 未配云端 API 且 Mac 离线 · 建议先在「工具」配 Key 或打开 Mac 自由监督");

    ov.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:10px">
        <button class="btn btn-soft btn-sm" onclick="MBSRStrictCam.closeSetup()">← 取消返回</button>
        <span class="badge">${esc(tr.title)} · 摆机位预览</span>
        <button class="btn btn-soft btn-sm" onclick="MBSRStrictCam.toggleFacing()">🔄 ${ST.facingMode === "user" ? "前置" : "后置"}</button>
      </div>

      <div class="cam-preview-shell">
        <video id="strictSetupVideo" playsinline muted autoplay></video>
        <div class="cam-grid">
          <div></div><div></div><div></div>
          <div></div><div></div><div></div>
          <div></div><div></div><div></div>
        </div>
        <div class="cam-overlay-badge">📷 每 20 秒抓拍 1 帧 · 每 6 帧合 1 张 3×2 拼图 · 阅后即焚</div>
      </div>

      <div class="card" style="margin:12px 0 10px;padding:12px 14px">
        <div style="font-size:13px;line-height:1.5">${postureGuidanceFor(tr)}</div>
        <div class="card-meta" style="margin-top:6px">${aiChannelHint}</div>
        <div class="card-meta" style="margin-top:4px">
          🎧 媒体通道：<strong>${esc(mediaHint)}</strong> · 达标门槛：<strong>${reqMinDisplay} 分钟</strong>
        </div>

        ${!tr.isVideo ? `
          <div style="margin-top:8px;display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            <button class="btn btn-soft btn-sm" onclick="MBSRStrictCam.previewAudio()">🔊 试听 3 秒</button>
            <label class="btn btn-soft btn-sm" style="cursor:pointer">
              📂 选本地音频(存离线)
              <input type="file" accept="audio/*,.mp3,.wav,.m4a" style="display:none"
                     onchange="MBSRStrictCam.pickAudioFile(this)" />
            </label>
          </div>
        ` : ""}

        ${tr.isVideo ? `
          <div style="margin-top:10px;padding-top:10px;border-top:1px dashed var(--border)">
            <div style="font-size:12.5px;font-weight:700;margin-bottom:6px">🧘 瑜伽视频播放方式（防切换中断摄像头）：</div>
            <div class="btn-row" style="margin-top:0">
              <button class="btn ${ST.yogaMode === "inline_video" ? "btn-sage" : "btn-soft"} btn-sm"
                      onclick="MBSRStrictCam.setYogaMode('inline_video')">📱 本机同屏播 MP4 + 抓拍</button>
              <button class="btn ${ST.yogaMode === "pc_monitor" ? "btn-sage" : "btn-soft"} btn-sm"
                      onclick="MBSRStrictCam.setYogaMode('pc_monitor')">💻 电脑放视频 · 手机纯监考</button>
            </div>
            ${ST.yogaMode === "inline_video" ? `
              <div style="margin-top:8px;display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                <label class="btn btn-soft btn-sm" style="cursor:pointer">
                  📂 ${ST.yogaFile ? "更换本地瑜伽 MP4" : "选取本地瑜伽 MP4 文件"}
                  <input type="file" accept="video/*,.mp4,.mov,.m4v" style="display:none"
                         onchange="MBSRStrictCam.pickYogaFile(this)" />
                </label>
                <span class="card-meta">${ST.yogaFile ? esc(ST.yogaFile.name) : `推荐文件：${esc((tr.localFile || "").split("/").pop())}`}</span>
              </div>
            ` : ""}
          </div>
        ` : ""}

        <div style="margin-top:10px;padding-top:10px;border-top:1px dashed var(--border);display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
          <span style="font-size:12.5px;font-weight:600">⏱️ 走回位准备延时（期间不抓拍）：</span>
          <div style="display:flex;gap:6px">
            ${[0, 5, 10, 15].map((s) => `
              <button class="filter-pill ${ST.delaySec === s ? "active" : ""}"
                      onclick="MBSRStrictCam.setDelaySec(${s})">${s === 0 ? "立即" : `${s}s`}</button>
            `).join("")}
          </div>
        </div>
      </div>

      <div style="max-width:520px;width:100%;margin:0 auto">
        <button class="btn btn-sage" onclick="MBSRStrictCam.beginPractice(false)">
          ✅ 机位已摆好，开始正式练习（${esc(ST.dosageTier === "fallback_20m" ? "20分钟保底" : tr.durationLabel)}）
        </button>
        ${!isLocked ? `
          <button class="btn btn-soft" style="margin-top:8px" onclick="MBSRStrictCam.beginPractice(true)">
            🧪 1 分钟机位与 AI 试跑（验证摄像头与视觉裁判 · 不记打卡）
          </button>
        ` : ""}
      </div>
    `;

    await startCameraStream("strictSetupVideo");
  }

  async function openSetup(track, dosageTier = "standard", weekNum = 1, opts = {}) {
    if (!getToken()) {
      showToast("严格模式需先绑定「自由监督」同步密钥才可云端验收", 3000);
      window.MBSRApp?.openTokenModal?.();
      return;
    }
    Chime.ensure();
    ST.phase = "setup";
    ST.track = track;
    ST.dosageTier = dosageTier;
    ST.weekNum = weekNum;
    ST.isTestRun = !!opts.isTestRun;
    ST.isStarting = false;
    ST.session = null;
    ST.yogaFile = null;
    ST.framesCount = 0;
    ST.darkFrames = 0;
    ST.staticFrames = 0;
    ST.prevTinyGray = null;
    ST.pendingTiles = [];
    ST.collages = [];
    ST.sampledCollages = [];
    ST.lastSubmitPayload = null;
    ST.tabSwitches = 0;
    ST.lastTabSwitchTs = 0;
    await renderSetupView();
  }

  function closeSetup() {
    const wasWaitingVerdict = ST.phase === "polling" || ST.phase === "submitting";
    releaseMedia();
    ST.phase = "idle";
    const ov = el("strictOverlay");
    if (ov) {
      ov.classList.remove("show", "dark-dim");
      ov.innerHTML = "";
    }
    if (wasWaitingVerdict && typeof onBackgroundWait === "function") {
      onBackgroundWait();
    }
  }

  async function toggleFacing() {
    ST.facingMode = ST.facingMode === "user" ? "environment" : "user";
    localStorage.setItem("mbsr_strict_facing", ST.facingMode);
    if (ST.stream) {
      ST.stream.getTracks().forEach((t) => { try { t.stop(); } catch {} });
      ST.stream = null;
    }
    const vidId = ST.phase === "setup" ? "strictSetupVideo" : "strictRunVideo";
    await startCameraStream(vidId);
  }

  function setDelaySec(s) {
    ST.delaySec = s;
    localStorage.setItem("mbsr_strict_delay_sec", String(s));
    renderSetupView();
  }

  function setYogaMode(m) {
    ST.yogaMode = m === "pc_monitor" ? "pc_monitor" : "inline_video";
    renderSetupView();
  }

  function pickYogaFile(input) {
    const file = input.files && input.files[0];
    if (!file) return;
    ST.yogaFile = file;
    renderSetupView();
  }

  async function pickAudioFile(input) {
    const file = input.files && input.files[0];
    if (!file || !ST.track) return;
    stopPreviewAudio();
    try {
      await OfflineAudioDB.saveTrack(ST.track.id, file);
      showToast(`⚡ 已离线保存音频：${file.name}`, 2400);
      await renderSetupView();
    } catch (err) {
      showToast(`保存离线音频失败：${err?.message || "请重试"}`, 2800);
    }
  }

  async function previewAudio() {
    if (!ST.track || ST.track.isVideo) return;
    stopPreviewAudio();
    const resolved = await resolveTrackAudioSource(ST.track);
    if (!resolved.url) {
      showToast("当前曲目暂无可用音频，请先点「选本地音频(存离线)」导入", 2800);
      return;
    }
    try {
      activeAudioKind = "preview";
      persistentAudio.muted = false;
      persistentAudio.src = resolved.url;
      persistentAudio.currentTime = 0;
      await persistentAudio.play();
      showToast("🔊 正在试听 3 秒（请确认手机媒体音量）", 2600);
      ST.previewAudioTimer = setTimeout(() => {
        stopPreviewAudio();
      }, 3500);
    } catch (err) {
      activeAudioKind = "";
      showToast(`无法播放试听音频：${err?.message || "请检查网络或文件"}`, 2800);
    }
  }

  function flushCollageFromPending(forcePad = false) {
    if (ST.pendingTiles.length === 0) return;
    const cols = 3;
    const rows = 2;
    const tw = 240;
    const th = 180;
    const sheet = document.createElement("canvas");
    sheet.width = cols * tw;
    sheet.height = rows * th;
    const ctx = sheet.getContext("2d");
    ctx.fillStyle = "#181C18";
    ctx.fillRect(0, 0, sheet.width, sheet.height);
    for (let i = 0; i < Math.min(6, ST.pendingTiles.length); i++) {
      const c = i % cols;
      const r = Math.floor(i / cols);
      ctx.drawImage(ST.pendingTiles[i], c * tw, r * th, tw, th);
    }
    if (forcePad && ST.pendingTiles.length < 6) {
      ctx.fillStyle = "#9BA59C";
      ctx.font = "14px sans-serif";
      ctx.fillText(`尾段补齐 ${ST.pendingTiles.length}/6 帧`, (ST.pendingTiles.length % cols) * tw + 18, Math.floor(ST.pendingTiles.length / cols) * th + 95);
    }
    ST.collages.push(sheet.toDataURL("image/jpeg", 0.62));
    ST.pendingTiles = [];
  }

  function captureSingleFrame() {
    const vid = el("strictRunVideo");
    if (!vid || !vid.videoWidth || !vid.videoHeight) return;

    const tw = 240;
    const th = 180;
    const tile = document.createElement("canvas");
    tile.width = tw;
    tile.height = th;
    const ctx = tile.getContext("2d");
    if (ST.facingMode === "user") {
      ctx.save();
      ctx.translate(tw, 0);
      ctx.scale(-1, 1);
      ctx.drawImage(vid, 0, 0, tw, th);
      ctx.restore();
    } else {
      ctx.drawImage(vid, 0, 0, tw, th);
    }

    // 计算均值亮度与低分像素帧差（防遮挡全黑或拿静止照片欺骗）
    const tiny = document.createElement("canvas");
    tiny.width = 24;
    tiny.height = 18;
    const tctx = tiny.getContext("2d", { willReadFrequently: true });
    tctx.drawImage(tile, 0, 0, 24, 18);
    const data = tctx.getImageData(0, 0, 24, 18).data;
    const curGray = new Float32Array(24 * 18);
    let sumLuma = 0;
    let diffSum = 0;
    for (let i = 0; i < curGray.length; i++) {
      const idx = i * 4;
      const g = 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
      curGray[i] = g;
      sumLuma += g;
      if (ST.prevTinyGray) diffSum += Math.abs(g - ST.prevTinyGray[i]);
    }
    const meanLuma = sumLuma / curGray.length;
    if (meanLuma < 14) ST.darkFrames += 1;
    if (ST.prevTinyGray && (diffSum / curGray.length) < 0.25) ST.staticFrames += 1;
    ST.prevTinyGray = curGray;

    // 左下角叠加 MM:SS 时间戳
    const tsLabel = fmtMMSS(ST.elapsedSec);
    ctx.fillStyle = "rgba(0, 0, 0, 0.58)";
    ctx.fillRect(6, th - 26, 54, 20);
    ctx.fillStyle = "#FFFFFF";
    ctx.font = "bold 12px monospace";
    ctx.fillText(tsLabel, 12, th - 12);

    ST.framesCount += 1;
    ST.pendingTiles.push(tile);
    if (ST.pendingTiles.length >= 6) {
      flushCollageFromPending(false);
    }
    const statEl = el("strictCapStat");
    if (statEl) {
      statEl.textContent = `已抓拍 ${ST.framesCount} 帧 · 已合成 ${ST.collages.length} 张 3×2 拼图`;
    }
  }

  function sampleCollagesEvenly(allCollages, maxCount = 6) {
    if (allCollages.length <= maxCount) return [...allCollages];
    const picked = [];
    const lastIdx = allCollages.length - 1;
    for (let i = 0; i < maxCount; i++) {
      const idx = Math.round((i * lastIdx) / (maxCount - 1));
      picked.push(allCollages[idx]);
    }
    return picked;
  }

  async function beginPractice(isTestRun) {
    if (ST.isStarting || ST.phase === "delay" || ST.phase === "running") return;
    ST.isStarting = true;
    try {
      stopPreviewAudio();
      unlockAudioForIOS();
      Chime.ensure();
      const tr = ST.track;
      if (!isTestRun && tr.isVideo && ST.yogaMode === "inline_video" && !ST.yogaFile) {
        showToast("请先点击「选取本地瑜伽 MP4 文件」，或切换到「电脑放视频 · 手机纯监考」", 3200);
        return;
      }
      if (!ST.stream) {
        const camOk = await startCameraStream("strictSetupVideo");
        if (!camOk) return;
      }

      ST.isTestRun = !!isTestRun;
      const targetMinutes = isTestRun
        ? 1
        : (ST.dosageTier === "fallback_20m" ? 20 : Math.max(8, Math.round((tr.durationSec || 1800) / 60)));

      showToast("正在向云端签发严格模式监督会话...", 1600);
      const res = await apiCall("mbsr_strict_session_start", {
        practice_type: tr.id,
        practice_label: tr.title,
        dosage_tier: ST.dosageTier,
        week: ST.weekNum,
        target_minutes: targetMinutes,
        is_test_run: isTestRun,
      });
      if (!res || !res.ok || !res.session) {
        showToast(res?.msg || "签发监督会话失败，请检查网络与密钥", 3200);
        return;
      }
      ST.session = res.session;
      onStateSynced(res.mbsr);
      ST.minReqSec = isTestRun ? 48 : Math.max(465, Number(res.session.min_required_minutes || 20) * 60 - 15);
      ST.targetSec = targetMinutes * 60;
      ST.captureIntervalSec = isTestRun ? 15 : Number(getState()?.strict?.capture_interval_sec || 20);
      ST.nextCaptureSec = isTestRun ? 10 : ST.captureIntervalSec;
      ST.framesCount = 0;
      ST.darkFrames = 0;
      ST.staticFrames = 0;
      ST.prevTinyGray = null;
      ST.pendingTiles = [];
      ST.collages = [];
      ST.tabSwitches = 0;
      ST.lastTabSwitchTs = 0;

      if (ST.delaySec > 0) {
        enterDelayCountdown(ST.delaySec);
      } else {
        enterRunningPhase();
      }
    } finally {
      ST.isStarting = false;
    }
  }

  function enterDelayCountdown(secs) {
    ST.phase = "delay";
    ST.delayRemain = secs;
    const ov = el("strictOverlay");
    ov.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center">
        <span class="badge">${esc(ST.track.title)}</span>
        <button class="btn btn-soft btn-sm" onclick="MBSRStrictCam.cancelSession()">取消</button>
      </div>
      <div style="text-align:center;margin:auto;max-width:440px">
        <div style="font-size:15px;font-weight:700;margin-bottom:8px">🚶 请回到瑜伽垫 / 坐垫摆好姿势</div>
        <div id="strictDelayNum" style="font-size:64px;font-weight:800;color:var(--sage);line-height:1.1">${ST.delayRemain}</div>
        <div class="card-meta" style="margin-top:10px">倒计时结束响钵后才开始每 ${ST.captureIntervalSec} 秒抓拍</div>
        <button class="btn btn-soft btn-sm" style="margin-top:16px" onclick="MBSRStrictCam.skipDelayNow()">已就位，立刻开始 →</button>
      </div>
      <div></div>
    `;
    ST.delayTimer = setInterval(() => {
      ST.delayRemain -= 1;
      const numEl = el("strictDelayNum");
      if (numEl) numEl.textContent = String(Math.max(0, ST.delayRemain));
      if (ST.delayRemain <= 0) {
        clearInterval(ST.delayTimer);
        ST.delayTimer = null;
        enterRunningPhase();
      }
    }, 1000);
  }

  function skipDelayNow() {
    unlockAudioForIOS();
    if (ST.delayTimer) { clearInterval(ST.delayTimer); ST.delayTimer = null; }
    enterRunningPhase();
  }

  function syncAudioUi() {
    const ctrl = el("strictAudioControls");
    if (!ctrl || ST.track?.isVideo || activeAudioKind !== "practice") return;
    const toggleBtn = el("strictAudioToggleBtn");
    const statusEl = el("strictAudioStatus");
    const isPlaying = !persistentAudio.paused && !persistentAudio.ended;
    if (toggleBtn) {
      toggleBtn.className = isPlaying ? "btn btn-soft btn-sm" : "btn btn-sage btn-sm";
      toggleBtn.textContent = isPlaying ? "⏸ 暂停音频" : "▶ 播放引导音频";
    }
    if (statusEl && ST.audioBaseLabel) {
      const cur = Number.isFinite(persistentAudio.currentTime) ? Math.floor(persistentAudio.currentTime) : 0;
      const dur = Number.isFinite(persistentAudio.duration) && persistentAudio.duration > 0
        ? Math.floor(persistentAudio.duration)
        : 0;
      const timeSuffix = dur > 0 ? ` (${fmtMMSS(cur)} / ${fmtMMSS(dur)})` : (cur > 0 ? ` (${fmtMMSS(cur)})` : "");
      statusEl.textContent = isPlaying
        ? `${ST.audioBaseLabel}${timeSuffix}`
        : `⏸ 音频已暂停${timeSuffix}`;
    }
  }

  function toggleAudioPlay() {
    if (!ST.track || ST.track.isVideo || !persistentAudio.src) return;
    if (!persistentAudio.paused && !persistentAudio.ended) {
      persistentAudio.pause();
      syncAudioUi();
      return;
    }
    activeAudioKind = "practice";
    persistentAudio.muted = false;
    persistentAudio.play().then(() => {
      syncAudioUi();
    }).catch((err) => {
      showToast(`无法播放音频：${err?.message || "请重试"}`, 2800);
    });
  }

  function seekAudio(deltaSec) {
    if (!ST.track || ST.track.isVideo || !persistentAudio.src) return;
    const dur = Number.isFinite(persistentAudio.duration) && persistentAudio.duration > 0
      ? persistentAudio.duration
      : Infinity;
    const next = Math.max(0, Math.min(dur, (persistentAudio.currentTime || 0) + deltaSec));
    try {
      persistentAudio.currentTime = next;
      syncAudioUi();
    } catch {}
  }

  async function enterRunningPhase() {
    ST.phase = "running";
    ST.startWallMs = Date.now();
    ST.elapsedSec = 0;
    ST.previewOpenInRun = false;
    ST.dimDark = !ST.track.isVideo || ST.yogaMode === "pc_monitor";

    await reqWakeLock();
    Chime.play("soft");

    const isInlineYoga = ST.track.isVideo && ST.yogaMode === "inline_video" && ST.yogaFile;
    const ov = el("strictOverlay");
    ov.classList.toggle("dark-dim", ST.dimDark);

    ov.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
        <button class="btn btn-soft btn-sm" onclick="MBSRStrictCam.cancelSession()">✕ 放弃本次</button>
        <span class="badge ${ST.isTestRun ? "amber" : ""}">${ST.isTestRun ? "🧪 1 分钟试跑" : `🛡️ 严格监考中 · ${esc(ST.track.title)}`}</span>
        <button class="btn btn-soft btn-sm" id="strictPreviewToggleBtn" onclick="MBSRStrictCam.toggleRunPreview()">
          ${isInlineYoga ? "📷 小窗" : "📷 看机位"}
        </button>
      </div>

      ${isInlineYoga ? `
        <div style="position:relative;margin:10px auto;width:100%;max-width:520px">
          <video id="strictYogaVideo" playsinline controls style="width:100%;max-height:54vh;border-radius:16px;background:#000"></video>
          <div id="strictPipBox" class="strict-pip" style="display:none">
            <video id="strictRunVideo" playsinline muted autoplay></video>
          </div>
        </div>
      ` : `
        <div class="breath-circle-wrap" style="margin:12px 0">
          <div class="breath-circle">
            <div id="strictRunTimer" class="player-timer">00:00</div>
            <div id="strictRunGoal" class="card-meta" style="margin-top:4px">达标 ${fmtMMSS(ST.minReqSec)} · 总 ${fmtMMSS(ST.targetSec)}</div>
          </div>
          <div id="strictPipBox" class="cam-preview-shell" style="max-width:260px;margin-top:12px;display:none">
            <video id="strictRunVideo" playsinline muted autoplay></video>
          </div>
        </div>
      `}

      <div style="max-width:500px;width:100%;margin:0 auto">
        <div class="card" style="padding:12px 14px;margin-bottom:8px">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
            <div>
              <div style="font-size:13px;font-weight:700" id="strictAudioStatus">准备播放引导媒体...</div>
              <div class="card-meta" id="strictCapStat">已抓拍 0 帧 · 每 ${ST.captureIntervalSec} 秒静默取证</div>
            </div>
            ${isInlineYoga ? `<div id="strictRunTimer" style="font-size:20px;font-weight:800;font-variant-numeric:tabular-nums">00:00</div>` : ""}
          </div>
          ${!ST.track.isVideo ? `
            <div id="strictAudioControls" class="btn-row" style="margin-top:8px;display:none">
              <button class="btn btn-soft btn-sm" onclick="MBSRStrictCam.seekAudio(-15)">↺ 15s</button>
              <button id="strictAudioToggleBtn" class="btn btn-soft btn-sm" style="flex:1.6" onclick="MBSRStrictCam.toggleAudioPlay()">⏸ 暂停音频</button>
              <button class="btn btn-soft btn-sm" onclick="MBSRStrictCam.seekAudio(15)">15s ↻</button>
            </div>
          ` : ""}
          <div class="btn-row" style="margin-top:10px">
            <button id="strictDimBtn" class="btn btn-soft btn-sm" onclick="MBSRStrictCam.toggleDim()">${ST.dimDark ? "☀️ 亮屏" : "🌙 暗屏"}</button>
            <button id="strictFinishBtn" class="btn btn-soft" style="flex:2" onclick="MBSRStrictCam.finishAndSubmit(false)" disabled>
              ⏳ 至少还需 ${fmtMMSS(ST.minReqSec)}
            </button>
          </div>
        </div>
        <div class="card-meta" style="text-align:center">⚠️ 请勿切离或锁屏：网页息屏会暂停摄像头每 20 秒抓拍（点“暗屏”即可护眼省电）</div>
      </div>
    `;

    attachVideoStreamTo("strictRunVideo");

    // 加载音频或内联视频
    if (isInlineYoga) {
      const yv = el("strictYogaVideo");
      ST.yogaObjectUrl = URL.createObjectURL(ST.yogaFile);
      yv.src = ST.yogaObjectUrl;
      el("strictAudioStatus").textContent = `🎬 正在本机同屏播放：${ST.yogaFile.name}`;
      yv.onended = () => {
        Chime.play("finish");
        if (ST.elapsedSec >= ST.minReqSec) finishAndSubmit(true);
      };
      yv.play().catch(() => {});
    } else if (!ST.track.isVideo) {
      const resolved = await resolveTrackAudioSource(ST.track);
      ST.audioBaseLabel = resolved.label;
      el("strictAudioStatus").textContent = resolved.label;
      if (resolved.url) {
        const ctrl = el("strictAudioControls");
        if (ctrl) ctrl.style.display = "flex";
        activeAudioKind = "practice";
        persistentAudio.muted = false;
        persistentAudio.src = resolved.url;
        persistentAudio.currentTime = 0;
        persistentAudio.onplay = syncAudioUi;
        persistentAudio.onpause = syncAudioUi;
        persistentAudio.onended = () => {
          if (ST.track.isWalkingTimer) {
            ST.audioBaseLabel = "🚶 引导结束 · 继续静默慢走中";
            const stEl = el("strictAudioStatus");
            if (stEl) stEl.textContent = ST.audioBaseLabel;
            const tBtn = el("strictAudioToggleBtn");
            if (tBtn) {
              tBtn.className = "btn btn-soft btn-sm";
              tBtn.textContent = "↻ 重播引导";
            }
          } else {
            Chime.play("finish");
            if (ST.elapsedSec >= ST.minReqSec) finishAndSubmit(true);
          }
        };
        persistentAudio.play().then(() => {
          syncAudioUi();
        }).catch(() => {
          const stEl = el("strictAudioStatus");
          if (stEl) stEl.textContent = "🔇 点下方「🔊 点击开启引导音频」即可出声";
          const tBtn = el("strictAudioToggleBtn");
          if (tBtn) {
            tBtn.className = "btn btn-sage btn-sm";
            tBtn.textContent = "🔊 点击开启引导音频";
          }
        });
      }
    } else {
      el("strictAudioStatus").textContent = "💻 手机纯监考模式 · 请在电脑同步跟随瑜伽视频";
    }

    ST.runTimer = setInterval(() => {
      if (ST.phase !== "running") return;
      ST.elapsedSec = Math.max(0, Math.floor((Date.now() - ST.startWallMs) / 1000));
      const tEl = el("strictRunTimer");
      if (tEl) tEl.textContent = fmtMMSS(ST.elapsedSec);
      if (!ST.track?.isVideo && activeAudioKind === "practice" && !persistentAudio.paused) {
        syncAudioUi();
      }

      if (ST.elapsedSec >= ST.nextCaptureSec) {
        captureSingleFrame();
        ST.nextCaptureSec += ST.captureIntervalSec;
      }

      const finBtn = el("strictFinishBtn");
      if (finBtn) {
        const remain = Math.max(0, ST.minReqSec - ST.elapsedSec);
        if (remain <= 0) {
          finBtn.disabled = false;
          finBtn.className = "btn btn-sage";
          finBtn.textContent = "✅ 完成练习，提交视觉 AI 终审";
        } else {
          finBtn.disabled = true;
          finBtn.className = "btn btn-soft";
          finBtn.textContent = `⏳ 距最低验收还差 ${fmtMMSS(remain)}`;
        }
      }
    }, 1000);
  }

  function toggleRunPreview() {
    ST.previewOpenInRun = !ST.previewOpenInRun;
    const pip = el("strictPipBox");
    if (pip) pip.style.display = ST.previewOpenInRun ? "block" : "none";
    const btn = el("strictPreviewToggleBtn");
    if (btn) btn.textContent = ST.previewOpenInRun ? "🙈 收起画面" : "📷 看机位";
  }

  function toggleDim() {
    ST.dimDark = !ST.dimDark;
    const ov = el("strictOverlay");
    if (ov) ov.classList.toggle("dark-dim", ST.dimDark);
    const btn = el("strictDimBtn");
    if (btn) btn.textContent = ST.dimDark ? "☀️ 亮屏" : "🌙 暗屏";
  }

  async function cancelSession() {
    if (ST.phase === "running" && ST.elapsedSec >= 30) {
      if (!confirm("练习正在抓拍监督中，放弃将不记入今日练习也不解除封锁，确定放弃吗？")) return;
    }
    const sid = ST.session?.session_id || "";
    ST.session = null;
    releaseMedia();
    ST.phase = "idle";
    if (sid) {
      apiCall("mbsr_strict_session_cancel", { session_id: sid }).catch(() => {});
    }
    const ov = el("strictOverlay");
    if (ov) { ov.classList.remove("show", "dark-dim"); ov.innerHTML = ""; }
  }

  async function finishAndSubmit(autoEnded = false) {
    if (ST.phase !== "running") return;
    // 确保至少多补抓最后一帧再释放摄像头
    if (ST.framesCount < 2 || ST.pendingTiles.length > 0) {
      captureSingleFrame();
    }
    flushCollageFromPending(true);
    if (ST.collages.length === 0) {
      captureSingleFrame();
      flushCollageFromPending(true);
    }

    ST.sampledCollages = sampleCollagesEvenly(ST.collages, 6);
    const totalFrames = Math.max(1, ST.framesCount);
    const payload = {
      session_id: ST.session?.session_id,
      collages: ST.sampledCollages,
      frames_count: ST.framesCount,
      tab_switches: ST.tabSwitches,
      dark_ratio: ST.darkFrames / totalFrames,
      static_ratio: ST.framesCount > 1 ? ST.staticFrames / (ST.framesCount - 1) : 0,
      effective_seconds: ST.elapsedSec,
    };
    ST.lastSubmitPayload = payload;
    releaseMedia();
    await submitCollagesPayload(payload);
  }

  async function submitCollagesPayload(payload) {
    ST.phase = "submitting";
    const ov = el("strictOverlay");
    ov.classList.remove("dark-dim");
    ov.innerHTML = `
      <div style="text-align:center;margin:auto;max-width:440px">
        <div style="font-size:44px;margin-bottom:10px">🤖</div>
        <h3 style="margin:0 0 8px">正在把 ${payload.collages.length} 张 3×2 拼图送交视觉 AI 终审...</h3>
        <div class="card-meta">共 ${payload.frames_count} 帧（每 20 秒采样），拼图审毕立即销毁</div>
      </div>
    `;
    const res = await apiCall("mbsr_strict_session_submit", payload, { keepalive: false });
    if (!res) return;

    if (res.offline || (!res.ok && !res.authError && res.passed === undefined)) {
      renderRetryResult("网络或云端请求暂时超时，您的拼图仍完整保存在手机内存中，请点击重试提交");
      return;
    }

    if (res.mbsr) onStateSynced(res.mbsr);

    if (res.status === "pending_mac_codex" && res.job_id) {
      startPollingMacCodex(res.job_id, res.msg, res.mac_online);
      return;
    }

    if (res.retryable) {
      renderRetryResult(res.msg || "网络或服务器时钟稍有误差，您的拼图记录已保留");
      return;
    }

    renderFinalVerdict(res);
  }

  function startPollingMacCodex(jobId, hintMsg, macOnline) {
    if (ST.pollTimer) { clearInterval(ST.pollTimer); ST.pollTimer = null; }
    ST.pollInFlight = false;
    ST.phase = "polling";
    ST.pendingJobId = jobId;
    const startedMs = Date.now();
    const ov = el("strictOverlay");
    ov.innerHTML = `
      <div style="text-align:center;margin:auto;max-width:460px">
        <div style="font-size:44px;margin-bottom:10px">💻</div>
        <h3 style="margin:0 0 8px">等待 Mac FreeGuard Codex 视觉终审</h3>
        <div class="card-meta" id="strictPollMsg">${esc(hintMsg || "请保持 Mac 端自由监督开启，约 10–30 秒完成审阅...")}</div>
        <div class="badge ${macOnline ? "" : "amber"}" style="margin-top:12px">
          ${macOnline ? "🟢 Mac 在线，正在自动认领拼图" : "🟡 检测到 Mac 暂未在线 · 打开 Mac 自由监督即自动审阅"}
        </div>
        <div class="btn-row" style="margin-top:18px">
          <button class="btn btn-soft btn-sm" onclick="MBSRStrictCam.pollOnce()">↻ 立即刷新结果</button>
          <button class="btn btn-soft btn-sm" onclick="MBSRStrictCam.retrySubmit()">🔄 重新提交拼图</button>
          <button class="btn btn-soft btn-sm" onclick="MBSRStrictCam.closeSetup()">先收起后台等待</button>
        </div>
      </div>
    `;
    setTimeout(() => {
      if (ST.phase === "polling" && ST.pendingJobId === jobId) pollOnce();
    }, 1200);
    ST.pollTimer = setInterval(async () => {
      if (ST.phase !== "polling") {
        clearInterval(ST.pollTimer);
        ST.pollTimer = null;
        return;
      }
      if (Date.now() - startedMs > 120000) {
        await pollOnce();
        if (ST.phase !== "polling") return;
        clearInterval(ST.pollTimer);
        ST.pollTimer = null;
        const m = el("strictPollMsg");
        if (m) m.textContent = "Mac Codex 终审耗时较久（已超过 2 分钟），可点下方手动刷新查看结果或去工具页补配云端视觉 Key。";
        return;
      }
      await pollOnce();
    }, 2800);
  }

  async function pollOnce() {
    if (ST.pollInFlight || ST.phase !== "polling") return;
    ST.pollInFlight = true;
    try {
      const res = await apiCall("mbsr_strict_job_status", { job_id: ST.pendingJobId });
      if (!res) return;
      if (res.offline || (!res.ok && !res.authError)) {
        const m = el("strictPollMsg");
        if (m) m.textContent = "网络暂时波动，正在继续重试获取终审结果…";
        return;
      }
      if (!res.ok) return;

      if (res.mbsr) onStateSynced(res.mbsr);
      if (res.job && (res.job.status === "pending" || res.job.status === "processing")) {
        const m = el("strictPollMsg");
        if (m) {
          m.textContent = res.job.status === "processing"
            ? "Mac Codex 正在审阅拼图，预计数秒内完成…"
            : "拼图已送达云端，等待 Mac Codex 认领审阅…";
        }
        return;
      }
      if (ST.pollTimer) {
        clearInterval(ST.pollTimer);
        ST.pollTimer = null;
      }
      if (res.last_verdict && res.last_verdict.job_id === ST.pendingJobId) {
        renderFinalVerdict({
          passed: !!res.last_verdict.passed,
          unlocked: !!res.last_verdict.unlocked,
          is_test_run: !!res.last_verdict.is_test_run,
          verdict: res.last_verdict,
          record: (res.mbsr?.formal_logs || [])[0] || null,
          msg: res.last_verdict.reason,
        });
        return;
      }
      if (!ST.isTestRun && res.mbsr?.week_progress?.practiced_today && res.last_verdict?.passed) {
        renderFinalVerdict({
          passed: true,
          unlocked: !!res.last_verdict.unlocked,
          is_test_run: false,
          verdict: res.last_verdict,
          record: (res.mbsr?.formal_logs || [])[0] || null,
          msg: res.last_verdict.reason || "今日正式练习已验收通过",
        });
        return;
      }
      if (ST.lastSubmitPayload) {
        renderRetryResult("云端未查到本次终审任务（可能因提交写入云端瞬时抖动丢失），您的拼图仍在手机内存中，点下方可直接重试提交。");
      } else {
        const m = el("strictPollMsg");
        if (m) m.textContent = "云端未找到该终审任务记录，请返回今日正念页面查看最新状态或联系管理员补录。";
      }
    } finally {
      ST.pollInFlight = false;
    }
  }

  function renderRetryResult(msg) {
    const ov = el("strictOverlay");
    ov.innerHTML = `
      <div style="text-align:center;margin:auto;max-width:440px">
        <div style="font-size:44px;margin-bottom:10px">⏳</div>
        <h3 style="margin:0 0 8px">差一点就能交卷</h3>
        <div class="card-meta" style="margin-bottom:16px">${esc(msg)}</div>
        <button class="btn btn-sage" onclick="MBSRStrictCam.retrySubmit()">🔄 重试提交 AI 终审</button>
        <button class="btn btn-soft" style="margin-top:8px" onclick="MBSRStrictCam.closeSetup()">收起取消</button>
      </div>
    `;
  }

  async function retrySubmit() {
    const check = await apiCall("mbsr_strict_job_status", { job_id: ST.pendingJobId || "" });
    if (check && check.ok) {
      if (check.mbsr) onStateSynced(check.mbsr);
      if (check.job && (check.job.status === "pending" || check.job.status === "processing")) {
        startPollingMacCodex(check.job.job_id, "已找到云端待审任务，继续等待 Mac Codex 终审…", !!check.mbsr?.strict?.mac_online);
        return;
      }
      if (!ST.isTestRun && check.mbsr?.week_progress?.practiced_today && check.last_verdict?.passed) {
        renderFinalVerdict({
          passed: true,
          unlocked: !!check.last_verdict.unlocked,
          is_test_run: false,
          verdict: check.last_verdict,
          record: (check.mbsr?.formal_logs || [])[0] || null,
          msg: check.last_verdict.reason || "今日正式练习已验收通过",
        });
        return;
      }
    }
    if (ST.lastSubmitPayload) {
      submitCollagesPayload(ST.lastSubmitPayload);
    }
  }

  function renderFinalVerdict(res) {
    ST.phase = "done";
    const ov = el("strictOverlay");
    const passed = !!res?.passed;
    const v = res?.verdict || {};
    if (passed) Chime.play("finish");

    ov.innerHTML = `
      <div style="text-align:center;margin:auto;max-width:460px">
        <div style="font-size:52px;margin-bottom:8px">${passed ? "🎉" : "⚠️"}</div>
        <h2 style="margin:0 0 8px">${passed ? (res.is_test_run ? "1 分钟机位试跑通过！" : "严格模式 AI 终审通过！") : "本次视觉终审未通过"}</h2>
        ${res.unlocked ? `<div class="badge" style="margin-bottom:10px">🔓 已同步解除手机与电脑封锁！</div>` : ""}
        <div class="card" style="text-align:left;margin:12px 0">
          <div class="card-title">🤖 裁判结论（${esc(v.channel === "mac_codex" ? "Mac Codex" : (v.channel === "cloud_api" ? "云端视觉 AI" : "本地核验"))}）</div>
          <div style="margin-top:6px;font-size:14px"><strong>${esc(res.msg || v.brief_comment || "")}</strong></div>
          ${v.posture ? `<div class="card-meta" style="margin-top:4px">识别姿态：${esc(v.posture)} · 活动：${esc(v.activity || "-")} · 置信度 ${v.confidence || 0}%</div>` : ""}
          ${(v.cheat_flags && v.cheat_flags.length) ? `<div class="card-meta" style="color:var(--clay);margin-top:4px">检出异常：${esc(v.cheat_flags.join("、"))}</div>` : ""}
        </div>
        ${passed && !res.is_test_run && res.record ? `
          <button class="btn btn-sage" onclick="MBSRStrictCam.closeAndAddNote('${esc(res.record.id)}', '${esc(res.record.practice_label || ST.track.title)}')">
            📝 补充 15 秒感受标签与笔记（可选）
          </button>
        ` : ""}
        <button class="btn ${passed && !res.is_test_run ? "btn-soft" : "btn-sage"}" style="margin-top:8px" onclick="MBSRStrictCam.closeSetup()">
          返回今日正念
        </button>
      </div>
    `;
  }

  function closeAndAddNote(recordId, title) {
    closeSetup();
    if (openNoteModal) openNoteModal(recordId, title);
  }

  document.addEventListener("visibilitychange", () => {
    if (ST.phase === "running" && document.visibilityState === "hidden") {
      const now = Date.now();
      if (now - (ST.lastTabSwitchTs || 0) >= 5000) {
        ST.tabSwitches += 1;
        ST.lastTabSwitchTs = now;
      }
    } else if (ST.phase === "polling" && document.visibilityState === "visible") {
      pollOnce();
    }
  });

  return {
    openSetup,
    closeSetup,
    isActive: () => ST.phase !== "idle",
    toggleFacing,
    setDelaySec,
    setYogaMode,
    pickYogaFile,
    pickAudioFile,
    previewAudio,
    beginPractice,
    skipDelayNow,
    toggleRunPreview,
    toggleDim,
    toggleAudioPlay,
    seekAudio,
    cancelSession,
    finishAndSubmit,
    pollOnce,
    retrySubmit,
    closeAndAddNote,
  };
}
