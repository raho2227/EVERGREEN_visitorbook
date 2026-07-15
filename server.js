const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const QRCode = require('qrcode');
const { Client, LocalAuth, MessageMedia } = require('whatsapp-web.js');

const PORT = Number(process.env.PORT || 3001);
const ROOT_DIR = __dirname;
const DATA_DIR = path.join(ROOT_DIR, 'data');
const AUTH_DIR = path.join(DATA_DIR, '.wwebjs_auth');
const LOG_DIR = path.join(ROOT_DIR, 'logs');
const LOG_FILE = path.join(LOG_DIR, 'whatsapp-debug.log');
const WELCOME_IMAGE_PATH = path.join(ROOT_DIR, 'public', 'assets', 'welcome.jpg');
const WELCOME_TEXT = `Welcome to Evergreen Industries 🌿

Thank you for visiting us.

We appreciate your time and look forward to working with you.

Team Evergreen Industries`;
const CHROME_CANDIDATES = [
  process.env.PUPPETEER_EXECUTABLE_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
].filter(Boolean);

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(LOG_DIR, { recursive: true });

const app = express();
app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.static(ROOT_DIR));

let client;
let currentQr = null;
let reconnectTimer = null;
let isInitializingClient = false;

const subscribers = new Set();
const waStatus = {
  status: 'connecting',
  detail: 'Starting WhatsApp client',
  qrAvailable: false,
  lastError: null,
  connectedNumber: null,
  queueSize: 0,
  lastUpdatedAt: new Date().toISOString()
};

function findBrowserExecutable() {
  return CHROME_CANDIDATES.find((browserPath) => fs.existsSync(browserPath)) || undefined;
}

function setStatus(nextStatus, detail, extra = {}) {
  waStatus.status = nextStatus;
  waStatus.detail = detail;
  waStatus.lastUpdatedAt = new Date().toISOString();
  if (Object.prototype.hasOwnProperty.call(extra, 'lastError')) {
    waStatus.lastError = extra.lastError;
  }
  if (Object.prototype.hasOwnProperty.call(extra, 'connectedNumber')) {
    waStatus.connectedNumber = extra.connectedNumber;
  }
  waStatus.qrAvailable = Boolean(currentQr);
  broadcastStatus();
}

function getStatusPayload() {
  return {
    status: waStatus.status,
    detail: waStatus.detail,
    qrAvailable: Boolean(currentQr),
    lastError: waStatus.lastError,
    connectedNumber: waStatus.connectedNumber,
    queueSize: 0,
    lastUpdatedAt: waStatus.lastUpdatedAt
  };
}

function broadcastStatus() {
  const payload = `data: ${JSON.stringify(getStatusPayload())}\n\n`;
  for (const subscriber of subscribers) {
    subscriber.write(payload);
  }
}

function logWhatsApp(entry) {
  const row = {
    timestamp: new Date().toISOString(),
    ...entry
  };
  fs.appendFileSync(LOG_FILE, `${JSON.stringify(row)}\n`);
  const level = row.success === false ? 'warn' : 'log';
  console[level]('[whatsapp]', row);
}

function normalizePhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length === 10) {
    return `91${digits}`;
  }
  if (digits.length >= 11 && digits.length <= 15) {
    return digits;
  }
  return '';
}

async function sendVisitorWelcome(payload) {
  const phoneNumber = typeof payload === 'object' ? payload?.phone : payload;
  const customMessage = typeof payload === 'object' ? payload?.message : null;
  const customAttachments = typeof payload === 'object' ? payload?.attachments : null;

  if (!client || waStatus.status !== 'connected') {
    logWhatsApp({
      phone: phoneNumber,
      success: false,
      warning: 'WhatsApp client offline. Skipping welcome message.'
    });
    return { success: false, skipped: true, reason: 'CLIENT_OFFLINE' };
  }

  const normalizedPhone = normalizePhone(phoneNumber);
  if (!normalizedPhone) {
    const error = new Error('Phone number is invalid');
    error.code = 'INVALID_NUMBER';
    throw error;
  }

  const numberId = await client.getNumberId(normalizedPhone);
  if (!numberId || !numberId._serialized) {
    const error = new Error('Phone number is not registered on WhatsApp');
    error.code = 'INVALID_NUMBER';
    throw error;
  }

  const chatId = numberId._serialized;
  const sentIds = [];
  let sentCustomAttachment = false;

  if (customAttachments && customAttachments.length > 0) {
    for (const att of customAttachments) {
      if (att.dataUrl) {
        try {
          const base64Data = att.dataUrl.split(',')[1];
          const mimeType = att.dataUrl.split(';')[0].split(':')[1];
          const media = new MessageMedia(mimeType, base64Data, att.fileName || 'attachment');
          const result = await client.sendMessage(chatId, media, { caption: att.caption });
          sentIds.push(result?.id?._serialized || null);
          sentCustomAttachment = true;
        } catch (error) {
          logWhatsApp({ phone: normalizedPhone, success: false, warning: 'Custom attachment send failed.', errorStack: error.stack });
        }
      }
    }
  }

  if (!sentCustomAttachment) {
    if (fs.existsSync(WELCOME_IMAGE_PATH)) {
      try {
        const media = MessageMedia.fromFilePath(WELCOME_IMAGE_PATH);
        const imageResult = await client.sendMessage(chatId, media);
        sentIds.push(imageResult?.id?._serialized || null);
      } catch (error) {
        logWhatsApp({
          phone: normalizedPhone,
          success: false,
          warning: 'Welcome image send failed. Continuing with text only.',
          errorStack: error.stack || error.message || String(error)
        });
      }
    } else {
      logWhatsApp({
        phone: normalizedPhone,
        success: false,
        warning: 'Welcome image file missing. Sending text only.'
      });
    }
  }

  const finalMessage = customMessage || WELCOME_TEXT;
  
  if (!sentCustomAttachment || (customMessage && !customAttachments.some(a => a.caption === customMessage))) {
    const textResult = await client.sendMessage(chatId, finalMessage);
    sentIds.push(textResult?.id?._serialized || null);
  }

  logWhatsApp({
    phone: normalizedPhone,
    success: true,
    messageType: sentCustomAttachment ? 'custom-attachment+text' : 'image+text',
    sentIds: sentIds.filter(Boolean)
  });

  return {
    success: true,
    sentIds: sentIds.filter(Boolean)
  };
}

