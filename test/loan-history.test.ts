import { describe, expect, mock, test } from 'bun:test'

mock.module('~/assets/abis/v1.5/PWNCrowdsourceLenderVault', () => ({ default: [] }))
mock.module('~/assets/abis/v1.5/PWNLoan', () => ({ default: [] }))
mock.module('~/constants/proposalConstants', () => ({ PROPOSAL_CHAIN: undefined, PROPOSAL_CHAIN_ID: 1 }))
mock.module('~/lib/contract-events', () => ({ getContractEventsInBlockRange: async () => [] }))

const { extendLoanHistory, parsePlatformHistory } = await import('../app/lib/loan-history')

const VAULT = '0x77A63952572Dd0EAa7Fd21a3fDeaa80b4071A5e8'
const A = '0x00000000000000000000000000000000000000aa'
const B = '0x00000000000000000000000000000000000000bb'
const request = { loanContract: A, loanId: 63n, startBlock: 100n, toBlock: 1_000n, vault: VAULT } as const
const answer = () => ({
    ended: null,
    history: {
        creation: { blockNumber: '100' },
        loanId: '63',
        repayments: [{ blockNumber: '200', logIndex: 3, newPrincipal: '900', repaymentAmount: '120', timestamp: '5000' }],
        through: { blockNumber: '950' },
        transfers: [{ blockNumber: '300', from: A, logIndex: 1, to: B, value: '10' }],
        vault: VAULT.toLowerCase(),
        withdrawals: [{ assets: '7', blockNumber: '400', logIndex: 2, owner: A, shares: '6' }],
    },
})

describe('platform history', () => {
    test('reads the events the claim needs', () => {
        expect(parsePlatformHistory(answer(), request)).toEqual({
            repayments: [{ amount: 120n, blockNumber: 200n, logIndex: 3, newPrincipal: 900n, timestamp: 5000n }],
            through: 950n,
            transfers: [{ blockNumber: 300n, from: A, logIndex: 1, shares: 10n, to: B }],
            withdrawals: [{ assets: 7n, blockNumber: 400n, logIndex: 2, owner: A, shares: 6n }],
        })
    })

    test('ignores an empty, malformed or different answer', () => {
        const changed = (change: object) => ({ history: { ...answer().history, ...change } })
        for (const value of [
            undefined,
            { history: null },
            changed({ loanId: '64' }),
            changed({ vault: A }),
            changed({ creation: { blockNumber: '101' } }),
            changed({ transfers: undefined }),
            changed({ withdrawals: [{ assets: 'x', blockNumber: '400', logIndex: 2, owner: A, shares: '6' }] }),
            changed({ withdrawals: [{ assets: '7', blockNumber: '400', logIndex: 2, owner: 'nobody', shares: '6' }] }),
        ]) expect(parsePlatformHistory(value, request)).toBeUndefined()
    })
})

describe('extending the history', () => {
    const empty = { repayments: [], transfers: [], withdrawals: [] }
    const withdrawal = (blockNumber: bigint) => ({ assets: 1n, blockNumber, logIndex: 0, owner: A, shares: 1n }) as const

    test('reads recent blocks again, so a replaced event is dropped', async () => {
        const ranges: bigint[][] = []
        const history = await extendLoanHistory({ ...empty, through: 990n, withdrawals: [withdrawal(400n), withdrawal(950n)] }, 1_000n, async (from, to) => {
            ranges.push([from, to])
            return { ...empty, withdrawals: [withdrawal(960n)] }
        })
        expect(ranges).toEqual([[905n, 1_000n]])
        expect(history.withdrawals.map(event => event.blockNumber)).toEqual([400n, 960n])
        expect(history.through).toBe(1_000n)
    })

    test('splits a long gap into ranges the node accepts', async () => {
        const ranges: bigint[][] = []
        await extendLoanHistory({ ...empty, through: 99n }, 250_000n, async (from, to) => { ranges.push([from, to]); return empty })
        expect(ranges).toEqual([[100n, 100_099n], [100_100n, 200_099n], [200_100n, 250_000n]])
    })

    test('fails when a range cannot be read', async () => {
        await expect(extendLoanHistory({ ...empty, through: 99n }, 1_000n, async () => { throw new Error('refused') })).rejects.toThrow('refused')
    })
})
