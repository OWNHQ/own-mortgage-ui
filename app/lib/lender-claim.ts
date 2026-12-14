// Copied from OWNHQ/own-shared, packages/sdk/src/loans/lender-claim.ts (@ownhq/sdk 0.14.0). Change it there first, then here.
import { zeroAddress, type Address } from 'viem'
import { loanDebtAt, type LoanDebtInput } from './loan-deadline'

interface ClaimEventPosition {
    blockNumber: bigint
    logIndex: number
}

export interface LenderClaimWithdrawal extends ClaimEventPosition {
    assets: bigint
    owner: Address
    shares: bigint
}

export interface LenderClaimRepayment extends ClaimEventPosition {
    amount: bigint
    /** The loan's principal after this repayment, as `LOANRepaid` reports it. */
    newPrincipal: bigint
    /** The repayment's block time, in seconds. */
    timestamp: bigint
}

/** Vault shares moved between two wallets. Burns belong to their withdrawal and are not transfers. */
export interface LenderClaimTransfer extends ClaimEventPosition {
    from: Address
    shares: bigint
    to: Address
}

/** The loan as it started: enough to know its debt at every repayment. */
export interface LenderClaimLoan extends Pick<LoanDebtInput, 'principal' | 'apr' | 'aprDecimals'> {
    startTimestamp: bigint
}

export interface CalculateLenderClaimParams {
    currentLiquidAssets: bigint
    currentTotalShares: bigint
    /** Shares held now by the lender and by every wallet `lenderShareSources` names. */
    currentShares: ReadonlyMap<string, bigint>
    loan: LenderClaimLoan
    onChainMaxWithdraw: bigint
    owner: Address
    repayments: readonly LenderClaimRepayment[]
    transfers: readonly LenderClaimTransfer[]
    withdrawals: readonly LenderClaimWithdrawal[]
}

export interface LenderClaimCalculation {
    claimableAssets: bigint
    /** What the lender's shares have been owed so far: withdrawn plus still unclaimed. */
    cumulativeEntitlement: bigint
    initialLiquidAssets: bigint
    initialTotalShares: bigint
    initialUserShares: bigint
    userWithdrawnAssets: bigint
}

export type LenderClaimExitMode = 'redeem' | 'redeem-defaulted' | 'withdraw'

export const RUNNING_LOAN_STATUS = 2

export const getLenderClaimExitMode = (loanStatus: number, totalCollateralAssets: bigint): LenderClaimExitMode => {
    if (loanStatus === RUNNING_LOAN_STATUS) return 'withdraw'
    return totalCollateralAssets > 0n ? 'redeem-defaulted' : 'redeem'
}

type ClaimEvent =
    | ({ type: 'repayment' } & LenderClaimRepayment)
    | ({ type: 'withdrawal' } & LenderClaimWithdrawal)
    | ({ type: 'transfer' } & LenderClaimTransfer)

const min = (...values: bigint[]) => values.reduce((smallest, value) => value < smallest ? value : smallest)
const sum = (values: readonly bigint[]) => values.reduce((total, value) => total + value, 0n)

/**
 * The other wallets the lender's shares may have come from, directly or through further wallets, in lower case.
 * A transfer brings along part of the sender's unclaimed amount, so those wallets have to be followed too.
 */
export function lenderShareSources(owner: Address, transfers: readonly Pick<LenderClaimTransfer, 'from' | 'to'>[]): Address[] {
    const found = new Set([owner.toLowerCase()])
    for (let size = 0; size !== found.size;) {
        size = found.size
        for (const { from, to } of transfers) if (found.has(to.toLowerCase())) found.add(from.toLowerCase())
    }
    found.delete(owner.toLowerCase())
    return [...found] as Address[]
}

/**
 * What a lender may withdraw from a running loan's vault without taking other lenders' money.
 *
 * Each wallet has an unclaimed amount: its part of the vault's cash.
 * - It starts as the cash left in the vault at activation, split by shares.
 * - A repayment is split by each wallet's part still in the loan: the value of its shares less its unclaimed amount.
 *   Splitting it by shares alone would be wrong, because a withdrawal burns shares while the wallet's part in the loan stays the same.
 * - A withdrawal is subtracted. One made directly on the contract may exceed the unclaimed amount and make it negative;
 *   later repayments fill that first.
 * - A share transfer moves the same fraction of the unclaimed amount, negative amounts included.
 *
 * The unclaimed amounts of all wallets add up to the vault's cash, and once the loan is fully repaid each equals the value of the
 * wallet's shares. An ended loan therefore needs no history: its vault already pays by shares.
 */
