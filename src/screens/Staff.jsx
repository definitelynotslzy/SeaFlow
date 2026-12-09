// Clinic staff side.
// Staff accounts are role-based: "Endorsements and updates", "Billing", or "Both".
import { useState, useRef } from 'react';

import {
  useStore,
  STATUSES,
  IN_PROGRESS,
  UPDATE_STATUSES,
  isClosed,
  agencyName,
  agencyBilling,
  dayOf,
  stamp,
  fmtDate,
  billingItems,
  billingDue,
  daysLeft,
  visitsOf,
  hasBreakGlass,
  hasDetails,
  myGrants
} from '../store.jsx';

import {
  Shell, Intro, Card, Chip, Field, Select, FilePick, FileRow, Paged, Table, Stat, Details, Note, Icon, Modal, useNav,
} from '../ui.jsx';
import { LIMITS, FILE_RULES, fileError, acceptOf, noteError } from '../validators.js';
import { Person } from './Shared.jsx';
import { acceptFirebaseEndorsement } from "../acceptEndorsement.js";
import { saveBreakGlass } from "../accessSettings.js";
import { uploadFile } from '../supabase.js';
import { saveVisit, saveBilling } from '../visits.js';

/** The patient code people see (SFP-00001). Older records without one show their record ID. */
const codeOf = (e) => e?.patientCode || e?.ref || '';

const NETWORK_TEXT = {
  idle: 'Checking the clinic network…',
  checking: 'Checking the clinic network…',
  inside: 'On the clinic network: full access to patient details.',
  outside: 'Outside the clinic network: limited view of patient details. Mobile data, home Wi‑Fi, VPNs and proxies count as outside.',
  error: 'The clinic network could not be checked, so the limited view is shown.',
};

/** Network status, as decided by the server from this device's public IP address. */
export function NetBanner() {
  const { state, dispatch } = useStore();
  const { status, configured } = state.network;
  const inside = status === 'inside';
  const checking = status === 'checking' || status === 'idle';
  return (
    <div className={`note banner ${inside ? 'teal' : 'amber'}`} role="status">
      <Icon name={inside ? 'wifi' : 'lock'} size={16} />
      <div>
        {NETWORK_TEXT[status] || NETWORK_TEXT.outside}
        {status === 'outside' && !configured && ' The clinic admin has not set the clinic network yet.'}
      </div>
      <button className="btn sm" disabled={checking} onClick={() => dispatch({ type: 'recheckNetwork' })}>
        {checking ? 'Checking…' : 'Check again'}
      </button>
    </div>
  );
}

/** Search + agency + date filters shared by the staff lists. */
function useListFilter(list, extra) {
  const { state } = useStore();
  const [q, setQ] = useState('');
  const [agency, setAgency] = useState('');
  const [day, setDay] = useState('');
  const days = [...new Set(list.map((e) => dayOf(e.receivedMs)))];
  const needle = q.trim().toLowerCase();
  const out = list.filter(
    (e) =>
      (!agency || e.agencyId === agency) &&
      (!day || dayOf(e.receivedMs) === day) &&
      (!needle ||
        `${e.name} ${e.ref} ${e.patientCode || ''} ${e.vessel || ''} ${e.position || ''} ${agencyName(state, e.agencyId)}`.toLowerCase().includes(needle)),
  );
  const ui = (
    <div className="toolbar">
      <Field label="Search" className="grow">
        <input type="search" value={q} placeholder="Search name, patient code, agency, ship or position" onChange={(ev) => setQ(ev.target.value)} />
      </Field>
      {extra}
      <Field label="Agency">
        <Select
          searchable
          clearable
          value={agency}
          onChange={setAgency}
          options={[
            { value: '', label: 'All agencies' },
            ...state.agencies.filter((a) => a.status === 'Active').map((a) => ({ value: a.id, label: a.name })),
          ]}
        />
      </Field>
      <Field label="Date received">
        <Select
          searchable
          clearable
          value={day}
          onChange={setDay}
          options={[{ value: '', label: 'All dates' }, ...days]}
        />
      </Field>
    </div>
  );
  return [out, ui, `${needle}:${agency}:${day}`];
}

