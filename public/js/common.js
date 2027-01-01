/* Shared client utilities for Party DJ Host & Guest screens */
(function () {
  'use strict';

  function formatDuration(totalSeconds) {
    const sec = Math.max(0, Math.floor(Number(totalSeconds) || 0));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
  }

  function createSvgIcon(name) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2.2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');

    const paths = {
      close: ['M18 6 6 18', 'M6 6l12 12'],
      play: ['M6 4l15 8-15 8V4z'],
      pause: ['M7 5h4v14H7z', 'M13 5h4v14h-4z'],
      skip: ['M5 5l10 7-10 7V5z', 'M19 5v14'],
      trash: ['M3 6h18', 'M8 6V4h8v2', 'M19 6l-1 14H6L5 6'],
      plus: ['M12 5v14', 'M5 12h14'],
      check: ['M20 6 9 17l-5-5'],
      search: ['M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16z', 'M21 21l-4.3-4.3'],
      volume: ['M11 5 6 9H2v6h4l5 4V5z', 'M15.5 8.5a5 5 0 0 1 0 7', 'M18.8 5.2a9 9 0 0 1 0 13.6'],
      mute: ['M11 5 6 9H2v6h4l5 4V5z', 'M22 9l-6 6', 'M16 9l6 6'],
    };

    const defs = paths[name] || paths.close;
    for (const d of defs) {
      const p = document.createElementNS(ns, 'path');
      p.setAttribute('d', d);
      svg.appendChild(p);
    }
    return svg;
  }

  function reorderNodes(container, orderedNodes, statusEl, statusMessage) {
    if (!container) return;

    const applyOrder = () => {
      const hasMoveBefore = typeof container.moveBefore === 'function';
      for (const node of orderedNodes) {
        if (hasMoveBefore && node.parentNode === container) {
          container.moveBefore(node, null);
        } else {
          container.append(node);
        }
      }
    };

    const prefersReduced =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    if (!prefersReduced && orderedNodes.length > 1 && orderedNodes.length <= 100) {
      try {
        if (typeof container.startViewTransition === 'function') {
          container.startViewTransition(applyOrder);
        } else if (typeof document.startViewTransition === 'function') {
          document.startViewTransition(applyOrder);
        } else {
          applyOrder();
        }
      } catch {
        applyOrder();
      }
    } else {
      applyOrder();
    }

    if (statusEl && statusMessage) {
      statusEl.textContent = statusMessage;
    }
  }

  function installDialogLightDismissFallback() {
    if ('closedBy' in HTMLDialogElement.prototype) return;
    const isOutside = (e, dialog) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    for (const dialog of document.querySelectorAll('dialog[closedby="any"]')) {
      let pressedOutside = false;
      dialog.addEventListener('pointerdown', (e) => {
        pressedOutside = isOutside(e, dialog);
      });
      dialog.addEventListener('pointerup', (e) => {
        if (pressedOutside && isOutside(e, dialog) && dialog.open) {
          dialog.close();
        }
      });
    }
  }

  function createToastManager(regionEl, liveRegionEl) {
    let seq = 0;

    function announce(message) {
      if (typeof document.ariaNotify === 'function') {
        document.ariaNotify(message);
        return;
      }
      if (liveRegionEl) {
        liveRegionEl.textContent = '';
        requestAnimationFrame(() => {
          liveRegionEl.textContent = message;
        });
      }
    }

    function show(message, tone = 'info', durationMs = 4500) {
      if (!regionEl || !message) return;

      if (document.querySelector('dialog[open]')) {
        announce(message);
        return;
      }

      seq += 1;
      const id = `dj-toast-${seq}`;
      const toast = document.createElement('div');
      toast.id = id;
      toast.setAttribute('popover', 'manual');
      toast.className = `toast toast--${tone}`;

      const text = document.createElement('span');
      text.className = 'toast-text';
      text.textContent = message;

      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'toast-close';
      closeBtn.setAttribute('aria-label', 'Dismiss notification');
      closeBtn.setAttribute('popovertarget', id);
      closeBtn.setAttribute('popovertargetaction', 'hide');
      closeBtn.appendChild(createSvgIcon('close'));

      toast.append(text, closeBtn);
      regionEl.appendChild(toast);

      const dismiss = () => {
        if (!toast.isConnected) return;
        try {
          if (typeof toast.hidePopover === 'function') toast.hidePopover();
        } catch {
          // ignore
        }
        toast.classList.remove(':popover-open');
        setTimeout(() => toast.remove(), 260);
      };

      let timer = null;
      const schedule = () => {
        if (durationMs <= 0) return;
        clearTimeout(timer);
        timer = setTimeout(() => {
          if (toast.contains(document.activeElement) || toast.matches(':hover')) {
            schedule();
            return;
          }
          dismiss();
        }, durationMs);
      };

      closeBtn.addEventListener('click', (e) => {
        e.preventDefault();
        clearTimeout(timer);
        dismiss();
      });

      toast.addEventListener('mouseenter', () => clearTimeout(timer));
      toast.addEventListener('mouseleave', schedule);
      toast.addEventListener('focusin', () => clearTimeout(timer));
      toast.addEventListener('focusout', schedule);

      if (typeof toast.showPopover === 'function') {
        try {
          toast.showPopover();
        } catch {
          toast.classList.add(':popover-open');
        }
      } else {
        toast.classList.add(':popover-open');
      }

      const existing = regionEl.querySelectorAll('.toast');
      if (existing.length > 4) existing[0].remove();

      announce(message);
      schedule();
    }

    return { show };
  }

  function bindImeSafeEnterSubmit(inputEl, formEl) {
    if (!inputEl || !formEl) return;
    inputEl.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        if (event.isComposing || event.keyCode === 229) return;
        formEl.requestSubmit();
      }
    });
  }

  function statusBadgeMeta(result) {
    switch (result.status) {
      case 'ready':
        return { label: 'Verified · Ready', cls: 'result-badge--ready' };
      case 'already_queued':
      case 'now_playing':
        return { label: 'Already in the queue', cls: 'result-badge--info' };
      case 'too_long':
        return { label: 'Too long', cls: 'result-badge--blocked' };
      case 'too_short':
        return { label: 'Too short', cls: 'result-badge--blocked' };
      case 'live_stream':
        return { label: 'Live stream blocked', cls: 'result-badge--blocked' };
      case 'recently_played':
        return { label: 'Played recently', cls: 'result-badge--info' };
      default:
        return { label: 'Unavailable', cls: 'result-badge--blocked' };
    }
  }

  function detentClassForTrack(track, index) {
    if (index === 0) return 'detent--hot';
    if (track.isMine) return 'detent--pos';
    return '';
  }

  function renderResultRow(result, onAdd, busyVideoId) {
    const li = document.createElement('li');
    li.className = 'result-row';

    const img = document.createElement('img');
    img.className = 'result-thumb';
    img.src = result.thumbnail || '';
    img.alt = '';
    img.loading = 'lazy';
    img.decoding = 'async';

    const meta = document.createElement('div');
    meta.className = 'result-meta';

    const title = document.createElement('div');
    title.className = 'result-title';
    title.textContent = result.title;

    const sub = document.createElement('div');
    sub.className = 'result-sub';
    sub.textContent = result.durationSec > 0
      ? `${result.author} · ${formatDuration(result.durationSec)}`
      : result.author;

    const badgeInfo = statusBadgeMeta(result);
    const badge = document.createElement('span');
    badge.className = `result-badge ${badgeInfo.cls}`;
    badge.textContent = result.reason && !result.allowed ? result.reason : badgeInfo.label;

    meta.append(title, sub, badge);

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = result.allowed ? 'btn btn-teal btn-add-track' : 'btn btn-paper btn-add-track';
    btn.disabled = !result.allowed || busyVideoId === result.videoId;

    if (busyVideoId === result.videoId) {
      btn.textContent = 'Adding…';
    } else if (result.allowed) {
      btn.append(createSvgIcon('plus'), document.createTextNode('Add'));
    } else {
      btn.textContent = badgeInfo.label;
    }

    btn.addEventListener('click', () => onAdd(result, btn));

    li.append(img, meta, btn);
    return li;
  }

  window.BBQ = {
    formatDuration,
    createSvgIcon,
    reorderNodes,
    installDialogLightDismissFallback,
    createToastManager,
    bindImeSafeEnterSubmit,
    renderResultRow,
    detentClassForTrack,
  };
})();
