import {
  doc,
  collection,
  writeBatch,
  serverTimestamp,
} from "firebase/firestore";

import { auth, db } from "./firebase.js";
import { endorsementErrors, cleanEndorsement } from "./validators.js";
import { splitEndorsement } from "./patientDetails.js";
import { uploadFile } from "./supabase.js";

export async function createEndorsement(form, referralFile) {
  const user = auth.currentUser;

  if (!user) {
    throw new Error("Please sign in first.");
  }

  // Checked again here, so nothing is saved unless it passes the same rules as the form.
  const problems = Object.values(endorsementErrors(form));

  if (problems.length) {
    throw new Error(`Some details are not valid. ${problems[0]}`);
  }

  if (!referralFile) {
    throw new Error("Attach the referral letter.");
  }

  // Strip `confirm` so it never leaks into `endorsements` (which rejects extra keys).
  const { confirm: _confirm, ...cleanForm } = cleanEndorsement(form);

  const endorsementRef = doc(collection(db, "endorsements"));
  const now = Date.now();
  const patientCode = `PT-${endorsementRef.id}`;

  // Upload the referral letter first. The gateway only needs an approved agency,
  // because the endorsement does not exist yet.
  const letter = await uploadFile(referralFile, { kind: "referral", ref: endorsementRef.id });

  const endorsement = {
    ...cleanForm,
    referral: letter.path,          // storage path replaces the file name
    referralName: referralFile.name, // required string field in `patientDetails`
    ref: endorsementRef.id,
    patientCode,
    agencyId: user.uid,
    status: "Pending",
    receivedMs: now,
    timeline: [{ label: "Received", ms: now }],
    turnaroundMin: null,
    cashBasis: false,
    updateRequested: false,
    createdAt: serverTimestamp(),
  };

  const { open, details } = splitEndorsement(endorsement);
  const batch = writeBatch(db);
  batch.set(endorsementRef, open);
  batch.set(doc(db, "patientDetails", endorsementRef.id), { ...details, agencyId: user.uid });
  await batch.commit();

  return {
    ...endorsement,
    createdAt: now,
  };
}
