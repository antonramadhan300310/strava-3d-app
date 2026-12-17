// Supabase Edge Function — fan out a new announcement to every FCM device.
//
// Trigger it with a Database Webhook on `public.announcements` (INSERT) or a
// manual POST. Deploy:
//   supabase functions deploy send-announcement-push --no-verify-jwt
// Secrets (Dashboard → Edge Functions → Secrets):
//   FIREBASE_SERVICE_ACCOUNT_JSON  the service-account JSON, one line
//   ANNOUNCEMENT_WEBHOOK_SECRET    optional shared secret for the webhook
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are injected by Supabase.

const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';
const CHANNEL_ID = 'allmova_general';

type ServiceAccount = {
  project_id: string;
  client_email: string;
  private_key: string;
  token_uri?: string;
};

type PushMessage = {
  title: string;
  body: string;
  data: Record<string, string>;
};

type TokenRow = { id: string; token: string };

type AnnouncementInput = {
  title: string;
  body: string;
  actionType: string | null;
  actionUrl: string | null;
};

const encoder = new TextEncoder();

function base64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlJson(value: unknown): string {
  return base64Url(encoder.encode(JSON.stringify(value)));
}

function pemToPkcs8(pem: string): ArrayBuffer {
  const body = pem
    .replace(/-----BEGIN PRIVATE KEY-----/, '')
    .replace(/-----END PRIVATE KEY-----/, '')
    .replace(/\s+/g, '');
  const binary = atob(body);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return buffer;
}

async function signJwt(account: ServiceAccount): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', typ: 'JWT' };
  const claims = {
    iss: account.client_email,
    scope: FCM_SCOPE,
    aud: account.token_uri ?? DEFAULT_TOKEN_URI,
    iat: now,
    exp: now + 3600,
  };
  const unsigned = `${base64UrlJson(header)}.${base64UrlJson(claims)}`;
  const key = await crypto.subtle.importKey(
    'pkcs8',
    pemToPkcs8(account.private_key),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    key,
    encoder.encode(unsigned),
  );
  return `${unsigned}.${base64Url(new Uint8Array(signature))}`;
}

let cachedAccessToken: { token: string; expiresAt: number } | null = null;

async function getAccessToken(account: ServiceAccount): Promise<string> {
  if (cachedAccessToken && cachedAccessToken.expiresAt > Date.now() + 60_000) {
    return cachedAccessToken.token;
  }

  const assertion = await signJwt(account);
  const response = await fetch(account.token_uri ?? DEFAULT_TOKEN_URI, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }),
  });
  if (!response.ok) {
    throw new Error(`OAuth token request failed (${response.status}): ${await response.text()}`);
  }
  const payload = (await response.json()) as { access_token?: string; expires_in?: number };
  if (!payload.access_token) throw new Error('OAuth response has no access_token');

  cachedAccessToken = {
    token: payload.access_token,
    expiresAt: Date.now() + (payload.expires_in ?? 3600) * 1000,
  };
  return payload.access_token;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function isSafeUrl(value: string): boolean {
  return /^https?:\/\/[^\s]+$/i.test(value);
}