/** Opens the patient overview and records the view in the audit log. */
function useOpenPatient() {
  const { state, dispatch } = useStore();
  const { nav } = useNav();
  const full = (id) => hasDetails(state, id);
  return {
    open: (id) => {
      dispatch({ type: 'logView', id });
      nav('s.patient', { id });
    },
    label: (id) => (full(id) ? 'Full record' : 'Limited view'),
    icon: (id) => (full(id) ? 'file' : 'lock'),
  };
}

function ViewButton({ id, patient }) {
  return (
    <button className="btn sm" onClick={() => patient.open(id)}>
      <Icon name={patient.icon(id)} size={14} /> {patient.label(id)}
    </button>
  );
}

/** Dashboard: what needs action first, then patients by status. */
export function Dashboard() {
  const { state } = useStore();
  const { nav, reset } = useNav();
const all = state.endorsements.filter(
  (e) => e.source === "firebase"
);
  const count = (s) => all.filter((e) => e.status === s).length;
  // Clinic visits that were recorded without their billing statement.
  const billing = billingItems(state).filter((i) => !i.v.billing);
  const billingLate = billing.filter((i) => daysLeft(billingDue(i.v)) < 0).length;
const updates = true;
const bills = true;
  const tiles = [
    ['Accepted', 'slate'], ['Treatment in Progress', 'teal'],
    ['Non-reporting Status', 'amber'], ['Expired', 'red'],
    ['Stop Treatment', 'slate'], ['Reach Maximum Medical Improvement', 'slate'],
    ['Fit to Work', 'green'], ['Fit to Work with Disability', 'green'],
  ];

  return (
    <Shell title="Dashboard" tab="s.dash">
      <Intro title="Patients at a glance" sub={`Signed in as ${state.session.name}. Full clinic staff access.`}>
        <button className="btn" onClick={() => nav('s.patients', {})}>All patients</button>
      </Intro>

      <div className="section-h"><h3>Needs action</h3></div>
      <div className="stats">
        {updates && (
          <Stat solid tone="amber" icon="inbox" value={count('Pending')} label="New endorsements" onClick={() => reset('s.queue')} />
        )}
        {updates && (
          <Stat solid tone="blue" icon="mail" value={all.filter((e) => e.updateRequested).length} label="Updates requested" onClick={() => reset('s.active')} />
        )}
        {bills && (
          <Stat solid tone="teal" icon="receipt" value={billing.length} label="Visits awaiting billing" onClick={() => reset('s.billing')} />
        )}
        {bills && (
          <Stat solid tone="red" icon="alert" value={billingLate} label="Billing past 30 days" onClick={() => reset('s.billing')} />
        )}
      </div>

      <div className="section">
        <div className="section-h"><h3>Patients by status</h3><p>Select a status to list its patients.</p></div>
        <div className="stats">
          {tiles.map(([s, tone]) => (
            <Stat key={s} tone={tone} value={count(s)} label={s} onClick={() => nav('s.patients', { status: s })} />
          ))}
        </div>
      </div>
    </Shell>
  );
}

