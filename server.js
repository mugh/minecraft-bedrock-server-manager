// server.js - Minecraft Bedrock Server Manager Backend

require('dotenv').config();
const express = require('express');
const cors = require('cors');
const Docker = require('dockerode');
const fs = require('fs-extra');
const path = require('path');
const archiver = require('archiver');
const AdmZip = require('adm-zip');
const fsPromises = require('fs').promises;
const multer = require('multer');
const { createServer } = require('http');
const { Server } = require('socket.io');

// Caching for server info and file operations
const serverCache = new Map();
const fileCache = new Map();
const CACHE_TTL = 30000; // 30 seconds

// Debounce function for broadcasts
function debounce(func, wait) {
  let timeout;
  return function executedFunction(...args) {
    const later = () => {
      clearTimeout(timeout);
      func(...args);
    };
    clearTimeout(timeout);
    timeout = setTimeout(later, wait);
  };
}

// Transport used by the Bedrock server when server.properties has no "transport" line
const DEFAULT_TRANSPORT = 'nethernet';

// Cached file read helper
async function readCachedFile(filePath, parser = 'text') {
  const cacheKey = `${filePath}:${parser}`;
  const now = Date.now();
  const cached = fileCache.get(cacheKey);
  if (cached && (now - cached.timestamp) < CACHE_TTL) {
    return cached.data;
  }

  try {
    let data;
    if (parser === 'json') {
      data = await fs.readJson(filePath);
    } else {
      data = await fs.readFile(filePath, 'utf8');
    }
    fileCache.set(cacheKey, { data, timestamp: now });
    return data;
  } catch (err) {
    throw err;
  }
}

// Invalidate file cache
function invalidateFileCache(filePath) {
  for (const key of fileCache.keys()) {
    if (key.startsWith(filePath)) {
      fileCache.delete(key);
    }
  }
}

// Cached server info
async function getCachedServerInfo(serverId) {
  const cacheKey = `server:${serverId}`;
  const now = Date.now();
  const cached = serverCache.get(cacheKey);
  if (cached && (now - cached.timestamp) < CACHE_TTL) {
    return cached.data;
  }

  // Fetch fresh data
  const container = await getContainer(serverId);
  if (!container) return null;

  const info = await container.inspect();
  const serverPath = getServerPath(serverId);

  // Check if this container is managed by this app (resides in DATA_DIR)
  const hostDataPath = await getHostDataPath();
  const dataMount = info.Mounts?.find(m => m.Destination === '/data' || m.Destination === '/app/minecraft-data');
  const isManaged = dataMount && dataMount.Source && dataMount.Source.startsWith(hostDataPath);
  const hasServerIdLabel = info.Config.Labels && info.Config.Labels['server-id'];


  // Get metadata
  let metadata = {};
  try {
    const metadataPath = path.join(serverPath, 'metadata.json');
    metadata = await readCachedFile(metadataPath, 'json');
  } catch (err) {}

  // Get world size
  let worldSize = '0 MB';
  try {
    const worldPath = path.join(serverPath, 'worlds');
    if (await fs.pathExists(worldPath)) {
      const size = await getDirectorySize(worldPath);
      worldSize = formatBytes(size);
    }
  } catch (err) {}

  // Get player count with timeout
  let playerCount = 0;
  if (info.State.Status === 'running') {
    try {
      const playerPromise = (async () => {
        const exec = await container.exec({
          Cmd: ['send-command', 'list'],
          AttachStdout: true,
          AttachStderr: true
        });
        await exec.start();
        await new Promise(resolve => setTimeout(resolve, 500));
        const logs = await container.logs({
          stdout: true,
          stderr: true,
          tail: 20
        });
        const logText = logs.toString();
        const lines = logText.trim().split('\n');
        let lastIndex = -1;
        for (let i = 0; i < lines.length; i++) {
          if (lines[i].includes('players online:')) {
            lastIndex = i;
          }
        }
        if (lastIndex >= 0) {
          for (let i = lastIndex + 1; i < lines.length; i++) {
            const line = lines[i].trim();
            if (line.startsWith('[') || line.startsWith('>') || line.includes('AutoCompaction') || line === '') {
              break;
            }
            if (line) playerCount++;
          }
        }
        return playerCount;
      })();

      const timeoutPromise = new Promise((_, reject) =>
        setTimeout(() => reject(new Error('Player count timeout')), 5000)
      );

      playerCount = await Promise.race([playerPromise, timeoutPromise]);
    } catch (err) {
      playerCount = 0;
    }
  }

  // Get max players from config
  let maxPlayers = 10;
  try {
    const configPath = path.join(serverPath, 'server.properties');
    const content = await readCachedFile(configPath);
    const maxPlayersMatch = content.match(/max-players=(\d+)/);
    if (maxPlayersMatch) {
      maxPlayers = parseInt(maxPlayersMatch[1]);
    }
  } catch (err) {}

  // Get transport layer (raknet / nethernet) from config
  // If server.properties has no transport line, the server falls back to its built-in default
  let transport = DEFAULT_TRANSPORT;
  try {
    const configPath = path.join(serverPath, 'server.properties');
    const content = await readCachedFile(configPath);
    const transportMatch = content.match(/^\s*transport\s*=\s*(\S+)/mi);
    if (transportMatch) {
      transport = transportMatch[1].trim().toLowerCase();
    }
  } catch (err) {}

  // Convert ports to array format matching listContainers
  const ports = [];
  const networkPorts = info.NetworkSettings.Ports || {};
  for (const [key, bindings] of Object.entries(networkPorts)) {
    if (!Array.isArray(bindings)) continue;
    for (const binding of bindings) {
      ports.push({
        IP: binding.HostIp || '0.0.0.0',
        PrivatePort: parseInt(key.split('/')[0]),
        PublicPort: parseInt(binding.HostPort),
        Type: key.split('/')[1]
      });
    }
  }

  // Docker healthcheck result (healthy / unhealthy / starting / none) and the configured mode
  let healthMode = 'auto';
  try {
    healthMode = normalizeHealthcheck(metadata.healthcheck).mode;
  } catch (err) {}

  const serverData = {
    id: serverId,
    name: metadata.name || info.Name.replace('/', ''),
    containerName: metadata.containerName || info.Name.replace('/', ''),
    version: metadata.version || 'UNKNOWN',
    status: info.State.Status,
    players: playerCount,
    maxPlayers: maxPlayers,
    transport: transport,
    health: info.State.Health?.Status || 'none',
    healthMode: healthMode,
    uptime: info.State.Running ? formatUptime(info.State.StartedAt) : '0h 0m',
    memory: formatBytes(info.HostConfig.Memory || 0),
    cpu: '0%',
    worldSize: worldSize,
    ports: ports,
    udpStart: metadata.udpStart || null,
    webPort: PORT,
    managed: !!(isManaged || hasServerIdLabel)
  };

  serverCache.set(cacheKey, { data: serverData, timestamp: now });
  return serverData;
}

// Invalidate server cache
function invalidateServerCache(serverId = null) {
  if (serverId) {
    serverCache.delete(`server:${serverId}`);
  } else {
    serverCache.clear();
  }
}

// Batched XUID fetching with concurrency limit
async function fetchXuidsBatch(players, concurrency = 3) {
  const results = [];
  for (let i = 0; i < players.length; i += concurrency) {
    const batch = players.slice(i, i + concurrency);
    const batchPromises = batch.map(async (player) => {
      try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 2000); // 2 second timeout

        const response = await fetch(`https://mcprofile.io/api/v1/bedrock/gamertag/${encodeURIComponent(player.name)}`, {
          signal: controller.signal
        });
        clearTimeout(timeoutId);

        if (response.ok) {
          const data = await response.json();
          return { name: player.name, xuid: data.xuid || null };
        } else {
          return { name: player.name, xuid: null };
        }
      } catch (err) {
        return { name: player.name, xuid: null };
      }
    });

    const batchResults = await Promise.all(batchPromises);
    results.push(...batchResults);

    // Small delay between batches to be nice to the API
    if (i + concurrency < players.length) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
  return results;
}

const app = express();
const server = createServer(app);
const io = new Server(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"]
  },
  transports: ['websocket', 'polling'],
  allowEIO3: true, // Support older Socket.IO clients
  pingTimeout: 60000,
  pingInterval: 25000
});

// Ensure temp directories exist
async function ensureTempDirs() {
  try {
    await fs.ensureDir('./temp');
    await fs.ensureDir('./temp/addon-uploads');
    await fs.ensureDir('./temp/uploads');
    console.log('Temp directories created/verified');
  } catch (err) {
    console.error('Failed to create temp directories:', err);
  }
}

// Cross-platform Docker configuration with environment variable support
let dockerConfig;
if (process.env.DOCKER_HOST) {
  // Parse DOCKER_HOST (e.g., tcp://host.docker.internal:2375 or unix:///var/run/docker.sock)
  const dockerHost = process.env.DOCKER_HOST;
  if (dockerHost.startsWith('tcp://')) {
    const url = new URL(dockerHost);
    dockerConfig = { host: url.hostname, port: parseInt(url.port) };
  } else if (dockerHost.startsWith('unix://')) {
    dockerConfig = { socketPath: dockerHost.substring(7) };
  } else {
    // Fallback for other formats
    dockerConfig = { socketPath: '/var/run/docker.sock' };
  }
} else {
  // Platform-based defaults
  dockerConfig = process.platform === 'win32'
    ? { host: 'localhost', port: 2375 } // Windows Docker Desktop (ensure TCP is enabled)
    : { socketPath: '/var/run/docker.sock' }; // Linux/Unix socket
}
const docker = new Docker(dockerConfig);

app.use(cors({
  origin: true,
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With']
}));

// Handle preflight OPTIONS requests
app.options('*', (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');
  res.setHeader('Access-Control-Max-Age', '86400'); // 24 hours
  res.status(200).end();
});

app.use(express.json({ limit: '50mb' })); // Increase JSON payload limit
app.use(express.urlencoded({ limit: '50mb', extended: true })); // Handle URL-encoded data

// Serve index.html with the healthcheck UI script injected (keeps the large index.html untouched).
// Must be registered before express.static, which would otherwise serve index.html as-is.
const HEALTHCHECK_UI_TAG = '<script src="/healthcheck-ui.js"></script>';
let indexHtmlCache = null;
app.get(['/', '/index.html'], async (req, res, next) => {
  try {
    let html = indexHtmlCache;
    if (!html) {
      html = await fs.readFile(path.join(__dirname, 'public', 'index.html'), 'utf8');
      if (!html.includes('/healthcheck-ui.js')) {
        const at = html.lastIndexOf('</body>');
        html = at >= 0
          ? html.slice(0, at) + HEALTHCHECK_UI_TAG + '\n' + html.slice(at)
          : html + HEALTHCHECK_UI_TAG;
      }
      if (process.env.NODE_ENV === 'production') indexHtmlCache = html;
    }
    res.type('html').send(html);
  } catch (err) {
    next();
  }
});

// Serve static files from public directory
app.use(express.static(path.join(__dirname, 'public')));

// Configuration
const DATA_DIR = process.env.DATA_DIR;
const BEDROCK_IMAGE = 'itzg/minecraft-bedrock-server';

// ==================== NETHERNET SUPPORT ====================
// NetherNet (default transport sejak BDS 26.50) butuh:
//  - TCP on server-port for signalling (handshake)
//  - one UDP port per client for gameplay (a range; host port = container port)
//  - server-udp-ports in server.properties, with the public IP so outside clients can connect
// RakNet (older versions) keeps working through 19132/udp, which is still published.

// Manager settings are stored in DATA_DIR/manager-settings.json (editable from the UI).
// PUBLIC_IP in the environment is only used as an initial value if it was never set in the UI.
const net = require('net');
const settingsFile = () => path.join(DATA_DIR, 'manager-settings.json');
async function readSettings() {
  try { return await fs.readJson(settingsFile()); } catch (e) { return {}; }
}
async function writeSettings(settings) {
  await fs.ensureDir(DATA_DIR);
  await fs.writeJson(settingsFile(), settings, { spaces: 2 });
}
// Public IP advertised to clients by NetherNet (must be an IPv4 literal, not a hostname)
async function getPublicIp() {
  const s = await readSettings();
  const ip = String(s.publicIp !== undefined ? s.publicIp : (process.env.PUBLIC_IP || '')).trim();
  return net.isIPv4(ip) ? ip : '';
}
const UDP_RANGE_BASE = 20000;                       // start of the UDP range (far from the 19132+ game ports)
const UDP_PORTS_PER_SERVER = 16;                    // BDS limits server-udp-ports to 16 mappings

// Find a UDP block not used by any other server (stored in metadata.json)
async function allocateUdpStart() {
  const used = new Set();
  try {
    for (const id of await fs.readdir(DATA_DIR)) {
      try {
        const m = await fs.readJson(path.join(DATA_DIR, id, 'metadata.json'));
        if (m.udpStart) used.add(m.udpStart);
      } catch (e) {}
    }
  } catch (e) {}
  let start = UDP_RANGE_BASE;
  while (used.has(start)) start += UDP_PORTS_PER_SERVER;
  return start;
}

// Write server-udp-ports (one line per port). A transport already set by the user is preserved;
// if there is no transport line yet, nethernet is added (older server versions ignore it).
async function applyNethernetProps(serverPath, udpStart) {
  const file = path.join(serverPath, 'server.properties');
  const content = await fs.readFile(file, 'utf8');
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const hasTransport = /^\s*transport\s*=/mi.test(content);
  const publicIp = await getPublicIp();
  const lines = content.split(/\r?\n/).filter(l => !/^\s*server-udp-ports\s*=/i.test(l));
  while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
  if (!hasTransport) lines.push('transport=nethernet');
  for (let i = 0; i < UDP_PORTS_PER_SERVER; i++) {
    const p = udpStart + i;
    lines.push(`server-udp-ports=${publicIp ? publicIp + ':' : ''}${p}:${p}`);
  }
  lines.push('');
  await fs.writeFile(file, lines.join(eol));
  invalidateFileCache(file);
}

// Get (or allocate) the server's UDP block, save it to metadata.json,
// and sync server.properties if the file already exists.
async function getUdpStart(serverId, metadata) {
  const serverPath = getServerPath(serverId);
  const metadataPath = path.join(serverPath, 'metadata.json');
  let disk = {};
  try { disk = await fs.readJson(metadataPath); } catch (e) {}
  let start = disk.udpStart || (metadata && metadata.udpStart);
  if (!start) start = await allocateUdpStart();
  if (disk.udpStart !== start) {
    disk.udpStart = start;
    await fs.ensureDir(serverPath);
    await fs.writeJson(metadataPath, disk, { spaces: 2 });
    invalidateFileCache(metadataPath);
  }
  if (metadata) metadata.udpStart = start;
  try {
    if (await fs.pathExists(path.join(serverPath, 'server.properties'))) {
      await applyNethernetProps(serverPath, start);
    }
  } catch (e) {
    console.warn('Failed to apply NetherNet properties:', e.message);
  }
  return start;
}

// ==================== HEALTHCHECK ====================
// The itzg image ships a HEALTHCHECK that pings the server over RakNet (UDP) with mc-monitor.
// With NetherNet the game port only answers HTTP signalling on TCP, so that check fails and Docker
// reports a perfectly working server as "unhealthy" (issue #23). mc-monitor cannot read the
// NetherNet endpoint either (it replies 200 with an empty body), so the default check below
// probes the HTTP endpoint with curl and falls back to mc-monitor for RakNet.
// The image is used as is: the healthcheck is set on the container at creation time.
//
// Settings live in metadata.json under "healthcheck":
//   { mode: 'auto' | 'custom' | 'disabled', test, interval, timeout, retries, startPeriod }  (times in seconds)
const HEALTHCHECK_MODES = ['auto', 'custom', 'disabled'];
const HEALTHCHECK_DEFAULTS = { interval: 30, timeout: 10, retries: 3, startPeriod: 120 };
const HEALTHCHECK_LIMITS = {
  interval: [5, 3600],
  timeout: [1, 600],
  retries: [1, 20],
  startPeriod: [0, 3600]
};
const HEALTHCHECK_TEST_MAX = 1000;
// Runs through the container's /bin/sh, so $SERVER_PORT is expanded inside the container
const AUTO_HEALTHCHECK_TEST =
  'curl -fsS -o /dev/null --max-time 3 "http://127.0.0.1:${SERVER_PORT:-19132}/v1/join" || ' +
  'mc-monitor status-bedrock --host 127.0.0.1 --port "${SERVER_PORT:-19132}"';

