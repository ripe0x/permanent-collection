// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {FlowBreakdown} from "../utils/FlowBreakdown.sol";
import {ICryptoPunksMarket} from "../../src/interfaces/ICryptoPunksMarket.sol";
import {IPatron} from "../../src/interfaces/IPatron.sol";
import {IPermanentCollection} from "../../src/interfaces/IPermanentCollection.sol";
import {IReturnAuctionModule} from "../../src/interfaces/IReturnAuctionModule.sol";
import {IPunkVault} from "../../src/interfaces/IPunkVault.sol";

interface ILivePatron is IPatron {
    error ListingAboveExpected(uint256 listing, uint256 expected);
    error ListingExceedsBid(uint256 listing, uint256 liveBid);
    error NoSurplus();

    function addAllowedSeller(
        address seller
    ) external;
    function allowedSellerActiveAt(
        address seller
    ) external view returns (uint64);
    function skimSurplus() external returns (uint256);
}

interface ILiveReturnAuction is IReturnAuctionModule {
    error SaleLive(uint16 punkId);
    error AlreadySettled(uint16 punkId);
    error NothingToWithdraw();

    function escrow() external view returns (address);
    function placeBid(
        uint16 punkId
    ) external payable;
    function placeBidWithReferral(
        uint16 punkId,
        address referrer,
        bytes32 tag
    ) external payable;
    function settle(
        uint16 punkId
    ) external;
    function withdrawRefund() external;
    function pendingRefund(
        address bidder
    ) external view returns (uint256);
    function highBidderOf(
        uint16 punkId
    ) external view returns (address);
    function highBidOf(
        uint16 punkId
    ) external view returns (uint128);
    function endsAt(
        uint16 punkId
    ) external view returns (uint64);
    function reserveOf(
        uint16 punkId
    ) external view returns (uint256);
}

interface ILiveSettlementEscrow {
    error NotModule();

    function listForSettlement(
        uint256 punkId,
        uint256 hammerWei
    ) external;
    function sweepProceeds() external;
}

interface ILiveVault is IPunkVault {
    function owner() external view returns (address);
    function ownerOf(
        uint256 tokenId
    ) external view returns (address);
    function transferFrom(
        address from,
        address to,
        uint256 tokenId
    ) external;
    function isLocked(
        uint16 punkId
    ) external view returns (bool);
}

interface ILiveBidFunding {
    function streamForward() external returns (uint256);
    function sweep() external returns (uint256);
    function activationThreshold() external view returns (uint256);
    function lastSyncedAcquisitionCount() external view returns (uint256);
    function maxSweepWei() external view returns (uint256);
    function minBlocksBetweenSweeps() external view returns (uint256);
    function setMaxSweepWei(
        uint256 amount
    ) external;
    function setMinBlocksBetweenSweeps(
        uint256 blocks
    ) external;
    function setActivationThreshold(
        uint256 amount
    ) external;
    function contribute(
        address referrer,
        bytes32 tag
    ) external payable;
}

interface IGateSettings {
    function taxBps() external view returns (uint16);
    function taxBpsMax() external view returns (uint16);
    function setTokenTaxBps(
        uint16 bps
    ) external;
    function setHookMaxReferralBps(
        uint24 cap
    ) external;
    function MIN_BID_FOR_LISTING() external view returns (uint256);
    function KICKOFF_THRESHOLD() external view returns (uint256);
}

interface IGateBurner {
    function executeStep(
        uint256 minOut
    ) external;
    function remainingEth() external view returns (uint256);
    function totalEthBurned() external view returns (uint256);
    function totalTokensBurned() external view returns (uint256);
}

interface IGateTokenSupply {
    function totalSupply() external view returns (uint256);
}

interface IGateFeeEscrow {
    function availableFees(
        address feeOwner,
        address token
    ) external view returns (uint256);
}

interface ILiveGateTitle {
    function kickoff() external;
    function bid() external payable;
    function settle() external;
    function withdrawProceeds(
        address recipient
    ) external;
    function KICKOFF_THRESHOLD() external view returns (uint256);
    function endsAt() external view returns (uint64);
    function settled() external view returns (bool);
    function payoutRecipient() external view returns (address);
    function pendingProceeds(
        address recipient
    ) external view returns (uint256);
}

interface IGateSkimSettings {
    function skimConfig(
        bytes32 pool
    ) external view returns (uint24, uint16, uint24, uint24, address, address, address, address);
}

interface ILiveVaultBurnPool {
    error NotReturnAuctionModule();

    function sweep() external returns (uint256);
}

/// @dev A bidder whose wallet initially declines unsolicited ETH but can accept its own pull refund.
contract PullRefundBidder {
    ILiveReturnAuction private immutable auction;
    bool private accepting;
    uint256 public pendingWhenPaid;

    constructor(
        ILiveReturnAuction auction_
    ) {
        auction = auction_;
    }

    function bid(
        uint16 punkId
    ) external payable {
        auction.placeBid{value: msg.value}(punkId);
    }

    function claim() external {
        accepting = true;
        auction.withdrawRefund();
    }

    receive() external payable {
        require(accepting, "use pull refund");
        pendingWhenPaid = auction.pendingRefund(address(this));
    }
}

