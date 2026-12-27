import { Capacitor } from "@capacitor/core";
import {
  CapacitorSQLite,
  SQLiteConnection
} from "@capacitor-community/sqlite";
import { SecureStoragePlugin } from "capacitor-secure-storage-plugin";

const DATABASE_NAME = "ocr_offline_plates";
const TOKEN_KEY = "ocr_offline_plate_sync_token";
const API_URL = String(import.meta.env.VITE_PLATE_SYNC_API_URL || "https://ocr-offline.vercel.app/api/plates").trim();

const sqlite = new SQLiteConnection(CapacitorSQLite);

let databasePromise = null;
let synchronizationPromise = null;

function normalizePlate(value) {
  return String(value || "")
    .trim()
    .toUpperCase()
    .replace(/\s+/g, "");
}

function isAndroidApp() {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === "android";
}

async function getDatabase() {
  if (!isAndroidApp()) return null;

  if (!databasePromise) {
    databasePromise = (async () => {
      const consistency = await sqlite.checkConnectionsConsistency();
      const isConnection = (await sqlite.isConnection(DATABASE_NAME, false)).result;

      let db;

      if (consistency.result && isConnection) {
        db = await sqlite.retrieveConnection(DATABASE_NAME, false);
      } else {
        if (isConnection) {
          try {
            await sqlite.closeConnection(DATABASE_NAME, false);
          } catch {
          }
        }

        db = await sqlite.createConnection(
          DATABASE_NAME,
          false,
          "no-encryption",
          1,
          false
        );
      }

      await db.open();

      await db.execute(
        "CREATE TABLE IF NOT EXISTS plates (" +
          "plate TEXT PRIMARY KEY NOT NULL," +
          "confidence INTEGER NOT NULL CHECK (confidence >= 0 AND confidence <= 100)" +
        ");"
      );
      await db.execute(
        "CREATE TABLE IF NOT EXISTS pending_sync (" +
          "plate TEXT PRIMARY KEY NOT NULL" +
        ");"
      );
      await db.execute(
        "CREATE TABLE IF NOT EXISTS sync_state (" +
          "name TEXT PRIMARY KEY NOT NULL," +
          "value TEXT NOT NULL" +
        ");"
      );
      await db.run(
        "INSERT OR IGNORE INTO sync_state (name, value) VALUES ('last_id', '0')"
      );

      return db;
    })().catch((error) => {
      databasePromise = null;
      throw error;
    });
  }

  return databasePromise;
}

async function readAccessToken() {
  try {
    const result = await SecureStoragePlugin.get({ key: TOKEN_KEY });
    return String(result?.value || "");
  } catch {
    return "";
  }
}

async function removeAccessToken() {
  try {
    await SecureStoragePlugin.remove({ key: TOKEN_KEY });
  } catch {
  }
}

async function requestSyncPassword(previousError = "") {
  const dialog = document.getElementById("syncPasswordDialog");
  const form = document.getElementById("syncPasswordForm");
  const input = document.getElementById("syncPasswordInput");
  const cancelButton = document.getElementById("syncPasswordCancel");
  const errorText = document.getElementById("syncPasswordError");

  if (!dialog || !form || !input || !cancelButton || typeof dialog.showModal !== "function") {
    throw new Error("The database sync password dialog is unavailable.");
  }

  errorText.textContent = previousError;
  input.value = "";

  return new Promise((resolve) => {
    let finished = false;

    const finish = (value) => {
      if (finished) return;
      finished = true;
      form.removeEventListener("submit", onSubmit);
      cancelButton.removeEventListener("click", onCancel);
      dialog.removeEventListener("cancel", onDialogCancel);

      if (dialog.open) dialog.close();
      input.value = "";
      resolve(value);
    };

    const onSubmit = (event) => {
      event.preventDefault();
      const value = input.value.trim();

      if (!value) {
        errorText.textContent = "Enter the sync password to connect this phone.";
        input.focus();
        return;
      }

      finish(value);
    };

    const onCancel = () => finish(null);
    const onDialogCancel = (event) => {
      event.preventDefault();
      finish(null);
    };

    form.addEventListener("submit", onSubmit);
    cancelButton.addEventListener("click", onCancel);
    dialog.addEventListener("cancel", onDialogCancel);
    dialog.showModal();
    input.focus();
  });
}

async function authenticate() {
  if (!API_URL) {
    throw new Error("Shared database sync is not configured in this APK build.");
  }

  const healthResponse = await fetch(API_URL, {
    method: "GET",
    cache: "no-store"
  });

  if (!healthResponse.ok) {
    throw new Error("The shared database is not reachable yet (HTTP " + healthResponse.status + ").");
  }

  const health = await healthResponse.json();
  if (health.status !== "online") {
    throw new Error("The shared database is not ready to accept this phone.");
  }

  let lastError = "";

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const password = await requestSyncPassword(lastError);

    if (!password) {
      throw new Error("Sync setup was cancelled. Offline records remain saved on this phone.");
    }

    const response = await fetch(API_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      cache: "no-store",
      body: JSON.stringify({ action: "authenticate", password })
    });

    if (response.status === 401) {
      lastError = "That sync password was not accepted. Check it and try again.";
      continue;
    }

    if (!response.ok) {
      throw new Error("The shared database could not authenticate this phone (HTTP " + response.status + ").");
    }

    const data = await response.json();

    if (!data.success || typeof data.token !== "string" || !data.token) {
      throw new Error("The shared database returned an invalid authentication response.");
    }

    await SecureStoragePlugin.set({
      key: TOKEN_KEY,
      value: data.token
    });

    return data.token;
  }

  throw new Error("The sync password was not accepted after three attempts.");
}