/** Review queue: accept new endorsements, optionally on a cash basis. */
export function Queue() {
  const { state, dispatch } = useStore();
  const { toast } = useNav();
  const patient = useOpenPatient();
  const [cashFor, setCashFor] = useState(null);
  const [acceptingId, setAcceptingId] = useState(null);
const pending = state.endorsements.filter(
  (e) => e.source === "firebase" && e.status === "Pending"
);
  const [list, filters, key] = useListFilter(pending);




const accept = async (e, cash) => {
  if (acceptingId !== null) return;

  setAcceptingId(e.ref);

  try {
    if (e.source === "firebase") {
      await acceptFirebaseEndorsement(e.ref, cash);
      dispatch({
        type: 'logAction',
        action: 'Accepted endorsement',
        id: e.ref,
        note: `Patient: ${e.name}${cash ? ' · Cash basis (self-pay)' : ''}`,
      });
    } else {
      dispatch({
        type: "accept",
        id: e.ref,
        cash,
      });
    }

    setCashFor(null);

    toast(
      `${e.name} accepted${cash ? " on a cash basis" : ""}`
    );
  } catch (error) {
    console.error("Accept failed:", error);
    if (error.code === 'permission-denied') dispatch({ type: 'logDenied', id: e.ref, detail: 'Firebase refused to accept an endorsement' });
    toast(error.message || "Unable to accept endorsement.");
  } finally {
    setAcceptingId(null);
  }
};

  return (
    <Shell title="Review queue" tab="s.queue">
      <Intro title="New endorsements" sub="Check the referral letter, then accept the endorsement." />
      <NetBanner />
      {filters}
      <Paged
        key={key}
        items={list}
        empty="No endorsements are waiting for review."
        render={(e) => (
          <Card key={e.ref} className="rec">
            <div className="rec-h">
              <div>
                <div className="card-name">{e.name}</div>
                <div className="meta">{agencyName(state, e.agencyId)}</div>
              </div>
              <Chip>Pending</Chip>
            </div>
            <Details
              compact
              cols
              items={[
                ['Patient Code', codeOf(e)],
                ['Received', stamp(e.receivedMs)],
                ['Can come to the clinic', fmtDate(e.visitDate)],
                ['Case', e.case],
              ]}
            />
            <FileRow
  label="Referral letter"
  file={e.referralName || (e.referral ? e.referral.split('/').pop() : '')}
  path={e.referral?.startsWith('endorsements/') ? e.referral : undefined}
  locked={!hasDetails(state, e.ref)}
  record={e.ref}
/>
            <div className="rec-f">
              <button
  className="btn primary sm"
  disabled={acceptingId !== null}
  onClick={() => accept(e, false)}
>
  {acceptingId === e.ref ? "Accepting..." : "Accept"}
</button>
              <button
  className="btn sm"
  disabled={acceptingId !== null}
  onClick={() => setCashFor(e)}
>
  Cash basis
</button>
              <ViewButton id={e.ref} patient={patient} />
            </div>
          </Card>
        )}
      />

      {cashFor && (
        <Modal
          title={`Accept ${cashFor.name} on a cash basis?`}
          sub={`${codeOf(cashFor)}, ${agencyName(state, cashFor.agencyId)}`}
          onClose={() => setCashFor(null)}
          footer={(
            <>
              <button className="btn" onClick={() => setCashFor(null)}>Cancel</button>
              <button
  className="btn primary"
  disabled={acceptingId !== null}
  onClick={() => accept(cashFor, true)}
>
  {acceptingId === cashFor.ref
    ? "Accepting..."
    : "Confirm cash basis"}
</button>
            </>
          )}
        >
          <p>Cash basis means the patient pays the clinic directly (self pay). The agency is notified.</p>
        </Modal>
      )}
    </Shell>
  );
}

/**
 * Dialog for recording a clinic visit.
 * A visit sets the new status and sends its medical report. A status can only
 * change by recording a visit. The billing statement is sent later from Billing.
 */