/// @notice Funded acceptance checks against deployed runtime on an Ethereum fork.
/// @dev The fork changes only through normal contract calls, external actor funding, and time advancement.
contract PCEconomicGate is FlowBreakdown {
    uint256 private constant FORK_BLOCK = 26_579_154;
    uint256 private constant BASE_FEE = 0.35 gwei;
    uint256 private constant GAS_PRICE = 1 gwei;
    uint16 private constant PUNK = 5000;
    uint16 private constant SILENT_PUNK = 7777;
    uint256 private constant COST = 30 ether;
    uint256 private constant OPENING_LIVE_BID = 11.013_283_327_034_159_325 ether;

    ICryptoPunksMarket private constant MARKET = ICryptoPunksMarket(0xb47e3cd837dDF8e4c57F05d70Ab865de6e193BBB);
    ILivePatron private constant PATRON = ILivePatron(0xC8ED01ffd957f5a62b1526d58E309c8bf2BB4A4c);
    IPermanentCollection private constant COLLECTION = IPermanentCollection(0x59607d4d92a57EAa8544b2AdE7b014F8785AAf34);
    ILiveReturnAuction private constant AUCTION = ILiveReturnAuction(0x2ced1CA0BC7996c3dFB3D4E685d9d9E7405A7aCe);
    ILiveVault private constant VAULT = ILiveVault(0x3614692b8C8B22890D66a5DfcBc6F6eAdEdE036f);
    ILiveBidFunding private constant ADAPTER = ILiveBidFunding(0x8C72FBc2bB32e76aa54243F76745266a0F92CD01);
    ILiveVaultBurnPool private constant VAULT_BURN = ILiveVaultBurnPool(0xf5c3eC7e185d0a592264791D523496EA6e368753);
    address private constant BURNER = 0xf8a2D6F8c58626eE3BcDb4638F2a2f30Fe021242;
    address private constant ADMIN = 0xCB43078C32423F5348Cab5885911C3B5faE217F9;

    address private seller;
    address private secondSeller;
    address private finder;
    address private outsider;
    uint256 private contributions;
    uint256 private bids;
    uint256 private sellerPayments;
    uint256 private bidderRefunds;
    uint256 private keeperPayments;
    uint256 private meteredWei;
    uint256 private hammerWei;
    uint256 private hammerReturnedWei;
    uint256 private titlePayoutWei;
    uint256 private poolEthIn;
    address private constant POOL_MANAGER = 0x000000000004444c5dc75cB358380D2e3dE08A90;
    address private constant PROTOCOL_ADAPTER = 0xed3E9D3Bf693372060b7ce62aDB49650145b2ba9;
    IGateFeeEscrow private constant FEE_ESCROW = IGateFeeEscrow(0x7559689765aE86cBB38e68CD1294830CccB125F2);
    address private referrer;
    bytes32 private constant POOL_ID = 0xf860d8f4896aed6cc1c68d234ba728680902f0ae43a459fbee6f6baa8036f795;
    IGateSettings private constant TOKEN = IGateSettings(0x61C9d89fe1212F6b55fF888816A151463287B8ae);
    IGateSettings private constant POKER = IGateSettings(0xA96a11257890ED1C43C16c098E286e18e45E6258);
    ILiveGateTitle private constant TITLE = ILiveGateTitle(0xA7139153A88DA7C2E2304F5Ce39026676Ebf45fd);
    // One externally owned Punk per trait, ordered by carrier rarity using the sealed dataset.
    // Each selected Punk and canonical target is checked again on the pinned fork.
    bytes private constant COMPLETION_PUNKS =
        hex"209c01191d631e7c02f31170180113c0089a034b00741a0a0e13048a0a0023f3175a0d6d22a614f21ef00363114819420c2826c507b015f6234d1c7f0bc3025d07f11ded1a8b108704f711ee1fd8173d024c0a6103bf1809072f12460b4e0646064508e90f0c0fb30e951483136b02ae15a90e740da3066421fc0b1b0c7c1f8f13c1049f026d00ad0398000201530b4508a10887101a14580a3b0b7c01cc054e0f790ce01f230f1f113f0d21090f0a4f0d6e05d50bc1068f0c371f140e7a08300f120f9f0e651b6710dc1050004811230c3a145410e4001e126c00001153";
    IGateSkimSettings private constant HOOK = IGateSkimSettings(0x636c050296B5Cc528D8785169Bf8923716FCa9cc);

    function setUp() public {
        vm.createSelectFork(vm.envString("MAINNET_RPC_URL"), FORK_BLOCK);
        assertEq(block.chainid, 1);
        assertEq(block.number, FORK_BLOCK);
        assertEq(address(MARKET).codehash, 0xe2e7a7524a98ce629ee406c15c51a683e4167f0b74ea230566ddece7ae9d6f0b);
        assertEq(address(PATRON).codehash, 0xd3cfa5e7aca813bdfb45c0a541e218b1946d755e7b2ab7d8ed3ad7698c6fe311);
        assertEq(address(AUCTION).codehash, 0x152c2ff63ff8355f42ccb46bb5e9b3ab8aab7dad9bc695c7c9f75e4098c39240);
        assertEq(address(VAULT).codehash, 0x174e7cc5246212f434d29ec81427fc119d5ef039bd471a61bf9cffe5b4bf0dab);
        assertEq(COLLECTION.acquisitionCount(), 0);
        assertEq(PATRON.bidBalance(), OPENING_LIVE_BID);

        seller = makeAddr("seller");
        secondSeller = makeAddr("second seller");
        finder = makeAddr("finder");
        outsider = makeAddr("unrelated caller");
        referrer = makeAddr("referrer");
    }

    function _fund(
        uint256 amount
    ) private {
        address donor = makeAddr("donor");
        vm.deal(donor, amount);
        uint256 before = address(ADAPTER).balance;
        vm.prank(donor, donor);
        (bool funded,) = payable(address(ADAPTER)).call{value: amount}("");
        assertTrue(funded);
        contributions += address(ADAPTER).balance - before;
    }

    function _stream(
        uint256 amount
    ) private {
        vm.prank(outsider, outsider);
        uint256 forwarded = ADAPTER.streamForward();
        assertEq(forwarded, amount);
        meteredWei += forwarded;
    }

    function _primeBid() private {
        _fund(COST - OPENING_LIVE_BID);
        _stream(COST - OPENING_LIVE_BID);
        assertEq(PATRON.bidBalance(), COST);
        assertEq(address(PATRON).balance, COST);
    }

    function flowDir() internal pure override returns (string memory) {
        return "./asset-flow-receipts";
    }

    function flowInflows() internal view override returns (Item[] memory items) {
        items = new Item[](2);
        items[0] = Item("contributions", contributions);
        items[1] = Item("auction bids", bids);
    }

    function flowOutflows() internal view override returns (Item[] memory items) {
        items = new Item[](7);
        items[0] = Item("seller ETH withdrawn", sellerPayments);
        items[1] = Item("finder fees", finder.balance);
        items[2] = Item("bidder refunds", bidderRefunds);
        items[3] = Item("referrer ETH", referrer.balance);
        items[4] = Item("keeper ETH", keeperPayments);
        items[5] = Item("Title treasury proceeds", titlePayoutWei);
        items[6] = Item("V4 pool ETH received", poolEthIn);
    }

    function flowBuckets() internal view override returns (Bucket[] memory b) {
        b = new Bucket[](9);
        address escrow = AUCTION.escrow();
        uint256 marketClaims = MARKET.pendingWithdrawals(seller) + MARKET.pendingWithdrawals(secondSeller)
            + MARKET.pendingWithdrawals(escrow);
        b[0] = Bucket("Patron", address(PATRON).balance, true, PATRON.bidBalance(), false, 0);
        b[1] = Bucket("live bid adapter", address(ADAPTER).balance, false, 0, false, 0);
        b[2] = Bucket("market claims for scenario participants", marketClaims, false, 0, true, marketClaims);
        b[3] = Bucket("return auction", address(AUCTION).balance, false, 0, false, 0);
        b[4] = Bucket("return settlement escrow", escrow.balance, false, 0, true, 0);
        b[5] = Bucket("buyback burner", BURNER.balance, false, 0, false, 0);
        b[6] = Bucket("vault burn pool", address(VAULT_BURN).balance, false, 0, false, 0);
        b[7] = Bucket("Title auction", address(TITLE).balance, false, 0, false, 0);
        uint256 protocolCredit = FEE_ESCROW.availableFees(PROTOCOL_ADAPTER, address(0));
        b[8] = Bucket("protocol fee escrow credit", protocolCredit, false, 0, true, protocolCredit);
    }

    function flowFlows() internal view override returns (Flow[] memory flows) {
        flows = new Flow[](2);
        flows[0] = Flow("adapter to Patron", meteredWei, false, 0);
        flows[1] = Flow("hammer payment through market escrow", hammerWei, true, hammerReturnedWei);
    }

    function _start() private returns (Snap memory) {
        return flowBegin(GAS_PRICE, BASE_FEE, FORK_BLOCK);
    }

    /// @notice We buy eligible public listings at the current price as long as the price plus finder fee
    /// fits the live bid.
    function test_PublicRepriceUsesExecutionPriceWithinBidAndRejectsOverBudget() public {
        Snap memory start = _start();
        _primeBid();
        _transferToSeller(PUNK, seller);
        vm.prank(ADMIN, ADMIN);
        PATRON.addAllowedSeller(seller);
        vm.warp(PATRON.allowedSellerActiveAt(seller));
        uint8 trait = COLLECTION.canonicalTargetOf(PUNK);

        vm.prank(seller, seller);
        MARKET.offerPunkForSale(PUNK, 20 ether);
        (,,, uint256 quoted,) = MARKET.punksOfferedForSale(PUNK);
        assertEq(quoted, 20 ether);

        vm.prank(seller, seller);
        MARKET.offerPunkForSale(PUNK, COST);
        vm.expectRevert(abi.encodeWithSelector(ILivePatron.ListingExceedsBid.selector, COST + 0.01 ether, COST));
        vm.prank(finder, finder);
        PATRON.acceptListing(PUNK, trait);
        _assertUnchangedAcquisition(PUNK, seller);

        vm.prank(seller, seller);
        MARKET.offerPunkForSale(PUNK, 25 ether);
        vm.prank(finder, finder);
        PATRON.acceptListing(PUNK, trait);

        _assertOpen(PUNK, trait, seller, 25.25 ether, 1);
        assertEq(finder.balance, 0.01 ether);
        assertEq(PATRON.bidBalance(), 4.99 ether);
        assertEq(address(PATRON).balance, 4.99 ether);
        _withdrawSeller(seller, 25 ether);
        Fact[] memory facts = new Fact[](4);
        facts[0] = Fact("public_listing_paid_wei", sellerPayments);
        facts[1] = Fact("public_listing_finder_paid_wei", finder.balance);
        facts[2] = Fact("public_listing_remaining_wei", PATRON.bidBalance());
        facts[3] = Fact("public_listing_acquisitions", COLLECTION.acquisitionCount());
        flowReport("public_listing", start, facts);
    }

    function test_ExclusiveRepriceRejectsAboveQuoteThenAcquiresOnceAtFreshPrice() public {
        _start();
        _primeBid();
        _transferToSeller(PUNK, seller);
        uint8 trait = COLLECTION.canonicalTargetOf(PUNK);
        _exclusiveList(PUNK, seller, 20 ether);
        _exclusiveList(PUNK, seller, COST);

        vm.expectRevert(abi.encodeWithSelector(ILivePatron.ListingAboveExpected.selector, COST, 20 ether));
        vm.prank(finder, finder);
        PATRON.acceptBid(PUNK, trait, 20 ether);
        _assertUnchangedAcquisition(PUNK, seller);

        vm.prank(finder, finder);
        PATRON.acceptBid(PUNK, trait, COST);
        _assertOpen(PUNK, trait, seller, 30.3 ether, 1);
        vm.expectRevert();
        vm.prank(outsider, outsider);
        PATRON.acceptBid(PUNK, trait, COST);
        _assertOpen(PUNK, trait, seller, 30.3 ether, 1);
        assertEq(PATRON.bidBalance(), 0);
        assertEq(address(PATRON).balance, 0);
        assertEq(finder.balance, 0);
        _withdrawSeller(seller, COST);
    }

    function test_FundedReturnAndSilentSettlementReconcileCustodyAndClaims() public {
        Snap memory start = _start();
        _primeBid();
        uint8 trait = _acquireExclusive(PUNK, seller, COST);
        _assertOpen(PUNK, trait, seller, 30.3 ether, 1);
        _withdrawSeller(seller, COST);
        _assertAuctionCustodyGuards(PUNK);
        address returner = makeAddr("winner");
        address outbid = makeAddr("outbid bidder");
        PullRefundBidder wallet = new PullRefundBidder(AUCTION);
        vm.deal(outsider, 31 ether);
        vm.deal(outbid, 50 ether);
        vm.deal(returner, 100 ether);

        vm.prank(outsider, outsider);
        wallet.bid{value: 31 ether}(PUNK);
        vm.prank(outbid, outbid);
        AUCTION.placeBid{value: 50 ether}(PUNK);
        assertEq(AUCTION.pendingRefund(address(wallet)), 31 ether);
        assertEq(address(AUCTION).balance, 81 ether);
        vm.prank(returner, returner);
        AUCTION.placeBidWithReferral{value: 100 ether}(PUNK, referrer, bytes32(0));
        assertEq(outbid.balance, 50 ether);
        assertEq(AUCTION.pendingRefund(outbid), 0);
        assertEq(address(AUCTION).balance, 131 ether);
        bidderRefunds = outbid.balance;
        bids = address(AUCTION).balance + bidderRefunds;
        assertEq(bids, 181 ether);
        assertEq(AUCTION.highBidOf(PUNK), 100 ether);
        assertEq(AUCTION.highBidderOf(PUNK), returner);

        vm.expectRevert(abi.encodeWithSelector(ILiveReturnAuction.SaleLive.selector, PUNK));
        vm.prank(outsider, outsider);
        AUCTION.settle(PUNK);
        assertEq(address(AUCTION).balance, 131 ether);
        assertEq(MARKET.punkIndexToAddress(PUNK), address(AUCTION));

        vm.warp(AUCTION.endsAt(PUNK));
        address escrow = AUCTION.escrow();
        vm.expectEmit(true, true, true, true, address(MARKET));
        emit ICryptoPunksMarket.PunkBought(PUNK, 100 ether, escrow, address(AUCTION));
        vm.prank(outsider, outsider);
        AUCTION.settle(PUNK);

        assertEq(MARKET.punkIndexToAddress(PUNK), returner);
        assertEq(uint256(COLLECTION.custodyOf(PUNK)), uint256(IPermanentCollection.Custody.ReturnedToMarket));
        assertFalse(COLLECTION.isPending(trait));
        assertEq(COLLECTION.collectedCount(), 0);
        assertEq(MARKET.pendingWithdrawals(escrow), 0);
        assertEq(escrow.balance, 0);
        hammerWei = AUCTION.highBidOf(PUNK);
        hammerReturnedWei = address(ADAPTER).balance + BURNER.balance + address(VAULT_BURN).balance + referrer.balance;
        assertEq(hammerReturnedWei, hammerWei);
        assertEq(address(ADAPTER).balance, 19.5 ether);
        assertEq(BURNER.balance, 7.5 ether);
        assertEq(address(VAULT_BURN).balance, 69.5 ether);
        assertEq(referrer.balance, 3.5 ether);
        assertEq(outsider.balance, 0);
        assertEq(address(AUCTION).balance, 31 ether);

        vm.expectRevert(ILiveReturnAuction.NothingToWithdraw.selector);
        vm.prank(outsider, outsider);
        AUCTION.withdrawRefund();
        uint256 walletBefore = address(wallet).balance;
        wallet.claim();
        assertEq(address(wallet).balance - walletBefore, 31 ether, "wallet received exactly its refund");
        assertEq(wallet.pendingWhenPaid(), 0, "claim already cleared during payment");
        bidderRefunds += address(wallet).balance - walletBefore;
        assertEq(AUCTION.pendingRefund(address(wallet)), 0);
        assertEq(address(AUCTION).balance, 0);
        vm.expectRevert(ILiveReturnAuction.NothingToWithdraw.selector);
        wallet.claim();
        vm.expectRevert(abi.encodeWithSelector(ILiveReturnAuction.AlreadySettled.selector, PUNK));
        AUCTION.settle(PUNK);

        Fact[] memory facts = new Fact[](7);
        facts[0] = Fact("winning_punk_delivered", MARKET.punkIndexToAddress(PUNK) == returner ? 1 : 0);
        facts[1] = Fact("return_refunds_wei", bidderRefunds);
        facts[2] = Fact("return_to_adapter_wei", address(ADAPTER).balance);
        facts[3] = Fact("return_to_burner_wei", BURNER.balance);
        facts[4] = Fact("return_to_vault_burn_wei", address(VAULT_BURN).balance);
        facts[5] = Fact("return_to_referrer_wei", referrer.balance);
        facts[6] = Fact("settler_tip_wei", outsider.balance);
        flowReport("large_win", start, facts);
        _checkSilentSettlement(start);
    }

    function _checkSilentSettlement(
        Snap memory start
    ) private {
        vm.warp(block.timestamp + 7 days);
        vm.expectRevert(ILiveVaultBurnPool.NotReturnAuctionModule.selector);
        vm.prank(outsider, outsider);
        VAULT_BURN.sweep();
        assertEq(address(VAULT_BURN).balance, 69.5 ether);
        assertEq(BURNER.balance, 7.5 ether);

        _stream(19.5 ether);
        uint8 trait = _acquireExclusive(SILENT_PUNK, secondSeller, 10 ether);
        _assertOpen(SILENT_PUNK, trait, secondSeller, 10.1 ether, 2);
        _withdrawSeller(secondSeller, 10 ether);
        vm.warp(AUCTION.endsAt(SILENT_PUNK));
        vm.prank(outsider, outsider);
        AUCTION.settle(SILENT_PUNK);

        assertEq(MARKET.punkIndexToAddress(SILENT_PUNK), address(VAULT));
        assertTrue(VAULT.isLocked(SILENT_PUNK));
        assertEq(uint256(COLLECTION.custodyOf(SILENT_PUNK)), uint256(IPermanentCollection.Custody.Vaulted));
        assertEq(COLLECTION.collectedMask(), uint256(1) << trait);
        assertEq(VAULT.ownerOf(trait), secondSeller);
        assertEq(VAULT.lockedPunkCount(), 1);
        assertEq(address(VAULT_BURN).balance, 0);
        assertEq(BURNER.balance, 77 ether);
        assertEq(PATRON.bidBalance(), 9.5 ether);
        assertEq(address(PATRON).balance, 9.5 ether);
        assertEq(outsider.balance, 0);

        vm.prank(secondSeller, secondSeller);
        VAULT.transferFrom(secondSeller, outsider, trait);
        assertEq(VAULT.ownerOf(trait), outsider);
        _assertMarketTransferDenied(SILENT_PUNK, outsider);
        _assertMarketTransferDenied(SILENT_PUNK, VAULT.owner());
        assertEq(MARKET.punkIndexToAddress(SILENT_PUNK), address(VAULT));
        vm.expectRevert(ILivePatron.NoSurplus.selector);
        vm.prank(ADMIN, ADMIN);
        PATRON.skimSurplus();
        assertEq(address(PATRON).balance, 9.5 ether);

        Fact[] memory facts = new Fact[](4);
        facts[0] = Fact("silent_vaulted_punks", VAULT.lockedPunkCount());
        facts[1] = Fact("silent_collected_traits", COLLECTION.collectedCount());
        facts[2] = Fact("silent_burner_balance_wei", BURNER.balance);
        facts[3] = Fact("silent_vault_burn_balance_wei", address(VAULT_BURN).balance);
        flowReport("silent_settlement", start, facts);
    }

    function test_ContributionAndBurnStep() public {
        Snap memory start = _start();
        address donor = makeAddr("attributed donor");
        vm.deal(donor, 101 ether);
        vm.prank(donor, donor);
        ADAPTER.contribute{value: 100 ether}(referrer, bytes32(0));
        assertEq(address(ADAPTER).balance, 95 ether);
        assertEq(referrer.balance, 5 ether);
        assertEq(donor.balance, 1 ether);
        contributions = address(ADAPTER).balance + referrer.balance;
        Fact[] memory contribution = new Fact[](2);
        contribution[0] = Fact("contribution_referrer_paid_wei", referrer.balance);
        contribution[1] = Fact("contribution_adapter_credit_wei", address(ADAPTER).balance);
        flowReport("contribution", start, contribution);

        vm.prank(donor, donor);
        (bool paid,) = BURNER.call{value: 1 ether}("");
        assertTrue(paid);
        contributions += 1 ether;
        uint256 openingPool = POOL_MANAGER.balance;
        uint256 openingSupply = IGateTokenSupply(address(TOKEN)).totalSupply();
        uint256 openingPatron = address(PATRON).balance;
        IGateBurner burner = IGateBurner(BURNER);
        vm.prank(outsider, outsider);
        burner.executeStep(1);
        keeperPayments = outsider.balance;
        poolEthIn = POOL_MANAGER.balance - openingPool;
        meteredWei += address(PATRON).balance - openingPatron;
        uint256 destroyed = openingSupply - IGateTokenSupply(address(TOKEN)).totalSupply();
        assertGt(destroyed, 0);
        assertEq(destroyed, burner.totalTokensBurned());
        assertEq(BURNER.balance, burner.remainingEth());
        assertEq(BURNER.balance + burner.totalEthBurned() + keeperPayments, 1 ether);
        assertLe(keeperPayments, 0.005 ether);
        Fact[] memory facts = new Fact[](4);
        facts[0] = Fact("burn_supply_decrease_wei", destroyed);
        facts[1] = Fact("burn_supply_error_wei", destroyed - burner.totalTokensBurned());
        facts[2] = Fact("burn_step_reward_wei", keeperPayments);
        facts[3] = Fact("burn_step_spent_wei", burner.totalEthBurned());
        flowReport("burn_step", start, facts);
    }

    function test_ThresholdMeasuresLatestExclusiveEvenAfterPublicListing() public {
        Snap memory start = _start();
        _primeBid();
        _acquireExclusive(PUNK, seller, 10 ether);
        _withdrawSeller(seller, 10 ether);

        _transferToSeller(SILENT_PUNK, secondSeller);
        vm.prank(ADMIN, ADMIN);
        PATRON.addAllowedSeller(secondSeller);
        vm.warp(PATRON.allowedSellerActiveAt(secondSeller));
        uint8 trait = COLLECTION.canonicalTargetOf(SILENT_PUNK);
        vm.prank(secondSeller, secondSeller);
        MARKET.offerPunkForSale(SILENT_PUNK, 10 ether);
        vm.prank(finder, finder);
        PATRON.acceptListing(SILENT_PUNK, trait);
        _withdrawSeller(secondSeller, 10 ether);

        vm.prank(outsider, outsider);
        ADAPTER.sweep();
        assertEq(COLLECTION.acquisitionCount(), 2);
        assertEq(ADAPTER.lastSyncedAcquisitionCount(), 2, "sweep processed the new acquisition history");
        uint256 actual = ADAPTER.activationThreshold();
        uint256 expected = 7.5 ether;
        uint256 difference = actual > expected ? actual - expected : expected - actual;

        Fact[] memory facts = new Fact[](3);
        facts[0] = Fact("activation_threshold_expected_wei", expected);
        facts[1] = Fact("activation_threshold_actual_wei", actual);
        facts[2] = Fact("activation_threshold_error_wei", difference);
        flowReport("threshold_tracking", start, facts);
    }

    function test_Quiet() public {
        _measureFunding("quiet", GAS_PRICE, BASE_FEE);
    }

    function test_GasSpike() public {
        _measureFunding("gas_spike", 100 gwei, 99 gwei);
    }

    function _measureFunding(
        string memory regime,
        uint256 gasPrice,
        uint256 baseFee
    ) private {
        Snap memory start = flowBegin(gasPrice, baseFee, FORK_BLOCK);
        _primeBid();
        _fund(3 ether);
        uint256 gasBefore = gasleft();
        vm.prank(outsider, outsider);
        uint256 forwarded = ADAPTER.sweep();
        uint256 callGas = gasBefore - gasleft();
        meteredWei += forwarded;
        keeperPayments = outsider.balance;
        assertEq(forwarded, 1.99 ether);
        assertEq(keeperPayments, 0.01 ether);
        assertEq(address(ADAPTER).balance, 1 ether);

        (uint24 skim, uint16 bidShare, uint24 referralCap, uint24 lpFee,,,,) = HOOK.skimConfig(POOL_ID);
        Fact[] memory facts = new Fact[](16);
        facts[0] = Fact("adapter_max_sweep_wei", ADAPTER.maxSweepWei());
        facts[1] = Fact("adapter_min_blocks", ADAPTER.minBlocksBetweenSweeps());
        facts[2] = Fact("venue_tax_bps", TOKEN.taxBps());
        facts[3] = Fact("venue_tax_max_bps", TOKEN.taxBpsMax());
        facts[4] = Fact("finder_cap_bps", PATRON.finderFeeCapBps());
        facts[5] = Fact("finder_cap_wei", PATRON.finderFeeFixedCap());
        facts[6] = Fact("public_listing_min_bid_wei", IGateSettings(address(PATRON)).MIN_BID_FOR_LISTING());
        facts[7] = Fact("title_kickoff_traits", TITLE.KICKOFF_THRESHOLD());
        facts[8] = Fact("collected_traits", COLLECTION.collectedCount());
        facts[9] = Fact("keeper_reward_wei", keeperPayments);
        facts[10] = Fact("keeper_call_gas", callGas);
        facts[11] = Fact("keeper_call_cost_wei", callGas * gasPrice);
        facts[12] = Fact("baseline_skim_milli_bps", skim);
        facts[13] = Fact("bid_share_bps", bidShare);
        facts[14] = Fact("referral_cap_milli_bps", referralCap);
        facts[15] = Fact("lp_fee_ppm", lpFee);
        flowReport(regime, start, facts);
    }

    function test_MaximumThenIdle() public {
        Snap memory start = _start();
        _primeBid();
        vm.startPrank(ADMIN, ADMIN);
        ADAPTER.setActivationThreshold(0);
        ADAPTER.setMaxSweepWei(5 ether);
        ADAPTER.setMinBlocksBetweenSweeps(7200);
        POKER.setTokenTaxBps(2000);
        POKER.setHookMaxReferralBps(1000);
        vm.stopPrank();
        _fund(8 ether);
        _stream(5 ether);
        assertEq(ADAPTER.streamForward(), 0, "same-block stream waits");
        assertEq(address(ADAPTER).balance, 3 ether);
        (,, uint24 referralCap,,,,,) = HOOK.skimConfig(POOL_ID);

        Fact[] memory maximum = new Fact[](4);
        maximum[0] = Fact("maximum_sweep_wei", ADAPTER.maxSweepWei());
        maximum[1] = Fact("maximum_delay_blocks", ADAPTER.minBlocksBetweenSweeps());
        maximum[2] = Fact("maximum_tax_bps", TOKEN.taxBps());
        maximum[3] = Fact("maximum_referral_cap_milli_bps", referralCap);
        flowReport("maximum", start, maximum);

        vm.roll(block.number + 7200);
        vm.warp(block.timestamp + 1 days);
        assertEq(address(ADAPTER).balance, 3 ether, "idle balance awaits a caller");
        _stream(3 ether);
        Fact[] memory idle = new Fact[](2);
        idle[0] = Fact("idle_resumed_wei", 3 ether);
        idle[1] = Fact("idle_final_buffer_wei", address(ADAPTER).balance);
        flowReport("max_then_idle", start, idle);
    }

    function test_ZeroDemand() public {
        Snap memory start = _start();
        vm.roll(block.number + 7200);
        vm.warp(block.timestamp + 1 days);
        assertEq(PATRON.bidBalance(), OPENING_LIVE_BID);
        assertEq(address(AUCTION).balance, 0);
        Fact[] memory facts = new Fact[](2);
        facts[0] = Fact("zero_demand_activity", COLLECTION.acquisitionCount() + contributions + bids);
        facts[1] = Fact("zero_demand_patron_wei", address(PATRON).balance);
        flowReport("zero_demand", start, facts);
    }

    function test_WindDownAndTitleThroughTheRealMarket() public {
        Snap memory start = _start();
        _primeBid();
        bytes memory punks = COMPLETION_PUNKS;
        uint256 fundedPrice = 0.1 ether;

        for (uint256 i = 0; i < 111; ++i) {
            _acquireExclusive(_completionPunk(punks, i), seller, fundedPrice);
        }
        assertEq(COLLECTION.acquisitionCount(), 111);
        assertEq(COLLECTION.collectedCount(), 0);
        _withdrawSeller(seller, 11.1 ether);
        vm.warp(AUCTION.endsAt(_completionPunk(punks, 0)));

        for (uint256 i = 0; i < 111; ++i) {
            uint16 punk = _completionPunk(punks, i);
            vm.prank(outsider, outsider);
            AUCTION.settle(punk);
            assertEq(MARKET.punkIndexToAddress(punk), address(VAULT));
            if (i == 21) {
                assertEq(COLLECTION.collectedCount(), 22);
                vm.prank(outsider, outsider);
                TITLE.kickoff();
            }
        }
        assertTrue(COLLECTION.isComplete());
        assertEq(COLLECTION.collectedCount(), 111);
        assertEq(COLLECTION.pendingMask(), 0);
        assertEq(VAULT.lockedPunkCount(), 111);
        for (uint256 trait = 0; trait < 111; ++trait) {
            assertEq(VAULT.ownerOf(trait), seller);
        }
        _measureTitle(start);

        uint16 unusedPunk = PUNK;
        _transferToSeller(unusedPunk, secondSeller);
        _exclusiveList(unusedPunk, secondSeller, 1 ether);
        vm.expectRevert();
        COLLECTION.canonicalTargetOf(unusedPunk);
        vm.expectRevert();
        vm.prank(finder, finder);
        PATRON.acceptBid(unusedPunk, 110, 1 ether);
        assertEq(MARKET.punkIndexToAddress(unusedPunk), secondSeller);
        assertEq(MARKET.pendingWithdrawals(secondSeller), 0);
        assertEq(PATRON.bidBalance(), 18.9 ether);

        uint256 taxBeforeOwnerAction = TOKEN.taxBps();
        vm.prank(ADMIN, ADMIN);
        POKER.setTokenTaxBps(0);
        assertEq(taxBeforeOwnerAction, 1500);
        _fund(1 ether);
        _stream(1 ether);
        assertEq(address(PATRON).balance, 19.9 ether);
        vm.expectRevert(ILivePatron.NoSurplus.selector);
        vm.prank(ADMIN, ADMIN);
        PATRON.skimSurplus();
        _assertMarketTransferDenied(_completionPunk(punks, 0), VAULT.owner());
        assertEq(COLLECTION.acquisitionCount(), 111);

        Fact[] memory facts = new Fact[](5);
        facts[0] = Fact("collected_traits", COLLECTION.collectedCount());
        facts[1] = Fact("wind_down_retained_patron_wei", address(PATRON).balance);
        facts[2] = Fact("venue_tax_wind_down_bps", TOKEN.taxBps());
        facts[3] = Fact("venue_tax_before_owner_action_bps", taxBeforeOwnerAction);
        facts[4] = Fact("wind_down_vaulted_punks", VAULT.lockedPunkCount());
        flowReport("wind_down", start, facts);
    }

    function _completionPunk(
        bytes memory punks,
        uint256 index
    ) private pure returns (uint16) {
        return (uint16(uint8(punks[index * 2])) << 8) | uint16(uint8(punks[index * 2 + 1]));
    }

    function _measureTitle(
        Snap memory start
    ) private {
        address initialOwner = VAULT.ownerOf(111);
        assertEq(initialOwner, address(TITLE));
        vm.warp(TITLE.endsAt());
        vm.prank(outsider, outsider);
        TITLE.settle();
        assertFalse(TITLE.settled());
        assertEq(TITLE.endsAt(), block.timestamp + 24 hours);
        assertEq(address(TITLE).balance, 0);
        assertEq(VAULT.ownerOf(111), initialOwner);

        address firstBidder = makeAddr("first Title bidder");
        address winner = makeAddr("Title winner");
        vm.deal(firstBidder, 8 ether);
        vm.deal(winner, 10 ether);
        vm.prank(firstBidder, firstBidder);
        TITLE.bid{value: 8 ether}();
        vm.prank(winner, winner);
        TITLE.bid{value: 10 ether}();
        assertEq(address(TITLE).balance, 10 ether);
        assertEq(firstBidder.balance, 8 ether);
        bidderRefunds = firstBidder.balance;
        bids = address(TITLE).balance + bidderRefunds;

        vm.warp(TITLE.endsAt());
        vm.prank(outsider, outsider);
        TITLE.settle();
        assertTrue(TITLE.settled());
        assertEq(VAULT.ownerOf(111), winner);
        _assertMarketTransferDenied(_completionPunk(COMPLETION_PUNKS, 0), winner);
        address recipient = TITLE.payoutRecipient();
        assertEq(TITLE.pendingProceeds(recipient), 10 ether);
        uint256 before = recipient.balance;
        vm.prank(outsider, outsider);
        TITLE.withdrawProceeds(recipient);
        titlePayoutWei = recipient.balance - before;
        assertEq(titlePayoutWei, 10 ether);
        assertEq(TITLE.pendingProceeds(recipient), 0);
        assertEq(address(TITLE).balance, 0);

        Fact[] memory facts = new Fact[](3);
        facts[0] = Fact("title_treasury_paid_wei", titlePayoutWei);
        facts[1] = Fact("title_refunded_wei", bidderRefunds);
        facts[2] = Fact("title_winner_received", VAULT.ownerOf(111) == winner ? 1 : 0);
        flowReport("title", start, facts);
    }

    function _assertAuctionCustodyGuards(
        uint16 punkId
    ) private {
        _assertMarketTransferDenied(punkId, outsider);
        _assertMarketTransferDenied(punkId, ADMIN);
        ILiveSettlementEscrow escrow = ILiveSettlementEscrow(AUCTION.escrow());
        vm.expectRevert(ILiveSettlementEscrow.NotModule.selector);
        vm.prank(outsider, outsider);
        escrow.listForSettlement(punkId, 30.3 ether);
        vm.expectRevert(ILiveSettlementEscrow.NotModule.selector);
        vm.prank(ADMIN, ADMIN);
        escrow.sweepProceeds();
    }

    function _assertMarketTransferDenied(
        uint16 punkId,
        address caller
    ) private {
        vm.expectRevert();
        vm.prank(caller, caller);
        MARKET.transferPunk(caller, punkId);
    }

    function _acquireExclusive(
        uint16 punkId,
        address seller_,
        uint256 cost
    ) private returns (uint8 trait) {
        _transferToSeller(punkId, seller_);
        _exclusiveList(punkId, seller_, cost);
        trait = COLLECTION.canonicalTargetOf(punkId);
        vm.prank(finder, finder);
        PATRON.acceptBid(punkId, trait, cost);
    }

    function _transferToSeller(
        uint16 punkId,
        address seller_
    ) private {
        address holder = MARKET.punkIndexToAddress(punkId);
        assertTrue(holder != address(0) && holder.code.length == 0, "expected an external Punk holder at the fork");
        vm.prank(holder, holder);
        MARKET.transferPunk(seller_, punkId);
    }

    function _exclusiveList(
        uint16 punkId,
        address seller_,
        uint256 cost
    ) private {
        vm.prank(seller_, seller_);
        MARKET.offerPunkForSaleToAddress(punkId, cost, address(PATRON));
    }

    function _assertUnchangedAcquisition(
        uint16 punkId,
        address seller_
    ) private view {
        assertEq(MARKET.punkIndexToAddress(punkId), seller_);
        assertEq(MARKET.pendingWithdrawals(seller_), 0);
        assertEq(COLLECTION.acquisitionCount(), 0);
        assertEq(address(AUCTION).balance, 0);
        assertEq(PATRON.bidBalance(), COST);
        assertEq(address(PATRON).balance, COST);
        assertEq(finder.balance, 0);
    }

    function _assertOpen(
        uint16 punkId,
        uint8 trait,
        address seller_,
        uint256 reserve,
        uint256 count
    ) private view {
        assertEq(MARKET.punkIndexToAddress(punkId), address(AUCTION));
        (bool offered,,,,) = MARKET.punksOfferedForSale(punkId);
        assertFalse(offered);
        assertEq(uint256(COLLECTION.custodyOf(punkId)), uint256(IPermanentCollection.Custody.InReturnAuction));
        assertEq(COLLECTION.acquisitionCount(), count);
        assertEq(COLLECTION.originalSellerOf(punkId), seller_);
        assertEq(COLLECTION.pendingTraitCount(trait), 1);
        assertEq(AUCTION.reserveOf(punkId), reserve);
    }

    function _withdrawSeller(
        address seller_,
        uint256 amount
    ) private {
        assertEq(MARKET.pendingWithdrawals(seller_), amount);
        uint256 before = seller_.balance;
        vm.prank(seller_, seller_);
        MARKET.withdraw();
        assertEq(seller_.balance - before, amount);
        sellerPayments += seller_.balance - before;
        assertEq(MARKET.pendingWithdrawals(seller_), 0);
    }
}
