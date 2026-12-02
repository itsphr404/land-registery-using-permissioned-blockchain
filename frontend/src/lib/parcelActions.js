import { ethers } from "ethers";
import { deployment } from "../config";
import { sendAndWait } from "./transactions";

/**
 * Returns contract instances connected to a signer (for write operations).
 * @param {ethers.Signer} signer
 * @returns {{ registry: ethers.Contract, escrow: ethers.Contract, roleManager: ethers.Contract } | null}
 */
export function getWriteContracts(signer) {
  if (!deployment || !deployment.contracts) return null;
  const { RoleManager, LandRegistry, TitleEscrow, DocumentAccess } = deployment.contracts;
  if (!RoleManager || !LandRegistry || !TitleEscrow || !DocumentAccess) return null;

  return {
    roleManager: new ethers.Contract(RoleManager.address, RoleManager.abi, signer),
    registry: new ethers.Contract(LandRegistry.address, LandRegistry.abi, signer),
    escrow: new ethers.Contract(TitleEscrow.address, TitleEscrow.abi, signer),
    documentAccess: new ethers.Contract(DocumentAccess.address, DocumentAccess.abi, signer),
  };
}

export async function grantRole(signer, role, account) {
  const { roleManager } = getWriteContracts(signer);
  const tx = await roleManager.grantRole(role, account);
  return sendAndWait(tx);
}

/**
 * Submit a new parcel for registration.
 * Caller must be one of the owners.
 */
export async function submitParcel(signer, owners, shares, docHash, cid) {
  const { registry } = getWriteContracts(signer);
  const tx = await registry.submitParcel(owners, shares, docHash, cid);
  const receipt = await sendAndWait(tx);
  const event = receipt.logs.find(l => l.fragment?.name === "ParcelSubmitted");
  return event?.args?.parcelId || null;
}

/**
 * Verify survey for a parcel. Only callable by Surveyor role.
 */
export async function verifySurvey(signer, parcelId) {
  const { registry } = getWriteContracts(signer);
  const tx = await registry.verifySurvey(parcelId);
  return sendAndWait(tx);
}

/**
 * Approve registration for a parcel. Only callable by Registrar role.
 */
export async function approveRegistration(signer, parcelId) {
  const { registry } = getWriteContracts(signer);
  const tx = await registry.approveRegistration(parcelId);
  return sendAndWait(tx);
}

/**
 * Current owner consents to listing parcel for sale.
 */
export async function consentToSale(signer, parcelId) {
  const { registry } = getWriteContracts(signer);
  const tx = await registry.consentToSale(parcelId);
  return sendAndWait(tx);
}

/**
 * List a parcel for sale. Caller must be an owner (the lister).
 */
export async function listParcel(signer, parcelId, price) {
  const { escrow } = getWriteContracts(signer);
  const tx = await escrow.listParcel(parcelId, price);
  return sendAndWait(tx);
}

/**
 * Buyer deposits exact price to fund the deal.
 */
export async function deposit(signer, parcelId, price) {
  const { escrow } = getWriteContracts(signer);
  const tx = await escrow.deposit(parcelId, { value: price });
  return sendAndWait(tx);
}

/**
 * Seller (lister) approves the sale.
 */
export async function approveAsSeller(signer, parcelId) {
  const { escrow } = getWriteContracts(signer);
  const tx = await escrow.approveAsSeller(parcelId);
  return sendAndWait(tx);
}

/**
 * Registrar approves the sale as lawful. Completes sale if seller already approved.
 */
export async function approveAsRegistrar(signer, parcelId) {
  const { escrow } = getWriteContracts(signer);
  const tx = await escrow.approveAsRegistrar(parcelId);
  return sendAndWait(tx);
}

/**
 * Withdraw owed funds (pull payment).
 */
export async function withdraw(signer) {
  const { escrow } = getWriteContracts(signer);
  const tx = await escrow.withdraw();
  return sendAndWait(tx);
}

/**
 * Refund buyer after 7-day deadline expires.
 */
export async function refundAfterDeadline(signer, parcelId) {
  const { escrow } = getWriteContracts(signer);
  const tx = await escrow.refundAfterDeadline(parcelId);
  return sendAndWait(tx);
}

/**
 * Seller cancels listing before any deposit.
 */
export async function cancelListing(signer, parcelId) {
  const { escrow } = getWriteContracts(signer);
  const tx = await escrow.cancelListing(parcelId);
  return sendAndWait(tx);
}

/**
 * Get human-readable status label from status code.
 */
export function getStatusLabel(statusCode) {
  const labels = {
    0: "None",
    1: "Submitted",
    2: "Survey Verified",
    3: "Registered",
    4: "Under Sale",
    5: "Voided"
  };
  return labels[statusCode] || "Unknown";
}

/**
 * Get human-readable deal status label.
 */
export function getDealStatusLabel(statusCode) {
  const labels = {
    0: "None",
    1: "Listed",
    2: "Funded",
    3: "Completed",
    4: "Refunded",
    5: "Cancelled"
  };
  return labels[statusCode] || "Unknown";
}

/**
 * Format address with label if available in deployment.
 */
export function formatAddress(address) {
  if (!deployment?.accounts) return address?.slice(0, 6) + "...";
  const acc = deployment.accounts.find(a => a.address?.toLowerCase() === address?.toLowerCase());
  return acc?.label || (address?.slice(0, 6) + "...");
}