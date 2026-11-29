// Healthcheck controls for the Bedrock Server Manager (issue #23).
//
// This script is injected into index.html by server.js and runs after the main inline script,
// so it can use its globals: state, API_BASE, fetchServers, showLoading, hideLoading and Swal.
// The main UI re-renders with innerHTML, so a MutationObserver puts the elements back after each render.
(function () {
  'use strict';

  const HEALTH_VIEWS = {
    healthy:   { dot: 'bg-green-500',  text: 'text-green-300',  label: 'Healthy' },
    unhealthy: { dot: 'bg-red-500',    text: 'text-red-300',    label: 'Unhealthy' },
    starting:  { dot: 'bg-yellow-500', text: 'text-yellow-300', label: 'Starting' },
    none:      { dot: 'bg-gray-500',   text: 'text-gray-400',   label: 'No data' }
  };
  const STOPPED_VIEW = { dot: 'bg-gray-500', text: 'text-gray-400', label: '-' };
  const DISABLED_VIEW = { dot: 'bg-gray-500', text: 'text-gray-400', label: 'Disabled' };

  function esc(value) {
    return String(value === undefined || value === null ? '' : value).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }

  function currentServer() {
    try {
      return state.servers.find((s) => s.id === state.selectedServer) || null;
    } catch (e) {
      return null;
    }
  }

  function healthView(server) {
    if (!server || server.status !== 'running') return STOPPED_VIEW;
    if (server.healthMode === 'disabled') return DISABLED_VIEW;
    return HEALTH_VIEWS[server.health] || HEALTH_VIEWS.none;
  }

  // ---------- elements injected into the page ----------
  function inject() {
    const server = currentServer();
    if (!server) return;
    const view = healthView(server);
    const sig = view.label + '|' + view.dot;

    // Header button, next to the port button
    const portBtn = document.querySelector('button[onclick="changeServerPort()"]');
    if (portBtn) {
      let btn = document.getElementById('hc-btn');
      if (!btn) {
        btn = document.createElement('button');
        btn.id = 'hc-btn';
        btn.type = 'button';
        btn.className = 'px-2 py-0.5 text-xs rounded-lg flex items-center gap-1.5 bg-gray-700 hover:bg-gray-600';
        btn.title = 'Docker healthcheck: click to configure';
        btn.addEventListener('click', editHealthcheck);
        portBtn.insertAdjacentElement('afterend', btn);
      }
      if (btn.dataset.sig !== sig) {
        btn.dataset.sig = sig;
        btn.innerHTML =
          '<span class="text-gray-400">Health</span>' +
          '<span class="inline-block w-2 h-2 rounded-full ' + view.dot + '"></span>' +
          '<span class="font-semibold ' + view.text + '">' + esc(view.label) + '</span>';
      }
    }

    // Dashboard row in the "Server Stats" card
    const heading = Array.from(document.querySelectorAll('h3')).find((h) => h.textContent.includes('Server Stats'));
    const list = heading && heading.parentElement ? heading.parentElement.querySelector('.space-y-2') : null;
    if (list) {
      let row = document.getElementById('hc-row');
      if (!row) {
        row = document.createElement('div');
        row.id = 'hc-row';
        row.className = 'flex justify-between text-sm';
        list.appendChild(row);
      }
      if (row.dataset.sig !== sig) {
        row.dataset.sig = sig;
        row.innerHTML =
          '<span class="text-gray-400">Health</span>' +
          '<span class="font-mono flex items-center gap-1.5">' +
          '<span class="inline-block w-2 h-2 rounded-full ' + view.dot + '"></span>' +
          '<span class="' + view.text + '">' + esc(view.label) + '</span></span>';
      }
    }
  }

  let scheduled = false;
  function schedule() {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      try {
        inject();
      } catch (e) {
        console.warn('healthcheck-ui:', e);
      }
    });
  }

  // ---------- settings dialog ----------
  async function editHealthcheck() {
    const server = currentServer();
    if (!server) return;
    const serverId = state.selectedServer;
    const url = `${API_BASE}/servers/${encodeURIComponent(serverId)}/healthcheck`;

    let cfg;
    try {
      showLoading();
      const res = await fetch(url);
      cfg = await res.json();
      hideLoading();
      if (!res.ok) throw new Error(cfg.error || 'Failed to load healthcheck');
    } catch (err) {
      hideLoading();
      Swal.fire({ title: 'Error', text: 'Failed to load healthcheck: ' + err.message, icon: 'error', confirmButtonColor: '#10b981' });
      return;
    }

    const view = server.status === 'running' ? (cfg.mode === 'disabled' ? DISABLED_VIEW : (HEALTH_VIEWS[cfg.health] || HEALTH_VIEWS.none)) : STOPPED_VIEW;
    const lastOutput = cfg.lastOutput ? String(cfg.lastOutput).trim().slice(0, 300) : '';
    const radio = (value, title, desc) => `
      <label class="flex items-start gap-2 p-2 bg-gray-700 rounded-lg cursor-pointer">
        <input type="radio" name="hc-mode" value="${value}" ${cfg.mode === value ? 'checked' : ''} class="mt-1">
        <span>
          <span class="block text-sm text-white">${title}</span>
          <span class="block text-xs text-gray-400">${desc}</span>
        </span>
      </label>`;
    const num = (id, label, value, min, max) => `
      <div>
        <label class="block text-xs text-gray-400 mb-1">${label}</label>
        <input id="${id}" type="number" min="${min}" max="${max}" value="${esc(value)}"
          class="w-full px-2 py-1 bg-gray-700 border border-gray-600 rounded-lg focus:outline-none focus:ring-2 focus:ring-green-500 text-white text-sm">
      </div>`;

    const result = await Swal.fire({
      title: 'Healthcheck',
      width: 560,
      html: `
        <div class="text-left">
          <div class="text-sm text-gray-300 mb-3">
            Status: <span class="font-semibold ${view.text}">${esc(view.label)}</span>
            ${lastOutput ? `<div class="text-xs text-gray-500 font-mono mt-1 break-all">${esc(lastOutput)}</div>` : ''}
          </div>
          ${cfg.outdated ? `<div class="text-xs text-yellow-400 mb-3">⚠️ This container still runs a different healthcheck (for example the image default, which fails with NetherNet). Save to recreate it with the settings below.</div>` : ''}
          <div class="space-y-2 mb-3">
            ${radio('auto', 'Auto (recommended)', 'Works with NetherNet and RakNet: checks the NetherNet HTTP endpoint, then falls back to mc-monitor.')}
            ${radio('custom', 'Custom command', 'Runs a shell command inside the container. Exit code 0 means healthy.')}
            ${radio('disabled', 'Disabled', 'No healthcheck. Docker will not report healthy/unhealthy.')}
          </div>
          <label class="block text-xs text-gray-400 mb-1">Command (custom mode)</label>
          <textarea id="hc-test" rows="3" class="w-full px-2 py-1 mb-3 bg-gray-700 border border-gray-600 rounded-lg focus:outline-none focus:ring-2 focus:ring-green-500 text-white text-xs font-mono">${esc(cfg.test || cfg.defaultTest)}</textarea>
          <div class="grid grid-cols-2 gap-2">
            ${num('hc-interval', 'Interval (s)', cfg.interval, cfg.limits.interval[0], cfg.limits.interval[1])}
            ${num('hc-timeout', 'Timeout (s)', cfg.timeout, cfg.limits.timeout[0], cfg.limits.timeout[1])}
            ${num('hc-retries', 'Retries', cfg.retries, cfg.limits.retries[0], cfg.limits.retries[1])}
            ${num('hc-start', 'Start period (s)', cfg.startPeriod, cfg.limits.startPeriod[0], cfg.limits.startPeriod[1])}
          </div>
          <div class="text-xs text-yellow-400 mt-3">⚠️ Saving recreates the container. A running server will be restarted.</div>
        </div>
      `,
      showCancelButton: true,
      showDenyButton: true,
      confirmButtonText: 'Save & Recreate',
      denyButtonText: 'Reset to Auto',
      confirmButtonColor: '#10b981',
      denyButtonColor: '#6b7280',
      cancelButtonColor: '#6b7280',
      didOpen: () => {
        const sync = () => {
          const mode = document.querySelector('input[name="hc-mode"]:checked').value;
          document.getElementById('hc-test').disabled = mode !== 'custom';
          ['hc-interval', 'hc-timeout', 'hc-retries', 'hc-start'].forEach((id) => {
            document.getElementById(id).disabled = mode === 'disabled';
          });
        };
        document.querySelectorAll('input[name="hc-mode"]').forEach((r) => r.addEventListener('change', sync));
        sync();
      },
      preConfirm: () => {
        const mode = document.querySelector('input[name="hc-mode"]:checked').value;
        const read = (id) => parseInt(document.getElementById(id).value, 10);
        const payload = {
          mode,
          test: document.getElementById('hc-test').value.trim(),
          interval: read('hc-interval'),
          timeout: read('hc-timeout'),
          retries: read('hc-retries'),
          startPeriod: read('hc-start')
        };
        if (mode === 'custom' && !payload.test) {
          Swal.showValidationMessage('Enter a command for custom mode');
          return false;
        }
        if (mode !== 'disabled') {
          for (const [key, label] of [['interval', 'Interval'], ['timeout', 'Timeout'], ['retries', 'Retries'], ['startPeriod', 'Start period']]) {
            const [min, max] = cfg.limits[key];
            if (!Number.isInteger(payload[key]) || payload[key] < min || payload[key] > max) {
              Swal.showValidationMessage(`${label} must be between ${min} and ${max}`);
              return false;
            }
          }
          if (payload.timeout >= payload.interval) {
            Swal.showValidationMessage('Timeout must be smaller than the interval');
            return false;
          }
        }
        return payload;
      }
    });

    let payload;
    if (result.isConfirmed) {
      payload = result.value;
    } else if (result.isDenied) {
      payload = Object.assign({ mode: 'auto' }, cfg.defaults);
    } else {
      return;
    }

    try {
      showLoading();
      const res = await fetch(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || 'Failed to update healthcheck');
      await fetchServers();
      hideLoading();
      Swal.fire({
        title: 'Success',
        html: `✅ Healthcheck set to <b>${esc(body.mode)}</b>.<br><br>${body.restarted ? 'The server was restarted.' : 'The server is stopped and will use the new healthcheck when started.'}`,
        icon: 'success',
        confirmButtonColor: '#10b981'
      });
    } catch (err) {
      hideLoading();
      Swal.fire({ title: 'Error', text: 'Failed to update healthcheck: ' + err.message, icon: 'error', confirmButtonColor: '#10b981' });
    }
  }

  window.editHealthcheck = editHealthcheck;

  new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true });
  schedule();
})();
