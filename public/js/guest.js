/* Party DJ — Simple Phone Controller (/join) */
(function () {
  'use strict';

  const { createSvgIcon, reorderNodes, bindImeSafeEnterSubmit } = window.BBQ;

  const STORAGE_GUEST_ID = 'party_dj_guest_id';
  const STORAGE_ADDED_PREFIX = 'party_dj_added_';

  function randomId(prefix, len) {
    const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    const bytes = new Uint8Array(len);
    if (window.crypto && typeof window.crypto.getRandomValues === 'function') {
      window.crypto.getRandomValues(bytes);
    } else {
      for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
    }
    let out = prefix;
    for (let i = 0; i < bytes.length; i += 1) out += chars[bytes[i] % chars.length];
    return out;
  }

  function loadGuestId() {
    try {
      const existing = localStorage.getItem(STORAGE_GUEST_ID);
      if (existing && /^[A-Za-z0-9_-]{8,64}$/.test(existing)) return existing;
      const fresh = randomId('p_', 20);
      localStorage.setItem(STORAGE_GUEST_ID, fresh);
      return fresh;
    } catch {
      return randomId('p_', 20);
    }
  }

  function saveAddedInfo(token, info) {
    if (!token) return;
    try {
      sessionStorage.setItem(STORAGE_ADDED_PREFIX + token, JSON.stringify(info));
    } catch {
      // ignore
    }
  }

  function loadAddedInfo(token) {
    if (!token) return null;
    try {
      const raw = sessionStorage.getItem(STORAGE_ADDED_PREFIX + token);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  const els = {
    partyTitle: document.getElementById('party-title'),
    offlineBanner: document.getElementById('offline-banner'),
    requestForm: document.getElementById('request-form'),
    songInput: document.getElementById('song-input'),
    clearBtn: document.getElementById('clear-btn'),
    addBtn: document.getElementById('add-btn'),
    doneCard: document.getElementById('done-card'),
    doneTick: document.getElementById('done-tick'),
    doneHeading: document.getElementById('done-heading'),
    doneSongTitle: document.getElementById('done-song-title'),
    donePosition: document.getElementById('done-position'),
    doneMessage: document.getElementById('done-message'),
    statusRow: document.getElementById('status-row'),
    statusText: document.getElementById('status-text'),
    retryBtn: document.getElementById('retry-btn'),
    nowTitle: document.getElementById('now-title'),
    nowBarWrap: document.getElementById('now-bar-wrap'),
    nowBar: document.getElementById('now-bar'),
    queueCount: document.getElementById('queue-count'),
    queueList: document.getElementById('queue-list'),
    queueEmpty: document.getElementById('queue-empty'),
    srLive: document.getElementById('sr-live'),
  };

  els.clearBtn.appendChild(createSvgIcon('close'));

  const guestId = loadGuestId();
  const scanToken = new URLSearchParams(window.location.search).get('t') || '';

  let socket = null;
  let appState = null;
  let lastOrderKey = '';
  const queueNodes = new Map();
  let busySending = false;
  let pendingRequestId = null;
  let pendingQuery = '';
  let lastAdded = loadAddedInfo(scanToken);
  let playback = { state: 'idle', currentTime: 0, duration: 0, updatedAt: Date.now() };
  let isSocketOnline = false;

  function setStatus(message, { showRetry = false } = {}) {
    if (!message) {
      els.statusRow.hidden = true;
      els.retryBtn.hidden = true;
      return;
    }
    els.statusRow.hidden = false;
    els.statusText.textContent = message;
    els.retryBtn.hidden = !showRetry;
  }

  function showLockedView({ showTick, title, positionText, message }) {
    els.requestForm.hidden = true;
    els.doneCard.hidden = false;
    els.doneTick.hidden = !showTick;
    if (els.doneHeading) els.doneHeading.hidden = !showTick;
    if (title) {
      els.doneSongTitle.textContent = title;
      els.doneSongTitle.hidden = false;
    } else {
      els.doneSongTitle.hidden = true;
    }
    if (positionText) {
      els.donePosition.textContent = positionText;
      els.donePosition.hidden = false;
    } else {
      els.donePosition.hidden = true;
    }
    els.doneMessage.textContent = message || 'Scan the new QR code to add another';
  }

  function showInputView() {
    els.doneCard.hidden = true;
    els.requestForm.hidden = false;
    applyPausedState();
  }

  function applyPausedState() {
    const paused = Boolean(appState?.settings?.queuePaused);
    els.addBtn.disabled = busySending || paused;
    if (paused && els.doneCard.hidden && !busySending) {
      setStatus('Song requests are paused right now.');
    }
  }

  function updateClearBtn() {
    els.clearBtn.hidden = els.songInput.value.length === 0;
  }

  function setBusy(busy) {
    busySending = busy;
    els.addBtn.disabled = busy || Boolean(appState?.settings?.queuePaused);
    els.addBtn.setAttribute('aria-busy', String(busy));
    els.addBtn.textContent = busy ? 'Searching...' : 'Add song';
    els.retryBtn.disabled = busy;
  }

  function renderNowPlaying(state) {
    if (state.nowPlaying) {
      els.nowTitle.textContent = state.nowPlaying.title;
      els.nowBarWrap.hidden = false;
      updateClock();
    } else {
      els.nowTitle.textContent = 'Nothing playing yet';
      els.nowBarWrap.hidden = true;
    }
  }

  function updateClock() {
    if (!appState?.nowPlaying) return;
    let cur = Number(playback.currentTime) || 0;
    const dur = Number(playback.duration) || appState.nowPlaying.durationSec || 0;
    if (playback.state === 'playing') {
      cur += Math.max(0, (Date.now() - (playback.updatedAt || Date.now())) / 1000);
    }
    if (dur > 0) cur = Math.min(dur, cur);
    els.nowBar.style.width = dur > 0 ? `${Math.min(100, (cur / dur) * 100).toFixed(1)}%` : '0%';
  }

  function renderQueue(queue) {
    const list = Array.isArray(queue) ? queue : [];
    els.queueCount.textContent = String(list.length);
    els.queueEmpty.hidden = list.length > 0;

    const activeIds = new Set(list.map((t) => t.id));
    for (const [id, node] of queueNodes.entries()) {
      if (!activeIds.has(id)) {
        node.remove();
        queueNodes.delete(id);
      }
    }

    const ordered = [];
    for (let i = 0; i < list.length; i += 1) {
      const track = list[i];
      let li = queueNodes.get(track.id);
      if (!li) {
        li = document.createElement('li');
        li.className = 'queue-row guest-queue-row';
        const rank = document.createElement('span');
        rank.className = 'g-rank';
        const title = document.createElement('span');
        title.className = 'g-title';
        const mine = document.createElement('span');
        mine.className = 'g-mine';
        li.append(rank, title, mine);
        queueNodes.set(track.id, li);
      }
      li.children[0].textContent = String(i + 1);
      li.children[1].textContent = track.title;
      li.children[2].textContent = track.isMine ? 'Yours' : '';
      ordered.push(li);
    }

    const orderKey = list.map((t) => t.id).join(',');
    if (ordered.length > 0 && orderKey !== lastOrderKey) {
      reorderNodes(els.queueList, ordered, els.srLive, '');
    }
    lastOrderKey = orderKey;

    // Keep confirmed song's live queue position up to date (trackId stays stable across backups)
    if (lastAdded && (lastAdded.trackId || lastAdded.videoId) && !els.doneCard.hidden && !els.doneTick.hidden) {
      const matchTrack = (t) =>
        Boolean(t) &&
        ((lastAdded.trackId && t.id === lastAdded.trackId) ||
          (lastAdded.videoId && t.videoId === lastAdded.videoId));

      if (matchTrack(appState?.nowPlaying)) {
        els.donePosition.textContent = 'Playing now';
        els.donePosition.hidden = false;
      } else {
        const idx = list.findIndex(matchTrack);
        if (idx >= 0) {
          els.donePosition.textContent = `#${idx + 1} in the queue`;
          els.donePosition.hidden = false;
        } else if (Array.isArray(appState?.history) && appState.history.some(matchTrack)) {
          els.donePosition.textContent = 'Already played';
          els.donePosition.hidden = false;
        }
      }
    }
  }

  function renderState(state) {
    if (!state) return;
    appState = state;
    if (state.playback) playback = state.playback;

    const name = state.settings?.partyName || 'Party DJ';
    els.partyTitle.textContent = name;
    document.title = name;

    applyPausedState();
    renderNowPlaying(state);
    renderQueue(state.queue);
  }

  function plainErrorMessage(data, status) {
    if (data?.code === 'already_queued' || data?.code === 'now_playing') return 'Already in the queue';
    if (data?.code === 'no_results') return "Couldn't find that song. Try adding the singer's name.";
    if (data?.code === 'guest_limit') return 'You already have 3 songs waiting.';
    if (data?.code === 'queue_paused') return 'Song requests are paused right now.';
    if (data?.code === 'missing_api_key' || data?.code === 'invalid_api_key' || data?.code === 'api_forbidden' || data?.code === 'quota_exceeded') {
      return "Search isn't working right now. Music keeps playing.";
    }
    if (status === 429 && !data?.error) return 'Wait a moment and try again.';
    return data?.error || "Couldn't add that song. Try again.";
  }

  async function checkTokenStatus() {
    try {
      const res = await fetch(
        `/api/token-status?t=${encodeURIComponent(scanToken)}`,
        { headers: { 'x-guest-id': guestId } }
      );
      if (!res.ok) return;
      const data = await res.json();
      if (!data.valid) {
        const msg =
          data.reason === 'missing'
            ? 'Scan the QR code on the laptop to add a song'
            : 'This QR code expired. Scan the new one on the laptop';
        showLockedView({ showTick: false, title: '', positionText: '', message: msg });
        return;
      }
      if (data.used) {
        showLockedView({
          showTick: true,
          title: lastAdded?.title || '',
          positionText: lastAdded?.positionText || '',
          message: 'Scan the new QR code to add another',
        });
        return;
      }
      showInputView();
    } catch {
      // Stay calm when offline; re-check on reconnect
    }
  }

  bindImeSafeEnterSubmit(els.songInput, els.requestForm);

  els.songInput.addEventListener('input', () => {
    updateClearBtn();
    if (els.songInput.value.trim() !== pendingQuery) {
      pendingRequestId = null;
      pendingQuery = '';
      els.retryBtn.hidden = true;
    }
  });

  els.songInput.addEventListener('focus', () => {
    setTimeout(() => {
      try {
        els.songInput.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      } catch {
        // ignore
      }
    }, 180);
  });

  els.clearBtn.addEventListener('click', () => {
    els.songInput.value = '';
    pendingRequestId = null;
    pendingQuery = '';
    els.retryBtn.hidden = true;
    updateClearBtn();
    els.songInput.focus();
  });

  els.retryBtn.addEventListener('click', () => {
    if (!busySending) els.requestForm.requestSubmit();
  });

  els.requestForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busySending) return;

    const query = els.songInput.value.trim();
    if (!query) {
      setStatus('Type a song name first.');
      els.songInput.focus();
      return;
    }
    if (query.length < 2) {
      setStatus('Type at least 2 characters.');
      els.songInput.focus();
      return;
    }
    if (query.length > 140) {
      setStatus('That song name is too long.');
      els.songInput.focus();
      return;
    }
    if (appState?.settings?.queuePaused) {
      setStatus('Song requests are paused right now.');
      return;
    }

    if (!pendingRequestId || pendingQuery !== query) {
      pendingRequestId = randomId('r_', 16);
      pendingQuery = query;
    }

    setBusy(true);
    setStatus('Searching...');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);

    try {
      const res = await fetch('/api/request', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          query,
          guestId,
          token: scanToken,
          requestId: pendingRequestId,
        }),
      });
      const data = await res.json().catch(() => ({}));

      if (!res.ok || !data.ok) {
        if (res.status >= 500) {
          setStatus("Couldn't reach Party DJ. Tap Retry.", { showRetry: true });
          return;
        }
        pendingRequestId = null;
        pendingQuery = '';
        if (data.locked) {
          showLockedView({
            showTick: data.code === 'token_used',
            title: data.code === 'token_used' ? lastAdded?.title || '' : '',
            positionText: data.code === 'token_used' ? lastAdded?.positionText || '' : '',
            message:
              data.code === 'token_used'
                ? 'Scan the new QR code to add another'
                : 'Scan the new QR code on the laptop',
          });
          setStatus('');
        } else {
          setStatus(plainErrorMessage(data, res.status));
        }
        return;
      }

      pendingRequestId = null;
      pendingQuery = '';
      if (data.state) renderState(data.state);

      const title = data.track?.title || query;
      const positionText = data.startedImmediately
        ? 'Playing now'
        : `#${data.position} in the queue`;

      lastAdded = {
        trackId: data.track?.id || null,
        videoId: data.track?.videoId,
        title,
        positionText,
      };
      saveAddedInfo(scanToken, lastAdded);

      els.songInput.value = '';
      updateClearBtn();
      els.songInput.blur();
      setStatus('');

      showLockedView({
        showTick: true,
        title,
        positionText,
        message: 'Scan the new QR code to add another',
      });
    } catch {
      setStatus("Couldn't reach Party DJ. Tap Retry.", { showRetry: true });
    } finally {
      clearTimeout(timer);
      setBusy(false);
    }
  });

  function updateConnection(online) {
    isSocketOnline = online;
    const ready = online && navigator.onLine !== false;
    els.offlineBanner.hidden = ready;
  }

  async function refreshState() {
    try {
      const res = await fetch('/api/state', { headers: { 'x-guest-id': guestId } });
      if (!res.ok) return;
      renderState(await res.json());
    } catch {
      updateConnection(false);
    }
  }

  window.addEventListener('online', () => {
    updateConnection(isSocketOnline);
    refreshState();
    checkTokenStatus();
    if (socket && !socket.connected) socket.connect();
  });

  window.addEventListener('offline', () => updateConnection(false));

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      refreshState();
      checkTokenStatus();
      if (socket && !socket.connected) socket.connect();
    }
  });

  refreshState();
  checkTokenStatus();

  socket = window.io({
    auth: { role: 'guest', guestId },
    reconnection: true,
    reconnectionDelay: 800,
    reconnectionDelayMax: 4000,
  });

  socket.on('connect', () => {
    updateConnection(true);
    refreshState();
    checkTokenStatus();
  });

  socket.on('disconnect', () => updateConnection(false));
  socket.on('connect_error', () => updateConnection(false));
  socket.on('state:update', renderState);
  socket.on('playback:state', (pb) => {
    if (pb && typeof pb === 'object') {
      playback = pb;
      updateClock();
    }
  });

  setInterval(updateClock, 1000);
})();
