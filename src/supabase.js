import { createClient } from '@supabase/supabase-js';
import { auth } from './firebase.js';

const SUPABASE_URL = import.meta.env.VITE_SUPABASE_URL;
const supabase = createClient(SUPABASE_URL, import.meta.env.VITE_SUPABASE_ANON_KEY);
const BUCKET = 'seaflow-documents';

/** Calls the file-gateway Edge Function with the signed-in user's Firebase ID token. */
async function gateway(body) {
  const idToken = await auth.currentUser?.getIdToken();
  if (!idToken) throw Object.assign(new Error('Not signed in'), { status: 401 });

  const res = await fetch(`${SUPABASE_URL}/functions/v1/file-gateway`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${idToken}` },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || 'Request failed'), { status: res.status });
  return data;
}

/**
 * Uploads a File. kind: 'report' | 'billing' | 'referral'.
 * Returns { path, name, contentType }, which is what Firestore stores.
 */
export async function uploadFile(file, { kind, ref, visitId }) {
  const { path, token } = await gateway({
    action: 'upload', kind, ref, visitId, contentType: file.type,
  });
  const { error } = await supabase.storage
    .from(BUCKET)
    .uploadToSignedUrl(path, token, file, { contentType: file.type });
  if (error) throw error;
  return { path, name: file.name, contentType: file.type };
}

/** Billing statements always live at a predictable path. */
export const billingPath = (ref, visitId) =>
  `endorsements/${ref}/billing/${visitId}/statement.pdf`;

/** 60-second link for viewing a stored file. Throws with status 403 if access is refused. */
export async function getFileUrl(path) {
  const { url } = await gateway({ action: 'download', path });
  return url;
}