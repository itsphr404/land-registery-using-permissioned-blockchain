import test from "node:test";
import assert from "node:assert/strict";
import {
  KIND, STATE, allowedActions, buildProposalInput, describeProposal, diffOwners, emptyForm, formatDuration, isOpenPhase,
  normalizeProposal, proposalPhase, resolveOrderHash, shortAddress, validateProposalForm,
} from "../src/lib/corrections.js";

const A = "0x1111111111111111111111111111111111111111";
const B = "0x2222222222222222222222222222222222222222";
const C = "0x3333333333333333333333333333333333333333";
const COURT = "0x4444444444444444444444444444444444444444";
const REG = "0x5555555555555555555555555555555555555555";
const H = "0x" + "ab".repeat(32);

const proposal = (over = {}) => ({
  id: 1, parcelId: 1, kind: KIND.Void, state: STATE.Proposed, proposer: COURT, orderHash: H,
  proposedAt: 1000, approvalDeadline: 1000 + 7 * 86400, executableAt: 0, newDocHash: "0x" + "0".repeat(64), newCid: "",
  newOwners: [], newShares: [], approvers: [], ...over,
});

test("normalizeProposal turns contract output into plain numbers and arrays", () => {
  const raw = { parcelId: 7n, kind: 2n, state: 1n, proposer: COURT, orderHash: H, proposedAt: 5n, approvalDeadline: 9n, executableAt: 0n, newDocHash: H, newCid: "c", newOwners: [A, B], newShares: [60n, 40n], approvers: [REG] };
  const p = normalizeProposal(3n, raw);
  assert.deepEqual([p.id, p.parcelId, p.kind, p.state, p.proposedAt, p.approvalDeadline, p.executableAt], [3, 7, 2, 1, 5, 9, 0]);
  assert.deepEqual(p.newShares, [60, 40]);
  assert.deepEqual(p.newOwners, [A, B]);
  assert.deepEqual(p.approvers, [REG]);
});

test("proposalPhase follows the contract's rules at every boundary", () => {
  const open = proposal();
  assert.equal(proposalPhase(open, 1001, 1), "awaiting-approval");
  assert.equal(proposalPhase(open, open.approvalDeadline, 1), "awaiting-approval", "the deadline second itself is still open");
  assert.equal(proposalPhase(open, open.approvalDeadline + 1, 1), "expired");
  const approved = proposal({ approvers: [REG], executableAt: 5000 });
  assert.equal(proposalPhase(approved, 4999, 1), "timelock");
  assert.equal(proposalPhase(approved, 5000, 1), "ready", "ready exactly at executableAt");
  assert.equal(proposalPhase(approved, 99999999, 1), "ready", "a fully approved correction never expires");
  const half = proposal({ approvers: [REG] });
  assert.equal(proposalPhase(half, 1001, 2), "awaiting-approval", "one of two approvals is not enough");
  assert.equal(proposalPhase(proposal({ state: STATE.Executed }), 0, 1), "executed");
  assert.equal(proposalPhase(proposal({ state: STATE.Cancelled }), 0, 1), "cancelled");
  assert.equal(isOpenPhase("ready"), true);
  assert.equal(isOpenPhase("executed"), false);
});

test("formatDuration", () => {
  assert.equal(formatDuration(0), "now");
  assert.equal(formatDuration(-5), "now");
  assert.equal(formatDuration(42), "42s");
  assert.equal(formatDuration(307), "5m 07s");
  assert.equal(formatDuration(3725), "1h 02m");
  assert.equal(formatDuration(2 * 86400 + 3 * 3600 + 59), "2d 3h");
  assert.equal(formatDuration("junk"), "now");
});

test("diffOwners labels added, removed, changed and unchanged owners", () => {
  const rows = diffOwners([{ address: A, share: 50 }, { address: B, share: 50 }], [{ address: B, share: 70 }, { address: C, share: 30 }]);
  const by = Object.fromEntries(rows.map((r) => [r.address, r.change]));
  assert.deepEqual(by, { [A]: "removed", [B]: "changed", [C]: "added" });
  assert.equal(diffOwners([{ address: A, share: 100 }], [{ address: A.toUpperCase().replace("0X", "0x"), share: 100 }])[0].change, "same", "addresses compare case-insensitively");
});

test("describeProposal", () => {
  assert.match(describeProposal(proposal({ kind: KIND.OwnersShares, newOwners: [A, B], newShares: [60, 40] })), /Replace the owners with 0x1111…1111 \(60%\), 0x2222…2222 \(40%\)/);
  assert.match(describeProposal(proposal({ kind: KIND.Document, newDocHash: H })), /Replace the recorded document with 0xabababab…/);
  assert.match(describeProposal(proposal()), /Void this parcel/);
});

