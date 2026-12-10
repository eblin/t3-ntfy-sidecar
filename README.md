# t3-ntfy-sidecar

Sends T3 Code's agent alerts to an [ntfy](https://ntfy.sh) topic, without T3
Connect and without changing the T3 Code server. It connects to the running
server as a read-only client, listens to the same thread stream the sidebar
uses, and publishes when a thread finishes, fails, needs approval, or asks for
input.

An alert is held for 12 seconds. A finished or failed alert is dropped if a T3
Code client had the thread open in that time, so threads you are looking at stay
quiet. An approval or input request alerts whenever it is still unanswered after
the hold, open or not: clients report a thread as viewed while it is merely open
in a background tab, and a missed request leaves the agent stuck.

Requires Node.js 22+ (uses built-in `WebSocket` and `fetch`; zero dependencies).

## Setup

1. Issue a read-only T3 Code session token and store it with restricted permissions:

   ```bash
   mkdir -p ~/.config/t3-ntfy-sidecar && chmod 700 ~/.config/t3-ntfy-sidecar
   t3 auth session issue --scope orchestration:read --ttl 365d \
     --label ntfy-sidecar --token-only > ~/.config/t3-ntfy-sidecar/token
   chmod 600 ~/.config/t3-ntfy-sidecar/token
   ```

2. Create the environment file from `env.example`:

   ```bash
   cp env.example ~/.config/t3-ntfy-sidecar/env
   chmod 600 ~/.config/t3-ntfy-sidecar/env
   ```

   Edit `~/.config/t3-ntfy-sidecar/env` to set `T3_URL`, `T3_TOKEN_FILE` (must
   be an absolute path — neither systemd `EnvironmentFile` nor Node expands `~`),
   `NTFY_URL`, `NTFY_TOPIC`, and `CLICK_BASE_URL`:

   - **ntfy authentication (optional):** If your ntfy server requires auth or
     you use a protected topic on `ntfy.sh`, set `NTFY_TOKEN_FILE` (recommended,
     absolute path with `chmod 600`, takes precedence) or `NTFY_TOKEN` to an
     ntfy access token (`tk_...`).
   - **Native app deep links (recommended):** Set `CLICK_BASE_URL=t3code://`
     (or `t3code-preview://` / `t3code-dev://`) so tapping a notification opens
     the thread directly in the T3 Code mobile or desktop app.
   - **Web app fallback:** Set `CLICK_BASE_URL` to an `http(s)://` URL (or omit
     it to default to `T3_URL`) to open the thread in the browser instead.

3. Install and start the systemd user service:

   ```bash
   mkdir -p ~/.config/systemd/user
   cp t3-ntfy-sidecar.service t3-ntfy-sidecar-watchdog.service t3-ntfy-sidecar-watchdog.timer ~/.config/systemd/user/
   ```

   Edit `~/.config/systemd/user/t3-ntfy-sidecar.service` and
   `~/.config/systemd/user/t3-ntfy-sidecar-watchdog.service` so `ExecStart`
   points to your checkout of `sidecar.mjs` / `watchdog.mjs` (and to your
   absolute `node` binary from `which node` if Node is managed by
   fnm/nvm/mise). Then enable both:

   ```bash
   systemctl --user daemon-reload
   systemctl --user enable --now t3-ntfy-sidecar.service t3-ntfy-sidecar-watchdog.timer
   ```

   You can also run it directly without systemd:

   ```bash
   set -a && source ~/.config/t3-ntfy-sidecar/env && set +a
   node sidecar.mjs
   ```

## Phone / ntfy client

In the ntfy app, subscribe to your configured `NTFY_TOPIC` on `NTFY_URL`.
Tapping a notification opens the thread using `CLICK_BASE_URL`.

## Self-hosting ntfy over Tailscale

If you don't want alert titles or project names passing through public `ntfy.sh`,
you can self-host [ntfy](https://docs.ntfy.sh/install/) bound strictly to your
host's Tailscale IP (`tailscale ip -4`, e.g. `100.64.0.10`):

```yaml
# /etc/ntfy/server.yml
listen-http: "100.64.0.10:8080"
base-url: "http://100.64.0.10:8080"
cache-file: /var/lib/ntfy/cache.db
cache-duration: 12h
behind-proxy: false

# Needed for instant push on iOS: relays an anonymous poll_request (containing
# only a SHA-256 hash of the topic URL, never alert content) through ntfy.sh to
# wake the iOS app via APNs. The app then fetches the real message directly from
# your server over Tailscale.
upstream-base-url: "https://ntfy.sh"
```

Because `listen-http` binds only to the Tailscale address, traffic stays inside
Tailscale's WireGuard tunnel with no LAN or public exposure (and no public
Let's Encrypt certificate logged in Certificate Transparency).

Pair it with `~/.config/t3-ntfy-sidecar/env`:

```dotenv
T3_URL=http://127.0.0.1:3773
T3_TOKEN_FILE=/home/you/.config/t3-ntfy-sidecar/token
NTFY_URL=http://100.64.0.10:8080
NTFY_TOPIC=t3code
CLICK_BASE_URL=t3code://
```

Then subscribe to `t3code` on `http://100.64.0.10:8080` in the ntfy app on your
phone (with Tailscale connected).

## Operate

```bash
systemctl --user status t3-ntfy-sidecar
journalctl --user -u t3-ntfy-sidecar -f     # "alert" and "suppressed" lines show each decision
node --test                                 # unit tests
```

Settings live in `~/.config/t3-ntfy-sidecar/env` (see `env.example`). Restart
the unit after changing them.

## Watchdog

`sidecar.mjs` refreshes `$XDG_RUNTIME_DIR/t3-ntfy-sidecar.heartbeat` while
connected and synchronized with T3 Code. `t3-ntfy-sidecar-watchdog.timer` runs
`watchdog.mjs` every 5 minutes (and immediately via `OnFailure=` if the sidecar
exits) to check that `t3-ntfy-sidecar.service` is active and its heartbeat is
fresh (< 2 minutes old). If notifications go down, it sends a priority-5 ntfy
alert and repeats every 4 hours until healthy again, followed by a single
recovery notification.

## When it stops

The sidecar sends an ntfy message titled "T3 ntfy sidecar stopped" and exits
with code 78 (preventing systemd restart) in two cases:

- **Session token rejected.** The token expired (based on its `--ttl`) or was
  revoked. Issue a new one and start the unit:

  ```bash
  t3 auth session issue --scope orchestration:read --ttl 365d \
    --label ntfy-sidecar --token-only > ~/.config/t3-ntfy-sidecar/token
  systemctl --user start t3-ntfy-sidecar
  ```

- **Unsupported orchestration protocol.** A T3 Code update changed the client
  protocol (this sidecar supports version 2). `lib.mjs` mirrors T3 Code's alert
  rules; its header lists the source files to compare against.

## License

[MIT](LICENSE)
