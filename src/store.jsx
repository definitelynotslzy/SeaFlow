// Central state for the SeaFlow prototype.
// Everything lives in memory (useReducer + context). Replace the reducer
// actions with API calls when a real backend is added.
import { createContext, useContext, useReducer, useEffect, useRef, useState } from 'react';
import { onAuthStateChanged, signOut } from "firebase/auth";
import {
  doc,
  getDoc,
  collection,
  query,
  where,
  onSnapshot,
} from "firebase/firestore";
import { auth, db } from "./firebase.js";
import { writeAudit } from "./auditLog.js";
import { checkClinicNetwork } from "./clinicNetwork.js";
import { PRIVATE_FIELDS, withoutDetails } from "./patientDetails.js";
import {
  DEFAULT_POLICY, END_REASON, loadAccessPolicy, endMyBreakGlass,
  watchMyBreakGlass, watchAllBreakGlass, watchMyBreakGlassPrivilege,
} from "./accessSettings.js";

/* ---------- constants ---------- */

export const CLOSED = [
  'Fit to Work',
  'Fit to Work with Disability',
  'Reach Maximum Medical Improvement',
  'Stop Treatment',
  'Expired',
];
export const IN_PROGRESS = ['Accepted', 'Treatment in Progress', 'Non-reporting Status'];
export const STATUSES = ['Pending', ...IN_PROGRESS, ...CLOSED];
// Statuses clinic staff can set when sending an update.
export const UPDATE_STATUSES = ['Treatment in Progress', 'Non-reporting Status', ...CLOSED];

export const ROLE_LABEL = { agency: 'Manning Agency', staff: 'Clinic Staff', admin: 'Clinic Admin' };
export const DEMO_PASSWORD = 'demo1234';

// What a Clinic Staff account is allowed to handle.
export const DUTIES = ['Endorsements and updates', 'Billing', 'Both'];

const HOUR = 3600e3;
const DAY = 24 * HOUR;
export const BILLING_WINDOW = 30 * DAY; // billing must reach the agency within 30 days

/* ---------- helpers ---------- */

export const dayOf = (ms) =>
  new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

export const stamp = (ms = Date.now()) =>
  `${dayOf(ms)} · ${new Date(ms).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}`;

/** "2026-11-16" -> "Nov 16, 2026" */
export const fmtDate = (iso) =>
  (iso ? new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : '—');

export const refOf = (n) => `SF-2026-${String(n).padStart(4, '0')}`;

/** The agency's medical report and billing contact, or {} when the agency is not loaded yet. */
export const agencyBilling = (state, id) =>
  state.firebaseAgencies?.[id]?.billing ??
  state.agencies.find((a) => a.id === id)?.billing ??
  {};

export const agencyName = (state, id) =>
  state.firebaseAgencies?.[id]?.agencyName ??
  state.agencies.find((a) => a.id === id)?.name ??
  '—';

export const isClosed = (e) => CLOSED.includes(e.status);

/** Whole days until a deadline (negative when it has passed). */
export const daysLeft = (ms) => Math.ceil((ms - Date.now()) / DAY);

/**
 * The clinic visits of a case, oldest first.
 * A visit is a timeline entry holding the status set at that visit and its
 * medical report. Its billing statement is sent later, as a separate timeline
 * entry; the visit keeps a copy of the billing details so lists can show them.
 */
export const visitsOf = (e) => e.timeline.filter((t) => t.kind === 'visit');

/** Every clinic visit across all cases, as { e, v } pairs (for the billing lists). */
export const billingItems = (state) =>
  state.endorsements.flatMap((e) => visitsOf(e).map((v) => ({ e, v })));

/** Deadline for the billing statement of a visit that does not have one yet. */
export const billingDue = (v) => v.ms + BILLING_WINDOW;

/** Role-based access for clinic staff: what = 'updates' or 'billing'. */

export function can(session, what) {
  if (session?.role !== 'staff') return false;

  return ['updates', 'billing'].includes(what);
}


/** Alerts addressed to the signed-in user. */
export function myAlerts(state) {
  const s = state.session;
  if (!s) return [];

  if (s.role === 'agency') {
    const mine = state.endorsements.filter(
      (e) => e.source === 'firebase' && e.agencyId === s.agencyId
    );

    const derived = mine.flatMap((e) => {
      const code = e.patientCode || `PT-${e.ref}`;
      const items = [];

      for (const t of e.timeline || []) {
        if (t.label === 'Accepted') {
          items.push({
            id: `${e.ref}-accepted-${t.ms}`,
            to: `agency:${s.agencyId}`,
            text: `${e.name} (${code}) was accepted by the clinic${e.cashBasis ? ' on a cash basis' : ''}.`,
            ms: t.ms,
          });
        } else if (t.kind === 'visit') {
          items.push({
            id: `${e.ref}-visit-${t.n}-${t.ms}`,
            to: `agency:${s.agencyId}`,
            text: `Clinic visit ${t.n} for ${e.name} (${code}) — status: ${t.label}. Medical report received.`,
            ms: t.ms,
          });
        } else if (t.kind === 'billing') {
          items.push({
            id: `${e.ref}-billing-${t.n}-${t.ms}`,
            to: `agency:${s.agencyId}`,
            text: `Billing statement for clinic visit ${t.n} sent for ${e.name} (${code}).`,
            ms: t.ms,
          });
        }
      }

      return items;
    });

    return [...derived, ...state.alerts.filter((a) => a.to === `agency:${s.agencyId}`)].sort(
      (a, b) => b.ms - a.ms
    );
  }

  const to = s.role;
  const list = state.alerts.filter((a) => a.to === to);

  if (s.role === 'staff') {
    const requests = state.endorsements
      .filter((e) => e.source === 'firebase' && e.updateRequested)
      .map((e) => ({
        id: `upd-${e.ref}`,
        to: 'staff',
        text: `Medical update requested for ${e.name} (${e.ref}) by ${agencyName(state, e.agencyId)}.`,
        ms: e.updateRequestedAt?.toMillis?.() ?? e.receivedMs,
      }));
    return [...requests, ...list].sort((a, b) => b.ms - a.ms);
  }

  return list;
}

