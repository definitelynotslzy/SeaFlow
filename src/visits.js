import { doc, writeBatch, serverTimestamp } from 'firebase/firestore';
import { auth, db } from './firebase.js';

/** Saves a clinic visit: clinicVisits/{visitId} + the new timeline entry on the endorsement. */
export async function saveVisit({ e, visitId, n, status, reportFile, staffName }) {
  const uid = auth.currentUser.uid;
  const entry = {
    kind: 'visit', n, visitId, label: status, ms: Date.now(),
    report: reportFile.name, reportPath: reportFile.path, reportBy: staffName,
    billing: null, billingMs: null, billingBy: null,
  };

  const batch = writeBatch(db);
  batch.set(doc(db, 'clinicVisits', visitId), {
    endorsementId: e.ref,
    agencyId: e.agencyId,
    status,
    report: reportFile.name,
    reportFile: { path: reportFile.path, name: reportFile.name, contentType: reportFile.contentType },
    createdBy: uid,
    createdAt: serverTimestamp(),
  });
  batch.update(doc(db, 'endorsements', e.ref), {
    status,
    timeline: [...e.timeline, entry],
    updateRequested: false,
    updatedAt: serverTimestamp(),
    updatedBy: uid,
  });
  await batch.commit();
}

/** Saves a billing statement: billingStatements/{visitId} + timeline updates. */
export async function saveBilling({ e, v, fileName, staffName }) {
  const uid = auth.currentUser.uid;
  const ms = Date.now();
  const timeline = [
    ...e.timeline.map((t) =>
      (t.kind === 'visit' && t.n === v.n ? { ...t, billing: fileName, billingMs: ms, billingBy: staffName } : t)),
    { kind: 'billing', n: v.n, visitId: v.visitId, label: `Billing statement for clinic visit ${v.n}`, ms, file: fileName, by: staffName },
  ];

  const batch = writeBatch(db);
  batch.set(doc(db, 'billingStatements', v.visitId), {
    endorsementId: e.ref,
    agencyId: e.agencyId,
    visitId: v.visitId,
    file: fileName,
    createdBy: uid,
    createdAt: serverTimestamp(),
  });
  batch.update(doc(db, 'endorsements', e.ref), {
    timeline,
    updatedAt: serverTimestamp(),
    updatedBy: uid,
  });
  await batch.commit();
}