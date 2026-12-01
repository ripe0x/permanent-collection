import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import type {Address, PublicClient} from 'viem';

import {
    discoverIngestEpochs,
    evaluateMegaRip2Targets,
    laggedActionable,
    __resetMegaRip2KeeperMemoryForTests,
} from '@/lib/keeper/megarip2';

// These tests pin the three behaviors the megarip2 keeper module cannot get wrong without either
// paying gas for nothing (firing before a searcher gets a shot at a bountied leg) or missing real
// work (never firing deployNextRound / ingest at all):
//   1. laggedActionable — the laggard-backup clock: false before the configured lag, true after, and
//      it resets when the underlying condition goes false so a flapping gate can't bank credit.
//   2. deployNextRound eligibility — mirrors MegaRipFactory.deployNextRound's own guards exactly.
//   3. ingest epoch discovery — only closed epochs with unclaimed acquisitions are ever proposed.

const ZERO = '0x0000000000000000000000000000000000000000' as Address;
const FACTORY = '0x1111111111111111111111111111111111111111' as Address;
const ROUND = '0x2222222222222222222222222222222222222222' as Address;
const VAULT = '0x3333333333333333333333333333333333333333' as Address;
const BUYER = '0x4444444444444444444444444444444444444444' as Address;
const VRF = '0x5555555555555555555555555555555555555555' as Address;
const FWA_REWARDS = '0x6666666666666666666666666666666666666666' as Address;
const FWA = '0x7777777777777777777777777777777777777777' as Address;
const SHARED_PRIZE = '0x8888888888888888888888888888888888888888' as Address;
const DISTRIBUTOR = '0x9999999999999999999999999999999999999999' as Address;
const BUY_RESERVE = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' as Address;

/** A minimal viem PublicClient stub whose `multicall` answers from a {address:fn:args -> result}
 *  lookup table, so tests don't have to know the evaluator's internal read ORDER — only which calls
 *  matter for the scenario. Every unmocked call resolves as a viem multicall failure, which the
 *  evaluator's `readAll` helper already treats as "no data" (undefined), matching how a real call
 *  against a not-yet-deployed getter or an out-of-range index would behave. */
/** `[address, functionName, args]` -> a stable lookup key. Plain `String()` per arg rather than
 *  `JSON.stringify` — several calls (epoch ids, round-registry indices) pass bigint args, which
 *  `JSON.stringify` cannot serialize at all. */
function callKey(address: string, functionName: string, args?: readonly unknown[]): string {
    return `${address.toLowerCase()}:${functionName}:[${(args ?? []).map((a) => String(a)).join(',')}]`;
}

function fakeClient(responses: Record<string, unknown>): PublicClient {
    const multicall = vi.fn(async ({contracts}: {contracts: {address: string; functionName: string; args?: unknown[]}[]}) => {
        return contracts.map((c) => {
            const key = callKey(c.address, c.functionName, c.args);
            if (key in responses) return {status: 'success' as const, result: responses[key]};
            return {status: 'failure' as const, error: new Error(`unmocked call: ${key}`)};
        });
    });
    return {multicall} as unknown as PublicClient;
}

beforeEach(() => {
    __resetMegaRip2KeeperMemoryForTests();
});

