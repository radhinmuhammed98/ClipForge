// Strict per-origin CORS helper (no wildcard '*' fallback)

export function getAllowedOrigins(): string[] {
  const raw = Deno.env.get('ALLOWED_ORIGIN') || '';
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function isOriginAllowed(origin: string | null): boolean {
  if (!origin) return true; // Non-browser / server-to-server call without Origin header
  const allowed = getAllowedOrigins();
  if (allowed.length === 0) return false;
  return allowed.includes(origin);
}

export function buildCorsHeaders(
  req: Request,
  methods = 'GET, POST, DELETE, OPTIONS'
): Record<string, string> {
  const origin = req.headers.get('Origin');
  const allowed = getAllowedOrigins();
  const matchedOrigin = origin && allowed.includes(origin) ? origin : allowed[0] || '';

  const headers: Record<string, string> = {
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
    'Access-Control-Allow-Methods': methods,
    'Vary': 'Origin',
  };

  if (matchedOrigin) {
    headers['Access-Control-Allow-Origin'] = matchedOrigin;
  }

  return headers;
}

export function handleCorsPreflight(
  req: Request,
  methods = 'GET, POST, DELETE, OPTIONS'
): Response | null {
  const origin = req.headers.get('Origin');
  if (req.method === 'OPTIONS') {
    if (origin && !isOriginAllowed(origin)) {
      return new Response(JSON.stringify({ error: 'CORS origin denied.' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json', 'Vary': 'Origin' },
      });
    }
    return new Response('ok', { headers: buildCorsHeaders(req, methods) });
  }
  return null;
}
