const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const QRCode = require('qrcode');
const { Client, LocalAuth, MessageMedia } = require('whatsapp-web.js');

const PORT = Number(process.env.PORT || 3001);
const ROOT_DIR = __dirname;
const DATA_DIR = path.join(ROOT_DIR, 'data');
const AUTH_DIR = path.join(DATA_DIR, '.wwebjs_auth');
const LOG_DIR = path.join(ROOT_DIR, 'logs');
const LOG_FILE = path.join(LOG_DIR, 'whatsapp-debug.log');
const STATE_FILE = path.join(DATA_DIR, 'whatsapp-state.json');
const WELCOME_IMAGE_PATH = path.join(ROOT_DIR, 'public', 'assets', 'welcome.jpg');
const RECENT_MESSAGE_TTL_MS = 24 * 60 * 60 * 1000;
const RETRY_DELAYS_MS = [1500, 4000, 8000];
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
app.use(express.json({ limit: '25mb' }));
app.use(express.static(ROOT_DIR));

let client;
let currentQr = null;
let reconnectTimer = null;
let isInitializingClient = false;
let activeChatId = null;

const subscribers = new Set();
const queue = [];
let queueProcessing = false;

const state = loadState();
const waStatus = {
  status: 'connecting',
  detail: 'Starting WhatsApp client',
  qrAvailable: false,
  lastError: null,
  connectedNumber: null,
  queueSize: 0,
  lastUpdatedAt: new Date().toISOString()
};

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch (error) {
    return {
      recentMessages: {}
    };
  }
}

