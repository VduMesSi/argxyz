"use strict";

const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const net = require("node:net");
const http = require("node:http");
const { spawn } = require("node:child_process");
const { pipeline } = require("node:stream/promises");
const { Readable } = require("node:stream");
const extract = require("extract-zip");

const ROOT = path.resolve(process.env.DATA_DIR || path.join(os.homedir(), ".vless-argo"));
const BIN = path.join(ROOT, "bin");
const XRAY_CONFIG = path.join(ROOT, "xray.json");
const XRAY_PORT = Number(process.env.XRAY_PORT || 18080);
const HEALTH_PORT = Number(process.env.PORT || 3000);
const RESTART_BASE_MS = 1500;
const RESTART_MAX_MS = 30000;

function required(name) {
  const value = process.env[name];
  if (!value || !value.trim()) throw new Error("Missing required environment variable: " + name);
  return value.trim();
}

function validate() {
  const cfg = {
    uuid: required("UUID"),
    tunnelToken: required("TUNNEL_TOKEN"),
    domain: required("ARGO_DOMAIN").toLowerCase(),
    inPath: required("IN_PATH").replace(/^\/+/, ""),
    padHeader: required("PAD_HEADER"),
    padKey: required("PAD_KEY")
  };

  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(cfg.uuid)) {
    throw new Error("UUID must be a valid UUID.");
  }
  if (!/^[A-Za-z0-9.-]+$/.test(cfg.domain) || cfg.domain.includes("..")) {
    throw new Error("ARGO_DOMAIN must be a hostname, without scheme or path.");
  }
  if (!/^[A-Za-z0-9_-]+$/.test(cfg.inPath)) throw new Error("IN_PATH may contain only letters, digits, _ and -.");
  if (!/^[A-Za-z0-9-]+$/.test(cfg.padHeader)) throw new Error("PAD_HEADER may contain only letters, digits and -.");
  if (!/^[A-Za-z0-9_]+$/.test(cfg.padKey)) throw new Error("PAD_KEY may contain only letters, digits and _.");
  if (!Number.isInteger(XRAY_PORT) || XRAY_PORT < 1024 || XRAY_PORT > 65535) throw new Error("XRAY_PORT must be between 1024 and 65535.");
  if (!Number.isInteger(HEALTH_PORT) || HEALTH_PORT < 1 || HEALTH_PORT > 65535) throw new Error("PORT must be a valid TCP port.");
  if (XRAY_PORT === HEALTH_PORT) throw new Error("PORT and XRAY_PORT must be different.");
  return cfg;
}

async function download(url, destination) {
  const response = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(180000) });
  if (!response.ok || !response.body) throw new Error("Download failed (" + response.status + "): " + url);
  await fsp.mkdir(path.dirname(destination), { recursive: true });
  await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(destination, { mode: 0o700 }));
}

function platformAssets() {
  const arch = os.arch();
  if (arch === "x64") return { xray: "64", cloudflared: "amd64" };
  if (arch === "arm64") return { xray: "arm64-v8a", cloudflared: "arm64" };
  throw new Error("Unsupported CPU architecture: " + arch + ". Supported: x64 and arm64.");
}

async function ensureBinaries() {
  await fsp.mkdir(BIN, { recursive: true, mode: 0o700 });
  const assets = platformAssets();
  const xrayPath = path.join(BIN, "xray");
  const cloudflaredPath = path.join(BIN, "cloudflared");

  try { await fsp.access(xrayPath, fs.constants.X_OK); }
  catch {
    const zipPath = path.join(ROOT, "xray-download.zip");
    const extractDir = path.join(ROOT, "xray-extract");
    const url = "https://github.com/XTLS/Xray-core/releases/latest/download/Xray-linux-" + assets.xray + ".zip";
    console.log("Downloading Xray-core for " + os.arch() + "...");
    await download(url, zipPath);
    await fsp.rm(extractDir, { recursive: true, force: true });
    await fsp.mkdir(extractDir, { recursive: true });
    await extract(zipPath, { dir: extractDir });
    await fsp.copyFile(path.join(extractDir, "xray"), xrayPath);
    await fsp.chmod(xrayPath, 0o700);
    await fsp.rm(zipPath, { force: true });
    await fsp.rm(extractDir, { recursive: true, force: true });
  }

  try { await fsp.access(cloudflaredPath, fs.constants.X_OK); }
  catch {
    const url = "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-" + assets.cloudflared;
    console.log("Downloading cloudflared for " + os.arch() + "...");
    await download(url, cloudflaredPath);
    await fsp.chmod(cloudflaredPath, 0o700);
  }
  return { xrayPath, cloudflaredPath };
}

async function writeXrayConfig(cfg) {
  const config = {
    log: { loglevel: process.env.XRAY_LOGLEVEL || "warning" },
    inbounds: [{
      listen: "127.0.0.1",
      port: XRAY_PORT,
      protocol: "vless",
      settings: {
        clients: [{ id: cfg.uuid }],
        decryption: "none"
      },
      streamSettings: {
        network: "xhttp",
        security: "none",
        xhttpSettings: {
          path: "/" + cfg.inPath,
          mode: "packet-up",
          xPaddingObfsMode: true,
          xPaddingMethod: "tokenish",
          xPaddingPlacement: "queryInHeader",
          xPaddingHeader: cfg.padHeader,
          xPaddingKey: cfg.padKey
        }
      }
    }],
    outbounds: [{ protocol: "freedom" }]
  };
  await fsp.writeFile(XRAY_CONFIG, JSON.stringify(config, null, 2), { mode: 0o600 });
}

