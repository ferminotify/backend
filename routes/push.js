import express from "express";
import crypto from "crypto";
import webpush from "web-push";
import dotenv from "dotenv";
import logger from '../utils/logger.js';
dotenv.config();
import pool from '../db.js';
import { authenticateToken } from "./auth.js";

const router = express.Router();
const log = logger.child('push');

// Environment VAPID keys (expected to be URL-safe Base64, but we trust input)
const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || "";
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || "";
const NOTIFICATION_API_KEY = process.env.NOTIFICATION_API_KEY || "";

if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) {
  log.warn('Missing VAPID keys. Set VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY.');
} else {
  webpush.setVapidDetails("mailto:mail@fn.lkev.in", VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
}

if (!NOTIFICATION_API_KEY) {
  log.warn('Missing NOTIFICATION_API_KEY. /notify and /notify/broadcast will reject all requests.');
}

// High urgency: Android delays normal-urgency pushes while the phone sleeps.
// Timeout below the notifier's 10s request timeout. TTL stays the 4-week default (no event lost offline).
const SEND_OPTIONS = { urgency: "high", timeout: 7000 };

// 404/410 = subscription gone, 403 = sent with another VAPID key
const isGone = (status) => status === 404 || status === 410 || status === 403;

// Middleware: only the notifier service (holding NOTIFICATION_API_KEY) may send arbitrary pushes
function requireNotificationKey(req, res, next) {
  const authHeader = req.headers['authorization'] || '';
  const expected = Buffer.from(`Bearer ${NOTIFICATION_API_KEY}`);
  const received = Buffer.from(authHeader);
  const valid = NOTIFICATION_API_KEY
    && received.length === expected.length
    && crypto.timingSafeEqual(received, expected);
  if (!valid) return res.status(401).json({ ok: false, error: "Unauthorized" });
  next();
}

// Helper: build notification payload
function buildPayload(title, body, url) {
  return JSON.stringify({
    title: title || "Fermi Notify",
    body: body || "Hai ricevuto una notifica.",
    url: url || "/",
  });
}

const toSub = (row) => ({ endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } });

const sendPush = (sub, payload) => webpush.sendNotification(sub, payload, SEND_OPTIONS);

const isNonEmptyString = (v) => typeof v === "string" && v.length > 0;

async function removeSubscription(endpoint, reason = '') {
  try {
    await pool.query(`DELETE FROM push WHERE endpoint = $1`, [endpoint]);
    log.info('Removed subscription', { endpoint, reason });
  } catch (dbErr) {
    log.error('DB error removing subscription', { endpoint, error: dbErr.stack || dbErr });
  }
}

// Runs fn(client) inside a transaction
async function inTransaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// GET /public-key → expose VAPID public key for client subscription
router.get("/public-key", (_req, res) => {
  res.json({ key: VAPID_PUBLIC_KEY });
});

// GET /health → minimal diagnostics
router.get("/health", async (_req, res) => {
  let subscriptions = null;
  try {
    subscriptions = (await pool.query('SELECT count(*)::int AS c FROM push')).rows[0].c;
  } catch (err) {
    log.warn('Could not count subscriptions', { message: err.message });
  }
  res.json({
    ok: true,
    subscriptions,
    hasKeys: Boolean(VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY),
  });
});