test("allowedActions: who can do what in each phase (mirrors the contract)", () => {
  const owners = [A];
  const ctx = (account, roles) => ({ account, roles, parcelOwners: owners });
  const open = proposal();
  assert.equal(allowedActions(open, "awaiting-approval", ctx(REG, { registrar: true })).approve.ok, true);
  assert.equal(allowedActions(open, "awaiting-approval", ctx(COURT, { court: true })).approve.ok, false, "the court cannot approve");
  assert.match(allowedActions(open, "awaiting-approval", ctx(COURT, { court: true })).approve.reason, /registrar/);
  assert.equal(allowedActions(open, "awaiting-approval", ctx(null, {})).approve.ok, false);
  assert.equal(allowedActions(open, "awaiting-approval", ctx(A, { registrar: true })).approve.ok, false, "an owner-registrar has a conflict");
  assert.equal(allowedActions(proposal({ approvers: [REG] }), "awaiting-approval", ctx(REG, { registrar: true })).approve.ok, false, "no double approval");
  assert.equal(allowedActions(proposal({ kind: KIND.OwnersShares, newOwners: [REG], newShares: [100] }), "awaiting-approval", ctx(REG, { registrar: true })).approve.ok, false, "a registrar who would become an owner");
  assert.equal(allowedActions(open, "timelock", ctx(REG, { registrar: true })).approve.ok, false);

  const ready = proposal({ approvers: [REG], executableAt: 1 });
  assert.equal(allowedActions(ready, "ready", ctx(C, {})).execute.ok, true, "anyone can execute");
  assert.equal(allowedActions(ready, "timelock", ctx(C, {})).execute.ok, false);
  assert.match(allowedActions(ready, "timelock", ctx(C, {})).execute.reason, /waiting period/);

  assert.equal(allowedActions(open, "awaiting-approval", ctx(COURT, {})).cancel.ok, true, "proposer");
  assert.equal(allowedActions(open, "awaiting-approval", ctx(REG, { registrar: true })).cancel.ok, true, "registrar veto");
  assert.equal(allowedActions(open, "awaiting-approval", ctx(C, {})).cancel.ok, false);
  assert.equal(allowedActions(proposal({ state: STATE.Executed }), "executed", ctx(COURT, {})).cancel.ok, false);

  assert.equal(allowedActions(open, "expired", ctx(C, {})).expire.ok, true, "anyone can expire");
  assert.equal(allowedActions(open, "awaiting-approval", ctx(C, {})).expire.ok, false);
});

// ------------------------------------------------------------------------------------------- form validation
const plot = (over = {}) => ({ pid: 1, status: 3, frozen: false, owners: [{ addr: A, share: 100 }], ...over });
const ctx = (over = {}) => ({ plots: [plot()], account: COURT, roles: { court: true }, ownerKeys: { [A.toLowerCase()]: "0x" + "11".repeat(64) }, ...over });
const form = (over = {}) => ({ ...emptyForm(), parcelId: "1", kind: KIND.Void, orderHashText: H, ...over });

test("validateProposalForm: a valid void proposal has no errors", () => {
  assert.deepEqual(validateProposalForm(form(), ctx()), {});
});

test("validateProposalForm: only a connected court official", () => {
  assert.match(validateProposalForm(form(), ctx({ account: null })).wallet, /Connect/);
  assert.match(validateProposalForm(form(), ctx({ roles: { registrar: true } })).wallet, /court official/);
});

test("validateProposalForm: parcel rules", () => {
  assert.match(validateProposalForm(form({ parcelId: "" }), ctx()).parcelId, /Choose a parcel/);
  assert.match(validateProposalForm(form({ parcelId: "9" }), ctx()).parcelId, /Choose a parcel/);
  assert.match(validateProposalForm(form(), ctx({ plots: [plot({ frozen: true })] })).parcelId, /already has a correction/);
  assert.match(validateProposalForm(form(), ctx({ plots: [plot({ status: 4 })] })).parcelId, /on sale/);
  assert.match(validateProposalForm(form(), ctx({ plots: [plot({ status: 5 })] })).parcelId, /already voided/);
  assert.match(validateProposalForm(form(), ctx({ plots: [plot({ status: 0 })] })).parcelId, /cannot be corrected/);
  assert.match(validateProposalForm(form(), ctx({ plots: [plot({ owners: [{ addr: COURT, share: 100 }] })] })).parcelId, /You own this parcel/);
  for (const status of [1, 2, 3]) assert.equal(validateProposalForm(form(), ctx({ plots: [plot({ status })] })).parcelId, undefined);
});

