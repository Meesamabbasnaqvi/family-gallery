// Supabase Edge Function: sends Web Push notifications on DB webhook INSERT events.
// Deploy:
//   supabase secrets set VAPID_PUBLIC_KEY=... VAPID_PRIVATE_KEY=... VAPID_SUBJECT=mailto:you@example.com WEBHOOK_SECRET=long-random-secret
//   supabase functions deploy send-push --no-verify-jwt
// Then create Database Webhooks in Supabase Dashboard with HTTP header:
//   x-webhook-secret: <your WEBHOOK_SECRET>
// for INSERT events on: public.messages, public.photos, public.photo_comments, public.join_requests

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import webpush from 'npm:web-push@3.6.7';

const SUPABASE_URL = (Deno.env.get('SUPABASE_URL') ?? '').trim();
const SERVICE_KEY = (Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '').trim();
const VAPID_PUBLIC = (Deno.env.get('VAPID_PUBLIC_KEY') ?? '').trim();
const VAPID_PRIVATE = (Deno.env.get('VAPID_PRIVATE_KEY') ?? '').trim();
const VAPID_SUBJECT = (Deno.env.get('VAPID_SUBJECT') ?? 'mailto:admin@example.com').trim();
const WEBHOOK_SECRET = (Deno.env.get('WEBHOOK_SECRET') ?? '').trim();

const ALLOWED_PUSH_HOSTS = new Set([
  'fcm.googleapis.com',
  'android.googleapis.com',
  'updates.push.services.mozilla.com',
  'updates-autopush.stage.mozaws.net',
  'updates-autopush.dev.mozaws.net'
]);

const ALLOWED_PUSH_SUFFIXES = [
  '.push.services.mozilla.com',
  '.push.apple.com',
  '.notify.windows.com',
  '.wns.windows.com',
  '.push.samsungosp.com'
];

function isAllowedPushEndpoint(raw: string): boolean {
  if (!raw || raw.length > 2048 || /\s/.test(raw)) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return false;
  const host = url.hostname.toLowerCase();
  if (!host || host.includes(':') || /^\d+(?:\.\d+){3}$/.test(host)) return false;
  if (
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localhost') ||
    host.endsWith('.supabase.co') ||
    host.endsWith('.supabase.in')
  ) {
    return false;
  }
  if (ALLOWED_PUSH_HOSTS.has(host)) return true;
  return ALLOWED_PUSH_SUFFIXES.some(suffix => host.endsWith(suffix) && host.length > suffix.length);
}

async function timingSafeEqualStr(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b))
  ]);
  const ab = new Uint8Array(ha);
  const bb = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < ab.length; i++) diff |= ab[i] ^ bb[i];
  return diff === 0;
}

let vapidConfigured = false;
if (VAPID_PUBLIC && VAPID_PRIVATE) {
  try {
    webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC, VAPID_PRIVATE);
    vapidConfigured = true;
  } catch (err) {
    console.error('Failed to configure VAPID details:', err);
  }
}

const sb = createClient(SUPABASE_URL, SERVICE_KEY);

async function profileName(userId: string | null | undefined): Promise<string> {
  if (!userId) return 'Family';
  const { data } = await sb.from('profiles').select('name').eq('id', userId).maybeSingle();
  return data?.name || 'Family';
}

