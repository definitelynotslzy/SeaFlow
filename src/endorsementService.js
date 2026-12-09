import {
  doc,
  collection,
  runTransaction,
  serverTimestamp,
} from "firebase/firestore";

import { auth, db } from "./firebase.js";
import { endorsementErrors, cleanEndorsement } from "./validators.js";
import { splitEndorsement } from "./patientDetails.js";
import { uploadFile } from "./supabase.js";

/** 1 -> "SFP-00001". Keeps growing past 99999 (SFP-100000). */
export const formatPatientCode = (n) => `SFP-${String(n).padStart(5, "0")}`;

// Holds { next: <number> }: the number the next endorsement will get.
const counterRef = doc(db, "counters", "patients");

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

  // Upload the referral letter first. The gateway only needs an approved agency,
  // because the endorsement does not exist yet. This stays outside the transaction,
  // which may run more than once.
  const letter = await uploadFile(referralFile, { kind: "referral", ref: endorsementRef.id });

  let endorsement;

  // A transaction, so two agencies submitting at the same moment never get the same number.
  // Firestore retries it automatically if the counter changed in between.
  await runTransaction(db, async (tx) => {
    const counter = await tx.get(counterRef);
    if (!counter.exists()) {
      throw new Error("Patient numbering is not set up yet. Contact the clinic.");
    }
    const patientNo = counter.data().next;

    endorsement = {
      ...cleanForm,
      referral: letter.path,          // storage path replaces the file name
      referralName: referralFile.name, // required string field in `patientDetails`
      ref: endorsementRef.id,         // internal key: links patientDetails, break-glass, audit log
      patientNo,                      // the running number, e.g. 12
      patientCode: formatPatientCode(patientNo), // what people see, e.g. SFP-00012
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
    tx.update(counterRef, { next: patientNo + 1 });
    tx.set(endorsementRef, open);
    tx.set(doc(db, "patientDetails", endorsementRef.id), { ...details, agencyId: user.uid });
  });

  return {
    ...endorsement,
    createdAt: now,
  };
}
