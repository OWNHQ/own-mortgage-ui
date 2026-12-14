import { describe, expect, test } from 'bun:test'
import { zeroAddress, type Address } from 'viem'
import { calculateLenderClaim, getLenderClaimExitMode, lenderShareSources, walletTransfers, type LenderClaimLoan, type LenderClaimRepayment, type LenderClaimTransfer, type LenderClaimWithdrawal } from '../app/lib/lender-claim'
import { loanDebtAt, type LoanDebtInput } from '../app/lib/loan-deadline'

const wallet = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as Address
const A = wallet(0xa), B = wallet(0xb), C = wallet(0xc), REST = wallet(0xf), STRANGER = wallet(0x5)
const YEAR = 365n * 24n * 60n * 60n
const abs = (value: bigint) => value < 0n ? -value : value

/** The vault and loan as the contracts behave: ERC-4626 shares with a virtual share and asset, and interest paid before principal. */
function chain(deposits: [Address, bigint][], { cash = 0n, apr = 0n }: { cash?: bigint; apr?: bigint } = {}) {
    const shares = new Map(deposits.map(([owner, amount]) => [owner as string, amount]))
    const principal = [...shares.values()].reduce((sum, value) => sum + value, 0n) - cash
    const loan: LenderClaimLoan = { principal, startTimestamp: 1_000_000n, apr, aprDecimals: 4n }
    let state: LoanDebtInput = { principal, pastAccruedInterest: 0n, lastUpdateTimestamp: loan.startTimestamp, apr, aprDecimals: 4n }
    let now = loan.startTimestamp, block = 100n, liquid = cash
    const repayments: LenderClaimRepayment[] = [], withdrawals: LenderClaimWithdrawal[] = [], transfers: LenderClaimTransfer[] = []
    const supply = () => [...shares.values()].reduce((sum, value) => sum + value, 0n)
    const debt = () => state.principal === 0n ? 0n : loanDebtAt(state, now)
    const value = (owner: Address) => (shares.get(owner) ?? 0n) * (liquid + debt() + 1n) / (supply() + 1n)
    const maxWithdraw = (owner: Address) => value(owner) < liquid ? value(owner) : liquid
    const at = () => ({ blockNumber: ++block, logIndex: 0 })
    return {
        wait(seconds: bigint) { now += seconds },
        repay(amount: bigint) {
            const owed = debt(), interest = owed - state.principal, paid = amount > owed ? owed : amount
            const toInterest = paid < interest ? paid : interest
            state = { ...state, principal: state.principal - (paid - toInterest), pastAccruedInterest: interest - toInterest, lastUpdateTimestamp: now }
            liquid += paid
            repayments.push({ ...at(), amount: paid, newPrincipal: state.principal, timestamp: now })
        },
        withdraw(owner: Address, assets: bigint) {
            if (assets > maxWithdraw(owner)) throw new Error('ERC4626: withdraw more than max')
            const price = liquid + debt() + 1n, burned = (assets * (supply() + 1n) + price - 1n) / price
            shares.set(owner, shares.get(owner)! - burned)
            liquid -= assets
            withdrawals.push({ ...at(), owner, assets, shares: burned })
        },
        transfer(from: Address, to: Address, amount: bigint) {
            shares.set(from, shares.get(from)! - amount)
            shares.set(to, (shares.get(to) ?? 0n) + amount)
            transfers.push({ ...at(), from, to, shares: amount })
        },
        calculate: (owner: Address) => calculateLenderClaim({
            owner, loan, repayments, withdrawals, transfers, currentLiquidAssets: liquid, currentTotalShares: supply(), onChainMaxWithdraw: maxWithdraw(owner),
            currentShares: new Map([owner, ...lenderShareSources(owner, transfers)].map(address => [address, shares.get(address) ?? 0n])),
        }),
        claimable(owner: Address) { return this.calculate(owner).claimableAssets },
        claim(owner: Address) { const amount = this.claimable(owner); if (amount > 0n) this.withdraw(owner, amount); return amount },
        shares: (owner: Address) => shares.get(owner) ?? 0n,
        owners: () => [...shares.keys()] as Address[],
        repayments, withdrawals, transfers, value, debt, liquid: () => liquid,
    }
}
// Amounts in cents: rounding in the vault moves single cents.
const usd = (amount: number) => BigInt(amount) * 100n
const near = (actual: bigint, expected: bigint) => expect(abs(actual - expected)).toBeLessThanOrEqual(3n)
const two = () => chain([[A, usd(10_000)], [B, usd(10_000)], [REST, usd(80_000)]])

