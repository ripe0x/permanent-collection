// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {FlowBreakdown} from "../utils/FlowBreakdown.sol";

interface IForkProtocolFeeAdapter {
    function controller() external view returns (address);
    function sweep() external;
}

interface IForkProtocolFeeController {
    function treasury() external view returns (address);
    function burnRouter() external view returns (address);
    function treasuryBps() external view returns (uint256);
    function burnBps() external view returns (uint256);
    function processNativeFees() external;
}

interface IForkPassThroughTreasury {
    error Paused();

    function owner() external view returns (address);
    function passThrough() external view returns (address);
    function paused() external view returns (bool);
    function setPaused(
        bool paused_
    ) external;
    function passThroughTokens(
        address[] calldata tokens
    ) external returns (uint256[] memory);
}

interface IForkSplitMain {
    function getETHBalance(
        address account
    ) external view returns (uint256);
    function getHash(
        address split
    ) external view returns (bytes32);
    function distributeETH(
        address split,
        address[] calldata accounts,
        uint32[] calldata percentAllocations,
        uint32 distributorFee,
        address distributorAddress
    ) external;
    function withdraw(
        address account,
        uint256 withdrawETH,
        address[] calldata tokens
    ) external;
}

interface IForkTreasurySwapper {
    function beneficiary() external view returns (address);
    function tokenToBeneficiary() external view returns (address);
}

