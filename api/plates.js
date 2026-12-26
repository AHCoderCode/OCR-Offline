import { createHmac, timingSafeEqual } from "node:crypto";
import mysql from "mysql2/promise";

const TOKEN_LIFETIME_SECONDS = 30 * 24 * 60 * 60;
const MAX_UPLOAD_RECORDS = 100;
const DOWNLOAD_PAGE_SIZE = 200;

let pool;

function normalizePlate(value) {
  return String(value || "")
    .trim()
    .toUpperCase()
    .replace(/\s+/g, "");
}

function isValidRecord(record) {
  const plate = normalizePlate(record?.plate);
  const confidence = record?.confidence;

  return (
    /^[A-Z0-9-]{3,32}$/.test(plate) &&
    Number.isInteger(confidence) &&
    confidence >= 0 &&
    confidence <= 100
  );
}

function safeEqualText(left, right) {
  const a = Buffer.from(String(left));
  const b = Buffer.from(String(right));

  return a.length === b.length && timingSafeEqual(a, b);
}

function getTokenSecret() {
  const secret = String(process.env.SYNC_TOKEN_SECRET || "");

  if (secret.length < 32) {
    throw new Error("SYNC_TOKEN_SECRET must contain at least 32 characters.");
  }

  return secret;
}

function createAccessToken() {
  const now = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(JSON.stringify({
    sub: "ocr-offline-sync",
    iat: now,
    exp: now + TOKEN_LIFETIME_SECONDS
  })).toString("base64url");

  const signature = createHmac("sha256", getTokenSecret())
    .update(payload)
    .digest("base64url");

  return payload + "." + signature;
}

function isValidAccessToken(headerValue) {
  const authorization = String(headerValue || "");
  if (!authorization.startsWith("Bearer ")) return false;

  const token = authorization.slice(7).trim();
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return false;

  try {
    const expected = createHmac("sha256", getTokenSecret())
      .update(parts[0])
      .digest();

    const actual = Buffer.from(parts[1], "base64url");
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      return false;
    }

    const payload = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    const now = Math.floor(Date.now() / 1000);

    return (
      payload.sub === "ocr-offline-sync" &&
      Number.isInteger(payload.exp) &&
      payload.exp > now &&
      Number.isInteger(payload.iat) &&
      payload.iat <= now + 60
    );
  } catch {
    return false;
  }
}

function getPool() {
  const required = [
    "TIDB_HOST",
    "TIDB_USER",
    "TIDB_PASSWORD",
    "SYNC_ACCESS_PASSWORD",
    "SYNC_TOKEN_SECRET"
  ];
  const missing = required.filter((key) => !String(process.env[key] || "").trim());

  if (missing.length) {
    const error = new Error("The plate synchronization service is not configured.");
    error.statusCode = 503;
    throw error;
  }

  if (String(process.env.SYNC_ACCESS_PASSWORD).length < 16) {
    const error = new Error("SYNC_ACCESS_PASSWORD must contain at least 16 characters.");
    error.statusCode = 503;
    throw error;
  }

  getTokenSecret();

  if (!pool) {
    pool = mysql.createPool({
      host: process.env.TIDB_HOST,
      port: Number(process.env.TIDB_PORT || 4000),
      user: process.env.TIDB_USER,
      password: process.env.TIDB_PASSWORD,
      database: process.env.TIDB_DATABASE || "ocr_master",
      ssl: { minVersion: "TLSv1.2", rejectUnauthorized: true },
      waitForConnections: true,
      connectionLimit: 1,
      queueLimit: 0,
      supportBigNumbers: true,
      bigNumberStrings: true
    });
  }

  return pool;
}

function parseBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string") {
    try {
      return JSON.parse(req.body);
    } catch {
      return null;
    }
  }
  return null;
}

function setHeaders(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader("Cache-Control", "no-store");
}

export default async function handler(req, res) {
  setHeaders(res);

  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }

  if (req.method === "GET") {
    try {
      const database = getPool();
      const connection = await database.getConnection();

      try {
        await connection.query("SELECT 1");
      } finally {
        connection.release();
      }

      return res.status(200).json({ status: "online" });
    } catch (error) {
      console.error("Plate API health check failed:", error.code || error.message);
      return res.status(error.statusCode || 503).json({
        status: "offline",
        error: "The plate synchronization service is unavailable."
      });
    }
  }

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const body = parseBody(req);
  if (!body) {
    return res.status(400).json({ error: "A valid JSON request is required." });
  }

  if (body.action === "authenticate") {
    try {
      getPool();

      if (!safeEqualText(body.password || "", process.env.SYNC_ACCESS_PASSWORD)) {
        return res.status(401).json({ error: "The sync password was not accepted." });
      }

      return res.status(200).json({
        success: true,
        token: createAccessToken(),
        expiresIn: TOKEN_LIFETIME_SECONDS
      });
    } catch (error) {
      console.error("Plate API authentication setup failed:", error.code || error.message);
      return res.status(error.statusCode || 503).json({
        error: "The plate synchronization service is not configured."
      });
    }
  }

  if (body.action !== "sync") {
    return res.status(400).json({ error: "Unknown synchronization action." });
  }

  if (!isValidAccessToken(req.headers.authorization)) {
    return res.status(401).json({ error: "Authentication is required." });
  }

  const afterId = String(body.afterId ?? "0");

  if (
    !/^(0|[1-9][0-9]*)$/.test(afterId) ||
    !Array.isArray(body.records) ||
    body.records.length > MAX_UPLOAD_RECORDS ||
    !body.records.every(isValidRecord)
  ) {
    return res.status(400).json({ error: "The synchronization request is invalid." });
  }

  let connection;

  try {
    connection = await getPool().getConnection();
    await connection.beginTransaction();

    const accepted = [];

    for (const record of body.records) {
      const plate = normalizePlate(record.plate);
      const confidence = record.confidence;

      const [insertResult] = await connection.execute(
        "INSERT IGNORE INTO plates (plate, confidence) VALUES (?, ?)",
        [plate, confidence]
      );

      const [existingRows] = await connection.execute(
        "SELECT CAST(id AS CHAR) AS id, plate, confidence FROM plates WHERE plate = ? LIMIT 1",
        [plate]
      );

      if (!existingRows.length) {
        throw new Error("A saved plate could not be read back from the database.");
      }

      accepted.push({
        id: String(existingRows[0].id),
        plate: existingRows[0].plate,
        confidence: Number(existingRows[0].confidence),
        inserted: Number(insertResult.affectedRows) === 1
      });
    }

    await connection.commit();

    const [downloadRows] = await connection.execute(
      "SELECT CAST(id AS CHAR) AS id, plate, confidence FROM plates WHERE id > ? ORDER BY id ASC LIMIT ?",
      [afterId, DOWNLOAD_PAGE_SIZE]
    );

    const records = downloadRows.map((row) => ({
      id: String(row.id),
      plate: row.plate,
      confidence: Number(row.confidence)
    }));

    const nextAfterId = records.length
      ? records[records.length - 1].id
      : afterId;

    return res.status(200).json({
      success: true,
      accepted,
      records,
      nextAfterId,
      hasMore: records.length === DOWNLOAD_PAGE_SIZE
    });
  } catch (error) {
    if (connection) {
      try {
        await connection.rollback();
      } catch {
      }
    }

    console.error("Plate synchronization failed:", error.code || error.message);
    return res.status(error.statusCode || 500).json({
      error: "The plate synchronization request failed. Local records were kept on the phone."
    });
  } finally {
    connection?.release();
  }
}
