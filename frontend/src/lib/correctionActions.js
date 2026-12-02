import { ethers } from "ethers";
import { deployment } from "../config";
import { sendAndWait } from "./transactions";

// Contract objects connected to a signer, for the write operations of the corrections feature.
// Returns null in a deployment made before legal corrections existed.
export function getCorrectionContracts(signer) {
  const contracts = deployment && deployment.contracts;
  if (!contracts || !contracts.CorrectionManager || !contracts.DocumentAccess) return null;
  return {
    corrections: new ethers.Contract(contracts.CorrectionManager.address, contracts.CorrectionManager.abi, signer),
    documentAccess: new ethers.Contract(contracts.DocumentAccess.address, contracts.DocumentAccess.abi, signer),
  };
}

function need(signer) {
  const found = getCorrectionContracts(signer);
  if (!found) throw new Error("Legal corrections are not enabled on this network.");
  return found;
}

/** A court official proposes a correction. Returns the new proposal number. */
export async function proposeCorrection(signer, input) {
  const { corrections } = need(signer);
  const receipt = await sendAndWait(await corrections.propose(input));
  const event = receipt.logs.find((log) => log.fragment && log.fragment.name === "CorrectionProposed");
  return event && event.args ? Number(event.args.id) : null;
}

/** A registrar approves. */
export async function approveCorrection(signer, id) {
  const { corrections } = need(signer);
  return sendAndWait(await corrections.approve(id));
}

/** Anyone applies a fully approved correction once its waiting period is over. */
export async function executeCorrection(signer, id) {
  const { corrections } = need(signer);
  return sendAndWait(await corrections.execute(id));
}

/** The proposer, or any registrar, cancels. */
export async function cancelCorrection(signer, id) {
  const { corrections } = need(signer);
  return sendAndWait(await corrections.cancel(id));
}

/** Anyone cancels a correction that did not collect its approvals in time. */
export async function expireCorrection(signer, id) {
  const { corrections } = need(signer);
  return sendAndWait(await corrections.expire(id));
}

/** An owner re-issues document access after a document correction (the existing rotateDocument function). */
export async function reissueDocument(signer, parcelId, cid, grantees, wrappedKeys) {
  const { documentAccess } = need(signer);
  return sendAndWait(await documentAccess.rotateDocument(parcelId, cid, grantees, wrappedKeys));
}
