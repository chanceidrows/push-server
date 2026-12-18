const express = require("express");
const cors = require("cors");
const admin = require("firebase-admin");

const app = express();
app.use(cors());
app.use(express.json({ limit: "2mb" }));
app.use(express.urlencoded({ extended: true }));

// ========================
// Environment Variables
// ========================
const PORT = process.env.PORT || 10000;
const SMS_WEBHOOK_SECRET = (process.env.SMS_WEBHOOK_SECRET || "").trim();
const BULKSMSIRAQ_API_KEY = (process.env.BULKSMSIRAQ_API_KEY || "").trim();
const BULKSMSIRAQ_SENDER_ID = (process.env.BULKSMSIRAQ_SENDER_ID || "Verify").trim();
const VERIFYWAY_API_KEY = (process.env.VERIFYWAY_API_KEY || "").trim();
const FIREBASE_DB_URL = (process.env.FIREBASE_DB_URL || "").trim();
const MAX_HEARTS = Number(process.env.MAX_HEARTS || 100);

// ========================
// Firebase Admin Setup
// ========================
let db = null;
try {
  const serviceAccountRaw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (serviceAccountRaw) {
    const serviceAccount = JSON.parse(serviceAccountRaw);
    const databaseURL =
      FIREBASE_DB_URL ||
      `https://${serviceAccount.project_id}-default-rtdb.firebaseio.com`;

    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
      databaseURL
    });
    db = admin.database();
    console.log("Firebase Admin initialized for:", serviceAccount.project_id);
  } else {
    console.warn("FIREBASE_SERVICE_ACCOUNT is missing.");
  }
} catch (err) {
  console.error("Firebase init error:", err.message);
}

// ========================
// Helpers
// ========================
function cleanDigits(val) {
  return String(val || "").replace(/[^0-9]/g, "");
}

function normalizeIraqPhone(phone) {
  const d = cleanDigits(phone);
  if (!d) return "";
  if (d.startsWith("9647") && d.length === 13) return d.slice(-10); // 7xxxxxxxxx
  if (d.startsWith("07") && d.length === 11) return d.slice(-10);   // 7xxxxxxxxx
  if (d.startsWith("7") && d.length === 10) return d;
  return d.length >= 10 ? d.slice(-10) : d;
}

function toE164Iraq(phone) {
  const norm = normalizeIraqPhone(phone);
  return norm ? `+964${norm}` : "";
}

function toIraq964(phone) {
  const norm = normalizeIraqPhone(phone);
  return norm ? `964${norm}` : "";
}

function generateOtpCode() {
  return String(Math.floor(100000 + Math.random() * 900000));
}

function extractAmountFromSms(text) {
  const t = String(text || "");
  const matches = t.match(/\d{1,3}(?:[.,]\d{3})+|\d{3,6}/g) || [];
  for (const m of matches) {
    const num = Number(m.replace(/[.,]/g, ""));
    if (num >= 250 && num <= 250000) {
      return num;
    }
  }
  return 0;
}

function isAuthorizedSecret(req) {
  const expectedSecret = SMS_WEBHOOK_SECRET || "XALAT_SMS_WEBHOOK_SECRET";
  const incomingSecret = String(
    req.headers["x-webhook-secret"] ||
      req.query.secret ||
      (req.body && req.body.secret) ||
      ""
  ).trim();
  return incomingSecret === expectedSecret;
}

