#!/usr/bin/env node
import dotenv from "dotenv";
import eWeLink from "ewelink-api-next";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CACHE = path.join(HERE, ".ewelink-cache.json");

// Installed globally the CLI runs from whatever directory the user is in, so
// the config is read from next to the script rather than from the cwd.
dotenv.config({ path: path.join(HERE, ".env"), quiet: true });
const LAN_PORT = 8081;

function die(msg) {
  console.error(`error: ${msg}`);
  process.exit(1);
}

function usage() {
  console.log(`
ewelink - control eWeLink / Sonoff switches from the CLI

Usage:
  ewelink list                       List devices with state and IP
  ewelink status <device>            Show one device in detail
  ewelink on     <device> [options]  Turn on
  ewelink off    <device> [options]  Turn off
  ewelink toggle <device> [options]  Flip current state
  ewelink discover                   Scan the LAN for devices (mDNS)
  ewelink logout                     Clear the cached login token

<device> is a device id or part of its name (case-insensitive).

Options:
  --outlet N     Channel index on multi-channel devices (default 0)
  --lan          Force LAN control (fails if the device is not reachable)
  --cloud        Force cloud control (skip the LAN fast path)
  --json         Machine-readable output

Configuration lives in .env next to this script:
  APP_ID, APP_SECRET, REGION (cn|as|us|eu), AREA_CODE (e.g. +66)
  ACCOUNT_EMAIL + ACCOUNT_PASSWORD
`);
}

const argv = process.argv.slice(2);
const has = (flag) => argv.includes(flag);
function getArg(flag, fallback = null) {
  const i = argv.indexOf(flag);
  return i === -1 ? fallback : (argv[i + 1] ?? fallback);
}
const JSON_OUT = has("--json");

/* ------------------------------------------------------------------ cache */

function readCache() {
  try {
    return JSON.parse(fs.readFileSync(CACHE, "utf8"));
  } catch {
    return {};
  }
}

function writeCache(obj) {
  try {
    fs.writeFileSync(CACHE, JSON.stringify(obj, null, 2), { mode: 0o600 });
  } catch {
    /* a non-writable cache only costs us an extra login */
  }
}

/* -------------------------------------------------------------- cloud api */

function makeClient(region) {
  return new eWeLink.WebAPI({
    appId: process.env.APP_ID,
    appSecret: process.env.APP_SECRET,
    region: region || process.env.REGION,
  });
}

async function login(client) {
  const creds = {
    account: process.env.ACCOUNT_EMAIL,
    password: process.env.ACCOUNT_PASSWORD,
    areaCode: process.env.AREA_CODE,
    lang: "en",
  };

  let res = await client.user.login(creds);

  // 10004 means the account lives in another region; the reply names the right one.
  if (res?.error === 10004 && res?.data?.region) {
    client.setUrl(res.data.region);
    res = await client.user.login(creds);
  }

  if (res?.error !== 0) {
    die(`login failed (error ${res?.error}): ${res?.msg || "check ACCOUNT_EMAIL / ACCOUNT_PASSWORD / AREA_CODE"}`);
  }

  const region = res.data.region || client.region;
  writeCache({
    at: res.data.at,
    rt: res.data.rt,
    apikey: res.data.user?.apikey,
    region,
  });
  return client;
}

async function connect() {
  for (const key of ["APP_ID", "APP_SECRET", "REGION", "AREA_CODE"]) {
    if (!process.env[key]) die(`missing ${key} in .env`);
  }
  if (!process.env.ACCOUNT_EMAIL || !process.env.ACCOUNT_PASSWORD) {
    die("missing ACCOUNT_EMAIL / ACCOUNT_PASSWORD in .env");
  }

  const cached = readCache();
  if (cached.at && cached.apikey) {
    const client = makeClient(cached.region);
    client.at = cached.at;
    return { client, fromCache: true };
  }
  return { client: await login(makeClient()), fromCache: false };
}

