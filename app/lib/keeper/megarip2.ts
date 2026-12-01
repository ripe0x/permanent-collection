// megarip2.ts — MegaRip V1.1 ("megarip2") crank evaluation for the keeper, alongside the PullPool /
// GroupPull / MegaRip V1 evaluators. Runs on the SAME process, wallet, and nonce stream; returns
// KeeperTarget[] in the shared shape via KEEPER_ABIS.megaRip2Round / megaRip2Factory / megaRip2Vault
// plus the optional shared-prize contracts.
//
// MegaRip V1.1 (src/megarip2/{MegaRipFactory,MegaRipRound,ReserveVault,Buyer}.sol in the fwa-roll
// repo; spec docs/MEGARIP-V1.1-SPEC.md, ops docs/MEGARIP-V1.1-RUNBOOK.md) replaces V1's one-off event
// with a factory that deploys one round at a time: Pending -> Funding -> Ripping -> Ending ->
// Selecting -> Settled, forward only, each transition its own permissionless call. Every per-pull leg
// (request/sync/settle) and every per-round transition (lock/beginEnding/requestSelections/
// paySelections) pays a flat `crankBounty` out of the round's own pool balance, so searchers race
// them for profit. This evaluator is a BACKUP: it gates every bountied leg behind a configurable lag
// (`bountyLagSeconds`, default 60s) so a searcher gets first crack, and only fires once a leg has sat
// actionable for at least that long. Legs with no on-chain "became actionable at" timestamp (the
// economic gates inside `canRequest`/`canEnd`, VRF word arrival) use the evaluator's own in-memory
// first-observed-true clock instead — correct in the `--watch` process this runs in, and conservative
// (never fires early) across a fresh `--once` process.
//
// A second group of calls has no bounty at all and nothing else drives them: `deployNextRound`
// (permissionless, but only the operator's staged/default config decides IF a round should exist —
// something has to actually call it), `vault.ingest` (harvests a settled round's FWA epoch rewards;
// pays only a 2% FWAToken caller tip, too small to draw a searcher — same reasoning as
// PullStandingOrder.crank in ./pullorders.ts), `pullAutoRoll` (sweeps opted-in depositors between
// rounds; its bounty is a deferred, capped credit, not a live incentive), and `withdrawOperator`
// (no incentive at all, pure push to the operator). The keeper is the PRIMARY driver for this group —
// no lag applied, and none of it is gated on searcher-race grounds.
//
// The sender simulates every call before sending, so a stale-readiness revert (a searcher already
// took it, or the on-chain gate flipped between evaluation and send) costs no gas — gates here can be
// coarse without waste (the same convention megarip.ts and pullorders.ts document).
import type {Address, PublicClient} from 'viem';

import type {KeeperTarget} from './targets';

const ZERO = '0x0000000000000000000000000000000000000000';

// MegaRipTypes.RoundState. Forward only.
const RoundState = {Pending: 0, Funding: 1, Ripping: 2, Ending: 3, Selecting: 4, Settled: 5} as const;
// MegaRipTypes.PullStatus.
const PullStatus = {None: 0, Requested: 1, Revealed: 2, RescuePending: 3, Settled: 4, Voided: 5} as const;

// MegaRipRound's internal constants of the same name (src/megarip2/MegaRipRound.sol). Not exposed as
// public getters, so mirrored here — same pattern megarip.ts uses for MegaRip.State/AcqState. A
// mismatch only makes the evaluator's lag gate a little early or late; the on-chain function itself
// is still the real gate and the simulate-before-send step catches a too-early guess for free.
const VRF_RETRY_AFTER_SEC = 24 * 60 * 60; // reRequestSelections eligible after this long in Selecting with no words
const VRF_DEGRADE_AFTER_SEC = 7 * 24 * 60 * 60; // finalizeWithoutSelections eligible after this long since firstSelectingAt

const nowSec = () => BigInt(Math.floor(Date.now() / 1000));
const isSet = (a: Address | undefined): a is Address => !!a && a.toLowerCase() !== ZERO;
const big = (v: unknown): bigint => (typeof v === 'bigint' ? v : BigInt((v as number | string | undefined) ?? 0));
const num = (v: unknown): number => Number((v as bigint | number | undefined) ?? 0);
const bool = (v: unknown): boolean => v === true;

/* ------------------------------------------------------------------ */
/*                         IN-MEMORY LAG CLOCK                         */
/* ------------------------------------------------------------------ */

/** First wall-clock ms this evaluator observed each keyed condition true. Module-level so it persists
 *  across passes of the same `--watch` process (the production deployment shape); a fresh `--once`
 *  process has no memory and so never lags past zero — conservative, not premature. */
const firstSeenAt = new Map<string, number>();

/** True once `conditionNow` has held for at least `lagMs`, tracked from the first pass that observed
 *  it true. Resets the clock the moment the condition goes false, so a flapping gate can't accumulate
 *  credit across separate true windows. */
export function laggedActionable(key: string, conditionNow: boolean, lagMs: number, nowMs: number): boolean {
    if (!conditionNow) {
        firstSeenAt.delete(key);
        return false;
    }
    const seen = firstSeenAt.get(key);
    if (seen === undefined) {
        firstSeenAt.set(key, nowMs);
        return lagMs <= 0;
    }
    return nowMs - seen >= lagMs;
}

/** Per-round low-water mark: the epoch index below which `discoverIngestEpochs` has already
 *  established every epoch is either empty or fully claimed for that round, so future passes resume
 *  the scan from there instead of re-reading the whole span. Advances only over a strictly increasing
 *  cleared prefix — a pending epoch anywhere in the middle halts the advance, so nothing already due
 *  is ever skipped, only re-confirmed. */
const ingestClearedThrough = new Map<string, bigint>();
const pullScanCursor = new Map<string, bigint>();

/** Test-only: clear both in-memory caches so cases in the same process don't leak state into each
 *  other. Production never calls this — the caches are meant to persist for the life of the
 *  `--watch` process. */
export function __resetMegaRip2KeeperMemoryForTests(): void {
    firstSeenAt.clear();
    ingestClearedThrough.clear();
    pullScanCursor.clear();
}

/* ------------------------------------------------------------------ */
/*                              READ ABIS                              */
/* ------------------------------------------------------------------ */

/** MegaRipTypes.Pull, named so viem decodes fields by name. Matches the deployed struct field order
 *  (src/megarip2/MegaRipTypes.sol). */
const pullTuple = {
    type: 'tuple',
    components: [
        {name: 'requestedAt', type: 'uint64'},
        {name: 'requestId', type: 'uint256'},
        {name: 'ethDebited', type: 'uint128'},
        {name: 'crankReserve', type: 'uint128'},
        {name: 'allInCost', type: 'uint128'},
        {name: 'revealedAt', type: 'uint64'},
        {name: 'listingId', type: 'uint256'},
        {name: 'backing', type: 'uint128'},
        {name: 'discountBps', type: 'uint16'},
        {name: 'guaranteedBackstop', type: 'uint128'},
        {name: 'reserveQualified', type: 'bool'},
        {name: 'rescueOpened', type: 'bool'},
        {name: 'settledAt', type: 'uint64'},
        {name: 'realizedProceeds', type: 'uint128'},
        {name: 'realizedProfit', type: 'uint128'},
        {name: 'multipleBps', type: 'uint32'},
        {name: 'bonusAccrued', type: 'uint128'},
        {name: 'operatorAccrued', type: 'uint128'},
        {name: 'status', type: 'uint8'},
    ],
} as const;

