# Remote access with Hub or Self-Hosted Direct

**English** · [简体中文](README.zh-CN.md)

Use **Hub** when both ends can reach a relay but clients cannot reach the Runtime directly. Use **Direct** when clients can reach the Runtime over HTTPS. Both paths support end-to-end encryption between the device and the Runtime.

| Connection | Runtime entry point | Pair on the client |
| --- | --- | --- |
| Hub over HTTPS/WSS | Built-in Hub or [Hub Relay Connector](plugin/README.md) | iOS, Android or [Web](../apps/web/README.md) with a `hhpair://` invitation |
| Direct E2EE over HTTPS/WSS | Built-in HTTPS or [Self-Hosted Direct](direct-plugin/README.md) | iOS, Android or Web with a `hhpair://` invitation |
| Existing mobile Direct TLS | Built-in multi-device access | [Mobile](../apps/mobile/README.md) with a `hhpair://` invitation |

## Built-in access and connector upgrades

A standalone Runtime can provide both routes. Configure `HH_HUB_RELAY_URL` and `HH_HUB_RELAY_TOKEN` for outbound Hub access. For Direct, enable HTTPS and call `createPairing({ transport: 'direct-e2ee' })` from a host-authorized device client. Use `createHubPairing()` for Hub. Existing Phase 1 Direct TLS devices keep their credentials.

For the optional connectors, use matching development builds of Desktop, Runtime and the 0.3.0-dev.0 connectors. Earlier development builds used different host keys or session credentials. Use a separate test data directory and pair test devices again. Host registration uses an Authorization header. Update the relay and host together.

1. Disconnect and disable both legacy connectors on every host before upgrading. The 0.1.x plugins could read local Desktop credentials. Stop any old Runtime processes that still serve them.
2. Update Desktop and Runtime together. Replace each installed connector with the matching build before enabling it. An upgrade on just one side is insufficient. The updated Runtime blocks legacy connector activation.
3. Sign in to a registered or external account on the Desktop that owns the host. Guests cannot issue invitations even when the connector is running. Choose **Register or sign in** on the connector page to open the same Desktop dialog as **Settings → Multi-device**. Cancel to stay on the page. Transferring local data is optional. After signing in, Desktop returns to the connector and checks access for the current account. Install or enable the connector for that account and reconnect if prompted. If host authorization is missing, use the desktop that manages this Runtime. Check the saved settings, reconnect and generate a new QR for **each** device. Legacy transport trust does not create a device grant.
4. Verify the account and main conversation. Revoke access from the connector or Desktop multi-device settings. Revocation closes live sync and blocks reconnection. After logout or session expiry, scan a fresh invitation.

Both connectors share the Runtime host key. A matching Hub connector reuses the existing connection. Different Hub settings conflict while it is running. Runtime enforces the same account eligibility, grants, sessions and revocation for built-in Hub and both plugins. Only one invitation is valid per account across all transports, including Direct TLS. Switching accounts does not transfer paired devices. Platform labels are for display only. For legacy clients without a platform field, the fixed names `iPhone` and `Android Device` indicate iOS and Android. Other names display as Web.

## 1. Run a Hub relay

For Self-Hosted Direct, skip to section 2. For Hub, use Node.js 22 or later. Provision two distinct random secrets through the service environment. Keep them across restarts.

| Environment variable | Where to use it |
| --- | --- |
| `HUB_HOST_TOKEN` | Host registration in the Desktop connector |
| `HUB_ADMIN_TOKEN` | Operator access to `/admin` and `/admin/analysis` |

See the [relay deployment guide](service/README.md) for token setup, flags and troubleshooting. Choose one of the following commands.

### Hub serves HTTPS directly

Supply the server certificate chain, including intermediate certificates, and its matching private key. Replace the sample paths with the actual file paths.

```sh
npx -y @justfeng/hi-harness-hub-service@0.1.1 \
  --host 0.0.0.0 --port 8443 \
  --cert /etc/hi-harness/tls/fullchain.pem \
  --key /etc/hi-harness/tls/privkey.pem \
  --data-dir ./hub-data --log-retention 1d
```

Expect `HTTPS/WSS` in the startup log. Replace `hub.example.com` with a hostname covered by the certificate and run `curl -fsS https://hub.example.com:8443/healthz`. Enter `https://hub.example.com:8443` in Desktop.

### A reverse proxy on the same machine serves HTTPS

Configure the certificate and key on the proxy. Bind Hub to loopback.

```sh
unset HUB_TLS_CERT HUB_TLS_KEY
npx -y @justfeng/hi-harness-hub-service@0.1.1 \
  --host 127.0.0.1 --port 8787 \
  --data-dir ./hub-data --log-retention 1d
```