function VisitDialog({ e, onClose }) {
  const { state, dispatch } = useStore();
  const { toast } = useNav();
  const [status, setStatus] = useState(UPDATE_STATUSES.includes(e.status) ? e.status : 'Treatment in Progress');
  const [report, setReport] = useState('');          // display name
  const [reportObj, setReportObj] = useState(null);  // the real File
  const [visitId] = useState(() => crypto.randomUUID()); // created once, reused on retry
  const uploaded = useRef(null);                     // { path, name, contentType } once uploaded
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const next = visitsOf(e).length + 1;

  // The report is checked when it is picked: PDF, JPG or PNG, not empty, within the size limit.
  const pickReport = (name, file) => {
    const problem = fileError(file, FILE_RULES.report);
    setReport(problem ? '' : name);
    setReportObj(problem ? null : file);
    uploaded.current = null; // a newly picked file must be uploaded again
    setError(problem);
  };

  const send = async () => {
    if (busy) return undefined;
    // A closed case (for example Fit to Work) cannot receive another visit.
    if (isClosed(e)) return setError(`This case is closed (${e.status}). No further visits can be recorded.`);
    if (!UPDATE_STATUSES.includes(status)) return setError('Choose a status for this visit.');
    if (!reportObj) return setError('Attach the medical report for this visit.');

    setBusy(true);
    setError('');
    try {
      // Upload once. If saving to Firestore fails, a retry reuses the uploaded file.
      if (!uploaded.current) {
        uploaded.current = await uploadFile(reportObj, { kind: 'report', ref: e.ref, visitId });
      }
      await saveVisit({
        e,
        visitId,
        n: next,
        status,
        reportFile: uploaded.current,
        staffName: state.session.name,
      });
      dispatch({
        type: 'logAction',
        action: 'Submitted medical report',
        id: e.ref,
        note: `File: ${uploaded.current.name} · Clinic visit ${next} · Status: ${status} · Patient: ${e.name}`,
      });
      toast(`Clinic visit ${next} recorded · agency notified`);
      return onClose();
    } catch (err) {
      console.error('Visit save failed:', err);
      setBusy(false);
      if (err.code === 'permission-denied' || err.status === 403) {
        dispatch({ type: 'logDenied', id: e.ref, detail: 'Refused when recording a clinic visit' });
        return setError('You are not allowed to record this visit.');
      }
      if (err.status === 409) {
        return setError('This report was already uploaded. Close this dialog and reopen it to start a new visit.');
      }
      return setError('The visit could not be saved. Check your connection and try again.');
    }
  };

  return (
    <Modal
      title={`Clinic visit ${next}`}
      sub={`${e.name}, ${codeOf(e)}`}
      onClose={busy ? () => {} : onClose}
      footer={(
        <>
          <button className="btn" disabled={busy} onClick={onClose}>Cancel</button>
          <button className="btn primary" disabled={busy} onClick={send}>
            {busy ? 'Saving…' : 'Send visit update'}
          </button>
        </>
      )}
    >
      <div className="visit-form form">
        <p className="meta">A visit sets the new status and sends its medical report to the agency.</p>
        {e.updateRequested && <Note tone="amber" icon="mail">The agency requested a medical update for this patient.</Note>}
        <Field label="Status for this visit">
          <Select value={status} onChange={setStatus} options={UPDATE_STATUSES} />
        </Field>
        <div className="field">
          <label><span>Medical report (PDF, JPG or PNG, up to {LIMITS.reportMaxMb} MB) *</span></label>
          <FilePick
            file={report}
            accept={acceptOf(FILE_RULES.report)}
            empty="No medical report"
            onPick={pickReport}
            onRemove={() => { setReport(''); setReportObj(null); uploaded.current = null; }}
          />
          {error && <p className="err">{error}</p>}
        </div>
        <Note tone="teal" icon="receipt">
          The billing statement for this visit is sent later from the Billing page, within 30 days.
        </Note>
      </div>
    </Modal>
  );
}

/** Active cases: record a clinic visit each time the patient comes in. */
export function Active() {
  const { state } = useStore();
  const { nav } = useNav();
  const patient = useOpenPatient();
  const [visitFor, setVisitFor] = useState(null);
  // Agency requests first, then patients who have not come in yet, then the rest.
  const rank = (e) => (e.updateRequested ? 0 : visitsOf(e).length ? 2 : 1);
const active = state.endorsements
  .filter(
    (e) =>
      e.source === "firebase" &&
      IN_PROGRESS.includes(e.status)
  )
  .sort((a, b) => rank(a) - rank(b) || b.receivedMs - a.receivedMs);
  const [list, filters, key] = useListFilter(active);

  return (
    <Shell title="Active patients" tab="s.active">
      <Intro
        title="Active patients"
        sub="Record a clinic visit each time the patient comes in. Each visit sets a status and sends its medical report; billing follows separately."
      />
      <NetBanner />
      {filters}
      <Paged
        key={key}
        items={list}
        empty="No active cases."
        render={(e) => {
          const visits = visitsOf(e);
          const last = visits[visits.length - 1];
          return (
            <Card key={e.ref} className={`rec${e.updateRequested ? ' flag' : ''}`}>
              <div className="rec-h">
                <div>
                  <div className="card-name">{e.name}</div>
                  <div className="meta">{agencyName(state, e.agencyId)}</div>
                </div>
                <div className="chips">
                  {e.updateRequested && <Chip>Update requested</Chip>}
                  {e.cashBasis && <Chip>Cash basis</Chip>}
                  <Chip>{e.status}</Chip>
                </div>
              </div>
              <Details
                compact
                cols
                items={[
                  ['Patient Code', codeOf(e)],
                  ['Received', stamp(e.receivedMs)],
                  ['Clinic visits', last ? String(visits.length) : 'None yet'],
                  [last ? 'Last visit' : 'Expected', last ? stamp(last.ms) : fmtDate(e.visitDate)],
                ]}
              />
              <div className="rec-f">
                <button className="btn primary sm" onClick={() => setVisitFor(e)}>Record clinic visit</button>
                <button className="btn sm" onClick={() => nav('timeline', { id: e.ref })}>Timeline</button>
                <ViewButton id={e.ref} patient={patient} />
              </div>
            </Card>
          );
        }}
      />
      {visitFor && <VisitDialog e={visitFor} onClose={() => setVisitFor(null)} />}
    </Shell>
  );
}

