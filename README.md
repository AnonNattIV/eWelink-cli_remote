<div align="center">

# ⚡ ewelink-cli

**Flip your smart switches without unlocking your phone.**

A tiny command-line remote for eWeLink / Sonoff devices.
Talks to the hardware directly on your LAN, falls back to the cloud when you're away.

[![Node](https://img.shields.io/badge/node-%3E%3D18-3c873a)](https://nodejs.org)
[![License](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey)](#)
[![Shells](https://img.shields.io/badge/shells-cmd%20%7C%20PowerShell%20%7C%20bash-5391FE)](#)

</div>

---

```console
$ ewelink list
10015c676d  online  off  192.168.1.35  Kitchen Lamp

$ ewelink on "Kitchen Lamp"
Kitchen Lamp -> ON  (via LAN 192.168.1.35)

$ ewelink toggle kitchen
Kitchen Lamp -> OFF  (via LAN 192.168.1.35)
```

That `via LAN` is the point. When the device is on your network the command goes
straight to the relay — no round trip to a server in another country. Step
outside and the exact same command still works, quietly routed through the cloud.

## Why this exists

The eWeLink app is fine until you want to switch something from a terminal, a
script, a keyboard shortcut, or a cron job. This is the boring plumbing that
makes `ewelink off desk-lamp` a thing you can type — and put in a `.bat` file, a
scheduled task, or a deploy script.

## Features

- 🏠 **LAN-first** — AES-encrypted commands sent straight to the device, no cloud hop
- ☁️ **Cloud fallback** — still works when you're not on the same network
- 🔤 **Fuzzy names** — `ewelink on kitchen` instead of `ewelink on 10015c676d`
- 🔀 **Multi-channel** — `--outlet N` for multi-gang switches
- 🤖 **Scriptable** — `--json` output and meaningful exit codes
- 💾 **Cached login** — one token reused across calls, not a login per command
- 🪟 **Real Windows support** — works in **cmd.exe and PowerShell**, not just bash

---

## Install

> **Requires [Node.js](https://nodejs.org) 18 or newer** — check with `node --version`.

```sh
git clone https://github.com/AnonNattIV/eWelink-cli_remote.git
cd eWelink-cli_remote
npm install
npm link          # makes `ewelink` available everywhere
```

`npm link` drops launcher shims into your global npm folder, which is already on
`PATH`. On Windows npm generates **both** `ewelink.cmd` and `ewelink.ps1`, so the
command works in cmd.exe and PowerShell alike, from any directory.

Prefer not to install globally? Run it from the project folder as
`node ewelink.mjs list`.

## Configure

Copy the template and fill it in:

```sh
cp .env.example .env      # Windows: copy .env.example .env
```

```ini
APP_ID=your_app_id
APP_SECRET=your_app_secret
REGION=as                 # cn | as | us | eu
AREA_CODE=+66             # phone country code registered on the account
ACCOUNT_EMAIL=you@example.com
ACCOUNT_PASSWORD=your_password
```

<details>
<summary><b>Where do APP_ID and APP_SECRET come from?</b></summary>

<br>

1. Register at **[dev.ewelink.cc](https://dev.ewelink.cc)**.
2. Create an application — you'll be handed an **App ID** and **App Secret**.
3. Set `REGION` to the region your account belongs to (`cn`, `as`, `us`, `eu`).
   Guess wrong and the CLI recovers on its own: the server replies with the
   correct region and the login is retried against it.

Free developer accounts are rate limited and trials can lapse. If calls that
used to work start getting refused, check your app's status on the portal first.

</details>

That's the whole setup. **You don't need to obtain an access token** — the CLI
logs in with the account above, then caches the token it gets back in
`.ewelink-cache.json` and reuses it, refreshing automatically when it expires.

Config is read from the folder containing the script — **not** your current
directory — so the command behaves identically wherever you run it.

---

## Usage

```sh
ewelink list                   # every device, with state and IP
ewelink status "Kitchen Lamp"  # everything known about one device
ewelink on     "Kitchen Lamp"
ewelink off    10015c676d      # a device id works as well as a name
ewelink toggle kitchen         # partial names are fine
ewelink discover               # scan the local network for devices
ewelink logout                 # forget the cached login token
```

The device argument is a **device id, or any case-insensitive fragment of the
name**. If the fragment matches several devices, the CLI prints the candidates
and exits without switching anything — it never guesses which one you meant.

### Options

| Flag | Meaning |
| --- | --- |
| `--outlet N` | Channel index on multi-channel devices (default `0`) |
| `--lan` | Require LAN control — fail rather than silently use the cloud |
| `--cloud` | Skip the LAN fast path |
| `--json` | Machine-readable output |

### Scripting

```powershell
# PowerShell
ewelink status "Kitchen Lamp" --json | ConvertFrom-Json | Select-Object name, online
```

```sh
# bash + jq
ewelink list --json | jq -r '.[] | "\(.name): \(.params.switch)"'
```

| Exit code | Meaning |
| --- | --- |
| `0` | Success |
| `1` | Error — bad config, login failure, command rejected |
| `2` | The name matched zero devices, or more than one |

---

## How a command finds your device

```mermaid
flowchart TD
    A["ewelink on kitchen"] --> B{Known IP?}
    B -->|cloud reports one| C[Try LAN]
    B -->|last one that worked| C
    B -->|neither: mDNS scan| C
    C -->|reachable| D["AES-128-CBC to<br/>http://ip:8081/zeroconf/switch"]
    C -->|no route| E[eWeLink websocket]
    B -->|nothing found| E
    D --> F([Relay clicks])
    E --> F
```

Addresses are tried in that order — cloud-reported IP, then the last address
that worked (remembered in `.ewelink-cache.json`), then an mDNS scan. Caching
the working address is what keeps `--lan` usable, since the cloud only reports
an IP for a while after it last spoke to the device.

The login token is cached too, so only the first command pays for a login round
trip. `ewelink logout` clears it.

---

## Troubleshooting

<details>
<summary><b><code>discover</code> finds nothing</b></summary>

<br>

Devices only advertise over mDNS when **LAN Control** is switched on in the
eWeLink mobile app, and your computer has to be on the same subnet — a guest
network or a separate Wi-Fi VLAN will turn up empty. LAN control still works
without discovery once an IP has been learned.

</details>

<details>
<summary><b><code>status</code> disagrees with the relay right after switching it</b></summary>

<br>

Expected, and not a bug in the CLI. `list` and `status` read state back from the
cloud, and that view lags — usually seconds, occasionally longer, and worse
after a LAN command than a cloud one. Wait and read again rather than firing the
command a second time.

</details>

<details>
<summary><b>PowerShell won't run <code>ewelink.ps1</code></b></summary>

<br>

Your execution policy is blocking local scripts. Either allow them once:

```powershell
Set-ExecutionPolicy -Scope CurrentUser RemoteSigned
```

…or just call `ewelink.cmd`, which is unaffected.

</details>

<details>
<summary><b><code>ewelink</code> is not recognized / <code>Cannot find module</code></b></summary>

<br>

- **Freshly linked?** Open a *new* terminal — an existing session won't see it.
- **Moved the project?** `npm link` uses a symlink to the folder. Run `npm link`
  again after moving or renaming it.
- **PATH?** Your global npm folder must be on it
  (`%APPDATA%\npm` on Windows, `$(npm prefix -g)/bin` elsewhere).

</details>

<details>
<summary><b><code>error 407: the path of request is not allowed with appid</code></b></summary>

<br>

Your developer app id lacks write scope on the REST API. The CLI already routes
commands over the websocket precisely because of this, so seeing 407 means a
*read* endpoint was refused too — check your app's permissions on the portal.

</details>

---

## Field notes on the eWeLink API

Two behaviours cost real debugging time. They're written down here so the next
person doesn't have to rediscover them the hard way.

> **Writes go over the websocket, not REST.**
> The documented endpoint `v2/device/thing/status` answers
> `error 407, "the path of request is not allowed with appid"` unless your app id
> has write scope — while the same account can drive the same device happily over
> the websocket. Two further traps hide in there: `updateState` needs
> `userApiKey` passed **explicitly**, because with the default blank value the
> server acknowledges your connection and then silently ignores the command; and
> the command must not be sent until the server has acked the handshake. Sending
> it on socket-open looks perfectly fine and does absolutely nothing.

> **A revoked token looks like an empty account.**
> Logging in again invalidates the previous access token — and a request made
> with the stale one returns `error: 0` with an **empty device list**, not an
> auth error. It looks exactly like an account with no devices. This CLI treats
> an empty list from a cached token as a signal to log in again and retry.

---

## Project status

> ### 🧊 Unmaintained by design
>
> This is a personal tool, published because it might save someone else the
> afternoon it cost me. **It will not receive updates.** Issues and pull requests
> will probably go unanswered, and nothing here is guaranteed to keep working —
> eWeLink can change their API whenever they like.
>
> **Use it at your own risk.** It switches mains-powered hardware. Don't point it
> at anything where an unexpected on or off would be dangerous or expensive.
>
> **Fork it and make it yours.** MIT — copy it, rewrite it, rename it, ship it.
> No permission needed and no credit required. You'll have a better time editing
> your own copy than waiting on this one.

## Security

`.env` holds your eWeLink account password, and `.ewelink-cache.json` holds a
live access token. Both are in `.gitignore` — **keep them there**. Only
`.env.example` belongs in the repository.

If you suspect a token has leaked, run `ewelink logout` and change your eWeLink
password; that invalidates issued tokens.

## License

[MIT](LICENSE) © AnonNatt

<sub>Not affiliated with, endorsed by, or supported by eWeLink or Sonoff. Sonoff and eWeLink are trademarks of their respective owners.</sub>