/** True when the signed-in staff member has an unexpired break-glass grant. */
export function hasBreakGlass(state, id) {
  return myGrants(state).some((b) => b.ref === id);
}

/* ---------- seed data (all fictional) ---------- */

function seed() {
  const NOW = Date.now();

  const agency = (id, name, address, status, authorized, billing, username, daysAgo) => ({
    id, name, address, status, authorized, billing, username,
    password: DEMO_PASSWORD,
    requestedMs: NOW - daysAgo * DAY,
  });
  const person = (name, position, contact, email) => ({ name, position, contact, email });

  const agencies = [
    agency('a1', 'Pacific Crew Manning Agency', 'Pacific Tower, Roxas Blvd., Manila', 'Active',
      person('Antonio Villar', 'President', '0917 555 0101', 'a.villar@pacificcrew.demo'),
      person('Marites Cruz', 'Medical Report & Billing Officer', '0917 555 0102', 'billing@pacificcrew.demo'),
      'agency.demo', 90),
    agency('a2', 'Harbor Crew Manning Agency', '2/F Port Area Bldg., Manila', 'Active',
      person('Lorna Diaz', 'General Manager', '0917 555 0111', 'l.diaz@harborcrew.demo'),
      person('Paolo Reyes', 'Billing Officer', '0917 555 0112', 'billing@harborcrew.demo'),
      'harbor.demo', 60),
    agency('a3', 'Blue Anchor Maritime Services', 'Anchor Plaza, Makati', 'Active',
      person('Grace Tan', 'Operations Head', '0917 555 0121', 'g.tan@blueanchor.demo'),
      person('Nico Ong', 'Billing Officer', '0917 555 0122', 'billing@blueanchor.demo'),
      'blueanchor.demo', 45),
    agency('a4', 'Northstar Crewing Inc.', 'Northstar Center, Pasay', 'Active',
      person('Victor Sy', 'President', '0917 555 0131', 'v.sy@northstar.demo'),
      person('Ana Lim', 'Billing Officer', '0917 555 0132', 'billing@northstar.demo'),
      'northstar.demo', 40),
    agency('a5', 'Island Spirit Crewing Corp.', '4/F Harbor Center, Roxas Blvd., Ermita, Manila', 'Pending',
      person('Carla Mendoza', 'General Manager', '0917 555 0188', 'carla.mendoza@islandspirit.demo'),
      person('Joy Lim', 'Billing Officer', '0917 555 0190', 'billing@islandspirit.demo'),
      'islandspirit', 0.5),
    agency('a6', 'Seabridge Crewing Corp.', 'Seabridge Bldg., Intramuros, Manila', 'Pending',
      person('Rey Dizon', 'Operations Director', '0917 555 0201', 'rey.dizon@seabridge.demo'),
      person('Mia Santos', 'Billing Officer', '0917 555 0202', 'billing@seabridge.demo'),
      'seabridge', 1.5),
  ];

  const user = (id, name, role, duty, username) => ({
    id, name, role, duty, username, status: 'Active', password: DEMO_PASSWORD,
  });
const users = [
  user('u1', 'R. Santos', 'Clinic Staff', 'Both', 'staff.demo'),
  user('u2', 'L. Garcia', 'Clinic Staff', 'Both', 'billing.demo'),
  user('u3', 'M. Reyes', 'Clinic Staff', 'Both', 'updates.demo'),
  user('u4', 'A. Gomez', 'Clinic Admin', null, 'admin.demo'),
];

  // Build one endorsement with a timeline that matches its status.
  const mk = (n, name, position, vessel, agencyId, status, hoursAgo, kase, extra = {}) => {
    const id = refOf(n);
    const receivedMs = NOW - hoursAgo * HOUR;
    const timeline = [{ label: 'Received', ms: receivedMs }];
    let turnaroundMin = null;
    // A clinic visit sets a status and sends its medical report. The billing
    // statement for the visit follows later as its own timeline entry.
    const visit = (no, label, ms, billedMs) => {
      const billing = billedMs ? `Billing_${id}_V${no}.pdf` : null;
      timeline.push({
        kind: 'visit', n: no, label, ms,
        report: `Medical_Report_${id}_V${no}.pdf`, reportBy: 'M. Reyes',
        billing, billingMs: billedMs || null, billingBy: billedMs ? 'L. Garcia' : null,
      });
      if (billedMs) {
        timeline.push({
          kind: 'billing', n: no, label: `Billing statement for clinic visit ${no}`,
          ms: billedMs, file: billing, by: 'L. Garcia',
        });
      }
    };
    if (status !== 'Pending') {
      turnaroundMin = 8 + (n % 5) * 4;
      timeline.push({ label: 'Accepted', ms: receivedMs + turnaroundMin * 60e3 });
      if (status !== 'Accepted') {
        if (CLOSED.includes(status)) {
          // Two visits: the first check-up, then the visit that closed the case.
          visit(1, 'Treatment in Progress', receivedMs + 2 * HOUR, receivedMs + 26 * HOUR);
          visit(2, status, receivedMs + 72 * HOUR, Math.min(receivedMs + 96 * HOUR, NOW - HOUR / 2));
        } else {
          // One visit so far; every second one still waits for its billing statement.
          const ms = Math.max(receivedMs + 2 * HOUR, NOW - ((n % 9) + 1) * DAY);
          visit(1, status, ms, n % 2 === 1 ? Math.min(ms + DAY, NOW - HOUR / 2) : null);
        }
      }
    }
    return {
      ref: id, name, position, vessel, agencyId, status, receivedMs, timeline, turnaroundMin,
      case: kase,
      birthday: `19${70 + (n % 28)}-0${1 + (n % 9)}-1${n % 9}`,
      age: 2026 - (1970 + (n % 28)),
      address: '123 Taft Ave., Malate, Manila',
      email: `${name.toLowerCase().replace(/[^a-z]+/g, '.')}@mail.demo`,
      contact: `0917 000 ${String(n).padStart(4, '0')}`,
      repatriation: new Date(receivedMs - 4 * DAY).toISOString().slice(0, 10),
      visitDate: new Date(receivedMs + DAY).toISOString().slice(0, 10), // when the patient can come to the clinic
      referral: `Referral_Letter_${id}.pdf`,
      cashBasis: false,
      updateRequested: false,
      ...extra,
    };
  };

  // Make the latest visit of a case wait for its billing statement (for demo variety).
  const unsendBilling = (e) => {
    const last = visitsOf(e).at(-1);
    e.timeline = e.timeline.filter((t) => !(t.kind === 'billing' && t.n === last.n));
    Object.assign(last, { billing: null, billingMs: null, billingBy: null });
  };

  const named = [
    mk(142, 'Juan Dela Cruz', '3rd Officer', 'MV Pacific Star', 'a1', 'Accepted', 3, 'Chest pain'),
    mk(141, 'Maria Lopez', 'Bosun', 'MV Ocean Grace', 'a1', 'Pending', 30, 'Lower back pain'),
    mk(139, 'Ramon Garcia', 'Able Seaman', 'MV Harbor Line', 'a2', 'Pending', 4, 'Hand laceration'),
    mk(138, 'Joel Aquino', 'Oiler', 'MV Harbor Line', 'a2', 'Treatment in Progress', 52, 'Knee injury', { cashBasis: true }),
    mk(137, 'Dennis Cruz', 'Messman', 'MV Northstar Pioneer', 'a4', 'Non-reporting Status', 44, 'Hypertension'),
    mk(135, 'Carlo Mendoza', 'Chief Cook', 'MV Blue Anchor 3', 'a3', 'Treatment in Progress', 22, 'Burn, left forearm'),
    mk(134, 'Ella Mercado', '2nd Engineer', 'MV Northstar Pioneer', 'a4', 'Pending', 2, 'Eye irritation'),
    mk(133, 'Rico Bautista', 'Fitter', 'MV Harbor Line', 'a2', 'Pending', 6, 'Shoulder strain'),
    mk(132, 'Mark Villanueva', '2nd Mate', 'MV Ocean Grace', 'a3', 'Treatment in Progress', 9, 'Fractured wrist'),
    mk(130, 'Pedro Ramos', 'Oiler', 'MV Pacific Star', 'a1', 'Fit to Work', 150, 'Dermatitis'),
  ];
  unsendBilling(named[named.length - 1]); // Pedro Ramos: last visit still waits for billing

  // Older records for Pacific Crew so lists, paging and reports have volume.
  const first = ['Jose', 'Ana', 'Liza', 'Noel', 'Rosa', 'Arnel', 'Tina', 'Ben', 'Cora', 'Dino', 'Elmer', 'Faye'];
  const last = ['Navarro', 'Garcia', 'Santos', 'Reyes', 'Flores', 'Castro', 'Rivera', 'Torres', 'Ramos', 'Aquino'];
  const posts = ['Able Seaman', 'Bosun', 'Oiler', '3rd Engineer', 'Chief Cook', 'Messman', '2nd Mate', 'Fitter'];
  const ships = ['MV Pacific Star', 'MV Ocean Grace', 'MV Pacific Dawn', 'MV Coral Trader', 'MV Island Pearl', 'MV Pacific Voyager'];
  const cases = ['Back strain', 'Gastritis', 'Ankle sprain', 'Flu-like symptoms', 'Dental pain', 'Finger injury'];
  const cycle = ['Fit to Work', 'Fit to Work', 'Fit to Work', 'Treatment in Progress', 'Fit to Work',
    'Fit to Work with Disability', 'Fit to Work', 'Reach Maximum Medical Improvement', 'Fit to Work',
    'Stop Treatment', 'Expired', 'Non-reporting Status'];
  const filler = Array.from({ length: 119 }, (_, i) =>
    mk(1000 + i, `${first[i % first.length]} ${last[(i * 7) % last.length]}`, posts[i % posts.length],
      ships[i % ships.length], 'a1', cycle[i % cycle.length], 90 + i * 10, cases[i % cases.length]));
  unsendBilling(filler[100]); // one old visit whose billing is past the 30-day window

const endorsements = [];

  const juan = named[0];
  return {
    session: null,
    // Set only by the server check in api/network.js. Outside until that check says otherwise.
    insideNetwork: false,
    network: NETWORK_START,
    // Private patient details the Firestore rules released to this user, by endorsement id.
    patientDetails: {},
    policy: DEFAULT_POLICY,
    agencies: [],
    users,
    endorsements,
    nextRef: 143,
    alerts: [],
    // Break-glass grants from Firebase: staff see their own, the admin sees everyone's.
    breakGlass: [],
    breakGlassAllowed: true, // false when the clinic admin has withdrawn this staff member's privilege
    bgPing: null, // admin: the newest break-glass request, shown as a message on screen
    freshSignIn: false,
    // Sample entries for the demo; real entries are saved in Firebase and shown from there.
    audit: [
      { id: 2, who: 'R. Santos', role: 'Clinic Staff', action: 'Accepted endorsement', ref: juan.ref, ms: juan.timeline[1].ms, note: 'Patient: Juan Dela Cruz · Pacific Crew Manning Agency' },
      { id: 1, who: 'R. Santos', role: 'Clinic Staff', action: 'Viewed record', ref: juan.ref, ms: juan.timeline[1].ms - 60e3, note: 'Patient: Juan Dela Cruz' },
    ],
  };
}