const factoryReadAbi = [
    {type: 'function', name: 'currentRound', stateMutability: 'view', inputs: [], outputs: [{type: 'address'}]},
    {type: 'function', name: 'deprecated', stateMutability: 'view', inputs: [], outputs: [{type: 'bool'}]},
    {type: 'function', name: 'stagedConfigSet', stateMutability: 'view', inputs: [], outputs: [{type: 'bool'}]},
    {type: 'function', name: 'defaultConfigSet', stateMutability: 'view', inputs: [], outputs: [{type: 'bool'}]},
    {type: 'function', name: 'vault', stateMutability: 'view', inputs: [], outputs: [{type: 'address'}]},
    {type: 'function', name: 'buyer', stateMutability: 'view', inputs: [], outputs: [{type: 'address'}]},
    {type: 'function', name: 'vrfCoordinator', stateMutability: 'view', inputs: [], outputs: [{type: 'address'}]},
    {type: 'function', name: 'roundCount', stateMutability: 'view', inputs: [], outputs: [{type: 'uint256'}]},
    {type: 'function', name: 'rounds', stateMutability: 'view', inputs: [{type: 'uint256'}], outputs: [{type: 'address'}]},
    {type: 'function', name: 'autoRoll', stateMutability: 'view', inputs: [{type: 'address'}], outputs: [{type: 'bool'}]},
    {type: 'function', name: 'autoRollGraceSeconds', stateMutability: 'view', inputs: [], outputs: [{type: 'uint64'}]},
    {type: 'function', name: 'FWA', stateMutability: 'view', inputs: [], outputs: [{type: 'address'}]},
    {type: 'function', name: 'FWA_REWARDS', stateMutability: 'view', inputs: [], outputs: [{type: 'address'}]},
] as const;

const roundReadAbi = [
    {type: 'function', name: 'state', stateMutability: 'view', inputs: [], outputs: [{type: 'uint8'}]},
    {type: 'function', name: 'openAt', stateMutability: 'view', inputs: [], outputs: [{type: 'uint64'}]},
    {type: 'function', name: 'fundingEndsAt', stateMutability: 'view', inputs: [], outputs: [{type: 'uint64'}]},
    {type: 'function', name: 'lockedAt', stateMutability: 'view', inputs: [], outputs: [{type: 'uint64'}]},
    {type: 'function', name: 'hardTimeout', stateMutability: 'view', inputs: [], outputs: [{type: 'uint64'}]},
    {type: 'function', name: 'selectingEnteredAt', stateMutability: 'view', inputs: [], outputs: [{type: 'uint64'}]},
    {type: 'function', name: 'firstSelectingAt', stateMutability: 'view', inputs: [], outputs: [{type: 'uint64'}]},
    {type: 'function', name: 'fundingDuration', stateMutability: 'view', inputs: [], outputs: [{type: 'uint64'}]},
    {type: 'function', name: 'minDepositWei', stateMutability: 'view', inputs: [], outputs: [{type: 'uint128'}]},
    {type: 'function', name: 'operatorAccrued', stateMutability: 'view', inputs: [], outputs: [{type: 'uint256'}]},
    {
        type: 'function',
        name: 'canRequest',
        stateMutability: 'view',
        inputs: [],
        outputs: [{name: 'ok', type: 'bool'}, {name: 'blocker', type: 'uint8'}],
    },
    {
        type: 'function',
        name: 'canEnd',
        stateMutability: 'view',
        inputs: [],
        outputs: [{name: 'ok', type: 'bool'}, {name: 'reason', type: 'uint8'}],
    },
    {type: 'function', name: 'canRequestSelections', stateMutability: 'view', inputs: [], outputs: [{type: 'bool'}]},
    {type: 'function', name: 'pendingReadyToSync', stateMutability: 'view', inputs: [], outputs: [{type: 'uint256'}]},
    {type: 'function', name: 'pendingSettles', stateMutability: 'view', inputs: [], outputs: [{type: 'uint256'}]},
    {
        type: 'function',
        name: 'selectionState',
        stateMutability: 'view',
        inputs: [],
        outputs: [{name: 'requestId', type: 'uint256'}, {name: 'wordsIn', type: 'bool'}, {name: 'paid', type: 'bool'}],
    },
    {type: 'function', name: 'pullCount', stateMutability: 'view', inputs: [], outputs: [{type: 'uint256'}]},
    {type: 'function', name: 'pullAt', stateMutability: 'view', inputs: [{type: 'uint256'}], outputs: [pullTuple]},
    {
        type: 'function',
        name: 'rescueState',
        stateMutability: 'view',
        inputs: [{type: 'uint256'}],
        outputs: [
            {name: 'highBid', type: 'uint128'},
            {name: 'highBidder', type: 'address'},
            {name: 'deadline', type: 'uint64'},
            {name: 'hardDeadline', type: 'uint64'},
        ],
    },
    {type: 'function', name: 'claimable', stateMutability: 'view', inputs: [{type: 'address'}], outputs: [{type: 'uint256'}]},
] as const;

/** FWA core reads for `recoverVoided` detection (mirrors the subset megarip.ts / IFWA.sol use). */
const fwaReadAbi = [
    {
        type: 'function',
        name: 'acquisitions',
        stateMutability: 'view',
        inputs: [{type: 'uint256'}],
        outputs: [
            {name: 'purchaser', type: 'address'},
            {name: 'requestBlock', type: 'uint256'},
            {name: 'priceEscrowed', type: 'uint256'},
            {name: 'listingId', type: 'uint256'},
            {name: 'status', type: 'uint8'},
        ],
    },
    {
        type: 'function',
        name: 'listings',
        stateMutability: 'view',
        inputs: [{type: 'uint256'}],
        outputs: [
            {name: 'collection', type: 'address'},
            {name: 'depositor', type: 'address'},
            {name: 'purchaser', type: 'address'},
            {name: 'tokenId', type: 'uint256'},
            {name: 'weight', type: 'uint256'},
            {name: 'value', type: 'uint256'},
            {name: 'feeShare', type: 'uint256'},
            {name: 'feeDebt', type: 'uint256'},
            {name: 'slot', type: 'uint256'},
            {name: 'allocatedAt', type: 'uint64'},
            {name: 'status', type: 'uint8'},
        ],
    },
] as const;

const fwaRewardsReadAbi = [
    {type: 'function', name: 'currentEpoch', stateMutability: 'view', inputs: [], outputs: [{type: 'uint256'}]},
] as const;

/** Buyer reads `ingest` epoch discovery needs (src/megarip2/Buyer.sol). */
const buyerReadAbi = [
    {
        type: 'function',
        name: 'epochAcquisitions',
        stateMutability: 'view',
        inputs: [{type: 'uint256'}, {type: 'address'}],
        outputs: [{type: 'uint256'}],
    },
    {
        type: 'function',
        name: 'claimedByRound',
        stateMutability: 'view',
        inputs: [{type: 'uint256'}, {type: 'address'}],
        outputs: [{type: 'bool'}],
    },
    {type: 'function', name: 'predictCell', stateMutability: 'view', inputs: [{type: 'address'}], outputs: [{type: 'address'}]},
    {type: 'function', name: 'activityFinalized', stateMutability: 'view', inputs: [{type: 'uint256'}], outputs: [{type: 'bool'}]},
    {type: 'function', name: 'activityCredited', stateMutability: 'view', inputs: [{type: 'uint256'}], outputs: [{type: 'bool'}]},
    {type: 'function', name: 'qualifyingSpendOf', stateMutability: 'view', inputs: [{type: 'uint256'}], outputs: [{type: 'uint256'}]},
] as const;

const vaultReadAbi = [
    {type: 'function', name: 'accruedFloorRate', stateMutability: 'view', inputs: [], outputs: [{type: 'uint256'}]},
] as const;

const sharedPrizeReadAbi = [
    {type: 'function', name: 'state', stateMutability: 'view', inputs: [], outputs: [{type: 'uint8'}]},
    {type: 'function', name: 'nextCheckpointAt', stateMutability: 'view', inputs: [], outputs: [{type: 'uint256'}]},
    {type: 'function', name: 'vrfCoordinator', stateMutability: 'view', inputs: [], outputs: [{type: 'address'}]},
    {type: 'function', name: 'awardCountOf', stateMutability: 'view', inputs: [{type: 'address'}], outputs: [{type: 'uint256'}]},
    {type: 'function', name: 'awardCycleAt', stateMutability: 'view', inputs: [{type: 'address'}, {type: 'uint256'}], outputs: [{type: 'uint256'}]},
] as const;

