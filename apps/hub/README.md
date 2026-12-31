# @hi-harness/hub

**English** · [简体中文](README.zh-CN.md)

This Node.js 22+ service relays encrypted requests and sync events between paired clients and a Runtime. The host initiates the connection. Only the host can issue pairing invitations.

## Choose where HTTPS ends

| Deployment                                      | Where the certificate and private key go                                 | HH_HUB_RELAY_URL in Runtime                           |
| ----------------------------------------------- | ------------------------------------------------------------------------ | ----------------------------------------------------- |
| Hub serves HTTPS/WSS itself                     | Pass both PEM files to the Hub process                                   | `https://hub.example.com:8443`                        |
| An HTTPS reverse proxy runs on the same machine | Configure both files on the proxy. Hub listens on loopback over HTTP/WS. | `https://hub.example.com` if the proxy listens on 443 |

Replace the example domain, ports and paths with your own. Use the public origin in the Runtime configuration. Omit `/admin`, API paths and the static Web client URL.

## 1. Set two separate tokens

The CLI requires both environment variables. Set `HH_HUB_RELAY_TOKEN` to a managed Host Token or the original, unrestricted `HUB_HOST_TOKEN`. Reserve `HUB_ADMIN_TOKEN` for the operator at `/admin`. Keep both out of client links and Web builds.

For a temporary shell with OpenSSL, generate independent values once.

```sh
export HUB_HOST_TOKEN="$(openssl rand -hex 32)"
export HUB_ADMIN_TOKEN="$(openssl rand -hex 32)"
```

For a persistent deployment, set these in your service's secret store and reuse them on restart. Running the commands again changes both tokens. The CLI also accepts `--host-token` and `--admin-token`, which may expose values in process listings.

### Issue individual Host Tokens

Sign in at `/admin/tokens` with the Admin Token. Choose **生成 Host Token**, enter an optional note, set the Runtime limit (1–1000, default 1) and optionally choose an expiry in local time. Copy the secret when it appears. Share the Hub URL and Host Token with the user. On the desktop, open **Settings → Multi-device** and click **Configure** next to **Remote relay (Hub)**. Enter both values and click **Save and enable**. Once connected, choose **Add new device → Remote (Hub)**. Use the one-time pairing code on the phone.

The first WebSocket connection binds the supplied Host ID. Offline hosts keep their slots. The limit counts distinct IDs. Disable or expiry disconnects the affected hosts but retains their bindings for reactivation or renewal. Unbinding frees a slot and prevents that ID from reconnecting with the same token. Revocation is permanent and releases all bindings. The server's original Host Token remains unrestricted and separate. Keep it private.

Set `HUB_DATA_DIR` for persistence across restarts. The private `host-tokens.sqlite` file stores hashes, notes, limits, timestamps and Host IDs. Without a data directory the grants exist only in memory.

## 2A. Serve HTTPS and WSS directly

Use a certificate valid for the public hostname. Replace the paths with files readable by the service account. Keep the private key private to that account.

```sh
pnpm hub:start \
  --host 0.0.0.0 --port 8443 \
  --cert /etc/hi-harness/tls/fullchain.pem \
  --key /etc/hi-harness/tls/privkey.pem \
  --data-dir ./hub-data --log-retention 1d
```

- `--cert` reads the server certificate followed by the intermediate certificates in PEM format. `--key` reads its matching PEM private key. Both arguments take file paths.
- Alternatively, set `HUB_TLS_CERT` and `HUB_TLS_KEY` to those paths and omit both flags. A flag overrides its corresponding environment variable. Supplying just one file prevents startup.
- Expect `HTTPS/WSS` in the startup log. Hub reads the files at startup. Restart it after renewing the certificate.

In a second terminal, check the public address with certificate verification enabled.

```sh
curl -fsS https://hub.example.com:8443/healthz
```

## 2B. Serve HTTPS through a reverse proxy

If your proxy already handles the public certificate, start the backend on the same machine without TLS options.

```sh
unset HUB_TLS_CERT HUB_TLS_KEY
pnpm hub:start \
  --host 127.0.0.1 --port 8787 \
  --data-dir ./hub-data --log-retention 1d
```