// POST /subscribe → register or update a subscription
/*
CREATE TABLE push (
  id SERIAL PRIMARY KEY,

  -- Utente che possiede il dispositivo
  sub_id INTEGER NOT NULL REFERENCES subscribers(id) ON DELETE CASCADE,

  -- Identificatore stabile del dispositivo, salvato in localStorage
  device_id TEXT NOT NULL,

  -- Device info (UA parsed)
  device_info TEXT NOT NULL,

  -- Subscription Web Push (cambia quando il browser la rinnova)
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,

  -- Timestamp creazione
  created_at TIMESTAMPTZ DEFAULT now(),

  send_push_with_notifications BOOLEAN DEFAULT FALSE,

  -- Impedisce che lo stesso browser (device_id) venga registrato due volte
  UNIQUE (sub_id, device_id)
);

*/
// Body: { endpoint, keys: { p256dh, auth }, device_id, device_info }
// A browser holds one subscription: its row is (user, device_id); a renewed endpoint updates it in place,
// keeping delivery mode, custom name and push_sent history (keyed by device_id).
router.post("/subscribe", authenticateToken, async (req, res) => {
  const { endpoint, keys, device_id, device_info } = req.body || {};
  const userId = req.user.id;
  const p256dh = keys?.p256dh;
  const auth = keys?.auth;
  if (![endpoint, p256dh, auth, device_id].every(isNonEmptyString)) {
    return res.status(400).json({ ok: false, error: "Invalid subscription payload" });
  }

  try {
    await inTransaction(async (client) => {
      // Same endpoint or same browser under another identity (other account, lost device_id): stale rows
      await client.query(
        `DELETE FROM push
         WHERE (endpoint = $1 OR device_id = $2)
           AND NOT (sub_id = $3 AND device_id = $2)`,
        [endpoint, device_id, userId]
      );
      await client.query(
        `INSERT INTO push (sub_id, endpoint, p256dh, auth, device_id, device_info)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (sub_id, device_id)
         DO UPDATE SET endpoint = EXCLUDED.endpoint, p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth`,
        [userId, endpoint, p256dh, auth, device_id, isNonEmptyString(device_info) ? device_info : "Dispositivo"]
      );
    });
    log.info('Stored subscription for user', { userId, device_id });
  } catch (err) {
    log.error('DB upsert failed for user', { userId, error: err.stack || err });
    return res.status(500).json({ ok: false, error: "Errore interno. Riprova più tardi." });
  }

  res.status(201).json({ ok: true });
});

// POST /resubscribe → the service worker reports a subscription the browser renewed with the site closed.
// No login there: the old endpoint plus its auth secret (known only to that browser and us) identify the row.
router.post("/resubscribe", async (req, res) => {
  const { old_endpoint, old_auth, endpoint, keys } = req.body || {};
  if (![old_endpoint, old_auth, endpoint, keys?.p256dh, keys?.auth].every(isNonEmptyString)) {
    return res.status(400).json({ ok: false, error: "Invalid payload" });
  }

  try {
    const updated = await inTransaction(async (client) => {
      const cur = await client.query(
        `SELECT id FROM push WHERE endpoint = $1 AND auth = $2 FOR UPDATE`,
        [old_endpoint, old_auth]
      );
      if (cur.rowCount === 0) return false;
      const id = cur.rows[0].id;
      await client.query(`DELETE FROM push WHERE endpoint = $1 AND id <> $2`, [endpoint, id]);
      await client.query(
        `UPDATE push SET endpoint = $1, p256dh = $2, auth = $3 WHERE id = $4`,
        [endpoint, keys.p256dh, keys.auth, id]
      );
      return true;
    });
    if (!updated) return res.status(404).json({ ok: false, error: "Subscription not found" });
    log.info('Subscription renewed by service worker', { old_endpoint, endpoint });
    return res.json({ ok: true });
  } catch (err) {
    log.error('DB error during resubscribe', { error: err.stack || err });
    return res.status(500).json({ ok: false, error: "Errore interno. Riprova più tardi." });
  }
});

router.post("/notify", requireNotificationKey, async (req, res) => {
  const { title, body, url, endpoint } = req.body || {};
  if (!endpoint) {
    return res.status(400).json({ ok: false, error: "Missing endpoint in payload" });
  }

  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) return res.status(503).json({ ok: false, error: "VAPID keys not configured" });

  let sub;
  try {
    const result = await pool.query(`SELECT endpoint, p256dh, auth FROM push WHERE endpoint = $1`, [endpoint]);
    if (result.rowCount === 0) {
      return res.status(404).json({ ok: false, error: "Subscription not found" });
    }
    sub = toSub(result.rows[0]);
  } catch (err) {
    log.error('DB error fetching subscription for notify', { error: err.stack || err });
    return res.status(500).json({ ok: false, error: "No subscription found / DB error occurred." });
  }

  try {
    await sendPush(sub, buildPayload(title, body, url));
    log.info('Sent push notification', { endpoint });
    return res.json({ ok: true });
  } catch (err) {
    const status = err?.statusCode;
    log.error('Send notification failed', { status, error: err.stack || err, endpoint });

    if (isGone(status)) {
      await removeSubscription(endpoint, status === 403 ? 'key mismatch' : 'stale');
      return res.status(410).json({ ok: false, error: "Subscription removed (stale or key mismatch)." });
    }

    return res.status(500).json({ ok: false, error: "Errore interno durante l'invio della notifica." });
  }
});