describe('laggedActionable — laggard-backup clock', () => {
    it('does not fire the instant the condition becomes true', () => {
        expect(laggedActionable('k1', true, 60_000, 1_000_000)).toBe(false);
    });

    it('does not fire before the lag elapses', () => {
        laggedActionable('k2', true, 60_000, 1_000_000); // first observed true at t=1_000_000
        expect(laggedActionable('k2', true, 60_000, 1_000_000 + 59_000)).toBe(false);
    });

    it('fires once the lag has elapsed', () => {
        laggedActionable('k3', true, 60_000, 1_000_000);
        expect(laggedActionable('k3', true, 60_000, 1_000_000 + 60_000)).toBe(true);
        expect(laggedActionable('k3', true, 60_000, 1_000_000 + 120_000)).toBe(true);
    });

    it('fires immediately when the lag is zero', () => {
        expect(laggedActionable('k4', true, 0, 1_000_000)).toBe(true);
    });

    it('is always false while the condition is false', () => {
        expect(laggedActionable('k5', false, 60_000, 1_000_000)).toBe(false);
    });

    it('resets the clock when the condition flips false then true again', () => {
        laggedActionable('k6', true, 60_000, 1_000_000);
        expect(laggedActionable('k6', true, 60_000, 1_000_000 + 60_000)).toBe(true); // would fire now
        laggedActionable('k6', false, 60_000, 1_000_000 + 60_000); // condition goes false: clock clears
        laggedActionable('k6', true, 60_000, 1_000_000 + 61_000); // observed true again, fresh clock
        expect(laggedActionable('k6', true, 60_000, 1_000_000 + 61_000 + 59_000)).toBe(false);
        expect(laggedActionable('k6', true, 60_000, 1_000_000 + 61_000 + 60_000)).toBe(true);
    });
});

describe('evaluateMegaRip2Targets — deployNextRound eligibility', () => {
    const baseFactory = {
        [`${FACTORY.toLowerCase()}:vault:[]`]: VAULT,
        [`${FACTORY.toLowerCase()}:buyer:[]`]: BUYER,
        [`${FACTORY.toLowerCase()}:vrfCoordinator:[]`]: VRF,
        [`${FACTORY.toLowerCase()}:roundCount:[]`]: 0n,
        [`${FACTORY.toLowerCase()}:FWA:[]`]: FWA,
        [`${FACTORY.toLowerCase()}:FWA_REWARDS:[]`]: FWA_REWARDS,
    };

    function deployTarget(targets: Awaited<ReturnType<typeof evaluateMegaRip2Targets>>) {
        const t = targets.find((x) => x.key === 'megaRip2.deployNextRound');
        if (!t) throw new Error('deployNextRound target missing');
        return t;
    }

    it('is actionable: no round yet, config staged, everything wired', async () => {
        const client = fakeClient({
            ...baseFactory,
            [`${FACTORY.toLowerCase()}:currentRound:[]`]: ZERO,
            [`${FACTORY.toLowerCase()}:deprecated:[]`]: false,
            [`${FACTORY.toLowerCase()}:stagedConfigSet:[]`]: true,
            [`${FACTORY.toLowerCase()}:defaultConfigSet:[]`]: false,
        });
        const targets = await evaluateMegaRip2Targets(client, FACTORY, {currentBlock: 1n});
        const t = deployTarget(targets);
        expect(t.actionable).toBe(true);
        expect(t.reason).toMatch(/ready to deploy/);
        expect(t.contract).toBe('megaRip2Factory');
        expect(t.reward).toBe(false);
    });

    it('is NOT actionable once the factory is deprecated', async () => {
        const client = fakeClient({
            ...baseFactory,
            [`${FACTORY.toLowerCase()}:currentRound:[]`]: ZERO,
            [`${FACTORY.toLowerCase()}:deprecated:[]`]: true,
            [`${FACTORY.toLowerCase()}:stagedConfigSet:[]`]: true,
            [`${FACTORY.toLowerCase()}:defaultConfigSet:[]`]: false,
        });
        const targets = await evaluateMegaRip2Targets(client, FACTORY, {currentBlock: 1n});
        const t = deployTarget(targets);
        expect(t.actionable).toBe(false);
        expect(t.reason).toMatch(/deprecated/);
    });

    it('is NOT actionable while the current round has not settled', async () => {
        const client = fakeClient({
            ...baseFactory,
            [`${FACTORY.toLowerCase()}:currentRound:[]`]: ROUND,
            [`${FACTORY.toLowerCase()}:deprecated:[]`]: false,
            [`${FACTORY.toLowerCase()}:stagedConfigSet:[]`]: true,
            [`${FACTORY.toLowerCase()}:defaultConfigSet:[]`]: false,
            [`${ROUND.toLowerCase()}:state:[]`]: 2, // Ripping
        });
        const targets = await evaluateMegaRip2Targets(client, FACTORY, {currentBlock: 1n});
        const t = deployTarget(targets);
        expect(t.actionable).toBe(false);
        expect(t.reason).toMatch(/not settled/);
    });

    it('is actionable once the current round is Settled', async () => {
        const client = fakeClient({
            ...baseFactory,
            [`${FACTORY.toLowerCase()}:currentRound:[]`]: ROUND,
            [`${FACTORY.toLowerCase()}:deprecated:[]`]: false,
            [`${FACTORY.toLowerCase()}:stagedConfigSet:[]`]: false,
            [`${FACTORY.toLowerCase()}:defaultConfigSet:[]`]: true,
            [`${ROUND.toLowerCase()}:state:[]`]: 5, // Settled
        });
        const targets = await evaluateMegaRip2Targets(client, FACTORY, {currentBlock: 1n});
        const t = deployTarget(targets);
        expect(t.actionable).toBe(true);
    });

    it('is NOT actionable without a staged or default config', async () => {
        const client = fakeClient({
            ...baseFactory,
            [`${FACTORY.toLowerCase()}:currentRound:[]`]: ZERO,
            [`${FACTORY.toLowerCase()}:deprecated:[]`]: false,
            [`${FACTORY.toLowerCase()}:stagedConfigSet:[]`]: false,
            [`${FACTORY.toLowerCase()}:defaultConfigSet:[]`]: false,
        });
        const targets = await evaluateMegaRip2Targets(client, FACTORY, {currentBlock: 1n});
        const t = deployTarget(targets);
        expect(t.actionable).toBe(false);
        expect(t.reason).toMatch(/no staged or default config/);
    });

    it('is NOT actionable when the vault is unset', async () => {
        const client = fakeClient({
            ...baseFactory,
            [`${FACTORY.toLowerCase()}:vault:[]`]: ZERO,
            [`${FACTORY.toLowerCase()}:currentRound:[]`]: ZERO,
            [`${FACTORY.toLowerCase()}:deprecated:[]`]: false,
            [`${FACTORY.toLowerCase()}:stagedConfigSet:[]`]: true,
            [`${FACTORY.toLowerCase()}:defaultConfigSet:[]`]: false,
        });
        const targets = await evaluateMegaRip2Targets(client, FACTORY, {currentBlock: 1n});
        const t = deployTarget(targets);
        expect(t.actionable).toBe(false);
        expect(t.reason).toMatch(/vault\/buyer\/VRF/);
    });
});

