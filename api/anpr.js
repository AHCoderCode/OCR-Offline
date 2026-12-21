export const config = {
  runtime: 'edge'
};

const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;
const ALLOWED_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp'
]);

function json(body, status) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    }
  });
}

export default async function handler(request) {
  if (request.method !== 'POST') {
    return json({ error: 'Only POST requests are supported.' }, 405);
  }

  const serviceUrl = process.env.ANPR_API_URL;
  const apiKey = process.env.ANPR_API_KEY;

  if (!serviceUrl || !apiKey) {
    return json({
      error: 'The number-plate engine is not connected yet. Configure ANPR_API_URL and ANPR_API_KEY in the Vercel project.'
    }, 503);
  }

  try {
    const incoming = await request.formData();
    const file = incoming.get('file');

    if (!file || typeof file === 'string') {
      return json({ error: 'Please upload an image file.' }, 400);
    }

    if (!ALLOWED_TYPES.has(file.type)) {
      return json({
        error: 'Please upload a JPG, PNG, or WebP image.'
      }, 415);
    }

    if (file.size === 0) {
      return json({ error: 'The selected image is empty.' }, 400);
    }

    if (file.size > MAX_UPLOAD_BYTES) {
      return json({ error: 'The image must be 4 MB or smaller.' }, 413);
    }

    const outgoing = new FormData();
    outgoing.append('file', file, file.name || 'vehicle-image');

    const target = serviceUrl.replace(/\/+$/, '') + '/recognize';
    const upstream = await fetch(target, {
      method: 'POST',
      headers: {
        'x-api-key': apiKey
      },
      body: outgoing
    });

    const responseBody = await upstream.text();

    return new Response(responseBody, {
      status: upstream.status,
      headers: {
        'Content-Type': upstream.headers.get('content-type') || 'application/json',
        'Cache-Control': 'no-store'
      }
    });
  } catch (error) {
    console.error('Number-plate API proxy error:', error);

    return json({
      error: 'The number-plate service could not be reached. Please try again.'
    }, 502);
  }
}
