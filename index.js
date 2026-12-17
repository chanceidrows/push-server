const express = require('express');
const cors = require('cors');
const webpush = require('web-push');
const admin = require('firebase-admin');

const app = express();

// بۆ بەردەوام بوونی هەموو داواکارییەکانی CORS (بە تایبەت PUT و PATCH)
app.use(cors({
  origin: '*',
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'x-webhook-secret'],
  optionsSuccessStatus: 200
}));

app.options('*', cors());

app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: true }));

const DB_URL = process.env.FIREBASE_DB_URL || 'https://prsyar-w-xalat-default-rtdb.firebaseio.com';
const SMS_WEBHOOK_SECRET = process.env.SMS_WEBHOOK_SECRET || 'XALAT_SMS_SECRET_2025';

// زانیارییەکانی SMS و WhatsApp (VerifyWay API)
const VERIFYWAY_API_KEY = process.env.VERIFYWAY_API_KEY || process.env.VERIFY_API_KEY || '';
const BULKSMS_SENDER_ID = (process.env.BULKSMS_SENDER_ID || 'xallat').toString().trim();
const BULKSMS_LANG = process.env.BULKSMS_LANG || 'en';
const BULKSMS_BASE_URL = 'https://api.bulksmsiraq.com/api/v1';

if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
  webpush.setVapidDetails(
    'mailto:admin@xalat.app',
    process.env.VAPID_PUBLIC_KEY,
    process.env.VAPID_PRIVATE_KEY
  );
}

// چالاککردنی Firebase Admin بە ڕێگەی Service Account بۆ ئەوەی هیچ کێشەیەکی 401 نەمێنێت
let firebaseAdminReady = false;
try {
  if (process.env.FIREBASE_SERVICE_ACCOUNT) {
    const rawSa = process.env.FIREBASE_SERVICE_ACCOUNT.trim();
    const serviceAccount = JSON.parse(rawSa);
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
      databaseURL: DB_URL
    });
    firebaseAdminReady = true;
    console.log('✅ Firebase Admin initialized successfully.');
  } else {
    console.warn('⚠️ FIREBASE_SERVICE_ACCOUNT is not set in Render Environment Variables!');
  }
} catch (err) {
  console.error('❌ Failed to initialize Firebase Admin:', err.message);
}

// فەنکشنە نوێیەکان کە ڕاستەوخۆ Firebase Admin بەکاردەهێنن لە جیاتی fetch
async function fbGet(path) {
  const clean = path.replace(/^\/+|\/+$/g, '');
  if (firebaseAdminReady) {
    const snap = await admin.database().ref(clean).once('value');
    return snap.val();
  }
  const res = await fetch(`${DB_URL}/${clean}.json`);
  if (!res.ok) throw new Error(`Firebase GET failed: ${res.status}`);
  return await res.json();
}

async function fbPatch(path, data) {
  const clean = path.replace(/^\/+|\/+$/g, '');
  if (firebaseAdminReady) {
    await admin.database().ref(clean).update(data);
    return data;
  }
  const res = await fetch(`${DB_URL}/${clean}.json`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data)
  });
  if (!res.ok) throw new Error(`Firebase PATCH failed: ${res.status}`);
  return await res.json();
}

async function fbSet(path, data) {
  const clean = path.replace(/^\/+|\/+$/g, '');
  if (firebaseAdminReady) {
    await admin.database().ref(clean).set(data);
    return data;
  }
  const res = await fetch(`${DB_URL}/${clean}.json`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data)
  });
  if (!res.ok) throw new Error(`Firebase PUT failed: ${res.status}`);
  return await res.json();
}

const MAX_HEARTS = 10;

function normalizeDigits(str = '') {
  const map = {
    '٠': '0', '١': '1', '٢': '2', '٣': '3', '٤': '4',
    '٥': '5', '٦': '6', '٧': '7', '٨': '8', '٩': '9',
    '۰': '0', '۱': '1', '۲': '2', '۳': '3', '۴': '4',
    '۵': '5', '۶': '6', '۷': '7', '۸': '8', '۹': '9'
  };
  return String(str).replace(/[٠-٩۰-۹]/g, d => map[d] || d);
}