router.post("/notify/broadcast", requireNotificationKey, async (req, res) => {
  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) return res.status(503).json({ ok: false, error: "VAPID keys not configured" });

  const { title, body, url } = req.body || {};
  const payload = buildPayload(title, body, url);

  let rows;
  try {
    rows = (await pool.query(`SELECT endpoint, p256dh, auth FROM push`)).rows;
  } catch (err) {
    log.error('Error loading subscriptions for broadcast', { error: err.stack || err });
    return res.status(500).json({ ok: false, error: "Errore interno durante l'invio delle notifiche." });
  }

  let sent = 0;
  let removed = 0;
  let failed = 0;
  // One device failing must not stop the others
  for (const row of rows) {
    try {
      await sendPush(toSub(row), payload);
      sent += 1;
    } catch (err) {
      const status = err?.statusCode;
      if (isGone(status)) {
        await removeSubscription(row.endpoint, status === 403 ? 'key mismatch' : 'stale');
        removed += 1;
      } else {
        log.error('Broadcast send failed', { status, endpoint: row.endpoint, error: err.stack || err });
        failed += 1;
      }
    }
  }

  res.json({ ok: failed === 0, sent, removed, failed, total: rows.length - removed });
});

router.post("/unsubscribe", authenticateToken, async (req, res) => {
  const { endpoint } = req.body || {};
  const userId = req.user.id;
  if (!endpoint) {
    return res.status(400).json({ ok: false, error: "Invalid unsubscribe payload" });
  }

  try {
    const result = await pool.query(`DELETE FROM push WHERE endpoint = $1 AND sub_id = $2`, [endpoint, userId]);
    if (result.rowCount > 0) {
      log.info('Unsubscribed user from endpoint', { userId, endpoint });
      return res.json({ ok: true, unsubscribed: true });
    } else {
      return res.status(404).json({ ok: false, error: "Subscription not found for user." });
    }
  } catch (err) {
    log.error('DB error during unsubscribe for user', { userId, error: err.stack || err });
    return res.status(500).json({ ok: false, error: "Errore interno. Riprova più tardi." });
  }
});

/*
PUSH NOTIFICATION TIME:
send_push_with_notifications = Boolean
*/
router.post("/send-push-with-notifications", authenticateToken, async (req, res) => {
  const userId = req.user.id;
  const { send_push_with_notifications, device_id } = req.body;

  if (typeof send_push_with_notifications !== 'boolean') return res.status(400).json({ ok: false, error: "Invalid payload" });

  if (!device_id) return res.status(400).json({ ok: false, error: "Missing device_id" });

  try {
    const result = await pool.query(
      `UPDATE push
       SET send_push_with_notifications = $1
       WHERE sub_id = $2 AND device_id = $3`,
      [send_push_with_notifications, userId, device_id]
    );

    return res.json({ ok: true, updated: result.rowCount > 0 });
    } catch (err) {
    log.error('DB error updating send_push_with_notifications for user', { userId, error: err.stack || err });
    return res.status(500).json({ ok: false, error: "Errore interno. Riprova più tardi." });
  }
});

/* GET USER PUSH DEVICES */
router.get("/devices", authenticateToken, async (req, res) => {
  const userId = req.user.id;

  try {
    const result = await pool.query(
      `SELECT device_id, device_info, created_at, send_push_with_notifications
       FROM push
       WHERE sub_id = $1
       ORDER BY created_at`,
      [userId]
    );

    return res.json({ ok: true, devices: result.rows });
    } catch (err) {
    log.error('DB error fetching devices for user', { userId, error: err.stack || err });
    return res.status(500).json({ ok: false, error: "Errore interno. Riprova più tardi." });
  }
});