async function postSyncRequest(payload) {
  if (!API_URL) {
    throw new Error("Shared database sync is not configured in this APK build.");
  }

  let token = await readAccessToken();
  if (!token) token = await authenticate();

  let response = await fetch(API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + token
    },
    cache: "no-store",
    body: JSON.stringify(payload)
  });

  if (response.status === 401) {
    await removeAccessToken();
    token = await authenticate();

    response = await fetch(API_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + token
      },
      cache: "no-store",
      body: JSON.stringify(payload)
    });
  }

  if (!response.ok) {
    throw new Error("The plate sync service returned HTTP " + response.status + ".");
  }

  return response.json();
}

export async function initializePlateDatabase() {
  return getDatabase();
}

export async function saveRecognizedPlate(plateText, confidence) {
  const db = await getDatabase();

  if (!db) {
    return { status: "UNAVAILABLE" };
  }

  const plate = normalizePlate(plateText);

  if (
    !/^[A-Z0-9-]{3,32}$/.test(plate) ||
    !Number.isInteger(confidence) ||
    confidence < 0 ||
    confidence > 100
  ) {
    return { status: "NOT_SAVED" };
  }

  const existing = await db.query(
    "SELECT confidence FROM plates WHERE plate = ? LIMIT 1",
    [plate]
  );

  if (existing.values?.length) {
    return {
      status: "ALREADY_SAVED",
      confidence: Number(existing.values[0].confidence)
    };
  }

  await db.beginTransaction();

  try {
    const inserted = await db.run(
      "INSERT OR IGNORE INTO plates (plate, confidence) VALUES (?, ?)",
      [plate, confidence],
      false
    );

    const wasInserted = Number(inserted?.changes?.changes || 0) > 0;

    if (wasInserted) {
      await db.run(
        "INSERT OR IGNORE INTO pending_sync (plate) VALUES (?)",
        [plate],
        false
      );
    }

    await db.commitTransaction();

    if (!wasInserted) {
      const saved = await db.query(
        "SELECT confidence FROM plates WHERE plate = ? LIMIT 1",
        [plate]
      );

      return {
        status: "ALREADY_SAVED",
        confidence: Number(saved.values?.[0]?.confidence ?? confidence)
      };
    }

    return {
      status: "NEWLY_SAVED",
      confidence
    };
  } catch (error) {
    try {
      await db.rollbackTransaction();
    } catch {
    }
    throw error;
  }
}

async function getLastSyncId(db) {
  const result = await db.query(
    "SELECT value FROM sync_state WHERE name = 'last_id' LIMIT 1"
  );

  return String(result.values?.[0]?.value || "0");
}

async function performSynchronization() {
  const db = await getDatabase();

  if (!db) {
    return { synchronized: false, uploaded: 0, downloaded: 0 };
  }

  if (!API_URL) {
    throw new Error("Shared database sync is not configured in this APK build.");
  }

  let uploaded = 0;
  let downloaded = 0;

  for (let page = 0; page < 10000; page += 1) {
    const pendingResult = await db.query(
      "SELECT plates.plate, plates.confidence " +
      "FROM plates INNER JOIN pending_sync ON pending_sync.plate = plates.plate " +
      "ORDER BY plates.plate LIMIT 100"
    );

    const pending = pendingResult.values || [];
    const afterId = await getLastSyncId(db);

    const data = await postSyncRequest({
      action: "sync",
      afterId,
      records: pending.map((record) => ({
        plate: record.plate,
        confidence: Number(record.confidence)
      }))
    });

    if (
      !data.success ||
      !Array.isArray(data.accepted) ||
      !Array.isArray(data.records) ||
      !/^(0|[1-9][0-9]*)$/.test(String(data.nextAfterId))
    ) {
      throw new Error("The shared database returned an invalid synchronization response.");
    }

    for (const record of data.accepted) {
      await db.run(
        "INSERT OR REPLACE INTO plates (plate, confidence) VALUES (?, ?)",
        [record.plate, Number(record.confidence)]
      );

      await db.run(
        "DELETE FROM pending_sync WHERE plate = ?",
        [record.plate]
      );

      if (record.inserted) uploaded += 1;
    }

    for (const record of data.records) {
      await db.run(
        "INSERT OR IGNORE INTO plates (plate, confidence) VALUES (?, ?)",
        [record.plate, Number(record.confidence)]
      );
      downloaded += 1;
    }

    await db.run(
      "UPDATE sync_state SET value = ? WHERE name = 'last_id'",
      [String(data.nextAfterId)]
    );

    const remaining = await db.query(
      "SELECT COUNT(*) AS total FROM pending_sync"
    );
    const pendingCount = Number(remaining.values?.[0]?.total || 0);

    if (!data.hasMore && pendingCount === 0) {
      return {
        synchronized: true,
        uploaded,
        downloaded
      };
    }

    if (data.hasMore && String(data.nextAfterId) === afterId) {
      throw new Error("The shared database did not advance the download cursor.");
    }
  }

  throw new Error("Synchronization reached its safety limit. Local records remain saved.");
}

export function syncAllPlates() {
  if (synchronizationPromise) return synchronizationPromise;

  synchronizationPromise = performSynchronization().finally(() => {
    synchronizationPromise = null;
  });

  return synchronizationPromise;
}
