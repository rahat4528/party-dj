/* Party DJ — Simple Laptop Host Controller (/host) */
(function () {
  'use strict';

  const {
    createSvgIcon,
    reorderNodes,
    installDialogLightDismissFallback,
    createToastManager,
    bindImeSafeEnterSubmit,
    renderResultRow,
  } = window.BBQ;

  const els = {
    partyTitle: document.getElementById('party-title'),
    awakeNote: document.getElementById('awake-note'),
    btnStartBar: document.getElementById('btn-start-bar'),
    btnHostMenu: document.getElementById('btn-host-menu'),
    overlayStandby: document.getElementById('overlay-standby'),
    btnClaimPlayer: document.getElementById('btn-claim-player'),
    stageNotice: document.getElementById('stage-notice'),
    stageNoticeText: document.getElementById('stage-notice-text'),
    stageNoticeBtn: document.getElementById('stage-notice-btn'),
    nowTitle: document.getElementById('now-title'),
    nowProgress: document.getElementById('now-progress'),
    btnQrExpand: document.getElementById('btn-qr-expand'),
    qrImg: document.getElementById('qr-img'),
    qrPublicUrl: document.getElementById('qr-public-url'),
    qrCountdown: document.getElementById('qr-countdown'),
    upNextList: document.getElementById('up-next-list'),
    upNextEmpty: document.getElementById('up-next-empty'),
    upNextMore: document.getElementById('up-next-more'),
    hostDialog: document.getElementById('host-dialog'),
    btnPlayPause: document.getElementById('btn-play-pause'),
    btnSkip: document.getElementById('btn-skip'),
    btnMute: document.getElementById('btn-mute'),
    btnTogglePauseQueue: document.getElementById('btn-toggle-pause-queue'),
    btnOpenAdd: document.getElementById('btn-open-add'),
    btnRotateQr: document.getElementById('btn-rotate-qr'),
    volumeSlider: document.getElementById('volume-slider'),
    btnClearQueue: document.getElementById('btn-clear-queue'),
    hostQueueList: document.getElementById('host-queue-list'),
    hostQueueEmpty: document.getElementById('host-queue-empty'),
    settingNetworkSelect: document.getElementById('setting-network-select'),
    settingCustomUrl: document.getElementById('setting-custom-url'),
    settingMaxDur: document.getElementById('setting-max-dur'),
    settingPerGuest: document.getElementById('setting-per-guest'),
    btnSaveSettings: document.getElementById('btn-save-settings'),
    btnLockHost: document.getElementById('btn-lock-host'),
    btnResetParty: document.getElementById('btn-reset-party'),
    qrDialog: document.getElementById('qr-dialog'),
    qrModalImg: document.getElementById('qr-modal-img'),
    qrModalUrl: document.getElementById('qr-modal-url'),
    qrModalCountdown: document.getElementById('qr-modal-countdown'),
    addDialog: document.getElementById('add-dialog'),
    hostSearchForm: document.getElementById('host-search-form'),
    hostSearchInput: document.getElementById('host-search-input'),
    hostSearchStatus: document.getElementById('host-search-status'),
    hostSearchResults: document.getElementById('host-search-results'),
    pinDialog: document.getElementById('pin-dialog'),
    pinForm: document.getElementById('pin-form'),
    pinPromptLabel: document.getElementById('pin-prompt-label'),
    pinInput: document.getElementById('pin-input'),
    pinError: document.getElementById('pin-error'),
    pinRemember: document.getElementById('pin-remember'),
    pinSubmitBtn: document.getElementById('pin-submit-btn'),
  };

  for (const btn of document.querySelectorAll('.btn-close')) {
    btn.appendChild(createSvgIcon('close'));
  }

  const toasts = createToastManager(
    document.getElementById('toast-region'),
    document.getElementById('sr-live')
  );
  installDialogLightDismissFallback();

  const SESSION_PIN_KEY = 'party_dj_host_pin';
  let hostToken = null;
  let cachedHostPin = '';
  try {
    cachedHostPin = sessionStorage.getItem(SESSION_PIN_KEY) || '';
  } catch {
    cachedHostPin = '';
  }
  let pendingPinAction = null;
  let socket = null;
  let appState = null;
  let isActivePlayer = true;
  let lastQrUrl = '';
  let qrRotateAt = 0;
  let lastOrderKey = '';
  const upNextNodes = new Map();

  let ytPlayer = null;
  let ytReady = false;
  let ytApiLoaded = false;
  let loadedVideoId = null;
  let advancingForVideoId = null;
  let autoplayCheckTimer = null;
  let progressTimer = null;
  let noticeTimer = null;

  let lastSearchResults = [];
  let busyAddVideoId = null;
  let wakeLock = null;
  let wasPlayingBeforeHide = false;

  async function requestWakeLock() {
    if (!('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
    if (wakeLock && !wakeLock.released) return;
    try {
      wakeLock = await navigator.wakeLock.request('screen');
      if (els.awakeNote) els.awakeNote.hidden = false;
      wakeLock.addEventListener('release', () => {
        if (els.awakeNote) els.awakeNote.hidden = true;
      });
    } catch {
      if (els.awakeNote) els.awakeNote.hidden = true;
    }
  }

  function showTapToPlayNotice(label = 'Tap to play', text = 'Tap to play the music.') {
    showNotice(text, {
      actionLabel: label,
      onAction: () => {
        requestWakeLock();
        try {
          if (ytReady && ytPlayer && appState?.nowPlaying?.videoId) {
            const targetId = appState.nowPlaying.videoId;
            if (loadedVideoId !== targetId) {
              loadedVideoId = targetId;
              ytPlayer.loadVideoById(targetId);
            } else {
              ytPlayer.playVideo();
            }
          }
          hideNotice();
        } catch {
          // ignore
        }
      },
    });
  }

  async function hostFetch(url, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (options.body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
    if (hostToken) headers['x-host-token'] = hostToken;
    const res = await fetch(url, { ...options, headers });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || 'Something went wrong.');
      err.code = data.code;
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function clearSavedPin() {
    cachedHostPin = '';
    try {
      sessionStorage.removeItem(SESSION_PIN_KEY);
    } catch {
      // ignore
    }
  }

  async function runWithPin(label, actionFn) {
    if (cachedHostPin) {
      try {
        await actionFn(cachedHostPin);
        return;
      } catch (err) {
        if (err.code === 'invalid_pin' || err.code === 'pin_required') {
          clearSavedPin();
        } else {
          toasts.show(err.message, 'info');
          return;
        }
      }
    }
    pendingPinAction = { label, actionFn };
    els.pinPromptLabel.textContent = `PIN to ${label}`;
    els.pinInput.value = '';
    els.pinError.hidden = true;
    els.pinDialog.showModal();
    els.pinInput.focus();
  }

  els.pinForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const pin = els.pinInput.value.trim();
    if (!pin) {
      els.pinError.textContent = 'Enter your PIN.';
      els.pinError.hidden = false;
      return;
    }
    els.pinSubmitBtn.disabled = true;
    els.pinError.hidden = true;
    try {
      await hostFetch('/api/host/verify-pin', {
        method: 'POST',
        headers: { 'x-host-pin': pin },
      });
      if (els.pinRemember.checked) {
        cachedHostPin = pin;
        try {
          sessionStorage.setItem(SESSION_PIN_KEY, pin);
        } catch {
          // ignore
        }
      }
      const pending = pendingPinAction;
      pendingPinAction = null;
      els.pinDialog.close();
      if (pending && typeof pending.actionFn === 'function') {
        await pending.actionFn(pin);
      }
    } catch {
      els.pinError.textContent = 'Wrong PIN. Try again.';
      els.pinError.hidden = false;
      els.pinInput.select();
    } finally {
      els.pinSubmitBtn.disabled = false;
    }
  });

  els.pinDialog.addEventListener('close', () => {
    pendingPinAction = null;
  });

  function showNotice(text, { actionLabel = null, onAction = null, autoHideMs = 0 } = {}) {
    clearTimeout(noticeTimer);
    els.stageNoticeText.textContent = text;
    els.stageNotice.hidden = false;
    if (actionLabel && onAction) {
      els.stageNoticeBtn.textContent = actionLabel;
      els.stageNoticeBtn.hidden = false;
      els.stageNoticeBtn.onclick = onAction;
    } else {
      els.stageNoticeBtn.hidden = true;
      els.stageNoticeBtn.onclick = null;
    }
    if (autoHideMs > 0) noticeTimer = setTimeout(hideNotice, autoHideMs);
  }

  function hideNotice() {
    clearTimeout(noticeTimer);
    els.stageNotice.hidden = true;
  }

  function applyQrPayload(payload) {
    if (!payload || !payload.joinUrl) return;
    qrRotateAt = Number(payload.qrRotateAt) || 0;
    const displayUrl = payload.joinDisplayUrl || payload.joinUrl.split('?')[0];
    els.qrModalUrl.textContent = displayUrl;
    if (els.qrPublicUrl) els.qrPublicUrl.textContent = displayUrl;
    if (payload.joinUrl !== lastQrUrl) {
      lastQrUrl = payload.joinUrl;
      const src = `/api/qr.svg?hostKey=${encodeURIComponent(hostToken || '')}&v=${Date.now()}`;
      els.qrImg.src = src;
      els.qrModalImg.src = src;
    }
    updateQrCountdown();
  }

  function updateQrCountdown() {
    if (!qrRotateAt) return;
    const secs = Math.max(0, Math.ceil((qrRotateAt - Date.now()) / 1000));
    const label = `New code in ${secs}s`;
    els.qrCountdown.textContent = label;
    els.qrModalCountdown.textContent = label;
  }

  function renderUpNext(queue) {
    const list = Array.isArray(queue) ? queue : [];
    const visible = list.slice(0, 5);
    els.upNextEmpty.hidden = visible.length > 0;
    if (list.length > 5) {
      els.upNextMore.textContent = `+${list.length - 5} more waiting`;
      els.upNextMore.hidden = false;
    } else {
      els.upNextMore.hidden = true;
    }

    const activeIds = new Set(visible.map((t) => t.id));
    for (const [id, node] of upNextNodes.entries()) {
      if (!activeIds.has(id)) {
        node.remove();
        upNextNodes.delete(id);
      }
    }

    const ordered = [];
    for (let i = 0; i < visible.length; i += 1) {
      const track = visible[i];
      let li = upNextNodes.get(track.id);
      if (!li) {
        li = document.createElement('li');
        li.className = 'queue-row up-next-row';
        const num = document.createElement('span');
        num.className = 'up-next-num';
        const title = document.createElement('span');
        title.className = 'up-next-title';
        li.append(num, title);
        upNextNodes.set(track.id, li);
      }
      li.children[0].textContent = String(i + 1);
      li.children[1].textContent = track.title;
      ordered.push(li);
    }

    const key = visible.map((t) => t.id).join(',');
    if (ordered.length > 0 && key !== lastOrderKey) {
      reorderNodes(els.upNextList, ordered, null, '');
    }
    lastOrderKey = key;
  }

  function renderHostMenuQueue(queue) {
    const list = Array.isArray(queue) ? queue : [];
    els.hostQueueEmpty.hidden = list.length > 0;
    els.btnClearQueue.disabled = list.length === 0;
    els.hostQueueList.textContent = '';

    for (let i = 0; i < list.length; i += 1) {
      const track = list[i];
      const li = document.createElement('li');
      li.className = 'host-queue-row';

      const num = document.createElement('span');
      num.className = 'up-next-num';
      num.textContent = String(i + 1);

      const title = document.createElement('span');
      title.className = 'hq-title';
      title.textContent = track.title;

      const remBtn = document.createElement('button');
      remBtn.type = 'button';
      remBtn.className = 'btn btn-ghost btn-sm';
      remBtn.textContent = 'Remove';
      remBtn.addEventListener('click', () => {
        runWithPin('remove this song', async (pin) => {
          await hostFetch(`/api/host/queue/${encodeURIComponent(track.id)}`, {
            method: 'DELETE',
            headers: { 'x-host-pin': pin },
          });
        });
      });

      li.append(num, title, remBtn);
      els.hostQueueList.appendChild(li);
    }
  }

  function updateOverlays() {
    els.overlayStandby.hidden = isActivePlayer;
  }

  function renderState(state) {
    if (!state) return;
    appState = state;

    const name = state.settings?.partyName || 'Party DJ';
    els.partyTitle.textContent = name;
    document.title = name;

    els.btnStartBar.hidden = Boolean(state.partyStarted) || !isActivePlayer;
    els.btnTogglePauseQueue.textContent = state.settings?.queuePaused ? 'Open requests' : 'Pause requests';

    if (state.joinUrl) {
      applyQrPayload({
        joinUrl: state.joinUrl,
        joinDisplayUrl: state.joinDisplayUrl,
        qrRotateAt: state.qrRotateAt,
      });
    }

    updateOverlays(state);

    if (state.partyStarted && isActivePlayer) {
      requestWakeLock();
    }

    if (state.nowPlaying) {
      els.nowTitle.textContent = state.nowPlaying.title;
      els.btnPlayPause.disabled = !state.partyStarted || !isActivePlayer;
      els.btnSkip.disabled = !state.partyStarted;
    } else {
      els.nowTitle.textContent = state.partyStarted
        ? 'Waiting for the next song'
        : 'Nothing playing yet';
      els.nowProgress.style.width = '0%';
      els.btnPlayPause.disabled = true;
      els.btnSkip.disabled = true;
    }

    if (state.apiNotice) {
      showNotice("Search isn't working right now. Music keeps playing.");
    }

    renderUpNext(state.queue);
    renderHostMenuQueue(state.queue);
    syncPlayerToState(state);

    if (els.addDialog.open && lastSearchResults.length > 0) {
      refreshSearchBadges();
    }
  }

  function preparePlayerIframe() {
    const iframe = document.getElementById('yt-player');
    if (iframe && iframe.tagName === 'IFRAME') {
      iframe.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
      const u = new URL('https://www.youtube.com/embed/');
      u.searchParams.set('enablejsapi', '1');
      u.searchParams.set('controls', '1');
      u.searchParams.set('rel', '0');
      u.searchParams.set('playsinline', '1');
      u.searchParams.set('origin', window.location.origin);
      iframe.src = u.toString();
    }
  }

  function loadYouTubeApi() {
    if (ytApiLoaded) return;
    ytApiLoaded = true;
    preparePlayerIframe();
    const tag = document.createElement('script');
    tag.src = 'https://www.youtube.com/iframe_api';
    document.head.appendChild(tag);
  }

  window.onYouTubeIframeAPIReady = function () {
    ytPlayer = new window.YT.Player('yt-player', {
      events: {
        onReady: () => {
          ytReady = true;
          try {
            const iframe = ytPlayer.getIframe && ytPlayer.getIframe();
            if (iframe) iframe.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
            ytPlayer.setVolume(Number(els.volumeSlider.value) || 85);
          } catch {
            // ignore
          }
          if (appState) syncPlayerToState(appState);
          startProgressLoop();
        },
        onStateChange: handlePlayerStateChange,
        onError: handlePlayerError,
        onAutoplayBlocked: () => {
          showTapToPlayNotice('Tap to play', 'Playback was paused by your phone.');
        },
      },
    });
  };

  function syncPlayerToState(state) {
    if (!ytReady || !ytPlayer) return;
    const targetVideoId =
      isActivePlayer && state.partyStarted && state.nowPlaying ? state.nowPlaying.videoId : null;

    if (!targetVideoId) {
      if (loadedVideoId) {
        loadedVideoId = null;
        advancingForVideoId = null;
        clearTimeout(autoplayCheckTimer);
        try {
          ytPlayer.stopVideo();
        } catch {
          // ignore
        }
        if (isActivePlayer) emitPlayback('idle', 0, 0);
      }
      return;
    }

    if (loadedVideoId !== targetVideoId) {
      loadedVideoId = targetVideoId;
      advancingForVideoId = null;
      hideNotice();
      try {
        ytPlayer.loadVideoById(targetVideoId);
      } catch {
        // ignore
      }

      clearTimeout(autoplayCheckTimer);
      autoplayCheckTimer = setTimeout(() => {
        if (!ytPlayer || !isActivePlayer || loadedVideoId !== targetVideoId) return;
        const st = ytPlayer.getPlayerState();
        if (st === -1 || st === 5) {
          showTapToPlayNotice('Tap to play', 'Playback was paused by your phone.');
        }
      }, 3200);
    }
  }

  function handlePlayerStateChange(event) {
    const YTState = window.YT?.PlayerState;
    if (!YTState || !isActivePlayer) return;

    if (event.data === YTState.PLAYING) {
      clearTimeout(autoplayCheckTimer);
      hideNotice();
      els.btnPlayPause.textContent = 'Pause';
      emitPlayback('playing');
    } else if (event.data === YTState.PAUSED) {
      els.btnPlayPause.textContent = 'Play';
      emitPlayback('paused');
    } else if (event.data === YTState.BUFFERING) {
      emitPlayback('buffering');
    } else if (event.data === YTState.ENDED) {
      emitPlayback('ended');
      advanceTrack('played', '', false);
    }
  }

  function handlePlayerError(event) {
    if (!isActivePlayer || !loadedVideoId) return;
    const code = event && event.data !== undefined ? String(event.data) : 'unknown';
    const hasBackup = Number(appState?.nowPlaying?.backupCount || 0) > 0;
    showNotice(
      hasBackup
        ? "That video can't play here — trying the next one."
        : "That video can't play here — skipping ahead.",
      { autoHideMs: 5000 }
    );
    advanceTrack('unplayable', `Player error ${code}`, true);
  }

  async function advanceTrack(outcome, reason, blockCurrent) {
    const videoId = appState?.nowPlaying?.videoId || loadedVideoId;
    if (!videoId || advancingForVideoId === videoId) return;
    advancingForVideoId = videoId;

    try {
      const data = await hostFetch('/api/host/next', {
        method: 'POST',
        body: JSON.stringify({ outcome, reason, blockCurrent, videoId }),
      });
      if (data && data.state) {
        renderState(data.state);
      }
    } catch {
      advancingForVideoId = null;
    }
  }

  function emitPlayback(stateName, forcedTime, forcedDur) {
    if (!socket || !socket.connected || !isActivePlayer) return;
    let currentTime = forcedTime;
    let duration = forcedDur;
    let muted = false;
    if (ytReady && ytPlayer && typeof ytPlayer.getCurrentTime === 'function') {
      if (currentTime === undefined) currentTime = ytPlayer.getCurrentTime() || 0;
      if (duration === undefined) duration = ytPlayer.getDuration() || appState?.nowPlaying?.durationSec || 0;
      muted = Boolean(ytPlayer.isMuted && ytPlayer.isMuted());
    }
    socket.emit('host:playback', {
      videoId: loadedVideoId,
      state: stateName,
      currentTime: currentTime || 0,
      duration: duration || 0,
      muted,
    });
  }

  function startProgressLoop() {
    clearInterval(progressTimer);
    let tick = 0;
    progressTimer = setInterval(() => {
      if (!ytReady || !ytPlayer || !appState?.nowPlaying || !isActivePlayer) return;
      const st = ytPlayer.getPlayerState ? ytPlayer.getPlayerState() : -1;
      const cur = ytPlayer.getCurrentTime ? ytPlayer.getCurrentTime() || 0 : 0;
      const dur = (ytPlayer.getDuration ? ytPlayer.getDuration() || 0 : 0) || appState.nowPlaying.durationSec || 0;
      els.nowProgress.style.width = dur > 0 ? `${Math.min(100, (cur / dur) * 100).toFixed(1)}%` : '0%';
      tick += 1;
      if (tick % 2 === 0 && (st === 1 || st === 2)) {
        emitPlayback(st === 1 ? 'playing' : 'paused', cur, dur);
      }
    }, 500);
  }

  async function startParty() {
    requestWakeLock();
    try {
      const data = await hostFetch('/api/host/start', { method: 'POST' });
      if (data && data.state) {
        renderState(data.state);
      }
    } catch (err) {
      toasts.show(err.message, 'info');
    }
  }

  function populateHostSettings() {
    if (!appState) return;
    els.settingMaxDur.value = String(appState.settings?.maxDurationSec ?? 480);
    els.settingPerGuest.value = String(appState.settings?.maxQueuePerGuest ?? 3);

    const ifaces = appState.interfaces || [];
    els.settingNetworkSelect.textContent = '';
    const currentBase = String(appState.joinDisplayUrl || appState.joinUrl || '').replace(/\/join.*$/, '');
    let matched = false;
    for (const iface of ifaces) {
      const opt = document.createElement('option');
      opt.value = iface.url;
      opt.textContent = `${iface.name} — ${iface.ip}`;
      if (iface.url === currentBase) {
        opt.selected = true;
        matched = true;
      }
      els.settingNetworkSelect.appendChild(opt);
    }
    els.settingCustomUrl.value = matched ? '' : currentBase;
  }

  for (const btn of document.querySelectorAll('[data-close-dialog]')) {
    btn.addEventListener('click', () => {
      const target = document.getElementById(btn.getAttribute('data-close-dialog'));
      if (target && target.open) target.close();
    });
  }

  els.btnStartBar.addEventListener('click', startParty);
  els.btnQrExpand.addEventListener('click', () => els.qrDialog.showModal());
  els.btnClaimPlayer.addEventListener('click', () => {
    if (socket && socket.connected) socket.emit('host:claim-player');
  });

  els.btnHostMenu.addEventListener('click', () => {
    populateHostSettings();
    els.hostDialog.showModal();
  });

  els.btnPlayPause.addEventListener('click', () => {
    if (!ytReady || !ytPlayer || !isActivePlayer) return;
    if (ytPlayer.getPlayerState() === 1) ytPlayer.pauseVideo();
    else ytPlayer.playVideo();
  });

  els.btnSkip.addEventListener('click', () => {
    runWithPin('skip this song', async (pin) => {
      await hostFetch('/api/host/skip', { method: 'POST', headers: { 'x-host-pin': pin } });
    });
  });

  els.btnMute.addEventListener('click', () => {
    if (!ytReady || !ytPlayer) return;
    if (ytPlayer.isMuted()) {
      ytPlayer.unMute();
      els.btnMute.setAttribute('aria-pressed', 'false');
      els.btnMute.textContent = 'Mute';
    } else {
      ytPlayer.mute();
      els.btnMute.setAttribute('aria-pressed', 'true');
      els.btnMute.textContent = 'Unmute';
    }
  });

  els.volumeSlider.addEventListener('input', () => {
    if (!ytReady || !ytPlayer) return;
    const val = Number(els.volumeSlider.value);
    ytPlayer.setVolume(val);
    if (val === 0) {
      ytPlayer.mute();
      els.btnMute.textContent = 'Unmute';
    } else if (ytPlayer.isMuted()) {
      ytPlayer.unMute();
      els.btnMute.textContent = 'Mute';
    }
  });

  els.btnTogglePauseQueue.addEventListener('click', async () => {
    if (!appState) return;
    try {
      await hostFetch('/api/host/settings', {
        method: 'POST',
        body: JSON.stringify({ queuePaused: !appState.settings?.queuePaused }),
      });
    } catch (err) {
      toasts.show(err.message, 'info');
    }
  });

  els.btnRotateQr.addEventListener('click', async () => {
    try {
      applyQrPayload(await hostFetch('/api/host/rotate-qr', { method: 'POST' }));
      toasts.show('New QR code ready', 'info', 2200);
    } catch (err) {
      toasts.show(err.message, 'info');
    }
  });

  els.btnClearQueue.addEventListener('click', () => {
    runWithPin('clear all waiting songs', async (pin) => {
      await hostFetch('/api/host/clear', { method: 'POST', headers: { 'x-host-pin': pin } });
    });
  });

  els.btnLockHost.addEventListener('click', async () => {
    try {
      await fetch('/api/host/logout', { method: 'POST' });
    } catch {
      // ignore
    }
    window.location.replace('/host');
  });

  els.btnResetParty.addEventListener('click', () => {
    runWithPin('reset the party', async (pin) => {
      await hostFetch('/api/host/new-party', { method: 'POST', headers: { 'x-host-pin': pin } });
      els.hostDialog.close();
    });
  });

  els.btnSaveSettings.addEventListener('click', async () => {
    const customUrl = els.settingCustomUrl.value.trim();
    const targetBase = customUrl || els.settingNetworkSelect.value;
    try {
      await hostFetch('/api/host/settings', {
        method: 'POST',
        body: JSON.stringify({
          maxDurationSec: Number(els.settingMaxDur.value),
          maxQueuePerGuest: Number(els.settingPerGuest.value),
        }),
      });
      if (targetBase) {
        await hostFetch('/api/host/network', {
          method: 'POST',
          body: JSON.stringify({ url: targetBase }),
        });
      }
      toasts.show('Saved', 'info', 2000);
    } catch (err) {
      toasts.show(err.message, 'info');
    }
  });

  els.btnOpenAdd.addEventListener('click', () => {
    els.hostDialog.close();
    els.addDialog.showModal();
    els.hostSearchInput.focus();
  });

  bindImeSafeEnterSubmit(els.hostSearchInput, els.hostSearchForm);

  function renderResults(results) {
    els.hostSearchResults.textContent = '';
    for (const item of results) {
      els.hostSearchResults.appendChild(renderResultRow(item, addFromHost, busyAddVideoId));
    }
  }

  function refreshSearchBadges() {
    if (!appState) return;
    const queuedIds = new Set((appState.queue || []).map((t) => t.videoId));
    const currentId = appState.nowPlaying?.videoId || null;
    lastSearchResults = lastSearchResults.map((r) =>
      currentId === r.videoId || queuedIds.has(r.videoId)
        ? { ...r, allowed: false, status: 'already_queued', reason: 'Already in the queue' }
        : r
    );
    renderResults(lastSearchResults);
  }

  async function addFromHost(result) {
    busyAddVideoId = result.videoId;
    renderResults(lastSearchResults);
    const backups = lastSearchResults.filter((r) => r.allowed && r.videoId !== result.videoId).slice(0, 5);
    try {
      await hostFetch('/api/queue', {
        method: 'POST',
        body: JSON.stringify({ videoId: result.videoId, backups }),
      });
      els.hostSearchStatus.textContent = `Added "${result.title}".`;
      els.hostSearchStatus.hidden = false;
    } catch (err) {
      els.hostSearchStatus.textContent = err.message;
      els.hostSearchStatus.hidden = false;
    } finally {
      busyAddVideoId = null;
      refreshSearchBadges();
    }
  }

  els.hostSearchForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const query = els.hostSearchInput.value.trim();
    if (query.length < 2) {
      els.hostSearchStatus.textContent = 'Type a song name first.';
      els.hostSearchStatus.hidden = false;
      return;
    }
    els.hostSearchStatus.textContent = 'Searching...';
    els.hostSearchStatus.hidden = false;
    els.hostSearchResults.textContent = '';
    try {
      const data = await hostFetch(`/api/search?q=${encodeURIComponent(query)}`);
      lastSearchResults = Array.isArray(data.results) ? data.results : [];
      if (lastSearchResults.length === 0) {
        els.hostSearchStatus.textContent = "Couldn't find that song. Try adding the singer's name.";
      } else {
        els.hostSearchStatus.hidden = true;
        renderResults(lastSearchResults);
      }
    } catch (err) {
      els.hostSearchStatus.textContent = err?.message || "Search isn't working right now.";
    }
  });

  async function recoverAfterBackground() {
    if (socket && !socket.connected) {
      showNotice('Reconnecting...');
      socket.connect();
    }
    try {
      const fresh = await hostFetch('/api/state');
      renderState(fresh);
    } catch (err) {
      if (err && err.status === 403) {
        window.location.replace('/host');
        return;
      }
      showNotice('Reconnecting...');
    }
    if (appState?.partyStarted && isActivePlayer) {
      requestWakeLock();
      if (appState.nowPlaying && ytReady && ytPlayer && typeof ytPlayer.getPlayerState === 'function') {
        setTimeout(() => {
          if (!ytPlayer || !isActivePlayer || !appState?.nowPlaying) return;
          const st = ytPlayer.getPlayerState();
          if (st !== 1 && (wasPlayingBeforeHide || st === 2 || st === -1 || st === 5)) {
            showTapToPlayNotice('Tap to play', 'Welcome back — tap once to continue.');
          }
          wasPlayingBeforeHide = false;
        }, 600);
      }
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      if (ytReady && ytPlayer && typeof ytPlayer.getPlayerState === 'function') {
        const st = ytPlayer.getPlayerState();
        wasPlayingBeforeHide = st === 1 || st === 3;
      }
    } else if (document.visibilityState === 'visible') {
      recoverAfterBackground();
    }
  });

  window.addEventListener('pageshow', (event) => {
    if (event.persisted) recoverAfterBackground();
  });

  window.addEventListener('online', () => {
    recoverAfterBackground();
  });

  async function init() {
    try {
      const params = new URLSearchParams(window.location.search);
      const hostKeyParam = params.get('hostKey');
      const sessionRes = await fetch(
        hostKeyParam ? `/api/host/session?hostKey=${encodeURIComponent(hostKeyParam)}` : '/api/host/session'
      );
      if (sessionRes.status === 403) {
        window.location.replace('/host');
        return;
      }
      const session = await sessionRes.json();
      if (!sessionRes.ok || !session.ok) {
        throw new Error('Enter the host PIN to open this screen.');
      }
      hostToken = session.hostToken;
      loadYouTubeApi();
      renderState(await hostFetch('/api/state'));

      socket = window.io({
        auth: { role: 'host', hostToken },
        reconnection: true,
        reconnectionDelay: 800,
        reconnectionDelayMax: 4000,
      });
      socket.on('host:role', ({ active }) => {
        isActivePlayer = Boolean(active);
        if (appState) renderState(appState);
      });
      socket.on('host:qr', applyQrPayload);
      socket.on('state:update', renderState);
      socket.on('disconnect', () => {
        showNotice('Reconnecting...');
      });
      socket.on('connect', async () => {
        if (els.stageNoticeText.textContent === 'Reconnecting...') hideNotice();
        try {
          renderState(await hostFetch('/api/state'));
        } catch {
          // ignore
        }
      });
    } catch (err) {
      showNotice(err.message);
    }
  }

  setInterval(updateQrCountdown, 1000);
  init();
})();