// Cached tokens expire silently, so any call that smells like an auth failure
// is retried once against a fresh login.
function isAuthError(res) {
  return [401, 402, 403, 406].includes(Number(res?.error));
}

async function call(state, fn) {
  let res = await fn(state.client);
  if (isAuthError(res) && state.fromCache) {
    state.client = await login(makeClient());
    state.fromCache = false;
    res = await fn(state.client);
  }
  return res;
}

/* --------------------------------------------------------------- devices */

function parseThings(res) {
  // itemType 1 = own device, 2 = shared device. getAllThingsAllPages already
  // returns the full record in itemData, so there is nothing more to fetch.
  return (res.data?.thingList ?? [])
    .filter((t) => t?.itemType === 1 || t?.itemType === 2)
    .map((t) => t.itemData)
    .filter((d) => d && typeof d.deviceid === "string");
}

async function fetchDevices(state) {
  const res = await call(state, (c) => c.device.getAllThingsAllPages({ lang: "en" }));
  if (res?.error !== 0) die(`could not list devices (error ${res?.error}): ${res?.msg ?? ""}`);

  const devices = parseThings(res);

  // A revoked token does not report an auth error here - it reports success with
  // an empty list. Logging in elsewhere invalidates our cached token, so an empty
  // result from a cached token is retried once with fresh credentials.
  if (!devices.length && state.fromCache) {
    state.client = await login(makeClient());
    state.fromCache = false;
    const retry = await state.client.device.getAllThingsAllPages({ lang: "en" });
    if (retry?.error !== 0) die(`could not list devices (error ${retry?.error}): ${retry?.msg ?? ""}`);
    return parseThings(retry);
  }

  return devices;
}

function switchState(dev, outlet = 0) {
  const p = dev?.params ?? {};
  if (Array.isArray(p.switches)) {
    return p.switches.find((s) => s.outlet === outlet)?.switch ?? "unknown";
  }
  return p.switch ?? "unknown";
}

function isMultiChannel(dev) {
  return Array.isArray(dev?.params?.switches);
}

function deviceIp(dev) {
  return dev?.ip || dev?.params?.ip || null;
}

function matchDevice(devices, target) {
  const t = String(target).toLowerCase();

  const byId = devices.find((d) => d.deviceid.toLowerCase() === t);
  if (byId) return byId;

  const byName = devices.filter((d) => String(d.name ?? "").toLowerCase().includes(t));
  if (byName.length === 1) return byName[0];

  if (byName.length > 1) {
    console.error(`"${target}" matches ${byName.length} devices; be more specific:`);
    for (const d of byName) console.error(`  ${d.deviceid}  ${d.name}`);
    process.exit(2);
  }

  console.error(`no device matches "${target}". Known devices:`);
  for (const d of devices) console.error(`  ${d.deviceid}  ${d.name}`);
  process.exit(2);
}

/* ------------------------------------------------------------------- LAN */