function saveState() {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

function pruneRecentMessages() {
  const threshold = Date.now() - RECENT_MESSAGE_TTL_MS;
  for (const [key, entry] of Object.entries(state.recentMessages || {})) {
    if (!entry || !entry.timestamp || new Date(entry.timestamp).getTime() < threshold) {
      delete state.recentMessages[key];
    }
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function findBrowserExecutable() {
  return CHROME_CANDIDATES.find((browserPath) => fs.existsSync(browserPath)) || undefined;
}

function hashValue(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex').slice(0, 20);
}

function safeFileName(fileName, fallback = 'attachment') {
  const cleaned = String(fileName || fallback).replace(/[^\w.\-() ]+/g, '_').trim();
  return cleaned || fallback;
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
  waStatus.queueSize = queue.length + (queueProcessing ? 1 : 0);
  broadcastStatus();
}

function broadcastStatus() {
  const payload = `data: ${JSON.stringify(getStatusPayload())}\n\n`;
  for (const subscriber of subscribers) {
    subscriber.write(payload);
  }
}

function getStatusPayload() {
  return {
    status: waStatus.status,
    detail: waStatus.detail,
    qrAvailable: Boolean(currentQr),
    lastError: waStatus.lastError,
    connectedNumber: waStatus.connectedNumber,
    queueSize: waStatus.queueSize,
    lastUpdatedAt: waStatus.lastUpdatedAt
  };
}

function logWhatsAppOperation(entry) {
  const logEntry = {
    timestamp: new Date().toISOString(),
    ...entry
  };
  fs.appendFileSync(LOG_FILE, `${JSON.stringify(logEntry)}\n`);
  const level = logEntry.success === false ? 'error' : 'log';
  console[level]('[whatsapp]', logEntry);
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

async function getMediaFromAttachment(attachment) {
  if (!attachment) {
    return null;
  }

  if (attachment.dataUrl) {
    const match = String(attachment.dataUrl).match(/^data:(.*?);base64,(.*)$/);
    if (!match) {
      throw new Error('Invalid data URL attachment');
    }
    const mimeType = attachment.mimeType || match[1] || 'application/octet-stream';
    return new MessageMedia(mimeType, match[2], safeFileName(attachment.fileName));
  }

  if (attachment.url) {
    return MessageMedia.fromUrl(attachment.url, {
      unsafeMime: true,
      filename: safeFileName(attachment.fileName)
    });
  }

  throw new Error('Attachment requires either dataUrl or url');
}

function getWelcomeImageAttachment() {
  if (!fs.existsSync(WELCOME_IMAGE_PATH)) {
    return null;
  }

  return {
    type: 'image',
    fileName: path.basename(WELCOME_IMAGE_PATH),
    filePath: WELCOME_IMAGE_PATH
  };
}

async function getMediaForSend(attachment) {
  if (attachment?.filePath) {
    return MessageMedia.fromFilePath(attachment.filePath);
  }

  return getMediaFromAttachment(attachment);
}

async function sendImageWithCaptionFallback(chatId, imageAttachment, text, sentIds) {
  const imageMedia = await getMediaForSend(imageAttachment);

  try {
    const result = await client.sendMessage(chatId, imageMedia, {
      caption: text || undefined
    });
    sentIds.push(result?.id?._serialized || null);
    return { captionIncluded: true, sentTextSeparately: false };
  } catch (error) {
    logWhatsAppOperation({
      phone: chatId,
      messageType: 'image',
      success: false,
      duplicatePrevented: false,
      errorStack: error.stack || error.message || String(error),
      note: 'Caption send failed, retrying with image then text fallback'
    });

    const imageOnlyResult = await client.sendMessage(chatId, imageMedia);
    sentIds.push(imageOnlyResult?.id?._serialized || null);

    if (text) {
      const textResult = await client.sendMessage(chatId, text);
      sentIds.push(textResult?.id?._serialized || null);
    }

    return { captionIncluded: false, sentTextSeparately: Boolean(text) };
  }
}

function isTransientError(error) {
  const text = `${error?.name || ''} ${error?.message || ''} ${error?.stack || ''}`.toLowerCase();
  return [
    'timeout',
    'timed out',
    'protocol error',
    'socket hang up',
    'execution context was destroyed',
    'evaluation failed',
    'session closed',
    'target closed',
    'navigation',
    'rate',
    'too many requests',
    'network',
    'net::err',
    'disconnected'
  ].some((part) => text.includes(part));
}

async function sendMessageWithRetry(payload) {
  let attempt = 0;
  let lastError;

  while (attempt <= RETRY_DELAYS_MS.length) {
    try {
      return await performSend(payload);
    } catch (error) {
      lastError = error;
      if (!isTransientError(error) || attempt === RETRY_DELAYS_MS.length) {
        throw error;
      }
      await delay(RETRY_DELAYS_MS[attempt]);
      attempt += 1;
    }
  }

  throw lastError;
}

async function performSend(payload) {
  if (!client) {
    throw new Error('WhatsApp client is not initialized');
  }
  if (waStatus.status !== 'connected') {
    throw new Error('WhatsApp client is not connected');
  }

  const phone = normalizePhone(payload.phone);
  if (!phone) {
    const error = new Error('Invalid phone number');
    error.code = 'INVALID_NUMBER';
    throw error;
  }

  const numberId = await client.getNumberId(phone);
  if (!numberId || !numberId._serialized) {
    const error = new Error('Phone number is not registered on WhatsApp');
    error.code = 'INVALID_NUMBER';
    throw error;
  }

  const chatId = numberId._serialized;
  activeChatId = chatId;

  const text = String(payload.message || '').trim();
  const attachments = Array.isArray(payload.attachments) ? payload.attachments : [];
  const imageAttachment = attachments.find((attachment) => attachment.type === 'image') || getWelcomeImageAttachment();
  const documentAttachments = attachments.filter((attachment) => attachment.type === 'document');
  const sentIds = [];
  let imageSendResult = null;

  if (imageAttachment) {
    try {
      imageSendResult = await sendImageWithCaptionFallback(chatId, imageAttachment, text, sentIds);
    } catch (error) {
      logWhatsAppOperation({
        phone,
        messageType: 'image',
        success: false,
        duplicatePrevented: false,
        errorStack: error.stack || error.message || String(error),
        note: imageAttachment.filePath ? 'Configured welcome image failed, continuing with text message' : 'Requested image failed, continuing with text message'
      });

      if (text) {
        const textResult = await client.sendMessage(chatId, text);
        sentIds.push(textResult?.id?._serialized || null);
      }
    }
  } else if (text) {
    const result = await client.sendMessage(chatId, text);
    sentIds.push(result?.id?._serialized || null);
  }

  for (const attachment of documentAttachments) {
    const media = await getMediaFromAttachment(attachment);
    const result = await client.sendMessage(chatId, media, {
      sendMediaAsDocument: true,
      caption: attachment.caption || undefined
    });
    sentIds.push(result?.id?._serialized || null);
  }

  return {
    chatId,
    sentIds: sentIds.filter(Boolean),
    messageType: [
      imageAttachment ? 'image' : null,
      text && (!imageAttachment || imageSendResult?.sentTextSeparately) ? 'text' : null,
      documentAttachments.length ? 'document' : null
    ].filter(Boolean).join('+') || 'text'
  };
}

function buildDedupeKey(payload) {
  if (payload.dedupeKey) {
    return String(payload.dedupeKey);
  }
  return [
    normalizePhone(payload.phone),
    hashValue(payload.message || ''),
    hashValue(JSON.stringify(payload.attachments || []))
  ].join(':');
}

async function enqueueSend(payload) {
  return new Promise((resolve, reject) => {
    queue.push({ payload, resolve, reject });
    setStatus(waStatus.status, waStatus.detail);
    processQueue().catch((error) => {
      console.error('Queue processing error:', error);
    });
  });
}

async function processQueue() {
  if (queueProcessing) {
    return;
  }

  queueProcessing = true;
  setStatus(waStatus.status, waStatus.detail);

  while (queue.length) {
    const entry = queue.shift();
    const payload = entry.payload;
    const dedupeKey = buildDedupeKey(payload);
    const recent = state.recentMessages[dedupeKey];

    if (recent && recent.success) {
      const duplicateResult = {
        success: true,
        duplicatePrevented: true,
        dedupeKey,
        sentIds: recent.sentIds || []
      };
      logWhatsAppOperation({
        phone: normalizePhone(payload.phone),
        messageType: payload.messageType || 'text',
        success: true,
        duplicatePrevented: true,
        errorStack: null
      });
      entry.resolve(duplicateResult);
      setStatus(waStatus.status, waStatus.detail);
      continue;
    }

    try {
      const result = await sendMessageWithRetry(payload);
      state.recentMessages[dedupeKey] = {
        success: true,
        sentIds: result.sentIds,
        timestamp: new Date().toISOString()
      };
      pruneRecentMessages();
      saveState();
      logWhatsAppOperation({
        phone: normalizePhone(payload.phone),
        messageType: result.messageType,
        success: true,
        duplicatePrevented: false,
        errorStack: null
      });
      entry.resolve({
        success: true,
        duplicatePrevented: false,
        dedupeKey,
        ...result
      });
    } catch (error) {
      state.recentMessages[dedupeKey] = {
        success: false,
        timestamp: new Date().toISOString(),
        error: error.message
      };
      pruneRecentMessages();
      saveState();
      logWhatsAppOperation({
        phone: normalizePhone(payload.phone),
        messageType: payload.messageType || 'text',
        success: false,
        duplicatePrevented: false,
        errorStack: error.stack || error.message || String(error)
      });
      entry.reject(error);
    } finally {
      setStatus(waStatus.status, waStatus.detail);
    }
  }

  queueProcessing = false;
  setStatus(waStatus.status, waStatus.detail);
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

    client.on('ready', async () => {
      currentQr = null;
      try {
        const info = client.info || {};
        setStatus('connected', 'WhatsApp connected', {
          lastError: null,
          connectedNumber: info.wid?.user || null
        });
      } catch (error) {
        setStatus('connected', 'WhatsApp connected', { lastError: null });
      }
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
      activeChatId = null;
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
  const payload = req.body || {};
  const normalizedPhone = normalizePhone(payload.phone);
  const attachments = Array.isArray(payload.attachments) ? payload.attachments : [];
  const hasContent = Boolean(String(payload.message || '').trim()) || attachments.length > 0;

  if (!normalizedPhone) {
    res.status(400).json({
      success: false,
      code: 'INVALID_NUMBER',
      error: 'Phone number is invalid'
    });
    return;
  }

  if (!hasContent) {
    res.status(400).json({
      success: false,
      code: 'EMPTY_MESSAGE',
      error: 'Message or attachment is required'
    });
    return;
  }

  try {
    const result = await enqueueSend({
      ...payload,
      phone: normalizedPhone,
      messageType: attachments.length ? `${attachments.map((item) => item.type).join('+')}${payload.message ? '+text' : ''}` : 'text'
    });
    res.json(result);
  } catch (error) {
    const code = error.code || (isTransientError(error) ? 'TEMPORARY_FAILURE' : 'SEND_FAILED');
    const statusCode = code === 'INVALID_NUMBER' ? 400 : 503;
    res.status(statusCode).json({
      success: false,
      code,
      error: error.message,
      stack: error.stack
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