// Validate and complete healthcheck settings. `base` holds the saved values that `input` overrides.
// Throws an Error with a user-facing message when something is invalid.
function normalizeHealthcheck(input, base = {}) {
  const src = { ...(base || {}), ...(input || {}) };
  const mode = src.mode === undefined || src.mode === null ? 'auto' : String(src.mode).trim().toLowerCase();
  if (!HEALTHCHECK_MODES.includes(mode)) {
    throw new Error('Healthcheck mode must be "auto", "custom" or "disabled"');
  }

  const out = { mode };
  for (const key of Object.keys(HEALTHCHECK_DEFAULTS)) {
    const raw = src[key];
    const value = raw === undefined || raw === null || raw === '' ? HEALTHCHECK_DEFAULTS[key] : Number(raw);
    const [min, max] = HEALTHCHECK_LIMITS[key];
    // a disabled healthcheck ignores timings, so stale values never block it
    if (mode !== 'disabled' && (!Number.isInteger(value) || value < min || value > max)) {
      throw new Error(`${key} must be an integer between ${min} and ${max}`);
    }
    out[key] = mode === 'disabled' && (!Number.isInteger(value) || value < min || value > max)
      ? HEALTHCHECK_DEFAULTS[key]
      : value;
  }
  if (mode !== 'disabled' && out.timeout >= out.interval) {
    throw new Error('timeout must be smaller than interval');
  }

  const test = typeof src.test === 'string' ? src.test.trim() : '';
  if (mode === 'custom') {
    if (!test) throw new Error('A command is required for custom mode');
    if (test.length > HEALTHCHECK_TEST_MAX) {
      throw new Error(`Command must be at most ${HEALTHCHECK_TEST_MAX} characters`);
    }
    if (test.includes('\0')) throw new Error('Command contains invalid characters');
    out.test = test;
  } else if (test && test.length <= HEALTHCHECK_TEST_MAX && !test.includes('\0')) {
    out.test = test;   // keep the last custom command so switching modes does not lose it
  }
  return out;
}

// Docker "Healthcheck" container option for the given settings (durations in nanoseconds)
function buildHealthcheckConfig(hc) {
  if (hc.mode === 'disabled') return { Test: ['NONE'] };
  return {
    Test: ['CMD-SHELL', hc.mode === 'custom' ? hc.test : AUTO_HEALTHCHECK_TEST],
    Interval: hc.interval * 1e9,
    Timeout: hc.timeout * 1e9,
    Retries: hc.retries,
    StartPeriod: hc.startPeriod * 1e9
  };
}

// Saved settings of a server (auto with defaults when nothing valid is saved)
function readSavedHealthcheck(serverId) {
  try {
    const meta = fs.readJsonSync(path.join(getServerPath(serverId), 'metadata.json'));
    return normalizeHealthcheck(meta.healthcheck);
  } catch (e) {
    return normalizeHealthcheck({});
  }
}

// Does the healthcheck configured on a running container (inspect Config.Healthcheck) match the wanted one?
function healthcheckMatches(actual, desired) {
  const wantsNone = desired.Test[0] === 'NONE';
  if (!actual || !Array.isArray(actual.Test)) return wantsNone;
  if (wantsNone) return actual.Test[0] === 'NONE';
  return actual.Test.join('\u0000') === desired.Test.join('\u0000') &&
    actual.Interval === desired.Interval &&
    actual.Timeout === desired.Timeout &&
    actual.Retries === desired.Retries &&
    actual.StartPeriod === desired.StartPeriod;
}

// Output of the most recent healthcheck run
function lastHealthOutput(info) {
  const log = info.State?.Health?.Log;
  return log && log.length ? (log[log.length - 1].Output || '') : '';
}

// Docker flips a container's health on its own (starting -> healthy / unhealthy), so nothing in this
// app would refresh the UI. Listen to Docker's event stream and push the change through the existing
// websocket ('servers-update') instead of waiting for polling or a page refresh.
let healthWatcherRetry = null;
function watchHealthEvents() {
  const retry = () => {
    if (healthWatcherRetry) return;
    healthWatcherRetry = setTimeout(() => {
      healthWatcherRetry = null;
      watchHealthEvents();
    }, 5000);
  };

  docker.getEvents({ filters: { type: ['container'], event: ['health_status'] } }, (err, stream) => {
    if (err || !stream) {
      console.warn('Docker health events unavailable:', err ? err.message : 'no stream');
      return retry();
    }
    let buffer = '';
    stream.on('data', (chunk) => {
      buffer += chunk.toString();
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        try {
          const event = JSON.parse(line);
          const serverId = event.Actor?.Attributes?.['server-id'];
          invalidateServerCache(serverId || null);   // drop the cached (stale) health
          broadcastServerUpdate();
        } catch (e) {
          // ignore malformed event lines
        }
      }
    });
    stream.on('error', retry);
    stream.on('end', retry);
  });
}
// ==================== END HEALTHCHECK ====================

// Single place for the container configuration (replaces 7 duplicated createContainer blocks)
function buildContainerConfig({ serverId, name, version, memory, gamePort, udpStart, hostServerPath }) {
  const PortBindings = {
    '19132/tcp': [{ HostPort: String(gamePort) }],   // NetherNet signalling
    '19132/udp': [{ HostPort: String(gamePort) }]    // RakNet (older server versions)
  };
  const ExposedPorts = { '19132/tcp': {}, '19132/udp': {} };
  for (let i = 0; i < UDP_PORTS_PER_SERVER; i++) {
    const key = `${udpStart + i}/udp`;
    PortBindings[key] = [{ HostPort: String(udpStart + i) }];   // host = container
    ExposedPorts[key] = {};
  }
  return {
    Image: BEDROCK_IMAGE,
    name: serverId,
    Labels: {
      'server-id': serverId,
      'server-name': name
    },
    Env: [
      'EULA=TRUE',
      'VERSION=' + version,
      'SERVER_NAME=' + name
    ],
    ExposedPorts,
    // Replaces the image's RakNet-only healthcheck (read from metadata.json, so every
    // create/recreate path in this file picks it up)
    Healthcheck: buildHealthcheckConfig(readSavedHealthcheck(serverId)),
    HostConfig: {
      Binds: [`${hostServerPath}:/data`],
      PortBindings,
      RestartPolicy: { Name: 'unless-stopped' },
      Memory: memory
    }
  };
}

// true if VERSION is numeric (e.g. 1.21.80) and older than 1.26.30 (before the `transport` key existed).
// LATEST / PREVIEW / any other format is treated as a new version.
const NETHERNET_MIN_VERSION = [1, 26, 30];
function isLegacyOnlyVersion(version) {
  const v = String(version || '').trim();
  if (!/^\d+(\.\d+)+$/.test(v)) return false;
  const parts = v.split('.').map(Number);
  for (let i = 0; i < NETHERNET_MIN_VERSION.length; i++) {
    const a = parts[i] || 0;
    const b = NETHERNET_MIN_VERSION[i];
    if (a !== b) return a < b;
  }
  return false;
}

// Force the transport value in server.properties (replace the existing line, or add one)
async function setTransport(serverPath, transport) {
  const file = path.join(serverPath, 'server.properties');
  const content = await fs.readFile(file, 'utf8');
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const lines = content.split(/\r?\n/);
  let found = false;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*transport\s*=/i.test(lines[i])) { lines[i] = `transport=${transport}`; found = true; }
  }
  if (!found) {
    while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
    lines.push(`transport=${transport}`, '');
  }
  await fs.writeFile(file, lines.join(eol));
  invalidateFileCache(file);
}

// Analyze the source container on import / conversion: connection model (from exposed ports) + version
function analyzeMigration(details, serverVersion, migrate) {
  const bindings = details.HostConfig?.PortBindings || {};
  const keys = Object.keys(bindings);
  const hadTcp = keys.some(k => k.endsWith('/tcp'));
  const udpKey = keys.includes('19132/udp') ? '19132/udp' : keys.find(k => k.endsWith('/udp'));
  const hp = udpKey ? parseInt(bindings[udpKey]?.[0]?.HostPort, 10) : NaN;
  const legacyRaknet = !hadTcp;                       // UDP only => RakNet model
  const out = {
    keys, hadTcp, legacyRaknet,
    origHostPort: Number.isInteger(hp) && hp > 0 ? hp : null,
    convert: false, keepRaknet: false, reason: ''
  };
  if (migrate === false) {
    out.reason = 'Conversion disabled by user; transport setting unchanged';
  } else if (!legacyRaknet) {
    out.reason = 'Original already exposes TCP; transport setting unchanged';
  } else if (isLegacyOnlyVersion(serverVersion)) {
    out.keepRaknet = true;
    out.reason = `Version ${serverVersion} predates NetherNet; stays on RakNet`;
  } else {
    out.convert = true;
    out.reason = 'Original exposed UDP only (RakNet); converted to NetherNet';
  }
  return out;
}

// Validate a manual UDP block (UDP_PORTS_PER_SERVER consecutive ports). Returns an error message or null.
async function validateUdpStart(serverId, start, gamePort) {
  const n = UDP_PORTS_PER_SERVER;
  if (!Number.isInteger(start) || start < 1024 || start + n - 1 > 65535) {
    return `UDP block start must be an integer between 1024 and ${65535 - n + 1}`;
  }
  const end = start + n - 1;
  if (gamePort >= start && gamePort <= end) {
    return `UDP block ${start}-${end} overlaps the game port ${gamePort}`;
  }
  try {
    for (const id of await fs.readdir(DATA_DIR)) {
      if (id === serverId) continue;
      try {
        const m = await fs.readJson(path.join(DATA_DIR, id, 'metadata.json'));
        if (m.udpStart && start <= m.udpStart + n - 1 && end >= m.udpStart) {
          return `UDP block ${start}-${end} overlaps server "${m.name || id}" (${m.udpStart}-${m.udpStart + n - 1})`;
        }
      } catch (e) {}
    }
  } catch (e) {}
  return null;
}

// ---- WireGuard (DNAT rules on the VPS) ----
function mergePortRanges(ports) {
  const sorted = [...new Set(ports)].sort((a, b) => a - b);
  const ranges = [];
  for (const p of sorted) {
    const last = ranges[ranges.length - 1];
    if (last && p === last[1] + 1) last[1] = p; else ranges.push([p, p]);
  }
  return ranges;
}

async function getWgSettings() {
  const s = await readSettings();
  return {
    publicIface: s.wgPublicIface || 'eth0',
    wgInterface: s.wgInterface || 'wg0',
    homeIp: s.wgHomeIp || '10.8.0.2'
  };
}

// Collect the host ports actually published by all manager-created servers
async function collectPublishedPorts() {
  const tcp = [];
  const udp = [];
  const servers = [];
  let ids = [];
  try { ids = await fs.readdir(DATA_DIR); } catch (e) {}
  for (const id of ids) {
    let meta;
    try { meta = await fs.readJson(path.join(getServerPath(id), 'metadata.json')); } catch (e) { continue; }
    let info;
    try {
      const c = await getContainer(id);
      if (!c) continue;
      info = await c.inspect();
    } catch (e) { continue; }
    const entry = { id, name: meta.name || id, tcp: [], udp: [] };
    for (const [key, arr] of Object.entries(info.HostConfig?.PortBindings || {})) {
      const proto = key.split('/')[1];
      for (const b of (arr || [])) {
        const p = parseInt(b.HostPort, 10);
        if (!p) continue;
        if (proto === 'tcp') { tcp.push(p); entry.tcp.push(p); }
        else if (proto === 'udp') { udp.push(p); entry.udp.push(p); }
      }
    }
    servers.push(entry);
  }
  return { tcpRanges: mergePortRanges(tcp), udpRanges: mergePortRanges(udp), servers };
}

function buildWireguardRules({ publicIface, wgInterface, homeIp, tcpRanges, udpRanges }) {
  const fmt = ([a, b]) => (a === b ? `${a}` : `${a}:${b}`);
  const dnat = (act, proto, r) =>
    `iptables -t nat -${act} PREROUTING -i ${publicIface} -p ${proto} --dport ${fmt(r)} -j DNAT --to-destination ${homeIp}`;
  const common = (a, i) => ([
    `iptables -t nat -${a} POSTROUTING -o ${wgInterface} -j MASQUERADE`,
    `iptables -${i} FORWARD -i ${publicIface} -o ${wgInterface} -j ACCEPT`,
    `iptables -${i} FORWARD -i ${wgInterface} -o ${publicIface} -m state --state ESTABLISHED,RELATED -j ACCEPT`
  ]);

  const up = ['sysctl -w net.ipv4.ip_forward=1'];
  const down = [];
  for (const r of tcpRanges) { up.push(dnat('A', 'tcp', r)); down.push(dnat('D', 'tcp', r)); }
  for (const r of udpRanges) { up.push(dnat('A', 'udp', r)); down.push(dnat('D', 'udp', r)); }
  up.push(...common('A', 'I'));
  down.push(...common('D', 'D'));

  const text = [...up.map(l => `PostUp = ${l}`), ...down.map(l => `PostDown = ${l}`)].join('\n') + '\n';
  const ufw = [
    ...tcpRanges.map(r => `ufw allow ${fmt(r)}/tcp`),
    ...udpRanges.map(r => `ufw allow ${fmt(r)}/udp`)
  ].join('\n') + '\n';
  return { text, ufw };
}

async function waitForFile(filePath, timeoutMs = 60000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await fs.pathExists(filePath)) return true;
    await new Promise(r => setTimeout(r, 1000));
  }
  return false;
}
// ==================== END NETHERNET SUPPORT ====================

// Helper: Get server data path
const getServerPath = (serverId) => path.join(DATA_DIR, serverId);

// Helper: Get host data path by inspecting container mounts
const getHostDataPath = async () => {
  try {
    console.log('Searching for container with /app/minecraft-data mount...');
    // List all containers and find the one with /app/minecraft-data mount
    const containers = await docker.listContainers({ all: true });
    console.log(`Found ${containers.length} containers`);

    let minecraftMount = null;

    for (const c of containers) {
      try {
        console.log(`Inspecting container: ${c.Names[0]} (${c.Id.substring(0,12)})`);
        const container = docker.getContainer(c.Id);
        const containerInfo = await container.inspect();

        console.log(`Container mounts:`, containerInfo.Mounts);

        // Find the mount with target /app/minecraft-data
        const mount = containerInfo.Mounts?.find(m => m.Destination === '/app/minecraft-data');
        if (mount) {
          minecraftMount = mount;
          console.log('Found container with minecraft-data mount:', c.Names[0], mount);
          break;
        }
      } catch (err) {
        console.log(`Failed to inspect container ${c.Names[0]}:`, err.message);
        continue;
      }
    }

    if (!minecraftMount) {
      throw new Error('No container found with /app/minecraft-data mount');
    }

    console.log('Using mount source:', minecraftMount.Source);
    return minecraftMount.Source;
  } catch (err) {
    console.error('Failed to get host data path from container mounts:', err);
    console.log('Falling back to DATA_DIR:', DATA_DIR);
    // For now, still fallback but log it clearly
    return DATA_DIR;
  }
};

// Helper: Get container by server ID
const getContainer = async (serverId) => {
  const containers = await docker.listContainers({ all: true });
  const container = containers.find(c =>
    (c.Labels && c.Labels['server-id'] === serverId) ||
    c.Id === serverId ||
    c.Id.startsWith(serverId) ||
    (c.Names && c.Names.includes("/" + serverId))
  );
  return container ? docker.getContainer(container.Id) : null;
};


