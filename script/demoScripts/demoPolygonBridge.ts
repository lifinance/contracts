/**
 * Demo: bridges USDC from Ethereum to Polygon through PolygonBridgeFacet on the staging diamond.
 * Run it to smoke-test a PolygonBridgeFacet deploy: `bunx tsx script/demoScripts/demoPolygonBridge.ts`.
 */

import { randomBytes } from 'crypto'

import { config } from 'dotenv'
import {
  type Abi,
  getAddress,
  getContract,
  parseAbi,
  parseUnits,
  toHex,
  zeroAddress,
} from 'viem'

import polygonConfig from '../../config/polygon.json'
import { ERC20__factory as ERC20 } from '../../typechain/factories/ERC20__factory'
import { PolygonBridgeFacet__factory as PolygonBridgeFacet } from '../../typechain/factories/PolygonBridgeFacet__factory'
import type { SupportedChain } from '../common/types'

import {
  ADDRESS_USDC_ETH,
  ensureAllowance,
  ensureBalance,
  executeTransaction,
  logBridgeDataStruct,
  setupEnvironment,
} from './utils/demoScriptHelpers'

config()

// Successful transactions
// USDC mainnet > polygon (staging, v2.0.0): https://etherscan.io/tx/0x874b1072a133e348008e1f166e0392ffd92ee3c5d4e8985901572d5f434345b7

const SRC_CHAIN = 'mainnet' satisfies SupportedChain
const DESTINATION_CHAIN_ID = 137n // Polygon PoS
const AMOUNT = parseUnits('0.1', 6) // 0.1 USDC
const USDC = getAddress(ADDRESS_USDC_ETH)

const ROOT_CHAIN_MANAGER_ABI = parseAbi([
  'function rootToChildToken(address) view returns (address)',
  'function tokenToType(address) view returns (bytes32)',
  'function typeToPredicate(bytes32) view returns (address)',
])

async function main() {
  const facetAbi = PolygonBridgeFacet.abi as Abi
  const { client, publicClient, walletAccount, lifiDiamondAddress } =
    await setupEnvironment(SRC_CHAIN, facetAbi)
  if (!lifiDiamondAddress) throw new Error('No staging LiFiDiamond on mainnet')
  const signerAddress = walletAccount.address
  console.info(`Wallet: ${signerAddress}, diamond: ${lifiDiamondAddress}`)

  const lifi = getContract({
    address: lifiDiamondAddress,
    abi: PolygonBridgeFacet.abi,
    client,
  })
  const usdc = getContract({
    address: USDC,
    abi: ERC20.abi,
    client,
  })

  const rootChainManager = getContract({
    address: getAddress(polygonConfig.rootChainManager[SRC_CHAIN]),
    abi: ROOT_CHAIN_MANAGER_ABI,
    client,
  })
  const tokenType = await rootChainManager.read.tokenToType([USDC])
  const predicate = await rootChainManager.read.typeToPredicate([tokenType])
  const childToken = await rootChainManager.read.rootToChildToken([USDC])
  console.info(
    `RootChainManager resolves USDC to predicate ${predicate}, child token ${childToken}`
  )

  await ensureBalance(usdc, signerAddress, AMOUNT)
  await ensureAllowance(
    usdc,
    signerAddress,
    lifiDiamondAddress,
    AMOUNT,
    publicClient
  )

  const bridgeData = {
    transactionId: toHex(randomBytes(32)),
    bridge: 'polygon',
    integrator: 'ACME Devs',
    referrer: zeroAddress,
    sendingAssetId: USDC,
    receiver: signerAddress,
    minAmount: AMOUNT,
    destinationChainId: DESTINATION_CHAIN_ID,
    hasSourceSwaps: false,
    hasDestinationCall: false,
  }
  logBridgeDataStruct(bridgeData)

  await executeTransaction(
    () => lifi.write.startBridgeTokensViaPolygonBridge([bridgeData]),
    'Starting bridge tokens via PolygonBridge',
    publicClient,
    true
  )
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error)
    process.exit(1)
  })