/** A clinic visit whose billing statement has not been attached yet. */
function BillingCard({ e, v }) {
  const { state, dispatch } = useStore();
  const { toast } = useNav();
  const [file, setFile] = useState('');            // display name
  const [fileObj, setFileObj] = useState(null);    // the real File
  const uploaded = useRef(null);                   // set once the upload has succeeded
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [lateOk, setLateOk] = useState(false);
  const contact = agencyBilling(state, e.agencyId);
  const due = billingDue(v);
  const left = daysLeft(due);

  // The statement is checked when it is picked: PDF only, not empty, within the size limit.
  const pickFile = (name, picked) => {
    const problem = fileError(picked, FILE_RULES.billing);
    setFile(problem ? '' : name);
    setFileObj(problem ? null : picked);
    uploaded.current = null; // a newly picked file must be uploaded again
    setError(problem);
  };

  const send = async () => {
    if (busy) return undefined;
    if (!v.report) return setError('Record the clinic visit and its medical report before sending billing.');
    if (!v.visitId) return setError('This visit was recorded before file storage was added, so billing cannot be attached to it.');
    if (v.billing) return setError('A billing statement was already sent for this visit.');
    if (!fileObj) return setError('Attach the billing statement before sending.');
    // Past the 30-day limit: the first click warns, the second click sends.
    if (left < 0 && !lateOk) {
      setLateOk(true);
      return setError(`This billing is ${-left} day${left === -1 ? '' : 's'} past the 30-day limit. Click Send billing again to send it anyway. It will be recorded as late.`);
    }

    setBusy(true);
    setError('');
    try {
      // Upload once. If saving to Firestore fails, a retry reuses the uploaded file.
      if (!uploaded.current) {
        uploaded.current = await uploadFile(fileObj, { kind: 'billing', ref: e.ref, visitId: v.visitId });
      }
      await saveBilling({ e, v, fileName: fileObj.name, staffName: state.session.name });
      dispatch({
        type: 'logAction',
        action: 'Submitted billing statement',
        id: e.ref,
        note: `File: ${fileObj.name} · Clinic visit ${v.n} · Patient: ${e.name} · Sent to ${contact.name}, ${agencyName(state, e.agencyId)}`,
      });
      return toast(`Billing for clinic visit ${v.n} sent · agency notified`);
    } catch (err) {
      console.error('Billing save failed:', err);
      setBusy(false);
      if (err.code === 'permission-denied' || err.status === 403) {
        dispatch({ type: 'logDenied', id: e.ref, detail: 'Refused when sending a billing statement' });
        return setError('You are not allowed to send billing for this visit.');
      }
      if (err.status === 409) {
        return setError('A billing file already exists for this visit.');
      }
      return setError('The billing statement could not be saved. Try again.');
    }
  };

  return (
    <Card className={`rec${left < 0 ? ' flag-red' : ''}`}>
      <div className="rec-h">
        <div>
          <div className="card-name">{e.name}</div>
          <div className="meta">{agencyName(state, e.agencyId)}</div>
          <div className="meta">{codeOf(e)} · Clinic visit {v.n} · {v.label}</div>
        </div>
        <div className="chips">
          {e.cashBasis && <Chip>Cash basis</Chip>}
          {left < 0
            ? <Chip tone="red">Overdue {-left}d</Chip>
            : <Chip tone={left <= 7 ? 'amber' : 'slate'}>{left} day{left === 1 ? '' : 's'} left</Chip>}
        </div>
      </div>
      <Details
        compact
        cols
        items={[
          ['Visit', `${stamp(v.ms)}, report by ${v.reportBy}`],
          ['Send by', <span className={left < 0 ? 'c-red strong' : undefined}>{dayOf(due)}</span>],
          ['Send to', contact.name],
          ['Email', contact.email],
        ]}
      />
      <div className="rec-f">
        <FilePick
          file={file}
          accept={acceptOf(FILE_RULES.billing)}
          empty="No billing statement (PDF)"
          onPick={pickFile}
          onRemove={() => { setFile(''); setFileObj(null); uploaded.current = null; }}
        />
        <button className="btn primary sm" disabled={busy} onClick={send}>
          {busy ? 'Saving…' : 'Send billing'}
        </button>
      </div>
      {error && <p className="err">{error}</p>}
    </Card>
  );
}