// ژمارەی کۆتایی 10 دیگیت وەک 7503793203 (بێ سفری سەرەتا و بێ 964)
function normalizePhone(phone = '') {
  const digits = normalizeDigits(phone).replace(/\D/g, '');
  if (digits.length >= 10) return digits.slice(-10);
  return digits;
}

// ژمارەی نێودەوڵەتی بۆ APIـی BulkSMS / VerifyWay (نموونە: 9647503793203)
function formatIntlPhone(phone = '') {
  const norm = normalizePhone(phone);
  if (!norm) return '';
  return `964${norm}`;
}

function generateOtpCode() {
  return String(Math.floor(100000 + Math.random() * 900000));
}

function extractSenderAndAmount(text = '') {
  const clean = normalizeDigits(text);

  let amount = 0;
  const amountPatterns = [
    /(?:بڕی|مبلغ|amount|iqd|دینار|دينار)\s*[:\-]?\s*([0-9][0-9,\.\s]*)/i,
    /([0-9][0-9,\.\s]*)\s*(?:iqd|دینار|دينار)/i,
    /(?:received|وەرگیرا|تم استلام)\s*([0-9][0-9,\.\s]*)/i
  ];
  for (const pat of amountPatterns) {
    const m = clean.match(pat);
    if (m && m[1]) {
      const val = parseFloat(m[1].replace(/[,\s]/g, ''));
      if (!isNaN(val) && val > 0) {
        amount = val;
        break;
      }
    }
  }

  let sender = '';
  const phoneMatch = clean.match(/(?:\+?964|0)?(7[0-9]{9})/);
  if (phoneMatch && phoneMatch[1]) {
    sender = phoneMatch[1];
  } else {
    const fromMatch = clean.match(/(?:from|لە لایەن|من)\s*[:\-]?\s*([^\n\r,،]+)/i);
    if (fromMatch && fromMatch[1]) {
      sender = fromMatch[1].trim();
    }
  }

  return { amount, sender };
}

function detectCarrier(text = '') {
  const t = String(text || '').toLowerCase();
  if (t.includes('fastpay') || t.includes('فاست')) return 'fastpay';
  if (t.includes('fib') || t.includes('first iraqi')) return 'fib';
  if (t.includes('zain') || t.includes('زین') || t.includes('زين')) return 'zaincash';
  if (t.includes('asia') || t.includes('ئاسیا') || t.includes('اسيا')) return 'asiacell';
  if (t.includes('korek') || t.includes('کۆڕەک') || t.includes('كورك')) return 'korek';
  return 'unknown';
}

async function findUserKeyByPhone(normalizedPhone) {
  const users = (await fbGet('users')) || {};
  if (!normalizedPhone) return null;

  if (users[normalizedPhone]) {
    return { key: normalizedPhone, user: users[normalizedPhone] };
  }

  const targetLower = String(normalizedPhone).toLowerCase();
  const targetNorm = normalizePhone(normalizedPhone);

  for (const [k, u] of Object.entries(users)) {
    if (!u || typeof u !== 'object') continue;
    const uPhoneNorm = normalizePhone(u.phone || u.id || k);
    if ((targetNorm && uPhoneNorm === targetNorm) || String(k).toLowerCase() === targetLower) {
      return { key: k, user: u };
    }
  }
  return null;
}