/* DELETE USER PUSH DEVICE */
// Server row only: that browser keeps a local subscription nobody sends to.
router.delete("/devices/:device_id", authenticateToken, async (req, res) => {
  const userId = req.user.id;
  const deviceId = req.params.device_id;

  try {
    const result = await pool.query(
      `DELETE FROM push
       WHERE sub_id = $1 AND device_id = $2`,
      [userId, deviceId]
    );

    return res.json({ ok: true, deleted: result.rowCount > 0 });
    } catch (err) {
    log.error('DB error deleting device for user', { userId, error: err.stack || err });
    return res.status(500).json({ ok: false, error: "Errore interno. Riprova più tardi." });
  }
});

/* SEND TEST PUSH TO ONE OF THE USER'S DEVICES */
const TEST_PUSH_COOLDOWN_MS = 30 * 1000;
const lastTestPush = new Map(); // key: `${userId}:${deviceId}` --> timestamp

router.post("/devices/:device_id/test", authenticateToken, async (req, res) => {
  const userId = req.user.id;
  const deviceId = req.params.device_id;

  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) return res.status(503).json({ ok: false, error: "Notifiche push non configurate sul server." });

  const key = `${userId}:${deviceId}`;
  const elapsed = Date.now() - (lastTestPush.get(key) || 0);
  if (elapsed < TEST_PUSH_COOLDOWN_MS) {
    const retryAfter = Math.ceil((TEST_PUSH_COOLDOWN_MS - elapsed) / 1000);
    return res.status(429).json({ ok: false, error: `Attendi ${retryAfter}s prima di inviare un'altra notifica di prova.` });
  }

  let sub;
  try {
    const result = await pool.query(
      `SELECT endpoint, p256dh, auth FROM push WHERE sub_id = $1 AND device_id = $2`,
      [userId, deviceId]
    );
    if (result.rowCount === 0) return res.status(404).json({ ok: false, error: "Dispositivo non trovato." });
    sub = toSub(result.rows[0]);
  } catch (err) {
    log.error('DB error fetching device for test push', { userId, error: err.stack || err });
    return res.status(500).json({ ok: false, error: "Errore interno. Riprova più tardi." });
  }

  lastTestPush.set(key, Date.now());

  const payload = buildPayload(
    "Fermi Notify · Notifica di prova",
    "Se leggi questo messaggio, le notifiche push funzionano correttamente su questo dispositivo.",
    "/dashboard"
  );

  try {
    await sendPush(sub, payload);
    log.info('Sent test push notification', { userId, deviceId });
    return res.json({ ok: true });
  } catch (err) {
    const status = err?.statusCode;
    log.error('Test push failed', { status, userId, deviceId, error: err.stack || err });
    if (isGone(status)) {
      await removeSubscription(sub.endpoint, status === 403 ? 'key mismatch' : 'stale');
      return res.status(410).json({ ok: false, removed: true, error: "Iscrizione push non più valida: dispositivo rimosso. Riattiva le notifiche push." });
    }
    return res.status(500).json({ ok: false, error: "Errore interno durante l'invio della notifica." });
  }
});

router.post("/update-device-info", authenticateToken, async (req, res) => {
  const userId = req.user.id;
  const { device_id, device_info } = req.body;

  if (!device_id || !device_info) {
    return res.status(400).json({ ok: false, error: "Invalid payload" });
  }

  try {
    const result = await pool.query(
      `UPDATE push
       SET device_info = $1
       WHERE sub_id = $2 AND device_id = $3`,
      [device_info, userId, device_id]
    );

    return res.json({ ok: true, updated: result.rowCount > 0 });
    } catch (err) {
    log.error('DB error updating device_info for user', { userId, error: err.stack || err });
    return res.status(500).json({ ok: false, error: "Errore interno. Riprova più tardi." });
  }
});

export default router;
