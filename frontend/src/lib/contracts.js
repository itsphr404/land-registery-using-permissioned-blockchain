import { ethers } from "ethers";
import { config, deployment } from "../config";

let sharedReadProvider = null;

/**
 * Returns the wallet's BrowserProvider if provided, otherwise a fallback JsonRpcProvider.
 * @param {ethers.BrowserProvider|null} walletProvider
 * @returns {ethers.Provider}
 */
export function getReadProvider(walletProvider) {
  if (walletProvider) {
    return walletProvider;
  }
  if (!sharedReadProvider) {
    const network = ethers.Network.from(config.chainId);
    sharedReadProvider = new ethers.JsonRpcProvider(config.rpcUrl, network, { staticNetwork: network });
  }
  return sharedReadProvider;
}

/**
 * Returns ethers.Contract instances for RoleManager, LandRegistry, and TitleEscrow.
 * @param {ethers.Provider|ethers.Signer} runner
 * @returns {{ roleManager: ethers.Contract, registry: ethers.Contract, escrow: ethers.Contract, documentAccess: ethers.Contract } | null}
 */
export function getContracts(runner) {
  if (!deployment || !deployment.contracts) {
    return null;
  }

  const { RoleManager, LandRegistry, TitleEscrow, DocumentAccess } = deployment.contracts;
  if (!RoleManager || !LandRegistry || !TitleEscrow || !DocumentAccess) {
    return null;
  }

  const roleManager = new ethers.Contract(RoleManager.address, RoleManager.abi, runner);
  const registry = new ethers.Contract(LandRegistry.address, LandRegistry.abi, runner);
  const escrow = new ethers.Contract(TitleEscrow.address, TitleEscrow.abi, runner);
  const documentAccess = new ethers.Contract(DocumentAccess.address, DocumentAccess.abi, runner);
  // Step 7: only present in deployments made after legal corrections were added.
  const { CorrectionManager } = deployment.contracts;
  const corrections = CorrectionManager ? new ethers.Contract(CorrectionManager.address, CorrectionManager.abi, runner) : null;

  return { roleManager, registry, escrow, documentAccess, corrections };
}
