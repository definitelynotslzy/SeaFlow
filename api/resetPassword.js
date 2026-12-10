// POST /api/resetPassword
// The clinic admin sets a new temporary password for a clinic staff or manning agency account.
// Body: { uid, password }   Header: Authorization: Bearer <admin's ID token>
import { adminAuth, adminDb } from './_firebaseAdmin.js';

// Same rules as passwordError() in src/validators.js.
function passwordProblem(password, username) {
  const v = String(password ?? '');
  if (v.length < 8) return 'Use at least 8 characters.';
  if (v.length > 64) return 'Use at most 64 characters.';
  if (!/[A-Za-z]/.test(v) || !/\d/.test(v)) return 'Include at least one letter and one number.';
  const user = String(username || '').toLowerCase();
  if (user.length >= 3 && v.toLowerCase().includes(user)) return 'The password cannot contain the username.';
  return '';
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Use POST.' });
  }

  try {
    // 1. Only an active clinic admin may reset passwords.
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!token) return res.status(401).json({ error: 'Sign in first.' });

    let callerUid;
    try {
      callerUid = (await adminAuth().verifyIdToken(token, true)).uid;
    } catch {
      return res.status(401).json({ error: 'Your session has expired. Sign in again.' });
    }

    const db = adminDb();
    const caller = (await db.doc(`users/${callerUid}`).get()).data();
    if (!caller || caller.role !== 'admin' || caller.status !== 'Active') {
      return res.status(403).json({ error: 'Only the clinic admin can reset passwords.' });
    }

    // 2. Target: a clinic staff account or a manning agency, never an admin.
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const uid = String(body.uid || '');
    const password = String(body.password || '');
    if (!uid || uid.length > 128 || uid.includes('/')) return res.status(400).json({ error: 'Choose an account.' });
    if (uid === callerUid) return res.status(400).json({ error: 'You cannot reset your own password here.' });

    const [staffSnap, agencySnap] = await Promise.all([
      db.doc(`users/${uid}`).get(),
      db.doc(`agencyRequests/${uid}`).get(),
    ]);

    let target;
    if (staffSnap.exists) {
      const u = staffSnap.data();
      if (u.role !== 'staff') return res.status(403).json({ error: 'Admin passwords cannot be reset here.' });
      target = { kind: 'Clinic Staff', name: u.name, username: u.username };
    } else if (agencySnap.exists) {
      const a = agencySnap.data();
      if (!['Approved', 'Suspended'].includes(a.status)) {
        return res.status(400).json({ error: 'Only approved or suspended agencies can have their password reset.' });
      }
      target = { kind: 'Manning Agency', name: a.agencyName, username: a.username };
    } else {
      return res.status(404).json({ error: 'Account not found.' });
    }

    const problem = passwordProblem(password, target.username);
    if (problem) return res.status(400).json({ error: problem });

    // 3. Set the password and sign the account out everywhere.
    await adminAuth().updateUser(uid, { password });
    await adminAuth().revokeRefreshTokens(uid);
        // They must choose their own password at the next sign-in.
    await db.doc(staffSnap.exists ? `users/${uid}` : `agencyRequests/${uid}`).update({ mustChangePassword: true });

    return res.status(200).json({ ok: true, name: target.name, kind: target.kind });
  } catch (error) {
    console.error('Password reset failed:', error);
    return res.status(500).json({ error: 'The password could not be reset. Try again.' });
  }
}
