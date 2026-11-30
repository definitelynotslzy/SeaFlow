import { createClient } from 'npm:@supabase/supabase-js@2';
import { createRemoteJWKSet, jwtVerify } from 'npm:jose@5';

const PROJECT_ID = Deno.env.get('FIREBASE_PROJECT_ID')!;
const BUCKET = 'seaflow_documents';
const ID = /^[A-Za-z0-9_-]+$/;
const FILE = /^[A-Za-z0-9_-]+\.(pdf|jpg|png)$/;
const EXT: Record<string, string> = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png' };

const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
const JWKS = createRemoteJWKSet(
  new URL('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com'),
);

const cors = {
  'Access-Control-Allow-Origin': '*', // tighten before going live
  'Access-Control-Allow-Headers': 'authorization, content-type',
};
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...cors, 'Content-Type': 'application/json' } });

// Reads a Firestore doc AS THE CALLER, so your Firestore rules decide. Returns null if refused or missing.
async function fsGet(idToken: string, docPath: string) {
  const res = await fetch(
    `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents/${docPath}`,
    { headers: { Authorization: `Bearer ${idToken}` } },
  );
  return res.ok ? await res.json() : null;
}
const str = (doc: any, f: string) => doc?.fields?.[f]?.stringValue;

async function isClinicUser(idToken: string, uid: string) {
  const u = await fsGet(idToken, `users/${uid}`); // each user may read their own
  return !!u && ['admin', 'staff'].includes(str(u, 'role')) && str(u, 'status') === 'Active';
}
async function isApprovedAgency(idToken: string, uid: string) {
  const a = await fsGet(idToken, `agencyRequests/${uid}`);
  return !!a && str(a, 'status') === 'Approved';
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });

  const idToken = (req.headers.get('Authorization') ?? '').replace('Bearer ', '');
  if (!idToken) return json({ error: 'Not signed in' }, 401);
  let uid: string;
  try {
    const { payload } = await jwtVerify(idToken, JWKS, {
      issuer: `https://securetoken.google.com/${PROJECT_ID}`,
      audience: PROJECT_ID,
    });
    uid = payload.sub!;
  } catch {
    return json({ error: 'Invalid token' }, 401);
  }

  const body = await req.json().catch(() => ({}));

  // ---------- UPLOAD ----------
  if (body.action === 'upload') {
    const { kind, ref, visitId, contentType } = body;
    const ext = EXT[contentType];
    if (!ext || !ID.test(ref ?? '')) return json({ error: 'Bad request' }, 400);

    let path: string;

    if (kind === 'report') {
      if (!ID.test(visitId ?? '')) return json({ error: 'Bad request' }, 400);
      if (!(await isClinicUser(idToken, uid))) return json({ error: 'Forbidden' }, 403);
      if (!(await fsGet(idToken, `endorsements/${ref}`))) return json({ error: 'Forbidden' }, 403);
      path = `endorsements/${ref}/medical-reports/${visitId}/report.${ext}`;

    } else if (kind === 'billing') {
      if (!ID.test(visitId ?? '') || ext !== 'pdf') return json({ error: 'Bad request' }, 400);
      if (!(await isClinicUser(idToken, uid))) return json({ error: 'Forbidden' }, 403);
      const visit = await fsGet(idToken, `clinicVisits/${visitId}`);
      if (!visit || str(visit, 'endorsementId') !== ref) return json({ error: 'Forbidden' }, 403);
      path = `endorsements/${ref}/billing/${visitId}/statement.pdf`;

    } else if (kind === 'referral') {
      // The endorsement does not exist yet, so check the agency instead.
      if (!(await isApprovedAgency(idToken, uid))) return json({ error: 'Forbidden' }, 403);
      path = `endorsements/${ref}/referral/letter-${crypto.randomUUID()}.${ext}`;

    } else {
      return json({ error: 'Bad request' }, 400);
    }

    const { data, error } = await admin.storage.from(BUCKET).createSignedUploadUrl(path);
    if (error) return json({ error: error.message }, 409); // usually: file already exists
    return json({ path, token: data.token });
  }

  // ---------- DOWNLOAD ----------
  if (body.action === 'download') {
    const segs = String(body.path ?? '').split('/');
    const [root, ref, kind, third] = segs;
    if (root !== 'endorsements' || !ID.test(ref ?? '')) return json({ error: 'Bad request' }, 400);

    let allowed = false;
    if (kind === 'referral' && segs.length === 4) {
      allowed = !!(await fsGet(idToken, `patientDetails/${ref}`)); // network pass or break-glass
    } else if (kind === 'medical-reports' && segs.length === 5 && ID.test(third)) {
      const v = await fsGet(idToken, `clinicVisits/${third}`);
      allowed = !!v && str(v, 'endorsementId') === ref;
    } else if (kind === 'billing' && segs.length === 5 && ID.test(third)) {
      const b = await fsGet(idToken, `billingStatements/${third}`);
      allowed = !!b && str(b, 'endorsementId') === ref;
    } else {
      return json({ error: 'Bad request' }, 400);
    }
    if (!FILE.test(segs[segs.length - 1])) return json({ error: 'Bad request' }, 400);
    if (!allowed) return json({ error: 'Forbidden' }, 403);

    const { data, error } = await admin.storage.from(BUCKET).createSignedUrl(body.path, 60);
    if (error) return json({ error: error.message }, 404);
    return json({ url: data.signedUrl });
  }

  return json({ error: 'Unknown action' }, 400);
});