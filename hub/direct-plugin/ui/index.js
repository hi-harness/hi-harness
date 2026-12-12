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
  root.className = 'dl-root';
  container.appendChild(root);

  let disposed = false;
  let initializedForm = false;
  let state = {
    connected: false,
    mode: 'https',
    settings: {
      mode: 'https',
      origin: '',
      bindHost: '0.0.0.0',
      port: 7444,
      clientAppUrl: '',
      hostName: '',
      tlsSource: 'local',
      certPath: '',
      keyPath: '',
    },
    lanOrigins: [],
    certInfo: null,
    devices: [],
    blocked: [],
  };
  let form = {
    hostName: '',
    mode: 'https',
    origin: '',
    bindHost: '0.0.0.0',
    port: 7444,
    clientAppUrl: '',
    tlsSource: 'local',
    certPath: '',
    keyPath: '',
    certPem: '',
    keyPem: '',
  };
  let tlsPanel = 'none'; // 'none' | 'import' | 'paths'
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
        '请核对当前账号的配置并启动服务，再生成配对码。',
        'Check the settings for this account and start the service before creating a pairing code.',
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

  function syncFormFromState() {
    if (!state.settings) return;
    form = {
      ...form,
      hostName: state.settings.hostName ?? '',
      mode: state.settings.mode === 'http' ? 'http' : 'https',
      origin: state.settings.origin ?? '',
      bindHost: state.settings.bindHost ?? '0.0.0.0',
      port: state.settings.port ?? 7444,
      clientAppUrl: state.settings.clientAppUrl ?? '',
      tlsSource: state.settings.tlsSource ?? 'local',
      certPath: state.settings.certPath ?? '',
      keyPath: state.settings.keyPath ?? '',
    };
  }

  function configPayload(overrides = {}) {
    return {
      hostName: form.hostName,
      mode: form.mode,
      origin: form.origin.trim(),
      bindHost: form.bindHost.trim() || '0.0.0.0',
      port: Number(form.port === '' ? 7444 : form.port),
      clientAppUrl: form.clientAppUrl.trim(),
      tlsSource: form.tlsSource,
      certPath: form.certPath.trim(),
      keyPath: form.keyPath.trim(),
      ...overrides,
    };
  }

  function linkField(kind, label, value) {
    return `<label for="dl-link-${kind}">${label}</label>
      <div class="dl-link">
        <input id="dl-link-${kind}" readonly value="${esc(value)}" />
        <button id="dl-copy-${kind}" type="button" class="dl-btn">${copiedHint === kind ? t('已复制', 'Copied') : t('复制', 'Copy')}</button>
      </div>`;
  }

  function certSourceLabel(certInfo) {
    if (!certInfo) return '';
    if (certInfo.source === 'paths') return t('本地 PEM 路径', 'PEM File Paths');
    if (certInfo.source === 'imported') return t('已导入 PEM', 'Imported PEM');
    return t('本机 CA 签发', 'Local CA');
  }

  function isUserEditingForm() {
    const activeEl = document.activeElement;
    return Boolean(
      activeEl &&
        root.contains(activeEl) &&
        ['INPUT', 'TEXTAREA', 'SELECT'].includes(activeEl.tagName),
    );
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
            root.querySelector('[data-edit]') ||
            isUserEditingForm())
        )
          return syncPolling();
        state = res.status;
        if (!initializedForm && state.settings) {
          syncFormFromState();
          initializedForm = true;
        }
        if (!quiet) errorMsg = '';
      }
    } catch (err) {
      if (!quiet)
        errorMsg = err?.message ?? t('无法读取自部署状态', 'Failed to load direct status');
    }
    syncPolling();
    if (!disposed) render();
  }

  function render() {
    if (disposed) return;
    const lanChips = (state.lanOrigins ?? [])
      .map((u) => {
        const p = Number(form.port);
        const withPort = Number.isInteger(p) && p > 0 && p !== 443 ? `${u}:${p}` : u;
        return `<button type="button" class="dl-chip" data-origin="${esc(withPort)}">${esc(withPort)}</button>`;
      })
      .join('');
    const cert = state.certInfo;

    root.innerHTML = `
      <div class="dl-hdr">
        <div>
          <h2>${t('自部署直连', 'Self-Hosted Direct')}</h2>
          <p class="dl-sub">${form.mode === 'http' ? 'HTTP (Proxy) · WS' : 'HTTPS · WSS'} · E2EE · Host: <code>${esc(state.hostId ?? '—')}</code></p>
        </div>
        <span class="dl-pill ${state.connected ? 'on' : ''}">${state.connected ? t('运行中', 'Running') : t('已停止', 'Stopped')}</span>
      </div>

      ${errorMsg ? `<div class="dl-card dl-err">${esc(errorMsg === 'forbidden' ? hostHint : errorMsg)}</div>` : ''}
      ${noticeMsg ? `<div class="dl-card dl-ok">${esc(noticeMsg)}</div>` : ''}

      ${accessHint() ? `<p class="dl-hint" role="status">${esc(accessHint())}</p>` : ''}
      <div class="dl-actions">
        <button id="dl-toggle" type="button" class="dl-btn primary">${state.connected ? t('停止服务', 'Stop Service') : t('启动服务', 'Start Service')}</button>
        ${pairingAccount === 'guest' && canUpgrade ? `<button id="dl-upgrade" type="button" class="dl-btn">${t('注册或登录正式账号', 'Register or sign in')}</button>` : ''}
        <button id="dl-pair" type="button" class="dl-btn" ${state.connected && pairingAccount === 'eligible' ? '' : 'disabled'}>${pair && qrVisible ? t('收起二维码', 'Hide QR') : t('显示配对二维码', 'Show Pairing QR')}</button>
        <button id="dl-refresh" type="button" class="dl-btn">${t('刷新状态', 'Refresh')}</button>
      </div>

      ${
        state.connected
          ? `<div class="dl-card">
              <div class="dl-kv"><span>${t('本机名称', 'Host Name')}</span><strong>${esc(state.hostName || '—')}</strong></div>
              <div class="dl-kv"><span>${t('对外访问地址', 'Public URL')}</span><code>${esc(state.directUrl)}</code></div>
              <p class="dl-hint">${t('客户端通过 HTTPS 直接连接此地址。使用本机证书时，App 会校验公钥指纹，浏览器仍需信任证书链。', 'Clients connect directly over HTTPS. The app pins the public key for local certificates. Browsers still require a trusted chain.')}</p>
              <div class="dl-kv"><span>${t('本机监听地址', 'Local Listen')}</span><code>${esc(state.listenAddress)}</code></div>
              ${
                state.mode === 'http'
                  ? `<p class="dl-hint">${t('反代需原样转发 /v1/e2ee/rpc 和 /healthz。为 /v1/e2ee/stream 启用 WebSocket 升级并保留查询参数。', 'Forward /v1/e2ee/rpc and /healthz unchanged. Enable WebSocket upgrades on /v1/e2ee/stream. Preserve query parameters.')}</p>`
                  : state.hasLocalCa && state.caUrl
                    ? `<div class="dl-divider">
                        ${linkField('ca', t('本机根证书（请先核对下方指纹，再在客户端系统中安装并信任）', 'Local CA certificate (verify the fingerprint below before installing and trusting it on the client)'), state.caUrl)}
                        <p class="dl-hint" style="overflow-wrap:anywhere">CA SHA-256 · ${esc(state.caFingerprint)}</p>
                        ${state.spkiFingerprintSha256 ? `<p class="dl-hint" style="overflow-wrap:anywhere">SPKI · <code>${esc(state.spkiFingerprintSha256)}</code></p>` : ''}
                      </div>`
                    : cert
                      ? `<div class="dl-divider">
                          <div class="dl-kv"><span>${t('证书来源', 'Certificate')}</span><span class="dl-pill">${esc(certSourceLabel(cert))}</span></div>
                          <p class="dl-hint" style="overflow-wrap:anywhere">SHA-256 · ${esc(cert.fingerprint256)}</p>
                        </div>`
                      : ''
              }
            </div>`
          : ''
      }

      ${
        pair && qrVisible
          ? `<div class="dl-card dl-qr">
              <img src="${pair.qrDataUrl}" width="240" height="240" alt="Self-Hosted Direct Pairing QR" />
              <div style="flex:1;min-width:210px;">
                <div class="dl-hint">${t('二维码 3 分钟内有效，仅可使用一次。换码后旧码立即失效。', 'The QR code is valid for three minutes and one use. Rotating it invalidates the previous code.')}</div>
                ${linkField('native', t('应用配对链接', 'App pairing link'), pair.pairingUri)}
                ${pair.pairUrl ? linkField('web', t('网页配对链接', 'Web pairing link'), pair.pairUrl) : ''}
                <div class="dl-actions" style="margin-top:10px;margin-bottom:0;">
                  <button id="dl-rotate-qr" type="button" class="dl-btn">${t('更换二维码', 'Rotate QR')}</button>
                  <button id="dl-hide-qr" type="button" class="dl-btn">${t('收起', 'Hide')}</button>
                  <button id="dl-revoke-qr" type="button" class="dl-btn danger">${t('作废并收起', 'Invalidate & Hide')}</button>
                </div>
              </div>
            </div>`
          : pair && !qrVisible
            ? `<div class="dl-card" style="display:flex;justify-content:space-between;align-items:center;gap:10px;">
                <span class="dl-sub" style="margin:0;">${t('配对二维码已隐藏（防旁观）。可随时重新展开、更换或作废。', 'Pairing QR is hidden. Expand, rotate, or invalidate anytime.')}</span>
                <div style="display:flex;gap:6px;">
                  <button id="dl-expand-qr" type="button" class="dl-btn">${t('展开二维码', 'Show QR')}</button>
                  <button id="dl-revoke-qr" type="button" class="dl-btn danger">${t('作废', 'Invalidate')}</button>
                </div>
              </div>`
            : ''
      }

      <div class="dl-card">
        <h3>${t('对外域名、反代与监听设置', 'Public Domain, Proxy & Listener')}</h3>
        <div class="dl-field">
          <label for="dl-host-name">${t('本机名称', 'Host Name')}</label>
          <input id="dl-host-name" maxlength="64" value="${esc(form.hostName)}" />
        </div>
        <div class="dl-field">
          <label for="dl-origin">${t('独立对外域名 / URL（用于生成配对码与证书 SAN）', 'External Domain / Public URL (used in QR & cert SAN)')}</label>
          <input id="dl-origin" type="text" autocomplete="off" placeholder="https://your.domain:8443" value="${esc(form.origin)}" />
          ${lanChips ? `<div class="dl-chips"><span class="dl-hint" style="margin:0;">${t('本机地址快捷填入：', 'Detected addresses:')}</span>${lanChips}</div>` : ''}
          <div class="dl-hint">${t('公网自部署请填写对外可访问的 HTTPS 域名（如 https://host.example.com 或带端口）；HTTPS 直出时可留空，HTTP 反代时必填。', 'Enter the public HTTPS origin clients reach (e.g. https://host.example.com or with a port); required for an HTTP listener.')}</div>
        </div>
        <div class="dl-grid3">
          <div>
            <label for="dl-mode">${t('协议模式', 'Protocol Mode')}</label>
            <select id="dl-mode">
              <option value="https" ${form.mode === 'https' ? 'selected' : ''}>${t('HTTPS（本机直出 TLS）', 'HTTPS (Direct TLS)')}</option>
              <option value="http" ${form.mode === 'http' ? 'selected' : ''}>${t('HTTP（前端反代 / 隧道终结 TLS）', 'HTTP (Behind TLS Proxy)')}</option>
            </select>
          </div>
          <div>
            <label for="dl-bind">${t('监听地址', 'Listen Host')}</label>
            <input id="dl-bind" value="${esc(form.bindHost)}" placeholder="0.0.0.0" />
          </div>
          <div>
            <label for="dl-port">${t('监听端口（0 为随机）', 'Port (0 = auto)')}</label>
            <input type="number" id="dl-port" value="${esc(form.port)}" min="0" max="65535" />
          </div>
        </div>
        <div class="dl-field">
          <label for="dl-cli">${t('网页客户端地址（可选）', 'Static Web Client URL (optional)')}</label>
          <input id="dl-cli" type="text" autocomplete="off" placeholder="https://web.example.com/" value="${esc(form.clientAppUrl)}" />
          <div class="dl-hint">${t('填写独立部署的 HTTPS 静态 Web 客户端地址后，配对二维码将编码网页链接，同时兼容 App 扫码与浏览器直接打开。', 'When set to your trusted HTTPS static Web client URL, the QR encodes the web link and works for both App scanning and browser opening.')}</div>
        </div>
        <div class="dl-actions" style="margin-top:12px;margin-bottom:0;">
          <button id="dl-save" type="button" class="dl-btn primary">${state.connected ? t('保存并应用配置', 'Save & Apply') : t('保存配置', 'Save Settings')}</button>
        </div>
      </div>

      ${
        form.mode === 'https'
          ? `<div class="dl-card">
              <h3>${t('HTTPS 证书管理', 'HTTPS Certificate')}</h3>
              ${
                cert
                  ? `<div class="dl-kv"><span>${t('当前证书', 'Active Cert')}</span><span class="dl-pill ${cert.hostMatches ? 'on' : 'warn'}">${esc(certSourceLabel(cert))} · ${cert.hostMatches ? t('域名匹配', 'Host matches') : t('域名不匹配', 'Host mismatch')}</span></div>
                     <p class="dl-hint" style="overflow-wrap:anywhere">SAN · <code>${esc(cert.san || cert.subject)}</code> · ${t('有效期至', 'Valid until')} ${esc(new Date(cert.validTo).toLocaleDateString())}</p>
                     <p class="dl-hint" style="overflow-wrap:anywhere">Issuer · ${esc(cert.issuer)}</p>`
                  : `<p class="dl-hint" style="margin-top:0;">${t('尚未生成或导入证书。启动 HTTPS 服务时将自动按当前域名生成本机证书，或先在下方手动生成 / 导入自有 PEM 证书。', 'No certificate saved yet. Starting HTTPS auto-generates a local cert for your domain, or generate / import your own PEM certificate below.')}</p>`
              }
              <div class="dl-actions" style="margin-top:10px;margin-bottom:0;">
                <button id="dl-gen-cert" type="button" class="dl-btn">${t('按当前域名生成本机证书', 'Generate Cert for Domain')}</button>
                <button id="dl-toggle-import" type="button" class="dl-btn">${tlsPanel === 'import' ? t('收起 PEM 导入', 'Hide PEM Import') : t('导入自有 PEM 证书', 'Import Custom PEM')}</button>
                <button id="dl-toggle-paths" type="button" class="dl-btn">${tlsPanel === 'paths' ? t('收起路径配置', 'Hide File Paths') : t('使用本地 PEM 文件路径', 'Use Local PEM Paths')}</button>
              </div>

              ${
                tlsPanel === 'import'
                  ? `<div class="dl-divider">
                      <div class="dl-field">
                        <label for="dl-cert-pem">${t('证书 PEM (cert.pem / fullchain.pem)', 'Certificate PEM (cert.pem / fullchain.pem)')}</label>
                        <textarea id="dl-cert-pem" rows="4" spellcheck="false" autocomplete="off" placeholder="-----BEGIN CERTIFICATE-----">${esc(form.certPem)}</textarea>
                      </div>
                      <div class="dl-field">
                        <label for="dl-key-pem">${t('私钥 PEM (privkey.pem)', 'Private Key PEM (privkey.pem)')}</label>
                        <textarea id="dl-key-pem" class="dl-secret" rows="4" spellcheck="false" autocomplete="off" placeholder="-----BEGIN PRIVATE KEY-----">${esc(form.keyPem)}</textarea>
                      </div>
                      <button id="dl-import-pem" type="button" class="dl-btn primary">${t('验证并导入证书', 'Validate & Import PEM')}</button>
                    </div>`
                  : ''
              }

              ${
                tlsPanel === 'paths'
                  ? `<div class="dl-divider">
                      <div class="dl-field">
                        <label for="dl-cert-path">${t('证书文件路径 (fullchain.pem)', 'Certificate File Path (fullchain.pem)')}</label>
                        <input id="dl-cert-path" type="text" placeholder="/etc/letsencrypt/live/your.domain/fullchain.pem" value="${esc(form.certPath)}" />
                      </div>
                      <div class="dl-field">
                        <label for="dl-key-path">${t('私钥文件路径 (privkey.pem)', 'Private Key File Path (privkey.pem)')}</label>
                        <input id="dl-key-path" type="text" placeholder="/etc/letsencrypt/live/your.domain/privkey.pem" value="${esc(form.keyPath)}" />
                      </div>
                      <button id="dl-apply-paths" type="button" class="dl-btn primary">${t('验证并应用路径', 'Validate & Use Paths')}</button>
                    </div>`
                  : ''
              }
            </div>`
          : ''
      }

      <h3>${t('已配对设备', 'Paired Devices')} (${state.devices.length})</h3>
      ${
        state.devices.length === 0
          ? `<p class="dl-sub">${t('暂无已配对设备。', 'No paired devices.')}</p>`
          : state.devices
              .map(
                (d) => `<div class="dl-row">
                  <div class="dl-device"><strong>${esc(d.alias || d.deviceName)}</strong> ${d.deviceModel ? `<span class="dl-pill">${esc(d.deviceModel)}</span>` : ''}<br><span class="dl-sub"><code>${esc(d.deviceId)}</code> · ${d.online ? t('在线', 'Online') : t('离线', 'Offline')}</span></div>
                  ${editing === d.deviceId ? `<form data-edit="${esc(d.deviceId)}"><input maxlength="64" value="${esc(d.alias)}" placeholder="${esc(d.deviceName)}" aria-label="${t('设备别名', 'Device alias')}" /><button class="dl-btn">${t('保存', 'Save')}</button><button type="button" data-cancel class="dl-btn">${t('取消', 'Cancel')}</button></form>` : `<button type="button" class="dl-btn" data-rename="${esc(d.deviceId)}">${t('改名', 'Rename')}</button>`}
                  <button type="button" class="dl-btn danger" data-revoke="${esc(d.deviceId)}">${t('撤销', 'Revoke')}</button>
                </div>`,
              )
              .join('')
      }

      ${
        (state.blocked?.length ?? 0) > 0
          ? `<h3 style="margin-top:16px;">${t('异常拦截 IP', 'Blocked IPs')} (${state.blocked.length})</h3>
             ${state.blocked
               .map(
                 (b) => `<div class="dl-row">
                   <div><code>${esc(b.ip)}</code> <span class="dl-sub">${t('失败', 'Failures')}: ${b.failures} · ${t('解封时间', 'Until')}: ${esc(b.blockedUntil)}</span></div>
                   <button type="button" class="dl-btn" data-unblock="${esc(b.ip)}">${t('移出黑名单', 'Unblock')}</button>
                 </div>`,
               )
               .join('')}`
          : ''
      }
    `;

    root.querySelector('#dl-host-name')?.addEventListener('input', (e) => {
      form.hostName = e.target.value;
    });
    root.querySelector('#dl-origin')?.addEventListener('input', (e) => {
      form.origin = e.target.value;
    });
    root.querySelector('#dl-mode')?.addEventListener('change', (e) => {
      form.mode = e.target.value === 'http' ? 'http' : 'https';
      render();
    });
    root.querySelector('#dl-bind')?.addEventListener('input', (e) => {
      form.bindHost = e.target.value;
    });
    root.querySelector('#dl-port')?.addEventListener('input', (e) => {
      form.port = e.target.value === '' ? '' : Number(e.target.value);
    });
    root.querySelector('#dl-cli')?.addEventListener('input', (e) => {
      form.clientAppUrl = e.target.value;
    });
    root.querySelector('#dl-cert-pem')?.addEventListener('input', (e) => {
      form.certPem = e.target.value;
    });
    root.querySelector('#dl-key-pem')?.addEventListener('input', (e) => {
      form.keyPem = e.target.value;
    });
    root.querySelector('#dl-cert-path')?.addEventListener('input', (e) => {
      form.certPath = e.target.value;
    });
    root.querySelector('#dl-key-path')?.addEventListener('input', (e) => {
      form.keyPath = e.target.value;
    });

    root.querySelectorAll('.dl-chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        form.origin = chip.getAttribute('data-origin') || '';
        render();
      });
    });

    root.querySelector('#dl-toggle-import')?.addEventListener('click', () => {
      tlsPanel = tlsPanel === 'import' ? 'none' : 'import';
      render();
    });
    root.querySelector('#dl-toggle-paths')?.addEventListener('click', () => {
      tlsPanel = tlsPanel === 'paths' ? 'none' : 'paths';
      render();
    });

    root.querySelector('#dl-upgrade')?.addEventListener('click', () => {
      if (!disposed && pairingAccount === 'guest') context.openGuestUpgrade();
    });
    root.querySelector('#dl-refresh')?.addEventListener('click', () => void refresh());

    for (const kind of ['native', 'web', 'ca']) {
      root.querySelector('#dl-copy-' + kind)?.addEventListener('click', async () => {
        const input = root.querySelector('#dl-link-' + kind);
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

    root.querySelector('#dl-save')?.addEventListener('click', async () => {
      try {
        errorMsg = '';
        noticeMsg = '';
        const res = await req('POST', '/configure', configPayload());
        if (res?.ok) {
          state = res.status;
          syncFormFromState();
          pair = null;
          qrVisible = false;
          noticeMsg = state.connected
            ? t(
                '配置已保存并重新应用到运行中的服务',
                'Settings saved and applied to running service',
              )
            : t('配置已保存', 'Settings saved');
        } else if (res?.message) {
          errorMsg = res.message;
        }
      } catch (err) {
        errorMsg = err?.message ?? t('保存配置失败', 'Failed to save settings');
      }
      syncPolling();
      render();
    });

    root.querySelector('#dl-gen-cert')?.addEventListener('click', async () => {
      try {
        errorMsg = '';
        noticeMsg = '';
        const res = await req('POST', '/tls-generate', configPayload());
        if (res?.ok) {
          state = res.status;
          syncFormFromState();
          pair = null;
          qrVisible = false;
          noticeMsg = t(
            '已按当前域名生成本机 HTTPS 证书',
            'Generated local HTTPS certificate for domain',
          );
        } else if (res?.message) {
          errorMsg = res.message;
        }
      } catch (err) {
        errorMsg = err?.message ?? t('生成证书失败', 'Failed to generate certificate');
      }
      syncPolling();
      render();
    });

    root.querySelector('#dl-import-pem')?.addEventListener('click', async () => {
      try {
        errorMsg = '';
        noticeMsg = '';
        const res = await req('POST', '/tls', {
          certPem: form.certPem,
          keyPem: form.keyPem,
          ...configPayload(),
        });
        if (res?.ok) {
          state = res.status;
          syncFormFromState();
          form.certPem = '';
          form.keyPem = '';
          tlsPanel = 'none';
          pair = null;
          qrVisible = false;
          noticeMsg = t('自有 PEM 证书已验证并保存', 'Custom PEM certificate validated and saved');
        } else if (res?.message) {
          errorMsg = res.message;
        }
      } catch (err) {
        errorMsg = err?.message ?? t('导入证书失败', 'Failed to import certificate');
      }
      syncPolling();
      render();
    });

    root.querySelector('#dl-apply-paths')?.addEventListener('click', async () => {
      try {
        errorMsg = '';
        noticeMsg = '';
        const res = await req(
          'POST',
          '/configure',
          configPayload({ mode: 'https', tlsSource: 'paths' }),
        );
        if (res?.ok) {
          state = res.status;
          syncFormFromState();
          tlsPanel = 'none';
          pair = null;
          qrVisible = false;
          noticeMsg = t('本地 PEM 文件路径已验证并保存', 'Local PEM paths validated and saved');
        } else if (res?.message) {
          errorMsg = res.message;
        }
      } catch (err) {
        errorMsg = err?.message ?? t('验证 PEM 路径失败', 'Failed to validate PEM paths');
      }
      syncPolling();
      render();
    });

    root.querySelector('#dl-toggle')?.addEventListener('click', async () => {
      try {
        errorMsg = '';
        noticeMsg = '';
        editing = null;
        const res = state.connected
          ? await req('POST', '/disconnect', {})
          : await req('POST', '/connect', configPayload());
        if (res?.ok) {
          state = res.status;
          syncFormFromState();
        } else if (res?.message) {
          errorMsg = res.message;
        }
        if (!state.connected) {
          pair = null;
          qrVisible = false;
        }
      } catch (err) {
        errorMsg = err?.message ?? t('操作失败', 'Action failed');
      }
      syncPolling();
      render();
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

    root.querySelector('#dl-pair')?.addEventListener('click', () => {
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

    root.querySelector('#dl-expand-qr')?.addEventListener('click', () => {
      qrVisible = true;
      render();
    });

    root.querySelector('#dl-hide-qr')?.addEventListener('click', () => {
      qrVisible = false;
      render();
    });

    root.querySelector('#dl-rotate-qr')?.addEventListener('click', () => void issueFreshQr());

    root.querySelector('#dl-revoke-qr')?.addEventListener('click', async () => {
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
      const formEl = e.currentTarget;
      try {
        const res = await req('POST', '/rename-device', {
          deviceId: formEl.dataset.edit,
          alias: formEl.querySelector('input').value,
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