const buyReserveReadAbi = [
    {type: 'function', name: 'reserveBalance', stateMutability: 'view', inputs: [], outputs: [{type: 'uint256'}]},
    {type: 'function', name: 'swapAdapter', stateMutability: 'view', inputs: [], outputs: [{type: 'address'}]},
    {type: 'function', name: 'sharedPrizePot', stateMutability: 'view', inputs: [], outputs: [{type: 'address'}]},
    {type: 'function', name: 'conversionFloorRate', stateMutability: 'view', inputs: [], outputs: [{type: 'uint256'}]},
] as const;

const prizeDistributorReadAbi = [
    {type: 'function', name: 'nextAwardIndex', stateMutability: 'view', inputs: [], outputs: [{type: 'uint256'}]},
    {type: 'function', name: 'drawPending', stateMutability: 'view', inputs: [], outputs: [{type: 'bool'}]},
    {type: 'function', name: 'drawInterval', stateMutability: 'view', inputs: [], outputs: [{type: 'uint256'}]},
    {type: 'function', name: 'awardSynced', stateMutability: 'view', inputs: [{type: 'uint256'}], outputs: [{type: 'bool'}]},
    {type: 'function', name: 'awardConsumed', stateMutability: 'view', inputs: [{type: 'uint256'}], outputs: [{type: 'bool'}]},
    {type: 'function', name: 'roundCutoffOf', stateMutability: 'view', inputs: [{type: 'uint256'}], outputs: [{type: 'uint256'}]},
    {type: 'function', name: 'recordedThrough', stateMutability: 'view', inputs: [{type: 'uint256'}], outputs: [{type: 'uint256'}]},
    {type: 'function', name: 'weightTotalOf', stateMutability: 'view', inputs: [{type: 'uint256'}], outputs: [{type: 'uint256'}]},
    {type: 'function', name: 'awardOpenedAt', stateMutability: 'view', inputs: [{type: 'uint256'}], outputs: [{type: 'uint256'}]},
] as const;

const fwaRewardsAllowanceReadAbi = [
    {type: 'function', name: 'tokenBuyAllowance', stateMutability: 'view', inputs: [{type: 'address'}], outputs: [{type: 'uint256'}]},
] as const;

/* ------------------------------------------------------------------ */
/*                             SEND ABIS                               */
/* ------------------------------------------------------------------ */

/** The round-level cranks the sender calls. One shared ABI; `address` varies per KeeperTarget (the
 *  current round for most, any settled round for `withdrawOperator`). */
export const megaRip2RoundKeeperAbi = [
    {type: 'function', name: 'open', stateMutability: 'nonpayable', inputs: [], outputs: []},
    {type: 'function', name: 'lock', stateMutability: 'nonpayable', inputs: [], outputs: []},
    {type: 'function', name: 'requestPull', stateMutability: 'nonpayable', inputs: [], outputs: []},
    {type: 'function', name: 'syncReveals', stateMutability: 'nonpayable', inputs: [{name: 'maxCount', type: 'uint256'}], outputs: []},
    {type: 'function', name: 'settleBackstop', stateMutability: 'nonpayable', inputs: [{name: 'index', type: 'uint256'}], outputs: []},
    {type: 'function', name: 'rescueFinalize', stateMutability: 'nonpayable', inputs: [{name: 'index', type: 'uint256'}], outputs: []},
    {type: 'function', name: 'recoverVoided', stateMutability: 'nonpayable', inputs: [{name: 'index', type: 'uint256'}], outputs: []},
    {type: 'function', name: 'beginEnding', stateMutability: 'nonpayable', inputs: [], outputs: []},
    {type: 'function', name: 'requestSelections', stateMutability: 'nonpayable', inputs: [], outputs: []},
    {type: 'function', name: 'reRequestSelections', stateMutability: 'nonpayable', inputs: [], outputs: []},
    {type: 'function', name: 'finalizeWithoutSelections', stateMutability: 'nonpayable', inputs: [], outputs: []},
    {type: 'function', name: 'paySelections', stateMutability: 'nonpayable', inputs: [], outputs: []},
    {
        type: 'function',
        name: 'pullAutoRoll',
        stateMutability: 'nonpayable',
        inputs: [{name: 'prevRound', type: 'address'}, {name: 'accounts', type: 'address[]'}],
        outputs: [],
    },
    {type: 'function', name: 'withdrawOperator', stateMutability: 'nonpayable', inputs: [], outputs: []},
] as const;

export const megaRip2FactoryKeeperAbi = [
    {type: 'function', name: 'deployNextRound', stateMutability: 'nonpayable', inputs: [], outputs: [{name: 'round', type: 'address'}]},
] as const;

export const megaRip2VaultKeeperAbi = [
    {
        type: 'function',
        name: 'ingest',
        stateMutability: 'nonpayable',
        inputs: [{name: 'fromRound', type: 'address'}, {name: 'epochs', type: 'uint256[]'}],
        outputs: [],
    },
    {
        type: 'function',
        name: 'ingestAccrued',
        stateMutability: 'nonpayable',
        inputs: [{name: 'fromRound', type: 'address'}, {name: 'minOut', type: 'uint256'}],
        outputs: [],
    },
] as const;

export const megaRip2BuyerKeeperAbi = [
    {type: 'function', name: 'finalizeActivity', stateMutability: 'nonpayable', inputs: [{name: 'requestId', type: 'uint256'}], outputs: []},
    {type: 'function', name: 'retryActivityCredit', stateMutability: 'nonpayable', inputs: [{name: 'requestId', type: 'uint256'}], outputs: [{type: 'uint256'}]},
] as const;

export const megaRip2SharedPrizeKeeperAbi = [
    {type: 'function', name: 'checkpoint', stateMutability: 'nonpayable', inputs: [], outputs: []},
] as const;

export const megaRip2BuyReserveKeeperAbi = [
    {
        type: 'function',
        name: 'convert',
        stateMutability: 'nonpayable',
        inputs: [{name: 'minOut', type: 'uint256'}],
        outputs: [{name: 'fwaOut', type: 'uint256'}],
    },
] as const;

export const megaRip2PrizeDistributorKeeperAbi = [
    {type: 'function', name: 'sync', stateMutability: 'nonpayable', inputs: [{name: 'cycleId', type: 'uint256'}], outputs: [{type: 'uint256'}]},
    {type: 'function', name: 'recordRange', stateMutability: 'nonpayable', inputs: [{name: 'cycleId', type: 'uint256'}, {name: 'maxRounds', type: 'uint256'}], outputs: [{type: 'uint256'}]},
    {type: 'function', name: 'startDraw', stateMutability: 'nonpayable', inputs: [{name: 'cycleId', type: 'uint256'}], outputs: [{type: 'uint256'}]},
] as const;

/* ------------------------------------------------------------------ */
/*                               HELPERS                                */
/* ------------------------------------------------------------------ */

