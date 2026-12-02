// Pure helpers for the legal-corrections feature (Step 7). No React, no wallet, no network: everything here
// is plain data in and plain data out, so it can be unit-tested.
import { sha256Bytes32 } from "./docCrypto.js";

export const KIND = Object.freeze({ OwnersShares: 0, Document: 1, Void: 2 });
export const STATE = Object.freeze({ None: 0, Proposed: 1, Executed: 2, Cancelled: 3 });

export const KIND_LABEL = Object.freeze({
  [KIND.OwnersShares]: "Correct owners or shares",
  [KIND.Document]: "Correct the document",
  [KIND.Void]: "Void a mistaken submission",
});
export const KIND_SHORT = Object.freeze({
  [KIND.OwnersShares]: "Owners / shares",
  [KIND.Document]: "Document",
  [KIND.Void]: "Void",
});

export const PHASE_LABEL = Object.freeze({
  "awaiting-approval": "Waiting for a registrar",
  timelock: "Waiting period running",
  ready: "Ready to apply",
  expired: "Expired, not approved in time",
  executed: "Applied",
  cancelled: "Cancelled",
});

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const HASH32 = /^0x[0-9a-fA-F]{64}$/;
const MAX_OWNERS = 10;

export const shortAddress = (address) => (ADDRESS.test(String(address)) ? `${address.slice(0, 6)}…${address.slice(-4)}` : String(address || ""));
export const shortHash = (hash) => (HASH32.test(String(hash)) ? `${hash.slice(0, 10)}…${hash.slice(-6)}` : String(hash || ""));
export const sameAddress = (a, b) => String(a || "").toLowerCase() === String(b || "").toLowerCase();

// Turns what the contract returns (BigInts, Result objects) into a plain object.
export function normalizeProposal(id, raw) {
  return {
    id: Number(id),
    parcelId: Number(raw.parcelId),
    kind: Number(raw.kind),
    state: Number(raw.state),
    proposer: raw.proposer,
    orderHash: raw.orderHash,
    proposedAt: Number(raw.proposedAt),
    approvalDeadline: Number(raw.approvalDeadline),
    executableAt: Number(raw.executableAt),
    newDocHash: raw.newDocHash,
    newCid: raw.newCid,
    newOwners: [...raw.newOwners],
    newShares: [...raw.newShares].map(Number),
    approvers: [...raw.approvers],
  };
}

// Where a correction is in its life, as of `now` (chain time in seconds).
export function proposalPhase(proposal, now, approvalsRequired) {
  if (proposal.state === STATE.Executed) return "executed";
  if (proposal.state === STATE.Cancelled) return "cancelled";
  if (proposal.approvers.length < approvalsRequired) return now > proposal.approvalDeadline ? "expired" : "awaiting-approval";
  return now >= proposal.executableAt ? "ready" : "timelock";
}

export const isOpenPhase = (phase) => phase === "awaiting-approval" || phase === "timelock" || phase === "ready" || phase === "expired";