// ناردن لە ڕێگەی VerifyWay (بۆ WhatsApp یان SMS)
async function sendViaVerifyWay(e164Phone, code, channel) {
  if (!VERIFYWAY_API_KEY) {
    console.log("[VerifyWay] SKIP: VERIFYWAY_API_KEY not configured");
    return { ok: false, error: "VERIFYWAY_API_KEY not configured" };
  }
  try {
    console.log(`[VerifyWay] Sending ${channel} to ${e164Phone}...`);
    const res = await fetch("https://api.verifyway.com/api/v1/", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${VERIFYWAY_API_KEY}`
      },
      body: JSON.stringify({
        recipient: e164Phone,
        type: "otp",
        code: code,
        channel: channel
      })
    });
    const data = await res.json().catch(() => ({}));
    console.log(`[VerifyWay] Status: ${res.status} | Response:`, JSON.stringify(data));
    return { ok: res.ok && data.status !== "error" && data.success !== false, data };
  } catch (err) {
    console.error("[VerifyWay] Error:", err.message);
    return { ok: false, error: err.message };
  }
}

// ناردن لە ڕێگەی BulkSMSIraq
async function sendViaBulkSMSIraq(normPhone, code) {
  if (!BULKSMSIRAQ_API_KEY) {
    console.log("[BulkSMSIraq] SKIP: BULKSMSIRAQ_API_KEY not configured");
    return { ok: false, error: "BULKSMSIRAQ_API_KEY not configured" };
  }
  try {
    const recipient = toIraq964(normPhone);
    console.log(`[BulkSMSIraq] Sending SMS to ${recipient} (Sender: ${BULKSMSIRAQ_SENDER_ID})...`);
    const res = await fetch("https://api.bulksmsiraq.com/api/v1/sms/send", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: `Bearer ${BULKSMSIRAQ_API_KEY}`
      },
      body: JSON.stringify({
        recipient: recipient,
        sender_id: BULKSMSIRAQ_SENDER_ID,
        type: "plain",
        message: `کۆدی دڵنیایی تۆ بریتییە لە: ${code}`
      })
    });
    const data = await res.json().catch(() => ({}));
    console.log(`[BulkSMSIraq] Status: ${res.status} | Response:`, JSON.stringify(data));
    return { ok: res.ok && data.status !== "error" && data.success !== false, data };
  } catch (err) {
    console.error("[BulkSMSIraq] Error:", err.message);
    return { ok: false, error: err.message };
  }
}

async function findUserKeyByPhoneOrId(dbRef, { phone, userId }) {
  const norm = normalizeIraqPhone(phone);
  const candidates = [];
  if (norm) candidates.push(`0${norm}`, norm);
  if (userId) candidates.push(String(userId).trim());

  for (const key of candidates) {
    const snap = await dbRef.ref(`users/${key}`).once("value");
    if (snap.exists()) return key;
  }

  const allSnap = await dbRef.ref("users").once("value");
  const users = allSnap.val() || {};
  for (const [key, u] of Object.entries(users)) {
    if (!u) continue;
    if (norm && normalizeIraqPhone(u.phone) === norm) return key;
    if (userId && String(u.id || "").toLowerCase() === String(userId).toLowerCase()) return key;
  }
  return null;
}

// ========================
// Push Handler
// ========================
async function handleSendPush(req, res) {
  try {
    if (!isAuthorizedSecret(req)) {
      return res.status(403).json({ success: false, message: "Unauthorized" });
    }
    if (!db) {
      return res.status(500).json({ success: false, message: "Firebase ئامادە نییە" });
    }

    const { title, body, url = "./index.html", targetPhone, targetUserId } = req.body || {};
    if (!title || !body) {
      return res.status(400).json({ success: false, message: "title و body پێویستن." });
    }

    const targetNorm = normalizeIraqPhone(targetPhone);
    const [usersSnap, tokensSnap] = await Promise.all([
      db.ref("users").once("value"),
      db.ref("fcmTokens").once("value")
    ]);

    const users = usersSnap.val() || {};
    const fcmTokensNode = tokensSnap.val() || {};

    const seenTokens = new Set();
    const tokenEntries = [];

    const addToken = (source, key, token) => {
      const clean = typeof token === "string" ? token.trim() : "";
      if (!clean || seenTokens.has(clean)) return;
      seenTokens.add(clean);
      tokenEntries.push({ source, key, token: clean });
    };

    for (const [key, u] of Object.entries(users)) {
      if (!u || u.notifPermission !== "granted") continue;
      if (targetNorm && normalizeIraqPhone(u.phone) !== targetNorm) continue;
      if (targetUserId && String(u.id || "").toLowerCase() !== String(targetUserId).toLowerCase()) continue;
      addToken("users", key, u.fcmToken);
    }

    for (const [key, val] of Object.entries(fcmTokensNode)) {
      const token = typeof val === "string" ? val : (val && val.token) || (val && val.fcmToken);
      const phone = (val && val.phone) || key;
      const uid = (val && val.userId) || "";
      if (targetNorm && normalizeIraqPhone(phone) !== targetNorm) continue;
      if (targetUserId && String(uid).toLowerCase() !== String(targetUserId).toLowerCase()) continue;
      addToken("fcmTokens", key, token);
    }

    if (tokenEntries.length === 0) {
      return res.json({
        success: true,
        sentCount: 0,
        failedCount: 0,
        message: "هیچ بەکارهێنەرێک fcmTokenـی چالاکی نییە."
      });
    }

    const tokens = tokenEntries.map((t) => t.token);
    const message = {
      notification: { title: String(title), body: String(body) },
      webpush: {
        notification: {
          title: String(title),
          body: String(body),
          icon: "./app-icon-192.png",
          badge: "./app-icon-192.png",
          dir: "rtl",
          lang: "ku"
        },
        fcmOptions: { link: String(url) }
      },
      data: {
        title: String(title),
        body: String(body),
        url: String(url),
        timestamp: String(Date.now())
      },
      tokens
    };

    const response = await admin.messaging().sendEachForMulticast(message);

    const cleanupPromises = [];
    response.responses.forEach((resp, idx) => {
      if (!resp.success && resp.error) {
        const code = resp.error.code || "";
        if (
          code === "messaging/registration-token-not-registered" ||
          code === "messaging/invalid-registration-token"
        ) {
          const entry = tokenEntries[idx];
          if (entry) {
            if (entry.source === "users") {
              cleanupPromises.push(db.ref(`users/${entry.key}/fcmToken`).remove());
            } else {
              cleanupPromises.push(db.ref(`fcmTokens/${entry.key}`).remove());
            }
          }
        }
      }
    });
    if (cleanupPromises.length > 0) {
      await Promise.allSettled(cleanupPromises);
    }

    return res.json({
      success: true,
      sentCount: response.successCount,
      failedCount: response.failureCount,
      cleanedTokens: cleanupPromises.length
    });
  } catch (err) {
    console.error("send-push error:", err);
    return res.status(500).json({ success: false, message: err.message || "هەڵە لە ناردنی نۆتیفیکەیشن" });
  }
}

// ========================
// Routes
// ========================
app.get("/", (req, res) => {
  res.json({
    ok: true,
    service: "push-server",
    firebaseReady: Boolean(db),
    timestamp: Date.now()
  });
});

// 1) Send OTP (BulkSMSIraq + VerifyWay fallback)
app.post("/api/send-otp", async (req, res) => {
  try {
    const { phone, e164Phone, purpose = "register", channel = "sms" } = req.body || {};
    const norm = normalizeIraqPhone(phone || e164Phone);
    if (!norm || norm.length < 10) {
      return res.status(400).json({ success: false, message: "ژمارەی مۆبایل هەڵەیە" });
    }

    const finalE164 = toE164Iraq(norm);
    const code = generateOtpCode();
    const expiresAt = Date.now() + 5 * 60 * 1000;

    console.log(`[OTP] New request -> phone: 0${norm} | channel: ${channel} | code: ${code}`);

    if (db) {
      await db.ref(`otp_codes/${norm}`).set({
        code,
        purpose,
        e164Phone: finalE164,
        expiresAt,
        createdAt: Date.now(),
        attempts: 0
      });
    }

    let usedChannel = channel;
    let sendResult = { ok: false, error: "No SMS provider configured" };

    if (channel === "whatsapp" && VERIFYWAY_API_KEY) {
      sendResult = await sendViaVerifyWay(finalE164, code, "whatsapp");
      if (!sendResult.ok && BULKSMSIRAQ_API_KEY) {
        usedChannel = "sms_bulksmsiraq";
        sendResult = await sendViaBulkSMSIraq(norm, code);
      }
    } else if (BULKSMSIRAQ_API_KEY) {
      usedChannel = "sms_bulksmsiraq";
      sendResult = await sendViaBulkSMSIraq(norm, code);
    } else if (VERIFYWAY_API_KEY) {
      usedChannel = "sms_verifyway";
      sendResult = await sendViaVerifyWay(finalE164, code, "sms");
    }

    if (!sendResult.ok) {
      console.error("[OTP] FAILED:", sendResult.error || sendResult.data);
      return res.status(502).json({
        success: false,
        message: "ناردنی کۆدی دڵنیایی سەرکەوتوو نەبوو",
        error: sendResult.error || sendResult.data
      });
    }

    res.json({
      success: true,
      channel: usedChannel,
      phone: `0${norm}`,
      e164Phone: finalE164,
      expiresAt
    });
  } catch (err) {
    console.error("send-otp error:", err);
    res.status(500).json({ success: false, message: "هەڵەی سێرڤەر لە ناردنی OTP" });
  }
});

// 2) Verify OTP
app.post("/api/verify-otp", async (req, res) => {
  try {
    const { phone, e164Phone, code } = req.body || {};
    const norm = normalizeIraqPhone(phone || e164Phone);
    const cleanCode = String(code || "").trim();

    if (!norm || !cleanCode) {
      return res.status(400).json({ success: false, message: "ژمارە یان کۆد بەتاڵە" });
    }
    if (!db) {
      return res.status(500).json({ success: false, message: "Firebase ئامادە نییە" });
    }

    const ref = db.ref(`otp_codes/${norm}`);
    const snap = await ref.once("value");
    const record = snap.val();

    if (!record) {
      return res.status(400).json({ success: false, message: "هیچ کۆدێک بۆ ئەم ژمارەیە نەدۆزرایەوە" });
    }
    if (Date.now() > Number(record.expiresAt || 0)) {
      await ref.remove();
      return res.status(400).json({ success: false, message: "کاتی کۆدی دڵنیایی بەسەرچووە" });
    }
    if (String(record.code) !== cleanCode) {
      await ref.update({ attempts: Number(record.attempts || 0) + 1 });
      return res.status(400).json({ success: false, message: "کۆدی دڵنیایی هەڵەیە" });
    }

    await ref.remove();
    res.json({ success: true, verified: true, phone: `0${norm}` });
  } catch (err) {
    console.error("verify-otp error:", err);
    res.status(500).json({ success: false, message: "هەڵەی سێرڤەر لە پشکنینی OTP" });
  }
});

// 3) Register / Update User FCM Token
app.post("/api/register-fcm-token", async (req, res) => {
  try {
    if (!isAuthorizedSecret(req)) {
      return res.status(403).json({ success: false, message: "Unauthorized" });
    }
    if (!db) {
      return res.status(500).json({ success: false, message: "Firebase ئامادە نییە" });
    }

    const { phone, userId, fcmToken, notifPermission = "granted", devicePlatform = "mobile" } = req.body || {};
    const token = String(fcmToken || "").trim();
    if (!token) {
      return res.status(400).json({ success: false, message: "fcmToken پێویستە" });
    }

    const userKey = await findUserKeyByPhoneOrId(db, { phone, userId });
    if (!userKey) {
      return res.status(404).json({ success: false, message: "بەکارهێنەر نەدۆزرایەوە" });
    }

    const now = Date.now();
    await Promise.all([
      db.ref(`users/${userKey}`).update({
        fcmToken: token,
        notifPermission,
        devicePlatform,
        fcmUpdatedAt: now
      }),
      db.ref(`fcmTokens/${userKey}`).set({
        token,
        phone: normalizeIraqPhone(phone),
        userId: userId || "",
        devicePlatform,
        updatedAt: now
      })
    ]);

    res.json({ success: true, userKey });
  } catch (err) {
    console.error("register-fcm-token error:", err);
    res.status(500).json({ success: false, message: "هەڵە لە پاشەکەوتکردنی تۆکن" });
  }
});

// 4) Send FCM Push Notification
app.post("/api/send-push", handleSendPush);
app.post("/send-notification", handleSendPush);

// 5) Heart Balance Purchase Request
app.post("/api/heart-balance-request", async (req, res) => {
  try {
    const payload = req.body || {};
    const reqId = String(payload.reqId || `req_${Date.now()}`).trim();
    const userId = String(payload.userId || "").trim();
    const senderNorm = normalizeIraqPhone(payload.senderPhone || payload.senderE164);
    const receiverNorm = normalizeIraqPhone(payload.receiverPhone || payload.receiverE164);
    const hearts = Number(payload.hearts || 0);
    const amount = Number(payload.amount || 0);

    if (!userId || hearts <= 0 || amount <= 0) {
      return res.status(400).json({
        success: false,
        message: "زانیارییەکانی داواکاری (userId / hearts / amount) تەواو نین"
      });
    }

    const record = {
      reqId,
      userId,
      userName: payload.userName || "",
      accountPhone: normalizeIraqPhone(payload.accountPhone),
      senderPhone: senderNorm,
      receiverPhone: receiverNorm,
      hearts,
      amount,
      paymentMethod: payload.paymentMethod || "باڵانس / مۆبایل",
      status: "pending",
      timestamp: Number(payload.timestamp || Date.now()),
      createdAt: Date.now()
    };

    if (db) {
      await db.ref(`heartRequests/${reqId}`).set(record);
    }

    res.json({ success: true, reqId, status: "pending" });
  } catch (err) {
    console.error("heart-balance-request error:", err);
    res.status(500).json({ success: false, message: "هەڵەی سێرڤەر لە تۆمارکردنی داواکاری" });
  }
});

// 6) SMS Forwarder Webhook
app.post("/api/sms-webhook", async (req, res) => {
  try {
    if (!isAuthorizedSecret(req)) {
      console.warn("SMS Webhook rejected: invalid secret");
      return res.status(401).json({ success: false, message: "Unauthorized webhook secret" });
    }

    const body = req.body || {};
    const sender = String(body.sender || body.from || body.key || "").trim();
    const message = String(body.message || body.text || body.body || "").trim();

    if (!message) {
      return res.status(400).json({ success: false, message: "Empty SMS message" });
    }

    const logId = `sms_${Date.now()}`;
    const amount = extractAmountFromSms(message);
    const senderNorm = normalizeIraqPhone(sender);

    if (db) {
      await db.ref(`smsLogs/${logId}`).set({
        sender,
        senderNorm,
        message,
        amount,
        receivedAt: Date.now()
      });
    }

    if (!db || amount <= 0) {
      return res.json({ success: true, matched: false, logId, amount });
    }

    const now = Date.now();
    const thirtyMinAgo = now - 30 * 60 * 1000;
    const reqSnap = await db
      .ref("heartRequests")
      .orderByChild("status")
      .equalTo("pending")
      .once("value");

    const pendingObj = reqSnap.val() || {};
    const pendingList = Object.values(pendingObj).filter(
      (r) => Number(r.timestamp || r.createdAt || 0) >= thirtyMinAgo && Number(r.amount) === amount
    );

    let matchedReq = null;

    if (senderNorm) {
      const exactSender = pendingList.filter((r) => r.senderPhone === senderNorm);
      if (exactSender.length === 1) {
        matchedReq = exactSender[0];
      }
    }

    if (!matchedReq && pendingList.length === 1) {
      matchedReq = pendingList[0];
    }

    if (!matchedReq) {
      return res.json({
        success: true,
        matched: false,
        reason: pendingList.length > 1 ? "ambiguous_multiple_matches" : "no_matching_request",
        logId,
        amount
      });
    }

    const userKey = await findUserKeyByPhoneOrId(db, {
      phone: matchedReq.accountPhone || matchedReq.senderPhone,
      userId: matchedReq.userId
    });

    if (!userKey) {
      return res.json({
        success: true,
        matched: false,
        reason: "user_not_found",
        reqId: matchedReq.reqId,
        logId,
        amount
      });
    }

    await db.ref(`heartRequests/${matchedReq.reqId}`).update({
      status: "approved",
      approvedAt: now,
      matchedSmsLogId: logId,
      resolvedUserKey: userKey
    });

    const userHeartsRef = db.ref(`users/${userKey}/hearts`);
    await userHeartsRef.transaction((current) => {
      const next = (Number(current) || 0) + Number(matchedReq.hearts || 0);
      return Math.min(next, MAX_HEARTS);
    });

    res.json({
      success: true,
      matched: true,
      reqId: matchedReq.reqId,
      userKey,
      userId: matchedReq.userId,
      heartsAdded: matchedReq.hearts,
      maxHearts: MAX_HEARTS,
      logId
    });
  } catch (err) {
    console.error("sms-webhook error:", err);
    res.status(500).json({ success: false, message: "Internal webhook error" });
  }
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`push-server running on port ${PORT}`);
});