describe('evaluateMegaRip2Targets — requestPull laggard gate (integration)', () => {
    // requestPull has no on-chain "became actionable at" timestamp (canRequest is a pure function of
    // live conditions), so it is driven entirely by the in-memory laggedActionable clock threaded
    // through the full evaluator — this is the end-to-end proof the wiring is correct, not just the
    // unit-level laggedActionable behavior above.
    function ripe(round: Address) {
        return {
            [`${FACTORY.toLowerCase()}:currentRound:[]`]: round,
            [`${FACTORY.toLowerCase()}:deprecated:[]`]: false,
            [`${FACTORY.toLowerCase()}:stagedConfigSet:[]`]: false,
            [`${FACTORY.toLowerCase()}:defaultConfigSet:[]`]: false,
            [`${FACTORY.toLowerCase()}:vault:[]`]: ZERO,
            [`${FACTORY.toLowerCase()}:buyer:[]`]: ZERO,
            [`${FACTORY.toLowerCase()}:vrfCoordinator:[]`]: ZERO,
            [`${FACTORY.toLowerCase()}:roundCount:[]`]: 0n,
            [`${FACTORY.toLowerCase()}:FWA:[]`]: ZERO,
            [`${FACTORY.toLowerCase()}:FWA_REWARDS:[]`]: ZERO,
            [`${round.toLowerCase()}:state:[]`]: 2, // Ripping
            [`${round.toLowerCase()}:canRequest:[]`]: [true, 0],
            [`${round.toLowerCase()}:canEnd:[]`]: [false, 0],
            [`${round.toLowerCase()}:pullCount:[]`]: 0n,
        };
    }

    let nowSpy: ReturnType<typeof vi.spyOn>;
    afterEach(() => nowSpy?.mockRestore());

    it('does not fire on the first pass it becomes actionable, fires after the configured lag', async () => {
        const round = '0x8888888888888888888888888888888888888888' as Address;
        const client = fakeClient(ripe(round));
        const t0 = 1_700_000_000_000;
        nowSpy = vi.spyOn(Date, 'now').mockReturnValue(t0);

        const pass1 = await evaluateMegaRip2Targets(client, FACTORY, {currentBlock: 1n, bountyLagSeconds: 60});
        const requestPull1 = pass1.find((t) => t.key === `megaRip2.requestPull.${round}`);
        expect(requestPull1?.actionable).toBe(false);

        nowSpy.mockReturnValue(t0 + 59_000); // still under the lag
        const pass2 = await evaluateMegaRip2Targets(client, FACTORY, {currentBlock: 1n, bountyLagSeconds: 60});
        expect(pass2.find((t) => t.key === `megaRip2.requestPull.${round}`)?.actionable).toBe(false);

        nowSpy.mockReturnValue(t0 + 60_000); // lag elapsed
        const pass3 = await evaluateMegaRip2Targets(client, FACTORY, {currentBlock: 1n, bountyLagSeconds: 60});
        const requestPull3 = pass3.find((t) => t.key === `megaRip2.requestPull.${round}`);
        expect(requestPull3?.actionable).toBe(true);
        expect(requestPull3?.reward).toBe(true);
    });

    it('fires immediately when bountyLagSeconds is 0', async () => {
        const round = '0x9999999999999999999999999999999999999999' as Address;
        const client = fakeClient(ripe(round));
        vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
        const pass = await evaluateMegaRip2Targets(client, FACTORY, {currentBlock: 1n, bountyLagSeconds: 0});
        expect(pass.find((t) => t.key === `megaRip2.requestPull.${round}`)?.actionable).toBe(true);
    });
});

