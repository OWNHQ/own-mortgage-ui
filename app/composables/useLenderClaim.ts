import { useQuery } from '@tanstack/vue-query'
import { getBlockNumber, getPublicClient, readContracts } from '@wagmi/core/actions'
import { erc20Abi, type Address, type PublicClient } from 'viem'
import PWN_CROWDSOURCE_LENDER_VAULT_ABI from '~/assets/abis/v1.5/PWNCrowdsourceLenderVault'
import PWN_INSTALLMENTS_PRODUCT_ABI from '~/assets/abis/v1.5/PWNInstallmentsProduct'
import PWN_LOAN_ABI from '~/assets/abis/v1.5/PWNLoan'
import { wagmiConfig } from '~/config/appkit'
import { PROPOSAL_CHAIN_ID } from '~/constants/proposalConstants'
import { forgetLoanHistory, readLoanHistory } from '~/lib/loan-history'
import {
    calculateLenderClaim,
    getLenderClaimExitMode,
    lenderShareSources,
    walletTransfers,
    type LenderClaimExitMode,
    type LenderClaimLoan,
} from '~/lib/lender-claim'

export interface LenderClaimData {
    claimableAssets: bigint
    exitMode: LenderClaimExitMode
    isLoanActive: boolean
    loanStatus: number | null
    totalCollateralAssets: bigint
    userShares: bigint
}

/** The loan as it started. Its rate never changes while it runs. */
const readLoanTerms = async (client: PublicClient, loanContract: Address, loanId: bigint, startBlock: bigint): Promise<LenderClaimLoan> => {
    const [created, startTimestamp] = await Promise.all([
        client.getContractEvents({ abi: PWN_LOAN_ABI, address: loanContract, eventName: 'LOANCreated', args: { loanId }, fromBlock: startBlock, toBlock: startBlock, strict: true }),
        client.getBlock({ blockNumber: startBlock }).then(block => block.timestamp),
    ])
    if (created.length !== 1) throw new Error('The loan did not start at the configured block.')
    const { product, terms } = created[0]!.args
    const [[apr], aprDecimals] = await Promise.all([
        client.readContract({ abi: PWN_INSTALLMENTS_PRODUCT_ABI, address: product, functionName: 'loanData', args: [loanContract, loanId] }),
        client.readContract({ abi: PWN_INSTALLMENTS_PRODUCT_ABI, address: product, functionName: 'APR_DECIMALS' }),
    ])
    return { apr: BigInt(apr), aprDecimals: BigInt(aprDecimals), principal: terms.principal, startTimestamp }
}

