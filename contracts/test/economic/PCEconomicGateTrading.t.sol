// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {FlowBreakdown} from "../utils/FlowBreakdown.sol";

struct GatePoolKey {
    address currency0;
    address currency1;
    uint24 fee;
    int24 tickSpacing;
    address hooks;
}

struct GateSwapParams {
    bool zeroForOne;
    int256 amountSpecified;
    uint160 sqrtPriceLimitX96;
}

struct GateAttribution {
    bytes32 sourceId;
    address referrer;
    bytes16 campaignId;
    uint24 referralBps;
}

struct GateExtensionData {
    GateAttribution attribution;
    bytes extensionPayload;
}

struct GateHookData {
    bytes mevModuleSwapData;
    bytes poolExtensionSwapData;
}

interface IGatePoolManager {
    function unlock(
        bytes calldata data
    ) external returns (bytes memory);
    function swap(
        GatePoolKey calldata key,
        GateSwapParams calldata params,
        bytes calldata data
    ) external returns (int256);
    function take(
        address currency,
        address to,
        uint256 amount
    ) external;
    function settle() external payable returns (uint256);
}

interface IGateTradingToken {
    function balanceOf(
        address owner
    ) external view returns (uint256);
}

interface IGateTradeFeeEscrow {
    function availableFees(
        address feeOwner,
        address token
    ) external view returns (uint256);
}

interface IGateTradeReferral {
    function balances(
        address referrer
    ) external view returns (uint256);
    function claimFor(
        address referrer
    ) external;
}

interface IGateLpLocker {
    function collectRewards(
        address token
    ) external;
    function keeperRewardBps() external view returns (uint256);
}

interface IGateFeeAutoSwapper {
    function endRecipient() external view returns (address);
    function flushPaired() external returns (uint256);
}

contract GateCanonicalBuyer {
    uint160 private constant MIN_SQRT_PRICE_PLUS_ONE = 4_295_128_740;

    IGatePoolManager private immutable manager;

    constructor(
        IGatePoolManager manager_
    ) {
        manager = manager_;
    }

    function buy(
        GatePoolKey calldata key,
        bytes calldata hookData
    ) external payable returns (uint256) {
        return abi.decode(manager.unlock(abi.encode(key, hookData, msg.sender, msg.value)), (uint256));
    }

    function unlockCallback(
        bytes calldata data
    ) external returns (bytes memory) {
        require(msg.sender == address(manager), "PoolManager required");
        (GatePoolKey memory key, bytes memory hookData, address buyer, uint256 supplied) =
            abi.decode(data, (GatePoolKey, bytes, address, uint256));
        GateSwapParams memory params = GateSwapParams({
            zeroForOne: true, amountSpecified: -int256(supplied), sqrtPriceLimitX96: MIN_SQRT_PRICE_PLUS_ONE
        });
        int256 balanceDelta = manager.swap(key, params, hookData);
        int128 nativeDelta = int128(balanceDelta >> 128);
        int128 tokenDelta = int128(balanceDelta);
        require(nativeDelta < 0 && tokenDelta > 0, "unexpected balance delta");
        require(uint256(-int256(nativeDelta)) == supplied, "swap must fill exact input");
        uint256 output = uint256(uint128(tokenDelta));
        require(manager.settle{value: supplied}() == supplied, "incomplete ETH payment");
        manager.take(key.currency1, buyer, output);
        return abi.encode(output);
    }
}

