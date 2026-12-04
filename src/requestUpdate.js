import { doc, updateDoc, serverTimestamp } from 'firebase/firestore';
import { db } from './firebase.js';

/** Agency asks the clinic for a medical update on one of its endorsements. */
export async function requestMedicalUpdate(ref) {
  await updateDoc(doc(db, 'endorsements', ref), {
    updateRequested: true,
    updateRequestedAt: serverTimestamp(),
  });
}
