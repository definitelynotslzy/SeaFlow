// Asks the server (api/resetPassword.js) to set a new temporary password.
// Only the clinic admin is allowed; the server checks that again.
import { auth } from './firebase.js';

export async function resetAccountPassword(uid, password) {
  const user = auth.currentUser;
  if (!user) throw new Error('Sign in first.');
  const token = await user.getIdToken();
  const response = await fetch('/api/resetPassword', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ uid, password }),
    cache: 'no-store',
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(body.error || `The password could not be reset (${response.status}).`);
    error.status = response.status;
    throw error;
  }
  return body;
}
