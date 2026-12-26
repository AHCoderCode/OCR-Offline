const OFFICIAL_EXCISE_LOOKUP_URL = 'https://www.excise.gos.pk/online-services/vehicle-verification';

export function buildOfficialExciseLookupUrl(rawPlate) {
  const registration = String(rawPlate || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9-]/g, '')
    .replace(/-{2,}/g, '-')
    .replace(/^-|-$/g, '');

  if (!registration) return null;

  const url = new URL(OFFICIAL_EXCISE_LOOKUP_URL);
  url.searchParams.set('regno', registration);
  return url.toString();
}