/* ---------- clinic network and patient details ---------- */

// status: idle (not a clinic user), checking, inside, outside, error (the check could not run).
const NETWORK_START = { status: 'idle', ip: '', configured: true, checkedAt: null, nonce: 0 };

/** Records with only the private details this user was allowed to receive. */
function mergeDetails(list, details) {
  return list.map((e) => {
    if (e.source !== 'firebase') return e;
    const allowed = details[e.ref];
    if (!allowed) return withoutDetails(e);
    return { ...withoutDetails(e), ...Object.fromEntries(PRIVATE_FIELDS.filter((k) => k in allowed).map((k) => [k, allowed[k]])) };
  });
}

/** True when this user has received the private details of the record. */
export function hasDetails(state, id) {
  return !!state.patientDetails[id];
}

/** My break-glass grants that are still running. */
export function myGrants(state) {
  const s = state.session;
  if (!s || s.role !== 'staff' || !state.breakGlassAllowed) return [];
  return state.breakGlass.filter((b) => (b.uid ? b.uid === s.userId : b.by === s.name) && b.expires > Date.now());
}

/* ---------- reducer ---------- */

function reducer(s, a) {
  const me = a.type === 'login' ? a.session : s.session;
  const now = Date.now();

  // Every user's activity is written to the audit log: clinic staff, clinic admin and manning agencies.
  // `base` lets one action add several entries (a visit logs its report and its billing).
  // `persist` marks the entry to be saved in Firebase (see StoreProvider).
  const audit = (action, id = '—', note, base = s.audit, outcome = 'allowed') => {
    if (!me) return base;
    const agency = me.role === 'agency';
    return [
      {
        id: `${now}-${base.length + 1}`,
        who: me.name,
        role: ROLE_LABEL[me.role],
        actorType: agency ? 'agency' : 'clinic',
        action,
        ref: id,
        ms: now,
        note,
        outcome,
        network: agency ? 'Agency (outside the clinic)' : s.insideNetwork ? 'Inside clinic network' : 'Outside clinic network',
        persist: true,
      },
      ...base,
    ];
  };
  const alert = (list, to, text) => [{ id: list.length + 1, to, text, ms: now }, ...list];
  const patch = (id, fn) => s.endorsements.map((e) => (e.ref === id ? fn(e) : e));
  const find = (id) => s.endorsements.find((e) => e.ref === id);
  const userName = (id) => s.users.find((u) => u.id === id)?.name;

  switch (a.type) {

    case "setFirebaseAgencies":
  return {
    ...s,
    firebaseAgencies: a.agencies,
  };


case "setFirebaseEndorsements": {
  if (!s.session || s.session.role !== a.role) {
    return s;
  }

  if (
    a.role === "agency" &&
    s.session.agencyId !== a.agencyId
  ) {
    return s;
  }

  if (
    a.role !== "agency" &&
    !["admin", "staff"].includes(a.role)
  ) {
    return s;
  }

  return {
    ...s,
    endorsements: [
      ...s.endorsements.filter(
        (e) => e.source !== "firebase"
      ),
      ...mergeDetails(
        a.endorsements.map((e) => ({ ...e, source: "firebase" })),
        s.patientDetails
      ),
    ].sort((a, b) => b.receivedMs - a.receivedMs),
  };
}


case 'login':
  return {
    ...s,
    session: a.session,
    loginCount: (s.loginCount || 0) + 1,
    insideNetwork: false,
    network: { ...NETWORK_START, status: a.session.role === 'agency' ? 'idle' : 'checking' },
    patientDetails: {},
    breakGlass: [],
    breakGlassAllowed: true,
    bgPing: null,
    freshSignIn: !!a.fresh,
    endorsements: s.endorsements.filter(
      (e) => e.source !== "firebase"
    ),
    audit: a.fresh ? audit('Signed in') : s.audit,
  };

      case 'passwordChanged':
  return { ...s, session: s.session ? { ...s.session, mustChangePassword: false } : s.session };

case 'logout':
  return {
    ...s,
    session: null,
    firebaseAgencies: {},
    insideNetwork: false,
    network: NETWORK_START,
    patientDetails: {},
    policy: DEFAULT_POLICY,
    breakGlass: [],
    breakGlassAllowed: true,
    bgPing: null,
    freshSignIn: false,
    endorsements: s.endorsements.filter(
      (e) => e.source !== "firebase"
    ),
  };

    /* ----- clinic network (answered by the server, see api/network.js) ----- */
    case 'networkChecked': {
      if (!s.session || s.session.role === 'agency') return s;
      const inside = !a.error && !!a.inside;
      return {
        ...s,
        insideNetwork: inside,
        network: {
          ...s.network,
          status: a.error ? 'error' : inside ? 'inside' : 'outside',
          ip: a.ip || '',
          configured: a.configured !== false,
          checkedAt: Date.now(),
        },
      };
    }

    // "Check again" on the banner.
    case 'recheckNetwork':
      return { ...s, network: { ...s.network, nonce: s.network.nonce + 1 } };

    // Replaces the private details this user may hold. Anything not in `details` is removed
    // from memory too, e.g. when a staff member leaves the clinic network.
    case 'setPatientDetails':
      return {
        ...s,
        patientDetails: a.details,
        endorsements: mergeDetails(s.endorsements, a.details),
      };

    // Keeps only the records still allowed (used the moment access narrows).
    case 'limitPatientDetails': {
      const details = Object.fromEntries(Object.entries(s.patientDetails).filter(([id]) => a.ids.includes(id)));
      return { ...s, patientDetails: details, endorsements: mergeDetails(s.endorsements, details) };
    }

    // Break-glass grants as saved in Firebase (live). For the admin this also makes the alerts,
    // and flags a request that arrived just now so it can be shown on screen at once.
    case 'syncBreakGlass': {
      const known = new Set(s.breakGlass.map((b) => b.id));
      let alerts = s.alerts.filter((x) => !String(x.id).startsWith('bg-'));
      let ping = s.bgPing;
      if (me?.role === 'admin') {
        const bgAlerts = a.grants.map((g) => ({
          id: `bg-${g.id}-${g.ms}`,
          to: 'admin',
          text: `Break-glass access by ${g.by} on ${g.ref}. Reason: ${g.reason}.`,
          ms: g.ms,
        }));
        alerts = [...bgAlerts, ...alerts].sort((x, y) => y.ms - x.ms);
        const arrived = a.initial ? [] : a.grants.filter((g) => g.status === 'New' && g.expires > Date.now()
          && (!known.has(g.id) || s.breakGlass.find((b) => b.id === g.id).ms !== g.ms));
        if (arrived.length) {
          const g = arrived[0];
          ping = { key: `${g.id}-${g.ms}`, text: `${g.by} opened ${g.ref} (${g.reason}).` };
        }
      }
      return { ...s, breakGlass: a.grants, alerts, bgPing: ping };
    }

    // Staff: the admin withdrew or restored my break-glass privilege.
    case 'setBreakGlassAllowed':
      return {
        ...s,
        breakGlassAllowed: a.allowed,
        // Withdrawn: anything still open closes now on this device, too.
        breakGlass: a.allowed ? s.breakGlass : s.breakGlass.map((b) => (b.expires > now ? { ...b, expires: now, endReason: END_REASON.withdrawn } : b)),
      };

    case 'signInHandled':
      return { ...s, freshSignIn: false };

    case 'setPolicy':
      return { ...s, policy: { ...DEFAULT_POLICY, ...a.policy } };

    // Re-renders when a break-glass grant runs out.
    case 'tick':
      return { ...s };

    /* ----- manning agency ----- */
    case 'registerAgency': {
      const f = a.form;
      const item = {
        id: `a${s.agencies.length + 1}`,
        name: f.agencyName, address: f.address, status: 'Pending',
        authorized: { name: f.authName, position: f.authPosition, contact: f.authContact, email: f.authEmail },
        billing: { name: f.billName, position: f.billPosition, contact: f.billContact, email: f.billEmail },
        username: f.username, password: f.password,
        requestedMs: now,
      };
      return {
        ...s,
        agencies: [...s.agencies, item],
        alerts: alert(s.alerts, 'admin', `New agency access request from ${item.name}.`),
      };
    }

    // Agency "forgot password": runs after the verification code was confirmed.
    case 'resetAgencyPassword':
      return {
        ...s,
        agencies: s.agencies.map((g) => (g.username === a.username ? { ...g, password: a.password } : g)),
      };

    case 'updateAgencyContacts':
      return {
        ...s,
        agencies: s.agencies.map((g) =>
          g.id === a.id
            ? { ...g, address: a.address, authorized: { ...g.authorized, ...a.authorized }, billing: { ...g.billing, ...a.billing } }
            : g),
      };

    case 'submitEndorsement': {
      const id = refOf(s.nextRef);
      const item = {
        ...a.form, ref: id, agencyId: me.agencyId, status: 'Pending', receivedMs: now,
        timeline: [{ label: 'Received', ms: now }],
        turnaroundMin: null, cashBasis: false, updateRequested: false,
      };
      return {
        ...s,
        nextRef: s.nextRef + 1,
        endorsements: [item, ...s.endorsements],
        alerts: alert(s.alerts, 'staff', `New endorsement from ${agencyName(s, me.agencyId)}.`),
      };
    }

    case 'requestUpdate':
      return {
        ...s,
        endorsements: patch(a.id, (e) => ({ ...e, updateRequested: true })),
        alerts: alert(s.alerts, 'staff', `Medical update requested for ${a.id}.`),
        audit: audit('Requested medical update', a.id, `Patient: ${find(a.id)?.name}`),
      };

    /* ----- clinic staff ----- */
    case 'accept': {
      const e = find(a.id);
      return {
        ...s,
        endorsements: patch(a.id, (x) => ({
          ...x, status: 'Accepted', cashBasis: !!a.cash,
          turnaroundMin: Math.max(1, Math.round((now - x.receivedMs) / 60e3)),
          timeline: [...x.timeline, { label: 'Accepted', ms: now }],
        })),
        alerts: alert(s.alerts, `agency:${e.agencyId}`, `${a.id} was accepted by the clinic${a.cash ? ' on a cash basis' : ''}.`),
        audit: audit('Accepted endorsement', a.id,
          `Patient: ${e.name} · ${agencyName(s, e.agencyId)}${a.cash ? ' · Cash basis (self-pay)' : ''}`),
      };
    }

    // A clinic visit: the new status and its medical report.
    // The billing statement is not sent with it; billing staff send it later.
    case 'recordVisit': {
      const e = find(a.id);
      const n = visitsOf(e).length + 1;
      const entry = {
        kind: 'visit', n, label: a.status, ms: now,
        report: a.report, reportBy: me.name,
        billing: null, billingMs: null, billingBy: null,
      };
      return {
        ...s,
        endorsements: patch(a.id, (x) => ({
          ...x, status: a.status, updateRequested: false, timeline: [...x.timeline, entry],
        })),
        alerts: alert(s.alerts, `agency:${e.agencyId}`,
          `Clinic visit ${n} for ${a.id} (${a.status}): medical report received. The billing statement will follow.`),
        audit: audit('Submitted medical report', a.id,
          `File: ${a.report} · Clinic visit ${n} · Status: ${a.status} · Patient: ${e.name} · Sent to ${agencyName(s, e.agencyId)}`),
      };
    }

    // The billing statement of a visit, sent after the medical report.
    // It appears in the timeline as its own entry, at the time it was sent.
    case 'sendBilling': {
      const e = find(a.id);
      const contact = agencyBilling(s, e.agencyId);
      return {
        ...s,
        endorsements: patch(a.id, (x) => ({
          ...x,
          timeline: [
            ...x.timeline.map((t) =>
              (t.kind === 'visit' && t.n === a.n ? { ...t, billing: a.file, billingMs: now, billingBy: me.name } : t)),
            { kind: 'billing', n: a.n, label: `Billing statement for clinic visit ${a.n}`, ms: now, file: a.file, by: me.name },
          ],
        })),
        alerts: alert(s.alerts, `agency:${e.agencyId}`, `Billing statement for clinic visit ${a.n} received (${a.id}).`),
        audit: audit('Submitted billing statement', a.id,
          `File: ${a.file} · Clinic visit ${a.n} · Patient: ${e.name} · Sent to ${contact.name}, ${agencyName(s, e.agencyId)}`),
      };
    }

    case 'logView':
      return {
        ...s,
        audit: audit(me?.role === 'agency' ? 'Viewed endorsement' : a.what || 'Viewed record', a.id, `Patient: ${find(a.id)?.name}`),
      };

    // Opening or downloading a file: referral letter, medical report or billing statement.
    case 'logFile':
      return { ...s, audit: audit('Downloaded file', a.id, `${a.label}: ${a.file} · Patient: ${find(a.id)?.name}`) };

    // An action saved straight to Firebase by a screen (not through this store).
    case 'logAction':
      return { ...s, audit: audit(a.action, a.id || '—', a.note) };

    // Something the user tried to do but was not allowed to.
    case 'logDenied':
      return { ...s, audit: audit('Access denied', a.id || '—', a.detail, s.audit, 'denied') };

    case 'breakGlass': {
      const minutes = s.policy.breakGlassMinutes;
      return {
        ...s,
        breakGlass: [
          // Same id as the Firebase record, so the live copy replaces this one.
          { id: `${me.userId}_${a.id}`, uid: me.userId, ref: a.id, by: me.name, reason: a.reason, note: a.note, ms: now, minutes, expires: now + minutes * 60e3, status: 'New' },
          ...s.breakGlass.filter((b) => b.id !== `${me.userId}_${a.id}`),
        ],
        // The admin's alert comes from Firebase (see 'syncBreakGlass').
        audit: audit('Break-glass', a.id, `Patient: ${find(a.id)?.name} · Reason: ${a.reason} · ${a.note}`),
      };
    }

    /* ----- clinic admin ----- */
    case 'reviewBreakGlass':
      return {
        ...s,
        breakGlass: s.breakGlass.map((b) => (b.id === a.id ? { ...b, status: a.status, reviewNote: a.note } : b)),
        audit: audit(a.status === 'Flagged' ? 'Flagged break-glass' : 'Reviewed break-glass', s.breakGlass.find((b) => b.id === a.id)?.ref, a.note || undefined),
      };

    // Approve, reject, suspend or reactivate an agency. Reject and suspend carry a reason.
    case 'agencyStatus':
      return {
        ...s,
        agencies: s.agencies.map((g) => (g.id === a.id ? { ...g, status: a.status, statusReason: a.reason || null } : g)),
        audit: audit(`Agency ${a.verb}`, '—', `${a.name || agencyName(s, a.id)}${a.reason ? ` · Reason: ${a.reason}` : ''}`),
      };

    // The admin creates clinic accounts directly; there is no self-registration for staff.
    case 'addUser':
      return {
        ...s,
        users: [
          ...s.users,
          {
            id: `u${s.users.length + 1}`, name: a.name, username: a.username, password: a.password,
            role: a.role,
duty: a.role === 'Clinic Staff' ? 'Both' : null,
status: 'Active',
          },
        ],
        audit: audit('Created account', '—', `${a.name} · ${a.role}${a.role === 'Clinic Staff' ? ` · ${a.duty}` : ''}`),
      };

    case 'setUser':
      return {
        ...s,
        users: s.users.map((u) => (u.id === a.id ? { ...u, ...a.patch } : u)),
        audit: audit(a.verb, '—', `${userName(a.id)}${a.note ? ` · ${a.note}` : ''}`),
      };

    case 'resetUser':
      return {
        ...s,
        users: s.users.map((u) => (u.id === a.id ? { ...u, password: a.password } : u)),
        audit: audit('Reset password', '—', userName(a.id)),
      };

    case 'savePolicy':
      return { ...s, policy: a.policy, audit: audit('Updated access policy') };

    default:
      return s;
  }
}