/** Billing: one billing statement per clinic visit, with search. */
export function Billing() {
  const { state } = useStore();
  const [q, setQ] = useState('');
  const needle = q.trim().toLowerCase();
  const items = billingItems(state).filter(
    ({ e, v }) =>
      !needle ||
      `${e.name} ${e.ref} ${e.patientCode || ''} ${e.vessel || ''} ${agencyName(state, e.agencyId)} ${v.billing || ''}`.toLowerCase().includes(needle),
  );
  const toSend = items.filter((i) => !i.v.billing).sort((a, b) => a.v.ms - b.v.ms); // oldest visit first
  const sent = items.filter((i) => i.v.billing).sort((a, b) => b.v.billingMs - a.v.billingMs);

  return (
    <Shell title="Billing" tab="s.billing">
      <Intro
        title="Billing"
        sub="Each clinic visit gets its own billing statement, sent after the medical report and within 30 days of the visit."
      />
      <div className="toolbar">
        <Field label="Search billing" className="grow">
          <input type="search" value={q} placeholder="Search patient, patient code, agency or vessel" onChange={(ev) => setQ(ev.target.value)} />
        </Field>
      </div>

      <div className="section-h"><h3>Visits waiting for a billing statement ({toSend.length})</h3></div>
      <Paged
        key={`t:${needle}`}
        items={toSend}
        empty="Every visit has its billing statement."
        render={({ e, v }) => <BillingCard key={`${e.ref}:${v.n}`} e={e} v={v} />}
      />

      <div className="section">
        <div className="section-h"><h3>Sent ({sent.length})</h3></div>
        <Card flush>
          <Table
            key={`s:${needle}`}
            columns={[
              { head: 'Patient', cell: ({ e }) => <><span className="strong">{e.name}</span><span className="meta">{agencyName(state, e.agencyId)}</span></> },
              { head: 'Patient Code', cell: ({ e }) => codeOf(e), className: 'nowrap' },
              { head: 'Clinic visit', cell: ({ v }) => `Visit ${v.n}, ${v.label}` },
              { head: 'Sent', cell: ({ v }) => stamp(v.billingMs), className: 'nowrap' },
              { head: 'Sent by', cell: ({ v }) => v.billingBy },
              { head: 'Billing statement', cell: ({ v }) => v.billing },
            ]}
            rows={sent}
            rowKey={({ e, v }) => `${e.ref}:${v.n}`}
            empty="No sent billing matches."
          />
        </Card>
      </div>
    </Shell>
  );
}

