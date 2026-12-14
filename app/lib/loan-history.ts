import { createPublicClient, erc20Abi, http, type Address } from 'viem'
import PWN_CROWDSOURCE_LENDER_VAULT_ABI from '~/assets/abis/v1.5/PWNCrowdsourceLenderVault'
import PWN_LOAN_ABI from '~/assets/abis/v1.5/PWNLoan'
import { PROPOSAL_CHAIN, PROPOSAL_CHAIN_ID } from '~/constants/proposalConstants'
import { getContractEventsInBlockRange } from '~/lib/contract-events'
import type { LenderClaimRepayment, LenderClaimTransfer, LenderClaimWithdrawal } from '~/lib/lender-claim'

/** The wallet provider's RPC refuses event queries over 100 blocks; this public one allows 100,000. */
const EVENTS_RPC_URL = 'https://ethereum.reth.rs/rpc'
const MAX_BLOCK_RANGE = 100_000n
const PARALLEL_RANGES = 6
/** The OWN platform keeps the loan's chain events and serves them publicly. */
const PLATFORM_URL = 'https://api.own.casa'
/** Recent blocks may still be replaced, so they are always read from the chain. */
const UNSETTLED_BLOCKS = 96n

export interface LoanHistoryRequest {
    loanContract: Address
    loanId: bigint
    /** The block the loan started in. */
    startBlock: bigint
    toBlock: bigint
    vault: Address
}

export interface LoanHistory {
    repayments: LenderClaimRepayment[]
    /** The last block these events cover. */
    through: bigint
    transfers: LenderClaimTransfer[]
    withdrawals: LenderClaimWithdrawal[]
}

type RawEvent = Record<string, string> & { logIndex: number }
interface PlatformHistory {
    creation: { blockNumber: string }
    loanId: string
    repayments: RawEvent[]
    through: { blockNumber: string }
    transfers: RawEvent[]
    vault: string
    withdrawals: RawEvent[]
}

/** The platform's events, or undefined when it does not answer or answers about something else. */
export const parsePlatformHistory = (value: unknown, request: LoanHistoryRequest): LoanHistory | undefined => {
    try {
        const history = (value as { history: PlatformHistory }).history
        if (BigInt(history.loanId) !== request.loanId
            || history.vault.toLowerCase() !== request.vault.toLowerCase()
            || BigInt(history.creation.blockNumber) !== request.startBlock) return undefined
        const position = (event: RawEvent) => {
            if (!Number.isSafeInteger(event.logIndex)) throw new Error('Invalid event position.')
            return { blockNumber: BigInt(event.blockNumber!), logIndex: event.logIndex }
        }
        const address = (wallet: string | undefined) => {
            if (!wallet || !/^0x[0-9a-fA-F]{40}$/.test(wallet)) throw new Error('Invalid event address.')
            return wallet as Address
        }
        return {
            repayments: history.repayments.map(event => ({
                ...position(event),
                amount: BigInt(event.repaymentAmount!),
                newPrincipal: BigInt(event.newPrincipal!),
                timestamp: BigInt(event.timestamp!),
            })),
            through: BigInt(history.through.blockNumber),
            transfers: history.transfers.map(event => ({ ...position(event), from: address(event.from), shares: BigInt(event.value!), to: address(event.to) })),
            withdrawals: history.withdrawals.map(event => ({ ...position(event), assets: BigInt(event.assets!), owner: address(event.owner), shares: BigInt(event.shares!) })),
        }
    } catch {
        return undefined
    }
}

/** Keeps the events up to `known.through` that can no longer change, and adds the ones `readTail` returns from there on. */
export const extendLoanHistory = async (
    known: LoanHistory,
    toBlock: bigint,
    readTail: (fromBlock: bigint, toBlock: bigint) => Promise<Omit<LoanHistory, 'through'>>,
): Promise<LoanHistory> => {
    const settled = known.through < toBlock - UNSETTLED_BLOCKS ? known.through : toBlock - UNSETTLED_BLOCKS
    const keep = <T extends { blockNumber: bigint }>(events: T[]) => events.filter(event => event.blockNumber <= settled)
    const history: LoanHistory = { repayments: keep(known.repayments), through: toBlock, transfers: keep(known.transfers), withdrawals: keep(known.withdrawals) }
    const ranges: [bigint, bigint][] = []
    for (let from = settled + 1n; from <= toBlock; from += MAX_BLOCK_RANGE) {
        ranges.push([from, from + MAX_BLOCK_RANGE - 1n < toBlock ? from + MAX_BLOCK_RANGE - 1n : toBlock])
    }
    while (ranges.length) {
        for (const tail of await Promise.all(ranges.splice(0, PARALLEL_RANGES).map(range => readTail(...range)))) {
            history.repayments.push(...tail.repayments)
            history.transfers.push(...tail.transfers)
            history.withdrawals.push(...tail.withdrawals)
        }
    }
    return history
}