// eWeLink LAN (zeroconf) mode: AES-128-CBC, key = raw MD5 of the device key,
// payload and IV both base64. DIY-mode firmware accepts plaintext instead.
function encryptLan(deviceKey, payload) {
  const iv = crypto.randomBytes(16);
  const key = crypto.createHash("md5").update(deviceKey, "utf8").digest();
  const cipher = crypto.createCipheriv("aes-128-cbc", key, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
  return { iv: iv.toString("base64"), data: data.toString("base64") };
}

async function lanRequest(ip, deviceid, deviceKey, params, timeoutMs = 3000) {
  const body = {
    sequence: String(Date.now()),
    deviceid,
    selfApikey: "123",
    ...(deviceKey ? { encrypt: true, ...encryptLan(deviceKey, params) } : { data: params }),
  };

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`http://${ip}:${LAN_PORT}/zeroconf/switch`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    const json = await res.json().catch(() => ({}));
    return json?.error === 0
      ? { ok: true }
      : { ok: false, reason: `device rejected the command (error ${json?.error ?? "?"})` };
  } catch (err) {
    return {
      ok: false,
      reason: err.name === "AbortError" ? `no response from ${ip} within ${timeoutMs}ms` : err.message,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function discover(timeoutMs = 4000) {
  let Bonjour;
  try {
    ({ Bonjour } = await import("bonjour-service"));
  } catch {
    die("LAN discovery needs bonjour-service: npm install bonjour-service");
  }

  const bonjour = new Bonjour();
  const found = new Map();

  await new Promise((resolve) => {
    const browser = bonjour.find({ type: "ewelink", protocol: "tcp" }, (svc) => {
      const id = svc.txt?.id ?? svc.name?.replace(/^eWeLink_/, "");
      const ip = (svc.addresses ?? []).find((a) => a.includes(".")) ?? svc.host;
      if (id && ip) found.set(id, { deviceid: id, ip, port: svc.port ?? LAN_PORT, txt: svc.txt ?? {} });
    });
    setTimeout(() => {
      browser.stop();
      bonjour.destroy();
      resolve();
    }, timeoutMs);
  });

  return [...found.values()];
}

/* ----------------------------------------------------------- cloud write */

// The REST endpoint (device/thing/status) answers 407 "path not allowed" for
// app ids without write scope, but the same account can drive the device over
// the websocket channel. updateState only works when userApiKey is passed
// explicitly - the default leaves it blank and the server ignores the message.
async function cloudSet(state, dev, params, timeoutMs = 8000) {
  const { at, apikey, region } = readCache();
  if (!at || !apikey) die("not logged in; run any command again to refresh the token");

  const ws = new eWeLink.Ws({
    appId: process.env.APP_ID,
    appSecret: process.env.APP_SECRET,
    region,
  });

  let socket;
  try {
    const reply = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no reply from the eWeLink websocket")), timeoutMs);

      let sent = false;

      ws.Connect.create(
        { appId: process.env.APP_ID, region, at, userApiKey: apikey },
        undefined,
        undefined,
        (err) => {
          clearTimeout(timer);
          reject(new Error(err?.message ?? "websocket error"));
        },
        (_s, msg) => {
          let data;
          try {
            data = JSON.parse(String(msg.data));
          } catch {
            return;
          }

          // The server only accepts commands once it has acked the handshake,
          // which is the first reply and is the one without a deviceid.
          if (!sent && data.deviceid === undefined) {
            if (data.error !== 0) {
              clearTimeout(timer);
              reject(new Error(`websocket handshake refused (error ${data.error})`));
              return;
            }
            sent = true;
            ws.Connect.updateState(dev.deviceid, params, "update", "app", apikey);
            return;
          }

          if (data.deviceid === dev.deviceid) {
            clearTimeout(timer);
            resolve(data);
          }
        }
      ).then((s) => (socket = s), reject);
    });

    if (reply.error !== 0) {
      die(`command rejected (error ${reply.error}): ${reply.reason ?? reply.msg ?? ""}`);
    }
  } finally {
    try {
      socket?.terminate?.() ?? socket?.close?.();
    } catch {
      /* closing a socket we are done with */
    }
  }
}

/* -------------------------------------------------------------- commands */

async function setSwitch(state, dev, target, { outlet, mode }) {
  const params = isMultiChannel(dev)
    ? { switches: [{ outlet, switch: target }] }
    : { switch: target };

  if (mode !== "cloud") {
    // The cloud only reports an IP for a while after it last talked to the
    // device, so fall back to the last address that worked, then to an mDNS
    // scan (which needs "LAN Control" enabled in the app).
    const candidates = [];
    for (const ip of [deviceIp(dev), readCache().ips?.[dev.deviceid]]) {
      if (ip && !candidates.includes(ip)) candidates.push(ip);
    }
    if (!candidates.length) {
      const found = (await discover()).find((s) => s.deviceid === dev.deviceid)?.ip;
      if (found) candidates.push(found);
    }

    let reason = `could not find ${dev.name} on the LAN`;
    for (const ip of candidates) {
      const res = await lanRequest(ip, dev.deviceid, dev.devicekey, params);
      if (res.ok) {
        const cache = readCache();
        writeCache({ ...cache, ips: { ...cache.ips, [dev.deviceid]: ip } });
        return { via: "lan", ip };
      }
      reason = res.reason;
    }

    if (mode === "lan") die(`LAN control failed: ${reason}`);
  }

  if (!dev.online) die(`${dev.name} is offline in the cloud and not reachable on the LAN`);

  await cloudSet(state, dev, params);
  return { via: "cloud" };
}

async function main() {
  const cmd = argv[0];
  if (!cmd || ["-h", "--help", "help"].includes(cmd)) return usage();

  if (cmd === "logout") {
    fs.rmSync(CACHE, { force: true });
    console.log("cached token cleared");
    return;
  }

  if (cmd === "discover") {
    const services = await discover();
    if (JSON_OUT) return console.log(JSON.stringify(services, null, 2));
    if (!services.length) {
      console.log("no eWeLink devices advertised on this network.");
      console.log('Enable "LAN Control" in the eWeLink app, and make sure this machine is on the same subnet.');
      return;
    }
    for (const s of services) console.log(`${s.deviceid}\t${s.ip}:${s.port}`);
    return;
  }

  const state = await connect();

  if (cmd === "list") {
    const devices = await fetchDevices(state);
    if (JSON_OUT) return console.log(JSON.stringify(devices, null, 2));
    if (!devices.length) return console.log("no devices on this account.");

    const rows = devices.map((d) => [
      d.deviceid,
      d.online ? "online" : "offline",
      switchState(d),
      deviceIp(d) ?? "-",
      d.name ?? "",
    ]);
    const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
    for (const r of rows) console.log(r.map((c, i) => c.padEnd(widths[i])).join("  ").trimEnd());
    return;
  }

  const target = argv[1];
  if (!target || target.startsWith("--")) {
    die(`missing device. Example: ewelink ${cmd} Desktop`);
  }

  const devices = await fetchDevices(state);
  const dev = matchDevice(devices, target);

  if (cmd === "status") {
    if (JSON_OUT) return console.log(JSON.stringify(dev, null, 2));
    console.log(`name:     ${dev.name}`);
    console.log(`id:       ${dev.deviceid}`);
    console.log(`online:   ${dev.online ? "yes" : "no"}`);
    console.log(`switch:   ${switchState(dev)}`);
    console.log(`ip:       ${deviceIp(dev) ?? "unknown"}`);
    console.log(`model:    ${dev.extra?.model ?? "?"} (uiid ${dev.extra?.uiid ?? "?"})`);
    console.log(`firmware: ${dev.params?.fwVersion ?? "?"}`);
    if (dev.params?.rssi !== undefined) console.log(`wifi:     ${dev.params.ssid ?? "?"} (${dev.params.rssi} dBm)`);
    return;
  }

  if (!["on", "off", "toggle"].includes(cmd)) {
    usage();
    process.exit(1);
  }

  const outlet = Number(getArg("--outlet", 0)) || 0;
  const mode = has("--lan") ? "lan" : has("--cloud") ? "cloud" : "auto";

  let desired = cmd;
  if (cmd === "toggle") {
    const current = switchState(dev, outlet);
    if (current !== "on" && current !== "off") {
      die(`cannot toggle ${dev.name}: current state is unknown`);
    }
    desired = current === "on" ? "off" : "on";
  }

  const result = await setSwitch(state, dev, desired, { outlet, mode });

  if (JSON_OUT) {
    console.log(JSON.stringify({ device: dev.deviceid, name: dev.name, switch: desired, via: result.via }));
  } else {
    const where = result.via === "lan" ? `via LAN ${result.ip}` : "via cloud";
    console.log(`${dev.name} -> ${desired.toUpperCase()}  (${where})`);
  }
}

main().catch((e) => die(e?.message ?? String(e)));
