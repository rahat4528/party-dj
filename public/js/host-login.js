/* Party DJ — Host PIN gate (/host before unlock) */
(function () {
  'use strict';

  const form = document.getElementById('unlock-form');
  const input = document.getElementById('host-pin-input');
  const btn = document.getElementById('unlock-btn');
  const status = document.getElementById('unlock-status');
  const statusText = document.getElementById('unlock-status-text');

  function showError(msg) {
    statusText.textContent = msg;
    status.hidden = false;
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const pin = input.value.trim();
    if (!pin) {
      showError('Enter your host PIN first.');
      input.focus();
      return;
    }

    btn.disabled = true;
    btn.textContent = 'Checking...';
    status.hidden = true;

    try {
      const res = await fetch('/api/host/unlock', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-host-pin': pin,
        },
        body: JSON.stringify({ pin }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        showError(data.error || 'Wrong PIN. Try again.');
        input.select();
        return;
      }
      window.location.replace('/host');
    } catch {
      showError("Couldn't connect. Check your internet and try again.");
    } finally {
      btn.disabled = false;
      btn.textContent = 'Open host screen';
    }
  });
})();