const fetchPlatformHistory = async (request: LoanHistoryRequest): Promise<LoanHistory | undefined> => {
    try {
        const response = await fetch(`${PLATFORM_URL}/public/loans/${PROPOSAL_CHAIN_ID}/${request.vault.toLowerCase()}/history`, {
            credentials: 'omit',
            signal: AbortSignal.timeout(5_000),
        })
        return response.ok ? parsePlatformHistory(await response.json(), request) : undefined
    } catch {
        return undefined
    }
}

const eventsClient = createPublicClient({ chain: PROPOSAL_CHAIN, transport: http(EVENTS_RPC_URL) })

const readChainEvents = async ({ loanContract, loanId, vault }: LoanHistoryRequest, fromBlock: bigint, toBlock: bigint): Promise<Omit<LoanHistory, 'through'>> => {
    const inRange = <TEvent>(query: (from: bigint, to: bigint) => Promise<readonly TEvent[]>) => getContractEventsInBlockRange({ fromBlock, query, toBlock })
    const [withdrawals, transfers, repayments] = await Promise.all([
        inRange((from, to) => eventsClient.getContractEvents({ abi: PWN_CROWDSOURCE_LENDER_VAULT_ABI, address: vault, eventName: 'Withdraw', fromBlock: from, strict: true, toBlock: to })),
        inRange((from, to) => eventsClient.getContractEvents({ abi: erc20Abi, address: vault, eventName: 'Transfer', fromBlock: from, strict: true, toBlock: to })),
        inRange((from, to) => eventsClient.getContractEvents({ abi: PWN_LOAN_ABI, address: loanContract, args: { loanId }, eventName: 'LOANRepaid', fromBlock: from, strict: true, toBlock: to })),
    ])
    return {
        repayments: await Promise.all(repayments.map(async ({ args, blockNumber, logIndex }) => ({
            amount: args.repaymentAmount,
            blockNumber,
            logIndex,
            newPrincipal: args.newPrincipal,
            timestamp: (await eventsClient.getBlock({ blockNumber })).timestamp,
        }))),
        transfers: transfers.map(({ args, blockNumber, logIndex }) => ({ blockNumber, from: args.from, logIndex, shares: args.value, to: args.to })),
        withdrawals: withdrawals.map(({ args, blockNumber, logIndex }) => ({ assets: args.assets, blockNumber, logIndex, owner: args.owner, shares: args.shares })),
    }
}

// What this page already read, so later refreshes only read newer blocks.
let newest: { key: string, history: LoanHistory } | undefined
let reading: Promise<unknown> = Promise.resolve()

const readNext = async (request: LoanHistoryRequest): Promise<LoanHistory> => {
    const key = [request.vault.toLowerCase(), request.loanContract.toLowerCase(), request.loanId, request.startBlock].join(':')
    const known = newest?.key === key
        ? newest.history
        : await fetchPlatformHistory(request) ?? { repayments: [], through: request.startBlock - 1n, transfers: [], withdrawals: [] }
    const history = await extendLoanHistory(known, request.toBlock, (from, to) => readChainEvents(request, from, to))
    newest = { history, key }
    return history
}

/**
 * The loan's repayments and its vault's withdrawals and share transfers, from its start through `toBlock`.
 * One read at a time, so the next one builds on it instead of fetching the same events.
 */
export const readLoanHistory = (request: LoanHistoryRequest): Promise<LoanHistory> => {
    const next = reading.then(() => readNext(request))
    reading = next.catch(() => undefined)
    return next
}

/** Another read starts from the platform's events again. Call this when the events turned out not to match the chain. */
export const forgetLoanHistory = () => { newest = undefined }