contract PCEconomicGateTreasury is FlowBreakdown {
    uint256 private constant FORK_BLOCK = 26_579_154;
    uint256 private constant DEPOSIT = 1 ether;
    uint256 private constant TREASURY_SHARE = 0.8667 ether;
    uint256 private constant LAYER_SHARE = 0.1333 ether;
    IForkProtocolFeeAdapter private constant ADAPTER =
        IForkProtocolFeeAdapter(0xed3E9D3Bf693372060b7ce62aDB49650145b2ba9);
    IForkProtocolFeeController private constant CONTROLLER =
        IForkProtocolFeeController(0xd8C63401268744d430EbE0C18412211421498013);
    IForkPassThroughTreasury private constant TREASURY =
        IForkPassThroughTreasury(0x41c3BD8A36f8fE9Bb77900ca02400b32BB35A6A4);
    IForkSplitMain private constant SPLIT_MAIN = IForkSplitMain(0x2ed6c4B5dA6378c7897AC67Ba9e43102Feb694EE);
    address private constant SPLIT_WALLET = 0x7C66aB63B2767b4D28C7302D6965c725023239B5;
    address private constant BURN_ROUTER = 0x0EB22955E8904b8C5a4EC6f1D476f5b0C93854ca;
    address private constant SWAPPER = 0x6e256d7e71ADc3f1a13D7a6C70E2DD06744025A8;
    address private constant BENEFICIARY = 0xea194A186EBe76A84E2B2027f5f23F81939c05AD;
    address private constant USDC = 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48;

    address private payer;
    uint256 private initialBeneficiaryBalance;
    uint256 private unrelatedSplitMainHoldings;
    uint256 private controllerReceipt;
    uint256 private treasuryReceipt;
    uint256 private releaseAmount;
    uint256 private distributionAmount;

    function test_PausedTreasuryHoldsFundsAndResumesExactSplit() public {
        vm.createSelectFork(vm.envString("MAINNET_RPC_URL"), FORK_BLOCK);
        assertEq(block.chainid, 1);
        assertEq(block.number, FORK_BLOCK);
        _assertWiring();

        payer = makeAddr("protocol fee payer");
        address operator = makeAddr("treasury operator");
        vm.deal(payer, DEPOSIT);
        initialBeneficiaryBalance = BENEFICIARY.balance;
        uint256 openingTreasury = address(TREASURY).balance;
        uint256 openingBurn = BURN_ROUTER.balance;
        uint256 openingSwapper = SWAPPER.balance;
        uint256 openingDirectClaim = SPLIT_MAIN.getETHBalance(BENEFICIARY);
        uint256 openingSwapClaim = SPLIT_MAIN.getETHBalance(SWAPPER);
        assertEq(SPLIT_WALLET.balance, 0, "no opening ETH in split wallet at the fork");
        assertEq(SPLIT_MAIN.getETHBalance(SPLIT_WALLET), 0, "no opening split credit at the fork");
        unrelatedSplitMainHoldings = address(SPLIT_MAIN).balance - openingDirectClaim - openingSwapClaim;
        Snap memory start = flowBegin(1 gwei, 0.35 gwei, FORK_BLOCK);

        address owner = TREASURY.owner();
        assertGt(uint256(uint160(owner)), 0);
        bytes memory ownerCode = owner.code;
        assertTrue(
            ownerCode.length == 0 || (ownerCode.length == 23 && bytes3(ownerCode) == 0xef0100),
            "pause owner is an external account, including an EIP-7702 delegation"
        );
        assertFalse(TREASURY.paused());
        vm.prank(owner, owner);
        TREASURY.setPaused(true);
        assertTrue(TREASURY.paused());

        // Fund the actual adapter directly to isolate the treasury route from swap execution.
        vm.prank(payer, payer);
        (bool funded,) = payable(address(ADAPTER)).call{value: DEPOSIT}("");
        assertTrue(funded);
        vm.prank(operator, operator);
        ADAPTER.sweep();
        controllerReceipt = address(CONTROLLER).balance;
        assertEq(controllerReceipt, DEPOSIT);
        assertEq(address(ADAPTER).balance, 0);

        vm.prank(operator, operator);
        CONTROLLER.processNativeFees();
        treasuryReceipt = address(TREASURY).balance - openingTreasury;
        assertEq(treasuryReceipt, TREASURY_SHARE);
        assertEq(BURN_ROUTER.balance - openingBurn, LAYER_SHARE);
        assertEq(address(CONTROLLER).balance, 0);

        address[] memory nativeToken = new address[](1);
        vm.expectRevert(IForkPassThroughTreasury.Paused.selector);
        vm.prank(operator, operator);
        TREASURY.passThroughTokens(nativeToken);
        uint256 forwardedWhilePaused = SPLIT_WALLET.balance;
        assertEq(forwardedWhilePaused, 0);
        assertEq(address(TREASURY).balance, openingTreasury + TREASURY_SHARE);

        vm.prank(owner, owner);
        TREASURY.setPaused(false);
        assertFalse(TREASURY.paused());
        vm.prank(operator, operator);
        uint256[] memory forwarded = TREASURY.passThroughTokens(nativeToken);
        releaseAmount = SPLIT_WALLET.balance;
        assertEq(forwarded[0], releaseAmount);
        assertEq(releaseAmount, openingTreasury + TREASURY_SHARE);
        assertEq(address(TREASURY).balance, 0);

        _distribute(operator);
        uint256 directCredit = SPLIT_MAIN.getETHBalance(BENEFICIARY) - openingDirectClaim;
        uint256 swapCredit = SPLIT_MAIN.getETHBalance(SWAPPER) - openingSwapClaim;
        assertEq(directCredit - (openingTreasury * 3) / 4, 0.650_025 ether);
        assertEq(swapCredit - openingTreasury / 4, 0.216_675 ether);
        assertEq(SPLIT_WALLET.balance, 0);
        assertEq(SPLIT_MAIN.getETHBalance(operator), 0, "distribution fee is zero");

        _withdrawShares(operator);
        assertEq(BENEFICIARY.balance - initialBeneficiaryBalance, directCredit + openingDirectClaim - 1);
        assertEq(SWAPPER.balance - openingSwapper, swapCredit + openingSwapClaim - 1);
        assertEq(SPLIT_MAIN.getETHBalance(BENEFICIARY), 1, "SplitMain retains one wei per withdrawn claim");
        assertEq(SPLIT_MAIN.getETHBalance(SWAPPER), 1, "SplitMain retains one wei per withdrawn claim");

        Fact[] memory facts = new Fact[](8);
        facts[0] = Fact("paused_treasury_released_wei", releaseAmount - openingTreasury);
        facts[1] = Fact("paused_treasury_forwarded_while_paused_wei", forwardedWhilePaused);
        facts[2] = Fact("controller_treasury_bps", CONTROLLER.treasuryBps());
        facts[3] = Fact("controller_burn_bps", CONTROLLER.burnBps());
        facts[4] = Fact("treasury_direct_paid_wei", directCredit - (openingTreasury * 3) / 4);
        facts[5] = Fact("treasury_swap_principal_wei", swapCredit - openingTreasury / 4);
        facts[6] = Fact("treasury_layer_funded_wei", BURN_ROUTER.balance - openingBurn);
        facts[7] = Fact("treasury_operator_distribution_fee_wei", SPLIT_MAIN.getETHBalance(operator));
        flowReport("paused_dependency", start, facts);
    }

    function _assertWiring() private view {
        assertEq(address(ADAPTER).codehash, 0x05a0b5f397b01766578af4a9ce554e8d93c3a59856666a4013555b3749bd57d5);
        assertEq(address(CONTROLLER).codehash, 0x9b27dca8dd4f23a519dec2e75bbaedf8f965ca53a0175027fc09e5faeb37a862);
        assertEq(address(TREASURY).codehash, 0x503032d42a9bc7ac51d07c9b4c6ddbd1326d377f2427f2b2beab719b8c72c9d4);
        assertEq(address(SPLIT_MAIN).codehash, 0xcf8507200d119e0d2a4841eae4e5c17e0ee9488d165d4e261f823066feb596cb);
        assertEq(SPLIT_WALLET.codehash, 0xc077774df9370825239d71fa8bb474e47cc78cc6dc95767dd0b43df39d6fe4a6);
        assertEq(BURN_ROUTER.codehash, 0xfd787ad7701bfd1c33fed8519e2fe1d1dfc8f1a4e8a40e6e34faf37405b39be7);
        assertEq(ADAPTER.controller(), address(CONTROLLER));
        assertEq(CONTROLLER.treasury(), address(TREASURY));
        assertEq(CONTROLLER.burnRouter(), BURN_ROUTER);
        assertEq(TREASURY.passThrough(), SPLIT_WALLET);
        assertEq(IForkTreasurySwapper(SWAPPER).beneficiary(), BENEFICIARY);
        assertEq(IForkTreasurySwapper(SWAPPER).tokenToBeneficiary(), USDC);
        assertEq(address(ADAPTER).balance, 0, "opening fee adapter balance");
        assertEq(address(CONTROLLER).balance, 0, "opening controller balance");
    }

    function _distribute(
        address operator
    ) private {
        address[] memory recipients = new address[](2);
        recipients[0] = SWAPPER;
        recipients[1] = BENEFICIARY;
        uint32[] memory allocation = new uint32[](2);
        allocation[0] = 250_000;
        allocation[1] = 750_000;
        assertEq(SPLIT_MAIN.getHash(SPLIT_WALLET), keccak256(abi.encodePacked(recipients, allocation, uint32(0))));
        uint256 mainBefore = address(SPLIT_MAIN).balance;
        vm.prank(operator, operator);
        SPLIT_MAIN.distributeETH(SPLIT_WALLET, recipients, allocation, 0, operator);
        distributionAmount = address(SPLIT_MAIN).balance - mainBefore;
        assertEq(distributionAmount, releaseAmount);
    }

    function _withdrawShares(
        address operator
    ) private {
        address[] memory noTokens = new address[](0);
        vm.prank(operator, operator);
        SPLIT_MAIN.withdraw(BENEFICIARY, 1, noTokens);
        vm.prank(operator, operator);
        SPLIT_MAIN.withdraw(SWAPPER, 1, noTokens);
    }

    function flowInflows() internal view override returns (Item[] memory items) {
        items = new Item[](1);
        items[0] = Item("native ETH sent to protocol fee adapter", DEPOSIT - payer.balance);
    }

    function flowOutflows() internal view override returns (Item[] memory items) {
        items = new Item[](1);
        items[0] = Item("ETH paid to treasury beneficiary", BENEFICIARY.balance - initialBeneficiaryBalance);
    }

    function flowBuckets() internal view override returns (Bucket[] memory buckets) {
        buckets = new Bucket[](7);
        buckets[0] = Bucket("protocol fee adapter", address(ADAPTER).balance, false, 0, true, 0);
        buckets[1] = Bucket("protocol fee controller", address(CONTROLLER).balance, false, 0, true, 0);
        buckets[2] = Bucket("treasury pass-through", address(TREASURY).balance, false, 0, true, 0);
        buckets[3] = Bucket("ETH split wallet", SPLIT_WALLET.balance, false, 0, true, 0);
        uint256 claims = SPLIT_MAIN.getETHBalance(BENEFICIARY) + SPLIT_MAIN.getETHBalance(SWAPPER);
        buckets[4] = Bucket(
            "SplitMain for current recipients",
            address(SPLIT_MAIN).balance - unrelatedSplitMainHoldings,
            false,
            0,
            true,
            claims
        );
        buckets[5] = Bucket("treasury swapper ETH", SWAPPER.balance, false, 0, false, 0);
        buckets[6] = Bucket("LAYER router ETH", BURN_ROUTER.balance, false, 0, false, 0);
    }

    function flowFlows() internal view override returns (Flow[] memory flows) {
        flows = new Flow[](4);
        flows[0] = Flow("adapter to controller", controllerReceipt, false, 0);
        flows[1] = Flow("controller to treasury", treasuryReceipt, false, 0);
        flows[2] = Flow("treasury to split wallet", releaseAmount, false, 0);
        flows[3] = Flow("split wallet to SplitMain", distributionAmount, false, 0);
    }

    function flowDir() internal pure override returns (string memory) {
        return "./asset-flow-receipts";
    }
}