test("validateProposalForm: the court order hash", () => {
  assert.match(validateProposalForm(form({ orderHashText: "" }), ctx()).orderHash, /Choose the court order/);
  assert.match(validateProposalForm(form({ orderHashText: "0x1234" }), ctx()).orderHash, /64 hexadecimal/);
  assert.match(validateProposalForm(form({ orderHashText: "0x" + "0".repeat(64) }), ctx()).orderHash, /all zeros/);
  assert.equal(validateProposalForm(form({ orderHashText: "", orderFileHash: H }), ctx()).orderHash, undefined, "a hash computed from the file is accepted");
  assert.equal(resolveOrderHash({ orderHashText: " " + H + " ", orderFileHash: "0x" + "cd".repeat(32) }), H, "a typed hash wins over the file hash");
});

test("validateProposalForm: ownership corrections follow the contract's rules", () => {
  const f = (owners) => form({ kind: KIND.OwnersShares, owners });
  assert.deepEqual(validateProposalForm(f([{ address: B, share: "60" }, { address: C, share: "40" }]), ctx()), {});
  assert.match(validateProposalForm(f([{ address: B, share: "60" }, { address: C, share: "30" }]), ctx()).owners, /add up to 90/);
  assert.match(validateProposalForm(f([{ address: B, share: "50" }, { address: B, share: "50" }]), ctx()).owners, /twice/);
  assert.match(validateProposalForm(f([{ address: "0xabc", share: "100" }]), ctx()).owners, /valid wallet address/);
  assert.match(validateProposalForm(f([{ address: "0x" + "0".repeat(40), share: "100" }]), ctx()).owners, /cannot be zero/);
  assert.match(validateProposalForm(f([{ address: B, share: "0" }, { address: C, share: "100" }]), ctx()).owners, /whole number above 0/);
  assert.match(validateProposalForm(f([{ address: B, share: "33.5" }, { address: C, share: "66.5" }]), ctx()).owners, /whole number/);
  assert.match(validateProposalForm(f([{ address: COURT, share: "100" }]), ctx()).owners, /yourself/);
  assert.match(validateProposalForm(f([]), ctx()).owners, /at least one/i);
  const eleven = Array.from({ length: 11 }, (_, i) => ({ address: "0x" + String(i + 1).padStart(40, "0"), share: i === 0 ? "10" : "9" }));
  assert.match(validateProposalForm(f(eleven), ctx()).owners, /at most 10/);
});

test("validateProposalForm: a document correction needs a file and keys for every owner", () => {
  const f = form({ kind: KIND.Document });
  assert.match(validateProposalForm(f, ctx()).document, /Choose the corrected document/);
  assert.equal(validateProposalForm({ ...f, documentChosen: true }, ctx()).document, undefined);
  const noKey = ctx({ ownerKeys: {} });
  assert.match(validateProposalForm({ ...f, documentChosen: true }, noKey).document, /have not registered an encryption key.*0x1111…1111/);
});

test("buildProposalInput leaves out whatever does not belong to the kind", () => {
  const zero = "0x" + "0".repeat(64);
  const owners = [{ address: ` ${B} `, share: "60" }, { address: C, share: "40" }];
  const own = buildProposalInput({ parcelId: "4", kind: KIND.OwnersShares, orderHash: H, owners, newDocHash: H, newCid: "stray" });
  assert.deepEqual(own, { parcelId: 4n, kind: 0, orderHash: H, newOwners: [B, C], newShares: [60, 40], newDocHash: zero, newCid: "" });
  const doc = buildProposalInput({ parcelId: 4, kind: KIND.Document, orderHash: H, owners, newDocHash: H, newCid: "cid-9" });
  assert.deepEqual(doc, { parcelId: 4n, kind: 1, orderHash: H, newOwners: [], newShares: [], newDocHash: H, newCid: "cid-9" });
  const voided = buildProposalInput({ parcelId: 4, kind: KIND.Void, orderHash: H, owners, newDocHash: H, newCid: "x" });
  assert.deepEqual(voided, { parcelId: 4n, kind: 2, orderHash: H, newOwners: [], newShares: [], newDocHash: zero, newCid: "" });
});

test("shortAddress", () => {
  assert.equal(shortAddress(A), "0x1111…1111");
  assert.equal(shortAddress("nope"), "nope");
  assert.equal(shortAddress(undefined), "");
});