describe('calculateLenderClaim', () => {
    test.each([
        ['nothing', 0, 2_000, 2_000],
        ['their part', 1_000, 2_000, 1_000],
        ['more than their part, directly on the contract', 1_500, 2_000, 500],
    ])('two 10%% lenders, two repayments of 10,000, one takes %s in between', (_, taken, first, second) => {
        const vault = two()
        vault.repay(usd(10_000))
        if (taken) vault.withdraw(B, usd(taken))
        vault.repay(usd(10_000))
        near(vault.claimable(A), usd(first))
        near(vault.claimable(B), usd(second))
        near(vault.calculate(B).cumulativeEntitlement, usd(2_000))
        expect(vault.calculate(B).userWithdrawnAssets).toBe(usd(taken))
    })

    test('a lender who redeemed everything early is owed nothing, and the others wait for the cash that is missing', () => {
        const vault = two()
        vault.repay(usd(12_000))
        vault.withdraw(B, vault.value(B))
        expect(vault.shares(B)).toBe(0n)
        expect(vault.claimable(B)).toBe(0n)
        near(vault.claimable(A), usd(1_200))
        // 10,000 left with B though only 1,200 was theirs: the rest of the vault can pay the others only in part for now.
        expect(vault.claimable(REST)).toBe(vault.liquid())
        vault.repay(usd(88_000))
        near(vault.claimable(A), usd(10_000))
        near(vault.claimable(REST), usd(80_000))
    })

    test('splits cash left in the vault at activation by shares', () => {
        const vault = chain([[A, 25n], [REST, 75n]], { cash: 20n })
        vault.repay(40n)
        expect(vault.calculate(A)).toMatchObject({ initialLiquidAssets: 20n, initialUserShares: 25n, initialTotalShares: 100n, cumulativeEntitlement: 15n, claimableAssets: 15n })
    })

    test('is limited by what the contract allows and the vault holds', () => {
        const input = { owner: A, loan: { principal: 100n, startTimestamp: 1n, apr: 0n, aprDecimals: 4n }, currentShares: new Map([[A as string, 50n]]), currentTotalShares: 100n,
            repayments: [{ amount: 100n, newPrincipal: 0n, timestamp: 2n, blockNumber: 10n, logIndex: 1 }], withdrawals: [], transfers: [] }
        expect(calculateLenderClaim({ ...input, currentLiquidAssets: 100n, onChainMaxWithdraw: 20n }).claimableAssets).toBe(20n)
        expect(calculateLenderClaim({ ...input, currentLiquidAssets: 100n, onChainMaxWithdraw: 90n }).claimableAssets).toBe(50n)
    })

    test('moving shares takes the same part of the unclaimed amount along', () => {
        const vault = two()
        vault.repay(usd(10_000))
        vault.transfer(B, C, usd(4_000))
        near(vault.claimable(B), usd(600))
        near(vault.claimable(C), usd(400))
        vault.repay(usd(10_000))
        near(vault.claimable(B), usd(1_200))
        near(vault.claimable(C), usd(800))
        near(vault.claimable(A), usd(2_000))
        // Back again: as if nothing had moved.
        vault.transfer(C, B, usd(4_000))
        near(vault.claimable(B), usd(2_000))
        expect(vault.claimable(C)).toBe(0n)
    })

    test('a new wallet cannot reset what was already taken', () => {
        const vault = two()
        vault.repay(usd(10_000))
        vault.withdraw(B, usd(1_500))
        vault.transfer(B, C, vault.shares(B))
        expect(vault.claimable(C)).toBe(0n)
        expect(vault.calculate(C).cumulativeEntitlement).toBe(0n)
        vault.transfer(C, STRANGER, vault.shares(C))
        vault.repay(usd(10_000))
        near(vault.claimable(STRANGER), usd(500))
    })

    test('a stranger sending dust changes nothing', () => {
        const vault = two()
        vault.repay(usd(10_000))
        vault.transfer(REST, STRANGER, 5n)
        vault.transfer(STRANGER, A, 1n)
        vault.transfer(A, A, 7n)
        vault.repay(usd(10_000))
        near(vault.claimable(A), usd(2_000))
    })

    test.each([0n, 400n])('claiming every month or only at the end pays everyone in full (APR %s)', apr => {
        const vault = chain([[A, usd(90_000)], [B, usd(90_000)]], { apr })
        let early = 0n
        for (let month = 0; month < 23; month++) {
            vault.wait(YEAR / 12n)
            vault.repay(usd(7_500))
            early += vault.claim(A)
        }
        vault.wait(YEAR / 12n)
        vault.repay(vault.debt())
        expect(vault.debt()).toBe(0n)
        const paid = vault.repayments.reduce((sum, event) => sum + event.amount, 0n)
        const first = early + vault.claimable(A), second = vault.claimable(B)
        expect(abs(first + second - paid)).toBeLessThan(60n)
        expect(abs(vault.claimable(A) - vault.value(A))).toBeLessThan(60n)
        // The vault splits interest by shares, and cash left in it keeps its shares: whoever waits earns slightly more.
        if (apr === 0n) expect(abs(first - second)).toBeLessThan(60n)
        else expect(Number(second - first) / Number(paid)).toBeLessThan(0.02)
        expect(second).toBeGreaterThanOrEqual(first - 60n)
    })

    test('random histories: claims add up to the vault\'s cash, never exceed the contract and end at the share values', () => {
        let seed = 20261214
        const random = (below: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % below }
        for (let run = 0; run < 300; run++) {
            const owners = Array.from({ length: 2 + random(5) }, (_, index) => wallet(index + 1))
            const vault = chain(owners.map(owner => [owner, usd(100 + random(100_000))]), { cash: BigInt(random(5_000)), apr: BigInt(random(1_500)) })
            for (let step = 0; step < 4 + random(20) && vault.debt() > 1_000n; step++) {
                const owner = vault.owners()[random(vault.owners().length)]!
                const action = random(10)
                if (action < 4) { vault.wait(BigInt(random(90) * 86_400)); vault.repay(1n + vault.debt() * BigInt(1 + random(30)) / 100n) }
                else if (action < 7) vault.claim(owner)
                // Directly on the contract, up to everything it allows.
                else if (action < 8) { const most = vault.value(owner) < vault.liquid() ? vault.value(owner) : vault.liquid(); if (most > 0n) vault.withdraw(owner, 1n + most * BigInt(random(100)) / 100n) }
                else if (vault.shares(owner) > 0n) vault.transfer(owner, wallet(1 + random(9)), 1n + vault.shares(owner) * BigInt(random(100)) / 100n)
                const unclaimed = vault.owners().map(address => vault.calculate(address)).map((claim, index) => {
                    expect(claim.claimableAssets).toBeLessThanOrEqual(vault.value(vault.owners()[index]!))
                    return claim.claimableAssets
                })
                // Amounts other lenders took too early make the rest add up to more than the cash, never to less.
                expect(unclaimed.reduce((sum, value) => sum + value, 0n)).toBeGreaterThanOrEqual(vault.liquid() - 60n)
            }
            vault.repay(vault.debt())
            for (const owner of vault.owners()) expect(abs(vault.claimable(owner) - vault.value(owner))).toBeLessThan(60n)
        }
    })

    test('rejects a history that does not add up', () => {
        const event = { blockNumber: 10n, logIndex: 1 }
        const input = { owner: A, loan: { principal: 100n, startTimestamp: 1n, apr: 0n, aprDecimals: 4n }, currentShares: new Map([[A as string, 50n]]), currentTotalShares: 100n, currentLiquidAssets: 40n, onChainMaxWithdraw: 40n, withdrawals: [], transfers: [],
            repayments: [{ ...event, amount: 40n, newPrincipal: 60n, timestamp: 2n }] }
        expect(calculateLenderClaim(input).claimableAssets).toBe(20n)
        expect(() => calculateLenderClaim({ ...input, repayments: [{ ...event, amount: 40n, newPrincipal: 50n, timestamp: 2n }] })).toThrow('repayment history')
        expect(() => calculateLenderClaim({ ...input, currentLiquidAssets: 39n })).toThrow('less than its history')
        expect(() => calculateLenderClaim({ ...input, transfers: [{ ...event, from: B, to: A, shares: 10n }] })).toThrow('Missing a share balance')
        expect(() => calculateLenderClaim({ ...input, transfers: [{ ...event, from: B, to: A, shares: 60n }], currentShares: new Map([[A as string, 50n], [B as string, 0n]]) })).toThrow('share history')
        expect(() => calculateLenderClaim({ ...input, currentShares: new Map([[A as string, 101n]]) })).toThrow('share balance')
    })
})