// "2d 3h", "1h 02m", "5m 07s", "42s", "now"
export function formatDuration(totalSeconds) {
  const seconds = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  if (seconds === 0) return "now";
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = seconds % 60;
  const two = (n) => String(n).padStart(2, "0");
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${two(minutes)}m`;
  if (minutes > 0) return `${minutes}m ${two(rest)}s`;
  return `${rest}s`;
}

export function formatTimestamp(seconds) {
  const date = new Date(Number(seconds) * 1000);
  return Number.isNaN(date.getTime()) ? "" : date.toISOString().replace("T", " ").slice(0, 16) + " UTC";
}

// Compares the parcel's current owners with the proposed ones, for a before / after table.
export function diffOwners(before, after) {
  const rows = new Map();
  for (const owner of before || []) rows.set(owner.address.toLowerCase(), { address: owner.address, before: Number(owner.share), after: null });
  for (const owner of after || []) {
    const key = owner.address.toLowerCase();
    const row = rows.get(key) || { address: owner.address, before: null, after: null };
    row.after = Number(owner.share);
    rows.set(key, row);
  }
  return [...rows.values()].map((row) => ({
    ...row,
    change: row.before === null ? "added" : row.after === null ? "removed" : row.before === row.after ? "same" : "changed",
  }));
}

// A plain-English line for a proposal.
export function describeProposal(proposal) {
  if (proposal.kind === KIND.OwnersShares) {
    const parts = proposal.newOwners.map((address, i) => `${shortAddress(address)} (${proposal.newShares[i]}%)`);
    return `Replace the owners with ${parts.join(", ")}`;
  }
  if (proposal.kind === KIND.Document) return `Replace the recorded document with ${shortHash(proposal.newDocHash)}`;
  return "Void this parcel. The record and its history stay on-chain, but nothing more can be done with it";
}

// What the connected wallet can do with a proposal right now, and why not when it cannot.
// This only mirrors the contract's rules to guide the user; the contract still enforces everything.
export function allowedActions(proposal, phase, { account, roles, parcelOwners = [] }) {
  const connected = Boolean(account);
  const isRegistrar = Boolean(roles && roles.registrar);
  const involved = (parcelOwners || []).some((a) => sameAddress(a, account)) || proposal.newOwners.some((a) => sameAddress(a, account));

  const approve = (() => {
    if (!connected) return { ok: false, reason: "Connect a wallet." };
    if (!isRegistrar) return { ok: false, reason: "Only a registrar can approve." };
    if (phase !== "awaiting-approval") return { ok: false, reason: "This correction is not waiting for approval." };
    if (proposal.approvers.some((a) => sameAddress(a, account))) return { ok: false, reason: "You have already approved this correction." };
    if (involved) return { ok: false, reason: "You are an owner of this parcel (or would become one), so you cannot approve." };
    return { ok: true };
  })();

  const execute = phase === "ready" ? { ok: connected, reason: connected ? undefined : "Connect a wallet." } : { ok: false, reason: phase === "timelock" ? "The waiting period has not finished." : "Not ready to apply." };

  const cancel = (() => {
    if (!isOpenPhase(phase)) return { ok: false, reason: "This correction is already finished." };
    if (!connected) return { ok: false, reason: "Connect a wallet." };
    if (sameAddress(proposal.proposer, account) || isRegistrar) return { ok: true };
    return { ok: false, reason: "Only the court official who proposed it, or a registrar, can cancel." };
  })();

  const expire = phase === "expired" ? { ok: connected, reason: connected ? undefined : "Connect a wallet." } : { ok: false, reason: "It has not expired." };

  return { approve, execute, cancel, expire };
}

// ----------------------------------------------------------------------------- the proposal form
export const emptyForm = () => ({
  parcelId: "",
  kind: KIND.Void,
  orderHashText: "",
  orderFileHash: "",
  owners: [{ address: "", share: "" }],
  documentChosen: false,
});

export function resolveOrderHash(form) {
  const typed = String(form.orderHashText || "").trim();
  if (typed) return typed;
  return String(form.orderFileHash || "").trim();
}

// ctx: { plots, account, roles, ownerKeys }
//   plots: parcels as built by useParcels; ownerKeys: { [lowercase address]: "0x…" registered public key or "0x" }
export function validateProposalForm(form, ctx) {
  const errors = {};
  const { plots = [], account, roles = {}, ownerKeys = {} } = ctx;

  if (!account) errors.wallet = "Connect a wallet first.";
  else if (!roles.court) errors.wallet = "Only a court official can propose a correction.";

  const plot = plots.find((p) => String(p.pid) === String(form.parcelId));
  if (!plot) errors.parcelId = "Choose a parcel.";
  else if (plot.frozen) errors.parcelId = "This parcel already has a correction in progress.";
  else if (plot.status === 4) errors.parcelId = "This parcel is on sale. Wait until the sale ends or is cancelled.";
  else if (plot.status === 5) errors.parcelId = "This parcel was already voided.";
  else if (![1, 2, 3].includes(plot.status)) errors.parcelId = "This parcel cannot be corrected.";
  else if (account && plot.owners.some((o) => sameAddress(o.addr, account))) errors.parcelId = "You own this parcel, so you cannot propose a correction for it.";

  const hash = resolveOrderHash(form);
  if (!hash) errors.orderHash = "Choose the court order file, or paste its SHA-256 hash.";
  else if (!HASH32.test(hash)) errors.orderHash = "A hash is 0x followed by 64 hexadecimal characters.";
  else if (/^0x0{64}$/.test(hash)) errors.orderHash = "The hash cannot be all zeros.";

  if (Number(form.kind) === KIND.OwnersShares) {
    const rows = form.owners || [];
    const seen = new Set();
    let total = 0;
    if (rows.length === 0) errors.owners = "Add at least one owner.";
    else if (rows.length > MAX_OWNERS) errors.owners = `A parcel can have at most ${MAX_OWNERS} owners.`;
    for (const row of rows) {
      const address = String(row.address || "").trim();
      const share = Number(row.share);
      if (!ADDRESS.test(address)) { errors.owners = "Every owner needs a valid wallet address."; break; }
      if (/^0x0{40}$/.test(address)) { errors.owners = "An owner address cannot be zero."; break; }
      if (seen.has(address.toLowerCase())) { errors.owners = "The same owner is listed twice."; break; }
      if (!Number.isInteger(share) || share <= 0) { errors.owners = "Every share must be a whole number above 0."; break; }
      if (account && sameAddress(address, account)) { errors.owners = "You cannot make yourself an owner of a parcel you are correcting."; break; }
      seen.add(address.toLowerCase());
      total += share;
    }
    if (!errors.owners && rows.length > 0 && total !== 100) errors.owners = `The shares add up to ${total}. They must add up to 100.`;
  }

  if (Number(form.kind) === KIND.Document) {
    if (!form.documentChosen) errors.document = "Choose the corrected document file.";
    if (plot) {
      const missing = plot.owners.filter((o) => !ownerKeys[o.addr.toLowerCase()] || ownerKeys[o.addr.toLowerCase()] === "0x");
      if (missing.length > 0) {
        errors.document = `These owners have not registered an encryption key yet, so they could not open the corrected document: ${missing.map((o) => shortAddress(o.addr)).join(", ")}.`;
      }
    }
  }
  return errors;
}

// The argument the contract's propose() expects. Fields that do not belong to the kind are left empty.
export function buildProposalInput({ parcelId, kind, orderHash, owners = [], newDocHash, newCid }) {
  const k = Number(kind);
  return {
    parcelId: BigInt(parcelId),
    kind: k,
    orderHash,
    newOwners: k === KIND.OwnersShares ? owners.map((o) => String(o.address).trim()) : [],
    newShares: k === KIND.OwnersShares ? owners.map((o) => Number(o.share)) : [],
    newDocHash: k === KIND.Document ? newDocHash : `0x${"0".repeat(64)}`,
    newCid: k === KIND.Document ? newCid : "",
  };
}

// SHA-256 of a court order file, in the same 0x… form used for documents.
export async function hashOrderBytes(bytes) {
  return sha256Bytes32(bytes);
}