function scheduleReconnect(reason = 'Disconnected from WhatsApp') {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
  }

  setStatus('disconnected', reason, { lastError: reason });
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    createWhatsAppClient().catch((error) => {
      console.error('Reconnect error:', error);
    });
  }, 5000);
}

function clearAuthData() {
  try {
    fs.rmSync(AUTH_DIR, { recursive: true, force: true });
  } catch (error) {
    console.error('Failed to clear auth data:', error);
  }
}

async function createWhatsAppClient() {
  if (isInitializingClient) {
    return;
  }

  isInitializingClient = true;
  currentQr = null;
  setStatus('connecting', 'Connecting to saved WhatsApp session', { lastError: null });

  try {
    if (client) {
      try {
        await client.destroy();
      } catch (error) {
        console.warn('Client destroy warning:', error.message);
      }
    }

    client = new Client({
      authStrategy: new LocalAuth({
        clientId: 'evergreen-visitor-book',
        dataPath: AUTH_DIR
      }),
      webVersionCache: {
        type: 'none'
      },
      puppeteer: {
        executablePath: findBrowserExecutable(),
        headless: 'new',
        args: [
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
          '--disable-gpu'
        ]
      }
    });

    client.on('qr', (qr) => {
      currentQr = qr;
      setStatus('disconnected', 'Scan QR code to connect WhatsApp', { lastError: null, connectedNumber: null });
    });

    client.on('loading_screen', (percent, message) => {
      setStatus('connecting', `Loading WhatsApp ${percent}% - ${message || 'Please wait'}`);
    });

    client.on('authenticated', () => {
      setStatus('connecting', 'WhatsApp authenticated, finishing setup');
    });

    client.on('ready', () => {
      currentQr = null;
      const info = client.info || {};
      setStatus('connected', 'WhatsApp connected', {
        lastError: null,
        connectedNumber: info.wid?.user || null
      });
    });

    client.on('auth_failure', (message) => {
      currentQr = null;
      clearAuthData();
      setStatus('disconnected', 'WhatsApp session expired. Please scan a new QR.', {
        lastError: message || 'Authentication failed',
        connectedNumber: null
      });
      scheduleReconnect('WhatsApp session expired. Waiting for a new QR.');
    });

    client.on('disconnected', (reason) => {
      currentQr = null;
      const normalizedReason = String(reason || '');
      if (normalizedReason.toUpperCase().includes('LOGOUT')) {
        clearAuthData();
        setStatus('disconnected', 'WhatsApp logged out. Scan a new QR to reconnect.', {
          lastError: normalizedReason,
          connectedNumber: null
        });
        scheduleReconnect('WhatsApp logged out. Preparing a new QR.');
        return;
      }
      scheduleReconnect(`WhatsApp disconnected: ${normalizedReason || 'Unknown reason'}`);
    });

    client.on('change_state', (stateName) => {
      if (stateName && waStatus.status !== 'connected') {
        setStatus('connecting', `WhatsApp state: ${stateName}`);
      }
    });

    await client.initialize();
  } finally {
    isInitializingClient = false;
  }
}

app.get('/api/whatsapp/status', (req, res) => {
  res.json(getStatusPayload());
});

app.get('/api/whatsapp/qr', async (req, res) => {
  if (!currentQr) {
    res.json({ qrDataUrl: null });
    return;
  }

  const qrDataUrl = await QRCode.toDataURL(currentQr, { margin: 1, width: 320 });
  res.json({ qrDataUrl });
});

app.get('/api/whatsapp/events', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive'
  });
  res.write(`data: ${JSON.stringify(getStatusPayload())}\n\n`);
  subscribers.add(res);
  req.on('close', () => {
    subscribers.delete(res);
  });
});

app.post('/api/whatsapp/reconnect', async (req, res) => {
  try {
    await createWhatsAppClient();
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

app.post('/api/whatsapp/send', async (req, res) => {
  try {
    const result = await sendVisitorWelcome(req.body);
    res.json(result);
  } catch (error) {
    const code = error.code || 'SEND_FAILED';
    const statusCode = code === 'INVALID_NUMBER' ? 400 : 503;
    logWhatsApp({
      phone: req.body?.phone || '',
      success: false,
      errorStack: error.stack || error.message || String(error)
    });
    res.status(statusCode).json({
      success: false,
      code,
      error: error.message
    });
  }
});

app.get('/api/whatsapp/logs', (req, res) => {
  try {
    const content = fs.existsSync(LOG_FILE) ? fs.readFileSync(LOG_FILE, 'utf8') : '';
    const rows = content.trim().split('\n').filter(Boolean).slice(-200).map((line) => JSON.parse(line));
    res.json(rows);
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.listen(PORT, () => {
  console.log(`Evergreen visitor book server listening on http://127.0.0.1:${PORT}`);
});

createWhatsAppClient().catch((error) => {
  console.error('Initial WhatsApp init error:', error);
  setStatus('disconnected', 'Failed to start WhatsApp client', { lastError: error.message });
});
