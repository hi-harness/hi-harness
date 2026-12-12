export function mount(container, context) {
  const isZh = String(context?.locale ?? 'zh-CN')
    .toLowerCase()
    .startsWith('zh');
  const t = (zh, en) => (isZh ? zh : en);

  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = new URL('./style.css', import.meta.url).href;
  container.appendChild(link);

  const root = document.createElement('div');
  root.className = 'hc-root';
  container.appendChild(root);

  let disposed = false;
  let initializedForm = false;
  let state = {
    connected: false,
    hubState: 'disconnected',
    lastError: null,
    relayUrl: null,
    clientAppUrl: null,
    hostId: null,
    settings: { relayUrl: '', clientAppUrl: '', hostName: '' },
    devices: [],
    blocked: [],
  };
  let relayUrl = '';
  let hostToken = '';
  let clientAppUrl = '';
  let hostName = '';
  let editing = null;
  let pair = null;
  let qrVisible = false;
  let pairingAccount = 'loading';
  const canUpgrade = typeof context.openGuestUpgrade === 'function';
  const guestHint = canUpgrade
    ? t(
        '访客无法生成配对码。请先注册或登录正式账号。',
        'Guests cannot create pairing codes. Register or sign in first.',
      )
    : t(
        '访客无法生成配对码。请前往「设置 → 多端连接 → 注册或登录账号」，完成后再回来生成二维码。',
        'Guests cannot create a pairing code. Go to Settings → Multi-device → Sign in or create account, then return to generate a QR code.',
      );
  const hostHint = t(
    '当前桌面端没有主机管理权限。请在管理此 Runtime 的桌面端操作。',
    'Host authorization is required. Use the desktop that manages this Runtime.',
  );
  function accessHint() {
    if (pairingAccount === 'guest') return guestHint;
    if (pairingAccount === 'eligible' && !state.connected)
      return t(
        '请核对当前账号的配置并连接 Hub，再生成配对码。',
        'Check the settings for this account and connect to Hub before creating a pairing code.',
      );
    if (pairingAccount === 'owner_required')
      return t('请使用账号所有者身份配对。', 'Only the account owner can pair devices.');
    if (pairingAccount === 'unavailable')
      return t(
        '无法确认配对资格。请检查 Runtime 版本并刷新状态。',
        'Pairing eligibility is unavailable. Check the Runtime version and refresh.',
      );
    return '';
  }
  let errorMsg = '';
  let noticeMsg = '';
  let copiedHint = '';
  let pollTimer = null;

  const req = (m, p, b) => context.client.request(m, p, b);

  function esc(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function linkField(kind, label, value) {
    return `<label for="hc-link-${kind}">${label}</label>
      <div class="hc-link">
        <input id="hc-link-${kind}" readonly value="${esc(value)}" />
        <button id="hc-copy-${kind}" class="hc-btn">${copiedHint === kind ? t('已复制', 'Copied') : t('复制', 'Copy')}</button>
      </div>`;
  }

  function syncPolling() {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    if (!disposed && state.connected) {
      pollTimer = setTimeout(() => {
        if (!disposed) void refresh({ quiet: true });
      }, 2000);
    }
  }

  async function refresh({ quiet = false } = {}) {
    try {
      const res = await req('GET', '/status');
      if (!disposed && res?.ok) {
        const next = res.pairingAccount ?? 'unavailable';
        const changed = pairingAccount !== next;
        pairingAccount = next;
        if (changed) {
          pair = null;
          qrVisible = false;
        }
        if (
          !changed &&
          quiet &&
          (JSON.stringify(state) === JSON.stringify(res.status) ||
            root.querySelector('[data-edit]'))
        )
          return syncPolling();
        state = res.status;
        if (!initializedForm && state.settings) {
          relayUrl = state.settings.relayUrl || '';
          clientAppUrl = state.settings.clientAppUrl || '';
          hostName = state.settings.hostName || '';
          initializedForm = true;
        }
        if (!quiet) errorMsg = '';
      }
    } catch (err) {
      if (!quiet) errorMsg = err?.message ?? t('无法读取 Hub 状态', 'Failed to load Hub status');
    }
    syncPolling();
    if (!disposed) render();
  }

  function statusBadgeLabel(hubState) {
    if (hubState === 'connected') return t('已连接', 'Connected');
    if (hubState === 'connecting') return t('连接中…', 'Connecting…');
    if (hubState === 'reconnecting') return t('重连中…', 'Reconnecting…');
    return t('未连接', 'Disconnected');
  }

  function render() {
    if (disposed) return;
    const isOk = state.hubState === 'connected';
    const isBusy = state.hubState === 'connecting' || state.hubState === 'reconnecting';
    const pillClass = isOk ? 'on' : isBusy ? 'warn' : '';
    const diagnosticError = state.connected && !isOk ? state.lastError : '';

    root.innerHTML = `
      <div class="hc-hdr">
        <div>
          <h2>${t('公网 Hub 接入', 'Hub Relay Connector')}</h2>
          <p class="hc-sub">${t('零知识 E2EE 出站隧道 · 内网免公网 IP', 'Zero-Knowledge Outbound E2EE Tunnel')} · Host: <code>${esc(state.hostId ?? '—')}</code></p>
        </div>
        <span class="hc-pill ${pillClass}">${statusBadgeLabel(state.hubState)}</span>
      </div>

      ${errorMsg ? `<div class="hc-card hc-err" role="alert">${esc(errorMsg === 'forbidden' ? hostHint : errorMsg)}</div>` : ''}
      ${noticeMsg ? `<div class="hc-card" style="background:#f0fdf4;color:#166534;border-color:#bbf7d0;">${esc(noticeMsg)}</div>` : ''}

      ${
        diagnosticError
          ? `<div class="hc-card hc-err">
              <strong>${t('连接异常', 'Connection Error')}</strong>
              <div>${esc(diagnosticError)}</div>
              <div class="hc-hint">${t('请检查：1) 公网 Hub 端口是否已放行；2) Host 注册凭证是否正确；3) HTTPS 证书是否受信任。', 'Check: 1) Hub port reachability; 2) Host Auth Token matches --host-token on Hub; 3) Valid TLS cert if using HTTPS.')}</div>
            </div>`
          : ''
      }

      ${
        !state.connected
          ? `<div class="hc-card">
              <div class="hc-field">
                <label>${t('本机显示名称（仅写入二维码供手机区分多台电脑，不向 Hub 暴露）', 'Host Display Name (only embedded in QR for client display; never sent to Hub)')}</label>
                <input id="hc-host-name" type="text" autocomplete="off" placeholder="My MacBook" value="${esc(hostName)}" />
              </div>
              <div class="hc-field">
                <label>${t('Hub Relay 地址（必填）', 'Hub Relay URL (required)')}</label>
                <input id="hc-url" type="text" autocomplete="off" placeholder="https://hub.example.com:8787" value="${esc(relayUrl)}" />
              </div>
              <div class="hc-field">
                <label>${t('Host 注册凭证', 'Host Auth Token (--host-token, prevents unauthorized Hosts)')}</label>
                <input id="hc-host-tok" class="hc-secret" type="password" autocomplete="off" spellcheck="false" placeholder="${state.hasHostToken ? t('已本地安全保存（留空沿用，输入新值可覆盖）', 'Saved locally (leave blank to reuse, or enter new token)') : t('粘贴 Hub 的 Host 注册凭证', 'Paste the Hub host token')}" value="${esc(hostToken)}" />
                <div class="hc-hint">${t('仅用于本机 Runtime 向 Hub 注册，绝不会写入手机配对二维码。', 'Used only by this Host to register with Hub. Never embedded in pairing QR.')}</div>
              </div>
              <div class="hc-field">
                <label>${t('独立移动端页面 URL（可选，用于生成扫码直达链接）', 'Standalone Client Web URL (optional, for 1-click QR)')}</label>
                <input id="hc-cli" type="text" autocomplete="off" placeholder="https://m.example.com:8792" value="${esc(clientAppUrl)}" />
                <div class="hc-hint">${t('登录后可生成 3 分钟内有效的一次性配对二维码。', 'Sign in to generate a single-use QR code valid for three minutes.')}</div>
              </div>
            </div>`
          : `<div class="hc-card">
              <div class="hc-kv"><span>${t('本机名称', 'Host Name')}</span><strong>${esc(state.hostName || '—')}</strong></div>
              <div class="hc-kv"><span>${t('目标 Hub', 'Hub Relay')}</span><code>${esc(state.relayUrl)}</code></div>
              ${state.clientAppUrl ? `<div class="hc-kv"><span>${t('移动端页面', 'Client Web')}</span><code>${esc(state.clientAppUrl)}</code></div>` : ''}
              <div class="hc-kv"><span>${t('安全隔离', 'Auth Isolation')}</span><span>${t('Host Token 已隔离，二维码仅含 E2EE 配对码', 'Host Token isolated; QR contains only E2EE invite')}</span></div>
            </div>`
      }

      ${accessHint() ? `<p class="hc-hint" role="status">${esc(accessHint())}</p>` : ''}
      <div class="hc-actions">
        <button id="hc-toggle" class="hc-btn primary">${state.connected ? t('断开 Hub', 'Disconnect') : t('连接 Hub', 'Connect to Hub')}</button>
        ${pairingAccount === 'guest' && canUpgrade ? `<button id="hc-upgrade" type="button" class="hc-btn">${t('注册或登录正式账号', 'Register or sign in')}</button>` : ''}
        <button id="hc-pair" class="hc-btn" ${state.connected && pairingAccount === 'eligible' ? '' : 'disabled'}>${pair && qrVisible ? t('收起二维码', 'Hide QR') : t('显示配对二维码', 'Show Pairing QR')}</button>
        <button id="hc-refresh" class="hc-btn">${t('刷新状态', 'Refresh')}</button>
      </div>

      ${
        pair && qrVisible
          ? `<div class="hc-card hc-qr">
              <img src="${pair.qrDataUrl}" width="256" height="256" alt="Hub Pairing QR" />
              <div style="flex:1;min-width:210px;">
                <div class="hc-hint" style="margin-top:0;margin-bottom:8px;">${t('每次更换二维码，旧码立即失效；单码 3 分钟有效且仅限使用一次。', 'Rotating immediately invalidates prior QR; each code is single-use for 3 min.')}</div>
                ${linkField('native', t('应用配对链接', 'App pairing link'), pair.pairingUri)}
                ${pair.pairUrl ? linkField('web', t('网页配对链接', 'Web pairing link'), pair.pairUrl) : ''}
                <div class="hc-actions" style="margin-top:10px;margin-bottom:0;">
                  <button id="hc-rotate-qr" class="hc-btn">${t('更换二维码', 'Rotate QR')}</button>
                  <button id="hc-hide-qr" class="hc-btn">${t('收起', 'Hide')}</button>
                  <button id="hc-revoke-qr" class="hc-btn danger">${t('作废并收起', 'Invalidate & Hide')}</button>
                </div>
              </div>
            </div>`
          : pair && !qrVisible
            ? `<div class="hc-card" style="display:flex;justify-content:space-between;align-items:center;gap:10px;">
                <span class="hc-sub" style="margin:0;">${t('配对二维码已隐藏（防旁观）。可随时重新展开、更换或作废。', 'Pairing QR is hidden. Expand, rotate, or invalidate anytime.')}</span>
                <div style="display:flex;gap:6px;">
                  <button id="hc-expand-qr" class="hc-btn">${t('展开二维码', 'Show QR')}</button>
                  <button id="hc-revoke-qr" class="hc-btn danger">${t('作废', 'Invalidate')}</button>
                </div>
              </div>`
            : ''
      }

      <h3>${t('已配对设备', 'Paired Devices')} (${state.devices.length})</h3>
      ${
        state.devices.length === 0
          ? `<p class="hc-sub">${t('暂无已配对设备。', 'No paired devices.')}</p>`
          : state.devices
              .map(
                (d) => `<div class="hc-row">
                  <div class="hc-device"><strong>${esc(d.alias || d.deviceName)}</strong> ${d.deviceModel ? `<span class="hc-pill">${esc(d.deviceModel)}</span>` : ''}<br><span class="hc-sub"><code>${esc(d.deviceId)}</code> · ${d.online ? t('在线', 'Online') : t('离线', 'Offline')}</span></div>
                  ${editing === d.deviceId ? `<form data-edit="${esc(d.deviceId)}"><input maxlength="64" value="${esc(d.alias)}" placeholder="${esc(d.deviceName)}" aria-label="${t('设备别名', 'Device alias')}" /><button class="hc-btn">${t('保存', 'Save')}</button><button type="button" data-cancel class="hc-btn">${t('取消', 'Cancel')}</button></form>` : `<button class="hc-btn" data-rename="${esc(d.deviceId)}">${t('改名', 'Rename')}</button>`}
                  <button class="hc-btn danger" data-revoke="${esc(d.deviceId)}">${t('撤销', 'Revoke')}</button>
                </div>`,
              )
              .join('')
      }

      ${
        (state.blocked?.length ?? 0) > 0
          ? `<h3 style="margin-top:16px;">${t('异常拦截 IP', 'Blocked IPs')} (${state.blocked.length})</h3>
             ${state.blocked
               .map(
                 (b) => `<div class="hc-row">
                   <div><code>${esc(b.ip)}</code> <span class="hc-sub">${t('失败', 'Failures')}: ${b.failures} · ${t('解封时间', 'Until')}: ${esc(b.blockedUntil)}</span></div>
                   <button class="hc-btn" data-unblock="${esc(b.ip)}">${t('移出黑名单', 'Unblock')}</button>
                 </div>`,
               )
               .join('')}`
          : ''
      }
    `;

    root
      .querySelector('#hc-host-name')
      ?.addEventListener('input', (e) => (hostName = e.target.value));
    root.querySelector('#hc-url')?.addEventListener('input', (e) => (relayUrl = e.target.value));
    root
      .querySelector('#hc-host-tok')
      ?.addEventListener('input', (e) => (hostToken = e.target.value));
    root
      .querySelector('#hc-cli')
      ?.addEventListener('input', (e) => (clientAppUrl = e.target.value));
    root.querySelector('#hc-upgrade')?.addEventListener('click', () => {
      if (!disposed && pairingAccount === 'guest') context.openGuestUpgrade();
    });
    root.querySelector('#hc-refresh')?.addEventListener('click', () => void refresh());
    for (const kind of ['native', 'web']) {
      root.querySelector('#hc-copy-' + kind)?.addEventListener('click', async () => {
        const input = root.querySelector('#hc-link-' + kind);
        try {
          await navigator.clipboard.writeText(input.value);
          copiedHint = kind;
          render();
          setTimeout(() => {
            copiedHint = '';
            if (!disposed) render();
          }, 1800);
        } catch {
          input.focus();
          input.select();
        }
      });
    }
    root.querySelector('#hc-toggle')?.addEventListener('click', async () => {
      try {
        errorMsg = '';
        editing = null;
        const res = state.connected
          ? await req('POST', '/disconnect', {})
          : await req('POST', '/connect', { relayUrl, hostToken, clientAppUrl, hostName });
        if (res?.ok) state = res.status;
        else if (res?.message) errorMsg = res.message;
        if (state.connected) hostToken = '';
        if (!state.connected) {
          pair = null;
          qrVisible = false;
        }
      } catch (err) {
        errorMsg = err?.message ?? t('操作失败', 'Action failed');
      }
      syncPolling();
      render();
      // Give outbound WS ~400ms to connect or fail immediately, then pull fresh state
      if (state.connected) {
        setTimeout(() => {
          if (!disposed) void refresh({ quiet: true });
        }, 450);
      }
    });
    async function issueFreshQr() {
      if (pairingAccount !== 'eligible') return;
      pair = null;
      qrVisible = false;
      try {
        errorMsg = '';
        noticeMsg = '';
        const res = await req('POST', '/pair-invite', {});
        if (res?.ok) {
          pair = res;
          qrVisible = true;
          state = res.status;
          noticeMsg = t(
            '已生成新二维码（上一张二维码已立即失效）',
            'New QR generated (previous QR invalidated immediately)',
          );
        } else if (res?.message) {
          errorMsg = res.message;
        }
      } catch (err) {
        errorMsg =
          err?.message === 'forbidden'
            ? accessHint() || hostHint
            : err?.message === 'unauthenticated'
              ? t('登录已过期，请重新登录。', 'Your session expired. Sign in again.')
              : t(
                  '生成配对码失败，请刷新状态后重试。',
                  'Could not create a pairing code. Refresh and try again.',
                );
      }
      render();
    }

    root.querySelector('#hc-pair')?.addEventListener('click', () => {
      if (pair && qrVisible) {
        qrVisible = false;
        render();
        return;
      }
      if (pair && !qrVisible) {
        qrVisible = true;
        render();
        return;
      }
      void issueFreshQr();
    });

    root.querySelector('#hc-expand-qr')?.addEventListener('click', () => {
      qrVisible = true;
      render();
    });

    root.querySelector('#hc-hide-qr')?.addEventListener('click', () => {
      qrVisible = false;
      render();
    });

    root.querySelector('#hc-rotate-qr')?.addEventListener('click', () => void issueFreshQr());

    root.querySelector('#hc-revoke-qr')?.addEventListener('click', async () => {
      try {
        errorMsg = '';
        const res = await req('POST', '/pair-clear', {});
        if (res?.ok) state = res.status;
        pair = null;
        qrVisible = false;
        noticeMsg = t('当前二维码已立即作废并隐藏', 'Current pairing QR invalidated and hidden');
      } catch (err) {
        errorMsg = err?.message ?? t('作废失败', 'Failed to invalidate QR');
      }
      render();
    });
    root.querySelectorAll('[data-rename]').forEach((b) =>
      b.addEventListener('click', () => {
        editing = b.dataset.rename;
        render();
        root.querySelector('[data-edit] input')?.focus();
      }),
    );
    root.querySelector('[data-cancel]')?.addEventListener('click', () => {
      editing = null;
      render();
    });
    root.querySelector('[data-edit]')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const form = e.currentTarget;
      try {
        const res = await req('POST', '/rename-device', {
          deviceId: form.dataset.edit,
          alias: form.querySelector('input').value,
        });
        if (!res?.ok) throw new Error(res?.message || 'Rename failed');
        state = res.status;
        errorMsg = '';
      } catch (error) {
        errorMsg = error.message;
      }
      editing = null;
      render();
    });
    root.querySelectorAll('[data-revoke]').forEach((b) =>
      b.addEventListener('click', async () => {
        const res = await req('POST', '/revoke', { deviceId: b.getAttribute('data-revoke') });
        if (res?.ok) state = res.status;
        render();
      }),
    );
    root.querySelectorAll('[data-unblock]').forEach((b) =>
      b.addEventListener('click', async () => {
        const res = await req('POST', '/unblock', { ip: b.getAttribute('data-unblock') });
        if (res?.ok) state = res.status;
        render();
      }),
    );
  }

  render();
  void refresh();

  return {
    unmount() {
      disposed = true;
      if (pollTimer) clearTimeout(pollTimer);
      root.remove();
      link.remove();
    },
  };
}
