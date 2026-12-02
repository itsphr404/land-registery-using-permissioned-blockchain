import React, { useEffect, useMemo, useState } from "react";
import { config } from "../config";
import { useWallet } from "../context/WalletContext";
import { useVault } from "../context/VaultContext";
import { useChainNow, useCorrections } from "../hooks/useCorrections";
import { getContracts, getReadProvider } from "../lib/contracts";
import { createStorage } from "../lib/ipfs";
import { parseManifest } from "../lib/manifest";
import { friendlyError } from "../lib/errors";
import {
  KIND, KIND_LABEL, KIND_SHORT, PHASE_LABEL, STATE, allowedActions, buildProposalInput, describeProposal, diffOwners, emptyForm,
  formatDuration, formatTimestamp, hashOrderBytes, isOpenPhase, proposalPhase, resolveOrderHash, shortAddress, shortHash, validateProposalForm,
} from "../lib/corrections";
import { claimCorrectedDocument, needsReissue, prepareCorrectedDocument } from "../lib/correctionDocs";
import {
  approveCorrection, cancelCorrection, executeCorrection, expireCorrection, proposeCorrection, reissueDocument,
} from "../lib/correctionActions";
import "./corrections.css";

const PHASE_STAMP = {
  "awaiting-approval": "st-pending",
  timelock: "st-court",
  ready: "st-approved",
  expired: "st-disputed",
  executed: "st-approved",
  cancelled: "st-disputed",
};
const MAX_FILE = 10 * 1024 * 1024;

const makeStorage = (passphrase) =>
  createStorage({ mode: config.storageMode, devUrl: config.devStoreUrl, kuboApi: config.kuboApi, signUrl: config.signUrl, gateway: config.pinataGateway, passphrase });

// Contract interfaces, so a failed transaction can be explained in plain words.
function errorInterfaces() {
  const contracts = getContracts(getReadProvider(null));
  return contracts ? [contracts.corrections, contracts.registry, contracts.roleManager, contracts.escrow, contracts.documentAccess].filter(Boolean).map((c) => c.interface) : [];
}

// Registered encryption keys of a parcel's owners ("0x" when none), read straight from the chain.
function useOwnerKeys(owners) {
  const [keys, setKeys] = useState({});
  const signature = owners.map((o) => o.addr.toLowerCase()).join(",");
  useEffect(() => {
    let active = true;
    const contracts = getContracts(getReadProvider(null));
    if (!contracts || !signature) {
      setKeys({});
      return undefined;
    }
    Promise.all(signature.split(",").map(async (addr) => [addr, await contracts.documentAccess.encryptionKeyOf(addr)]))
      .then((entries) => active && setKeys(Object.fromEntries(entries)))
      .catch(() => active && setKeys({}));
    return () => {
      active = false;
    };
  }, [signature]);
  return keys;
}

const parcelLabel = (plots, parcelId) => {
  const plot = plots.find((p) => p.pid === parcelId);
  return plot ? `${plot.id} · ${plot.addr}` : `Parcel #${parcelId}`;
};

