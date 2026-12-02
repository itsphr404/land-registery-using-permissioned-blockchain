// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IRoleManager} from "./interfaces/IRoleManager.sol";
import {ILandRegistry} from "./interfaces/ILandRegistry.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/**
 * @title CorrectionManager
 * @notice Lets a court correct the land record without letting any single official rewrite history.
 *
 * A correction goes through four gates:
 *   1. A COURT official proposes it and must give the hash of the court order.
 *   2. REGISTRAR officials approve it. The proposer counts as the court's signature; the registrars
 *      are a second, different role, so no one official can act alone.
 *   3. After the last approval a timelock runs, giving the public time to see the correction coming.
 *   4. Anyone can then execute it. Execution appends a NEW version to the parcel. Old versions stay.
 *
 * While a correction is pending the parcel is frozen, so it cannot be surveyed, approved, consented for
 * sale or listed for sale. A correction that is not fully approved in time can be expired by anyone,
 * which unfreezes the parcel, so a proposal can never lock a parcel forever.
 */
contract CorrectionManager is ReentrancyGuard {
    // ---------------------------------------------------------------- errors
    error ZeroAddress();
    error InvalidConfig();
    error NotCourt();
    error NotRegistrar();
    error MissingOrderHash();
    error UnknownProposal(uint256 id);
    error ProposalAlreadyOpen(uint256 parcelId, uint256 proposalId);
    error ParcelNotCorrectable(uint8 status);
    error UnexpectedPayload();
    error EmptyDocHash();
    error EmptyCid();
    error ConflictOfInterest(address account);
    error WrongState(uint256 id, uint8 state);
    error AlreadyApproved(uint256 id, address approver);
    error ApprovalsAlreadyComplete(uint256 id);
    error ApprovalsIncomplete(uint256 have, uint256 need);
    error ProposalExpired(uint256 id);
    error NotExpired(uint256 id);
    error TimelockNotElapsed(uint256 executableAt);
    error NotAllowedToCancel();
    error ProposerNoLongerCourt(address proposer);
    error ApproverNoLongerRegistrar(address approver);

    // ----------------------------------------------------------------- types
    enum State { None, Proposed, Executed, Cancelled }

    /// @notice What a court official submits to propose a correction.
    struct ProposalInput {
        uint256 parcelId;
        ILandRegistry.CorrectionKind kind;
        bytes32 orderHash;
        address[] newOwners;
        uint16[] newShares;
        bytes32 newDocHash;
        string newCid;
    }

    struct Proposal {
        uint256 parcelId;
        ILandRegistry.CorrectionKind kind;
        State state;
        address proposer;
        bytes32 orderHash;
        uint64 proposedAt;
        uint64 approvalDeadline;
        uint64 executableAt; // 0 until the last required approval arrives
        bytes32 newDocHash; // Document corrections only
        string newCid; // Document corrections only
        address[] newOwners; // OwnersShares corrections only
        uint16[] newShares; // OwnersShares corrections only
        address[] approvers; // registrars who approved, in order
    }

    // -------------------------------------------------------------- constants
    uint64 public constant MIN_DELAY = 60 seconds;
    uint64 public constant MAX_DELAY = 30 days;
    uint64 public constant APPROVAL_WINDOW = 7 days;
    uint8 public constant MAX_APPROVALS = 5;

    // ---------------------------------------------------------------- storage
    IRoleManager public immutable roleManager;
    ILandRegistry public immutable registry;
    /// @notice How many different registrars must approve (on top of the court proposer).
    uint8 public immutable approvalsRequired;
    /// @notice Seconds between the last approval and the moment anyone can execute.
    uint64 public immutable delay;

    uint256 public proposalCount;
    mapping(uint256 => Proposal) private _proposals;
    mapping(uint256 => mapping(address => bool)) public hasApproved;
    /// @notice The open (Proposed) correction for a parcel, or 0. A parcel can have only one at a time.
    mapping(uint256 => uint256) public activeProposal;

    // ----------------------------------------------------------------- events
    event CorrectionProposed(
        uint256 indexed id,
        uint256 indexed parcelId,
        ILandRegistry.CorrectionKind kind,
        address indexed proposer,
        bytes32 orderHash
    );
    event CorrectionApproved(uint256 indexed id, address indexed approver, uint256 approvals, uint256 executableAt);
    event CorrectionExecuted(
        uint256 indexed id,
        uint256 indexed parcelId,
        ILandRegistry.CorrectionKind kind,
        address indexed executor
    );
    event CorrectionCancelled(uint256 indexed id, address indexed by);
    event CorrectionExpired(uint256 indexed id);

    /**
     * @param roleManager_ The RoleManager that says who is a court official or a registrar.
     * @param registry_ The LandRegistry this manager corrects. This contract must hold CORRECTION_MANAGER_ROLE.
     * @param approvalsRequired_ Registrar approvals needed (1 to 5).
     * @param delay_ Timelock in seconds (60 seconds to 30 days). Short on a testnet, 24 to 48 hours in a real system.
     */
    constructor(IRoleManager roleManager_, ILandRegistry registry_, uint8 approvalsRequired_, uint64 delay_) {
        if (address(roleManager_) == address(0) || address(registry_) == address(0)) revert ZeroAddress();
        if (approvalsRequired_ == 0 || approvalsRequired_ > MAX_APPROVALS) revert InvalidConfig();
        if (delay_ < MIN_DELAY || delay_ > MAX_DELAY) revert InvalidConfig();
        roleManager = roleManager_;
        registry = registry_;
        approvalsRequired = approvalsRequired_;
        delay = delay_;
    }

    // ------------------------------------------------------------------ propose
    /**
     * @notice A court official proposes a correction. The parcel is frozen immediately.
     * @dev Takes one struct instead of seven arguments (which would not fit on the EVM stack).
     * Fields: parcelId (Submitted, SurveyVerified or Registered, not on sale), kind (OwnersShares, Document
     * or Void), orderHash (hash of the court order, required), newOwners and newShares (OwnersShares only),
     * newDocHash and newCid (Document only). Fields that do not belong to the kind must be empty.
     * @param input The proposal details.
     * @return id The proposal number.
     */
    function propose(ProposalInput calldata input) external nonReentrant returns (uint256 id) {
        if (!roleManager.isCourt(msg.sender)) revert NotCourt();
        if (input.orderHash == bytes32(0)) revert MissingOrderHash();

        uint256 open = activeProposal[input.parcelId];
        if (open != 0) revert ProposalAlreadyOpen(input.parcelId, open);

        uint8 current = registry.status(input.parcelId);
        if (current < 1 || current > 3) revert ParcelNotCorrectable(current);

        if (input.kind == ILandRegistry.CorrectionKind.OwnersShares) {
            if (input.newDocHash != bytes32(0) || bytes(input.newCid).length != 0) revert UnexpectedPayload();
            registry.checkOwnerSet(input.newOwners, input.newShares);
            _requireSurveyorNotOwner(input.parcelId, input.newOwners);
        } else if (input.kind == ILandRegistry.CorrectionKind.Document) {
            if (input.newOwners.length != 0 || input.newShares.length != 0) revert UnexpectedPayload();
            if (input.newDocHash == bytes32(0)) revert EmptyDocHash();
            if (bytes(input.newCid).length == 0) revert EmptyCid();
        } else {
            if (
                input.newOwners.length != 0 ||
                input.newShares.length != 0 ||
                input.newDocHash != bytes32(0) ||
                bytes(input.newCid).length != 0
            ) revert UnexpectedPayload();
        }

        // An official may not help correct a record they would benefit from.
        _requireNoConflict(input.parcelId, msg.sender, input.newOwners);

        id = ++proposalCount;
        Proposal storage p = _proposals[id];
        p.parcelId = input.parcelId;
        p.kind = input.kind;
        p.state = State.Proposed;
        p.proposer = msg.sender;
        p.orderHash = input.orderHash;
        p.proposedAt = uint64(block.timestamp);
        p.approvalDeadline = uint64(block.timestamp) + APPROVAL_WINDOW;
        p.newDocHash = input.newDocHash;
        p.newCid = input.newCid;
        p.newOwners = input.newOwners;
        p.newShares = input.newShares;
        activeProposal[input.parcelId] = id;

        registry.freezeParcel(input.parcelId);

        emit CorrectionProposed(id, input.parcelId, input.kind, msg.sender, input.orderHash);
    }

    // ------------------------------------------------------------------ approve
    /**
     * @notice A registrar approves a correction. Each registrar can approve once. When the last required
     * approval arrives the timelock starts.
     * @param id The proposal number.
     */
    function approve(uint256 id) external nonReentrant {
        Proposal storage p = _get(id);
        if (!roleManager.isRegistrar(msg.sender)) revert NotRegistrar();
        if (p.state != State.Proposed) revert WrongState(id, uint8(p.state));
        if (hasApproved[id][msg.sender]) revert AlreadyApproved(id, msg.sender);
        if (p.approvers.length >= approvalsRequired) revert ApprovalsAlreadyComplete(id);
        if (block.timestamp > p.approvalDeadline) revert ProposalExpired(id);

        _requireNoConflict(p.parcelId, msg.sender, p.newOwners);

        hasApproved[id][msg.sender] = true;
        p.approvers.push(msg.sender);
        if (p.approvers.length == approvalsRequired) {
            p.executableAt = uint64(block.timestamp) + delay;
        }

        emit CorrectionApproved(id, msg.sender, p.approvers.length, p.executableAt);
    }

    // ------------------------------------------------------------------ execute
    /**
     * @notice Applies a fully approved correction once the timelock has passed. Anyone may call this.
     * @param id The proposal number.
     */
    function execute(uint256 id) external nonReentrant {
        Proposal storage p = _get(id);
        if (p.state != State.Proposed) revert WrongState(id, uint8(p.state));
        if (p.approvers.length < approvalsRequired) revert ApprovalsIncomplete(p.approvers.length, approvalsRequired);
        if (block.timestamp < p.executableAt) revert TimelockNotElapsed(p.executableAt);

        // The officials who signed off must still hold their roles. If a key was revoked in the meantime,
        // its pending corrections cannot go through (a registrar can cancel them).
        if (!roleManager.isCourt(p.proposer)) revert ProposerNoLongerCourt(p.proposer);
        for (uint256 i = 0; i < p.approvers.length; i++) {
            if (!roleManager.isRegistrar(p.approvers[i])) revert ApproverNoLongerRegistrar(p.approvers[i]);
        }

        // Effects before the external call.
        p.state = State.Executed;
        delete activeProposal[p.parcelId];

        registry.applyCorrection(p.parcelId, p.kind, p.newOwners, p.newShares, p.newDocHash, p.newCid);

        emit CorrectionExecuted(id, p.parcelId, p.kind, msg.sender);
    }

    // ------------------------------------------------------------ cancel / expire
    /**
     * @notice Cancels a correction that has not been executed. The proposer or any registrar may cancel,
     * so a registrar can veto a correction they disagree with. The parcel is unfrozen.
     * @param id The proposal number.
     */
    function cancel(uint256 id) external nonReentrant {
        Proposal storage p = _get(id);
        if (p.state != State.Proposed) revert WrongState(id, uint8(p.state));
        if (msg.sender != p.proposer && !roleManager.isRegistrar(msg.sender)) revert NotAllowedToCancel();

        p.state = State.Cancelled;
        delete activeProposal[p.parcelId];
        registry.unfreezeParcel(p.parcelId);

        emit CorrectionCancelled(id, msg.sender);
    }

    /**
     * @notice Cancels a correction that did not collect its approvals within the approval window.
     * Anyone may call this, so a proposal can never freeze a parcel forever.
     * @param id The proposal number.
     */
    function expire(uint256 id) external nonReentrant {
        Proposal storage p = _get(id);
        if (p.state != State.Proposed) revert WrongState(id, uint8(p.state));
        if (p.approvers.length >= approvalsRequired || block.timestamp <= p.approvalDeadline) revert NotExpired(id);

        p.state = State.Cancelled;
        delete activeProposal[p.parcelId];
        registry.unfreezeParcel(p.parcelId);

        emit CorrectionExpired(id);
    }

    // -------------------------------------------------------------------- views
    /**
     * @notice Returns a proposal in full.
     * @param id The proposal number.
     */
    function getProposal(uint256 id) external view returns (Proposal memory) {
        if (id == 0 || id > proposalCount) revert UnknownProposal(id);
        return _proposals[id];
    }

    /**
     * @notice True when the proposal is fully approved and its timelock has passed.
     * @param id The proposal number.
     */
    function isExecutable(uint256 id) external view returns (bool) {
        if (id == 0 || id > proposalCount) return false;
        Proposal storage p = _proposals[id];
        return p.state == State.Proposed && p.approvers.length >= approvalsRequired && block.timestamp >= p.executableAt;
    }

    // ----------------------------------------------------------------- internal
    function _get(uint256 id) private view returns (Proposal storage) {
        if (id == 0 || id > proposalCount) revert UnknownProposal(id);
        return _proposals[id];
    }

    // The surveyor of record must not end up owning the parcel they surveyed. Checked here so a doomed
    // proposal is refused up front instead of freezing the parcel until someone cancels it.
    function _requireSurveyorNotOwner(uint256 parcelId, address[] calldata newOwners) private view {
        address surveyor = registry.surveyedBy(parcelId);
        for (uint256 i = 0; i < newOwners.length; i++) {
            if (newOwners[i] == surveyor) revert ConflictOfInterest(surveyor);
        }
    }

    function _requireNoConflict(uint256 parcelId, address account, address[] memory newOwners) private view {
        if (registry.isOwner(parcelId, account)) revert ConflictOfInterest(account);
        for (uint256 i = 0; i < newOwners.length; i++) {
            if (newOwners[i] == account) revert ConflictOfInterest(account);
        }
    }
}
