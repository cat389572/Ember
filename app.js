(() => {
  "use strict";

  const APP_VERSION = "1.0.1";

  const FALLBACK_CONFIG = {
    appName: "Ember",
    storageKey: "ember_settings_v1",
    versionCheckIntervalMs: 300000,
    uiAutoHideMs: 5000,
    defaults: {
      brightness: 70,
      speed: 45,
      warmth: 60,
      timerMinutes: 0
    },
    limits: {
      brightness: { min: 10, max: 100 },
      speed: { min: 10, max: 100 },
      warmth: { min: 0, max: 100 },
      timerMinutes: [0, 15, 30, 60, 90]
    },
    fadeOut: {
      ratioOfTimer: 0.25,
      minDurationMs: 60000,
      maxDurationMs: 600000
    }
  };

  // アプリケーションの単一状態オブジェクト
  const state = {
    config: FALLBACK_CONFIG,
    version: APP_VERSION,
    settings: { ...FALLBACK_CONFIG.defaults },
    isPanelOpen: false,
    isLocked: false,
    isSleeping: false,
    timerEndAt: null,
    timerTotalMs: 0,
    animationFrameId: null,
    lastFrameTime: 0,
    phase: 0,
    randomDrift: 0,
    wakeLock: null,
    uiHideTimerId: null,
    statusTimerId: null,
    unlockPressTimerId: null
  };

  const elements = {
    surface: document.getElementById("flame-surface"),
    statusMessage: document.getElementById("status-message"),
    uiToggleBtn: document.getElementById("ui-toggle-btn"),
    controlPanel: document.getElementById("control-panel"),
    appVersion: document.getElementById("app-version"),
    brightnessInput: document.getElementById("brightness-input"),
    brightnessValue: document.getElementById("brightness-value"),
    speedInput: document.getElementById("speed-input"),
    speedValue: document.getElementById("speed-value"),
    warmthInput: document.getElementById("warmth-input"),
    warmthValue: document.getElementById("warmth-value"),
    timerSelect: document.getElementById("timer-select"),
    timerRemaining: document.getElementById("timer-remaining"),
    lockBtn: document.getElementById("lock-btn"),
    resetBtn: document.getElementById("reset-btn"),
    unlockBtn: document.getElementById("unlock-btn")
  };

  function clamp(value, min, max) {
    return Math.min(Math.max(value, min), max);
  }

  function showStatus(message, durationMs = 3000) {
    elements.statusMessage.textContent = message;
    elements.statusMessage.classList.add("is-visible");
    if (state.statusTimerId !== null) {
      clearTimeout(state.statusTimerId);
    }
    state.statusTimerId = setTimeout(() => {
      elements.statusMessage.classList.remove("is-visible");
      state.statusTimerId = null;
    }, durationMs);
  }

  function validateSettings(raw, config) {
    const defaults = config.defaults;
    const limits = config.limits;

    if (!raw || typeof raw !== "object") {
      return { ...defaults };
    }

    const brightness = Number.isFinite(Number(raw.brightness))
      ? clamp(Math.round(Number(raw.brightness)), limits.brightness.min, limits.brightness.max)
      : defaults.brightness;

    const speed = Number.isFinite(Number(raw.speed))
      ? clamp(Math.round(Number(raw.speed)), limits.speed.min, limits.speed.max)
      : defaults.speed;

    const warmth = Number.isFinite(Number(raw.warmth))
      ? clamp(Math.round(Number(raw.warmth)), limits.warmth.min, limits.warmth.max)
      : defaults.warmth;

    const timerNum = Number(raw.timerMinutes);
    const timerMinutes = limits.timerMinutes.includes(timerNum)
      ? timerNum
      : defaults.timerMinutes;

    return { brightness, speed, warmth, timerMinutes };
  }

  function loadSettingsFromStorage() {
    try {
      const rawText = localStorage.getItem(state.config.storageKey);
      if (!rawText) {
        return { ...state.config.defaults };
      }
      const parsed = JSON.parse(rawText);
      return validateSettings(parsed, state.config);
    } catch {
      return { ...state.config.defaults };
    }
  }

  function saveSettingsToStorage() {
    try {
      localStorage.setItem(state.config.storageKey, JSON.stringify(state.settings));
    } catch {
      showStatus("設定の保存に失敗しました（ストレージ制限）");
    }
  }

  async function loadJsonNoCache(path) {
    const separator = path.includes("?") ? "&" : "?";
    const response = await fetch(`${path}${separator}t=${Date.now()}`, {
      cache: "no-store"
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    return response.json();
  }

  async function loadConfig() {
    try {
      const loaded = await loadJsonNoCache("config.json");
      if (loaded && typeof loaded === "object" && loaded.defaults && loaded.limits) {
        state.config = loaded;
      }
    } catch {
      showStatus("初期設定の読み込みに失敗したため標準値を使用します");
    }
  }

  async function checkVersion() {
    try {
      const data = await loadJsonNoCache("version.json");
      if (!data || typeof data.version !== "string") {
        return;
      }

      if (data.version !== APP_VERSION) {
        showStatus("新しいバージョンを検出しました。更新します...", 2000);
        if ("caches" in window) {
          const keys = await caches.keys();
          await Promise.all(keys.map((key) => caches.delete(key)));
        }
        if ("serviceWorker" in navigator) {
          const registrations = await navigator.serviceWorker.getRegistrations();
          await Promise.all(registrations.map((reg) => reg.update()));
        }
        setTimeout(() => {
          window.location.reload();
        }, 1200);
      }
    } catch {
      // オフライン時などは静かに継続する
    }
  }

  function registerServiceWorker() {
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("./sw.js").catch(() => {
        // PWA登録失敗時もアプリ本体は動作させる
      });
    }
  }

  async function requestWakeLock() {
    if (!("wakeLock" in navigator) || state.isSleeping) {
      return;
    }
    try {
      state.wakeLock = await navigator.wakeLock.request("screen");
      state.wakeLock.addEventListener("release", () => {
        state.wakeLock = null;
      });
    } catch {
      // バッテリー節約モード等で拒否された場合は通常動作を継続
    }
  }

  function releaseWakeLock() {
    if (state.wakeLock) {
      state.wakeLock.release().catch(() => {});
      state.wakeLock = null;
    }
  }

  function startSleepTimer(minutes) {
    if (minutes <= 0) {
      state.timerEndAt = null;
      state.timerTotalMs = 0;
      state.isSleeping = false;
      updateTimerDisplay();
      return;
    }

    const totalMs = minutes * 60 * 1000;
    state.timerTotalMs = totalMs;
    state.timerEndAt = Date.now() + totalMs;
    state.isSleeping = false;
    requestWakeLock();
    updateTimerDisplay();
    showStatus(`${minutes}分のスリープタイマーを開始しました`);
  }

  // 人間の視覚特性に合わせ、時間をかけて緩やかに暗くなる減衰係数を返す
  function getTimerFadeFactor(now) {
    if (!state.timerEndAt || state.timerTotalMs <= 0) {
      return 1;
    }

    const remainingMs = state.timerEndAt - now;
    if (remainingMs <= 0) {
      return 0;
    }

    const fadeConfig = state.config.fadeOut;
    const targetFadeMs = clamp(
      state.timerTotalMs * fadeConfig.ratioOfTimer,
      fadeConfig.minDurationMs,
      fadeConfig.maxDurationMs
    );
    const fadeDurationMs = Math.min(state.timerTotalMs, targetFadeMs);

    if (remainingMs >= fadeDurationMs) {
      return 1;
    }

    const linearRatio = remainingMs / fadeDurationMs;
    // 暗順応に配慮したガンマカーブ（2.2乗）で自然なフェードアウトを実現
    return Math.pow(linearRatio, 2.2);
  }

  function updateTimerDisplay() {
    if (!state.timerEndAt) {
      elements.timerRemaining.textContent = "なし";
      return;
    }

    const remainingMs = Math.max(0, state.timerEndAt - Date.now());
    if (remainingMs === 0) {
      elements.timerRemaining.textContent = "終了";
      return;
    }

    const totalSeconds = Math.ceil(remainingMs / 1000);
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    elements.timerRemaining.textContent = `${minutes}:${String(seconds).padStart(2, "0")}`;
  }

  function syncUiFromState() {
    const { brightness, speed, warmth, timerMinutes } = state.settings;
    elements.brightnessInput.value = String(brightness);
    elements.brightnessValue.textContent = `${brightness}%`;

    elements.speedInput.value = String(speed);
    elements.speedValue.textContent = `${speed}%`;

    elements.warmthInput.value = String(warmth);
    elements.warmthValue.textContent = `${warmth}%`;

    elements.timerSelect.value = String(timerMinutes);
    updateTimerDisplay();
  }

  function scheduleUiAutoHide() {
    if (state.uiHideTimerId !== null) {
      clearTimeout(state.uiHideTimerId);
    }
    if (state.isPanelOpen || state.isLocked) {
      return;
    }
    state.uiHideTimerId = setTimeout(() => {
      elements.uiToggleBtn.classList.add("is-hidden");
    }, state.config.uiAutoHideMs);
  }

  function revealUiToggle() {
    if (state.isLocked) {
      return;
    }
    elements.uiToggleBtn.classList.remove("is-hidden");
    scheduleUiAutoHide();
  }

  function togglePanel(forceOpen) {
    if (state.isLocked) {
      return;
    }
    const nextOpen = typeof forceOpen === "boolean" ? forceOpen : !state.isPanelOpen;
    state.isPanelOpen = nextOpen;
    elements.controlPanel.hidden = !nextOpen;
    elements.uiToggleBtn.setAttribute("aria-expanded", String(nextOpen));

    if (nextOpen) {
      elements.uiToggleBtn.classList.remove("is-hidden");
      if (state.uiHideTimerId !== null) {
        clearTimeout(state.uiHideTimerId);
      }
    } else {
      scheduleUiAutoHide();
    }
  }

  function setLocked(locked) {
    if (locked) {
      togglePanel(false);
    }
    state.isLocked = locked;
    elements.unlockBtn.hidden = !locked;
    elements.uiToggleBtn.hidden = locked;
    if (locked) {
      showStatus("操作をロックしました（解除は下部ボタンを長押し）");
    } else {
      revealUiToggle();
      showStatus("操作ロックを解除しました");
    }
  }

  function renderFlameFrame(timestamp) {
    if (state.lastFrameTime === 0) {
      state.lastFrameTime = timestamp;
    }
    const deltaSec = Math.min((timestamp - state.lastFrameTime) / 1000, 0.1);
    state.lastFrameTime = timestamp;

    const now = Date.now();
    const fadeFactor = getTimerFadeFactor(now);

    if (state.timerEndAt && fadeFactor <= 0) {
      state.isSleeping = true;
      elements.surface.style.backgroundColor = "#000000";
      updateTimerDisplay();
      releaseWakeLock();
      state.animationFrameId = null;
      return;
    }

    const speedNorm = state.settings.speed / 100;
    const rate = 0.6 + speedNorm * 2.4;
    state.phase += deltaSec * rate;

    // 複数の非整数倍周波数を合成し、自然な1/fゆらぎに近い変化を作る
    const slowWave = Math.sin(state.phase * 1.0);
    const midWave = Math.sin(state.phase * 2.37 + 1.1);
    const fastWave = Math.sin(state.phase * 5.13 + 2.4);

    state.randomDrift = clamp(
      state.randomDrift + (Math.random() - 0.5) * 0.12,
      -0.35,
      0.35
    );

    const flicker =
      slowWave * 0.45 +
      midWave * 0.3 +
      fastWave * 0.15 +
      state.randomDrift * 0.35;

    const warmthNorm = state.settings.warmth / 100;
    const baseHue = 8 + warmthNorm * 22;
    const hue = clamp(baseHue + flicker * 4.5, 4, 38);

    const saturation = clamp(92 + flicker * 5, 82, 99);

    const brightnessNorm = state.settings.brightness / 100;
    const baseLightness = 6 + brightnessNorm * 36;
    const modulatedLightness = baseLightness * (1 + flicker * 0.22) * fadeFactor;
    const lightness = clamp(modulatedLightness, 0, 58);

    elements.surface.style.backgroundColor = `hsl(${hue.toFixed(1)}, ${saturation.toFixed(1)}%, ${lightness.toFixed(1)}%)`;

    if (state.timerEndAt) {
      updateTimerDisplay();
    }

    state.animationFrameId = requestAnimationFrame(renderFlameFrame);
  }

  function startFlameLoop() {
    if (state.animationFrameId === null) {
      state.isSleeping = false;
      state.lastFrameTime = 0;
      state.animationFrameId = requestAnimationFrame(renderFlameFrame);
    }
  }

  function bindEvents() {
    document.addEventListener("pointerdown", () => {
      if (!state.isSleeping && !state.wakeLock) {
        requestWakeLock();
      }
    });

    elements.surface.addEventListener("pointerdown", (event) => {
      if (state.isSleeping) {
        state.settings.timerMinutes = 0;
        saveSettingsToStorage();
        startSleepTimer(0);
        syncUiFromState();
        startFlameLoop();
        requestWakeLock();
        showStatus("再開しました");
        return;
      }

      if (
        event.target === elements.surface &&
        state.isPanelOpen
      ) {
        togglePanel(false);
        return;
      }

      revealUiToggle();
    });

    elements.uiToggleBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      togglePanel();
      requestWakeLock();
    });

    elements.brightnessInput.addEventListener("input", (event) => {
      state.settings.brightness = Number(event.target.value);
      elements.brightnessValue.textContent = `${state.settings.brightness}%`;
      saveSettingsToStorage();
    });

    elements.speedInput.addEventListener("input", (event) => {
      state.settings.speed = Number(event.target.value);
      elements.speedValue.textContent = `${state.settings.speed}%`;
      saveSettingsToStorage();
    });

    elements.warmthInput.addEventListener("input", (event) => {
      state.settings.warmth = Number(event.target.value);
      elements.warmthValue.textContent = `${state.settings.warmth}%`;
      saveSettingsToStorage();
    });

    elements.timerSelect.addEventListener("change", (event) => {
      const minutes = Number(event.target.value);
      state.settings.timerMinutes = minutes;
      saveSettingsToStorage();
      startSleepTimer(minutes);
      startFlameLoop();
    });

    elements.lockBtn.addEventListener("click", () => {
      setLocked(true);
    });

    elements.resetBtn.addEventListener("click", () => {
      state.settings = { ...state.config.defaults };
      saveSettingsToStorage();
      startSleepTimer(state.settings.timerMinutes);
      syncUiFromState();
      startFlameLoop();
      showStatus("設定を初期値に戻しました");
    });

    // ロック解除は誤タップ防止のため長押し（800ms）とする
    const startUnlockPress = () => {
      if (state.unlockPressTimerId !== null) {
        clearTimeout(state.unlockPressTimerId);
      }
      state.unlockPressTimerId = setTimeout(() => {
        state.unlockPressTimerId = null;
        setLocked(false);
      }, 800);
    };

    const cancelUnlockPress = () => {
      if (state.unlockPressTimerId !== null) {
        clearTimeout(state.unlockPressTimerId);
        state.unlockPressTimerId = null;
      }
    };

    elements.unlockBtn.addEventListener("pointerdown", startUnlockPress);
    elements.unlockBtn.addEventListener("pointerup", cancelUnlockPress);
    elements.unlockBtn.addEventListener("pointerleave", cancelUnlockPress);
    elements.unlockBtn.addEventListener("pointercancel", cancelUnlockPress);

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible" && !state.isSleeping) {
        requestWakeLock();
      }
    });

    // タイマー稼働中の誤操作による離脱を防止
    window.addEventListener("beforeunload", (event) => {
      if (state.timerEndAt && !state.isSleeping) {
        event.preventDefault();
        event.returnValue = "";
      }
    });
  }

  async function init() {
    await loadConfig();
    state.settings = loadSettingsFromStorage();
    syncUiFromState();

    if (state.settings.timerMinutes > 0) {
      startSleepTimer(state.settings.timerMinutes);
    }

    bindEvents();
    startFlameLoop();
    scheduleUiAutoHide();
    requestWakeLock();
    registerServiceWorker();

    elements.appVersion.textContent = `v${APP_VERSION}`;

    await checkVersion();
    setInterval(() => {
      checkVersion();
    }, state.config.versionCheckIntervalMs);
  }

  init();
})();