// GET /api/servers - List all servers
app.get('/api/servers', async (req, res) => {
  try {
    const containers = await docker.listContainers({ all: true });
    const bedrockServers = await Promise.all(containers.filter(c => {
      const imageName = (c.Image || "").toLowerCase();
      const labels = c.Labels || {};
      const isBedrock = imageName.includes("bedrock") ||
                        imageName.includes("minecraft") ||
                        imageName.includes("itzg/") ||
                        labels["server-id"] ||
                        labels["server-name"];
      return isBedrock;
    }).map(async c => {
      // Check if it's managed by this app
      const hostDataPath = await getHostDataPath();
      const dataMount = c.Mounts?.find(m => m.Destination === '/data' || m.Destination === '/app/minecraft-data');
      const isManaged = (dataMount && dataMount.Source && dataMount.Source.startsWith(hostDataPath)) || (c.Labels && c.Labels["server-id"]);
      return { ...c, isManaged };
    }));

    const serverIds = bedrockServers.map(c => ({ id: (c.Labels && c.Labels['server-id']) || c.Id, managed: c.isManaged }));
    const servers = await Promise.all(serverIds.map(async s => { const info = await getCachedServerInfo(s.id); return info ? { ...info, managed: s.managed } : null; }));

    res.json(servers.filter(s => s !== null));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/servers/import - Import existing server
app.post('/api/servers/import', async (req, res) => {
  try {
    let { containerName, port, migrate } = req.body;
    if (!containerName || !containerName.trim()) {
      return res.status(400).json({ error: 'Container name is required' });
    }

    const trimmedName = containerName.trim();

    // Find the container by name
    const containers = await docker.listContainers({ all: true });
    const containerInfo = containers.find(c => c.Names && c.Names.includes(`/${trimmedName}`));

    if (!containerInfo) {
      return res.status(404).json({ error: 'Container not found' });
    }

    // Inspect the container to get more info
    const container = docker.getContainer(containerInfo.Id);
    const details = await container.inspect();

    console.log(`Importing container: ${trimmedName} - Image: ${containerInfo.Image}`);

    // Check for Bedrock indicators
    const imageName = (containerInfo.Image || "").toLowerCase();
    const labels = containerInfo.Labels || {};
    const env = details.Config?.Env || [];
    const hasEULA = env.some(e => e.toLowerCase().includes("eula=true"));

    const isBedrockImage = imageName.includes("bedrock") ||
                           imageName.includes("minecraft") ||
                           imageName.includes("itzg/") ||
                           labels["server-id"] ||
                           hasEULA;

    if (!isBedrockImage) {
      console.log(`Import check failed for ${trimmedName}. Details:`, JSON.stringify({
        Image: containerInfo.Image,
        Labels: labels,
        Env: env.filter(e => e.startsWith("EULA") || e.startsWith("VERSION") || e.startsWith("SERVER_NAME"))
      }, null, 2));
      return res.status(400).json({ error: 'Container is not recognized as a Minecraft Bedrock server' });
    }

    // Find the data mount
    const dataMount = details.Mounts?.find(m => m.Destination === '/data' || m.Destination === '/app/minecraft-data');
    if (!dataMount) {
      return res.status(400).json({ error: 'Container does not have a recognized data mount (/data or /app/minecraft-data)' });
    }

    // Mount.Source is a path on the HOST. The manager runs inside a container and can only see
    // its own data through DATA_DIR, so host paths inside the manager volume are translated first.
    // (This is why importing a server created by this manager failed: the folder was "not found".)
    const hostDataPath = await getHostDataPath();
    const hostSource = dataMount.Source;
    let sourceDataPath = hostSource;
    let managedId = null;   // set when this container's data lives inside DATA_DIR (created by this manager)
    if (hostDataPath && (hostSource === hostDataPath || hostSource.startsWith(hostDataPath + path.sep))) {
      const rel = path.relative(hostDataPath, hostSource);
      sourceDataPath = path.join(DATA_DIR, rel);
      if (rel && !rel.startsWith('..') && !rel.includes(path.sep)) managedId = rel;
    }

    // Verify the structure
    const serverPropertiesPath = path.join(sourceDataPath, 'server.properties');
    const worldsPath = path.join(sourceDataPath, 'worlds');

    if (!(await fs.pathExists(serverPropertiesPath))) {
      return res.status(400).json({
        error: `Invalid server structure: server.properties not found in ${sourceDataPath}` +
               (sourceDataPath !== hostSource ? ` (host path: ${hostSource})` : ' - is this path mounted into the manager container?')
      });
    }

    // worlds/ is only created the first time the server runs; a server that never started can still be imported
    if (!(await fs.pathExists(worldsPath))) {
      console.warn(`Import ${trimmedName}: worlds directory not found (server probably never started), continuing`);
    }

    // Get server name and version (manager metadata if present, otherwise from the container env)
    let srcMeta = {};
    try { srcMeta = await fs.readJson(path.join(sourceDataPath, 'metadata.json')); } catch (e) {}
    const envVal = (k) => {
      const e = env.find(x => x.startsWith(k + '='));
      return e ? e.slice(k.length + 1) : undefined;
    };
    const serverName = srcMeta.name || envVal('SERVER_NAME') || trimmedName;
    const serverVersion = srcMeta.version || envVal('VERSION') || 'LATEST';

    // Detect the connection model of the source container (exposed ports + version)
    const mig = analyzeMigration(details, serverVersion, migrate);

    // Validate the requested port BEFORE anything is stopped / copied
    let requestedPort = null;
    if (port) {
      requestedPort = parseInt(port, 10);
      if (isNaN(requestedPort) || requestedPort < 1 || requestedPort > 65535) {
        return res.status(400).json({ error: 'Invalid port number' });
      }
      // the source container's own port becomes free once that container is stopped
      if (requestedPort !== mig.origHostPort && !(await isPortAvailable(requestedPort))) {
        return res.status(400).json({ error: `Port ${requestedPort} is already in use` });
      }
    }

    const migrationInfo = (udpStart, inPlace) => ({
      originalModel: mig.legacyRaknet ? 'RakNet (UDP only)' : 'NetherNet-ready (TCP + UDP)',
      originalPort: mig.origHostPort,
      convertedToNethernet: mig.convert,
      inPlace,
      reason: mig.reason,
      udpPorts: [udpStart, udpStart + UDP_PORTS_PER_SERVER - 1]
    });

    // ===== Server created by this manager: convert in place (no data copy) =====
    if (managedId) {
      const serverId = managedId;
      const serverPath = getServerPath(serverId);
      const wasRunning = !!details.State?.Running;

      const gamePort = requestedPort || mig.origHostPort || await findAvailablePort(19132);

      if (mig.convert) await setTransport(serverPath, 'nethernet');
      else if (mig.keepRaknet) await setTransport(serverPath, 'raknet');

      const metadataPath = path.join(serverPath, 'metadata.json');
      const metadata = { ...srcMeta };
      metadata.name = metadata.name || serverName;
      metadata.version = metadata.version || serverVersion;
      metadata.memory = metadata.memory || details.HostConfig?.Memory || 2 * 1024 * 1024 * 1024;
      metadata.createdAt = metadata.createdAt || new Date().toISOString();
      metadata.updatedAt = new Date().toISOString();

      if (wasRunning) {
        try { await container.stop(); } catch (stopErr) { console.warn(`Failed to stop ${trimmedName}:`, stopErr.message); }
      }
      await container.remove();

      const udpStart = await getUdpStart(serverId, metadata);
      const newContainer = await docker.createContainer(buildContainerConfig({
        serverId, name: metadata.name, version: metadata.version, memory: metadata.memory,
        gamePort, udpStart, hostServerPath: hostSource
      }));
      if (wasRunning) await newContainer.start();

      const newInfo = await newContainer.inspect();
      metadata.containerName = newInfo.Name ? newInfo.Name.replace('/', '') : serverId;
      await fs.writeJson(metadataPath, metadata, { spaces: 2 });
      invalidateFileCache(metadataPath);
      invalidateServerCache(serverId);

      console.log(`Converted managed server ${serverId} in place -> ${mig.reason}`);
      setTimeout(() => broadcastServerUpdate(serverId), 2000);

      return res.json({
        id: serverId,
        name: metadata.name,
        version: metadata.version,
        gamePort,
        migration: migrationInfo(udpStart, true),
        message: 'Existing managed server converted in place'
      });
    }

    // ===== External container: copy data into a new server =====
    const serverId = `bedrock-${Date.now()}`;
    const serverPath = getServerPath(serverId);
    const hostServerPath = path.join(hostDataPath, serverId);

    // Create server directory
    await fs.ensureDir(serverPath);

    // Stop the original container before copying data
    console.log(`Stopping original container: ${trimmedName}`);
    try {
      if (details.State.Status === 'running') {
        await container.stop();
        console.log(`Stopped container: ${trimmedName}`);
      }
    } catch (stopErr) {
      console.warn(`Failed to stop container ${trimmedName}:`, stopErr.message);
      // Continue anyway
    }

    // Copy data from source to new server folder
    console.log(`Copying data from ${sourceDataPath} to ${serverPath}`);
    await fs.copy(sourceDataPath, serverPath, { overwrite: true });

    // Update metadata
    const metadataPath = path.join(serverPath, 'metadata.json');
    let metadata = {};
    if (await fs.pathExists(metadataPath)) {
      metadata = await fs.readJson(metadataPath);
    }
    metadata.name = serverName;
    metadata.version = serverVersion;
    metadata.memory = details.HostConfig.Memory || 2 * 1024 * 1024 * 1024; // default 2GB
    metadata.createdAt = new Date().toISOString();
    metadata.updatedAt = new Date().toISOString();
    metadata.importedFrom = trimmedName;
    delete metadata.udpStart;   // don't inherit the UDP block from the copied data; allocate a new one
    await fs.writeJson(metadataPath, metadata, { spaces: 2 });

    if (mig.convert) await setTransport(serverPath, 'nethernet');
    else if (mig.keepRaknet) await setTransport(serverPath, 'raknet');   // so the UI label is correct
    console.log(`Import ${trimmedName}: ports=[${mig.keys.join(', ')}] version=${serverVersion} -> ${mig.reason}`);

    // Port: the one requested by the user, otherwise reuse the original host port (so proxy/VPS rules still match)
    let gamePort = requestedPort;
    if (!gamePort) {
      gamePort = (mig.origHostPort && await isPortAvailable(mig.origHostPort))
        ? mig.origHostPort
        : await findAvailablePort(19132);
    }

    // Pull the Docker image if not available
    try {
      console.log(`Pulling Docker image: ${BEDROCK_IMAGE}`);
      const stream = await docker.pull(BEDROCK_IMAGE);
      await new Promise((resolve, reject) => {
        docker.modem.followProgress(stream, (err, output) => {
          if (err) reject(err);
          else resolve(output);
        });
      });
      console.log(`Successfully pulled image: ${BEDROCK_IMAGE}`);
    } catch (pullErr) {
      console.error('Failed to pull Docker image:', pullErr);
      // Continue anyway
    }

    // Create new container
    const newContainer = await docker.createContainer(buildContainerConfig({ serverId, name: serverName, version: serverVersion, memory: metadata.memory, gamePort, udpStart: await getUdpStart(serverId, metadata), hostServerPath }));

    // Start the new container
    await newContainer.start();

    // Update metadata with actual container name
    const newContainerInfo = await newContainer.inspect();
    const actualContainerName = newContainerInfo.Name ? newContainerInfo.Name.replace('/', '') : serverId;
    const metadataPath3 = path.join(serverPath, 'metadata.json');
    if (await fs.pathExists(metadataPath3)) {
      const metadata = await fs.readJson(metadataPath3);
      metadata.containerName = actualContainerName;
      metadata.updatedAt = new Date().toISOString();
      await fs.writeJson(metadataPath3, metadata, { spaces: 2 });
    }

    // Broadcast server update
    setTimeout(() => broadcastServerUpdate(serverId), 2000);

    res.json({
      id: serverId,
      name: serverName,
      version: serverVersion,
      gamePort,
      migration: migrationInfo(metadata.udpStart, false),
      message: 'Server imported successfully'
    });
  } catch (err) {
    console.error('Import error:', err);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/servers - Create new server
app.post('/api/servers', async (req, res) => {
  try {
    const { name, version = 'LATEST', port } = req.body;
    const serverId = `bedrock-${Date.now()}`;
    const serverPath = getServerPath(serverId);
    const hostDataPath = await getHostDataPath();
    const hostServerPath = path.join(hostDataPath, serverId);

    // Create server directory
    await fs.ensureDir(serverPath);

    // Create metadata file
    const metadataPath = path.join(serverPath, 'metadata.json');
    const metadata = {
      name: name,
      version: version,
      memory: 2 * 1024 * 1024 * 1024, // 2GB default
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    await fs.writeJson(metadataPath, metadata, { spaces: 2 });

    // Find available port or use requested one
    let gamePort;
    if (port) {
      const requestedPort = parseInt(port);
      if (isNaN(requestedPort) || requestedPort < 1 || requestedPort > 65535) {
        return res.status(400).json({ error: 'Invalid port number' });
      }
      if (!(await isPortAvailable(requestedPort))) {
        return res.status(400).json({ error: `Port ${requestedPort} is already in use` });
      }
      gamePort = requestedPort;
    } else {
      gamePort = await findAvailablePort(19132);
    }

    // Pull the Docker image if not available
    try {
      console.log(`Pulling Docker image: ${BEDROCK_IMAGE}`);
      const stream = await docker.pull(BEDROCK_IMAGE);
      await new Promise((resolve, reject) => {
        docker.modem.followProgress(stream, (err, output) => {
          if (err) reject(err);
          else resolve(output);
        });
      });
      console.log(`Successfully pulled image: ${BEDROCK_IMAGE}`);
    } catch (pullErr) {
      console.error('Failed to pull Docker image:', pullErr);
      // Continue anyway, as the image might already exist or pull might fail but image is available
    }

    // Create container
    const container = await docker.createContainer(buildContainerConfig({ serverId, name, version, memory: metadata.memory, gamePort, udpStart: await getUdpStart(serverId, metadata), hostServerPath }));

    await container.start();

    // NetherNet: server.properties is only created on the first start.
    // Patch in the background (transport + server-udp-ports), then restart so it takes effect.
    (async () => {
      try {
        if (await waitForFile(path.join(serverPath, 'server.properties'))) {
          await applyNethernetProps(serverPath, metadata.udpStart);
          await container.restart();
          invalidateServerCache(serverId);
          setTimeout(() => broadcastServerUpdate(serverId), 5000);
        } else {
          console.warn(`server.properties not found for ${serverId}, NetherNet props not applied`);
        }
      } catch (e) {
        console.error('NetherNet setup failed:', e);
      }
    })();

    // Update metadata with actual container name
    const containerInfo = await container.inspect();
    const actualContainerName = containerInfo.Name ? containerInfo.Name.replace('/', '') : serverId;
    const metadataPath2 = path.join(serverPath, 'metadata.json');
    if (await fs.pathExists(metadataPath2)) {
      const metadata = await fs.readJson(metadataPath2);
      metadata.containerName = actualContainerName;
      metadata.updatedAt = new Date().toISOString();
      await fs.writeJson(metadataPath2, metadata, { spaces: 2 });
    }

    // Invalidate cache and broadcast server update
    invalidateServerCache();
    setTimeout(() => broadcastServerUpdate(serverId), 2000); // Wait for container to fully start

    res.json({
      id: serverId,
      name,
      version,
      gamePort,
      message: 'Server created successfully'
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/servers/:id/start - Start server
app.post('/api/servers/:id/start', async (req, res) => {
  try {
    const container = await getContainer(req.params.id);
    if (!container) return res.status(404).json({ error: 'Server not found' });

    // Try to start the container first
    try {
      await container.start();

      // Update metadata with actual container name
      const serverPath = getServerPath(req.params.id);
      const metadataPath = path.join(serverPath, 'metadata.json');
      if (await fs.pathExists(metadataPath)) {
        const metadata = await fs.readJson(metadataPath);
        const containerInfo = await container.inspect();
        const containerName = containerInfo.Name ? containerInfo.Name.replace('/', '') : req.params.id;
        metadata.containerName = containerName;
        metadata.updatedAt = new Date().toISOString();
        await fs.writeJson(metadataPath, metadata, { spaces: 2 });
        invalidateFileCache(metadataPath);
      }

      // Invalidate cache and broadcast server update
      invalidateServerCache(req.params.id);
      setTimeout(() => broadcastServerUpdate(req.params.id), 2000);
      res.json({ message: 'Server started' });
    } catch (startErr) {
      // Check if it's a port conflict error
      const errorMessage = startErr.message || '';
      if (errorMessage.includes('port is already allocated') || errorMessage.includes('Bind for') || errorMessage.includes('failed programming external connectivity')) {
        // Get container info
        const containerInfo = await container.inspect();

        // Find new available port
        const newGamePort = await findAvailablePort(19132);

        // Stop container if running (shouldn't be, but just in case)
        if (containerInfo.State.Running) {
          await container.stop();
        }

        // Remove old container
        await container.remove();

        // Create new container with updated port
        const serverId = req.params.id;
        const serverPath = getServerPath(serverId);
        const hostDataPath = await getHostDataPath();
        const hostServerPath = path.join(hostDataPath, serverId);

        // Read metadata for server info
        const metadataPath = path.join(serverPath, 'metadata.json');
        let metadata = {};
        if (await fs.pathExists(metadataPath)) {
          metadata = await fs.readJson(metadataPath);
        }

        // Get memory from metadata
        let memory = metadata.memory || 2 * 1024 * 1024 * 1024; // default 2GB

        const newContainer = await docker.createContainer(buildContainerConfig({ serverId, name: metadata.name || serverId, version: metadata.version || 'LATEST', memory, gamePort: newGamePort, udpStart: await getUdpStart(serverId, metadata), hostServerPath }));

        // Start the new container
        await newContainer.start();

        // Update metadata with actual container name
        const metadataPath2 = path.join(serverPath, 'metadata.json');
        if (await fs.pathExists(metadataPath2)) {
          const metadata = await fs.readJson(metadataPath2);
          const newContainerInfo = await newContainer.inspect();
          const containerName = newContainerInfo.Name ? newContainerInfo.Name.replace('/', '') : serverId;
          metadata.containerName = containerName;
          metadata.updatedAt = new Date().toISOString();
          await fs.writeJson(metadataPath2, metadata, { spaces: 2 });
        }

        res.json({
          message: 'Server started with updated port due to port conflict',
          gamePort: newGamePort,
          portsUpdated: true
        });
      } else {
        // Re-throw non-port related errors
        throw startErr;
      }
    }
  } catch (err) {
    console.error('Error starting server:', err);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/servers/:id/stop - Stop server
app.post('/api/servers/:id/stop', async (req, res) => {
  try {
    const container = await getContainer(req.params.id);
    if (!container) return res.status(404).json({ error: 'Server not found' });

    await container.stop();
    // Broadcast server update
    setTimeout(() => broadcastServerUpdate(req.params.id), 1000);
    res.json({ message: 'Server stopped' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/servers/:id/restart - Restart server
app.post('/api/servers/:id/restart', async (req, res) => {
  try {
    const container = await getContainer(req.params.id);
    if (!container) return res.status(404).json({ error: 'Server not found' });

    await container.restart();
    // Broadcast server update
    setTimeout(() => broadcastServerUpdate(req.params.id), 3000);
    res.json({ message: 'Server restarted' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/servers/:id/rename - Rename server
app.post('/api/servers/:id/rename', async (req, res) => {
  try {
    const { name } = req.body;
    if (!name || !name.trim()) {
      return res.status(400).json({ error: 'Server name is required' });
    }

    const serverId = req.params.id;
    const serverPath = getServerPath(serverId);
    const metadataPath = path.join(serverPath, 'metadata.json');

    // Ensure server directory exists
    if (!await fs.pathExists(serverPath)) {
      return res.status(404).json({ error: 'Server not found' });
    }

    // Read or create metadata
    let metadata = {};
    if (await fs.pathExists(metadataPath)) {
      metadata = await fs.readJson(metadataPath);
    }

    // Update the name
    metadata.name = name.trim();
    metadata.updatedAt = new Date().toISOString();

    // Save metadata
    await fs.writeJson(metadataPath, metadata, { spaces: 2 });

    // Broadcast server list update to all connected clients
    broadcastServerUpdate();

    // Get current container info
    const container = await getContainer(serverId);
    if (!container) {
      return res.status(404).json({ error: 'Container not found' });
    }

    const containerInfo = await container.inspect();
    const wasRunning = containerInfo.State.Running;

    // Stop container if running
    if (wasRunning) {
      await container.stop();
    }

    // Remove container
    await container.remove();

    // Find available port (reuse existing if possible)
    const gamePort = containerInfo.HostConfig.PortBindings['19132/udp']?.[0]?.HostPort || await findAvailablePort(19132);

    // Get memory from metadata
    let memory = metadata.memory || 2 * 1024 * 1024 * 1024; // default 2GB

    const hostDataPath = await getHostDataPath();
    const hostServerPath = path.join(hostDataPath, serverId);

    // Pull the Docker image if not available
    try {
      console.log(`Pulling Docker image: ${BEDROCK_IMAGE}`);
      const stream = await docker.pull(BEDROCK_IMAGE);
      await new Promise((resolve, reject) => {
        docker.modem.followProgress(stream, (err, output) => {
          if (err) reject(err);
          else resolve(output);
        });
      });
      console.log(`Successfully pulled image: ${BEDROCK_IMAGE}`);
    } catch (pullErr) {
      console.error('Failed to pull Docker image:', pullErr);
      // Continue anyway, as the image might already exist or pull might fail but image is available
    }

    // Create new container with updated server name
    const newContainer = await docker.createContainer(buildContainerConfig({ serverId, name: name.trim(), version: metadata.version || 'LATEST', memory, gamePort, udpStart: await getUdpStart(serverId, metadata), hostServerPath }));

    // Start container if it was running before
    if (wasRunning) {
      await newContainer.start();
    }

    // Update metadata with actual container name
    const newContainerInfo = await newContainer.inspect();
    const actualContainerName = newContainerInfo.Name ? newContainerInfo.Name.replace('/', '') : serverId;
    const metadataPath4 = path.join(serverPath, 'metadata.json');
    if (await fs.pathExists(metadataPath4)) {
      const metadata = await fs.readJson(metadataPath4);
      metadata.containerName = actualContainerName;
      metadata.updatedAt = new Date().toISOString();
      await fs.writeJson(metadataPath4, metadata, { spaces: 2 });
    }

    // Broadcast server update
    setTimeout(() => broadcastServerUpdate(serverId), wasRunning ? 3000 : 1000);

    res.json({
      message: 'Server renamed successfully',
      name: name.trim(),
      restarted: wasRunning
    });
  } catch (err) {
    console.error('Error renaming server:', err);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/servers/:id/version - Update server version
app.post('/api/servers/:id/version', async (req, res) => {
  try {
    const { version } = req.body;
    if (!version || !version.trim()) {
      return res.status(400).json({ error: 'Version is required' });
    }

    const serverId = req.params.id;
    const serverPath = getServerPath(serverId);
    const metadataPath = path.join(serverPath, 'metadata.json');

    // Ensure server directory exists
    if (!await fs.pathExists(serverPath)) {
      return res.status(404).json({ error: 'Server not found' });
    }

    // Get current container info
    const container = await getContainer(serverId);
    if (!container) {
      return res.status(404).json({ error: 'Container not found' });
    }

    const containerInfo = await container.inspect();
    const wasRunning = containerInfo.State.Running;

    // Stop container if running
    if (wasRunning) {
      await container.stop();
    }

    // Remove container
    await container.remove();

    // Update metadata
    let metadata = {};
    if (await fs.pathExists(metadataPath)) {
      metadata = await fs.readJson(metadataPath);
    }
    metadata.version = version.trim();
    metadata.updatedAt = new Date().toISOString();
    await fs.writeJson(metadataPath, metadata, { spaces: 2 });

    // Get memory from metadata
    let memory = metadata.memory || 2 * 1024 * 1024 * 1024; // default 2GB

    // Find available port (reuse existing if possible)
    const gamePort = containerInfo.HostConfig.PortBindings['19132/udp']?.[0]?.HostPort || await findAvailablePort(19132);

    const hostDataPath = await getHostDataPath();
    const hostServerPath = path.join(hostDataPath, serverId);

    // Create new container with updated version
    const newContainer = await docker.createContainer(buildContainerConfig({ serverId, name: metadata.name, version: version.trim(), memory, gamePort, udpStart: await getUdpStart(serverId, metadata), hostServerPath }));

    // Start container if it was running before
    if (wasRunning) {
      await newContainer.start();
    }

    // Update metadata with actual container name
    const newContainerInfo = await newContainer.inspect();
    const actualContainerName = newContainerInfo.Name ? newContainerInfo.Name.replace('/', '') : serverId;
    const metadataPath5 = path.join(serverPath, 'metadata.json');
    if (await fs.pathExists(metadataPath5)) {
      const metadata = await fs.readJson(metadataPath5);
      metadata.containerName = actualContainerName;
      metadata.updatedAt = new Date().toISOString();
      await fs.writeJson(metadataPath5, metadata, { spaces: 2 });
    }

    // Broadcast server update
    setTimeout(() => broadcastServerUpdate(serverId), wasRunning ? 5000 : 1000); // Longer wait for version updates

    res.json({
      message: 'Server version updated successfully',
      version: version.trim(),
      restarted: wasRunning
    });
  } catch (err) {
    console.error('Error updating server version:', err);
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/servers/:id/memory - Update server memory
app.put('/api/servers/:id/memory', async (req, res) => {
  try {
    const { memory } = req.body; // memory in MB
    if (!memory || memory < 256 || memory > 32768) {
      return res.status(400).json({ error: 'Memory must be between 256MB and 32768MB' });
    }

    const memoryBytes = memory * 1024 * 1024;
    const serverId = req.params.id;
    const serverPath = getServerPath(serverId);
    const metadataPath = path.join(serverPath, 'metadata.json');

    // Ensure server directory exists
    if (!await fs.pathExists(serverPath)) {
      return res.status(404).json({ error: 'Server not found' });
    }

    // Get container
    const container = await getContainer(serverId);
    if (!container) {
      return res.status(404).json({ error: 'Container not found' });
    }

    const containerInfo = await container.inspect();
    const wasRunning = containerInfo.State.Running;

    // Stop container if running
    if (wasRunning) {
      await container.stop();
    }

    // Remove container
    await container.remove();

    // Update metadata
    let metadata = {};
    if (await fs.pathExists(metadataPath)) {
      metadata = await fs.readJson(metadataPath);
    }
    metadata.memory = memoryBytes;
    metadata.updatedAt = new Date().toISOString();
    await fs.writeJson(metadataPath, metadata, { spaces: 2 });

    // Find available port (reuse existing if possible)
    const gamePort = containerInfo.HostConfig.PortBindings['19132/udp']?.[0]?.HostPort || await findAvailablePort(19132);

    const hostDataPath = await getHostDataPath();
    const hostServerPath = path.join(hostDataPath, serverId);

    // Pull the Docker image if not available
    try {
      console.log(`Pulling Docker image: ${BEDROCK_IMAGE}`);
      const stream = await docker.pull(BEDROCK_IMAGE);
      await new Promise((resolve, reject) => {
        docker.modem.followProgress(stream, (err, output) => {
          if (err) reject(err);
          else resolve(output);
        });
      });
      console.log(`Successfully pulled image: ${BEDROCK_IMAGE}`);
    } catch (pullErr) {
      console.error('Failed to pull Docker image:', pullErr);
      // Continue anyway, as the image might already exist or pull might fail but image is available
    }

    // Create new container with updated memory
    const newContainer = await docker.createContainer(buildContainerConfig({ serverId, name: metadata.name, version: metadata.version || 'LATEST', memory: memoryBytes, gamePort, udpStart: await getUdpStart(serverId, metadata), hostServerPath }));

    // Start container if it was running before
    if (wasRunning) {
      await newContainer.start();
    }

    // Update metadata with actual container name
    const newContainerInfo = await newContainer.inspect();
    const actualContainerName = newContainerInfo.Name ? newContainerInfo.Name.replace('/', '') : serverId;
    const metadataPath6 = path.join(serverPath, 'metadata.json');
    if (await fs.pathExists(metadataPath6)) {
      const metadata = await fs.readJson(metadataPath6);
      metadata.containerName = actualContainerName;
      metadata.updatedAt = new Date().toISOString();
      await fs.writeJson(metadataPath6, metadata, { spaces: 2 });
    }

    // Broadcast server update
    setTimeout(() => broadcastServerUpdate(serverId), wasRunning ? 5000 : 1000);

    res.json({
      message: 'Server memory updated successfully',
      memory: memory,
      memoryBytes: memoryBytes,
      restarted: wasRunning
    });
  } catch (err) {
    console.error('Error updating server memory:', err);
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/servers/:id/port - Update server port
app.put('/api/servers/:id/port', async (req, res) => {
  try {
    const { port, udpStart: udpStartInput } = req.body;
    const requestedPort = parseInt(port);

    if (!port || isNaN(requestedPort) || requestedPort < 1 || requestedPort > 65535) {
      return res.status(400).json({ error: 'Valid port number is required' });
    }

    let manualUdpStart;
    if (udpStartInput !== undefined && udpStartInput !== null && udpStartInput !== '') {
      manualUdpStart = parseInt(udpStartInput, 10);
    }

    const serverId = req.params.id;
    const serverPath = getServerPath(serverId);
    const hostDataPath = await getHostDataPath();
    const hostServerPath = path.join(hostDataPath, serverId);

    // Get current container info
    const container = await getContainer(serverId);
    if (!container) {
      return res.status(404).json({ error: 'Container not found' });
    }

    const containerInfo = await container.inspect();
    const wasRunning = containerInfo.State.Running;

    // The same port as the current one is allowed (e.g. only changing the UDP block)
    const currentHostPort = parseInt(containerInfo.HostConfig?.PortBindings?.['19132/udp']?.[0]?.HostPort, 10);
    if (requestedPort !== currentHostPort && !(await isPortAvailable(requestedPort))) {
      return res.status(400).json({ error: `Port ${requestedPort} is already in use` });
    }
    if (manualUdpStart !== undefined) {
      const udpErr = await validateUdpStart(serverId, manualUdpStart, requestedPort);
      if (udpErr) return res.status(400).json({ error: udpErr });
    }

    // Read metadata to preserve settings
    const metadataPath = path.join(serverPath, 'metadata.json');
    let metadata = {};
    if (await fs.pathExists(metadataPath)) {
      metadata = await fs.readJson(metadataPath);
    }

    // Stop and remove old container
    if (wasRunning) {
      await container.stop();
    }
    await container.remove();

    // Manual UDP block (optional); if not provided, the existing block is kept
    if (manualUdpStart !== undefined) {
      metadata.udpStart = manualUdpStart;
      await fs.writeJson(metadataPath, metadata, { spaces: 2 });
      invalidateFileCache(metadataPath);
    }

    // Create new container with NEW PORT
    const newContainer = await docker.createContainer(buildContainerConfig({ serverId, name: metadata.name || serverId, version: metadata.version || 'LATEST', memory: metadata.memory || 2 * 1024 * 1024 * 1024, gamePort: requestedPort, udpStart: await getUdpStart(serverId, metadata), hostServerPath }));

    // Start if it was running
    if (wasRunning) {
      await newContainer.start();
    }

    // Update metadata (optional, just to refresh timestamp)
    metadata.updatedAt = new Date().toISOString();
    metadata.containerName = (await newContainer.inspect()).Name.replace('/', '');
    await fs.writeJson(metadataPath, metadata, { spaces: 2 });

    // Broadcast update
    setTimeout(() => broadcastServerUpdate(serverId), wasRunning ? 3000 : 1000);

    res.json({
      message: 'Server port updated successfully',
      gamePort: requestedPort,
      udpPorts: [metadata.udpStart, metadata.udpStart + UDP_PORTS_PER_SERVER - 1],
      restarted: wasRunning
    });
  } catch (err) {
    console.error('Error updating server port:', err);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/servers/:id/healthcheck - Saved healthcheck settings + what the container actually runs
app.get('/api/servers/:id/healthcheck', async (req, res) => {
  try {
    const serverId = req.params.id;
    if (!await fs.pathExists(getServerPath(serverId))) {
      return res.status(404).json({ error: 'Server not found' });
    }
    const container = await getContainer(serverId);
    if (!container) {
      return res.status(404).json({ error: 'Container not found' });
    }

    const info = await container.inspect();
    const saved = readSavedHealthcheck(serverId);
    const desired = buildHealthcheckConfig(saved);

    res.json({
      ...saved,
      test: saved.test || '',
      defaultTest: AUTO_HEALTHCHECK_TEST,
      defaults: HEALTHCHECK_DEFAULTS,
      limits: HEALTHCHECK_LIMITS,
      health: info.State?.Health?.Status || 'none',
      lastOutput: lastHealthOutput(info),
      // true when the running container still has a different healthcheck (e.g. the image default)
      outdated: !healthcheckMatches(info.Config?.Healthcheck, desired)
    });
  } catch (err) {
    console.error('Error reading healthcheck:', err);
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/servers/:id/healthcheck - Save healthcheck settings and recreate the container.
// Docker cannot change a healthcheck on an existing container. Omitted fields keep their saved value,
// so an empty body re-applies the saved settings (also fixes containers created before this feature).
app.put('/api/servers/:id/healthcheck', async (req, res) => {
  try {
    const serverId = req.params.id;
    const serverPath = getServerPath(serverId);
    const metadataPath = path.join(serverPath, 'metadata.json');

    if (!await fs.pathExists(serverPath)) {
      return res.status(404).json({ error: 'Server not found' });
    }
    const container = await getContainer(serverId);
    if (!container) {
      return res.status(404).json({ error: 'Container not found' });
    }

    let metadata = {};
    if (await fs.pathExists(metadataPath)) {
      metadata = await fs.readJson(metadataPath);
    }

    let savedBase = {};
    try { savedBase = normalizeHealthcheck(metadata.healthcheck); } catch (e) {}
    let healthcheck;
    try {
      healthcheck = normalizeHealthcheck(req.body, savedBase);
    } catch (validationErr) {
      return res.status(400).json({ error: validationErr.message });
    }

    const containerInfo = await container.inspect();
    const wasRunning = !!containerInfo.State?.Running;

    // Save first so buildContainerConfig picks the new settings up
    metadata.healthcheck = healthcheck;
    metadata.updatedAt = new Date().toISOString();
    await fs.writeJson(metadataPath, metadata, { spaces: 2 });
    invalidateFileCache(metadataPath);

    if (wasRunning) {
      await container.stop();
    }
    await container.remove();

    // Keep port, memory, name and version exactly as they were
    const gamePort = containerInfo.HostConfig?.PortBindings?.['19132/udp']?.[0]?.HostPort || await findAvailablePort(19132);
    const memory = metadata.memory || containerInfo.HostConfig?.Memory || 2 * 1024 * 1024 * 1024;
    const hostServerPath = path.join(await getHostDataPath(), serverId);

    const newContainer = await docker.createContainer(buildContainerConfig({
      serverId,
      name: metadata.name || serverId,
      version: metadata.version || 'LATEST',
      memory,
      gamePort,
      udpStart: await getUdpStart(serverId, metadata),
      hostServerPath
    }));

    if (wasRunning) {
      await newContainer.start();
    }

    metadata.containerName = (await newContainer.inspect()).Name.replace('/', '');
    await fs.writeJson(metadataPath, metadata, { spaces: 2 });
    invalidateFileCache(metadataPath);
    invalidateServerCache(serverId);

    setTimeout(() => broadcastServerUpdate(serverId), wasRunning ? 3000 : 1000);

    res.json({
      message: 'Healthcheck updated',
      mode: healthcheck.mode,
      healthcheck,
      restarted: wasRunning
    });
  } catch (err) {
    console.error('Error updating healthcheck:', err);
    res.status(500).json({ error: err.message });
  }
});

// DELETE/POST /api/servers/:id/delete - Delete server
app.delete('/api/servers/:id/delete', async (req, res) => {
  await handleDeleteServer(req, res);
});

// For backward compatibility, also support POST
app.post('/api/servers/:id/delete', async (req, res) => {
  await handleDeleteServer(req, res);
});

async function handleDeleteServer(req, res) {
  try {
    const container = await getContainer(req.params.id);
    if (container) {
      try {
        // Try to stop the container if it's running
        const containerInfo = await container.inspect();
        if (containerInfo.State.Running) {
          await container.stop();
        }
        await container.remove();
      } catch (err) {
        // If container is already stopped, just remove it
        if (err.statusCode === 304 || err.message.includes('already in progress') || err.message.includes('already stopped')) {
          await container.remove();
        } else {
          throw err;
        }
      }
    }

    const serverPath = getServerPath(req.params.id);
    await fs.remove(serverPath);

    // Broadcast server update (server list changed)
    setTimeout(() => broadcastServerUpdate(), 1000);

    res.json({ message: 'Server deleted' });
  } catch (err) {
    console.error('Error in handleDeleteServer:', err);
    res.status(500).json({
      error: 'Failed to delete server',
      details: err.message
    });
  }
}

// GET /api/servers/:id/logs - Get server logs
app.get('/api/servers/:id/logs', async (req, res) => {
  try {
    const container = await getContainer(req.params.id);
    if (!container) return res.status(404).json({ error: 'Server not found' });

    const logs = await container.logs({
      stdout: true,
      stderr: true,
      tail: 100
    });

    const logLines = logs.toString().split('\n').filter(l => l.trim());
    res.json(logLines);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/servers/:id/command - Execute server command
app.post('/api/servers/:id/command', async (req, res) => {
  try {
    const { command } = req.body;
    const container = await getContainer(req.params.id);
    if (!container) return res.status(404).json({ error: 'Server not found' });

    // Use send-command script bundled with itzg/minecraft-bedrock-server
    const exec = await container.exec({
      Cmd: ['send-command', ...command.split(' ')],
      AttachStdout: true,
      AttachStderr: true
    });

    const stream = await exec.start();

    let output = '';
    stream.on('data', (chunk) => {
      output += chunk.toString();
    });

    await new Promise((resolve, reject) => {
      stream.on('end', resolve);
      stream.on('error', reject);
    });

    // Broadcast server details update (logs may have changed)
    setTimeout(() => broadcastServerDetails(req.params.id), 1000);

    res.json({
      response: output || 'Command sent successfully. Check server logs for output.',
      message: 'Command executed via send-command script'
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/servers/:id/players - Get player list using list command and logs
app.get('/api/servers/:id/players', async (req, res) => {
  try {
    const container = await getContainer(req.params.id);
    if (!container) return res.status(404).json({ error: 'Server not found' });

    // Check if container is running
    const containerInfo = await container.inspect();
    if (containerInfo.State.Status !== 'running') {
      return res.json([]);
    }

    let logs;
    try {
      // Send list command
      const exec = await container.exec({
        Cmd: ['send-command', 'list'],
        AttachStdout: true,
        AttachStderr: true
      });

      await exec.start();

      // Wait a bit for the command to execute
      await new Promise(resolve => setTimeout(resolve, 500));

      // Read recent logs to get the list output
      logs = await container.logs({
        stdout: true,
        stderr: true,
        tail: 20
      });
    } catch (err) {
      // If container operations fail (e.g., container stopped), return empty list
      return res.json([]);
    }

    const logText = logs.toString();

    const lines = logText.trim().split('\n');
    const players = [];

    // Find the LAST line with player list from the command output (most recent)
    let lastIndex = -1;
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].includes('players online:')) {
        lastIndex = i;
      }
    }

    if (lastIndex >= 0) {
      // Parse players from the last list output
      for (let i = lastIndex + 1; i < lines.length; i++) {
        const line = lines[i].trim();
        // Stop if it's a log line (starts with [ or >) or other messages
        if (line.startsWith('[') || line.startsWith('>') || line.includes('AutoCompaction') || line === '') {
          break;
        }
        if (line) {
          // Split by comma and clean each name
          const names = line.split(',').map(n => n.replace(/[^\x20-\x7E]/g, '').replace(/"/g, '').trim()).filter(n => n);
          players.push(...names.map(name => ({ name })));
        }
      }
    }

    // Load player cache
    let playerCache = {};
    const cachePath = path.join(getServerPath(req.params.id), 'player_cache.json');
    try {
      if (await fs.pathExists(cachePath)) {
        const cacheContent = await fs.readFile(cachePath, 'utf8');
        playerCache = JSON.parse(cacheContent);
      }
    } catch (err) {
      // Ignore
    }

    // Get XUID for each player from cache or external API
    for (const player of players) {
      if (playerCache[player.name]) {
        player.xuid = playerCache[player.name];
      } else {
        try {
          const response = await fetch(`https://mcprofile.io/api/v1/bedrock/gamertag/${encodeURIComponent(player.name)}`);
          if (response.ok) {
            const data = await response.json();
            player.xuid = data.xuid || null;
            playerCache[player.name] = player.xuid;
          } else {
            player.xuid = null;
          }
        } catch (err) {
          player.xuid = null;
        }
        // Add small delay to avoid rate limiting
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }

    // Save updated cache
    try {
      await fs.writeJson(cachePath, playerCache, { spaces: 2 });
    } catch (err) {
      // Ignore
    }

    // Check operators from permissions.json
    let permissions = [];
    try {
      const permissionsPath = path.join(getServerPath(req.params.id), 'permissions.json');
      if (await fs.pathExists(permissionsPath)) {
        const permissionsContent = await fs.readFile(permissionsPath, 'utf8');
        permissions = JSON.parse(permissionsContent);
      }
    } catch (err) {
      // Ignore
    }

    // Mark operators
    const operatorXuids = permissions.filter(p => p.permission === 'operator').map(p => p.xuid);
    players.forEach(player => {
      player.isOperator = player.xuid && operatorXuids.includes(player.xuid);
    });

    // Update the player count in the servers list for the sidebar
    // But since we can't modify state here, the frontend will handle it

    res.json(players);
  } catch (err) {
    console.error('Error getting players:', err);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/servers/:id/players/:playerName/kick - Kick player
app.post('/api/servers/:id/players/:playerName/kick', async (req, res) => {
  try {
    const { playerName } = req.params;
    const { reason } = req.body;
    const container = await getContainer(req.params.id);
    if (!container) return res.status(404).json({ error: 'Server not found' });

    const command = reason ? `kick "${playerName}" ${reason}` : `kick "${playerName}"`;
    const exec = await container.exec({
      Cmd: ['send-command', ...command.split(' ')],
      AttachStdout: true,
      AttachStderr: true
    });

    await exec.start();
    // Broadcast server details update (players may have changed)
    setTimeout(() => broadcastServerDetails(req.params.id), 1000);
    res.json({ message: `Player ${playerName} kicked` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/servers/:id/players/:playerName/ban - Ban player
app.post('/api/servers/:id/players/:playerName/ban', async (req, res) => {
  try {
    const { playerName } = req.params;
    const { reason } = req.body;
    const container = await getContainer(req.params.id);
    if (!container) return res.status(404).json({ error: 'Server not found' });

    const command = reason ? `ban "${playerName}" ${reason}` : `ban "${playerName}"`;
    const exec = await container.exec({
      Cmd: ['send-command', ...command.split(' ')],
      AttachStdout: true,
      AttachStderr: true
    });

    await exec.start();
    // Broadcast server details update (players may have changed)
    setTimeout(() => broadcastServerDetails(req.params.id), 1000);
    res.json({ message: `Player ${playerName} banned` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/servers/:id/players/:playerName/op - Make player operator
app.post('/api/servers/:id/players/:playerName/op', async (req, res) => {
  try {
    const { playerName } = req.params;
    const container = await getContainer(req.params.id);
    if (!container) return res.status(404).json({ error: 'Server not found' });

    const exec = await container.exec({
      Cmd: ['send-command', 'op', playerName],
      AttachStdout: true,
      AttachStderr: true
    });

    await exec.start();
    // Broadcast server details update (player permissions changed)
    setTimeout(() => broadcastServerDetails(req.params.id), 1000);
    res.json({ message: `Player ${playerName} is now an operator` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/servers/:id/players/:playerName/deop - Remove operator status
app.post('/api/servers/:id/players/:playerName/deop', async (req, res) => {
  try {
    const { playerName } = req.params;
    const container = await getContainer(req.params.id);
    if (!container) return res.status(404).json({ error: 'Server not found' });

    const exec = await container.exec({
      Cmd: ['send-command', 'deop', playerName],
      AttachStdout: true,
      AttachStderr: true
    });

    await exec.start();
    // Broadcast server details update (player permissions changed)
    setTimeout(() => broadcastServerDetails(req.params.id), 1000);
    res.json({ message: `Player ${playerName} is no longer an operator` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/servers/:id/files - List files
app.get('/api/servers/:id/files', async (req, res) => {
  try {
    const serverPath = getServerPath(req.params.id);
    const requestedPath = req.query.path || '/';
    const fullPath = path.join(serverPath, requestedPath);

    // Security: prevent path traversal
    if (!fullPath.startsWith(serverPath)) {
      return res.status(403).json({ error: 'Access denied' });
    }

    if (!await fs.pathExists(fullPath)) {
      return res.json([]);
    }

    const items = await fs.readdir(fullPath);
    const files = await Promise.all(items.map(async item => {
      const itemPath = path.join(fullPath, item);
      const stats = await fs.stat(itemPath);
      return {
        name: item,
        path: path.join(requestedPath, item),
        type: stats.isDirectory() ? 'directory' : 'file',
        size: stats.isFile() ? formatBytes(stats.size) : '-',
        modified: stats.mtime
      };
    }));

    res.json(files);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/servers/:id/files/download - Download file
app.get('/api/servers/:id/files/download', async (req, res) => {
  try {
    const serverPath = getServerPath(req.params.id);
    const filePath = path.join(serverPath, req.query.path);

    if (!filePath.startsWith(serverPath)) {
      return res.status(403).json({ error: 'Access denied' });
    }

    if (!await fs.pathExists(filePath)) {
      return res.status(404).json({ error: 'File not found' });
    }

    res.download(filePath);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/servers/:id/files - Delete file
app.delete('/api/servers/:id/files', async (req, res) => {
  try {
    const serverPath = getServerPath(req.params.id);
    const filePath = path.join(serverPath, req.query.path);

    if (!filePath.startsWith(serverPath)) {
      return res.status(403).json({ error: 'Access denied' });
    }

    await fs.remove(filePath);
    res.json({ message: 'File deleted' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/servers/:id/files/upload - Upload files
const upload = multer({ dest: './temp/uploads/' });

app.post('/api/servers/:id/files/upload', upload.array('files'), async (req, res) => {
  try {
    const serverPath = getServerPath(req.params.id);
    const targetPath = path.join(serverPath, req.query.path || '/');

    if (!targetPath.startsWith(serverPath)) {
      return res.status(403).json({ error: 'Access denied' });
    }

    await fs.ensureDir(targetPath);

    for (const file of req.files) {
      const destPath = path.join(targetPath, file.originalname);
      await fs.move(file.path, destPath, { overwrite: true });
    }

    res.json({ message: 'Files uploaded successfully' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/servers/:id/files/rename - Rename file
app.post('/api/servers/:id/files/rename', async (req, res) => {
  try {
    const { oldPath, newName } = req.body;
    const serverPath = getServerPath(req.params.id);
    const oldFullPath = path.join(serverPath, oldPath);
    const newFullPath = path.join(path.dirname(oldFullPath), newName);

    if (!oldFullPath.startsWith(serverPath) || !newFullPath.startsWith(serverPath)) {
      return res.status(403).json({ error: 'Access denied' });
    }

    await fs.move(oldFullPath, newFullPath);
    res.json({ message: 'File renamed successfully' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/servers/:id/files/content - Get file content
app.get('/api/servers/:id/files/content', async (req, res) => {
  try {
    const serverPath = getServerPath(req.params.id);
    const filePath = path.join(serverPath, req.query.path);

    if (!filePath.startsWith(serverPath)) {
      return res.status(403).json({ error: 'Access denied' });
    }

    const content = await fs.readFile(filePath, 'utf8');
    res.send(content);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/servers/:id/files/content - Update file content
app.put('/api/servers/:id/files/content', async (req, res) => {
  try {
    const { path: filePath, content } = req.body;
    const serverPath = getServerPath(req.params.id);
    const fullPath = path.join(serverPath, filePath);

    if (!fullPath.startsWith(serverPath)) {
      return res.status(403).json({ error: 'Access denied' });
    }

    await fs.writeFile(fullPath, content, 'utf8');
    res.json({ message: 'File saved successfully' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/servers/:id/files/folder - Create new folder
app.post('/api/servers/:id/files/folder', async (req, res) => {
  try {
    const { path: folderPath, name } = req.body;
    const serverPath = getServerPath(req.params.id);
    const fullPath = path.join(serverPath, folderPath, name);

    if (!fullPath.startsWith(serverPath)) {
      return res.status(403).json({ error: 'Access denied' });
    }

    await fs.ensureDir(fullPath);
    res.json({ message: 'Folder created successfully' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/servers/:id/backups - List backups
app.get('/api/servers/:id/backups', async (req, res) => {
  try {
    const serverPath = getServerPath(req.params.id);
    const backupPath = path.join(serverPath, 'backups');

    await fs.ensureDir(backupPath);

    const backups = await fs.readdir(backupPath);
    const backupList = await Promise.all(backups.map(async file => {
      const filePath = path.join(backupPath, file);
      const stats = await fs.stat(filePath);
      return {
        id: file.replace('.zip', ''),
        name: file,
        path: filePath,
        date: stats.mtime.toLocaleString(),
        size: formatBytes(stats.size)
      };
    }));

    res.json(backupList.reverse());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/servers/:id/backups - Create backup
app.post('/api/servers/:id/backups', async (req, res) => {
  try {
    const serverPath = getServerPath(req.params.id);
    const backupPath = path.join(serverPath, 'backups');
    const worldPath = path.join(serverPath, 'worlds');

    await fs.ensureDir(backupPath);

    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupFile = path.join(backupPath, `backup-${timestamp}.zip`);

    const output = fs.createWriteStream(backupFile);
    const archive = archiver('zip', { zlib: { level: 9 } });

    output.on('close', () => {
      res.json({
        message: 'Backup created',
        file: `backup-${timestamp}.zip`,
        size: formatBytes(archive.pointer())
      });
    });

    archive.on('error', (err) => {
      throw err;
    });

    archive.pipe(output);
    archive.directory(worldPath, 'worlds');
    archive.file(path.join(serverPath, 'server.properties'), { name: 'server.properties' });
    await archive.finalize();

  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/servers/:id/zip - Zip files/folders
app.post('/api/servers/:id/zip', express.json(), async (req, res) => {
  try {
    const { sourcePath, zipName } = req.body;
    const serverPath = getServerPath(req.params.id);
    const fullSourcePath = path.join(serverPath, sourcePath);
    const zipPath = path.join(serverPath, zipName);

    // Check if source exists
    if (!(await fs.pathExists(fullSourcePath))) {
      return res.status(404).json({ error: 'Source path not found' });
    }

    // Create a file to stream archive data to
    const output = fs.createWriteStream(zipPath);
    const archive = archiver('zip', {
      zlib: { level: 9 } // Maximum compression
    });

    output.on('close', () => {
      res.json({
        message: 'Archive created successfully',
        zipName: path.basename(zipPath),
        size: archive.pointer()
      });
    });

    archive.on('error', (err) => {
      throw err;
    });

    // Pipe archive data to the file
    archive.pipe(output);

    // Append files/directories to the archive
    const stats = await fs.lstat(fullSourcePath);
    if (stats.isDirectory()) {
      archive.directory(fullSourcePath, path.basename(fullSourcePath));
    } else {
      archive.file(fullSourcePath, { name: path.basename(fullSourcePath) });
    }

    // Finalize the archive
    await archive.finalize();

  } catch (err) {
    console.error('Zip error:', err);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/servers/:id/unzip - Unzip file
app.post('/api/servers/:id/unzip', express.json(), async (req, res) => {
  try {
    const { zipPath, extractPath } = req.body;
    const serverPath = getServerPath(req.params.id);
    const fullZipPath = path.join(serverPath, zipPath);
    const fullExtractPath = path.join(serverPath, extractPath || '');

    // Check if zip file exists
    if (!(await fs.pathExists(fullZipPath))) {
      return res.status(404).json({ error: 'Zip file not found' });
    }

    // Create extraction directory if it doesn't exist
    await fs.ensureDir(fullExtractPath);

    // Extract the zip file
    const zip = new AdmZip(fullZipPath);
    zip.extractAllTo(fullExtractPath, true);

    res.json({
      message: 'File extracted successfully',
      extractPath: fullExtractPath
    });

  } catch (err) {
    console.error('Unzip error:', err);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/servers/:id/backups/:backupId/restore - Restore backup
app.post('/api/servers/:id/backups/:backupId/restore', async (req, res) => {
  try {
    const serverPath = getServerPath(req.params.id);
    const backupFile = path.join(serverPath, 'backups', req.params.backupId + '.zip');

    if (!await fs.pathExists(backupFile)) {
      return res.status(404).json({ error: 'Backup not found' });
    }

    // Stop server before restore
    const container = await getContainer(req.params.id);
    if (container) {
      const info = await container.inspect();
      if (info.State.Running) {
        await container.stop();
      }
    }

    // Extract backup
    const zip = new AdmZip(backupFile);
    zip.extractAllTo(serverPath, true);

    // Restart server
    if (container) {
      await container.start();
    }

    res.json({ message: 'Backup restored successfully' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/servers/:id/config - Get server config
app.get('/api/servers/:id/config', async (req, res) => {
  try {
    const serverPath = getServerPath(req.params.id);
    const configPath = path.join(serverPath, 'server.properties');

    if (!await fs.pathExists(configPath)) {
      return res.json({});
    }

    const content = await fs.readFile(configPath, 'utf8');
    const config = {};

    content.split('\n').forEach(line => {
      if (line.trim() && !line.startsWith('#')) {
        const [key, value] = line.split('=');
        if (key && value !== undefined) {
          config[key.trim()] = value.trim();
        }
      }
    });

    res.json(config);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/servers/:id/config - Update server config
app.put('/api/servers/:id/config', async (req, res) => {
  try {
    const serverPath = getServerPath(req.params.id);
    const configPath = path.join(serverPath, 'server.properties');

    const lines = Object.entries(req.body).map(([key, value]) => `${key}=${value}`);
    await fs.writeFile(configPath, lines.join('\n'));

    // Broadcast server details update (config changed)
    setTimeout(() => broadcastServerDetails(req.params.id), 500);

    res.json({ message: 'Configuration saved' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/servers/:id/transport - Toggle transport layer (raknet / nethernet) in server.properties
app.put('/api/servers/:id/transport', async (req, res) => {
  try {
    const transport = String(req.body.transport || '').trim().toLowerCase();
    if (!['raknet', 'nethernet'].includes(transport)) {
      return res.status(400).json({ error: 'Transport must be "raknet" or "nethernet"' });
    }

    const serverId = req.params.id;
    const serverPath = getServerPath(serverId);
    const configPath = path.join(serverPath, 'server.properties');

    if (!await fs.pathExists(configPath)) {
      return res.status(404).json({ error: 'server.properties not found' });
    }

    // Update only the transport line, keep comments and other settings intact
    const content = await fs.readFile(configPath, 'utf8');
    const eol = content.includes('\r\n') ? '\r\n' : '\n';
    const lines = content.split(/\r?\n/);
    let found = false;

    for (let i = 0; i < lines.length; i++) {
      if (/^\s*transport\s*=/i.test(lines[i])) {
        lines[i] = `transport=${transport}`;
        found = true;
        break;
      }
    }

    if (!found) {
      // Insert before trailing empty line(s) so file formatting stays clean
      while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
      lines.push(`transport=${transport}`, '');
    }

    await fs.writeFile(configPath, lines.join(eol));

    invalidateFileCache(configPath);
    invalidateServerCache(serverId);

    // Optionally restart so the change takes effect
    let restarted = false;
    if (req.body.restart) {
      const container = await getContainer(serverId);
      if (container) {
        const info = await container.inspect();
        if (info.State.Running) {
          await container.restart();
          restarted = true;
        }
      }
    }

    setTimeout(() => broadcastServerUpdate(serverId), restarted ? 5000 : 500);

    res.json({ message: 'Transport updated', transport, restarted });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/settings - Manager settings (NetherNet public IP + WireGuard params)
app.get('/api/settings', async (req, res) => {
  try {
    const wg = await getWgSettings();
    res.json({
      publicIp: await getPublicIp(),
      udpRangeBase: UDP_RANGE_BASE,
      udpPortsPerServer: UDP_PORTS_PER_SERVER,
      wgPublicIface: wg.publicIface,
      wgInterface: wg.wgInterface,
      wgHomeIp: wg.homeIp
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/settings - Partial update. publicIp (optionally rewrite server.properties + restart) and/or WireGuard params
app.put('/api/settings', async (req, res) => {
  try {
    const body = req.body || {};
    const settings = await readSettings();
    const ifaceRe = /^[A-Za-z0-9_.-]{1,15}$/;

    if (body.publicIp !== undefined) {
      const publicIp = String(body.publicIp || '').trim();
      if (publicIp && !net.isIPv4(publicIp)) {
        return res.status(400).json({ error: 'Public IP must be an IPv4 address (e.g. 203.0.113.5), not a hostname' });
      }
      settings.publicIp = publicIp;
    }
    for (const [field, key] of [['wgPublicIface', 'wgPublicIface'], ['wgInterface', 'wgInterface']]) {
      if (body[field] !== undefined) {
        const v = String(body[field] || '').trim();
        if (!ifaceRe.test(v)) return res.status(400).json({ error: `Invalid interface name for ${field}` });
        settings[key] = v;
      }
    }
    if (body.wgHomeIp !== undefined) {
      const v = String(body.wgHomeIp || '').trim();
      if (!net.isIPv4(v)) return res.status(400).json({ error: 'WireGuard home IP must be an IPv4 address (e.g. 10.8.0.2)' });
      settings.wgHomeIp = v;
    }
    await writeSettings(settings);

    const updated = [];
    const restarted = [];
    if (body.publicIp !== undefined && body.apply !== false) {
      for (const id of await fs.readdir(DATA_DIR)) {
        try {
          const serverPath = getServerPath(id);
          const m = await fs.readJson(path.join(serverPath, 'metadata.json'));
          if (!m.udpStart) continue;
          if (!await fs.pathExists(path.join(serverPath, 'server.properties'))) continue;
          await applyNethernetProps(serverPath, m.udpStart);
          updated.push(id);

          if (body.restart) {
            const container = await getContainer(id);
            if (container) {
              const info = await container.inspect();
              if (info.State.Running) {
                await container.restart();
                restarted.push(id);
              }
            }
          }
        } catch (e) {
          // skip entries that are not servers
        }
      }
      invalidateServerCache();
      setTimeout(() => broadcastServerUpdate(), restarted.length ? 5000 : 500);
    }

    res.json({ message: 'Settings saved', publicIp: await getPublicIp(), updated, restarted });
  } catch (err) {
    console.error('Error saving settings:', err);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/wireguard - Generate PostUp/PostDown (VPS) from the ports published by all servers
app.get('/api/wireguard', async (req, res) => {
  try {
    const saved = await getWgSettings();
    const ifaceRe = /^[A-Za-z0-9_.-]{1,15}$/;
    const publicIface = String(req.query.publicIface || saved.publicIface).trim();
    const wgInterface = String(req.query.wgInterface || saved.wgInterface).trim();
    const homeIp = String(req.query.homeIp || saved.homeIp).trim();
    if (!ifaceRe.test(publicIface) || !ifaceRe.test(wgInterface)) {
      return res.status(400).json({ error: 'Invalid interface name' });
    }
    if (!net.isIPv4(homeIp)) {
      return res.status(400).json({ error: 'Home IP must be an IPv4 address (e.g. 10.8.0.2)' });
    }

    const { tcpRanges, udpRanges, servers } = await collectPublishedPorts();
    const { text, ufw } = buildWireguardRules({ publicIface, wgInterface, homeIp, tcpRanges, udpRanges });
    const fmt = ([a, b]) => (a === b ? `${a}` : `${a}-${b}`);
    res.json({
      text,
      ufw,
      tcp: tcpRanges.map(fmt),
      udp: udpRanges.map(fmt),
      servers: servers.map(x => ({ id: x.id, name: x.name, tcp: x.tcp, udp: x.udp.length }))
    });
  } catch (err) {
    console.error('Error generating WireGuard rules:', err);
    res.status(500).json({ error: err.message });
  }
});

// Utility functions
async function getDirectorySize(dirPath) {
  const files = await fs.readdir(dirPath);
  let size = 0;

  for (const file of files) {
    const filePath = path.join(dirPath, file);
    const stats = await fs.stat(filePath);

    if (stats.isDirectory()) {
      size += await getDirectorySize(filePath);
    } else {
      size += stats.size;
    }
  }

  return size;
}

function formatBytes(bytes) {
  if (bytes === 0) return '0 Bytes';
  const k = 1024;
  const sizes = ['Bytes', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return Math.round(bytes / Math.pow(k, i) * 100) / 100 + ' ' + sizes[i];
}

function formatUptime(startedAt) {
  const start = new Date(startedAt);
  const diff = Date.now() - start.getTime();
  const hours = Math.floor(diff / 3600000);
  const mins = Math.floor((diff % 3600000) / 60000);
  return `${hours}h ${mins}m`;
}

async function isPortAvailable(port) {
  const net = require('net');
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(port, '0.0.0.0', () => {
      server.close(() => resolve(true));
    });
    server.on('error', () => {
      resolve(false);
    });
  });
}

async function findAvailablePort(startPort) {
  const net = require('net');

  // First, get all currently allocated ports from running containers
  const containers = await docker.listContainers({ all: false }); // Only running containers
  const allocatedPorts = new Set();

  containers.forEach(c => {
    (c.Ports || []).forEach(p => {
      if (p.PublicPort) {
        allocatedPorts.add(p.PublicPort);
      }
    });
  });

  let port = startPort;
  while (true) {
    // Check if port is allocated by running containers
    if (allocatedPorts.has(port)) {
      port++;
      continue;
    }

    // Check if port can be bound by testing listen
    try {
      await new Promise((resolve, reject) => {
        const server = net.createServer();
        server.listen(port, '0.0.0.0', () => {
          server.close(() => resolve());
        });
        server.on('error', (err) => {
          if (err.code === 'EADDRINUSE') {
            reject(new Error('Port in use'));
          } else {
            reject(err);
          }
        });
      });
      return port;
    } catch (err) {
      if (err.message === 'Port in use') {
        port++;
        continue;
      }
      throw err;
    }
  }
}

// Serve login configuration
app.get('/api/config/login', (req, res) => {
  res.json({
    password: process.env.LOGIN_PASSWORD || 'minecraft123',
    maxAttempts: process.env.MAX_LOGIN_ATTEMPTS || 5,
    lockoutMinutes: process.env.LOGIN_LOCKOUT_MINUTES || 5
  });
});

// Serve upload configuration
app.get('/api/config/upload', (req, res) => {
  res.json({
    maxFileSize: 500 * 1024 * 1024, // 500MB in bytes
    maxFileSizeMB: 500,
    maxFileSizeGB: 0.5,
    supportedTypes: ['.mcaddon', '.mcpack', '.mcworld', '.mctemplate'],
    chunkedUpload: false,
    resumableUpload: false
  });
});

// ==================== ADDON MANAGEMENT ====================

// Helper: Get addon directories
const getAddonPaths = (serverId) => {
  const serverPath = getServerPath(serverId);
  return {
    behaviorPacks: path.join(serverPath, 'behavior_packs'),
    resourcePacks: path.join(serverPath, 'resource_packs'),
    worlds: path.join(serverPath, 'worlds')
  };
};

// Helper: Extract manifest from addon
async function extractManifest(addonPath) {
  try {
    const zip = new AdmZip(addonPath);
    const entries = zip.getEntries();
    const manifestEntry = entries.find(e => e.entryName === 'manifest.json' || e.entryName.endsWith('/manifest.json'));

    if (manifestEntry) {
      const content = manifestEntry.getData().toString();
      return JSON.parse(content);
    }
    return null;
  } catch (err) {
    console.error('Error extracting manifest:', err);
    return null;
  }
}

// Helper: Get world name from server config
async function getWorldName(serverId) {
  try {
    const serverPath = getServerPath(serverId);
    const configPath = path.join(serverPath, 'server.properties');

    if (await fs.pathExists(configPath)) {
      const content = await fs.readFile(configPath, 'utf8');
      const levelNameMatch = content.match(/level-name=(.+)/);
      return levelNameMatch ? levelNameMatch[1].trim() : 'Bedrock level';
    }
    return 'Bedrock level';
  } catch (err) {
    return 'Bedrock level';
  }
}

// Helper: Parse JSON with error handling for malformed Minecraft manifests
async function parseManifestJson(manifestPath) {
  try {
    const content = await fs.readFile(manifestPath, 'utf8');
    // Clean common JSON issues in Minecraft manifests:
    // - Trailing commas before closing braces/brackets
    // - Single-line comments (//)
    // - Multi-line comments (/* */)
    const cleanedContent = content
      .replace(/,(\s*[}\]])/g, '$1') // Remove trailing commas
      .replace(/\/\/.*/g, '') // Remove single-line comments
      .replace(/\/\*[\s\S]*?\*\//g, ''); // Remove multi-line comments
    return JSON.parse(cleanedContent);
  } catch (err) {
    throw new Error(`Failed to parse manifest: ${err.message}`);
  }
}

// Helper: Generate safe folder name from addon filename
function generatePackFolderName(addonName, suffix) {
  // Remove extension from addon filename
  let baseName = addonName.replace(/\.[^/.]+$/, '');

  // Sanitize name: replace spaces and special chars with underscores
  baseName = baseName
    .replace(/[^a-zA-Z0-9\s\-_]/g, '') // Remove special chars except space, dash, underscore
    .replace(/\s+/g, '_') // Replace spaces with underscores
    .replace(/_+/g, '_') // Replace multiple underscores with single
    .replace(/^_+|_+$/g, ''); // Trim underscores from start/end

  // Ensure baseName is not empty
  if (!baseName) {
    baseName = 'unknown_addon';
  }

  // Only add suffix if it's provided and not empty
  return suffix ? `${baseName}_${suffix}` : baseName;
}

// Helper: Generate unique folder name with conflict resolution
async function generateUniquePackFolderName(targetDir, manifest, suffix) {
  let baseName = generatePackFolderName(manifest, suffix);
  let finalName = baseName;
  let counter = 1;

  while (await fs.pathExists(path.join(targetDir, finalName))) {
    finalName = `${baseName}_${counter}`;
    counter++;
  }

  return finalName;
}

// GET /api/servers/:id/addons - List all addons
app.get('/api/servers/:id/addons', async (req, res) => {
  try {
    const paths = getAddonPaths(req.params.id);
    await fs.ensureDir(paths.behaviorPacks);
    await fs.ensureDir(paths.resourcePacks);

    const behaviorPacks = await fs.readdir(paths.behaviorPacks);
    const resourcePacks = await fs.readdir(paths.resourcePacks);

    const worldName = await getWorldName(req.params.id);
    const worldPath = path.join(paths.worlds, worldName);

    // Read enabled packs from world config
    let enabledBehaviorPacks = [];
    let enabledResourcePacks = [];

    const behaviorConfigPath = path.join(worldPath, 'world_behavior_packs.json');
    const resourceConfigPath = path.join(worldPath, 'world_resource_packs.json');

    if (await fs.pathExists(behaviorConfigPath)) {
      enabledBehaviorPacks = await fs.readJson(behaviorConfigPath);
    }

    if (await fs.pathExists(resourceConfigPath)) {
      enabledResourcePacks = await fs.readJson(resourceConfigPath);
    }

    // Create a map to combine addons by name
    const addonMap = new Map();

    // Process behavior packs
    await Promise.all(behaviorPacks.map(async pack => {
      const packPath = path.join(paths.behaviorPacks, pack);
      const stats = await fs.stat(packPath);

      let manifest = null;
      const manifestPath = path.join(packPath, 'manifest.json');
      if (await fs.pathExists(manifestPath)) {
        try {
          manifest = await parseManifestJson(manifestPath);
        } catch (err) {
          console.warn(`Failed to parse manifest for ${pack}:`, err.message);
          // Continue without manifest data
        }
      }

      const isEnabled = manifest && enabledBehaviorPacks.some(p => p.pack_id === manifest.header.uuid);

      if (!addonMap.has(pack)) {
        addonMap.set(pack, { name: pack, behaviorPack: null, resourcePack: null });
      }

      addonMap.get(pack).behaviorPack = {
        enabled: isEnabled,
        uuid: manifest?.header?.uuid || null,
        version: manifest?.header?.version || null,
        description: manifest?.header?.description || '',
        size: stats.isDirectory() ? await getDirectorySize(packPath) : stats.size,
        modified: stats.mtime,
        manifest: manifest
      };
    }));

    // Process resource packs
    await Promise.all(resourcePacks.map(async pack => {
      const packPath = path.join(paths.resourcePacks, pack);
      const stats = await fs.stat(packPath);

      let manifest = null;
      const manifestPath = path.join(packPath, 'manifest.json');
      if (await fs.pathExists(manifestPath)) {
        try {
          manifest = await parseManifestJson(manifestPath);
        } catch (err) {
          console.warn(`Failed to parse manifest for ${pack}:`, err.message);
          // Continue without manifest data
        }
      }

      const isEnabled = manifest && enabledResourcePacks.some(p => p.pack_id === manifest.header.uuid);

      if (!addonMap.has(pack)) {
        addonMap.set(pack, { name: pack, behaviorPack: null, resourcePack: null });
      }

      addonMap.get(pack).resourcePack = {
        enabled: isEnabled,
        uuid: manifest?.header?.uuid || null,
        version: manifest?.header?.version || null,
        description: manifest?.header?.description || '',
        size: stats.isDirectory() ? await getDirectorySize(packPath) : stats.size,
        modified: stats.mtime,
        manifest: manifest
      };
    }));

    // Create UUID map for dependency linking
    const uuidMap = new Map();
    addonMap.forEach((addon, name) => {
      if (addon.behaviorPack && addon.behaviorPack.uuid) {
        uuidMap.set(addon.behaviorPack.uuid, { type: 'behavior', name, addon });
      }
      if (addon.resourcePack && addon.resourcePack.uuid) {
        uuidMap.set(addon.resourcePack.uuid, { type: 'resource', name, addon });
      }
    });

    // Link addons by dependencies
    // Process behavior packs depending on resource packs
    addonMap.forEach((addon, name) => {
      if (addon.behaviorPack && addon.behaviorPack.manifest && addon.behaviorPack.manifest.dependencies) {
        for (const dep of addon.behaviorPack.manifest.dependencies) {
          if (uuidMap.has(dep.uuid)) {
            const depPack = uuidMap.get(dep.uuid);
            if (depPack.type === 'resource' && !addon.resourcePack) {
              addon.resourcePack = depPack.addon.resourcePack;
              // Remove the separate entry if names differ
              if (addonMap.has(depPack.name) && depPack.name !== name) {
                addonMap.delete(depPack.name);
              }
            }
          }
        }
      }
    });

    // Process resource packs depending on behavior packs
    addonMap.forEach((addon, name) => {
      if (addon.resourcePack && addon.resourcePack.manifest && addon.resourcePack.manifest.dependencies) {
        for (const dep of addon.resourcePack.manifest.dependencies) {
          if (uuidMap.has(dep.uuid)) {
            const depPack = uuidMap.get(dep.uuid);
            if (depPack.type === 'behavior' && !addon.behaviorPack) {
              addon.behaviorPack = depPack.addon.behaviorPack;
              // Remove the separate entry if names differ
              if (addonMap.has(depPack.name) && depPack.name !== name) {
                addonMap.delete(depPack.name);
              }
            }
          }
        }
      }
    });

    // Convert map to array
    const addons = Array.from(addonMap.values());

    res.json(addons);
  } catch (err) {
    console.error('Error listing addons:', err);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/servers/:id/addons/upload - Upload addon files
const addonUpload = multer({
  dest: './temp/addon-uploads/',
  limits: {
    fileSize: 500 * 1024 * 1024, // 500MB limit for large addon files
    files: 1 // Only one file at a time
  }
});

// OPTIONS handler for upload endpoint
app.options('/api/servers/:id/addons/upload', (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With, Content-Length');
  res.setHeader('Access-Control-Max-Age', '86400');
  res.setHeader('X-Max-Upload-Size', '500MB');
  res.setHeader('Accept-Ranges', 'bytes');
  res.status(200).end();
});

app.post('/api/servers/:id/addons/upload', addonUpload.single('addon'), async (req, res) => {
  res.setHeader('X-Max-Upload-Size', '500MB');
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('X-Upload-Progress', 'true');

  const serverId = req.params.id;
  const startTime = Date.now();

  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }

    const fileSize = req.file.size;
    const originalName = req.file.originalname;

    io.emit('upload-progress', {
      serverId,
      status: 'started',
      filename: originalName,
      size: fileSize,
      progress: 0
    });

    const paths = getAddonPaths(serverId);
    const ext = path.extname(originalName).toLowerCase();

    let targetDir;
    let addonType;

    if (ext === '.mcaddon') {
      addonType = 'mcaddon';
      targetDir = paths.behaviorPacks;
    } else if (ext === '.mcpack') {
      addonType = 'mcpack';
      targetDir = paths.resourcePacks;
    } else if (ext === '.mcworld') {
      addonType = 'mcworld';
      targetDir = paths.worlds;
    } else if (ext === '.mctemplate') {
      addonType = 'mctemplate';
      targetDir = paths.worlds;
    } else {
      await fs.remove(req.file.path);
      io.emit('upload-progress', {
        serverId,
        status: 'error',
        filename: originalName,
        error: 'Invalid file type. Only .mcaddon, .mcpack, .mcworld, and .mctemplate are supported'
      });
      return res.status(400).json({ error: 'Invalid file type. Only .mcaddon, .mcpack, .mcworld, and .mctemplate are supported' });
    }

    await fs.ensureDir(targetDir);

    io.emit('upload-progress', {
      serverId,
      status: 'processing',
      filename: originalName,
      progress: 25
    });

    if (ext === '.mcaddon') {
      const tempExtractPath = path.join('./temp', `extract-${Date.now()}`);
      await fs.ensureDir(tempExtractPath);

      const zip = new AdmZip(req.file.path);
      zip.extractAllTo(tempExtractPath, true);

      io.emit('upload-progress', {
        serverId,
        status: 'processing',
        filename: originalName,
        progress: 50
      });

      const extractedItems = await fs.readdir(tempExtractPath);
      let processedItems = 0;

      // Generate base name for this mcaddon file (without suffix)
      const baseName = path.basename(originalName, ext).replace(/[^a-zA-Z0-9\s\-_]/g, '').replace(/\s+/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '');
      const addonBaseName = baseName || 'unknown_addon';

      for (const item of extractedItems) {
        const itemPath = path.join(tempExtractPath, item);
        const stats = await fs.stat(itemPath);

        if (stats.isDirectory()) {
          if (item === 'behavior_packs' || item === 'behavior_pack') {
            const behaviorItems = await fs.readdir(itemPath);
            for (const pack of behaviorItems) {
              const sourcePath = path.join(itemPath, pack);
              const folderName = await generateUniquePackFolderName(paths.behaviorPacks, addonBaseName, '');
              const destPath = path.join(paths.behaviorPacks, folderName);
              await fs.copy(sourcePath, destPath, { overwrite: true });
              processedItems++;
            }
          } else if (item === 'resource_packs' || item === 'resource_pack') {
            const resourceItems = await fs.readdir(itemPath);
            for (const pack of resourceItems) {
              const sourcePath = path.join(itemPath, pack);
              const folderName = await generateUniquePackFolderName(paths.resourcePacks, addonBaseName, '');
              const destPath = path.join(paths.resourcePacks, folderName);
              await fs.copy(sourcePath, destPath, { overwrite: true });
              processedItems++;
            }
          } else {
            const manifestPath = path.join(itemPath, 'manifest.json');
            if (await fs.pathExists(manifestPath)) {
              try {
                const manifest = await parseManifestJson(manifestPath);
                const modules = manifest.modules || [];
                const isBehavior = modules.some(m => m.type === 'data' || m.type === 'javascript' || m.type === 'script');
                const targetPath = isBehavior ? paths.behaviorPacks : paths.resourcePacks;
                const folderName = await generateUniquePackFolderName(targetPath, addonBaseName, '');
                const destPath = path.join(targetPath, folderName);
                await fs.copy(itemPath, destPath, { overwrite: true });
                processedItems++;
              } catch (err) {
                const folderName = await generateUniquePackFolderName(paths.resourcePacks, addonBaseName, '');
                const destPath = path.join(paths.resourcePacks, folderName);
                await fs.copy(itemPath, destPath, { overwrite: true });
                processedItems++;
              }
            }
          }
        }
      }

      await fs.remove(tempExtractPath);
    } else if (ext === '.mcpack') {
      const baseName = path.basename(originalName, ext);
      const tempExtractPath = path.join('./temp', `extract-${Date.now()}`);
      await fs.ensureDir(tempExtractPath);

      const zip = new AdmZip(req.file.path);
      zip.extractAllTo(tempExtractPath, true);

      const extractedItems = await fs.readdir(tempExtractPath);
      const manifestPath = path.join(tempExtractPath, 'manifest.json');

      if (await fs.pathExists(manifestPath)) {
        // Direct content: create folder and move content into it
        const folderName = await generateUniquePackFolderName(targetDir, baseName, '');
        const newFolderPath = path.join(tempExtractPath, folderName);
        await fs.ensureDir(newFolderPath);

        // Move all items to new folder
        for (const item of extractedItems) {
          const src = path.join(tempExtractPath, item);
          const dest = path.join(newFolderPath, item);
          await fs.move(src, dest);
        }

        // Copy the new folder to targetDir
        await fs.copy(newFolderPath, path.join(targetDir, folderName), { overwrite: true });
      } else {
        // Assume folders: rename each folder
        for (const item of extractedItems) {
          const itemPath = path.join(tempExtractPath, item);
          const stats = await fs.stat(itemPath);
          if (stats.isDirectory()) {
            const folderName = await generateUniquePackFolderName(targetDir, baseName, '');
            const destPath = path.join(targetDir, folderName);
            await fs.copy(itemPath, destPath, { overwrite: true });
          }
        }
      }

      await fs.remove(tempExtractPath);
    } else if (ext === '.mcworld' || ext === '.mctemplate') {
      const worldName = path.basename(originalName, ext);
      const extractPath = path.join(targetDir, worldName);
      const zip = new AdmZip(req.file.path);
      zip.extractAllTo(extractPath, true);
    }

    io.emit('upload-progress', {
      serverId,
      status: 'processing',
      filename: originalName,
      progress: 75
    });

    await fs.remove(req.file.path);

    const duration = Date.now() - startTime;

    io.emit('upload-progress', {
      serverId,
      status: 'completed',
      filename: originalName,
      progress: 100,
      duration: duration
    });

    setTimeout(() => broadcastServerDetails(serverId), 500);

    res.json({
      message: 'Addon uploaded and extracted successfully',
      type: addonType,
      filename: originalName,
      duration: duration,
      size: fileSize
    });
  } catch (err) {
    const duration = Date.now() - startTime;
    const filename = req.file?.originalname || 'unknown';

    io.emit('upload-progress', {
      serverId,
      status: 'error',
      filename: filename,
      error: err.message,
      duration: duration
    });

    if (req.file) {
      await fs.remove(req.file.path).catch(() => {});
    }

    res.status(500).json({
      error: err.message,
      filename: filename,
      duration: duration
    });
  }
});

// POST /api/servers/:id/addons/:name/toggle - Enable/disable addon
app.post('/api/servers/:id/addons/:name/toggle', async (req, res) => {
  try {
    const { name } = req.params;
    const paths = getAddonPaths(req.params.id);

    // Get world path
    const worldName = await getWorldName(req.params.id);
    const worldPath = path.join(paths.worlds, worldName);
    await fs.ensureDir(worldPath);

    let toggledBehavior = false;
    let toggledResource = false;
    let behaviorEnabled = false;
    let resourceEnabled = false;

    // Handle behavior pack if it exists
    const behaviorPackPath = path.join(paths.behaviorPacks, name);
    if (await fs.pathExists(behaviorPackPath)) {
      const manifestPath = path.join(behaviorPackPath, 'manifest.json');
      if (await fs.pathExists(manifestPath)) {
        let manifest;
        try {
          manifest = await parseManifestJson(manifestPath);
        } catch (err) {
          console.warn(`Failed to parse manifest for behavior pack ${name}:`, err.message);
          // Continue without manifest data
        }

        if (manifest?.header?.uuid) {
          const uuid = manifest.header.uuid;
          const version = manifest.header.version;

          const configFile = path.join(worldPath, 'world_behavior_packs.json');
          let packs = [];
          if (await fs.pathExists(configFile)) {
            packs = await fs.readJson(configFile);
          }

          const packIndex = packs.findIndex(p => p.pack_id === uuid);

          if (packIndex >= 0) {
            // Disable - remove from list
            packs.splice(packIndex, 1);
            behaviorEnabled = false;
          } else {
            // Enable - add to list
            packs.push({
              pack_id: uuid,
              version: version
            });
            behaviorEnabled = true;
          }

          // Save config
          await fs.writeJson(configFile, packs, { spaces: 2 });
          toggledBehavior = true;
        }
      }
    }

    // Handle resource pack if it exists
    const resourcePackPath = path.join(paths.resourcePacks, name);
    if (await fs.pathExists(resourcePackPath)) {
      const manifestPath = path.join(resourcePackPath, 'manifest.json');
      if (await fs.pathExists(manifestPath)) {
        let manifest;
        try {
          manifest = await parseManifestJson(manifestPath);
        } catch (err) {
          console.warn(`Failed to parse manifest for resource pack ${name}:`, err.message);
          // Continue without manifest data
        }

        if (manifest?.header?.uuid) {
          const uuid = manifest.header.uuid;
          const version = manifest.header.version;

          const configFile = path.join(worldPath, 'world_resource_packs.json');
          let packs = [];
          if (await fs.pathExists(configFile)) {
            packs = await fs.readJson(configFile);
          }

          const packIndex = packs.findIndex(p => p.pack_id === uuid);

          if (packIndex >= 0) {
            // Disable - remove from list
            packs.splice(packIndex, 1);
            resourceEnabled = false;
          } else {
            // Enable - add to list
            packs.push({
              pack_id: uuid,
              version: version
            });
            resourceEnabled = true;
          }

          // Save config
          await fs.writeJson(configFile, packs, { spaces: 2 });
          toggledResource = true;
        }
      }
    }

    if (!toggledBehavior && !toggledResource) {
      return res.status(404).json({ error: 'Addon not found' });
    }

    // Broadcast server details update (addons changed)
    setTimeout(() => broadcastServerDetails(req.params.id), 500);

    let message = '';
    if (toggledBehavior && toggledResource) {
      message = behaviorEnabled || resourceEnabled ? 'Addon enabled' : 'Addon disabled';
    } else if (toggledBehavior) {
      message = behaviorEnabled ? 'Behavior pack enabled' : 'Behavior pack disabled';
    } else if (toggledResource) {
      message = resourceEnabled ? 'Resource pack enabled' : 'Resource pack disabled';
    }

    res.json({
      message: message,
      behaviorEnabled: behaviorEnabled,
      resourceEnabled: resourceEnabled
    });
  } catch (err) {
    console.error('Error toggling addon:', err);
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/servers/:id/addons/:name - Delete addon
app.delete('/api/servers/:id/addons/:name', async (req, res) => {
  try {
    const { name } = req.params;
    const paths = getAddonPaths(req.params.id);

    let deletedBehavior = false;
    let deletedResource = false;
    let disabledBehavior = false;
    let disabledResource = false;

    // Get world path for config management
    const worldName = await getWorldName(req.params.id);
    const worldPath = path.join(paths.worlds, worldName);
    await fs.ensureDir(worldPath);

    // Handle behavior pack if it exists
    const behaviorPackPath = path.join(paths.behaviorPacks, name);
    if (await fs.pathExists(behaviorPackPath)) {
      // Read manifest to get UUID
      let uuid = null;
      const manifestPath = path.join(behaviorPackPath, 'manifest.json');
      if (await fs.pathExists(manifestPath)) {
        try {
          const manifest = await parseManifestJson(manifestPath);
          uuid = manifest?.header?.uuid || null;
        } catch (err) {
          console.warn(`Failed to parse manifest for behavior pack ${name}:`, err.message);
          // Continue with deletion even if manifest can't be parsed
        }
      }

      // Disable from world config if enabled and we have UUID
      if (uuid) {
        const configFile = path.join(worldPath, 'world_behavior_packs.json');
        if (await fs.pathExists(configFile)) {
          let packs = await fs.readJson(configFile);
          const packIndex = packs.findIndex(p => p.pack_id === uuid);
          if (packIndex >= 0) {
            // Remove the pack from config (disable it)
            packs.splice(packIndex, 1);
            await fs.writeJson(configFile, packs, { spaces: 2 });
            disabledBehavior = true;
          }
        }
      }

      // Remove from filesystem
      await fs.remove(behaviorPackPath);
      deletedBehavior = true;
    }

    // Handle resource pack if it exists
    const resourcePackPath = path.join(paths.resourcePacks, name);
    if (await fs.pathExists(resourcePackPath)) {
      // Read manifest to get UUID
      let uuid = null;
      const manifestPath = path.join(resourcePackPath, 'manifest.json');
      if (await fs.pathExists(manifestPath)) {
        try {
          const manifest = await parseManifestJson(manifestPath);
          uuid = manifest?.header?.uuid || null;
        } catch (err) {
          console.warn(`Failed to parse manifest for resource pack ${name}:`, err.message);
          // Continue with deletion even if manifest can't be parsed
        }
      }

      // Disable from world config if enabled and we have UUID
      if (uuid) {
        const configFile = path.join(worldPath, 'world_resource_packs.json');
        if (await fs.pathExists(configFile)) {
          let packs = await fs.readJson(configFile);
          const packIndex = packs.findIndex(p => p.pack_id === uuid);
          if (packIndex >= 0) {
            // Remove the pack from config (disable it)
            packs.splice(packIndex, 1);
            await fs.writeJson(configFile, packs, { spaces: 2 });
            disabledResource = true;
          }
        }
      }

      // Remove from filesystem
      await fs.remove(resourcePackPath);
      deletedResource = true;
    }

    if (!deletedBehavior && !deletedResource) {
      return res.status(404).json({ error: 'Addon not found' });
    }

    let message = 'Addon deleted successfully';
    if (deletedBehavior && deletedResource) {
      message = 'Behavior pack and resource pack deleted successfully';
      if (disabledBehavior || disabledResource) {
        message += ' (previously active packs were disabled first)';
      }
    } else if (deletedBehavior) {
      message = 'Behavior pack deleted successfully';
      if (disabledBehavior) {
        message += ' (was disabled first)';
      }
    } else if (deletedResource) {
      message = 'Resource pack deleted successfully';
      if (disabledResource) {
        message += ' (was disabled first)';
      }
    }

    res.json({ message: message });
  } catch (err) {
    console.error('Error deleting addon:', err);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/servers/:id/worlds - List available worlds
app.get('/api/servers/:id/worlds', async (req, res) => {
  try {
    const paths = getAddonPaths(req.params.id);
    await fs.ensureDir(paths.worlds);

    const worlds = await fs.readdir(paths.worlds);
    const worldList = await Promise.all(worlds.map(async world => {
      const worldPath = path.join(paths.worlds, world);
      const stats = await fs.stat(worldPath);

      if (!stats.isDirectory()) return null;

      const size = await getDirectorySize(worldPath);

      // Check for level.dat to confirm it's a valid world
      const levelDatPath = path.join(worldPath, 'level.dat');
      const isValid = await fs.pathExists(levelDatPath);

      return {
        name: world,
        size: formatBytes(size),
        modified: stats.mtime,
        isValid
      };
    }));

    res.json(worldList.filter(w => w !== null));
  } catch (err) {
    console.error('Error listing worlds:', err);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/servers/:id/worlds/:worldName/enable - Enable world by setting level-name
app.post('/api/servers/:id/worlds/:worldName/enable', async (req, res) => {
  try {
    const { id, worldName } = req.params;
    const serverPath = getServerPath(id);
    const configPath = path.join(serverPath, 'server.properties');

    // Check if world exists
    const paths = getAddonPaths(id);
    const worldPath = path.join(paths.worlds, worldName);
    if (!await fs.pathExists(worldPath)) {
      return res.status(404).json({ error: 'World not found' });
    }

    // Read current config
    let configContent = '';
    if (await fs.pathExists(configPath)) {
      configContent = await fs.readFile(configPath, 'utf8');
    } else {
      return res.status(404).json({ error: 'Server configuration not found' });
    }

    // Update level-name
    const lines = configContent.split('\n');
    let levelNameUpdated = false;

    for (let i = 0; i < lines.length; i++) {
      if (lines[i].startsWith('level-name=')) {
        lines[i] = `level-name=${worldName}`;
        levelNameUpdated = true;
        break;
      }
    }

    // If level-name wasn't found, add it
    if (!levelNameUpdated) {
      lines.push(`level-name=${worldName}`);
    }

    // Write updated config
    await fs.writeFile(configPath, lines.join('\n'));

    // Restart server to apply changes
    const container = await getContainer(id);
    if (container) {
      const info = await container.inspect();
      if (info.State.Running) {
        await container.restart();
        // Broadcast server update after restart
        setTimeout(() => broadcastServerUpdate(id), 5000);
      }
    }

    res.json({
      message: `World "${worldName}" enabled successfully. Server restarted to apply changes.`
    });
  } catch (err) {
    console.error('Error enabling world:', err);
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/servers/:id/worlds/:worldName - Delete world
app.delete('/api/servers/:id/worlds/:worldName', async (req, res) => {
  try {
    const { id, worldName } = req.params;
    const serverPath = getServerPath(id);
    const configPath = path.join(serverPath, 'server.properties');

    // Check if world exists
    const paths = getAddonPaths(id);
    const worldPath = path.join(paths.worlds, worldName);
    if (!await fs.pathExists(worldPath)) {
      return res.status(404).json({ error: 'World not found' });
    }

    // Check if this is the currently active world
    if (await fs.pathExists(configPath)) {
      const configContent = await fs.readFile(configPath, 'utf8');
      const levelNameMatch = configContent.match(/level-name=(.+)/);
      const currentWorld = levelNameMatch ? levelNameMatch[1].trim() : 'Bedrock level';

      if (currentWorld === worldName) {
        return res.status(400).json({ error: 'Cannot delete the currently active world. Please enable another world first.' });
      }
    }

    // Delete the world directory
    await fs.remove(worldPath);

    res.json({
      message: `World "${worldName}" deleted successfully`
    });
  } catch (err) {
    console.error('Error deleting world:', err);
    res.status(500).json({ error: err.message });
  }
});

// ==================== END ADDON MANAGEMENT ====================

// WebSocket connection handling
io.on('connection', (socket) => {
  console.log('Client connected:', socket.id);

  // Send initial data to new client
  socket.on('request-initial-data', async () => {
    try {
      const containers = await docker.listContainers({ all: true });
      const bedrockServers = await Promise.all(containers.filter(c => {
        const imageName = (c.Image || "").toLowerCase();
        return imageName.includes("bedrock") || imageName.includes("minecraft") || imageName.includes("itzg/") || (c.Labels && (c.Labels["server-id"] || c.Labels["server-name"]));
      }).map(async c => {
        const hostDataPath = await getHostDataPath();
        const dataMount = c.Mounts?.find(m => m.Destination === '/data' || m.Destination === '/app/minecraft-data');
        const isManaged = (dataMount && dataMount.Source && dataMount.Source.startsWith(hostDataPath)) || (c.Labels && c.Labels["server-id"]);
        return { ...c, isManaged };
      }));

      const serverIds = bedrockServers.map(c => ({ id: (c.Labels && c.Labels['server-id']) || c.Id, managed: c.isManaged }));
      const servers = await Promise.all(serverIds.map(async s => { const info = await getCachedServerInfo(s.id); return info ? { ...info, managed: s.managed } : null; }));

      socket.emit('servers-update', servers.filter(s => s !== null));
    } catch (err) {
      console.error('Error sending initial data:', err);
    }
  });

  socket.on('disconnect', () => {
    console.log('Client disconnected:', socket.id);
  });
});

// Debounced broadcast function
const debouncedBroadcastServerUpdate = debounce(async (serverId = null) => {
  try {
    const containers = await docker.listContainers({ all: true });
    const bedrockServers = await Promise.all(containers.filter(c => {
        const imageName = (c.Image || "").toLowerCase();
        return imageName.includes("bedrock") || imageName.includes("minecraft") || imageName.includes("itzg/") || (c.Labels && (c.Labels["server-id"] || c.Labels["server-name"]));
      }).map(async c => {
        const hostDataPath = await getHostDataPath();
        const dataMount = c.Mounts?.find(m => m.Destination === '/data' || m.Destination === '/app/minecraft-data');
        const isManaged = (dataMount && dataMount.Source && dataMount.Source.startsWith(hostDataPath)) || (c.Labels && c.Labels["server-id"]);
        return { ...c, isManaged };
      }));

    const serverIds = bedrockServers.map(c => ({ id: (c.Labels && c.Labels['server-id']) || c.Id, managed: c.isManaged }));
    const servers = await Promise.all(serverIds.map(async s => { const info = await getCachedServerInfo(s.id); return info ? { ...info, managed: s.managed } : null; }));

    io.emit('servers-update', servers.filter(s => s !== null));

    // If specific server updated, also emit detailed data
    if (serverId) {
      await broadcastServerDetails(serverId);
    }
  } catch (err) {
    console.error('Error broadcasting server update:', err);
  }
}, 2000); // 2 second debounce

// Helper function to broadcast server updates
async function broadcastServerUpdate(serverId = null) {
  debouncedBroadcastServerUpdate(serverId);
}

// Helper function to broadcast server details with timeout
async function broadcastServerDetails(serverId) {
  try {
    await Promise.race([
      (async () => {
        const container = await getContainer(serverId);
        if (!container) return;

        const logs = await container.logs({
          stdout: true,
          stderr: true,
          tail: 50
        });
        const logLines = logs.toString().split('\n').filter(l => l.trim());

        let players = [];
        const containerInfo = await container.inspect();
        if (containerInfo.State.Status === 'running') {
          let logs;
          try {
            const exec = await container.exec({
              Cmd: ['send-command', 'list'],
              AttachStdout: true,
              AttachStderr: true
            });
            await exec.start();
            await new Promise(resolve => setTimeout(resolve, 300));
            logs = await container.logs({
              stdout: true,
              stderr: true,
              tail: 15
            });
          } catch (err) {
            return;
          }

          const logText = logs.toString();
          const lines = logText.trim().split('\n');
          const players_temp = [];

          let lastIndex = -1;
          for (let i = 0; i < lines.length; i++) {
            if (lines[i].includes('players online:')) {
              lastIndex = i;
            }
          }

          if (lastIndex >= 0) {
            for (let i = lastIndex + 1; i < lines.length; i++) {
              const line = lines[i].trim();
              if (line.startsWith('[') || line.startsWith('>') || line.includes('AutoCompaction') || line === '') {
                break;
              }
              if (line) {
                const names = line.split(',').map(n => n.replace(/[^\x20-\x7E]/g, '').replace(/"/g, '').trim()).filter(n => n);
                players_temp.push(...names.map(name => ({ name })));
              }
            }
          }

          let playerCache = {};
          const cachePath = path.join(getServerPath(serverId), 'player_cache.json');
          try {
            if (await fs.pathExists(cachePath)) {
              const cacheContent = await fs.readFile(cachePath, 'utf8');
              playerCache = JSON.parse(cacheContent);
            }
          } catch (err) {}

          const uncachedPlayers = players_temp.filter(p => !playerCache[p.name]);

          if (uncachedPlayers.length > 0) {
            const xuidResults = await fetchXuidsBatch(uncachedPlayers);

            for (const result of xuidResults) {
              playerCache[result.name] = result.xuid;
            }

            try {
              await fs.writeJson(cachePath, playerCache, { spaces: 2 });
            } catch (err) {}
          }

          players_temp.forEach(player => {
            if (playerCache[player.name]) {
              player.xuid = playerCache[player.name];
            }
          });

          let permissions = [];
          try {
            const permissionsPath = path.join(getServerPath(serverId), 'permissions.json');
            if (await fs.pathExists(permissionsPath)) {
              const permissionsContent = await fs.readFile(permissionsPath, 'utf8');
              permissions = JSON.parse(permissionsContent);
            }
          } catch (err) {}

          const operatorXuids = permissions.filter(p => p.permission === 'operator').map(p => p.xuid);
          players_temp.forEach(player => {
            player.isOperator = player.xuid && operatorXuids.includes(player.xuid);
          });

          players = players_temp;
        }

        let config = {};
        try {
          const serverPath = getServerPath(serverId);
          const configPath = path.join(serverPath, 'server.properties');
          if (await fs.pathExists(configPath)) {
            const content = await fs.readFile(configPath, 'utf8');
            content.split('\n').forEach(line => {
              if (line.trim() && !line.startsWith('#')) {
                const [key, value] = line.split('=');
                if (key && value !== undefined) {
                  config[key.trim()] = value.trim();
                }
              }
            });
          }
        } catch (err) {}

        io.emit('server-details-update', {
          serverId,
          logs: logLines,
          players,
          config
        });
      })(),
      new Promise((_, reject) => {
        setTimeout(() => reject(new Error('Broadcast timeout after 10 seconds')), 10000);
      })
    ]);
  } catch (err) {
    if (!err.message.includes('Broadcast timeout')) {
      console.error('Error broadcasting server details:', err);
    }
  }
}

// Start server
const PORT = process.env.PORT || 3001;
server.listen(PORT, async () => {
  await ensureTempDirs();
  console.log(`Bedrock Server Manager API running on port ${PORT}`);
  console.log('Login configuration:');
  console.log(`- Password: ${process.env.LOGIN_PASSWORD ? '[SET]' : '[DEFAULT]'}`);
  console.log(`- Max login attempts: ${process.env.MAX_LOGIN_ATTEMPTS || 5}`);
  console.log(`- Lockout duration: ${process.env.LOGIN_LOCKOUT_MINUTES || 5} minutes`);
  console.log(`- Session timeout: 24 hours (hardcoded)`);
  console.log(`Data directory: ${DATA_DIR}`);
  const startupIp = await getPublicIp();
  console.log(`NetherNet public IP: ${startupIp || '[NOT SET - set it with the Public IP button in the UI so clients outside the Docker network can connect]'}`);
  console.log(`Temp directory: ./temp/`);
  console.log(`WebSocket server ready for real-time updates`);
  watchHealthEvents();   // push Docker health changes through the websocket
});