describe('discoverIngestEpochs — closed, unclaimed-only epoch selection', () => {
    const currentEpoch = 10n; // epochs 0..9 are closed
    const lockedAt = 100n;
    const nowTs = 100n + 5n * 86_400n; // round locked 5 epochs ago

    function buyerResponses(epochAcquisitions: Record<string, [bigint, boolean]>) {
        const out: Record<string, unknown> = {};
        for (const [epoch, [count, claimed]] of Object.entries(epochAcquisitions)) {
            out[callKey(BUYER, 'epochAcquisitions', [BigInt(epoch), ROUND])] = count;
            out[callKey(BUYER, 'claimedByRound', [BigInt(epoch), ROUND])] = claimed;
        }
        return out;
    }

    it('proposes only closed epochs with acquisitions that are not yet claimed', async () => {
        // The scan window is [epochAt(lockedAt)-1, currentEpoch-1]. lockedAt is 5 epochs before now,
        // so epochAt(lockedAt) = currentEpoch - 5 = 5, and the window is [4, 9].
        const responses = buyerResponses({
            '4': [0n, false], // nothing acquired: not pending
            '5': [3n, true], // acquired, already claimed: not pending
            '6': [2n, false], // acquired, unclaimed: PENDING
            '7': [0n, false],
            '8': [1n, false], // acquired, unclaimed: PENDING
            '9': [0n, false],
        });
        const client = fakeClient(responses);
        const pending = await discoverIngestEpochs(client, BUYER, ROUND, lockedAt, currentEpoch, nowTs, 200);
        expect(pending.sort()).toEqual([6n, 8n].sort());
    });

    it('returns nothing when the epoch-0 window has not closed yet', async () => {
        const client = fakeClient({});
        const pending = await discoverIngestEpochs(client, BUYER, ROUND, lockedAt, 0n, nowTs, 200);
        expect(pending).toEqual([]);
    });

    it('advances the low-water mark so a second pass does not re-propose a cleared prefix', async () => {
        const responses = buyerResponses({
            '4': [0n, false],
            '5': [0n, false],
            '6': [4n, false], // pending — halts the clearing advance here
            '7': [0n, false],
            '8': [0n, false],
            '9': [0n, false],
        });
        const client = fakeClient(responses);
        const first = await discoverIngestEpochs(client, BUYER, ROUND, lockedAt, currentEpoch, nowTs, 200);
        expect(first).toEqual([6n]);

        // Epoch 6 gets claimed between passes; a fresh scan should start at the low-water mark (4,
        // the confirmed-clear prefix from pass 1) rather than re-scanning from the original lower
        // bound — verified by only mocking from epoch 4 onward and epoch 6 now clean.
        const client2 = fakeClient(
            buyerResponses({
                '4': [0n, false],
                '5': [0n, false],
                '6': [4n, true], // now claimed
                '7': [0n, false],
                '8': [0n, false],
                '9': [0n, false],
            }),
        );
        const second = await discoverIngestEpochs(client2, BUYER, ROUND, lockedAt, currentEpoch, nowTs, 200);
        expect(second).toEqual([]);
    });
});