function waitForTcp(port, timeoutMs = 15000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const socket = net.connect({ host: "127.0.0.1", port });
      socket.setTimeout(1000);
      socket.once("connect", () => { socket.destroy(); resolve(); });
      socket.once("error", () => {
        socket.destroy();
        if (Date.now() - started >= timeoutMs) reject(new Error("Xray did not open its local port " + port));
        else setTimeout(attempt, 300);
      });
      socket.once("timeout", () => {
        socket.destroy();
        if (Date.now() - started >= timeoutMs) reject(new Error("Timed out waiting for Xray."));
        else setTimeout(attempt, 300);
      });
    };
    attempt();
  });
}

const children = new Map();
let stopping = false;
let healthServerRef = null;

function startManaged(name, command, args, env = process.env) {
  if (stopping) return;
  const child = spawn(command, args, {
    env,
    stdio: ["ignore", "inherit", "inherit"],
    windowsHide: true
  });
  children.set(name, child);
  console.log(name + " started (pid " + child.pid + ").");

  child.once("error", (error) => {
    console.error(name + " spawn error:", error.message);
  });
  child.once("exit", (code, signal) => {
    if (children.get(name) !== child) return;
    children.delete(name);
    if (stopping) return;
    console.error(name + " exited (code=" + code + ", signal=" + signal + ").");
    const previous = restartCounts.get(name) || 0;
    const delay = Math.min(RESTART_BASE_MS * (2 ** Math.min(previous, 5)), RESTART_MAX_MS);
    restartCounts.set(name, previous + 1);
    setTimeout(() => {
      if (!stopping && !children.has(name)) startManaged(name, command, args, env);
    }, delay).unref();
  });
  return child;
}

const restartCounts = new Map();

async function main() {
  const cfg = validate();
  await fsp.mkdir(ROOT, { recursive: true, mode: 0o700 });
  const { xrayPath, cloudflaredPath } = await ensureBinaries();
  await writeXrayConfig(cfg);

  const healthServer = http.createServer((req, res) => {
    if (req.url === "/health" || req.url === "/") {
      const xray = children.has("xray");
      const tunnel = children.has("cloudflared");
      const body = JSON.stringify({ ok: xray && tunnel, xray, cloudflared: tunnel });
      res.writeHead(xray && tunnel ? 200 : 503, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(body);
      return;
    }
    res.writeHead(404);
    res.end("Not found");
  });
  await new Promise((resolve, reject) => {
    healthServer.once("error", reject);
    healthServer.listen(HEALTH_PORT, "0.0.0.0", resolve);
  });
  healthServerRef = healthServer;
  console.log("Health endpoint listening on 0.0.0.0:" + HEALTH_PORT + "/health");

  startManaged("xray", xrayPath, ["run", "-c", XRAY_CONFIG]);
  await waitForTcp(XRAY_PORT);
  startManaged("cloudflared", cloudflaredPath, [
    "tunnel", "--no-autoupdate", "--edge-ip-version", "auto", "--protocol", process.env.TUNNEL_PROTOCOL || "http2", "run"
  ], { ...process.env, TUNNEL_TOKEN: cfg.tunnelToken });

  const extra = encodeURIComponent(JSON.stringify({
    xPaddingObfsMode: true,
    xPaddingMethod: "tokenish",
    xPaddingPlacement: "queryInHeader",
    xPaddingHeader: cfg.padHeader,
    xPaddingKey: cfg.padKey
  }));
  const query = new URLSearchParams({
    encryption: "none",
    security: "tls",
    sni: cfg.domain,
    fp: "chrome",
    alpn: "h2",
    type: "xhttp",
    host: cfg.domain,
    path: "/" + cfg.inPath,
    mode: "packet-up",
    extra: JSON.stringify({
      xPaddingObfsMode: true,
      xPaddingMethod: "tokenish",
      xPaddingPlacement: "queryInHeader",
      xPaddingHeader: cfg.padHeader,
      xPaddingKey: cfg.padKey
    })
  });
  console.log("VLESS share link: vless://" + cfg.uuid + "@" + cfg.domain + ":443?" + query.toString() + "#vless-xhttp-tls-argo");
  console.log("Cloudflare Public Hostname service must point to http://127.0.0.1:" + XRAY_PORT);
}

async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  console.log("Received " + signal + "; stopping child processes...");
  for (const child of children.values()) child.kill("SIGTERM");
  children.clear();
  if (healthServerRef) {
    await new Promise((resolve) => healthServerRef.close(resolve));
  }
  process.exitCode = 0;
}

process.once("SIGTERM", () => shutdown("SIGTERM"));
process.once("SIGINT", () => shutdown("SIGINT"));

main().catch((error) => {
  console.error("Startup failed:", error.stack || error.message);
  process.exit(1);
});
