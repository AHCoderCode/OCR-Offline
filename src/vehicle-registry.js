const DATABASE_NAME = 'ocr-offline-vehicle-results';
const DATABASE_VERSION = 1;
const STORE_NAME = 'vehicle-results';
const LOOKUP_TIMEOUT_MS = 10000;
const inFlightLookups = new Map();

export function normalizePlateNumber(value) {
  return String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function normalizeVehicleLookupResponse(data, checkedAt = new Date().toISOString()) {
  if (!data || typeof data !== 'object') return null;

  if (data.databaseStatus === 'NOT_FOUND') {
    return {
      databaseStatus: 'NOT_FOUND',
      registrationStatus: 'UNVERIFIED',
      make: '',
      model: '',
      checkedAt
    };
  }

  if (data.databaseStatus !== 'EXISTS' || typeof data.registered !== 'boolean') {
    return null;
  }

  const make = typeof data.make === 'string' ? data.make.trim() : '';
  const model = typeof data.model === 'string' ? data.model.trim() : '';
  if (!make || !model) return null;

  return {
    databaseStatus: 'EXISTS',
    registrationStatus: data.registered ? 'REGISTERED' : 'NOT REGISTERED',
    make,
    model,
    checkedAt
  };
}

function openCache() {
  if (!globalThis.indexedDB) {
    return Promise.reject(new Error('Persistent app storage is unavailable on this device.'));
  }

  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(STORE_NAME)) {
        database.createObjectStore(STORE_NAME, { keyPath: 'plate' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Could not open the saved vehicle database.'));
    request.onblocked = () => reject(new Error('Saved vehicle database is blocked by another app operation.'));
  });
}

async function readCachedResult(plate) {
  const database = await openCache();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, 'readonly');
    const request = transaction.objectStore(STORE_NAME).get(plate);
    request.onsuccess = () => resolve(request.result || null);
    request.onerror = () => reject(request.error || new Error('Could not read the saved vehicle result.'));
    transaction.oncomplete = () => database.close();
    transaction.onerror = () => database.close();
  });
}

async function saveCachedResult(plate, result) {
  const database = await openCache();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, 'readwrite');
    transaction.objectStore(STORE_NAME).put({ plate, ...result });
    transaction.oncomplete = () => {
      database.close();
      resolve(true);
    };
    transaction.onerror = () => {
      database.close();
      reject(transaction.error || new Error('Could not save the vehicle result.'));
    };
    transaction.onabort = () => {
      database.close();
      reject(transaction.error || new Error('Saving the vehicle result was interrupted.'));
    };
  });
}

function unavailable(message) {
  return {
    databaseStatus: 'UNAVAILABLE',
    registrationStatus: 'UNVERIFIED',
    make: '',
    model: '',
    checkedAt: null,
    cacheHit: false,
    message
  };
}

async function requestVehicleResult(plate) {
  const endpoint = String(import.meta.env?.VITE_VEHICLE_LOOKUP_URL || '').trim();
  if (!endpoint) {
    return unavailable('OFFICIAL LOOKUP NOT CONNECTED · No authorised live Excise connector is configured. Use the official portal link to complete verification.');
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), LOOKUP_TIMEOUT_MS);
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ plate }),
      signal: controller.signal
    });
    if (!response.ok) {
      return unavailable('DATABASE UNAVAILABLE · The vehicle database service returned an error.');
    }

    const payload = await response.json();
    const normalized = normalizeVehicleLookupResponse(payload);
    if (!normalized) {
      return unavailable('DATABASE UNAVAILABLE · The response did not contain a complete, trusted lookup result.');
    }

    try {
      await saveCachedResult(plate, normalized);
    } catch (error) {
      console.warn('Vehicle result could not be saved for repeat checks:', error);
    }

    return { ...normalized, cacheHit: false };
  } catch (error) {
    const message = error?.name === 'AbortError'
      ? 'DATABASE UNAVAILABLE · The connected lookup service did not respond within 10 seconds.'
      : 'DATABASE UNAVAILABLE · The vehicle database could not be reached.';
    return unavailable(message);
  } finally {
    clearTimeout(timeout);
  }
}

export async function lookupVehicle(rawPlate) {
  const plate = normalizePlateNumber(rawPlate);
  if (!plate) return unavailable('DATABASE UNAVAILABLE · The recognized plate number is empty.');

  try {
    const cached = await readCachedResult(plate);
    if (cached && cached.databaseStatus && cached.checkedAt) {
      return { ...cached, cacheHit: true };
    }
  } catch (error) {
    console.warn('Persistent vehicle result cache could not be read:', error);
  }

  if (inFlightLookups.has(plate)) return inFlightLookups.get(plate);

  const lookup = requestVehicleResult(plate).finally(() => {
    inFlightLookups.delete(plate);
  });
  inFlightLookups.set(plate, lookup);
  return lookup;
}