Forward to `http://127.0.0.1:8787`. Preserve paths, query strings and authorization headers. Enable WebSocket upgrades and allow 40 MiB bodies and frames. Check `/healthz` locally and through the public origin. For a public listener on port 443, enter `https://hub.example.com` in Desktop.

Open `/admin` for live connections and a global trend over 12 or 6 UTC hours. Use `/admin/analysis` to query a full host ID, device ID or both. Choose **查看全部** to manage online hosts. The page flags older statistics that cannot be attributed to a host.

The relay sees routing IDs, timing, traffic volumes and unverified User-Agent hints. Requests, messages, files and device nicknames travel inside the encrypted channel. The retention setting applies to recent events. Hourly aggregates persist separately. Keep both service tokens out of client configuration and pairing links.

## 2. Connect a Desktop host

If you choose the plugin workflow, install and enable the matching package in the Runtime plugin manager.

- **Hub** — Install the matching development build of `@justfeng/hi-harness-hub-plugin`. Open **Hub Relay Connector**, enter the relay's public HTTPS origin and the host token, then choose **Connect to Hub**. Wait for **Connected**. If registration returns HTTP 401, check the host token against the relay's environment.
- **Self-Hosted Direct** — Install the matching development build of `@justfeng/hi-harness-direct-plugin`. Open **Self-Hosted Direct**, enter the HTTPS origin clients reach (for example `https://direct.example.com`) and choose the local listener address and port (default `7444`). Choose one of the following modes, then select **Start Service**.
  - **HTTPS** — Generate a local CA and server certificate, paste a PEM certificate chain and matching private key, or provide file paths on the Runtime host.
  - **HTTP behind a TLS proxy** — For a proxy on the same machine, bind to `127.0.0.1:7444`. Serve HTTPS at the external origin. Follow the [Direct forwarding table](direct-plugin/README.md) to preserve paths, query strings and the WebSocket upgrade.

Built-in Hub and Hub Connector use `transport: "hub"` with `relayUrl`. Direct uses `transport: "direct-e2ee"` with `directUrl` and no relay. Mixed, untagged E2EE and expired invitations are rejected. Native Direct TLS keeps its original ticket and pin or CA validation.

**Check certificate trust before pairing.** Use a certificate trusted by the client and valid for the external hostname. For a local CA, compare its SHA-256 fingerprint with Desktop before installing and trusting it on the client. Scanning a QR code cannot establish certificate trust.

For a QR code that opens a browser, set the optional client Web URL before connecting. Enter the full trusted HTTPS deployment URL, ending directory paths with a slash. The Web client and relay have different URLs.

## 3. Pair and verify

1. Select **Show Pairing QR**. Each invitation is single-use and expires in three minutes. Rotating it invalidates the previous invitation. Keep links and screenshots private.
2. For either connector on iOS, scan the QR code, choose a QR image from Photos or open the native link. For Web, open the Web QR link or paste the invitation into the connection page.
3. Confirm that the host lists the device. Open a conversation and check that a new message arrives on both ends. **Revoke** on the host terminates the device's access. Removing a browser profile only clears the local copy.

Direct includes a public-key pin for the app with locally generated or self-signed certificates. Browsers still require a trusted certificate chain.

## Deploy the static Web client

From the repository root, use Node.js 22.19+ and pnpm 10.

```sh
cd apps/web
pnpm install --frozen-lockfile
pnpm build
```

Publish the **contents** of `dist/`, including `assets/`, on a dedicated trusted HTTPS origin. Use a browser with WebCrypto, Ed25519, X25519 and IndexedDB support. See the [Web guide](../apps/web/README.md) for storage and pairing details.

## Components for contributors

- [Secure transport](../packages/secure-transport/src/index.ts) verifies key possession and encrypts requests and sync. Runtime Identity manages pairing and grants. The sole [Hub relay](service/server.mjs) also provides the operator UI and analytics.
- [Runtime Hub access](../apps/runtime-service/src/bootstrap/hub-access.ts) connects automatically on startup when configured. Choose **Pair via built-in Hub** in multi-device settings. It uses a restricted loopback Gateway. Embedders can supply `HH_HUB_RELAY_URL` and `HH_HUB_RELAY_TOKEN`.
- The standalone packages under `hub/` and `apps/web/` have independent lockfiles. Run `pnpm typecheck` at the root, then `npm ci && npm test` inside each service or plugin directory. In `apps/web/`, run `pnpm typecheck && pnpm test` after installation. At the repository root, run `pnpm check` and `pnpm mobile:check`.