function resolveTab(value: string): string | null {
  const normalised = value.trim().toLowerCase().replace(/^tab:/, '').replace(/^#?\/?/, '');
  return ['routes', 'record', 'activities'].includes(normalised) ? normalised : null;
}

/** A Database Webhook wraps the row in `{ type, table, schema, record }`. */
export function normalizeAnnouncement(payload: Record<string, unknown>): AnnouncementInput | null {
  const record =
    payload.record && typeof payload.record === 'object'
      ? (payload.record as Record<string, unknown>)
      : payload;

  const type = text(payload.type).toUpperCase();
  if (type && type !== 'INSERT') return null;
  if (text(payload.table) && text(payload.table) !== 'announcements') return null;
  if (record.is_active === false) return null;

  const title = text(record.title) || text(record.message) || 'ALLMOVA';
  const body = text(record.body) || text(record.message) || text(record.description);
  if (!body) return null;

  const actionTypeRaw = text(record.action_type).toLowerCase();
  let actionType: string | null = null;
  let actionUrl: string | null = null;
  if (actionTypeRaw === 'ota_check') {
    actionType = 'ota_check';
  } else if (actionTypeRaw === 'url' && isSafeUrl(text(record.action_url))) {
    actionType = 'url';
    actionUrl = text(record.action_url);
  } else if (actionTypeRaw === 'tab') {
    const tab = resolveTab(text(record.action_url));
    if (tab) {
      actionType = 'tab';
      actionUrl = tab;
    }
  }

  return { title, body, actionType, actionUrl };
}

export function buildPushMessage(input: AnnouncementInput): PushMessage {
  const data: Record<string, string> = {};
  if (input.actionType) data.action_type = input.actionType;
  if (input.actionUrl) data.action_url = input.actionUrl;
  return { title: input.title, body: input.body, data };
}

function isUnregistered(status: number, body: string): boolean {
  return status === 404 || body.includes('UNREGISTERED');
}

export function buildFcmMessage(token: string, message: PushMessage) {
  return {
    message: {
      token,
      notification: { title: message.title, body: message.body },
      data: message.data,
      android: {
        priority: 'HIGH',
        notification: {
          channel_id: CHANNEL_ID,
          sound: 'default',
          default_vibrate_timings: true,
        },
      },
    },
  };
}

async function sendToToken(
  projectId: string,
  accessToken: string,
  token: string,
  message: PushMessage,
): Promise<{ ok: boolean; unregistered: boolean; detail?: string }> {
  const response = await fetch(
    `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(buildFcmMessage(token, message)),
    },
  );

  if (response.ok) return { ok: true, unregistered: false };
  const detail = await response.text();
  return { ok: false, unregistered: isUnregistered(response.status, detail), detail };
}

async function loadTokens(supabaseUrl: string, serviceKey: string): Promise<TokenRow[]> {
  const response = await fetch(`${supabaseUrl}/rest/v1/user_push_tokens?select=id,token`, {
    headers: {
      apikey: serviceKey,
      authorization: `Bearer ${serviceKey}`,
    },
  });
  if (!response.ok) {
    throw new Error(`Failed to load tokens (${response.status}): ${await response.text()}`);
  }
  const rows = (await response.json()) as TokenRow[];
  return Array.isArray(rows) ? rows.filter((row) => row?.token) : [];
}

async function deleteTokens(
  supabaseUrl: string,
  serviceKey: string,
  ids: string[],
): Promise<void> {
  if (ids.length === 0) return;
  const filter = ids.map((id) => `"${id}"`).join(',');
  const response = await fetch(
    `${supabaseUrl}/rest/v1/user_push_tokens?id=in.(${encodeURIComponent(filter)})`,
    {
      method: 'DELETE',
      headers: {
        apikey: serviceKey,
        authorization: `Bearer ${serviceKey}`,
        prefer: 'return=minimal',
      },
    },
  );
  if (!response.ok) {
    console.error(`Failed to delete stale tokens (${response.status}): ${await response.text()}`);
  }
}

function chunk<T>(items: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    result.push(items.slice(index, index + size));
  }
  return result;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function isAuthorized(request: Request): boolean {
  const secret = Deno.env.get('ANNOUNCEMENT_WEBHOOK_SECRET');
  if (!secret) return true;
  const header =
    request.headers.get('x-webhook-secret') ??
    request.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ??
    '';
  return header === secret;
}

const handleRequest = async (request: Request): Promise<Response> => {
  if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
  if (!isAuthorized(request)) return json({ error: 'Unauthorized' }, 401);

  let payload: Record<string, unknown>;
  try {
    payload = (await request.json()) as Record<string, unknown>;
  } catch {
    return json({ error: 'Invalid JSON body' }, 400);
  }

  const announcement = normalizeAnnouncement(payload);
  if (!announcement) {
    return json({ skipped: true, reason: 'not an active announcement insert' });
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  const serviceAccountRaw = Deno.env.get('FIREBASE_SERVICE_ACCOUNT_JSON');
  if (!supabaseUrl || !serviceKey || !serviceAccountRaw) {
    return json({ error: 'FIREBASE_SERVICE_ACCOUNT_JSON / Supabase secrets missing' }, 500);
  }

  let account: ServiceAccount;
  try {
    account = JSON.parse(serviceAccountRaw) as ServiceAccount;
  } catch {
    return json({ error: 'FIREBASE_SERVICE_ACCOUNT_JSON is not valid JSON' }, 500);
  }
  if (!account.project_id || !account.client_email || !account.private_key) {
    return json({ error: 'Service account is missing project_id/client_email/private_key' }, 500);
  }

  try {
    const [accessToken, tokens] = await Promise.all([
      getAccessToken(account),
      loadTokens(supabaseUrl, serviceKey),
    ]);
    const message = buildPushMessage(announcement);

    let sent = 0;
    const staleIds: string[] = [];
    const failures: string[] = [];

    for (const batch of chunk(tokens, 20)) {
      const results = await Promise.all(
        batch.map(async (row) => ({
          row,
          result: await sendToToken(account.project_id, accessToken, row.token, message),
        })),
      );
      for (const { row, result } of results) {
        if (result.ok) sent += 1;
        else if (result.unregistered) staleIds.push(row.id);
        else failures.push(`${row.token.slice(0, 12)}…: ${result.detail ?? 'unknown error'}`);
      }
    }

    await deleteTokens(supabaseUrl, serviceKey, staleIds);

    return json({
      announcement: { title: announcement.title, action: announcement.actionType },
      totalTokens: tokens.length,
      sent,
      removed: staleIds.length,
      failed: failures.length,
      failures: failures.slice(0, 5),
    });
  } catch (cause) {
    return json({ error: cause instanceof Error ? cause.message : 'Unknown error' }, 500);
  }
};

// Node imports this module only to test the pure helpers; Deno runs the server.
if (typeof Deno !== 'undefined') Deno.serve(handleRequest);