// ------------------------------------------------------------------------------------------------- form
function CorrectionForm({ plots, onDone }) {
  const { account, roles, signer, status } = useWallet();
  const { passphrase } = useVault();
  const [form, setForm] = useState(emptyForm());
  const [docFile, setDocFile] = useState(null);
  const [orderName, setOrderName] = useState("");
  const [errors, setErrors] = useState({});
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  const eligible = plots.filter((p) => [1, 2, 3].includes(p.status) && !p.frozen);
  const selected = plots.find((p) => String(p.pid) === String(form.parcelId)) || null;
  const ownerKeys = useOwnerKeys(selected ? selected.owners : []);
  const set = (patch) => setForm((current) => ({ ...current, ...patch }));

  async function chooseOrderFile(event) {
    const file = event.target.files && event.target.files[0];
    if (!file) {
      setOrderName("");
      set({ orderFileHash: "" });
      return;
    }
    setOrderName(file.name);
    set({ orderFileHash: await hashOrderBytes(new Uint8Array(await file.arrayBuffer())) });
  }

  const setOwner = (index, patch) => set({ owners: form.owners.map((row, i) => (i === index ? { ...row, ...patch } : row)) });

  async function submit(event) {
    event.preventDefault();
    setMessage("");
    const found = validateProposalForm({ ...form, documentChosen: Boolean(docFile) }, { plots, account, roles, ownerKeys });
    if (status !== "ready" || !signer) found.wallet = found.wallet || "Connect a wallet on the configured network first.";
    if (docFile && docFile.size > MAX_FILE) found.document = "Files must be 10 MB or smaller.";
    setErrors(found);
    if (Object.keys(found).length > 0) return;

    setBusy(true);
    try {
      let doc = {};
      if (Number(form.kind) === KIND.Document) {
        setMessage("Encrypting the corrected document and uploading it…");
        const storage = makeStorage(passphrase);
        let manifestBytes;
        try {
          manifestBytes = await storage.download(selected.cid);
        } catch {
          manifestBytes = undefined; // the details we already know are used instead
        }
        doc = await prepareCorrectedDocument({
          bytes: new Uint8Array(await docFile.arrayBuffer()),
          mime: docFile.type,
          owners: selected.owners.map((o) => ({ address: o.addr, publicKeyHex: ownerKeys[o.addr.toLowerCase()] })),
          storage,
          current: { manifestBytes, fallbackMeta: { area: selected.area, addr: selected.addr, size: parseFloat(selected.size) || 1, cell: selected.cell } },
        });
      }
      setMessage("Confirm the proposal in your wallet…");
      const id = await proposeCorrection(
        signer,
        buildProposalInput({ parcelId: form.parcelId, kind: form.kind, orderHash: resolveOrderHash(form), owners: form.owners, newDocHash: doc.newDocHash, newCid: doc.newCid })
      );
      setMessage(`Correction${id ? ` #${id}` : ""} proposed. The parcel is frozen until it is applied or cancelled.`);
      setForm(emptyForm());
      setDocFile(null);
      setOrderName("");
      onDone();
    } catch (error) {
      setMessage(friendlyError(error, errorInterfaces()));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="corr-card">
      <h3>Propose a correction</h3>
      <p className="sub" style={{ margin: "4px 0 10px" }}>As a court official you propose; a registrar must approve before anything changes.</p>
      <form className="f" onSubmit={submit}>
        <label>
          PARCEL
          <select value={form.parcelId} onChange={(e) => set({ parcelId: e.target.value })}>
            <option value="">Choose a parcel…</option>
            {eligible.map((p) => (
              <option key={p.pid} value={p.pid}>{p.id} · {p.addr} · {p.statusLabel}</option>
            ))}
          </select>
          {errors.parcelId && <span className="err">{errors.parcelId}</span>}
        </label>

        <label>
          WHAT IS BEING CORRECTED
          <select value={form.kind} onChange={(e) => set({ kind: Number(e.target.value) })}>
            {Object.values(KIND).map((k) => (
              <option key={k} value={k}>{KIND_LABEL[k]}</option>
            ))}
          </select>
        </label>

        <label>
          COURT ORDER FILE (its SHA-256 hash is recorded on-chain)
          <input type="file" onChange={chooseOrderFile} />
        </label>
        {orderName && form.orderFileHash && <p className="mono" style={{ margin: 0, wordBreak: "break-all" }}>{orderName}: {form.orderFileHash}</p>}
        <label>
          …OR PASTE THE ORDER'S SHA-256 HASH
          <input value={form.orderHashText} placeholder="0x…" onChange={(e) => set({ orderHashText: e.target.value })} />
          {errors.orderHash && <span className="err">{errors.orderHash}</span>}
        </label>

        {Number(form.kind) === KIND.OwnersShares && (
          <>
            {selected && (
              <p className="sub" style={{ margin: 0 }}>
                Current owners: {selected.owners.map((o) => `${shortAddress(o.addr)} (${o.share}%)`).join(", ")}
              </p>
            )}
            <div className="k">NEW OWNERS AND SHARES</div>
            {form.owners.map((row, index) => (
              <div className="corr-owner-row" key={index}>
                <input placeholder="0x… wallet address" value={row.address} onChange={(e) => setOwner(index, { address: e.target.value })} />
                <input placeholder="%" inputMode="numeric" value={row.share} onChange={(e) => setOwner(index, { share: e.target.value })} />
                {form.owners.length > 1 && (
                  <button type="button" className="btn alt" onClick={() => set({ owners: form.owners.filter((_, i) => i !== index) })}>REMOVE</button>
                )}
              </div>
            ))}
            {form.owners.length < 10 && (
              <button type="button" className="btn alt" onClick={() => set({ owners: [...form.owners, { address: "", share: "" }] })}>ADD OWNER</button>
            )}
            {errors.owners && <span className="err">{errors.owners}</span>}
          </>
        )}

        {Number(form.kind) === KIND.Document && (
          <>
            <label>
              CORRECTED DOCUMENT (PDF, PNG, JPG or TXT)
              <input type="file" accept=".pdf,.png,.jpg,.jpeg,.txt,application/pdf,image/png,image/jpeg,text/plain" onChange={(e) => setDocFile((e.target.files && e.target.files[0]) || null)} />
            </label>
            {selected && (
              <div className="corr-keys">
                Each current owner needs a registered encryption key to receive the corrected document:
                {selected.owners.map((o) => {
                  const has = ownerKeys[o.addr.toLowerCase()] && ownerKeys[o.addr.toLowerCase()] !== "0x";
                  return <div key={o.addr} className={has ? "ok" : "missing"}>{has ? "✓" : "✗"} {shortAddress(o.addr)} {has ? "has a key" : "has not registered a key"}</div>;
                })}
              </div>
            )}
            {errors.document && <span className="err">{errors.document}</span>}
          </>
        )}

        {Number(form.kind) === KIND.Void && (
          <p className="note">Voiding ends this parcel. Its record and every earlier version stay on-chain for the audit trail, but nothing more can be done with it.</p>
        )}

        {errors.wallet && <span className="err">{errors.wallet}</span>}
        {message && <div className="note">{message}</div>}
        <button type="submit" className="btn" disabled={busy}>{busy ? "WORKING…" : "PROPOSE CORRECTION"}</button>
      </form>
    </div>
  );
}

// ------------------------------------------------------------------------------------------ one proposal
function ProposalCard({ proposal, plots, settings, now, onChanged }) {
  const { account, roles, signer } = useWallet();
  const [busy, setBusy] = useState("");
  const [message, setMessage] = useState("");
  const phase = proposalPhase(proposal, now, settings.approvalsRequired);
  const plot = plots.find((p) => p.pid === proposal.parcelId);
  const can = allowedActions(proposal, phase, { account, roles, parcelOwners: plot ? plot.owners.map((o) => o.addr) : [] });

  async function run(label, action) {
    setBusy(label);
    setMessage("");
    try {
      await action(signer, proposal.id);
      setMessage("Done. Updating…");
      await onChanged();
    } catch (error) {
      setMessage(friendlyError(error, errorInterfaces()));
    } finally {
      setBusy("");
    }
  }

  const waiting = (() => {
    if (phase === "awaiting-approval") return `Approvals must arrive within ${formatDuration(proposal.approvalDeadline - now)}.`;
    if (phase === "timelock") return `Can be applied in ${formatDuration(proposal.executableAt - now)}.`;
    if (phase === "ready") return "The waiting period is over. Anyone can apply it now.";
    if (phase === "expired") return "It was not approved in time. Anyone can mark it expired, which unfreezes the parcel.";
    return "";
  })();

  const button = (key, label, action, className = "btn") => (
    <button className={className} disabled={!can[key].ok || Boolean(busy)} title={can[key].ok ? "" : can[key].reason} onClick={() => run(key, action)}>
      {busy === key ? "WORKING…" : label}
    </button>
  );

  return (
    <div className="corr-card" data-phase={phase}>
      <div className="corr-head">
        <h3>#{proposal.id} · {KIND_SHORT[proposal.kind]} · {parcelLabel(plots, proposal.parcelId)}</h3>
        <span className={`stamp ${PHASE_STAMP[phase]}`}>{PHASE_LABEL[phase]}</span>
      </div>
      <p style={{ margin: "8px 0" }}>{describeProposal(proposal)}</p>
      {proposal.kind === KIND.OwnersShares && plot && isOpenPhase(phase) && (
        <table className="corr-table">
          <thead><tr><th>Owner</th><th>Now</th><th>After</th></tr></thead>
          <tbody>
            {diffOwners(plot.owners.map((o) => ({ address: o.addr, share: o.share })), proposal.newOwners.map((address, i) => ({ address, share: proposal.newShares[i] }))).map((row) => (
              <tr key={row.address} className={row.change}>
                <td className="mono">{shortAddress(row.address)}</td>
                <td>{row.before === null ? "n/a" : `${row.before}%`}</td>
                <td>{row.after === null ? "removed" : `${row.after}%`}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div className="corr-meta">
        <div>Court order hash: <span className="mono" title={proposal.orderHash}>{shortHash(proposal.orderHash)}</span></div>
        <div>Proposed by <span className="mono">{shortAddress(proposal.proposer)}</span> on {formatTimestamp(proposal.proposedAt)}</div>
        <div>
          Registrar approvals: {proposal.approvers.length} of {settings.approvalsRequired}
          {proposal.approvers.length > 0 && <> ({proposal.approvers.map(shortAddress).join(", ")})</>}
        </div>
      </div>
      {isOpenPhase(phase) && <div className="corr-count">{waiting}</div>}
      {proposal.state === STATE.Executed && <p className="sub" style={{ margin: 0 }}>Applied. The parcel's history now includes this correction as a new version.</p>}
      {isOpenPhase(phase) && (
        <div className="corr-actions">
          {button("approve", "APPROVE (REGISTRAR)", approveCorrection)}
          {button("execute", "APPLY NOW", executeCorrection)}
          {button("expire", "MARK EXPIRED", expireCorrection, "btn alt")}
          {button("cancel", "CANCEL", cancelCorrection, "btn alt")}
        </div>
      )}
      {message && <div className="note" style={{ marginTop: 10 }}>{message}</div>}
    </div>
  );
}

// ---------------------------------------------------------------- re-issue access after a document correction
function ReissuePanel({ plots, proposals, onChanged }) {
  const { account, signer } = useWallet();
  const { privateKey, passphrase } = useVault();
  const [pending, setPending] = useState([]);
  const [busy, setBusy] = useState(0);
  const [message, setMessage] = useState("");

  // A parcel whose latest version came from an applied document correction, and which I own.
  const candidates = useMemo(() => {
    if (!account) return [];
    return plots.filter((plot) => plot.owners.some((o) => o.addr.toLowerCase() === account.toLowerCase())
      && proposals.some((p) => p.kind === KIND.Document && p.state === STATE.Executed && p.parcelId === plot.pid && p.newCid === plot.cid));
  }, [plots, proposals, account]);
  const signature = candidates.map((p) => `${p.pid}:${p.cid}`).join("|");

  useEffect(() => {
    let active = true;
    const contracts = getContracts(getReadProvider(null));
    if (!contracts || candidates.length === 0) {
      setPending([]);
      return undefined;
    }
    (async () => {
      const found = [];
      for (const plot of candidates) {
        try {
          const manifest = parseManifest(await makeStorage(passphrase).download(plot.cid));
          const rotatedCid = await contracts.documentAccess.rotatedCidOf(plot.pid);
          if (needsReissue({ manifest, rotatedCid })) found.push(plot);
        } catch {
          // a manifest that cannot be read just means there is nothing to offer for that parcel
        }
      }
      if (active) setPending(found);
    })();
    return () => {
      active = false;
    };
    // `candidates` is derived from `signature`, so this only reruns when the set of parcels really changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature, passphrase]);

  if (pending.length === 0) return null;

  async function reissue(plot) {
    setBusy(plot.pid);
    setMessage("");
    try {
      const contracts = getContracts(getReadProvider(null));
      const ownerKeys = {};
      for (const owner of plot.owners) ownerKeys[owner.addr.toLowerCase()] = await contracts.documentAccess.encryptionKeyOf(owner.addr);
      setMessage("Checking the corrected document against the court's recorded hash…");
      const claim = await claimCorrectedDocument({ plot, account, privateKey, storage: makeStorage(passphrase), ownerKeys });
      setMessage("Confirm in your wallet to re-issue access to the owners…");
      await reissueDocument(signer, plot.pid, claim.cid, claim.grantees, claim.wrappedKeys);
      setMessage(`Access to the corrected document was re-issued for ${plot.id}.`);
      await onChanged();
    } catch (error) {
      setMessage(error && error.message && !error.code ? error.message : friendlyError(error, errorInterfaces()));
    } finally {
      setBusy(0);
    }
  }

  return (
    <div className="corr-card">
      <h3>Your corrected documents</h3>
      <p className="sub" style={{ margin: "4px 0 10px" }}>
        The court corrected the document for {pending.length === 1 ? "this parcel" : "these parcels"}. The key on the chain still opens the old file, so access must be re-issued once.
        Your vault checks the new file against the hash the court recorded before anything is sent.
      </p>
      {pending.map((plot) => (
        <div key={plot.pid} className="corr-meta">
          <div>{plot.id} · {plot.addr}</div>
          <div className="corr-actions">
            <button className="btn" disabled={!privateKey || busy === plot.pid} title={privateKey ? "" : "Unlock your vault first (Dashboard)."} onClick={() => reissue(plot)}>
              {busy === plot.pid ? "WORKING…" : "RE-ISSUE ACCESS"}
            </button>
            {!privateKey && <span className="sub">Unlock your vault on the Dashboard first.</span>}
          </div>
        </div>
      ))}
      {message && <div className="note">{message}</div>}
    </div>
  );
}

// ------------------------------------------------------------------------------------------------- page
export default function CorrectionsPage({ plots, onChanged }) {
  const { account, roles } = useWallet();
  const { enabled, loading, error, proposals, settings, clock, refresh } = useCorrections();
  const now = useChainNow(clock);

  const after = async () => {
    await refresh();
    if (onChanged) onChanged();
  };

  if (loading && !settings) return <div><h1 className="page-title">Court <i>corrections</i></h1><p className="sub">Loading…</p></div>;
  if (!enabled) return <div><h1 className="page-title">Court <i>corrections</i></h1><p className="note">Legal corrections are not enabled on this network yet.</p></div>;

  const open = proposals.filter((p) => isOpenPhase(proposalPhase(p, now, settings.approvalsRequired)));
  const done = proposals.filter((p) => !isOpenPhase(proposalPhase(p, now, settings.approvalsRequired)));

  return (
    <div>
      <h1 className="page-title">Court <i>corrections</i></h1>
      <p className="sub">A court can correct the land record, but no single official can rewrite history.</p>

      <div className="note corr-rules">
        How a correction works:
        <ol>
          <li>A <b>court official</b> proposes it and records the hash of the court order. The parcel is frozen at once.</li>
          <li>{settings.approvalsRequired === 1 ? "A " : `${settings.approvalsRequired} different `}<b>registrar{settings.approvalsRequired === 1 ? "" : "s"}</b> must approve. The court cannot approve its own proposal.</li>
          <li>A <b>{formatDuration(settings.delay)} waiting period</b> follows, so everyone can see it coming.</li>
          <li><b>Anyone</b> can then apply it. It adds a new version. Earlier versions are never changed or deleted.</li>
        </ol>
        If approvals do not arrive within 7 days it expires and the parcel is unfrozen.
      </div>

      {!account && <p className="note">Connect a wallet to propose, approve or apply corrections.</p>}
      {account && !roles.court && !roles.registrar && <p className="sub">You can follow corrections here. Only court officials propose them and only registrars approve them.</p>}

      {roles.court && <CorrectionForm plots={plots} onDone={after} />}
      <ReissuePanel plots={plots} proposals={proposals} onChanged={after} />

      <div className="k">IN PROGRESS</div>
      {error && <p className="note err">{error}</p>}
      {open.length === 0 && <p className="corr-empty">No corrections in progress.</p>}
      {open.map((p) => <ProposalCard key={p.id} proposal={p} plots={plots} settings={settings} now={now} onChanged={after} />)}

      {done.length > 0 && <div className="k">FINISHED</div>}
      {done.map((p) => <ProposalCard key={p.id} proposal={p} plots={plots} settings={settings} now={now} onChanged={after} />)}
    </div>
  );
}