/* ---------- context ---------- */

const StoreCtx = createContext(null);



export function StoreProvider({ children }) {
  const [state, dispatch] = useReducer(reducer, undefined, seed);
  const [authReady, setAuthReady] = useState(false);

  // Save every new audit entry in Firebase, once.
  const savedAudit = useRef(new Set());
  useEffect(() => {
    for (const entry of state.audit) {
      if (!entry.persist || savedAudit.current.has(entry.id)) continue;
      savedAudit.current.add(entry.id);
      writeAudit(entry);
    }
  }, [state.audit]);

  const role = state.session?.role;
  const userId = state.session?.userId;
  const agencyId = state.session?.agencyId;
  const clinic = role === 'staff' || role === 'admin';

  // Clinic network: asked of the server when a clinic user signs in, every 2 minutes after,
  // when the device reconnects, when the tab comes back into view, and on "Check again".
  useEffect(() => {
    if (!authReady || !clinic) return undefined;
    let stopped = false;
    const uid = auth.currentUser?.uid;
    const run = async () => {
      try {
        const result = await checkClinicNetwork();
        if (!stopped && auth.currentUser?.uid === uid) dispatch({ type: 'networkChecked', ...result });
      } catch (error) {
        console.error('Clinic network check failed:', error);
        if (!stopped && auth.currentUser?.uid === uid) dispatch({ type: 'networkChecked', inside: false, error: true });
      }
    };
    const whenVisible = () => document.visibilityState === 'visible' && run();
    run();
    const timer = setInterval(run, 2 * 60e3);
    window.addEventListener('online', run);
    window.addEventListener('offline', run);
    document.addEventListener('visibilitychange', whenVisible);
    return () => {
      stopped = true;
      clearInterval(timer);
      window.removeEventListener('online', run);
      window.removeEventListener('offline', run);
      document.removeEventListener('visibilitychange', whenVisible);
    };
  }, [authReady, clinic, userId, state.network.nonce]);

  // The access policy saved by the admin (clinic network, break-glass length, idle sign-out).
  useEffect(() => {
    if (!authReady || !clinic) return;
    loadAccessPolicy()
      .then((policy) => policy && dispatch({ type: 'setPolicy', policy }))
      .catch((error) => console.error('Unable to load the access policy:', error));
  }, [authReady, clinic, role, userId]);

  // Break-glass, live from Firebase.
  //   staff: my own grants and whether the admin still allows me break-glass;
  //   admin: every grant, so a new request shows up the moment it is made.
  useEffect(() => {
    if (!authReady || !clinic) return undefined;
    const failed = (error) => console.error('Break-glass records not available:', error.code || error);
    if (role === 'admin') {
      let first = true;
      return watchAllBreakGlass((grants) => {
        dispatch({ type: 'syncBreakGlass', grants, initial: first });
        first = false;
      }, failed);
    }
    const stopGrants = watchMyBreakGlass((grants) => dispatch({ type: 'syncBreakGlass', grants }), failed);
    const stopPrivilege = watchMyBreakGlassPrivilege((allowed) => dispatch({ type: 'setBreakGlassAllowed', allowed }), failed);
    return () => { stopGrants(); stopPrivilege(); };
  }, [authReady, clinic, role, userId]);

  // A new sign-in ends any break-glass access left open by an earlier session
  // (for example, a browser that was closed without signing out).
  useEffect(() => {
    if (!authReady || role !== 'staff' || !state.freshSignIn) return;
    dispatch({ type: 'signInHandled' });
    endMyBreakGlass(END_REASON.newSession)
      .then((ended) => ended.forEach((ref) => dispatch({ type: 'logAction', action: 'Ended break-glass', id: ref, note: END_REASON.newSession })))
      .catch((error) => console.error('Unable to end earlier break-glass access:', error));
  }, [authReady, role, state.freshSignIn]);

  // Break-glass grants that are still running, as "id:expiry" so the effect below restarts when they change.
  const grants = role === 'staff' ? myGrants(state) : [];
  const grantKey = grants.map((b) => `${b.ref}:${b.expires}`).sort().join(',');

  // Re-render the moment a grant runs out, so its details are dropped on time.
  useEffect(() => {
    if (!grants.length) return undefined;
    const next = Math.min(...grants.map((b) => b.expires)) - Date.now();
    const timer = setTimeout(() => dispatch({ type: 'tick' }), Math.max(0, next) + 50);
    return () => clearTimeout(timer);
  }, [grantKey]);

  // Private patient details. The Firestore rules decide what arrives:
  //   agency: its own patients; admin: all;
  //   staff on the clinic network: all; staff outside: only records with running break-glass access.
  useEffect(() => {
    if (!authReady || !role) return undefined;
    if (role === 'agency' && !agencyId) return undefined;

    const staffOutside = role === 'staff' && !state.insideNetwork;
    const grantIds = grantKey ? grantKey.split(',').map((g) => g.split(':')[0]) : [];
    // Access narrowed: drop what is no longer allowed straight away, before anything else loads.
    if (staffOutside) dispatch({ type: 'limitPatientDetails', ids: grantIds });

    const toMap = (snapshot) => Object.fromEntries(snapshot.docs.map((d) => [d.id, d.data()]));
    const failed = (error) => console.error('Patient details not available:', error.code || error);
    const unsubs = [];

    if (!staffOutside) {
      const source = role === 'agency'
        ? query(collection(db, 'patientDetails'), where('agencyId', '==', agencyId))
        : collection(db, 'patientDetails');
      unsubs.push(onSnapshot(source, (snapshot) => dispatch({ type: 'setPatientDetails', details: toMap(snapshot) }), (error) => {
        failed(error);
        dispatch({ type: 'setPatientDetails', details: {} });
      }));
    } else {
      const found = {};
      for (const id of grantIds) {
        unsubs.push(onSnapshot(doc(db, 'patientDetails', id), (snap) => {
          if (snap.exists()) found[id] = snap.data();
          else delete found[id];
          dispatch({ type: 'setPatientDetails', details: { ...found } });
        }, failed));
      }
    }
    return () => unsubs.forEach((u) => u());
  }, [authReady, role, agencyId, userId, state.insideNetwork, grantKey, state.loginCount]);




useEffect(() => {
  if (!authReady || !state.session) return;

  const session = state.session;
  const isAgency = session.role === "agency";
  const currentUid = auth.currentUser?.uid;

  if (isAgency && !session.agencyId) return;

  let cancelled = false;
  let requestVersion = 0;

  const q = isAgency
    ? query(
        collection(db, "endorsements"),
        where("agencyId", "==", session.agencyId)
      )
    : query(collection(db, "endorsements"));

  const unsubscribe = onSnapshot(
    q,
    async (snapshot) => {
      const version = ++requestVersion;

      const endorsements = snapshot.docs.map((document) => ({
        ...document.data(),
        ref: document.id,
      }));

      if (cancelled || auth.currentUser?.uid !== currentUid) {
        return;
      }

      dispatch({
        type: "setFirebaseEndorsements",
        agencyId: isAgency ? session.agencyId : null,
        role: session.role,
        endorsements,
      });

      const agencyIds = [
        ...new Set(
          endorsements.map((e) => e.agencyId).filter(Boolean)
        ),
      ];

      const profiles = await Promise.all(
        agencyIds.map(async (id) => {
          try {
            const agencySnapshot = await getDoc(
              doc(db, "agencyRequests", id)
            );

            return agencySnapshot.exists()
              ? [id, agencySnapshot.data()]
              : null;
          } catch (error) {
            console.error("Agency profile load failed:", id, error);
            return null;
          }
        })
      );

      if (
        cancelled ||
        version !== requestVersion ||
        auth.currentUser?.uid !== currentUid
      ) {
        return;
      }

      dispatch({
        type: "setFirebaseAgencies",
        agencies: Object.fromEntries(
          profiles.filter(Boolean)
        ),
      });
    },
    (error) => {
      console.error("Unable to load endorsements:", error);
    }
  );

  return () => {
    cancelled = true;
    unsubscribe();
  };
}, [
  authReady,
  state.session?.role,
  state.session?.agencyId,
  state.session?.userId,
  state.loginCount,
]);







useEffect(() => {
  let cancelled = false;

  const unsubscribe = onAuthStateChanged(auth, async (user) => {
    if (!user) {
      if (!cancelled) {
        dispatch({ type: "logout" });
        setAuthReady(true);
      }
      return;
    }

    try {
      // Check Clinic Admin / Staff first.
      const clinicSnapshot = await getDoc(
        doc(db, "users", user.uid)
      );

      if (clinicSnapshot.exists()) {
        const profile = clinicSnapshot.data();

        if (
          !["admin", "staff"].includes(profile.role) ||
          profile.status !== "Active"
        ) {
          throw new Error("Unauthorized clinic account.");
        }

        if (!cancelled && auth.currentUser?.uid === user.uid) {
          dispatch({
            type: "login",
            session: {
              role: profile.role,
              name: profile.name,
              userId: user.uid,
              duty: profile.role === "staff" ? "Both" : null,
              mustChangePassword: profile.mustChangePassword === true
            }
          });
        }
      } else {
        // No clinic profile: check Manning Agency.
        const agencySnapshot = await getDoc(
          doc(db, "agencyRequests", user.uid)
        );

        if (!agencySnapshot.exists()) {
          throw new Error("Account profile not found.");
        }

        const agency = agencySnapshot.data();

        if (agency.status !== "Approved") {
          throw new Error("Agency account is not approved.");
        }

        if (!cancelled && auth.currentUser?.uid === user.uid) {
          dispatch({
            type: "login",
            session: {
              role: "agency",
              name: agency.agencyName,
              agencyId: user.uid,
              mustChangePassword: agency.mustChangePassword === true
            }
          });
        }
      }
    } catch (error) {
      console.error("Session restore failed:", error);

      if (auth.currentUser?.uid === user.uid) {
        await signOut(auth);
      }

      if (!cancelled && !auth.currentUser) {
        dispatch({ type: "logout" });
      }
    } finally {
      if (!cancelled) {
        setAuthReady(true);
      }
    }
  });

  return () => {
    cancelled = true;
    unsubscribe();
  };
}, []);


  if (!authReady) {
    return <div>Checking session...</div>;
  }

  return (
    <StoreCtx.Provider value={{ state, dispatch }}>
      {children}
    </StoreCtx.Provider>
  );
}

/** The patient code to show for an endorsement ID (falls back to the ID for old records). */
export const codeOf = (state, id) =>
  state.endorsements.find((e) => e.ref === id)?.patientCode || id;

export const useStore = () => useContext(StoreCtx);