// ناردنی کۆدی OTP لە ڕێگەی BulkSMS Iraq API (یەکەم جار WhatsApp یان SMS بە Fallback)
async function sendBulkSmsOtp(intlPhone, channel = 'whatsapp') {
  if (!VERIFYWAY_API_KEY) {
    return { sent: false, reason: 'VERIFYWAY_API_KEY not configured in Render Environment' };
  }

  const sendToMessage = `کۆدی دڵنیاکردنەوەی هەژمارەکەت لە پرسیار و خەڵات بریتییە لە: {{code}}`;

  try {
    const payload = {
      recipient: intlPhone,
      sender_id: BULKSMS_SENDER_ID,
      type: channel === 'sms' ? 'sms' : 'whatsapp',
      message: sendToMessage,
      lang: BULKSMS_LANG,
      fallback: 'sms'
    };

    const res = await fetch(`${BULKSMS_BASE_URL}/otp/send`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${VERIFYWAY_API_KEY}`,
        'Content-Type': 'application/json',
        'Accept': 'application/json'
      },
      body: JSON.stringify(payload)
    });

    const data = await res.json().catch(() => ({}));
    console.log(`[BULKSMS OTP SENT] ${intlPhone}`, JSON.stringify(data));

    if (res.ok && (data.status === 'success' || data.id || data.verification_id)) {
      return {
        sent: true,
        verification_id: data.id || data.verification_id || data.data?.id || null,
        raw: data
      };
    }

    return {
      sent: false,
      reason: data.message || data.error || `HTTP ${res.status}`,
      raw: data
    };
  } catch (err) {
    console.error('[BULKSMS OTP ERROR]', err.message);
    return { sent: false, reason: err.message };
  }
}

// ==========================================
// 1. ناردنی کۆدی OTP (Send OTP)
// ==========================================
async function handleSendOtp(req, res) {
  try {
    const body = req.body || {};
    const rawPhone = body.phone || body.e164Phone || body.mobile || '';
    const normalizedPhone = normalizePhone(rawPhone);
    const intlPhone = formatIntlPhone(rawPhone);
    const email = (body.email || '').trim().toLowerCase();
    const channel = (body.channel || 'whatsapp').toLowerCase();
    const purpose = body.purpose || 'register';

    console.log('OTP Request received:', {
      rawPhone,
      normalizedPhone,
      intlPhone,
      email,
      channel,
      purpose
    });

    if (!normalizedPhone || normalizedPhone.length < 10) {
      return res.status(400).json({
        ok: false,
        success: false,
        error: 'تکایە ژمارەی مۆبایل بە دروستی بنووسە (١٠ ژمارە).'
      });
    }

    const code = generateOtpCode();
    const expiresAt = Date.now() + 5 * 60 * 1000; // 5 خولەک

    const apiRes = await sendBulkSmsOtp(intlPhone, channel);

    const otpRecord = {
      code,
      phone: normalizedPhone,
      intlPhone,
      email,
      channel,
      purpose,
      verification_id: apiRes.verification_id || null,
      provider: apiRes.sent ? 'bulksms' : 'local',
      verified: false,
      createdAt: Date.now(),
      expiresAt
    };

    await fbSet(`otp_codes/${normalizedPhone}`, otpRecord);

    return res.status(200).json({
      ok: true,
      success: true,
      sent: apiRes.sent,
      provider: otpRecord.provider,
      phone: normalizedPhone,
      message: apiRes.sent
        ? 'کۆدی دڵنیاکردنەوە بە سەرکەوتوویی نێردرا.'
        : 'کۆدەکە ئامادەکرا، تکایە کۆدەکە بنووسە.',
      debugCode: !apiRes.sent ? code : undefined
    });
  } catch (err) {
    console.error('[SEND OTP ERROR]', err);
    return res.status(500).json({
      ok: false,
      success: false,
      error: err.message || 'هەڵەیەک لە سێرڤەر ڕوویدا لە کاتی ناردنی کۆد.'
    });
  }
}

// ==========================================
// 2. دڵنیاکردنەوەی کۆدی OTP (Verify OTP)
// ==========================================
async function handleVerifyOtp(req, res) {
  try {
    const body = req.body || {};
    const rawPhone = body.phone || body.e164Phone || body.mobile || '';
    const inputCode = normalizeDigits(String(body.code || body.otp || '')).trim();
    const normalizedPhone = normalizePhone(rawPhone);
    const intlPhone = formatIntlPhone(rawPhone);

    if (!normalizedPhone || !inputCode) {
      return res.status(400).json({
        ok: false,
        success: false,
        error: 'ژمارەی مۆبایل و کۆدی دڵنیاکردنەوە پێویستن.'
      });
    }

    const record = await fbGet(`otp_codes/${normalizedPhone}`);
    if (!record) {
      return res.status(404).json({
        ok: false,
        success: false,
        error: 'هیچ کۆدێک بۆ ئەم ژمارەیە نەدۆزرایەوە، تکایە دووبارە داوای بکە.'
      });
    }

    if (record.expiresAt && Date.now() > record.expiresAt) {
      return res.status(400).json({
        ok: false,
        success: false,
        error: 'کاتی کۆدەکە بەسەرچووە، تکایە کۆدێکی نوێ داوا بکە.'
      });
    }

    if (record.provider === 'bulksms' && VERIFYWAY_API_KEY) {
      const verifyPayload = {
        recipient: intlPhone,
        code: inputCode
      };
      if (record.verification_id) {
        verifyPayload.id = record.verification_id;
        verifyPayload.verification_id = record.verification_id;
      }

      const verifyRes = await fetch(`${BULKSMS_BASE_URL}/otp/verify`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${VERIFYWAY_API_KEY}`,
          'Content-Type': 'application/json',
          'Accept': 'application/json'
        },
        body: JSON.stringify(verifyPayload)
      });

      const verifyData = await verifyRes.json().catch(() => ({}));
      if (!verifyRes.ok || (verifyData.status && verifyData.status !== 'success')) {
        if (String(record.code) !== inputCode) {
          return res.status(400).json({
            ok: false,
            success: false,
            error: verifyData.message || 'کۆدەکە هەڵەیە، تکایە دڵنیابەرەوە.'
          });
        }
      }
    } else {
      if (String(record.code) !== inputCode) {
        return res.status(400).json({
          ok: false,
          success: false,
          error: 'کۆدی دڵنیاکردنەوە هەڵەیە.'
        });
      }
    }

    await fbPatch(`otp_codes/${normalizedPhone}`, {
      verified: true,
      verifiedAt: Date.now()
    });

    return res.status(200).json({
      ok: true,
      success: true,
      verified: true,
      phone: normalizedPhone,
      message: 'کۆدەکە بە سەرکەوتوویی پشتڕاستکرایەوە.'
    });
  } catch (err) {
    console.error('[VERIFY OTP ERROR]', err);
    return res.status(500).json({ ok: false, success: false, error: err.message });
  }
}