/** All patients, filterable by status. */
export function Patients({ status = '' }) {
  const { state } = useStore();
  const { nav } = useNav();
  const patient = useOpenPatient();
  const [s, setS] = useState(status);
const base = state.endorsements.filter(
  (e) =>
    e.source === "firebase" &&
    (!s || e.status === s)
);
  const [list, filters, key] = useListFilter(base, (
    <Field label="Status">
      <Select clearable value={s} onChange={setS} options={[{ value: '', label: 'All statuses' }, ...STATUSES]} />
    </Field>
  ));

  return (
    <Shell title="Patients" back tab="s.dash">
      <Intro title={s || 'All patients'} sub="Open the timeline for clinic visits, or the record for patient details." />
      <NetBanner />
      {filters}
      <Card flush>
        <Table
          key={`${s}:${key}`}
          columns={[
            { head: 'Patient', cell: (e) => <Person e={e} /> },
            { head: 'Manning agency', cell: (e) => agencyName(state, e.agencyId) },
            { head: 'Patient Code', cell: (e) => codeOf(e), className: 'nowrap' },
            { head: 'Received', cell: (e) => stamp(e.receivedMs), className: 'nowrap' },
            {
              head: 'Status',
              cell: (e) => (
                <div className="chips">
                  <Chip>{e.status}</Chip>
                  {e.cashBasis && <Chip>Cash basis</Chip>}
                </div>
              ),
            },
            {
              head: '', stop: true, className: 'right',
              cell: (e) => (
                <div className="actions">
                  <button className="btn sm" onClick={() => nav('timeline', { id: e.ref })}>Timeline</button>
                  <ViewButton id={e.ref} patient={patient} />
                </div>
              ),
            },
          ]}
          rows={list}
          rowKey={(e) => e.ref}
          empty="No patients match."
        />
      </Card>
    </Shell>
  );
}

const DETAIL_LABELS = ['Contact', 'Email', 'Birthday / age', 'Address', 'Position', 'Vessel', 'Agent', 'Date of repatriation', 'Referral letter'];

/** Patient overview: limited outside the clinic network, full inside or with break-glass. */
export function PatientOverview({ id }) {
  const { state } = useStore();
  const { nav } = useNav();
  const e = state.endorsements.find((x) => x.ref === id);
  const grant = myGrants(state).find((b) => b.ref === id);
  // Full only when the private details actually arrived; the Firestore rules decide that.
  const full = hasDetails(state, id);
  const withdrawn = !state.breakGlassAllowed;
  const canAsk = !state.insideNetwork && !grant && !withdrawn;
  const agent = agencyName(state, e.agencyId);
  const visits = visitsOf(e);

  return (
    <Shell title="Patient overview" back tab="s.dash">
      <Intro title={e.name} sub={`${codeOf(e)}, ${agent}`}>
        {canAsk && (
          <button className="btn primary" onClick={() => nav('s.breakglass', { id })}>
            <Icon name="lock" size={16} /> Request more access
          </button>
        )}
        <button className="btn" onClick={() => nav('timeline', { id })}>Timeline</button>
      </Intro>
      <NetBanner />
      {withdrawn && !state.insideNetwork && (
        <Note tone="red" icon="lock">The clinic admin has withdrawn your break-glass access. Full details open only on the clinic network.</Note>
      )}
      <div className="split aside-left">
        <Card title="Case" action={<Chip>{e.status}</Chip>}>
          <Details
            items={[
              ['Status', e.status],
              ['Manning agency', agent],
              ['Case', e.case],
              ['Clinic visits', visits.length
                ? `${visits.length}, last on ${stamp(visits[visits.length - 1].ms)}`
                : `None yet, expected ${fmtDate(e.visitDate)}`],
            ]}
          />
        </Card>
        <Card
          title="Patient details"
          sub={state.insideNetwork
            ? (full ? 'Full record' : 'Loading the full record…')
            : grant
              ? `Break-glass access active until ${new Date(grant.expires).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}. Your access is logged.`
              : 'Restricted outside the clinic network. These details are not sent to this device. Your access is logged.'}
        >
          {full ? (
            <Details
              cols
              items={[
                ['Contact', `${e.name}, ${e.contact}`],
                ['Email', e.email],
                ['Birthday / age', `${fmtDate(e.birthday)} (${e.age})`],
                ['Address', e.address],
                ['Position', e.position],
                ['Vessel', e.vessel],
                ['Agent', agent],
                ['Date of repatriation', fmtDate(e.repatriation)],
                ['Referral letter', <FileRow
                  file={e.referralName || (e.referral ? e.referral.split('/').pop() : '')}
                  path={e.referral?.startsWith('endorsements/') ? e.referral : undefined}
                  locked={false}
                  record={e.ref}
                />],
              ]}
            />
          ) : (
            <dl className="dl cols">
              {DETAIL_LABELS.map((l) => (
                <div className="locked" key={l}>
                  <dt>{l}</dt>
                  <dd><Icon name="lock" size={14} /> Restricted</dd>
                </div>
              ))}
            </dl>
          )}
        </Card>
      </div>
    </Shell>
  );
}