async function readAll(client: PublicClient, contracts: readonly unknown[]): Promise<unknown[]> {
    if (contracts.length === 0) return [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const res = await client.multicall({contracts: contracts as any, allowFailure: true});
    return res.map((r) => (r.status === 'success' ? r.result : undefined));
}

interface PullRecord {
    requestedAt: bigint;
    requestId: bigint;
    revealedAt: bigint;
    listingId: bigint;
    status: number;
}

/** Return the next bounded, wraparound slice of a round's pulls. The protocol permits 5,000 pulls,
 *  while production RPCs cannot reliably decode one 5,000-call multicall every three minutes. A
 *  persistent cursor gives every pull eventual coverage without permanently scanning only the first
 *  `maxCount` entries. */
function nextPullScan(round: Address, total: bigint, maxCount: number): bigint[] {
    if (total === 0n) return [];
    const count = total > BigInt(maxCount) ? BigInt(maxCount) : total;
    const key = round.toLowerCase();
    let cursor = pullScanCursor.get(key) ?? 0n;
    if (cursor >= total) cursor = 0n;
    const out: bigint[] = [];
    for (let i = 0n; i < count; i++) out.push((cursor + i) % total);
    pullScanCursor.set(key, (cursor + count) % total);
    return out;
}

/** Add the two durable activity-outbox cranks for a bounded pull slice. Terminality comes from FWA,
 *  while exact-once state comes from Buyer. This is intentionally independent of the round state:
 *  a request can become terminal after its round has already settled through the hard-timeout path. */
async function appendActivityTargets(
    rpc: PublicClient,
    targets: KeeperTarget[],
    buyer: Address,
    fwa: Address,
    round: Address,
    pulls: readonly (PullRecord | undefined)[],
): Promise<void> {
    const records = pulls.filter((p): p is PullRecord => !!p && p.requestId > 0n);
    if (records.length === 0) return;
    const [acquisitions, finalized, credited, qualifying] = await Promise.all([
        readAll(rpc, records.map((p) => ({address: fwa, abi: fwaReadAbi, functionName: 'acquisitions', args: [p.requestId]}))),
        readAll(rpc, records.map((p) => ({address: buyer, abi: buyerReadAbi, functionName: 'activityFinalized', args: [p.requestId]}))),
        readAll(rpc, records.map((p) => ({address: buyer, abi: buyerReadAbi, functionName: 'activityCredited', args: [p.requestId]}))),
        readAll(rpc, records.map((p) => ({address: buyer, abi: buyerReadAbi, functionName: 'qualifyingSpendOf', args: [p.requestId]}))),
    ]);
    records.forEach((p, i) => {
        const acq = acquisitions[i] as readonly [Address, bigint, bigint, bigint, number] | undefined;
        const status = num(acq?.[4]);
        const terminal = status === 2 || status === 3 || status === 4; // Fulfilled / Expired / Refunded
        const isFinalized = bool(finalized[i]);
        const isCredited = bool(credited[i]);
        const spend = big(qualifying[i]);
        if (!isFinalized && terminal) {
            targets.push({
                contract: 'megaRip2Buyer',
                address: buyer,
                key: `megaRip2.finalizeActivity.${p.requestId}`,
                functionName: 'finalizeActivity',
                args: [p.requestId.toString()],
                label: `MegaRip2: finalize activity request ${p.requestId}`,
                actionable: true,
                reason: `FWA request ${p.requestId} terminal (status ${status})`,
                reward: false,
            });
        } else if (spend > 0n && !isCredited) {
            targets.push({
                contract: 'megaRip2Buyer',
                address: buyer,
                key: `megaRip2.retryActivityCredit.${p.requestId}`,
                functionName: 'retryActivityCredit',
                args: [p.requestId.toString()],
                label: `MegaRip2: retry activity credit ${p.requestId}`,
                actionable: true,
                reason: `${spend} wei finalized but shared-prize delivery is pending`,
                reward: false,
            });
        }
    });
}

/** Every epoch id `fromRound` may have unclaimed acquisitions in, bounded and cached. Scans a fixed
 *  span of epoch numbers back from the latest CLOSED epoch (`currentEpoch - 1`) — epochs are exactly
 *  one day (IFWARewards) and acquisitions are stamped with `FWA_REWARDS.currentEpoch()` at request
 *  time, so `epochAt(lockedAt) - 1` is a safe lower bound with a day's margin either side. A round
 *  cannot run longer than its `hardTimeout` (<= 180 days), so `maxSpan` covers any round's whole life
 *  with room to spare. The per-round low-water mark (`ingestClearedThrough`) skips the confirmed-clear
 *  prefix on repeat passes so steady state is just the still-pending tail. */
export async function discoverIngestEpochs(
    client: PublicClient,
    buyer: Address,
    round: Address,
    lockedAt: bigint,
    currentEpoch: bigint,
    nowTs: bigint,
    maxSpan: number,
): Promise<bigint[]> {
    if (currentEpoch === 0n) return []; // epoch 0 still running: nothing closed yet
    const latestClosed = currentEpoch - 1n;
    const epochAtLock = nowTs > lockedAt ? currentEpoch - (nowTs - lockedAt) / 86_400n : currentEpoch;
    let lower = epochAtLock > 0n ? epochAtLock - 1n : 0n;
    const key = round.toLowerCase();
    const cleared = ingestClearedThrough.get(key);
    if (cleared !== undefined && cleared > lower) lower = cleared;
    if (lower > latestClosed) return [];
    const span = latestClosed - lower + 1n;
    const cappedUpper = span > BigInt(maxSpan) ? lower + BigInt(maxSpan) - 1n : latestClosed;

    const epochs: bigint[] = [];
    for (let e = lower; e <= cappedUpper; e++) epochs.push(e);

    const reads = await readAll(
        client,
        epochs.flatMap((e) => [
            {address: buyer, abi: buyerReadAbi, functionName: 'epochAcquisitions', args: [e, round]},
            {address: buyer, abi: buyerReadAbi, functionName: 'claimedByRound', args: [e, round]},
        ]),
    );

    const pending: bigint[] = [];
    let clearedThrough = lower - 1n;
    let stillClearing = true;
    for (let i = 0; i < epochs.length; i++) {
        const acquisitions = big(reads[i * 2]);
        const claimed = bool(reads[i * 2 + 1]);
        const isPending = acquisitions > 0n && !claimed;
        if (isPending) {
            pending.push(epochs[i]);
            stillClearing = false;
        } else if (stillClearing) {
            clearedThrough = epochs[i];
        }
    }
    if (clearedThrough >= lower) ingestClearedThrough.set(key, clearedThrough + 1n);
    return pending;
}

/* ------------------------------------------------------------------ */
/*                              EVALUATOR                               */
/* ------------------------------------------------------------------ */

export interface EvaluateMegaRip2Options {
    currentBlock: bigint;
    /** Seconds a bountied/backup leg must sit actionable before this keeper (a laggard backstop)
     *  fires it, giving any searcher racing the bounty first crack. Default 60s. */
    bountyLagSeconds?: number;
    /** Static account list `pullAutoRoll` sweeps. No indexer query wired (this module has no indexer
     *  client available to it — see the module doc); an account not in this list is simply never
     *  auto-swept by this keeper, though it can still self-serve via `MegaRipRound.rollFrom`. */
    autoRollAccounts?: Address[];
    /** Bound on how many of the factory's most recent rounds are scanned for `ingest` /
     *  `withdrawOperator` (older settled rounds are assumed already fully swept). Default 12. */
    maxRoundsScan?: number;
    /** Bound on how many pulls of the CURRENT round are scanned for settleBackstop / rescueFinalize /
     *  recoverVoided candidates. Default 500. */
    maxPullsScan?: number;
    /** Bound on the epoch span `discoverIngestEpochs` scans per round per pass. Default 200 (covers a
     *  round's whole life at the 180-day hardTimeout ceiling with room to spare). */
    maxEpochSpan?: number;
    /** Cap on epoch ids batched into one `ingest` call. Default 20. */
    maxIngestEpochs?: number;
    /** SharedPrize address. Unset keeps the base MegaRip2 evaluator active but skips weekly
     *  checkpoints and the downstream award queue. */
    sharedPrize?: Address;
    /** FwaBuyReserve address. Unset skips reserve conversion. The evaluator sends a one-wei caller
     *  floor only when the contract's independent operator floor is nonzero. */
    buyReserve?: Address;
    /** Minimum accumulated reserve before conversion. Default 0.01 ETH. */
    buyReserveMinWei?: bigint;
    /** MegaRipPrizeDistributor address. Requires `sharedPrize`; unset skips award sync/record/draw. */
    prizeDistributor?: Address;
    /** Maximum factory rounds recorded per distributor `recordRange` call. Default 100. */
    prizeRecordBatch?: number;
    /** Maximum recent awards inspected per pass. Default 20. */
    maxAwardsScan?: number;
}

/** Evaluate every megarip2 crank across the factory's current round (live legs) and its recent
 *  settled rounds (ingest / operator sweep). One evaluator call covers the whole factory; the caller
 *  passes the factory address read from `MEGARIP2_FACTORY_ADDRESS`. */
export async function evaluateMegaRip2Targets(
    rpc: PublicClient,
    factory: Address,
    opts: EvaluateMegaRip2Options,
): Promise<KeeperTarget[]> {
    const lagMs = Math.max(0, opts.bountyLagSeconds ?? 60) * 1000;
    const maxRoundsScan = Math.max(1, opts.maxRoundsScan ?? 12);
    const maxPullsScan = Math.max(1, opts.maxPullsScan ?? 500);
    const maxEpochSpan = Math.max(1, opts.maxEpochSpan ?? 200);
    const maxIngestEpochs = Math.max(1, opts.maxIngestEpochs ?? 20);
    const prizeRecordBatch = Math.max(1, opts.prizeRecordBatch ?? 100);
    const maxAwardsScan = Math.max(1, opts.maxAwardsScan ?? 20);
    const buyReserveMinWei = opts.buyReserveMinWei ?? 10_000_000_000_000_000n;
    const nowMs = Date.now();
    const now = nowSec();
    const targets: KeeperTarget[] = [];

    const factoryBase = {address: factory, abi: factoryReadAbi} as const;
    const [
        currentRoundRaw, deprecatedRaw, stagedSetRaw, defaultSetRaw, vaultRaw, buyerRaw, vrfCoordinatorRaw,
        roundCountRaw, fwaRaw, fwaRewardsRaw,
    ] = await readAll(rpc, [
        {...factoryBase, functionName: 'currentRound'},
        {...factoryBase, functionName: 'deprecated'},
        {...factoryBase, functionName: 'stagedConfigSet'},
        {...factoryBase, functionName: 'defaultConfigSet'},
        {...factoryBase, functionName: 'vault'},
        {...factoryBase, functionName: 'buyer'},
        {...factoryBase, functionName: 'vrfCoordinator'},
        {...factoryBase, functionName: 'roundCount'},
        {...factoryBase, functionName: 'FWA'},
        {...factoryBase, functionName: 'FWA_REWARDS'},
    ]);

    const currentRound = currentRoundRaw as Address | undefined;
    const deprecated = bool(deprecatedRaw);
    const stagedSet = bool(stagedSetRaw);
    const defaultSet = bool(defaultSetRaw);
    const vault = vaultRaw as Address | undefined;
    const buyer = buyerRaw as Address | undefined;
    const vrfCoordinator = vrfCoordinatorRaw as Address | undefined;
    const roundCount = big(roundCountRaw);
    const fwa = fwaRaw as Address | undefined;
    const fwaRewards = fwaRewardsRaw as Address | undefined;

    /* ---------------- deployNextRound: unbountied, keeper primary ---------------- */
    // Mirrors MegaRipFactory.deployNextRound's own guards exactly, so `actionable` never diverges
    // from what the on-chain call would decide. `_noActiveRound` needs the current round's settled
    // state, read below alongside everything else the live round crank set needs.

    /* ---------------- live round state (current round only) ---------------- */
    let roundState: number | undefined;
    let isRoundSettled = currentRound === undefined || !isSet(currentRound); // no round => vacuously "no active round"

    if (isSet(currentRound)) {
        const roundBase = {address: currentRound, abi: roundReadAbi} as const;
        // Note: operatorAccrued and pendingSettles are deliberately NOT read here. withdrawOperator
        // is emitted once, uniformly, by the historical-rounds scan below (which covers the current
        // round too once it settles); the settle-eligible index SET comes from the per-pull scan
        // further down, so the plain count adds nothing this evaluator needs.
        const [
            stateRaw, openAtRaw, fundingEndsAtRaw, lockedAtRaw, hardTimeoutRaw, selectingEnteredAtRaw,
            firstSelectingAtRaw, fundingDurationRaw, minDepositWeiRaw, canRequestRaw,
            canEndRaw, canRequestSelectionsRaw, readySyncRaw, selectionStateRaw, pullCountRaw,
        ] = await readAll(rpc, [
            {...roundBase, functionName: 'state'},
            {...roundBase, functionName: 'openAt'},
            {...roundBase, functionName: 'fundingEndsAt'},
            {...roundBase, functionName: 'lockedAt'},
            {...roundBase, functionName: 'hardTimeout'},
            {...roundBase, functionName: 'selectingEnteredAt'},
            {...roundBase, functionName: 'firstSelectingAt'},
            {...roundBase, functionName: 'fundingDuration'},
            {...roundBase, functionName: 'minDepositWei'},
            {...roundBase, functionName: 'canRequest'},
            {...roundBase, functionName: 'canEnd'},
            {...roundBase, functionName: 'canRequestSelections'},
            {...roundBase, functionName: 'pendingReadyToSync'},
            {...roundBase, functionName: 'selectionState'},
            {...roundBase, functionName: 'pullCount'},
        ]);

        roundState = num(stateRaw);
        isRoundSettled = roundState === RoundState.Settled;
        const openAt = big(openAtRaw);
        const fundingEndsAt = big(fundingEndsAtRaw);
        const lockedAt = big(lockedAtRaw);
        const hardTimeout = big(hardTimeoutRaw);
        const selectingEnteredAt = big(selectingEnteredAtRaw);
        const firstSelectingAt = big(firstSelectingAtRaw);
        const fundingDuration = big(fundingDurationRaw);
        const minDepositWei = big(minDepositWeiRaw);
        const canRequestTuple = canRequestRaw as readonly [boolean, number] | undefined;
        const canEndTuple = canEndRaw as readonly [boolean, number] | undefined;
        const canRequestSelectionsOk = bool(canRequestSelectionsRaw);
        const readySync = big(readySyncRaw);
        const selectionTuple = selectionStateRaw as readonly [bigint, boolean, boolean] | undefined;
        const wordsIn = bool(selectionTuple?.[1]);
        const selectionsPaid = bool(selectionTuple?.[2]);
        const pullCount = big(pullCountRaw);

        const base = {contract: 'megaRip2Round' as const, address: currentRound};

        // open — Pending -> Funding once openAt arrives. Reward-free (no bounty call in `open()`),
        // but nothing except a depositor's first `deposit()` or the eventual `lock()` otherwise
        // flips it, and neither is guaranteed to happen right at openAt — so it gets the same
        // laggard backup treatment as the bountied legs even though it pays nothing.
        if (roundState === RoundState.Pending) {
            const due = now >= openAt;
            targets.push({
                ...base,
                key: `megaRip2.open.${currentRound}`,
                functionName: 'open',
                args: [],
                label: 'MegaRip2: open funding window',
                actionable: due && now >= openAt + BigInt(Math.ceil(lagMs / 1000)),
                reason: due ? 'openAt reached' : `opens in ${openAt - now}s`,
                reward: false,
            });
        }

        // lock — close funding once the window elapses. Pays the flat crank bounty.
        if (roundState === RoundState.Funding) {
            const due = now >= fundingEndsAt;
            targets.push({
                ...base,
                key: `megaRip2.lock.${currentRound}`,
                functionName: 'lock',
                args: [],
                label: 'MegaRip2: close funding window',
                actionable: due && now >= fundingEndsAt + BigInt(Math.ceil(lagMs / 1000)),
                reason: due ? 'funding window elapsed' : `funding closes in ${fundingEndsAt - now}s`,
                reward: true,
            });
        }

        if (roundState === RoundState.Ripping) {
            // requestPull — the per-pull acquisition crank. No stored "became actionable at"
            // timestamp (canRequest is a pure function of live pacing/floor/FWA-pricing
            // conditions), so this uses the in-memory first-observed-true clock.
            const requestOk = bool(canRequestTuple?.[0]);
            targets.push({
                ...base,
                key: `megaRip2.requestPull.${currentRound}`,
                functionName: 'requestPull',
                args: [],
                label: 'MegaRip2: request acquisition',
                actionable: laggedActionable(`requestPull.${currentRound}`, requestOk, lagMs, nowMs),
                reason: requestOk ? 'canRequest true' : `canRequest false (blocker ${canRequestTuple?.[1] ?? 0})`,
                reward: true,
            });

            // beginEnding — canEnd() is true only once canRequest is durably blocked by a terminal
            // reason; same in-memory clock.
            const endOk = bool(canEndTuple?.[0]);
            targets.push({
                ...base,
                key: `megaRip2.beginEnding.${currentRound}`,
                functionName: 'beginEnding',
                args: [],
                label: 'MegaRip2: begin ending',
                actionable: laggedActionable(`beginEnding.${currentRound}`, endOk, lagMs, nowMs),
                reason: endOk ? `canEnd true (reason ${canEndTuple?.[1]})` : 'canEnd false',
                reward: true,
            });
        }

        // syncReveals — FWA has resolved requests this round hasn't synced yet. No stored
        // "resolved at" timestamp visible here; in-memory clock.
        if (roundState === RoundState.Ripping || roundState === RoundState.Ending) {
            const ready = readySync > 0n;
            targets.push({
                ...base,
                key: `megaRip2.syncReveals.${currentRound}`,
                functionName: 'syncReveals',
                args: [readySync > 0n ? readySync.toString() : '40'],
                label: 'MegaRip2: sync FWA reveals',
                actionable: laggedActionable(`syncReveals.${currentRound}`, ready, lagMs, nowMs),
                reason: ready ? `${readySync} pull(s) ready to sync` : 'nothing ready to sync',
                reward: true,
            });
        }

        // Ending -> Selecting: requestSelections once every pull is terminal or hardTimeout has
        // passed. The hardTimeout branch HAS a real timestamp (lockedAt + hardTimeout); the
        // "everything resolved" branch does not, so this still uses the in-memory clock uniformly
        // rather than special-casing which branch made it true.
        if (roundState === RoundState.Ending) {
            targets.push({
                ...base,
                key: `megaRip2.requestSelections.${currentRound}`,
                functionName: 'requestSelections',
                args: [],
                label: 'MegaRip2: request selection randomness',
                actionable: laggedActionable(`requestSelections.${currentRound}`, canRequestSelectionsOk, lagMs, nowMs),
                reason: canRequestSelectionsOk
                    ? 'canRequestSelections true'
                    : `awaiting resolution or hardTimeout (${lockedAt + hardTimeout - now}s)`,
                reward: true,
            });
        }

        if (roundState === RoundState.Selecting) {
            // paySelections — VRF words delivered, not yet executed. No delivery timestamp exposed;
            // in-memory clock.
            if (!selectionsPaid) {
                targets.push({
                    ...base,
                    key: `megaRip2.paySelections.${currentRound}`,
                    functionName: 'paySelections',
                    args: [],
                    label: 'MegaRip2: pay selections and finalize',
                    actionable: laggedActionable(`paySelections.${currentRound}`, wordsIn, lagMs, nowMs),
                    reason: wordsIn ? 'selection words delivered' : 'awaiting VRF words',
                    reward: true,
                });
            }

            // reRequestSelections — words never arrived within VRF_RETRY_AFTER of entering
            // Selecting. Real on-chain timestamp: gate exactly on it plus the lag, no in-memory clock
            // needed.
            if (!wordsIn) {
                const dueAt = selectingEnteredAt + BigInt(VRF_RETRY_AFTER_SEC);
                const due = now >= dueAt;
                targets.push({
                    ...base,
                    key: `megaRip2.reRequestSelections.${currentRound}`,
                    functionName: 'reRequestSelections',
                    args: [],
                    label: 'MegaRip2: re-request selection randomness',
                    actionable: due && now >= dueAt + BigInt(Math.ceil(lagMs / 1000)),
                    reason: due ? 'VRF retry window elapsed' : `retry window in ${dueAt - now}s`,
                    reward: true,
                });

                // finalizeWithoutSelections — words never arrived within VRF_DEGRADE_AFTER of the
                // round's FIRST entry into Selecting. Also a real timestamp.
                const degradeAt = firstSelectingAt + BigInt(VRF_DEGRADE_AFTER_SEC);
                const degradeDue = now >= degradeAt;
                targets.push({
                    ...base,
                    key: `megaRip2.finalizeWithoutSelections.${currentRound}`,
                    functionName: 'finalizeWithoutSelections',
                    args: [],
                    label: 'MegaRip2: finalize without selections',
                    actionable: degradeDue && now >= degradeAt + BigInt(Math.ceil(lagMs / 1000)),
                    reason: degradeDue ? 'VRF degrade window elapsed' : `degrade window in ${degradeAt - now}s`,
                    reward: true,
                });
            }
        }

        // pullAutoRoll — sweep opted-in depositors from the prior round into this one, while it's
        // funding and past the factory's grace window. Unbountied (deferred/capped bounty, keeper is
        // the primary driver since account discovery is a static list here, not an indexer query).
        if (roundState === RoundState.Funding && opts.autoRollAccounts?.length && roundCount >= 2n) {
            const [graceRaw, prevRoundRaw] = await readAll(rpc, [
                {...factoryBase, functionName: 'autoRollGraceSeconds'},
                {...factoryBase, functionName: 'rounds', args: [roundCount - 2n]},
            ]);
            const grace = big(graceRaw);
            const cap = fundingDuration / 2n;
            const effectiveGrace = grace > cap ? cap : grace;
            const sweepOpen = now >= openAt + effectiveGrace;
            const prevRound = prevRoundRaw as Address | undefined;
            if (sweepOpen && isSet(prevRound)) {
                const accounts = opts.autoRollAccounts;
                const eligReads = await readAll(rpc, [
                    ...accounts.map((a) => ({...factoryBase, functionName: 'autoRoll', args: [a]})),
                    ...accounts.map((a) => ({address: prevRound, abi: roundReadAbi, functionName: 'claimable', args: [a]})),
                ]);
                const eligible = accounts.filter((_, i) => {
                    const flagged = bool(eligReads[i]);
                    const claimableAmt = big(eligReads[accounts.length + i]);
                    return flagged && claimableAmt >= minDepositWei;
                });
                if (eligible.length > 0) {
                    targets.push({
                        ...base,
                        key: `megaRip2.pullAutoRoll.${currentRound}`,
                        functionName: 'pullAutoRoll',
                        args: [prevRound as Address, ...eligible],
                        argsArrayFrom: 1,
                        label: `MegaRip2: auto-roll ${eligible.length} account(s)`,
                        actionable: true,
                        reason: `${eligible.length}/${accounts.length} flagged account(s) eligible`,
                        reward: false,
                    });
                }
            }
        }

        // Per-pull scan: settleBackstop (Revealed), rescueFinalize (RescuePending, real rescue, past
        // deadline), recoverVoided (Voided, FWA now shows a late fulfillment). Not gated on
        // roundState — a pull can remain unsettled past the round's own Settled transition
        // (hardTimeout can force Ending with pulls still outstanding), and all three calls remain
        // valid regardless of round state (MegaRipRound.sol has no round-state guard on any of them).
        if (pullCount > 0n) {
            const idxs = nextPullScan(currentRound, pullCount, maxPullsScan);
            const pulls = (await readAll(
                rpc,
                idxs.map((i) => ({address: currentRound, abi: roundReadAbi, functionName: 'pullAt', args: [i]})),
            )) as (PullRecord | undefined)[];

            if (isSet(buyer) && isSet(fwa)) {
                await appendActivityTargets(rpc, targets, buyer, fwa, currentRound, pulls);
            }

            const rescueIdxs: bigint[] = [];
            const voidedIdxs: bigint[] = [];
            pulls.forEach((p, i) => {
                if (!p) return;
                if (p.status === PullStatus.Revealed) {
                    const index = idxs[i];
                    targets.push({
                        ...base,
                        key: `megaRip2.settleBackstop.${currentRound}.${index}`,
                        functionName: 'settleBackstop',
                        args: [index.toString()],
                        label: `MegaRip2: settle pull #${index}`,
                        actionable: now >= p.revealedAt + BigInt(Math.ceil(lagMs / 1000)),
                        reason: `pull #${index} revealed, backstop settleable`,
                        reward: true,
                    });
                } else if (p.status === PullStatus.RescuePending) {
                    rescueIdxs.push(idxs[i]);
                } else if (p.status === PullStatus.Voided) {
                    voidedIdxs.push(idxs[i]);
                }
            });

            if (rescueIdxs.length > 0) {
                const rescues = (await readAll(
                    rpc,
                    rescueIdxs.map((i) => ({address: currentRound, abi: roundReadAbi, functionName: 'rescueState', args: [i]})),
                )) as (readonly [bigint, Address, bigint, bigint] | undefined)[];
                rescues.forEach((r, j) => {
                    if (!r) return;
                    const i = rescueIdxs[j];
                    const deadline = big(r[2]);
                    const isForcedSale = deadline === (1n << 64n) - 1n; // forced-custody sale, resolves via buyForced not rescueFinalize
                    if (isForcedSale) return;
                    const due = now >= deadline;
                    targets.push({
                        ...base,
                        key: `megaRip2.rescueFinalize.${currentRound}.${i}`,
                        functionName: 'rescueFinalize',
                        args: [i.toString()],
                        label: `MegaRip2: finalize rescue #${i}`,
                        actionable: due && now >= deadline + BigInt(Math.ceil(lagMs / 1000)),
                        reason: due ? `rescue #${i} deadline elapsed` : `rescue #${i} closes in ${deadline - now}s`,
                        reward: true,
                    });
                });
            }

            if (voidedIdxs.length > 0 && isSet(fwa)) {
                const acqReads = (await readAll(
                    rpc,
                    voidedIdxs.map((i) => ({address: currentRound, abi: roundReadAbi, functionName: 'pullAt', args: [i]})),
                )) as (PullRecord | undefined)[];
                const fwaAcqs = (await readAll(
                    rpc,
                    acqReads.map((p) => ({address: fwa, abi: fwaReadAbi, functionName: 'acquisitions', args: [p ? p.requestId : 0n]})),
                )) as (readonly [Address, bigint, bigint, bigint, number] | undefined)[];
                const listingReads = await readAll(
                    rpc,
                    fwaAcqs.map((a) =>
                        a && a[3] !== 0n
                            ? {address: fwa, abi: fwaReadAbi, functionName: 'listings', args: [a[3]]}
                            : {address: fwa, abi: fwaReadAbi, functionName: 'listings', args: [0n]},
                    ),
                );
                voidedIdxs.forEach((i, j) => {
                    const acq = fwaAcqs[j];
                    if (!acq) return;
                    const [, , , listingId, status] = acq;
                    const fulfilled = status === 2 /* IFWA.AcquisitionStatus.Fulfilled */ && listingId !== 0n;
                    if (!fulfilled) return;
                    const listing = listingReads[j] as readonly unknown[] | undefined;
                    const purchaser = listing?.[2] as Address | undefined;
                    const recoverable = isSet(purchaser) && isSet(buyer) && purchaser?.toLowerCase() === buyer.toLowerCase();
                    if (!recoverable) return;
                    targets.push({
                        ...base,
                        key: `megaRip2.recoverVoided.${currentRound}.${i}`,
                        functionName: 'recoverVoided',
                        args: [i.toString()],
                        label: `MegaRip2: recover voided pull #${i}`,
                        actionable: laggedActionable(`recoverVoided.${currentRound}.${i}`, true, lagMs, nowMs),
                        reason: `pull #${i} voided but FWA now shows it fulfilled`,
                        reward: true,
                    });
                });
            }
        }
    }

    /* ---------------- deployNextRound ---------------- */
    const configReady = stagedSet || defaultSet;
    const deployReady = !deprecated && isRoundSettled && isSet(vault) && isSet(buyer) && isSet(vrfCoordinator) && configReady;
    targets.push({
        contract: 'megaRip2Factory',
        address: factory,
        key: 'megaRip2.deployNextRound',
        functionName: 'deployNextRound',
        args: [],
        label: 'MegaRip2: deploy next round',
        actionable: deployReady,
        reason: deprecated
            ? 'factory deprecated'
            : !isRoundSettled
              ? 'prior round not settled'
              : !isSet(vault) || !isSet(buyer) || !isSet(vrfCoordinator)
                ? 'vault/buyer/VRF not configured'
                : !configReady
                  ? 'no staged or default config'
                  : 'ready to deploy',
        reward: false,
    });

    /* ---------------- historical rounds: ingest + withdrawOperator ---------------- */
    if (roundCount > 0n && isSet(vault) && isSet(buyer) && isSet(fwaRewards)) {
        const scanFrom = roundCount > BigInt(maxRoundsScan) ? roundCount - BigInt(maxRoundsScan) : 0n;
        const idxs: bigint[] = [];
        for (let i = scanFrom; i < roundCount; i++) idxs.push(i);
        const roundAddrs = (await readAll(
            rpc,
            idxs.map((i) => ({...factoryBase, functionName: 'rounds', args: [i]})),
        )) as (Address | undefined)[];

        const settledRounds = roundAddrs.filter(isSet);
        if (settledRounds.length > 0) {
            const [stateReads, operatorReads, lockedAtReads, pullCountReads, cellReads] = await Promise.all([
                readAll(rpc, settledRounds.map((r) => ({address: r, abi: roundReadAbi, functionName: 'state'}))),
                readAll(rpc, settledRounds.map((r) => ({address: r, abi: roundReadAbi, functionName: 'operatorAccrued'}))),
                readAll(rpc, settledRounds.map((r) => ({address: r, abi: roundReadAbi, functionName: 'lockedAt'}))),
                readAll(rpc, settledRounds.map((r) => ({address: r, abi: roundReadAbi, functionName: 'pullCount'}))),
                readAll(rpc, settledRounds.map((r) => ({address: buyer, abi: buyerReadAbi, functionName: 'predictCell', args: [r]}))),
            ]);
            const currentEpoch = big((await readAll(rpc, [{address: fwaRewards, abi: fwaRewardsReadAbi, functionName: 'currentEpoch'}]))[0]);
            const accruedFloorRate = big((await readAll(rpc, [{address: vault, abi: vaultReadAbi, functionName: 'accruedFloorRate'}]))[0]);
            const allowanceReads = await readAll(
                rpc,
                cellReads.map((cell) => ({
                    address: fwaRewards,
                    abi: fwaRewardsAllowanceReadAbi,
                    functionName: 'tokenBuyAllowance',
                    args: [isSet(cell as Address | undefined) ? (cell as Address) : ZERO],
                })),
            );

            for (let i = 0; i < settledRounds.length; i++) {
                const r = settledRounds[i];
                if (num(stateReads[i]) !== RoundState.Settled) continue;

                // The live-round scan above already covered this address in this pass. Historical
                // rounds still need bounded wraparound coverage because activity may become terminal
                // after a hard-timeout settlement.
                if ((!isSet(currentRound) || r.toLowerCase() !== currentRound.toLowerCase()) && isSet(fwa)) {
                    const idxs = nextPullScan(r, big(pullCountReads[i]), maxPullsScan);
                    const pulls = (await readAll(
                        rpc,
                        idxs.map((index) => ({address: r, abi: roundReadAbi, functionName: 'pullAt', args: [index]})),
                    )) as (PullRecord | undefined)[];
                    await appendActivityTargets(rpc, targets, buyer, fwa, r, pulls);
                }

                const operatorAccrued = big(operatorReads[i]);
                if (operatorAccrued > 0n) {
                    targets.push({
                        contract: 'megaRip2Round',
                        address: r,
                        key: `megaRip2.withdrawOperator.${r}`,
                        functionName: 'withdrawOperator',
                        args: [],
                        label: `MegaRip2: withdraw operator revenue (${r.slice(0, 10)}…)`,
                        actionable: true,
                        reason: `${operatorAccrued} wei accrued`,
                        reward: false,
                    });
                }

                const pendingEpochs = await discoverIngestEpochs(rpc, buyer, r, big(lockedAtReads[i]), currentEpoch, now, maxEpochSpan);
                if (pendingEpochs.length > 0) {
                    const batch = pendingEpochs.slice(0, maxIngestEpochs);
                    targets.push({
                        contract: 'megaRip2Vault',
                        address: vault,
                        key: `megaRip2.ingest.${r}`,
                        functionName: 'ingest',
                        args: [r, ...batch.map((e) => e.toString())],
                        argsArrayFrom: 1,
                        label: `MegaRip2: ingest ${batch.length} epoch(s) (${r.slice(0, 10)}…)`,
                        actionable: true,
                        reason: `${pendingEpochs.length} closed epoch(s) with unclaimed acquisitions`,
                        reward: false,
                    });
                }


                // The accrued allowance path is safe with caller minOut=0 because ReserveVault
                // independently enforces max(operator floor, FWAToken buyback floor). A zero vault
                // floor fail-closes, so report it idle rather than sending a guaranteed revert.
                const allowance = big(allowanceReads[i]);
                if (allowance > 0n) {
                    targets.push({
                        contract: 'megaRip2Vault',
                        address: vault,
                        key: `megaRip2.ingestAccrued.${r}`,
                        functionName: 'ingestAccrued',
                        args: [r, '0'],
                        label: `MegaRip2: ingest accrued rewards (${r.slice(0, 10)}…)`,
                        actionable: accruedFloorRate > 0n,
                        reason: accruedFloorRate > 0n
                            ? `${allowance} wei accrued allowance; vault floor enforced on-chain`
                            : `${allowance} wei accrued allowance but accruedFloorRate is unset`,
                        reward: false,
                    });
                }
            }
        }
    }


    /* ---------------- fail-closed ETH -> FWA reserve conversion ---------------- */
    if (isSet(opts.buyReserve)) {
        const buyReserve = opts.buyReserve;
        const reserveBase = {address: buyReserve, abi: buyReserveReadAbi} as const;
        const [balanceRaw, adapterRaw, potRaw, floorRateRaw] = await readAll(rpc, [
            {...reserveBase, functionName: 'reserveBalance'},
            {...reserveBase, functionName: 'swapAdapter'},
            {...reserveBase, functionName: 'sharedPrizePot'},
            {...reserveBase, functionName: 'conversionFloorRate'},
        ]);
        const balance = big(balanceRaw);
        const adapter = adapterRaw as Address | undefined;
        const pot = potRaw as Address | undefined;
        const floorRate = big(floorRateRaw);
        const configured = isSet(adapter) && isSet(pot);
        const aboveThreshold = balance >= buyReserveMinWei;
        targets.push({
            contract: 'megaRip2BuyReserve',
            address: buyReserve,
            key: 'megaRip2.buyReserve.convert',
            functionName: 'convert',
            // The on-chain operator floor is the security boundary. One wei keeps the caller API's
            // nonzero requirement while `convert` raises it to the independently configured floor.
            args: ['1'],
            label: 'MegaRip2: convert shared-prize ETH reserve',
            actionable: configured && floorRate > 0n && aboveThreshold,
            reason: !configured
                ? 'buy reserve adapter or shared pot is unset'
                : floorRate === 0n
                  ? 'buy reserve conversionFloorRate is unset (fail-closed)'
                  : !aboveThreshold
                    ? `${balance} wei reserve below ${buyReserveMinWei} wei threshold`
                    : `${balance} wei reserve ready; ${floorRate} FWA-wei/ETH-wei floor enforced on-chain`,
            reward: false,
        });
    }

    /* ---------------- shared weekly prize + MegaRip player award queue ---------------- */
    if (isSet(opts.sharedPrize)) {
        const sharedPrize = opts.sharedPrize;
        const sharedBase = {address: sharedPrize, abi: sharedPrizeReadAbi} as const;
        const [sharedStateRaw, nextCheckpointRaw, sharedVrfRaw] = await readAll(rpc, [
            {...sharedBase, functionName: 'state'},
            {...sharedBase, functionName: 'nextCheckpointAt'},
            {...sharedBase, functionName: 'vrfCoordinator'},
        ]);
        const sharedState = num(sharedStateRaw);
        const nextCheckpointAt = big(nextCheckpointRaw);
        const sharedVrf = sharedVrfRaw as Address | undefined;
        const due = now >= nextCheckpointAt;
        targets.push({
            contract: 'megaRip2SharedPrize',
            address: sharedPrize,
            key: 'megaRip2.sharedPrize.checkpoint',
            functionName: 'checkpoint',
            args: [],
            label: 'MegaRip2: weekly shared-prize checkpoint',
            actionable: sharedState === 0 && due && isSet(sharedVrf),
            reason: sharedState !== 0
                ? 'shared draw awaiting VRF'
                : !isSet(sharedVrf)
                  ? 'shared prize VRF not configured'
                  : due
                    ? 'weekly checkpoint due (runs even when activation gate fails)'
                    : `checkpoint in ${nextCheckpointAt - now}s`,
            reward: false,
        });

        if (isSet(opts.prizeDistributor)) {
            const distributor = opts.prizeDistributor;
            const distBase = {address: distributor, abi: prizeDistributorReadAbi} as const;
            const [nextIndexRaw, awardCountRaw, drawPendingRaw, drawIntervalRaw] = await readAll(rpc, [
                {...distBase, functionName: 'nextAwardIndex'},
                {...sharedBase, functionName: 'awardCountOf', args: [distributor]},
                {...distBase, functionName: 'drawPending'},
                {...distBase, functionName: 'drawInterval'},
            ]);
            const nextIndex = big(nextIndexRaw);
            const awardCount = big(awardCountRaw);
            const drawPending = bool(drawPendingRaw);
            const drawInterval = big(drawIntervalRaw);

            if (nextIndex < awardCount) {
                const cycleId = big((await readAll(rpc, [{...sharedBase, functionName: 'awardCycleAt', args: [distributor, nextIndex]}]))[0]);
                targets.push({
                    contract: 'megaRip2PrizeDistributor',
                    address: distributor,
                    key: `megaRip2.prize.sync.${cycleId}`,
                    functionName: 'sync',
                    args: [cycleId.toString()],
                    label: `MegaRip2: sync shared award cycle ${cycleId}`,
                    actionable: cycleId > 0n,
                    reason: cycleId > 0n ? `award queue index ${nextIndex} ready` : 'award cycle unavailable',
                    reward: false,
                });
            }

            const scanFrom = awardCount > BigInt(maxAwardsScan) ? awardCount - BigInt(maxAwardsScan) : 0n;
            const awardIndexes: bigint[] = [];
            for (let i = scanFrom; i < awardCount; i++) awardIndexes.push(i);
            const cycles = await readAll(
                rpc,
                awardIndexes.map((index) => ({...sharedBase, functionName: 'awardCycleAt', args: [distributor, index]})),
            );
            for (const cycleRaw of cycles) {
                const cycleId = big(cycleRaw);
                if (cycleId === 0n) continue;
                const [syncedRaw, consumedRaw, cutoffRaw, throughRaw, weightRaw, openedRaw] = await readAll(rpc, [
                    {...distBase, functionName: 'awardSynced', args: [cycleId]},
                    {...distBase, functionName: 'awardConsumed', args: [cycleId]},
                    {...distBase, functionName: 'roundCutoffOf', args: [cycleId]},
                    {...distBase, functionName: 'recordedThrough', args: [cycleId]},
                    {...distBase, functionName: 'weightTotalOf', args: [cycleId]},
                    {...distBase, functionName: 'awardOpenedAt', args: [cycleId]},
                ]);
                if (!bool(syncedRaw) || bool(consumedRaw)) continue;
                const cutoff = big(cutoffRaw);
                const through = big(throughRaw);
                const weight = big(weightRaw);
                const openedAt = big(openedRaw);
                if (through < cutoff) {
                    targets.push({
                        contract: 'megaRip2PrizeDistributor',
                        address: distributor,
                        key: `megaRip2.prize.record.${cycleId}`,
                        functionName: 'recordRange',
                        args: [cycleId.toString(), String(prizeRecordBatch)],
                        label: `MegaRip2: record award cycle ${cycleId}`,
                        actionable: true,
                        reason: `${through}/${cutoff} factory rounds recorded`,
                        reward: false,
                    });
                    // Awards are queue-ordered. Do not propose later work until this cursor advances.
                    break;
                }
                const drawDueAt = openedAt + drawInterval;
                targets.push({
                    contract: 'megaRip2PrizeDistributor',
                    address: distributor,
                    key: `megaRip2.prize.startDraw.${cycleId}`,
                    functionName: 'startDraw',
                    args: [cycleId.toString()],
                    label: `MegaRip2: start player draw for cycle ${cycleId}`,
                    actionable: !drawPending && drawInterval > 0n && weight > 0n && now >= drawDueAt,
                    reason: drawPending
                        ? 'another player draw awaiting VRF'
                        : drawInterval === 0n
                          ? 'distributor drawInterval unset'
                          : weight === 0n
                            ? 'complete award has zero player weight'
                            : now >= drawDueAt
                              ? `${weight} player weight complete and draw due`
                              : `player draw in ${drawDueAt - now}s`,
                    reward: false,
                });
                // Only one player draw can be pending. Work the award queue in order.
                break;
            }
        }
    }

    return targets;
}
