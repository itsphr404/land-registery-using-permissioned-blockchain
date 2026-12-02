// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * @title ILandRegistry
 * @notice Minimal interface for the LandRegistry functions used by TitleEscrow and CorrectionManager.
 */
interface ILandRegistry {
    /// @notice The kinds of legal correction a court can propose.
    enum CorrectionKind { OwnersShares, Document, Void }

    /**
     * @notice Locks a parcel for fractional sale.
     * @param parcelId The ID of the parcel.
     * @param lister The owner listing the parcel.
     */
    function lockForSale(uint256 parcelId, address lister) external;

    /**
     * @notice Unlocks a parcel from sale.
     * @param parcelId The ID of the parcel.
     */
    function unlockParcel(uint256 parcelId) external;

    /**
     * @notice Transfers parcel ownership after sale.
     * @param parcelId The ID of the parcel.
     * @param newOwner The new sole owner.
     */
    function transferParcel(uint256 parcelId, address newOwner) external;

    /**
     * @notice Gets the current owners and their shares.
     * @param parcelId The parcel ID.
     * @return owners Array of owner addresses.
     * @return shares Array of shares.
     */
    function getOwners(uint256 parcelId) external view returns (address[] memory, uint16[] memory);

    /**
     * @notice Checks if an address is a current owner of a parcel.
     * @param parcelId The parcel ID.
     * @param account The address to check.
     * @return True if the address is an owner.
     */
    function isOwner(uint256 parcelId, address account) external view returns (bool);

    /**
     * @notice The status of a parcel as its enum number (0 None, 1 Submitted, 2 SurveyVerified, 3 Registered, 4 UnderSale, 5 Voided).
     * @param parcelId The parcel ID.
     */
    function status(uint256 parcelId) external view returns (uint8);

    /**
     * @notice Whether a parcel is frozen because a correction is pending.
     * @param parcelId The parcel ID.
     */
    function frozen(uint256 parcelId) external view returns (bool);

    /**
     * @notice The surveyor who verified a parcel's survey (zero until it is surveyed).
     * @param parcelId The parcel ID.
     */
    function surveyedBy(uint256 parcelId) external view returns (address);

    /**
     * @notice Reverts unless the owner list and shares are valid (same rules as submitting a parcel).
     * @param owners Proposed owners.
     * @param shares Proposed shares (must sum to 100).
     */
    function checkOwnerSet(address[] calldata owners, uint16[] calldata shares) external pure;

    /**
     * @notice Freezes a parcel while a correction is pending (correction manager only).
     * @param parcelId The parcel ID.
     */
    function freezeParcel(uint256 parcelId) external;

    /**
     * @notice Unfreezes a parcel after a correction was cancelled or expired (correction manager only).
     * @param parcelId The parcel ID.
     */
    function unfreezeParcel(uint256 parcelId) external;

    /**
     * @notice Applies an approved correction by appending a new version (correction manager only).
     * @param parcelId The parcel ID.
     * @param kind Which kind of correction this is.
     * @param newOwners New owners (OwnersShares only).
     * @param newShares New shares (OwnersShares only).
     * @param newDocHash New document hash (Document only).
     * @param newCid New content identifier (Document only).
     */
    function applyCorrection(
        uint256 parcelId,
        CorrectionKind kind,
        address[] calldata newOwners,
        uint16[] calldata newShares,
        bytes32 newDocHash,
        string calldata newCid
    ) external;
}