// ==========================================
// 3. وەرگرتنی داواکاری کڕینی دڵ بە باڵانس لە script.js
// ==========================================
app.post('/api/heart-balance-request', async (req, res) => {
  try {
    const body = req.body || {};
    const reqId = String(body.reqId || `req_${Date.now()}_${Math.floor(Math.random() * 1000)}`);
    const userId = String(body.userId || '').trim();
    const userName = String(body.userName || '').trim();
    const accountPhone = normalizePhone(body.accountPhone || userId || '');
    const senderPhone = normalizePhone(body.senderPhone || '');
    const receiverPhone = normalizePhone(body.receiverPhone || '');
    const hearts = Math.max(1, Number(body.hearts || 1));
    const amount = Number(body.amount || 0);
    const paymentMethod = String(body.paymentMethod || 'باڵانس / مۆبایل').trim();
    const timestamp = Number(body.timestamp || Date.now());

    const record = {
      id: reqId,
      reqId,
      userId: userId || accountPhone,
      userName,
      userPhone: accountPhone,
      senderPhone,
      receiverPhone,
      hearts,
      amount,
      price: amount,
      paymentMethod,
      status: 'pending',
      createdAt: timestamp,
      timestamp
    };

    await fbSet(`heartRequests/${reqId}`, record);

    return res.status(200).json({
      ok: true,
      success: true,
      reqId,
      request: record
    });
  } catch (err) {
    console.error('[HEART BALANCE REQUEST ERROR]', err);
    return res.status(500).json({ ok: false, success: false, error: err.message });
  }
});