describe('lenderShareSources', () => {
    test('follows shares through wallets in any order and ignores where they went next', () => {
        const transfers = [{ from: C, to: B }, { from: B, to: A }, { from: A, to: REST }, { from: STRANGER, to: REST }]
        expect(lenderShareSources(A, transfers).sort()).toEqual([B, C].sort())
        expect(lenderShareSources(C, transfers)).toEqual([])
    })
})

describe('getLenderClaimExitMode', () => {
    test('uses withdraw only while the loan is running', () => {
        expect(getLenderClaimExitMode(2, 0n)).toBe('withdraw')
    })

    test('uses adjustable redeem for an ended credit-only position', () => {
        expect(getLenderClaimExitMode(0, 0n)).toBe('redeem')
        expect(getLenderClaimExitMode(3, 0n)).toBe('redeem')
    })

    test('uses wallet-only terminal redemption whenever collateral is bundled', () => {
        expect(getLenderClaimExitMode(4, 1n)).toBe('redeem-defaulted')
        expect(getLenderClaimExitMode(0, 1n)).toBe('redeem-defaulted')
    })
})

describe('walletTransfers', () => {
    const at = { blockNumber: 10n, logIndex: 1 }
    const burn = { ...at, from: A, to: zeroAddress, shares: 5n }

    test('leaves out the burns that withdrawals explain', () => {
        const move = { ...at, from: B, to: A, shares: 3n }
        expect(walletTransfers([burn, move, { ...move, shares: 0n }], [{ owner: A, shares: 5n }])).toEqual([move])
    })

    test('rejects mints and burns without a withdrawal', () => {
        expect(() => walletTransfers([{ ...burn, from: zeroAddress, to: A }], [])).toThrow('minted')
        expect(() => walletTransfers([burn], [])).toThrow('do not match')
        expect(() => walletTransfers([burn], [{ owner: B, shares: 5n }])).toThrow('do not match')
    })
})