contract PCEconomicGateTrading is FlowBreakdown {
    uint256 private constant FORK_BLOCK = 26_579_154;
    uint256 private constant INPUT = 1 ether;
    bytes32 private constant POOL_ID = 0xf860d8f4896aed6cc1c68d234ba728680902f0ae43a459fbee6f6baa8036f795;
    IGatePoolManager private constant MANAGER = IGatePoolManager(0x000000000004444c5dc75cB358380D2e3dE08A90);
    address private constant HOOK = 0x636c050296B5Cc528D8785169Bf8923716FCa9cc;
    IGateTradingToken private constant TOKEN = IGateTradingToken(0x61C9d89fe1212F6b55fF888816A151463287B8ae);
    address private constant BID_ADAPTER = 0x8C72FBc2bB32e76aa54243F76745266a0F92CD01;
    address private constant PROTOCOL_ADAPTER = 0xed3E9D3Bf693372060b7ce62aDB49650145b2ba9;
    IGateTradeFeeEscrow private constant FEE_ESCROW = IGateTradeFeeEscrow(0x7559689765aE86cBB38e68CD1294830CccB125F2);
    IGateTradeReferral private constant REFERRAL = IGateTradeReferral(0xB03Cbd862F47059e928C113182814c676eA29d4c);
    IGateLpLocker private constant LOCKER = IGateLpLocker(0x866ea3Dc2bf7A3e77374619cf50EB697FA766aab);
    IGateFeeAutoSwapper private constant FEE_SWAPPER = IGateFeeAutoSwapper(0xeBD9B74A4c26C6E54e83C84CB247c069eC42A961);
    uint256 private constant FLUSH_REWARD_CAP = 0.01 ether;

    address private trader;
    address private referrer;
    uint256 private openingPoolBalance;
    uint256 private unrelatedFeeEscrowBalance;
    uint256 private unrelatedReferralBalance;
    uint256 private paidBid;
    uint256 private paidProtocol;
    uint256 private paidReferral;
    address private lpKeeper;
    uint256 private openingKeeperBalance;
    uint256 private poolBalanceAtCollection;
    uint256 private lpPairedCollected;
    uint256 private lpPairedForwarded;

    function test_CanonicalTradeRoutesExactCurrentFeesAndPaysReferral() public {
        vm.createSelectFork(vm.envString("MAINNET_RPC_URL"), FORK_BLOCK);
        assertEq(block.chainid, 1);
        assertEq(block.number, FORK_BLOCK);
        assertEq(address(MANAGER).codehash, 0x785f1014552b7ce7d5fb7d0c970ca60edee94fd00425d7ca21609acac7ce1293);
        assertEq(HOOK.codehash, 0x142f7451c01b8d2ba44dd63792f76fa349ad03434ebfa4046aef0d8ff015c4df);
        GatePoolKey memory key = GatePoolKey(address(0), address(TOKEN), 0x800000, 200, HOOK);
        assertEq(keccak256(abi.encode(key)), POOL_ID);
        GateCanonicalBuyer router = new GateCanonicalBuyer(MANAGER);
        trader = makeAddr("canonical trade buyer");
        referrer = makeAddr("canonical trade referrer");
        vm.deal(trader, INPUT);
        vm.deal(referrer, 0);
        openingPoolBalance = address(MANAGER).balance;
        uint256 openingBid = BID_ADAPTER.balance;
        uint256 openingProtocol = FEE_ESCROW.availableFees(PROTOCOL_ADAPTER, address(0));
        assertEq(openingBid, 0, "isolate the current trade from pre-swap bid streaming");
        assertEq(_lpPairedCredit(), 0, "no opening paired fee claim");
        assertEq(REFERRAL.balances(referrer), 0);
        unrelatedFeeEscrowBalance = address(FEE_ESCROW).balance - openingProtocol;
        unrelatedReferralBalance = address(REFERRAL).balance;
        uint256 openingTokenBalance = TOKEN.balanceOf(trader);
        uint256 openingRouterBalance = address(router).balance;
        Snap memory start = flowBegin(1 gwei, 0.35 gwei, FORK_BLOCK);

        bytes memory extensionData =
            abi.encode(GateExtensionData(GateAttribution(bytes32("fork"), referrer, bytes16(0), 250), ""));
        bytes memory hookData = abi.encode(GateHookData("", extensionData));
        vm.prank(trader, trader);
        uint256 output = router.buy{value: INPUT}(key, hookData);
        assertEq(address(router).balance, openingRouterBalance, "the router retains none of the order input");
        assertEq(trader.balance, 0);
        assertEq(TOKEN.balanceOf(trader) - openingTokenBalance, output);
        // Deployed V4Quoter at the pinned block on the same exact-input pool.
        assertEq(output, 18_564_821_908_292_304_487_785_902);
        assertEq(address(MANAGER).balance - openingPoolBalance, 0.94 ether);

        paidBid = BID_ADAPTER.balance - openingBid;
        paidProtocol = FEE_ESCROW.availableFees(PROTOCOL_ADAPTER, address(0)) - openingProtocol;
        paidReferral = REFERRAL.balances(referrer);
        assertEq(paidBid, 0.049_998 ether);
        assertEq(paidProtocol, 0.007_502 ether);
        assertEq(paidReferral, 0.0025 ether);
        assertEq(address(FEE_ESCROW).balance - unrelatedFeeEscrowBalance, openingProtocol + paidProtocol);
        assertEq(address(REFERRAL).balance - unrelatedReferralBalance, paidReferral);
        vm.prank(referrer, referrer);
        REFERRAL.claimFor(referrer);
        assertEq(REFERRAL.balances(referrer), 0);
        assertEq(address(REFERRAL).balance, unrelatedReferralBalance);
        assertEq(referrer.balance, paidReferral);

        Fact[] memory facts = new Fact[](5);
        facts[0] = Fact("trade_bid_wei", paidBid);
        facts[1] = Fact("trade_protocol_wei", paidProtocol);
        facts[2] = Fact("trade_referral_wei", referrer.balance);
        facts[3] = Fact("trade_token_out_wei", TOKEN.balanceOf(trader) - openingTokenBalance);
        facts[4] = Fact("trade_pool_input_wei", address(MANAGER).balance - openingPoolBalance);
        flowReport("canonical_trade", start, facts);
        _checkPairedLpFees();
    }

    function _checkPairedLpFees() private {
        assertEq(address(LOCKER).codehash, 0x54e82f3edd87518e5eb4c6676c79d5b4f1ff2484920376dd7140074cdcc39103);
        assertEq(address(FEE_SWAPPER).codehash, 0x8ccc1ba6330bb89c621205df4193ce2c1c8a149c41846a2f9f0295d15289b552);
        assertEq(LOCKER.keeperRewardBps(), 0, "live collection reward");
        assertEq(FEE_SWAPPER.endRecipient(), BID_ADAPTER);
        lpKeeper = makeAddr("paired LP keeper");
        openingKeeperBalance = lpKeeper.balance;
        poolBalanceAtCollection = address(MANAGER).balance;
        uint256 openingBid = BID_ADAPTER.balance;
        uint256 openingEscrow = address(FEE_ESCROW).balance;
        uint256 openingCredit = _lpPairedCredit();
        uint256 openingSwapper = address(FEE_SWAPPER).balance;
        Snap memory start = flowBegin(1 gwei, 0.35 gwei, FORK_BLOCK);

        vm.prank(lpKeeper, lpKeeper);
        LOCKER.collectRewards(address(TOKEN));
        uint256 collectReward = lpKeeper.balance - openingKeeperBalance;
        assertEq(collectReward, 0);
        uint256 gross = _lpPairedCredit();
        lpPairedCollected = gross - openingCredit;
        assertGt(lpPairedCollected, 0, "paired LP fees realized");
        assertEq(address(FEE_ESCROW).balance - openingEscrow, lpPairedCollected);
        assertEq(poolBalanceAtCollection - address(MANAGER).balance, lpPairedCollected);

        vm.prank(lpKeeper, lpKeeper);
        assertEq(FEE_SWAPPER.flushPaired(), gross);
        lpPairedForwarded = BID_ADAPTER.balance - openingBid;
        uint256 flushReward = lpKeeper.balance - openingKeeperBalance - collectReward;
        uint256 expectedReward = gross / 200;
        if (expectedReward > FLUSH_REWARD_CAP) expectedReward = FLUSH_REWARD_CAP;
        assertEq(flushReward, expectedReward);
        assertEq(lpPairedForwarded + flushReward, gross);
        assertEq(_lpPairedCredit(), 0);
        assertEq(address(FEE_SWAPPER).balance, openingSwapper);
        assertEq(address(FEE_ESCROW).balance, openingEscrow - openingCredit);

        Fact[] memory facts = new Fact[](6);
        facts[0] = Fact("lp_paired_gross_wei", gross);
        facts[1] = Fact("lp_paired_to_bid_wei", lpPairedForwarded);
        facts[2] = Fact("lp_paired_flush_reward_wei", flushReward);
        facts[3] = Fact("lp_paired_collect_reward_wei", collectReward);
        facts[4] = Fact("lp_paired_remaining_credit_wei", _lpPairedCredit());
        facts[5] = Fact("lp_paired_accounting_error_wei", gross - lpPairedForwarded - flushReward);
        flowReport("lp_paired", start, facts);
    }

    function _lpPairedCredit() private view returns (uint256) {
        return FEE_ESCROW.availableFees(address(FEE_SWAPPER), address(0));
    }

    function flowInflows() internal view override returns (Item[] memory items) {
        items = new Item[](1);
        if (lpKeeper == address(0)) {
            items[0] = Item("ETH from canonical buyer", INPUT - trader.balance);
        } else {
            items[0] = Item("locked LP ETH realized from V4", poolBalanceAtCollection - address(MANAGER).balance);
        }
    }

    function flowOutflows() internal view override returns (Item[] memory items) {
        if (lpKeeper != address(0)) {
            items = new Item[](1);
            items[0] = Item("ETH paid to paired LP keeper", lpKeeper.balance - openingKeeperBalance);
            return items;
        }
        items = new Item[](2);
        items[0] = Item("ETH retained by V4 PoolManager", address(MANAGER).balance - openingPoolBalance);
        items[1] = Item("ETH claimed by referrer", referrer.balance);
    }

    function flowBuckets() internal view override returns (Bucket[] memory buckets) {
        buckets = new Bucket[](4);
        uint256 protocolCredit = FEE_ESCROW.availableFees(PROTOCOL_ADAPTER, address(0));
        uint256 referralCredit = REFERRAL.balances(referrer);
        uint256 lpPairedCredit = _lpPairedCredit();
        buckets[0] = Bucket("live bid adapter", BID_ADAPTER.balance, false, 0, false, 0);
        buckets[1] = Bucket(
            "protocol fees held in escrow",
            address(FEE_ESCROW).balance - unrelatedFeeEscrowBalance - lpPairedCredit,
            true,
            protocolCredit,
            true,
            protocolCredit
        );
        buckets[2] = Bucket(
            "referral ETH held",
            address(REFERRAL).balance - unrelatedReferralBalance,
            true,
            referralCredit,
            true,
            referralCredit
        );
        buckets[3] = Bucket("locked LP paired ETH credit", lpPairedCredit, false, 0, true, lpPairedCredit);
    }

    function flowFlows() internal view override returns (Flow[] memory flows) {
        if (lpKeeper != address(0)) {
            flows = new Flow[](2);
            flows[0] = Flow("locked LP ETH to escrow credit", lpPairedCollected, false, 0);
            flows[1] = Flow("swapper flush to live bid adapter", lpPairedForwarded, false, 0);
            return flows;
        }
        flows = new Flow[](3);
        flows[0] = Flow("hook to live bid adapter", paidBid, false, 0);
        flows[1] = Flow("hook to protocol credit", paidProtocol, false, 0);
        flows[2] = Flow("hook to referral credit and claim", paidReferral, true, referrer.balance);
    }

    function flowDir() internal pure override returns (string memory) {
        return "./asset-flow-receipts";
    }
}
