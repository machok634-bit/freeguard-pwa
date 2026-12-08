/* 强证据冥想引擎（100% iPhone/Mac 本地 MediaPipe 视觉监测 + 随机颂钵清醒微验 + 单张拼图合成） */
(function () {
  const ML_BASE = "./ml";
  const MED_MODE_KEY = "fg_med_mode_v1";

  let visionModule = null;
  let filesetResolver = null;
  let faceLandmarker = null;
  let poseLandmarker = null;

  // 颂钵音频（HTMLAudioElement + 内存合成 WAV，兼容 iOS Safari 与耳机）
  let audioReady = false;
  let audioSoftUrl = "";
  let audioFinishUrl = "";
  let audioWarnUrl = "";
  let audioPlayer = null;

  function buildBowlWavUrl(freqs, durationSec, volume = 0.42) {
    const sampleRate = 22050;
    const totalSamples = Math.floor(sampleRate * durationSec);
    const buffer = new ArrayBuffer(44 + totalSamples * 2);
    const view = new DataView(buffer);
    const writeStr = (off, str) => {
      for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i));
    };
    writeStr(0, "RIFF");
    view.setUint32(4, 36 + totalSamples * 2, true);
    writeStr(8, "WAVE");
    writeStr(12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, "data");
    view.setUint32(40, totalSamples * 2, true);

    for (let i = 0; i < totalSamples; i++) {
      const t = i / sampleRate;
      const attack = Math.min(1, t / 0.035);
      const decay = Math.exp(-t * (3.2 / durationSec));
      let s = 0;
      for (let k = 0; k < freqs.length; k++) {
        const w = 1 / (k + 1);
        const shimmer = 1 + 0.04 * Math.sin(2 * Math.PI * (2.5 + k) * t);
        s += w * shimmer * Math.sin(2 * Math.PI * freqs[k] * t);
      }
      const val = Math.max(-1, Math.min(1, s * 0.55 * volume * attack * decay));
      view.setInt16(44 + i * 2, Math.floor(val * 32767), true);
    }
    return URL.createObjectURL(new Blob([buffer], { type: "audio/wav" }));
  }

  function unlockAudio() {
    if (!audioPlayer) {
      audioPlayer = new Audio();
      audioPlayer.playsInline = true;
    }
    if (!audioReady) {
      audioSoftUrl = buildBowlWavUrl([432, 864, 1298], 2.6, 0.45);
      audioFinishUrl = buildBowlWavUrl([396, 528, 792, 1056], 3.8, 0.50);
      audioWarnUrl = buildBowlWavUrl([280, 420], 0.9, 0.28);
      audioReady = true;
    }
    // 在用户点击手势内播放极短低音量静音片段解锁 iOS Safari 音频上下文
    try {
      const tiny = buildBowlWavUrl([432], 0.06, 0.001);
      audioPlayer.src = tiny;
      const p = audioPlayer.play();
      if (p && p.catch) p.catch(() => {});
      setTimeout(() => URL.revokeObjectURL(tiny), 1500);
    } catch (e) {}
  }

  function playBowl(kind) {
    if (!audioPlayer || !audioReady) return;
    try {
      audioPlayer.pause();
      audioPlayer.currentTime = 0;
      audioPlayer.src = kind === "finish" ? audioFinishUrl : (kind === "warn" ? audioWarnUrl : audioSoftUrl);
      const p = audioPlayer.play();
      if (p && p.catch) p.catch(() => {});
    } catch (e) {}
  }

  async function ensureModel(mode, onStatus) {
    if (!visionModule) {
      onStatus("正在加载本地视觉引擎（首次约 10MB，之后秒开）...");
      visionModule = await import(`${ML_BASE}/vision_bundle.mjs`);
      filesetResolver = await visionModule.FilesetResolver.forVisionTasks(ML_BASE);
    }
    if (mode === "face") {
      if (!faceLandmarker) {
        onStatus("正在初始化本地人脸闭眼模型（3.6MB）...");
        try {
          faceLandmarker = await visionModule.FaceLandmarker.createFromOptions(filesetResolver, {
            baseOptions: { modelAssetPath: `${ML_BASE}/face_landmarker.task`, delegate: "GPU" },
            runningMode: "VIDEO",
            numFaces: 1,
            outputFaceBlendshapes: true,
            outputFacialTransformationMatrixes: false,
          });
        } catch (gpuErr) {
          faceLandmarker = await visionModule.FaceLandmarker.createFromOptions(filesetResolver, {
            baseOptions: { modelAssetPath: `${ML_BASE}/face_landmarker.task`, delegate: "CPU" },
            runningMode: "VIDEO",
            numFaces: 1,
            outputFaceBlendshapes: true,
          });
        }
      }
      return faceLandmarker;
    } else {
      if (!poseLandmarker) {
        onStatus("正在初始化本地全身骨骼模型（5.5MB）...");
        try {
          poseLandmarker = await visionModule.PoseLandmarker.createFromOptions(filesetResolver, {
            baseOptions: { modelAssetPath: `${ML_BASE}/pose_landmarker_lite.task`, delegate: "GPU" },
            runningMode: "VIDEO",
            numPoses: 1,
          });
        } catch (gpuErr) {
          poseLandmarker = await visionModule.PoseLandmarker.createFromOptions(filesetResolver, {
            baseOptions: { modelAssetPath: `${ML_BASE}/pose_landmarker_lite.task`, delegate: "CPU" },
            runningMode: "VIDEO",
            numPoses: 1,
          });
        }
      }
      return poseLandmarker;
    }
  }

  // 全局冥想状态
  const ST = {
    mode: localStorage.getItem(MED_MODE_KEY) || "face",
    minutes: 5,
    phase: "idle", // idle | prep | grace | running | end_confirm | submitting | done
    stream: null,
    wakeLock: null,
    loopTimer: null,
    session: null,
    commitLock: false,
    showDimPreview: false,

    // 实时指标
    startedClientMs: 0,
    graceEndMs: 0,
    totalTicks: 0,
    presentTicks: 0,
    closedTicks: 0,
    effectiveMs: 0,
    lastTickMs: 0,
    awayStreakSec: 0,
    openEyeStreakSec: 0,
    tabSwitches: 0,
    lastWarnMs: 0,

    // 结束响铃确认（替代中途打断心流的随机微验）
    microPassed: 0,
    microRequired: 1,
    endConfirmWindowSec: 30,
    endConfirmDeadlineMs: 0,
    endConfirmTriggeredMs: 0,
    endConfirmTimer: null,
    endConfirmed: false,
    endConfirmDelaySec: 0,
    endConfirmHalfChimed: false,

    // 随机抓拍缩略图（仅存内存，交卷后立即销毁）
    captureScheduleSec: [],
    captureIdx: 0,
    tiles: [], // Array of HTMLCanvasElement (320x240)
    lastSubmittedPayload: null,
    lastResult: null,
  };

  function $(id) { return document.getElementById(id); }

  function setMedMode(mode) {
    ST.mode = mode === "yoga" ? "yoga" : "face";
    localStorage.setItem(MED_MODE_KEY, ST.mode);
    if ($("medSegFace")) $("medSegFace").classList.toggle("active", ST.mode === "face");
    if ($("medSegYoga")) $("medSegYoga").classList.toggle("active", ST.mode === "yoga");
    updateMedCardTexts();
  }

  function selectMedMin(m) {
    ST.minutes = m;
    document.querySelectorAll(".med-pill").forEach(b => {
      b.classList.toggle("selected", b.dataset.m === String(m));
    });
    updateMedCardTexts();
  }

  function updateMedCardTexts() {
    const modeLabel = ST.mode === "face" ? "静坐闭眼" : "冥想+瑜伽";
    const tip = ST.mode === "face"
      ? "📱 手机立面前 0.5–0.8 米，全程静默不打扰；结束响铃 30 秒内点完成即可"
      : "📱 手机立垫前 1.2–2 米拍全垫，任意拉伸不打断；结束响铃 30 秒内点完成即可";
    if ($("medModeTip")) $("medModeTip").textContent = tip;
    if ($("medLaunchBtn")) $("medLaunchBtn").textContent = `🪷 开始 ${ST.minutes} 分钟冥想（${modeLabel}）`;
  }

  function clearEndConfirmTimer() {
    if (ST.endConfirmTimer) {
      clearInterval(ST.endConfirmTimer);
      ST.endConfirmTimer = null;
    }
  }

  function breathingCueText(elapsedSec) {
    const cycle = ((elapsedSec % 12) + 12) % 12;
    if (cycle < 4) return `吸气 ${4 - cycle}s`;
    if (cycle < 6) return `屏息 ${6 - cycle}s`;
    return `缓慢呼气 ${12 - cycle}s`;
  }

  async function requestWakeLock() {
    if (!("wakeLock" in navigator)) return;
    try {
      ST.wakeLock = await navigator.wakeLock.request("screen");
    } catch (e) {}
  }

  function releaseWakeLock() {
    try {
      if (ST.wakeLock) { ST.wakeLock.release(); ST.wakeLock = null; }
    } catch (e) {}
  }

  function stopCamera() {
    if (ST.loopTimer) { clearInterval(ST.loopTimer); ST.loopTimer = null; }
    if (ST.stream) {
      ST.stream.getTracks().forEach(t => { try { t.stop(); } catch (e) {} });
      ST.stream = null;
    }
    const vid = $("medVideo");
    if (vid) vid.srcObject = null;
    releaseWakeLock();
  }

  function clearMemoryImages() {
    ST.tiles = [];
    ST.lastSubmittedPayload = null;
  }

  function scheduleRandomEvents(targetSec) {
    // 随机抖动抓拍时间点（目标 10~15 帧；1 分钟测试抓 3 帧；防止卡整分摆拍）
    const caps = [];
    if (targetSec <= 90) {
      caps.push(12, Math.floor(targetSec * 0.52), Math.max(25, targetSec - 10));
    } else {
      const count = Math.min(15, Math.max(4, Math.round(targetSec / 60)));
      const slot = targetSec / count;
      for (let i = 0; i < count; i++) {
        const base = i * slot + slot * (0.25 + Math.random() * 0.5);
        caps.push(Math.min(targetSec - 5, Math.max(8, Math.floor(base))));
      }
    }
    ST.captureScheduleSec = caps;
    ST.captureIdx = 0;
  }

  function captureTile() {
    const vid = $("medVideo");
    if (!vid || vid.videoWidth < 64) return;
    const w = 320, h = 240;
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    const ctx = c.getContext("2d");
    // 居中裁切为 4:3
    const vw = vid.videoWidth, vh = vid.videoHeight;
    const targetRatio = w / h;
    let sx = 0, sy = 0, sw = vw, sh = vh;
    if (vw / vh > targetRatio) {
      sw = vh * targetRatio;
      sx = (vw - sw) / 2;
    } else {
      sh = vw / targetRatio;
      sy = (vh - sh) / 2;
    }
    ctx.drawImage(vid, sx, sy, sw, sh, 0, 0, w, h);

    // 角落打上时间与会话防重放水印
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, "0");
    const mm = String(now.getMinutes()).padStart(2, "0");
    const ss = String(now.getSeconds()).padStart(2, "0");
    const idxStr = String(ST.tiles.length + 1).padStart(2, "0");
    const nonceShort = (ST.session && ST.session.nonce ? ST.session.nonce.slice(0, 4) : "LIVE");
    const label = `#${idxStr} ${hh}:${mm}:${ss} · ${nonceShort}`;
    ctx.fillStyle = "rgba(0,0,0,0.58)";
    ctx.fillRect(6, 6, 154, 22);
    ctx.fillStyle = "#FFFFFF";
    ctx.font = "bold 12px -apple-system, sans-serif";
    ctx.fillText(label, 12, 21);

    ST.tiles.push(c);
  }

  function stitchCollageBase64() {
    if (!ST.tiles.length) captureTile();
    const n = ST.tiles.length;
    if (!n) return "";
    const cols = n <= 4 ? 2 : (n <= 9 ? 3 : 4);
    const rows = Math.ceil(n / cols);
    const tw = 320, th = 240;
    const out = document.createElement("canvas");
    out.width = cols * tw;
    out.height = rows * th;
    const ctx = out.getContext("2d");
    ctx.fillStyle = "#111111";
    ctx.fillRect(0, 0, out.width, out.height);
    for (let i = 0; i < n; i++) {
      const r = Math.floor(i / cols);
      const c = i % cols;
      ctx.drawImage(ST.tiles[i], c * tw, r * th, tw, th);
    }
    // 顶部极细会话信息条
    const dStr = new Date().toISOString().slice(0, 10);
    ctx.fillStyle = "rgba(0,0,0,0.65)";
    ctx.fillRect(0, out.height - 24, out.width, 24);
    ctx.fillStyle = "#E5E7EB";
    ctx.font = "12px -apple-system, sans-serif";
    ctx.fillText(
      `FreeGuard ${dStr} | ${ST.mode === "face" ? "Face" : "Yoga"} | ${n} frames | ${ST.minutes}m`,
      10,
      out.height - 8
    );
    return out.toDataURL("image/jpeg", 0.72);
  }

  function renderOverlayPhase() {
    $("medPrepView").style.display = ST.phase === "prep" ? "flex" : "none";
    $("medRunView").style.display = (ST.phase === "grace" || ST.phase === "running") ? "flex" : "none";
    if ($("medEndConfirmView")) {
      $("medEndConfirmView").style.display = ST.phase === "end_confirm" ? "flex" : "none";
    }
    $("medResultView").style.display = (ST.phase === "submitting" || ST.phase === "done") ? "flex" : "none";
    const vidWrap = $("medVideoWrap");
    if (ST.phase === "prep") {
      vidWrap.className = "med-vid-wrap prep";
    } else if (ST.phase === "grace" || ST.phase === "running") {
      vidWrap.className = ST.showDimPreview ? "med-vid-wrap mini" : "med-vid-wrap hidden-cam";
    } else {
      vidWrap.className = "med-vid-wrap hidden-cam";
    }
  }

  async function openMeditationPrep() {
    if (!window.getToken || !window.getToken()) {
      window.showToast("请先在「规则」页底部保存守卫密钥");
      window.switchTab("rules");
      return;
    }
    unlockAudio();
    clearMemoryImages();
    ST.phase = "prep";
    ST.showDimPreview = false;
    ST.commitLock = false;
    if ($("medCommitLockChk")) $("medCommitLockChk").checked = false;
    $("medOverlay").classList.add("show");
    renderOverlayPhase();
    $("medPrepTitle").textContent = `${ST.minutes} 分钟 · ${ST.mode === "face" ? "静坐闭眼模式" : "冥想+瑜伽模式"}`;
    $("medPrepStatus").textContent = "正在申请前置摄像头权限...";
    $("medStartNowBtn").disabled = true;

    try {
      ST.stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "user", width: { ideal: 640 }, height: { ideal: 480 } },
        audio: false,
      });
      const vid = $("medVideo");
      vid.srcObject = ST.stream;
      await vid.play();

      await ensureModel(ST.mode, msg => { $("medPrepStatus").textContent = msg; });
      $("medPrepStatus").textContent = ST.mode === "face"
        ? "✅ 模型就绪！请将手机立在 0.5–0.8 米处对准面部"
        : "✅ 模型就绪！请将手机立在 1.2–2 米处拍到整块垫子";
      $("medStartNowBtn").disabled = false;

      startDetectionLoop();
    } catch (err) {
      $("medPrepStatus").textContent = `❌ 无法开启摄像头或视觉模型：${err.message || err}`;
      $("medStartNowBtn").disabled = true;
    }
  }

  async function beginMeditationSession() {
    unlockAudio();
    ST.commitLock = !!($("medCommitLockChk") && $("medCommitLockChk").checked);
    $("medStartNowBtn").disabled = true;
    $("medPrepStatus").textContent = "正在向腾讯云签发一次性时间通行证...";

    try {
      const { status, data } = await window.apiCall("meditation_start", {
        minutes: ST.minutes,
        mode: ST.mode,
        commit_lock: ST.commitLock,
      });
      if (!data || !data.ok) {
        $("medPrepStatus").textContent = `❌ 启动失败：${(data && data.msg) || ("HTTP " + status)}`;
        $("medStartNowBtn").disabled = false;
        return;
      }
      ST.session = data.session;
      ST.microRequired = ST.session.micro_checks_required || 1;
      ST.endConfirmWindowSec = ST.session.end_confirm_window_seconds || 30;
      clearEndConfirmTimer();
      ST.totalTicks = 0;
      ST.presentTicks = 0;
      ST.closedTicks = 0;
      ST.effectiveMs = 0;
      ST.awayStreakSec = 0;
      ST.openEyeStreakSec = 0;
      ST.tabSwitches = 0;
      ST.microPassed = 0;
      ST.endConfirmed = false;
      ST.endConfirmDelaySec = 0;
      ST.endConfirmHalfChimed = false;
      ST.tiles = [];
      ST.lastSubmittedPayload = null;
      ST.lastResult = null;
      ST.lastTickMs = Date.now();
      ST.startedClientMs = Date.now();
      // 给用户 5 秒把手机放回支架并坐回地毯的入座缓冲
      ST.graceEndMs = Date.now() + 5000;
      scheduleRandomEvents(ST.minutes * 60);

      ST.phase = "grace";
      renderOverlayPhase();
      await requestWakeLock();
      playBowl("soft");
    } catch (e) {
      $("medPrepStatus").textContent = `❌ 网络请求失败：${e.message || e}`;
      $("medStartNowBtn").disabled = false;
    }
  }

  function startDetectionLoop() {
    if (ST.loopTimer) clearInterval(ST.loopTimer);
    let busy = false;
    ST.loopTimer = setInterval(() => {
      if (busy) return;
      const vid = $("medVideo");
      if (!vid || vid.readyState < 2 || vid.videoWidth < 64) return;
      busy = true;
      try {
        runOneFrame(vid);
      } catch (e) {
        // 忽略单帧异常，不中断冥想
      } finally {
        busy = false;
      }
    }, 400); // ~2.5 FPS，极致省电
  }

  function runOneFrame(vid) {
    const nowMs = performance.now();
    const wallNow = Date.now();
    let present = false;
    let eyesClosed = false;
    let blinkPct = 0;
    let noseY = null;
    let handRaised = false;

    if (ST.mode === "face" && faceLandmarker) {
      const res = faceLandmarker.detectForVideo(vid, nowMs);
      if (res && res.faceLandmarks && res.faceLandmarks.length > 0) {
        present = true;
        const lm = res.faceLandmarks[0];
        if (lm[1]) noseY = lm[1].y;
        if (res.faceBlendshapes && res.faceBlendshapes.length > 0) {
          const cats = res.faceBlendshapes[0].categories || [];
          let bl = 0, br = 0;
          for (const c of cats) {
            if (c.categoryName === "eyeBlinkLeft") bl = c.score;
            else if (c.categoryName === "eyeBlinkRight") br = c.score;
          }
          const avgBlink = (bl + br) / 2;
          blinkPct = Math.round(avgBlink * 100);
          eyesClosed = avgBlink >= 0.42;
        }
      }
    } else if (ST.mode === "yoga" && poseLandmarker) {
      const res = poseLandmarker.detectForVideo(vid, nowMs);
      if (res && res.landmarks && res.landmarks.length > 0) {
        const lm = res.landmarks[0];
        // 检查头/肩/髋任意核心部位可见即视为在垫子上（允许下犬式/婴儿式/扭转）
        const coreIdx = [0, 11, 12, 23, 24];
        const visibleCore = coreIdx.filter(i => lm[i] && (lm[i].visibility === undefined || lm[i].visibility >= 0.35));
        present = visibleCore.length >= 2;
        if (lm[0]) noseY = lm[0].y;
        // 任意一只手腕(15/16)高于同侧肩膀(11/12)且置信度够高 -> 举手微验通过
        const leftUp = lm[15] && lm[11] && (lm[15].visibility ?? 1) > 0.35 && lm[15].y < lm[11].y - 0.04;
        const rightUp = lm[16] && lm[12] && (lm[16].visibility ?? 1) > 0.35 && lm[16].y < lm[12].y - 0.04;
        handRaised = !!(leftUp || rightUp);
      }
    }

    // 阶段 A：对准预览
    if (ST.phase === "prep") {
      if (ST.mode === "face") {
        $("medPrepLive").textContent = present
          ? `🟢 已锁定面部 · ${eyesClosed ? "双眼已闭合" : "睁眼中"}（闭眼度 ${blinkPct}%）`
          : "🟡 请将脸部移入镜头中央（确保房间有微弱灯光）";
      } else {
        $("medPrepLive").textContent = present
          ? `🟢 已锁定全身骨骼${handRaised ? " · 检测到举手" : " · 垫上就位良好"}`
          : "🟡 请后退至 1.2–2 米，让上半身或全身入镜";
      }
      return;
    }

    // 阶段 B0：5 秒入座缓冲
    if (ST.phase === "grace") {
      const leftG = Math.ceil((ST.graceEndMs - wallNow) / 1000);
      if (leftG > 0) {
        $("medBigTimer").textContent = `00:0${leftG}`;
        $("medRunState").textContent = `请坐好并闭上眼睛，${leftG} 秒后正式开始计时...`;
        $("medSubStats").textContent = present ? "● 镜头已锁定本人" : "○ 请坐入镜头范围";
        return;
      }
      ST.phase = "running";
      ST.startedClientMs = wallNow;
      ST.lastTickMs = wallNow;
      captureTile(); // 开场抓拍第 1 帧
    }

    if (ST.phase !== "running") return;

    const dtMs = Math.min(1000, Math.max(0, wallNow - ST.lastTickMs));
    ST.lastTickMs = wallNow;
    const elapsedSec = Math.floor((wallNow - ST.startedClientMs) / 1000);
    const targetSec = ST.minutes * 60;

    ST.totalTicks++;
    if (present) {
      ST.presentTicks++;
      ST.awayStreakSec = 0;
      if (ST.mode === "face") {
        if (eyesClosed) {
          ST.closedTicks++;
          ST.openEyeStreakSec = 0;
          ST.effectiveMs += dtMs;
        } else {
          ST.openEyeStreakSec += dtMs / 1000;
          // 偶尔睁眼调整姿势 <= 6 秒不扣有效秒数，> 6 秒暂停计有效秒数并轻提示
          if (ST.openEyeStreakSec <= 6) ST.effectiveMs += dtMs;
          else if (wallNow - ST.lastWarnMs > 15000) {
            ST.lastWarnMs = wallNow;
            playBowl("warn");
          }
        }
      } else {
        ST.effectiveMs += dtMs;
      }
    } else {
      ST.awayStreakSec += dtMs / 1000;
      if (ST.awayStreakSec > 8 && wallNow - ST.lastWarnMs > 15000) {
        ST.lastWarnMs = wallNow;
        playBowl("warn");
      }
    }

    // 随机间隔静默抓拍缩略图（仅存内存）
    if (ST.captureIdx < ST.captureScheduleSec.length && elapsedSec >= ST.captureScheduleSec[ST.captureIdx]) {
      ST.captureIdx++;
      captureTile();
    }

    // 更新 OLED 纯黑极简界面（全程静默呼吸引导，不弹中途微验打断心流）
    const remainSec = Math.max(0, targetSec - elapsedSec);
    $("medBigTimer").textContent = window.fmtMMSS(remainSec);
    const pct = Math.min(100, Math.round((elapsedSec / targetSec) * 100));
    $("medProgFill").style.width = `${pct}%`;

    const cue = breathingCueText(elapsedSec);
    if (!present) {
      $("medRunState").textContent = "○ 暂未检测到人影，请回到画面中";
      $("medRunState").className = "med-run-state warn";
    } else if (ST.mode === "face" && !eyesClosed && ST.openEyeStreakSec > 4) {
      $("medRunState").textContent = "○ 检测到睁眼，请轻轻闭上眼睛";
      $("medRunState").className = "med-run-state warn";
    } else {
      $("medRunState").textContent = ST.mode === "face"
        ? `● 安住当下 · ${cue}`
        : `● 放松觉察 · ${cue}`;
      $("medRunState").className = "med-run-state ok";
    }

    const presPct = ST.totalTicks ? Math.round((ST.presentTicks / ST.totalTicks) * 100) : 100;
    const closedPct = ST.presentTicks ? Math.round((ST.closedTicks / ST.presentTicks) * 100) : 0;
    const extra = ST.mode === "face" ? `闭眼 ${closedPct}% · ` : "";
    $("medSubStats").textContent = `在场 ${presPct}% · ${extra}切屏 ${ST.tabSwitches} · 抓拍 ${ST.tiles.length} 帧 · 结束后响铃确认`;

    // 到达目标时长 -> 响铃进入 30 秒结束确认窗口
    if (elapsedSec >= targetSec) {
      enterEndConfirmPhase();
    }
  }

  function enterEndConfirmPhase() {
    if (ST.phase !== "running") return;
    captureTile(); // 结束补抓最后一帧
    const collage = stitchCollageBase64();
    const framesCount = ST.tiles.length;
    stopCamera();
    playBowl("finish");

    const presRatio = ST.totalTicks ? ST.presentTicks / ST.totalTicks : 0;
    const closedRatio = ST.presentTicks ? ST.closedTicks / ST.totalTicks : 0;
    ST.lastSubmittedPayload = {
      session_id: ST.session ? ST.session.session_id : "",
      collage_base64: collage,
      frames_count: framesCount,
      effective_seconds: Math.round(ST.effectiveMs / 1000),
      presence_ratio: Number(presRatio.toFixed(3)),
      eye_closed_ratio: Number(closedRatio.toFixed(3)),
      tab_switches: ST.tabSwitches,
      micro_checks_passed: 0,
      micro_checks_total: ST.microRequired,
      end_confirmed: false,
      end_confirm_delay_sec: 0,
    };
    ST.tiles = [];

    const winSec = Math.max(10, ST.endConfirmWindowSec || 30);
    ST.phase = "end_confirm";
    ST.endConfirmTriggeredMs = Date.now();
    ST.endConfirmDeadlineMs = ST.endConfirmTriggeredMs + winSec * 1000;
    ST.endConfirmHalfChimed = false;
    renderOverlayPhase();

    const updateConfirmUI = () => {
      const leftMs = ST.endConfirmDeadlineMs - Date.now();
      const leftSec = Math.max(0, Math.ceil(leftMs / 1000));
      if ($("medEndConfirmTimer")) $("medEndConfirmTimer").textContent = `${leftSec}s`;
      if ($("medEndConfirmBtn")) $("medEndConfirmBtn").textContent = `✅ 听见铃声 · 完成冥想打卡（${leftSec}s）`;
      if (!ST.endConfirmHalfChimed && leftSec <= Math.floor(winSec / 2) && leftSec > 0) {
        ST.endConfirmHalfChimed = true;
        playBowl("soft");
      }
      if (leftMs <= 0) {
        clearEndConfirmTimer();
        ST.endConfirmed = false;
        ST.endConfirmDelaySec = winSec + 1;
        ST.microPassed = 0;
        finishAndSubmit();
      }
    };

    clearEndConfirmTimer();
    updateConfirmUI();
    ST.endConfirmTimer = setInterval(updateConfirmUI, 250);
  }

  function confirmEndBell() {
    if (ST.phase !== "end_confirm") return;
    clearEndConfirmTimer();
    const delaySec = Math.max(0, Math.round((Date.now() - ST.endConfirmTriggeredMs) / 1000));
    ST.endConfirmed = true;
    ST.endConfirmDelaySec = delaySec;
    ST.microPassed = 1;
    finishAndSubmit();
  }

  async function finishAndSubmit() {
    if (ST.phase !== "end_confirm" && ST.phase !== "running") return;
    clearEndConfirmTimer();
    if (!ST.lastSubmittedPayload) {
      captureTile();
      const collage = stitchCollageBase64();
      const framesCount = ST.tiles.length;
      stopCamera();
      const presRatio = ST.totalTicks ? ST.presentTicks / ST.totalTicks : 0;
      const closedRatio = ST.presentTicks ? ST.closedTicks / ST.totalTicks : 0;
      ST.lastSubmittedPayload = {
        session_id: ST.session ? ST.session.session_id : "",
        collage_base64: collage,
        frames_count: framesCount,
        effective_seconds: Math.round(ST.effectiveMs / 1000),
        presence_ratio: Number(presRatio.toFixed(3)),
        eye_closed_ratio: Number(closedRatio.toFixed(3)),
        tab_switches: ST.tabSwitches,
        micro_checks_passed: ST.microPassed,
        micro_checks_total: ST.microRequired,
        end_confirmed: ST.endConfirmed,
        end_confirm_delay_sec: ST.endConfirmDelaySec,
      };
      ST.tiles = [];
    } else {
      ST.lastSubmittedPayload.micro_checks_passed = ST.microPassed;
      ST.lastSubmittedPayload.end_confirmed = ST.endConfirmed;
      ST.lastSubmittedPayload.end_confirm_delay_sec = ST.endConfirmDelaySec;
    }

    ST.phase = "submitting";
    renderOverlayPhase();
    $("medResBadge").textContent = "⏳ 正在云端终审...";
    $("medResBadge").className = "hero-badge";
    $("medResTitle").textContent = "正在提交强证据拼图给腾讯云裁判";
    $("medResDesc").textContent = "已完成本地视觉监测与拼图合成，正在等待服务器时间校验与视觉 AI 终审（约 2–4 秒）...";
    $("medResMetrics").innerHTML = "";
    $("medRetryBtn").style.display = "none";

    await doSubmitPayload();
  }

  async function doSubmitPayload() {
    if (!ST.lastSubmittedPayload) return;
    $("medRetryBtn").style.display = "none";
    try {
      const { data } = await window.apiCall("meditation_submit", ST.lastSubmittedPayload);
      ST.phase = "done";
      ST.lastResult = data;
      renderOverlayPhase();

      const m = (data && data.verdict && data.verdict.metrics) || ST.lastSubmittedPayload;
      const presPct = Math.round((m.presence_ratio || 0) * 100);
      const closedPct = Math.round((m.eye_closed_ratio || 0) * 100);

      const endConfirmTxt = ST.endConfirmed
        ? `已确认 (${ST.endConfirmDelaySec}s)`
        : "超时未确认";

      $("medResMetrics").innerHTML = `
        <div class="metric-mini"><div class="v">${presPct}%</div><div class="k">画面在场率</div></div>
        <div class="metric-mini"><div class="v">${ST.mode === "face" ? closedPct + "%" : "瑜伽模式"}</div><div class="k">${ST.mode === "face" ? "双眼闭合率" : "全身追踪"}</div></div>
        <div class="metric-mini"><div class="v">${endConfirmTxt}</div><div class="k">结束响铃确认</div></div>
        <div class="metric-mini"><div class="v">${ST.tabSwitches}</div><div class="k">切屏次数</div></div>
      `;

      if (data && data.passed) {
        clearMemoryImages(); // 审核完成当场彻底销毁内存拼图！
        $("medResBadge").textContent = "✅ 强证据冥想通过";
        $("medResTitle").textContent = `已完成 ${ST.minutes} 分钟有效冥想`;
        const v = data.verdict || {};
        const aiLine = v.ai_status === "passed"
          ? `🤖 视觉 AI（${v.ai_model || "已审核"}）：${v.ai_activity || ""} · ${v.ai_comment || "通过"}`
          : `🛡️ ${v.ai_comment || data.msg || "本地强证据通过"}`;
        $("medResDesc").textContent = aiLine + (data.unlocked ? "\n🔓 关联封禁已自动解除！" : "");
        window.refreshData(false);
      } else if (data && data.retryable) {
        $("medResBadge").textContent = "⚠️ 云端 AI 暂未响应（记录已保留）";
        $("medResTitle").textContent = "可随时重试终审，不会白练";
        $("medResDesc").textContent = data.msg || "网络或 AI 超时，请点击下方重试终审";
        $("medRetryBtn").style.display = "block";
      } else {
        clearMemoryImages();
        $("medResBadge").textContent = "❌ 本次冥想未通过审核";
        $("medResTitle").textContent = "强证据校验拦截";
        $("medResDesc").textContent = (data && data.msg) || "未达到强证据标准";
        window.refreshData(false);
      }
    } catch (e) {
      ST.phase = "done";
      renderOverlayPhase();
      $("medResBadge").textContent = "⚠️ 网络请求异常";
      $("medResTitle").textContent = "本地拼图仍保留，可点击重试";
      $("medResDesc").textContent = `提交出错：${e.message || e}`;
      $("medRetryBtn").style.display = "block";
    }
  }

  async function abortMeditation() {
    if (ST.phase === "grace" || ST.phase === "running" || ST.phase === "end_confirm") {
      if (ST.commitLock) {
        if (!confirm("你已勾选「违约锁机」：现在强行退出将无法取消云端承诺，超时会触发 30 分钟封禁！确定要退出吗？")) {
          return;
        }
      } else {
        if (!confirm("确定提前结束并放弃本次冥想记录吗？")) return;
      }
      if (ST.session && !ST.commitLock) {
        try { await window.apiCall("meditation_cancel", {}); } catch (e) {}
      }
    }
    closeMeditationOverlay();
  }

  function closeMeditationOverlay() {
    clearEndConfirmTimer();
    stopCamera();
    clearMemoryImages();
    ST.phase = "idle";
    ST.session = null;
    $("medOverlay").classList.remove("show");
    if (window.refreshData) window.refreshData(false);
  }

  function toggleDimPreview() {
    ST.showDimPreview = !ST.showDimPreview;
    renderOverlayPhase();
  }

  // 监测中途切屏作弊（iPhone 切去刷微信/B站/抖音立刻记录！）
  document.addEventListener("visibilitychange", () => {
    if (ST.phase === "running") {
      if (document.hidden) {
        ST.tabSwitches++;
      } else {
        requestWakeLock();
      }
    }
  });

  // 暴露给 index.html
  window.MeditationUI = {
    setMode: setMedMode,
    selectMin: selectMedMin,
    openPrep: openMeditationPrep,
    begin: beginMeditationSession,
    confirmEnd: confirmEndBell,
    retry: doSubmitPayload,
    abort: abortMeditation,
    close: closeMeditationOverlay,
    togglePreview: toggleDimPreview,
    init: () => setMedMode(ST.mode),
    setCustomMin: (v) => {
      ST.minutes = v;
      document.querySelectorAll(".med-pill").forEach(b => b.classList.toggle("selected", b.dataset.m === "custom"));
      updateMedCardTexts();
    },
  };
})();