async function resolveEvent(table: string, record: Record<string, unknown>) {
  if (table === 'messages') {
    const chatId = String(record.chat_id || '');
    const senderId = String(record.sender_id || '');
    const msgId = String(record.id || '');
    if (!chatId || !senderId) return null;
    const [{ data: members }, { data: chat }] = await Promise.all([
      sb.from('chat_members')
        .select('user_id')
        .eq('chat_id', chatId)
        .neq('user_id', senderId),
      sb.from('chats')
        .select('family_id')
        .eq('id', chatId)
        .maybeSingle()
    ]);
    const recipients = (members || []).map(m => m.user_id).filter(Boolean);
    if (!recipients.length) return null;
    const sender = await profileName(senderId);
    const isSnap = record.kind === 'snap';
    return {
      recipients,
      payload: {
        title: isSnap ? `New Snap from ${sender}` : sender,
        body: isSnap ? 'Tap to view before it expires' : String(record.body || 'Sent a message').slice(0, 140),
        tag: `fg-chat-${chatId}`,
        tab: 'chats',
        peerId: senderId,
        familyId: chat?.family_id ? String(chat.family_id) : null,
        eventId: msgId || null
      }
    };
  }

  if (table === 'photos') {
    const familyId = String(record.family_id || '');
    const ownerId = String(record.owner_id || '');
    const photoId = String(record.id || '');
    if (!familyId || !ownerId || record.visibility !== 'family') return null;
    const { data: members } = await sb
      .from('members')
      .select('user_id')
      .eq('family_id', familyId)
      .neq('user_id', ownerId);
    const recipients = (members || []).map(m => m.user_id).filter(Boolean);
    if (!recipients.length) return null;
    const owner = await profileName(ownerId);
    return {
      recipients,
      payload: {
        title: `New memory from ${owner}`,
        body: String(record.caption || record.album || 'Added a new photo to your family gallery').slice(0, 140),
        tag: `fg-photo-${photoId}`,
        tab: 'gallery',
        photoId,
        familyId,
        eventId: photoId || null
      }
    };
  }

  if (table === 'photo_shares') {
    const photoId = String(record.photo_id || '');
    const targetId = String(record.user_id || '');
    if (!photoId || !targetId) return null;
    const { data: photo } = await sb
      .from('photos')
      .select('owner_id, family_id, visibility, caption, album')
      .eq('id', photoId)
      .maybeSingle();
    if (!photo?.owner_id || photo.owner_id === targetId || photo.visibility !== 'selected') return null;
    const owner = await profileName(photo.owner_id);
    return {
      recipients: [targetId],
      payload: {
        title: `${owner} shared a photo with you`,
        body: String(photo.caption || photo.album || 'Tap to view').slice(0, 140),
        tag: `fg-photo-${photoId}`,
        tab: 'gallery',
        photoId,
        familyId: photo.family_id ? String(photo.family_id) : null,
        eventId: `share-${photoId}-${targetId}`
      }
    };
  }

  if (table === 'photo_comments') {
    const photoId = String(record.photo_id || '');
    const authorId = String(record.user_id || '');
    const commentId = String(record.id || '');
    if (!photoId || !authorId) return null;
    const { data: photo } = await sb
      .from('photos')
      .select('owner_id, family_id')
      .eq('id', photoId)
      .maybeSingle();
    if (!photo?.owner_id || photo.owner_id === authorId) return null;
    const author = await profileName(authorId);
    return {
      recipients: [photo.owner_id],
      payload: {
        title: `${author} commented on your photo`,
        body: String(record.body || '').slice(0, 140),
        tag: `fg-comment-${photoId}`,
        tab: 'gallery',
        photoId,
        familyId: photo.family_id ? String(photo.family_id) : null,
        eventId: commentId || null
      }
    };
  }

  if (table === 'join_requests') {
    const familyId = String(record.family_id || '');
    const requesterId = String(record.user_id || '');
    const reqId = String(record.id || '');
    if (!familyId || record.status !== 'pending') return null;
    const { data: fam } = await sb.from('families').select('name, created_by').eq('id', familyId).maybeSingle();
    if (!fam?.created_by || fam.created_by === requesterId) return null;
    const requesterName = await profileName(requesterId);
    return {
      recipients: [fam.created_by],
      payload: {
        title: `Join request for ${fam.name || 'your family'}`,
        body: `${requesterName} wants to join. Open menu to review.`,
        tag: `fg-join-${familyId}`,
        tab: 'gallery',
        familyId,
        requests: true,
        eventId: reqId ? `join-${reqId}-${String(record.created_at || '')}` : null
      }
    };
  }

  return null;
}

Deno.serve(async req => {
  if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
  if (!SUPABASE_URL || !SERVICE_KEY) {
    return new Response(JSON.stringify({ error: 'Supabase config missing' }), { status: 500 });
  }
  if (!WEBHOOK_SECRET) {
    return new Response(JSON.stringify({ error: 'WEBHOOK_SECRET not configured' }), { status: 500 });
  }
  const providedSecret = req.headers.get('x-webhook-secret') ?? '';
  if (!providedSecret || !(await timingSafeEqualStr(providedSecret, WEBHOOK_SECRET))) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });
  }
  if (!vapidConfigured) {
    return new Response(JSON.stringify({ error: 'VAPID keys not configured' }), { status: 500 });
  }

  const event = await req.json().catch(() => null);
  const table = String(event?.table || '');
  const isPendingReRequest =
    table === 'join_requests' &&
    event?.type === 'UPDATE' &&
    event?.record?.status === 'pending' &&
    event?.old_record?.status !== 'pending';
  if (!event || !event.record || (event.type !== 'INSERT' && !isPendingReRequest) || (event.schema && event.schema !== 'public')) {
    return new Response(JSON.stringify({ skipped: true }), { status: 200 });
  }

  const resolved = await resolveEvent(table, event.record);
  if (!resolved?.recipients?.length) {
    return new Response(JSON.stringify({ sent: 0 }), { status: 200 });
  }

  const { data: subs } = await sb
    .from('push_subscriptions')
    .select('endpoint, p256dh, auth')
    .in('user_id', resolved.recipients);

  if (!subs?.length) {
    return new Response(JSON.stringify({ sent: 0 }), { status: 200 });
  }

  const body = JSON.stringify(resolved.payload);
  let sent = 0;
  const stale: string[] = [];

  await Promise.all(
    subs.map(async sub => {
      if (!isAllowedPushEndpoint(sub.endpoint)) {
        stale.push(sub.endpoint);
        return;
      }
      try {
        await webpush.sendNotification(
          { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
          body
        );
        sent++;
      } catch (err) {
        const code = (err as { statusCode?: number })?.statusCode;
        if (code === 404 || code === 410) stale.push(sub.endpoint);
      }
    })
  );

  if (stale.length) {
    await sb.from('push_subscriptions').delete().in('endpoint', stale);
  }

  return new Response(JSON.stringify({ sent, removedStale: stale.length }), {
    headers: { 'content-type': 'application/json' }
  });
});