// ==========================================
// 4. وێب هۆکی نامەی بانکی / باڵانس / پڕکردنەوەی دڵ (SMS Webhook)
// ==========================================
async function handleSmsWebhook(req, res) {
  try {
    const secret = req.headers['x-webhook-secret'] || req.query.secret || req.body?.secret;
    if (SMS_WEBHOOK_SECRET && secret !== SMS_WEBHOOK_SECRET) {
      return res.status(401).json({ ok: false, success: false, error: 'Unauthorized webhook secret' });
    }

    const body = req.body || {};
    const messageText = String(body.message || body.text || body.body || body.content || '').trim();
    const senderHeader = String(body.sender || body.from || body.phone || body.simNumber || '').trim();
    const carrier = detectCarrier(`${senderHeader} ${messageText}`);
    const { amount, sender } = extractSenderAndAmount(messageText);
    const normSender = normalizePhone(sender);
    const normReceiverHeader = normalizePhone(senderHeader);

    const logEntry = {
      rawText: messageText,
      senderHeader,
      receiverPhone: normReceiverHeader,
      carrier,
      parsedAmount: amount,
      parsedSender: normSender || sender,
      receivedAt: Date.now(),
      matched: false
    };

    const requestsObj = (await fbGet('heartRequests')) || {};
    const pendingList = Object.entries(requestsObj)
      .map(([id, val]) => ({ id, ...val }))
      .filter(r => r && r.status === 'pending');

    let matchedRequest = null;

    if (amount > 0) {
      if (normSender) {
        matchedRequest = pendingList.find(r => {
          const rPhone = normalizePhone(r.senderPhone || r.senderAccount || r.userPhone || '');
          const rAmount = Number(r.price || r.amount || 0);
          return rPhone === normSender && rAmount === amount;
        });
      }

      if (!matchedRequest) {
        const thirtyMinsAgo = Date.now() - 30 * 60 * 1000;
        const candidates = pendingList
          .filter(r => {
            const rAmount = Number(r.price || r.amount || 0);
            const ts = Number(r.createdAt || r.timestamp || 0);
            const sameAmount = rAmount === amount;
            const recent = ts >= thirtyMinsAgo;
            const rReceiver = normalizePhone(r.receiverPhone || '');
            const receiverOk = !rReceiver || !normReceiverHeader || rReceiver === normReceiverHeader;
            const rCarrier = (r.carrier || r.paymentMethod || '').toLowerCase();
            const carrierOk = !rCarrier || carrier === 'unknown' || rCarrier.includes(carrier) || carrier.includes(rCarrier);
            return sameAmount && recent && receiverOk && carrierOk;
          })
          .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));

        if (candidates.length === 1) {
          matchedRequest = candidates[0];
        }
      }
    }

    if (matchedRequest) {
      const heartsToAdd = Number(matchedRequest.hearts || matchedRequest.heartCount || 1);
      const userFound = await findUserKeyByPhone(matchedRequest.userPhone || matchedRequest.userId);

      if (userFound) {
        const currentHearts = Number(userFound.user.hearts || 0);
        const newHearts = Math.min(MAX_HEARTS, currentHearts + heartsToAdd);
        await fbPatch(`users/${userFound.key}`, { hearts: newHearts });
      }

      await fbPatch(`heartRequests/${matchedRequest.id}`, {
        status: 'approved',
        approvedAt: Date.now(),
        autoApproved: true,
        matchedSms: messageText,
        receiverPhone: normReceiverHeader || matchedRequest.receiverPhone || ''
      });

      logEntry.matched = true;
      logEntry.matchedRequestId = matchedRequest.id;
    }

    const logId = `sms_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
    await fbSet(`smsLogs/${logId}`, logEntry);

    return res.status(200).json({
      ok: true,
      success: true,
      matched: logEntry.matched,
      amount,
      sender: normSender || sender,
      receiverPhone: normReceiverHeader
    });
  } catch (err) {
    console.error('[SMS WEBHOOK ERROR]', err);
    return res.status(500).json({ ok: false, success: false, error: err.message });
  }
}

app.post('/api/sms-webhook', handleSmsWebhook);
app.post('/sms-webhook', handleSmsWebhook);

// ڕاوتەکان (Routes)
app.get('/', (req, res) => {
  res.json({
    status: 'online',
    service: 'push-server',
    firebaseAdminReady
  });
});

app.post('/api/send-otp', handleSendOtp);
app.post('/send-otp', handleSendOtp);
app.post('/api/verify-otp', handleVerifyOtp);
app.post('/verify-otp', handleVerifyOtp);

const PORT = process.env.PORT || 10000;
app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
