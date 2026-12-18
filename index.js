const express = require("express");
const cors = require("cors");
const admin = require("firebase-admin");
const webpush = require("web-push");

const app = express();
app.use(cors());
app.use(express.json({ limit: "2mb" }));
app.use(express.urlencoded({ extended: true }));

// ========================
// Environment Variables
// ========================
const PORT = process.env.PORT || 3000;
const SMS_WEBHOOK_SECRET = (process.env.SMS_WEBHOOK_SECRET || "").trim();
const VERIFYWAY_API_KEY = (process.env.VERIFYWAY_API_KEY || "").trim();
const BULKSMS_SENDER_ID = (process.env.BULKSMS_SENDER_ID || "").trim();
const VAPID_PUBLIC_KEY = (process.env.VAPID_PUBLIC_KEY || "").trim();
const VAPID_PRIVATE_KEY = (process.env.VAPID_PRIVATE_KEY || "").trim();
const FIREBASE_DB_URL = (process.env.FIREBASE_DB_URL || "").trim();

if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
  try {
    webpush.setVapidDetails(
      "mailto:admin@prsyar-w-xalat.local",
      VAPID_PUBLIC_KEY,
      VAPID_PRIVATE_KEY
    );
  } catch (err) {
    console.warn("VAPID setup warning:", err.message);
  }
}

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

function generateOtpCode() {
  return String(Math.floor(100000 + Math.random() * 900000));
}

function extractAmountFromSms(text) {
  const t = String(text || "");
  // Match common Iraqi balance transfer formats (IQD / dinar / numbers like 1000, 5,000, 10000)
  const match = t.match(/(\d{1,3}(?:[.,]\d{3})+|\d{3,6})/);
  if (!match) return 0;
  return Number(match[1].replace(/[.,]/g, "")) || 0;
}

async function sendViaVerifyWay(e164Phone, code, channel) {
  if (!VERIFYWAY_API_KEY) {
    return { ok: false, error: "VERIFYWAY_API_KEY not configured" };
  }
  try {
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
        channel: channel // "whatsapp" or "sms"
      })
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok && data.status !== "error" && data.success !== false, data };
  } catch (err) {
    return { ok: false, error: err.message };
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

// 1) Send OTP (WhatsApp first, real SMS fallback)
app.post("/api/send-otp", async (req, res) => {
  try {
    const { phone, e164Phone, purpose = "register", channel = "whatsapp" } = req.body || {};
    const norm = normalizeIraqPhone(phone || e164Phone);
    if (!norm || norm.length < 10) {
      return res.status(400).json({ success: false, message: "ژمارەی مۆبایل هەڵەیە" });
    }

    const finalE164 = toE164Iraq(norm);
    const code = generateOtpCode();
    const expiresAt = Date.now() + 5 * 60 * 1000;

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

    let usedChannel = channel === "sms" ? "sms" : "whatsapp";
    let sendResult = await sendViaVerifyWay(finalE164, code, usedChannel);

    // Explicit fallback: if WhatsApp fails, automatically send via SMS
    if (!sendResult.ok && usedChannel === "whatsapp") {
      usedChannel = "sms";
      sendResult = await sendViaVerifyWay(finalE164, code, "sms");
    }

    if (!sendResult.ok) {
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

// 3) Heart Balance Purchase Request
app.post("/api/heart-balance-request", async (req, res) => {
  try {
    const payload = req.body || {};
    const reqId = payload.reqId || `req_${Date.now()}`;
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

// 4) SMS Forwarder Webhook
app.post("/api/sms-webhook", async (req, res) => {
  try {
    // Verify shared secret if configured in Render
    if (SMS_WEBHOOK_SECRET) {
      const incomingSecret = String(
        req.headers["x-webhook-secret"] ||
          req.query.secret ||
          (req.body && req.body.secret) ||
          ""
      ).trim();

      if (incomingSecret !== SMS_WEBHOOK_SECRET) {
        console.warn("SMS Webhook rejected: invalid secret");
        return res.status(401).json({ success: false, message: "Unauthorized webhook secret" });
      }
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

    // Match against pending heartRequests from last 30 minutes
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

    // 1st priority: exact senderPhone match
    if (senderNorm) {
      const exactSender = pendingList.filter((r) => r.senderPhone === senderNorm);
      if (exactSender.length === 1) {
        matchedReq = exactSender[0];
      }
    }

    // 2nd priority: unique pending request with exact amount in last 30 min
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

    // Approve request and add hearts to user
    await db.ref(`heartRequests/${matchedReq.reqId}`).update({
      status: "approved",
      approvedAt: now,
      matchedSmsLogId: logId
    });

    const userHeartsRef = db.ref(`users/${matchedReq.userId}/hearts`);
    await userHeartsRef.transaction((current) => (Number(current) || 0) + Number(matchedReq.hearts || 0));

    res.json({
      success: true,
      matched: true,
      reqId: matchedReq.reqId,
      userId: matchedReq.userId,
      heartsAdded: matchedReq.hearts,
      logId
    });
  } catch (err) {
    console.error("sms-webhook error:", err);
    res.status(500).json({ success: false, message: "Internal webhook error" });
  }
});

app.listen(PORT, () => {
  console.log(`push-server running on port ${PORT}`);
});