Point the proxy at `http://127.0.0.1:8787`. Preserve paths, query strings and authorization headers. Forward WebSocket upgrades for `/v1/relay/host` and `/v1/relay/stream`, and POST and OPTIONS requests for `/v1/relay/rpc`. Allow 40 MiB request bodies and WebSocket frames. Avoid logging query strings, credentials and bodies. The backend log should show `HTTP/WS`.

For per-client rate limits, set `HUB_TRUST_LOOPBACK_PROXY=1` only if the proxy connects from `127.0.0.1` and overwrites `X-Real-IP` with the client address for both HTTP and WebSocket requests. In Nginx, use `proxy_set_header X-Real-IP $remote_addr;`. Hub ignores this header by default.

```sh
curl -fsS http://127.0.0.1:8787/healthz
curl -fsS https://hub.example.com/healthz
```

## 3. Verify the connection

Check /healthz for HTTP 200. Start the Runtime with HH_HUB_RELAY_URL and HH_HUB_RELAY_TOKEN. Confirm its connection at /admin/analysis and open a conversation on a paired device.

- **Certificate error** — Check the hostname, intermediate chain, key match and file permissions on the component serving HTTPS.
- **HTTP 401 during registration** — Check the host token and proxy forwarding. The admin token cannot register a host.
- **Health succeeds but sync fails** — Check both WebSocket upgrade paths. A successful HTTP health check only verifies HTTP.

## CLI reference

| Flag              | Environment variable | Meaning                                                                                                 |
| ----------------- | -------------------- | ------------------------------------------------------------------------------------------------------- |
| `--host`          | `HUB_HOST`           | Bind address. The default `0.0.0.0` listens on all IPv4 interfaces.                                     |
| `--port`          | `HUB_PORT`           | Local listener port, default `8787`. TLS depends on the two files, regardless of the port.              |
| `--force-relay`   | `HUB_FORCE_RELAY`    | Set to `1` to require relaying for Hub connections. By default compatible peers may negotiate P2P.      |
| `--data-dir`      | `HUB_DATA_DIR`       | Private, writable directory for `hourly-analytics.json`, `recent-events.json` and `host-tokens.sqlite`. |
| `--log-retention` | `HUB_LOG_RETENTION`  | Keep up to 5,000 recent events for a positive duration such as `6h` or `7d`. Default is `1d`.           |
| `--log-hours`     | `HUB_LOG_HOURS`      | Numeric hour fallback when no retention duration is set.                                                |
| `--stats-file`    | `HUB_STATS_FILE`     | Overrides the hourly file path. Without a data directory, recent events stay in memory.                 |

Hourly UTC totals have no automatic expiry. Without a data directory or stats file, statistics stay in memory. The relay records routing IDs, byte counts and unverified device hints. It does not persist raw IP addresses or User-Agent strings. Device nicknames and message contents stay encrypted.

## Peer connections

The Hub handles HTTPS/WSS relay traffic, encrypted signaling and path policy. It needs no UDP listener. After authentication, clients can use the relay immediately while peers exchange WebRTC candidates in the background using Trickle ICE. Once the data channel opens, new requests and sync traffic move to it. Failed negotiation or a lost channel leaves the relay available. Clients never automatically replay interrupted writes.

In the desktop Hub **Advanced settings**, enter a standard STUN hostname, IPv4 or IPv6 address. The UDP port defaults to 3478 and only applies when a host is set. With a blank host and Cloudflare off, peers try local candidates only. The Runtime shares these settings with paired devices over encrypted signaling.

**Also use Cloudflare STUN** adds `stun:stun.cloudflare.com:3478` with or without a custom server. It defaults to off and resets when the Hub origin changes. STUN servers see public IP addresses and ports. They receive no Hub credentials or application data.

## Admin dashboard and analysis

The Hub policy applies to connections negotiated through this Hub. To disable peer negotiation, start the CLI with `HUB_FORCE_RELAY=1` or pass `forceRelay: true` to `startHubRelayServer`. Restart the service after a change. Compatible Runtimes receive the policy on registration and enforce it before probing. A Runtime that receives no policy from an older Hub keeps using the relay.

The dashboard shows counts of current connections reported by Runtimes. In **查询分析**, filter by Host or device to see each connection, including separate tabs on one device. A P2P route shows UDP or TCP when known. Other states distinguish probing, forced relay, fallback after a failed or interrupted P2P connection, and unsupported peers. Unreported routes are unknown and excluded. An open Hub control stream still counts toward online devices while data travels over P2P. Traffic totals only cover relayed RPC and stream bytes, including control traffic.