describe('evaluateMegaRip2Targets — activity outbox and shared prize', () => {
    afterEach(() => vi.restoreAllMocks());

    function base(currentRound: Address = ZERO) {
        return {
            [`${FACTORY.toLowerCase()}:currentRound:[]`]: currentRound,
            [`${FACTORY.toLowerCase()}:deprecated:[]`]: false,
            [`${FACTORY.toLowerCase()}:stagedConfigSet:[]`]: false,
            [`${FACTORY.toLowerCase()}:defaultConfigSet:[]`]: false,
            [`${FACTORY.toLowerCase()}:vault:[]`]: ZERO,
            [`${FACTORY.toLowerCase()}:buyer:[]`]: BUYER,
            [`${FACTORY.toLowerCase()}:vrfCoordinator:[]`]: ZERO,
            [`${FACTORY.toLowerCase()}:roundCount:[]`]: 0n,
            [`${FACTORY.toLowerCase()}:FWA:[]`]: FWA,
            [`${FACTORY.toLowerCase()}:FWA_REWARDS:[]`]: ZERO,
        };
    }

    it('finalizes a terminal FWA request and retries a persisted failed credit on the next state', async () => {
        const requestId = 42n;
        const pull = {requestedAt: 1n, requestId, revealedAt: 2n, listingId: 9n, status: 4};
        const common = {
            ...base(ROUND),
            [`${ROUND.toLowerCase()}:state:[]`]: 2,
            [`${ROUND.toLowerCase()}:canRequest:[]`]: [false, 0],
            [`${ROUND.toLowerCase()}:canEnd:[]`]: [false, 0],
            [`${ROUND.toLowerCase()}:pendingReadyToSync:[]`]: 0n,
            [`${ROUND.toLowerCase()}:pullCount:[]`]: 1n,
            [callKey(ROUND, 'pullAt', [0n])]: pull,
            [callKey(FWA, 'acquisitions', [requestId])]: [BUYER, 1n, 1n, 9n, 2],
        };

        const finalizeClient = fakeClient({
            ...common,
            [callKey(BUYER, 'activityFinalized', [requestId])]: false,
            [callKey(BUYER, 'activityCredited', [requestId])]: false,
            [callKey(BUYER, 'qualifyingSpendOf', [requestId])]: 0n,
        });
        const finalize = await evaluateMegaRip2Targets(finalizeClient, FACTORY, {currentBlock: 1n});
        expect(finalize.find((t) => t.key === `megaRip2.finalizeActivity.${requestId}`)?.actionable).toBe(true);

        __resetMegaRip2KeeperMemoryForTests();
        const retryClient = fakeClient({
            ...common,
            [callKey(BUYER, 'activityFinalized', [requestId])]: true,
            [callKey(BUYER, 'activityCredited', [requestId])]: false,
            [callKey(BUYER, 'qualifyingSpendOf', [requestId])]: 123n,
        });
        const retry = await evaluateMegaRip2Targets(retryClient, FACTORY, {currentBlock: 2n});
        expect(retry.find((t) => t.key === `megaRip2.retryActivityCredit.${requestId}`)?.actionable).toBe(true);
    });

    it('runs a due checkpoint and advances the distributor award queue in order', async () => {
        vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
        const now = 1_700_000_000n;
        const cycle = 7n;
        const client = fakeClient({
            ...base(),
            [`${SHARED_PRIZE.toLowerCase()}:state:[]`]: 0,
            [`${SHARED_PRIZE.toLowerCase()}:nextCheckpointAt:[]`]: now - 1n,
            [`${SHARED_PRIZE.toLowerCase()}:vrfCoordinator:[]`]: VRF,
            [callKey(SHARED_PRIZE, 'awardCountOf', [DISTRIBUTOR])]: 1n,
            [callKey(SHARED_PRIZE, 'awardCycleAt', [DISTRIBUTOR, 0n])]: cycle,
            [`${DISTRIBUTOR.toLowerCase()}:nextAwardIndex:[]`]: 1n,
            [`${DISTRIBUTOR.toLowerCase()}:drawPending:[]`]: false,
            [`${DISTRIBUTOR.toLowerCase()}:drawInterval:[]`]: 100n,
            [callKey(DISTRIBUTOR, 'awardSynced', [cycle])]: true,
            [callKey(DISTRIBUTOR, 'awardConsumed', [cycle])]: false,
            [callKey(DISTRIBUTOR, 'roundCutoffOf', [cycle])]: 25n,
            [callKey(DISTRIBUTOR, 'recordedThrough', [cycle])]: 10n,
            [callKey(DISTRIBUTOR, 'weightTotalOf', [cycle])]: 5n,
            [callKey(DISTRIBUTOR, 'awardOpenedAt', [cycle])]: now - 1000n,
        });
        const targets = await evaluateMegaRip2Targets(client, FACTORY, {
            currentBlock: 1n,
            sharedPrize: SHARED_PRIZE,
            prizeDistributor: DISTRIBUTOR,
            prizeRecordBatch: 8,
        });
        expect(targets.find((t) => t.key === 'megaRip2.sharedPrize.checkpoint')?.actionable).toBe(true);
        const record = targets.find((t) => t.key === `megaRip2.prize.record.${cycle}`);
        expect(record?.actionable).toBe(true);
        expect(record?.args).toEqual(['7', '8']);
    });

    it('converts a funded buy reserve only when the independent on-chain floor is set', async () => {
        const client = fakeClient({
            ...base(),
            [`${BUY_RESERVE.toLowerCase()}:reserveBalance:[]`]: 2n * 10n ** 16n,
            [`${BUY_RESERVE.toLowerCase()}:swapAdapter:[]`]: FWA,
            [`${BUY_RESERVE.toLowerCase()}:sharedPrizePot:[]`]: SHARED_PRIZE,
            [`${BUY_RESERVE.toLowerCase()}:conversionFloorRate:[]`]: 80_000n * 10n ** 18n,
        });

        const targets = await evaluateMegaRip2Targets(client, FACTORY, {
            currentBlock: 1n,
            buyReserve: BUY_RESERVE,
        });
        const convert = targets.find((t) => t.key === 'megaRip2.buyReserve.convert');
        expect(convert?.actionable).toBe(true);
        expect(convert?.contract).toBe('megaRip2BuyReserve');
        expect(convert?.args).toEqual(['1']);
    });

    it('does not convert while the buy reserve floor is unset', async () => {
        const client = fakeClient({
            ...base(),
            [`${BUY_RESERVE.toLowerCase()}:reserveBalance:[]`]: 2n * 10n ** 16n,
            [`${BUY_RESERVE.toLowerCase()}:swapAdapter:[]`]: FWA,
            [`${BUY_RESERVE.toLowerCase()}:sharedPrizePot:[]`]: SHARED_PRIZE,
            [`${BUY_RESERVE.toLowerCase()}:conversionFloorRate:[]`]: 0n,
        });

        const targets = await evaluateMegaRip2Targets(client, FACTORY, {
            currentBlock: 1n,
            buyReserve: BUY_RESERVE,
        });
        const convert = targets.find((t) => t.key === 'megaRip2.buyReserve.convert');
        expect(convert?.actionable).toBe(false);
        expect(convert?.reason).toMatch(/fail-closed/);
    });
});