export function useLenderClaim(
    vaultAddress: Address,
    owner: Ref<Address | undefined>,
    loanStartBlock?: bigint,
) {
    return useQuery({
        queryKey: computed(() => [
            'lenderClaim',
            PROPOSAL_CHAIN_ID,
            vaultAddress,
            owner.value?.toLowerCase(),
            loanStartBlock?.toString(),
        ]),
        enabled: computed(() => !!owner.value),
        refetchInterval: 60_000,
        staleTime: 30_000,
        queryFn: async (): Promise<LenderClaimData> => {
            if (!owner.value) {
                throw new Error('Wallet address is required to calculate a lender claim.')
            }

            const publicClient = getPublicClient(wagmiConfig, { chainId: PROPOSAL_CHAIN_ID })
            if (!publicClient) {
                throw new Error('Public client is not available.')
            }

            const currentBlock = await getBlockNumber(wagmiConfig, { chainId: PROPOSAL_CHAIN_ID })
            const [loanId, loanContract, creditAddress, currentUserShares, currentTotalShares, onChainMaxWithdraw, totalCollateralAssets] = await readContracts(wagmiConfig, {
                allowFailure: false,
                blockNumber: currentBlock,
                contracts: [
                    {
                        abi: PWN_CROWDSOURCE_LENDER_VAULT_ABI,
                        address: vaultAddress,
                        functionName: 'loanId',
                        chainId: PROPOSAL_CHAIN_ID,
                    },
                    {
                        abi: PWN_CROWDSOURCE_LENDER_VAULT_ABI,
                        address: vaultAddress,
                        functionName: 'loanContract',
                        chainId: PROPOSAL_CHAIN_ID,
                    },
                    {
                        abi: PWN_CROWDSOURCE_LENDER_VAULT_ABI,
                        address: vaultAddress,
                        functionName: 'asset',
                        chainId: PROPOSAL_CHAIN_ID,
                    },
                    {
                        abi: PWN_CROWDSOURCE_LENDER_VAULT_ABI,
                        address: vaultAddress,
                        functionName: 'balanceOf',
                        args: [owner.value],
                        chainId: PROPOSAL_CHAIN_ID,
                    },
                    {
                        abi: PWN_CROWDSOURCE_LENDER_VAULT_ABI,
                        address: vaultAddress,
                        functionName: 'totalSupply',
                        chainId: PROPOSAL_CHAIN_ID,
                    },
                    {
                        abi: PWN_CROWDSOURCE_LENDER_VAULT_ABI,
                        address: vaultAddress,
                        functionName: 'maxWithdraw',
                        args: [owner.value],
                        chainId: PROPOSAL_CHAIN_ID,
                    },
                    {
                        abi: PWN_CROWDSOURCE_LENDER_VAULT_ABI,
                        address: vaultAddress,
                        functionName: 'totalCollateralAssets',
                        chainId: PROPOSAL_CHAIN_ID,
                    },
                ],
            })

            if (loanId === 0n) {
                return {
                    claimableAssets: onChainMaxWithdraw,
                    exitMode: 'withdraw',
                    isLoanActive: false,
                    loanStatus: null,
                    totalCollateralAssets,
                    userShares: currentUserShares,
                }
            }
            if (loanStartBlock === undefined) {
                throw new Error(`Loan start block is not configured for vault ${vaultAddress}.`)
            }

            const loanStatus = await publicClient.readContract({
                abi: PWN_LOAN_ABI,
                address: loanContract,
                functionName: 'getLOANStatus',
                args: [loanId],
                blockNumber: currentBlock,
            })
            const exitMode = getLenderClaimExitMode(loanStatus, totalCollateralAssets)
            const atCurrentBlock = { abi: PWN_CROWDSOURCE_LENDER_VAULT_ABI, address: vaultAddress, blockNumber: currentBlock } as const
            const readLiquidAssets = () => publicClient.readContract({
                abi: erc20Abi,
                address: creditAddress,
                functionName: 'balanceOf',
                args: [vaultAddress],
                blockNumber: currentBlock,
            })
            const base = { exitMode, isLoanActive: true, loanStatus, totalCollateralAssets, userShares: currentUserShares }

            // An ended loan's vault pays by shares, so its history no longer matters.
            if (exitMode !== 'withdraw') {
                const [sharesValue, currentLiquidAssets] = await Promise.all([
                    publicClient.readContract({ ...atCurrentBlock, functionName: 'convertToAssets', args: [currentUserShares] }),
                    readLiquidAssets(),
                ])
                return { ...base, claimableAssets: sharesValue < currentLiquidAssets ? sharesValue : currentLiquidAssets }
            }

            const [loan, loanDetails, currentLiquidAssets, history] = await Promise.all([
                readLoanTerms(publicClient, loanContract, loanId, loanStartBlock),
                publicClient.readContract({
                    abi: PWN_LOAN_ABI,
                    address: loanContract,
                    functionName: 'getLOAN',
                    args: [loanId],
                    blockNumber: currentBlock,
                }),
                readLiquidAssets(),
                readLoanHistory({ loanContract, loanId, startBlock: loanStartBlock, toBlock: currentBlock, vault: vaultAddress }),
            ])
            const { repayments, withdrawals } = history

            try {
                const transfers = walletTransfers(history.transfers, withdrawals)
                // Every repayment updates the loan, so the last one has to match it.
                const lastRepayment = repayments.at(-1) ?? { newPrincipal: loan.principal, timestamp: loan.startTimestamp }
                if (loanDetails.principal !== lastRepayment.newPrincipal || BigInt(loanDetails.lastUpdateTimestamp) !== lastRepayment.timestamp) {
                    throw new Error('The repayment history is incomplete.')
                }

                const ownerAddress = owner.value
                const sources = lenderShareSources(ownerAddress, transfers)
                const sourceShares = await Promise.all(sources.map(wallet => publicClient.readContract({ ...atCurrentBlock, functionName: 'balanceOf', args: [wallet] })))

                const { claimableAssets } = calculateLenderClaim({
                    currentLiquidAssets,
                    currentShares: new Map([
                        [ownerAddress.toLowerCase(), currentUserShares],
                        ...sources.map((wallet, index) => [wallet.toLowerCase(), sourceShares[index]!] as const),
                    ]),
                    currentTotalShares,
                    loan,
                    onChainMaxWithdraw,
                    owner: ownerAddress,
                    repayments,
                    transfers,
                    withdrawals,
                })
                return { ...base, claimableAssets }
            } catch (error) {
                forgetLoanHistory()
                throw error
            }
        },
    })
}