Open `/admin` for live connections, process counters and a global trend. The dashboard and analysis page follow the browser’s system time zone. Choose 6 or 12 hourly buckets (default 12), including the current partial hour. Select a metric to change the chart. The window counts each Host and device ID once. Host activity includes connections and disconnections. Online devices count distinct valid IDs with open streams. Process counters reset on restart.

Use **查询分析** at `/admin/analysis` to enter a complete Host ID, device ID or both. **查看全部** restores the global analysis, online Host management and latest 100 devices. The hourly table covers 24 hours, 7 days or 30 days. Recent events have their own retention period. Forward all three admin pages and the admin API through the reverse proxy. The pages share the admin token in memory during navigation. Reloading requires signing in again.

Existing statistics files remain readable. New hours record per-Host totals and per-device usage on each Host. Older hourly totals still count globally and by device. Their Host membership does not establish which device used which Host. Host breakdowns include only confirmed activity, even during the upgrade hour. The dashboard flags gaps and never assigns past usage from the last Host. Existing recent events retain their recorded routes.

## API and library

- The Admin Bearer token authorizes `GET /api/host-tokens` (list) and `POST /api/host-tokens` (create, returns the full token once). Use `PATCH /api/host-tokens/:id` to change `note`, `maxHosts`, `expiresAt` (Unix milliseconds or `null`) or `disabled`. Use `POST /api/host-tokens/:id/unbind` with `{"hostId":"…"}` or `POST /api/host-tokens/:id/revoke`.

- `GET /v1/relay/host-status?hostId=...` returns the host ID and availability to Web clients.
- `GET /api/stats`, `POST /api/hosts/:id/disconnect` and all analytics endpoints require the admin Bearer token. Stats include `forceRelay`, `summary.pathCounts` and up to 100 live `paths`. `/api/stats?view=summary` omits the Host, device and path lists. `/api/stats?view=paths` returns `pathCounts` and `paths`, filtered by optional `hostId` and `deviceId`.
- A Host opting in with `pathVersion=1` on `/v1/relay/host` receives `path_policy` with a boolean `forceRelay`. It sends `path_state` with a `connectionId` and `deviceId` (16–64 hexadecimal characters each) and a `state` of `probing`, `udp`, `tcp`, `p2p`, `forced`, `fallback`, `unsupported` or `closed`. Report changes immediately and refresh every 30 seconds. Hub keeps up to 1,024 reports per Host socket in memory, removing them on close, disconnect or after 90 seconds without a refresh. Keep addresses, candidates and session descriptions out of these reports.
- Analytics accepts optional `hostId` and `deviceId` filters (exact match, 16–64 hexadecimal characters). Supplying both selects their intersection.
- `GET /api/analytics/hourly?hours=24` includes bidirectional RPC and stream bytes, window `totals` and `incompleteHours` for unavailable Host attribution. For a device alone, only the Host count is affected.
- `GET /api/analytics/recent?hours=24&limit=200` returns retained events, newest first. RPC event bytes measure incoming requests only.
- `GET /api/analytics/summary?days=7` returns a heatmap, daily and seven-day activity, and D1/D7 retention. The optional `timeZone` parameter accepts an IANA time zone such as `Asia/Shanghai` and defaults to UTC. Each stored hour belongs to the local date and hour of its start. Repeated hours during a clock change share one heatmap cell. Retention counts activity on the exact target calendar day in that zone, including today once it starts. Empty cohorts return null. With a Host filter, first activity and return both use confirmed activity on that Host. Otherwise they span all Hosts. `incomplete` flags missing attribution in the activity window or heatmap cells. `legacyCohort` indicates earlier unallocated Host history that may affect retention.

```js
import { startHubRelayServer } from '@hi-harness/hub';

const relay = await startHubRelayServer({
  host: '127.0.0.1',
  port: 8787,
  hostToken: process.env.HUB_HOST_TOKEN,
  adminToken: process.env.HUB_ADMIN_TOKEN,
});
// Later, await relay.close().
```

The library generates temporary credentials for omitted tokens. From the repository root, run `pnpm --filter @hi-harness/hub test`.