export function calculateLenderClaim({
    currentLiquidAssets,
    currentShares,
    currentTotalShares,
    loan,
    onChainMaxWithdraw,
    owner,
    repayments,
    transfers,
    withdrawals,
}: CalculateLenderClaimParams): LenderClaimCalculation {
    const wallets = [owner.toLowerCase(), ...lenderShareSources(owner, transfers)]
    const shares = new Map<string, bigint>()
    for (const wallet of wallets) {
        const held = currentShares.get(wallet)
        if (held === undefined) throw new Error('Missing a share balance for this claim.')
        shares.set(wallet, held)
    }
    for (const value of [currentLiquidAssets, currentTotalShares, onChainMaxWithdraw, ...shares.values(),
        ...repayments.map(event => event.amount), ...withdrawals.flatMap(event => [event.assets, event.shares]), ...transfers.map(event => event.shares)]) {
        if (value < 0n) throw new Error('Invalid negative claim accounting value.')
    }
    if (sum([...shares.values()]) > currentTotalShares) throw new Error('Invalid lender share balance.')

    const events: ClaimEvent[] = [
        ...repayments.map(event => ({ ...event, type: 'repayment' as const })),
        ...withdrawals.map(event => ({ ...event, type: 'withdrawal' as const })),
        ...transfers.map(event => ({ ...event, type: 'transfer' as const })),
    ].sort((a, b) => a.blockNumber < b.blockNumber ? -1 : a.blockNumber > b.blockNumber ? 1 : a.logIndex - b.logIndex)

    const add = (balances: Map<string, bigint>, wallet: string, value: bigint) => {
        const balance = balances.get(wallet)
        if (balance !== undefined) balances.set(wallet, balance + value)
    }

    // Undo the events to find the shares and cash at activation.
    for (const event of events) {
        if (event.type === 'withdrawal') add(shares, event.owner.toLowerCase(), event.shares)
        if (event.type === 'transfer') {
            add(shares, event.from.toLowerCase(), event.shares)
            add(shares, event.to.toLowerCase(), -event.shares)
        }
    }
    if ([...shares.values()].some(value => value < 0n)) throw new Error('Inconsistent lender share history.')
    const initialTotalShares = currentTotalShares + sum(withdrawals.map(event => event.shares))
    const initialUserShares = shares.get(wallets[0]!)!
    const initialLiquidAssets = currentLiquidAssets + sum(withdrawals.map(event => event.assets)) - sum(repayments.map(event => event.amount))
    if (initialLiquidAssets < 0n) throw new Error('The vault holds less than its history explains.')

    let totalShares = initialTotalShares
    let liquidAssets = initialLiquidAssets
    let state: LoanDebtInput = { principal: loan.principal, pastAccruedInterest: 0n, lastUpdateTimestamp: loan.startTimestamp, apr: loan.apr, aprDecimals: loan.aprDecimals }
    const unclaimed = new Map(wallets.map(wallet => [wallet, totalShares > 0n ? initialLiquidAssets * shares.get(wallet)! / totalShares : 0n]))

    for (const event of events) {
        if (event.type === 'repayment') {
            const debt = loanDebtAt(state, event.timestamp)
            if (event.amount <= 0n || event.amount > debt) throw new Error('Inconsistent repayment history.')
            if (totalShares > 0n) {
                for (const wallet of wallets) {
                    const inLoan = shares.get(wallet)! * (liquidAssets + debt) / totalShares - unclaimed.get(wallet)!
                    add(unclaimed, wallet, event.amount * inLoan / debt)
                }
            }
            // The contract takes accrued interest first, then principal.
            const interest = debt - state.principal
            const paidInterest = min(event.amount, interest)
            state = { ...state, principal: state.principal - (event.amount - paidInterest), pastAccruedInterest: interest - paidInterest, lastUpdateTimestamp: event.timestamp }
            if (state.principal !== event.newPrincipal) throw new Error('Inconsistent repayment history.')
            liquidAssets += event.amount
        } else if (event.type === 'withdrawal') {
            const wallet = event.owner.toLowerCase()
            if (event.shares > totalShares || event.assets > liquidAssets || event.shares > (shares.get(wallet) ?? totalShares)) throw new Error('Inconsistent withdrawal history.')
            totalShares -= event.shares
            liquidAssets -= event.assets
            add(shares, wallet, -event.shares)
            add(unclaimed, wallet, -event.assets)
        } else {
            const from = event.from.toLowerCase(), to = event.to.toLowerCase()
            const held = shares.get(from)
            if (from === to || event.shares === 0n || held === undefined) continue
            if (event.shares > held) throw new Error('Inconsistent share transfer history.')
            const moved = unclaimed.get(from)! * event.shares / held
            add(shares, from, -event.shares)
            add(unclaimed, from, -moved)
            add(shares, to, event.shares)
            add(unclaimed, to, moved)
        }
    }

    const remaining = unclaimed.get(wallets[0]!)!
    const userWithdrawnAssets = sum(withdrawals.filter(event => event.owner.toLowerCase() === wallets[0]).map(event => event.assets))
    return {
        claimableAssets: min(remaining > 0n ? remaining : 0n, onChainMaxWithdraw, currentLiquidAssets),
        // Negative only for a wallet that received shares from one that had taken too much: it is owed nothing yet.
        cumulativeEntitlement: remaining + userWithdrawnAssets > 0n ? remaining + userWithdrawnAssets : 0n,
        initialLiquidAssets,
        initialTotalShares,
        initialUserShares,
        userWithdrawnAssets,
    }
}

/**
 * Checks the vault's events since activation: shares are burned only by withdrawals and never minted.
 * Returns the moves between wallets, without the burns.
 */
export function walletTransfers(
    transfers: readonly LenderClaimTransfer[],
    withdrawals: readonly Pick<LenderClaimWithdrawal, 'owner' | 'shares'>[],
): LenderClaimTransfer[] {
    const isZero = (address: Address) => address.toLowerCase() === zeroAddress
    const moves = transfers.filter(event => event.shares > 0n)
    if (moves.some(event => isZero(event.from))) throw new Error('Vault shares were minted after activation.')
    const burned = new Map<string, bigint>()
    const count = (wallet: Address, shares: bigint) => burned.set(wallet.toLowerCase(), (burned.get(wallet.toLowerCase()) ?? 0n) + shares)
    for (const event of moves) if (isZero(event.to)) count(event.from, event.shares)
    for (const event of withdrawals) count(event.owner, -event.shares)
    if ([...burned.values()].some(shares => shares !== 0n)) throw new Error('Withdrawal and share-burn history do not match.')
    return moves.filter(event => !isZero(event.to))
}