const REASONS = ['Urgent hospital confirmation', 'Emergency contact needed', 'Agency verification call', 'Other'];

/** Break-glass access request. */
export function BreakGlass({ id }) {
  const { state, dispatch } = useStore();
  const { back, toast } = useNav();
  const e = state.endorsements.find((x) => x.ref === id);
  const minutes = state.policy.breakGlassMinutes;
  const [reason, setReason] = useState(REASONS[0]);
  const [note, setNote] = useState('');
  const [error, setError] = useState('');

  const other = reason === 'Other';
  const active = hasBreakGlass(state, id); // full access is already open for this record
  const withdrawn = !state.breakGlassAllowed;

  // "Other" says nothing by itself, so the note has to explain it.
  const check = () => (other
    ? noteError(note, { min: LIMITS.otherNote.min, max: LIMITS.note.max, what: 'explanation' })
    : noteError(note, { what: 'supporting note' }));

  const [saving, setSaving] = useState(false);

  const confirm = async () => {
    if (saving) return undefined;
    if (withdrawn) return setError('The clinic admin has withdrawn your break-glass access.');
    if (active) return setError('Full access is already open for this record. Wait for it to end before asking again.');
    if (check()) return setError(check());
    setSaving(true);
    try {
      // Saved in Firebase first: the Firestore rules release the details only while this grant runs.
      await saveBreakGlass({ endorsementId: id, name: state.session.name, reason, note: note.trim(), minutes });
    } catch (err) {
      console.error('Break-glass request failed:', err);
      setSaving(false);
      if (err.code === 'permission-denied') {
        dispatch({ type: 'logDenied', id, detail: 'Firebase refused a break-glass request' });
        return setError('Firebase refused this request. Your break-glass access may have been withdrawn, or full access is already open for this record.');
      }
      return setError('The request could not be saved. Check your connection and try again.');
    }
    dispatch({ type: 'breakGlass', id, reason, note: note.trim() });
    toast(`Full access for ${minutes} minutes · admin notified`);
    return back();
  };

  return (
    <Shell title="Break-glass access" back tab="s.dash">
      <Intro title="Request full access" sub={`For ${e.name}, ${codeOf(e)}`} />
      <Card className="narrow">
        <div className="form">
          <Note tone="amber" icon="alert" title={`Access lasts ${minutes} minutes`}>
            The request is logged and the clinic admin is alerted straight away. Access also ends when you sign out or are signed out for inactivity.
          </Note>
          {withdrawn && (
            <Note tone="red" icon="lock">The clinic admin has withdrawn your break-glass access, so this request cannot be made.</Note>
          )}
          <Field label="Reason *">
            <Select value={reason} onChange={setReason} options={REASONS} />
          </Field>
          <Field label={other ? 'Explain the reason *' : 'Supporting note *'} error={error} hint={`${note.trim().length} of ${LIMITS.note.max} characters`}>
            <textarea value={note} maxLength={LIMITS.note.max} placeholder={other ? 'Say why full access is needed' : 'Add a justification'}
              onChange={(ev) => { setNote(ev.target.value); setError(''); }}
              onBlur={() => note.trim() && setError(check())} />
          </Field>
          {active && (
            <Note tone="teal" icon="alert">Full access is already open for this record, so a second request is not needed.</Note>
          )}
        </div>
        <div className="card-foot">
          <button className="btn primary" disabled={active || saving || withdrawn} onClick={confirm}>{saving ? 'Saving…' : `Confirm ${minutes}-minute access`}</button>
          <button className="btn" onClick={back}>Cancel</button>
        </div>
      </Card>
    </Shell>
  );
}
