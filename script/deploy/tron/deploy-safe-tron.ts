#!/usr/bin/env -S bunx tsx
/**
 * Deploy a Safe (Gnosis Safe–style) multisig contract on Tron.
 *
 * Same flow as EVM deploy-safe.ts: deploy Safe implementation, deploy
 * SafeProxyFactory(singleton), then create a Safe proxy via
 * createProxyWithNonce(singleton, initializer, salt) and run setup(owners, threshold, ...).
 *
 * Uses Safe v1.4.1 artifacts from the fixed safe/london/ path, which is where
 * they are built; it does not follow the network's configured EVM version.
 * TVM is largely EVM-compatible; if deployment or execution fails, consider compiling
 * the Safe contracts with Tron’s solc and replacing the artifact paths.
 *
 * Reads owners from config/global.json (safeOwners) as EVM 0x addresses and converts
 * them to Tron base58 for TVM ABI encoding (same 20-byte identity on-chain). Updates
 * config/networks.json with tron.safeAddress (base58).
 */
import * as fs from 'fs'
import * as path from 'path'

import {
  TronContractDeployer,
  createTronWeb,
  evm20HexStringToTronBase58,
  estimateEnergyAndFeeLimit,
  evmHexToTronBase58,
  getTronRPCConfig,
  promptEnergyRentalReminder,
  resolveTronWebRpcUrlToFullHost,
  tronAddressToHex,
  tronProxyCreationHexToBase58,
  type IForgeArtifact,
  type TronTvmNetworkName,
} from '@lifi/tron-devkit'
import { defineCommand } from 'citty'
import { consola } from 'consola'
import type { TronWeb } from 'tronweb'

import globalConfig from '../../../config/global.json'
import networks from '../../../config/networks.json'
import { sleep } from '../../utils/delay'
import { isEntrypoint } from '../../utils/is-entrypoint'
import { getEnvVar } from '../../utils/utils'
import { isTestnetNetwork } from '../../utils/viemScriptHelpers'
import {
  flagIsOn,
  readBooleanFlag,
  refuseAmbiguousFlags,
  runMain,
} from '../safe/cli-flags'
import { assertSafeThresholdFloor } from '../safe/safe-deploy-guards'
import { retryWithRateLimit } from '../shared/rateLimit.js'

import { assertTronToolchainOrThrow } from './assertTronToolchain.js'
import {
  CREATE_PROXY_SAFETY_MARGIN,
  TRON_DEPLOY_NETWORK,
  TRON_SAFE_ARTIFACTS_BASE,
  TRON_SAFE_DEPLOY_TEMP_JSON_PATH,
  TRON_SAFE_PROXY_CREATION_TOPIC_HEX,
  TRON_SAFE_PROXY_FACTORY_ABI,
  TRON_SAFE_SETUP_ABI,
} from './constants.js'
import type { ITronSafeTemp } from './types.js'

// 1.2x the energy estimate: enough headroom that a tight estimate still lands,
// without reserving TRX the deploy will not spend.
const DEFAULT_SAFETY_MARGIN = 1.2

function readTronSafeTemp(): ITronSafeTemp | null {
  try {
    if (!fs.existsSync(TRON_SAFE_DEPLOY_TEMP_JSON_PATH)) return null
    const raw = fs.readFileSync(TRON_SAFE_DEPLOY_TEMP_JSON_PATH, 'utf8')
    const data = JSON.parse(raw) as ITronSafeTemp
    return data
  } catch {
    return null
  }
}

function writeTronSafeTemp(data: ITronSafeTemp): void {
  fs.writeFileSync(
    TRON_SAFE_DEPLOY_TEMP_JSON_PATH,
    JSON.stringify(data, null, 2),
    'utf8'
  )
}

function removeTronSafeTemp(): void {
  try {
    if (fs.existsSync(TRON_SAFE_DEPLOY_TEMP_JSON_PATH))
      fs.unlinkSync(TRON_SAFE_DEPLOY_TEMP_JSON_PATH)
  } catch {
    // ignore
  }
}

function loadSafeArtifacts(): {
  safe: IForgeArtifact
  factory: IForgeArtifact
} {
  const safePath = path.join(
    TRON_SAFE_ARTIFACTS_BASE,
    'Safe_flattened.sol',
    'Safe.json'
  )
  const factoryPath = path.join(
    TRON_SAFE_ARTIFACTS_BASE,
    'SafeProxyFactory_flattened.sol',
    'SafeProxyFactory.json'
  )
  if (!fs.existsSync(safePath) || !fs.existsSync(factoryPath)) {
    throw new Error(
      `Safe artifacts not found. Run Foundry build in safe/london (e.g. forge build -C safe/london). Expected: ${safePath}, ${factoryPath}`
    )
  }
  const safe = JSON.parse(fs.readFileSync(safePath, 'utf8')) as IForgeArtifact
  const factory = JSON.parse(
    fs.readFileSync(factoryPath, 'utf8')
  ) as IForgeArtifact
  if (!safe.bytecode?.object || !factory.bytecode?.object) {
    throw new Error('Safe or Factory artifact missing bytecode.object')
  }
  return { safe, factory }
}

/** Encode setup(owners, threshold, zero, 0x, zero, zero, 0, zero) for Safe. Uses 0x addresses (EVM-style) so contract ABI encoder accepts them. */
function encodeSetup(
  tronWeb: TronWeb,
  ownersBase58: string[],
  threshold: number
): string {
  const zeroHex = '0x0000000000000000000000000000000000000000'
  const ownersHex = ownersBase58.map((b58) => tronAddressToHex(tronWeb, b58))
  const params = [
    { type: 'address[]', value: ownersHex },
    { type: 'uint256', value: threshold },
    { type: 'address', value: zeroHex },
    { type: 'bytes', value: '0x' },
    { type: 'address', value: zeroHex },
    { type: 'address', value: zeroHex },
    { type: 'uint256', value: 0 },
    { type: 'address', value: zeroHex },
  ]
  const types = params.map((p) => p.type)
  const values = params.map((p) => p.value)
  return tronWeb.utils.abi.encodeParams(types, values)
}

function normalizeTopic(t: string | undefined): string {
  if (!t) return ''
  const hex = String(t).replace(/^0x/i, '').trim()
  return hex.toLowerCase()
}

/** Parse ProxyCreation(proxy, singleton) from Tron tx log. Topic1 is proxy address (32-byte padded hex); we return TRON hex (41 + 20 bytes); caller converts to base58 (T...). */
function parseProxyCreationFromLogs(
  logs: { address?: string; topics?: string[]; data?: string }[]
): string | null {
  for (const log of logs) {
    const topics = log.topics ?? []
    const t0 = normalizeTopic(topics[0])
    if (t0 !== TRON_SAFE_PROXY_CREATION_TOPIC_HEX) continue
    const t1 = (topics[1] ?? '').replace(/^0x/i, '').trim()
    if (t1.length >= 40) {
      const addrHex = t1.slice(-40) // last 20 bytes (40 hex chars)
      return '41' + addrHex // TRON hex; base58 (T...) via tronWeb.address.fromHex
    }
  }
  return null
}

/** Fallback: try to get created proxy from TRON internal_transactions (transferTo_address). */
function parseProxyFromInternalTx(
  tronWeb: TronWeb,
  txInfo: {
    internal_transactions?: Array<{ transferTo_address?: string }>
  },
  factoryAddress: string,
  singletonAddress: string
): string | null {
  const internal = txInfo?.internal_transactions
  if (!Array.isArray(internal)) return null
  for (const it of internal) {
    const raw = (it.transferTo_address ?? '')
      .replace(/^0x/i, '')
      .replace(/^41/i, '')
    if (raw.length !== 40) continue
    const toBase58 = evmHexToTronBase58(tronWeb, '0x' + raw)
    if (toBase58 !== factoryAddress && toBase58 !== singletonAddress)
      return toBase58
  }
  return null
}

/**
 * Call getThreshold() on a Safe proxy and return the value, or null if the call fails.
 * Used to verify the Safe was properly initialized (threshold should be >= 1).
 */
async function verifySafeThreshold(
  tronWeb: TronWeb,
  safeAddressBase58: string
): Promise<number | null> {
  try {
    const issuer =
      (typeof tronWeb.defaultAddress?.base58 === 'string'
        ? tronWeb.defaultAddress.base58
        : typeof tronWeb.defaultAddress?.hex === 'string'
          ? tronWeb.defaultAddress.hex
          : '') || ''
    const result = await tronWeb.transactionBuilder.triggerConstantContract(
      safeAddressBase58,
      'getThreshold()',
      {},
      [],
      issuer
    )
    const hex = result?.constant_result?.[0]
    if (!hex || typeof hex !== 'string') return null
    const raw = hex.startsWith('0x') ? hex : `0x${hex}`
    if (raw.length < 66) return null
    return Number(BigInt(raw))
  } catch {
    return null
  }
}

/**
 * Call setup() on an existing Safe proxy (e.g. one that was created but never initialized).
 * Uses tron.safeAddress from config/networks.json. Does not deploy any new contracts.
 */
async function runSetupOnly(args: {
  tronWeb: TronWeb
  tronFullHost: string
  networksContent: Record<
    string,
    {
      safeAddress?: string
      safeSingletonAddress?: string
      safeProxyFactoryAddress?: string
    }
  >
  networksPath: string
  ownersBase58: string[]
  ownersEvm: string[]
  threshold: number
  dryRun: boolean
  safetyMargin: number
}): Promise<void> {
  const {
    tronWeb,
    tronFullHost,
    networksContent,
    ownersBase58,
    ownersEvm,
    threshold,
    dryRun,
    safetyMargin,
  } = args
  const safeAddress = (
    networksContent[TRON_DEPLOY_NETWORK] as { safeAddress?: string }
  )?.safeAddress?.trim()
  if (!safeAddress) {
    throw new Error(
      `tron.safeAddress is not set in config/networks.json. Set it to the existing Safe proxy address (base58) to run setup only.`
    )
  }

  consola.info(
    'Setup only: calling setup() on existing Safe proxy (no deployment).'
  )
  consola.info(`Safe proxy: ${safeAddress}`)
  consola.info(
    `Owners: ${ownersBase58.length}, threshold: ${threshold} (from config/global.json)`
  )
  ownersEvm.forEach((evmAddr, i) => {
    consola.info(`  ${i + 1}. ${ownersBase58[i]}  (EVM: ${evmAddr})`)
  })

  if (dryRun) {
    consola.info('[DRY RUN] Would call setup() on the Safe proxy.')
    return
  }

  await promptEnergyRentalReminder()
  await sleep(5000)

  const zeroHex = '0x0000000000000000000000000000000000000000'
  const ownersHex = ownersBase58.map((b58) => tronAddressToHex(tronWeb, b58))
  const setupParamsHex = encodeSetup(tronWeb, ownersBase58, threshold)

  const deployerBase58 =
    typeof tronWeb.defaultAddress?.base58 === 'string'
      ? tronWeb.defaultAddress.base58
      : ''
  if (!deployerBase58)
    throw new Error('Deployer address (base58) not available')

  const { feeLimitSun } = await estimateEnergyAndFeeLimit({
    fullHost: tronFullHost,
    tronWeb,
    contractAddressBase58: safeAddress,
    functionSelector:
      'setup(address[],uint256,address,bytes,address,address,uint256,address)',
    parameterHex: setupParamsHex,
    safetyMargin,
    minFeeLimitSun: 5_000_000,
    maxFeeLimitSun: 100_000_000,
    label: 'setup()',
  })

  const safeContract = tronWeb.contract(TRON_SAFE_SETUP_ABI, safeAddress)
  await sleep(3000)
  const txId = await retryWithRateLimit(
    () =>
      safeContract
        .setup(
          ownersHex,
          threshold,
          zeroHex,
          '0x',
          zeroHex,
          zeroHex,
          0,
          zeroHex
        )
        .send({
          feeLimit: feeLimitSun,
          shouldPollResponse: true,
        }),
    3,
    10000,
    (attempt, delay) =>
      consola.warn(
        `Rate limit or connection issue, retry ${attempt}/3 in ${
          delay / 1000
        }s...`
      )
  )
  const txIdStr = typeof txId === 'string' && txId ? txId : String(txId ?? '')
  if (!txIdStr) throw new Error('setup() did not return a transaction ID')
  consola.success(`setup() transaction: ${txIdStr}`)

  await sleep(5000)
  const onChainThreshold = await verifySafeThreshold(tronWeb, safeAddress)
  if (onChainThreshold !== null) {
    if (onChainThreshold === 0) {
      consola.warn(
        'getThreshold() still 0 after setup(). Check the transaction; setup may have reverted.'
      )
    } else {
      consola.success(`Verified Safe threshold: ${onChainThreshold}`)
    }
  }
}

async function run(options: {
  threshold: number
  dryRun: boolean
  allowOverride: boolean
  safetyMargin: number
  setupOnly?: boolean
  safeSingletonAddress?: string
  safeProxyFactoryAddress?: string
}) {
  const ownersFromConfig = (globalConfig as { safeOwners?: string[] })
    .safeOwners
  if (!Array.isArray(ownersFromConfig) || ownersFromConfig.length === 0) {
    throw new Error(
      'config/global.json must have safeOwners (array of 0x addresses)'
    )
  }
  const ownersEvm = ownersFromConfig as string[]
  const threshold = options.threshold
  if (threshold < 1 || threshold > ownersEvm.length) {
    throw new Error(
      `Threshold must be between 1 and ${ownersEvm.length} (number of owners)`
    )
  }

  const thresholdFloor = assertSafeThresholdFloor({
    network: TRON_DEPLOY_NETWORK,
    threshold,
    isTestnet: isTestnetNetwork(TRON_DEPLOY_NETWORK),
  })
  consola.info(
    `Threshold ${threshold} clears the ${thresholdFloor.floor}-confirmation floor for ${TRON_DEPLOY_NETWORK}`
  )

  const privateKey = getEnvVar('PRIVATE_KEY_PRODUCTION')
  const tvmKey = TRON_DEPLOY_NETWORK as TronTvmNetworkName
  const { rpcUrl, headers } = getTronRPCConfig(tvmKey, false)
  const tronFullHost = resolveTronWebRpcUrlToFullHost(rpcUrl, tvmKey)
  const tronWeb = createTronWeb({
    rpcUrl,
    networkKey: tvmKey,
    privateKey,
    headers,
  })
  const ownersBase58 = ownersEvm.map((addr) =>
    evm20HexStringToTronBase58(tronWeb, addr)
  )

  const networksPath = path.join(process.cwd(), 'config', 'networks.json')
  const networksContent = JSON.parse(
    fs.readFileSync(networksPath, 'utf8')
  ) as Record<
    string,
    {
      safeAddress?: string
      safeSingletonAddress?: string
      safeProxyFactoryAddress?: string
    }
  >

  if (options.setupOnly) {
    await runSetupOnly({
      tronWeb,
      tronFullHost,
      networksContent,
      networksPath,
      ownersBase58,
      ownersEvm,
      threshold,
      dryRun: options.dryRun,
      safetyMargin: options.safetyMargin,
    })
    return
  }

  const existing = (networks as Record<string, { safeAddress?: string }>)[
    TRON_DEPLOY_NETWORK
  ]?.safeAddress
  if (
    existing &&
    existing.length > 0 &&
    existing !== '0x0000000000000000000000000000000000000000' &&
    !options.allowOverride
  ) {
    throw new Error(
      `Safe already set for tron in networks.json: ${existing}. Use --allowOverride to replace.`
    )
  }

  const deployer = new TronContractDeployer({
    fullHost: rpcUrl,
    tvmNetworkKey: tvmKey,
    privateKey,
    headers,
    dryRun: options.dryRun,
    safetyMargin: options.safetyMargin,
  })

  consola.info('Deploying Safe (Gnosis Safe–style) on Tron')
  consola.info(`Deployer: ${tronWeb.defaultAddress.base58}`)
  consola.info(
    `Owners (EVM→Tron base58): ${ownersBase58.length}, threshold: ${threshold}, safetyMargin: ${options.safetyMargin}`
  )
  consola.info('Safe owners (Tron base58 addresses):')
  ownersEvm.forEach((evmAddr, i) => {
    consola.info(`  ${i + 1}. ${ownersBase58[i]}  (EVM: ${evmAddr})`)
  })

  const { safe: safeArtifact, factory: factoryArtifact } = loadSafeArtifacts()

  if (options.dryRun) {
    consola.info(
      '[DRY RUN] Would deploy Safe impl, SafeProxyFactory, and create Safe proxy with setup().'
    )
    return
  }

  await promptEnergyRentalReminder()

  // Delay before first RPC to avoid 429 rate limits
  await sleep(10000)

  const tempState = readTronSafeTemp()
  const existingSingleton =
    options.safeSingletonAddress?.trim() ||
    process.env.TRON_SAFE_SINGLETON_ADDRESS?.trim() ||
    tempState?.safeSingletonAddress?.trim()
  const existingFactory =
    options.safeProxyFactoryAddress?.trim() ||
    process.env.TRON_SAFE_PROXY_FACTORY_ADDRESS?.trim() ||
    tempState?.safeProxyFactoryAddress?.trim()

  let singletonAddress: string
  let factoryAddress: string

  if (existingSingleton && existingFactory) {
    consola.info(
      `Using existing Safe impl: ${existingSingleton} and Factory: ${existingFactory} (skip deploy)`
    )
    singletonAddress = existingSingleton
    factoryAddress = existingFactory
    const fromFlagsOrEnv =
      options.safeSingletonAddress && options.safeProxyFactoryAddress
    if (fromFlagsOrEnv) {
      writeTronSafeTemp({
        safeSingletonAddress: singletonAddress,
        safeProxyFactoryAddress: factoryAddress,
      })
      consola.info(
        'Saved singleton/factory to temp file for this run (not written to networks.json).'
      )
    }
    await sleep(3000)
  } else {
    // 1) Deploy Safe implementation (no constructor)
    if (!existingSingleton) {
      consola.info('Deploying Safe implementation...')
      // The toolchain check, not `assertTronDeploymentRecordable`: these are
      // third-party Safe artifacts built separately by `forge build -C
      // safe/london` and never written to the deployment log, so recordability
      // is not the applicable question — and that assert validates constructor
      // args against the artifact ABI, which for the committed
      // SafeProxyFactory build declares none while its source declares one. It
      // refused every run, environment-independently.
      assertTronToolchainOrThrow()
      const safeResult = await deployer.deployContract(safeArtifact, [])
      singletonAddress = safeResult.contractAddress
      consola.success(`Safe implementation: ${singletonAddress}`)
      writeTronSafeTemp({
        ...readTronSafeTemp(),
        safeSingletonAddress: singletonAddress,
      })
      await sleep(8000)
    } else {
      singletonAddress = existingSingleton
      consola.info(`Using existing Safe implementation: ${singletonAddress}`)
    }

    // 2) Deploy SafeProxyFactory(singleton)
    if (!existingFactory) {
      consola.info('Deploying SafeProxyFactory...')
      assertTronToolchainOrThrow()
      const factoryResult = await deployer.deployContract(factoryArtifact, [
        singletonAddress,
      ])
      factoryAddress = factoryResult.contractAddress
      consola.success(`SafeProxyFactory: ${factoryAddress}`)
      writeTronSafeTemp({
        ...readTronSafeTemp(),
        safeSingletonAddress: singletonAddress,
        safeProxyFactoryAddress: factoryAddress,
      })
      await sleep(8000)
    } else {
      factoryAddress = existingFactory
      consola.info(`Using existing SafeProxyFactory: ${factoryAddress}`)
      await sleep(3000)
    }
  }

  // 3) Encode setup and call createProxyWithNonce (owners in Tron base58 for TVM ABI)
  const initializer = encodeSetup(tronWeb, ownersBase58, threshold)
  const deployerHex =
    typeof tronWeb.defaultAddress.hex === 'string'
      ? tronWeb.defaultAddress.hex.replace(/^41/, '')
      : ''
  const salt =
    BigInt(Date.now()) ^ BigInt.asUintN(64, BigInt('0x' + deployerHex))

  const factoryContract = tronWeb.contract(
    [...TRON_SAFE_PROXY_FACTORY_ABI, ...factoryArtifact.abi],
    factoryAddress
  )

  await sleep(8000)
  consola.info('Creating Safe proxy (createProxyWithNonce + setup)...')

  // Estimate energy and set fee limit so delegated energy is used first (cheaper deployment)
  await sleep(5000)
  const createProxyParamsHex = tronWeb.utils.abi.encodeParams(
    ['address', 'bytes', 'uint256'],
    [tronAddressToHex(tronWeb, singletonAddress), initializer, salt.toString()]
  )
  const { feeLimitSun } = await estimateEnergyAndFeeLimit({
    fullHost: tronFullHost,
    tronWeb,
    contractAddressBase58: factoryAddress,
    functionSelector: 'createProxyWithNonce(address,bytes,uint256)',
    parameterHex: createProxyParamsHex,
    safetyMargin: CREATE_PROXY_SAFETY_MARGIN,
    minFeeLimitSun: 5_000_000,
    maxFeeLimitSun: 100_000_000,
    label: 'createProxyWithNonce',
  })

  await sleep(5000)
  const singletonHex = tronAddressToHex(tronWeb, singletonAddress)
  const createTx = await retryWithRateLimit(
    () =>
      factoryContract
        .createProxyWithNonce(singletonHex, initializer, salt.toString())
        .send({
          feeLimit: feeLimitSun,
          shouldPollResponse: true,
        }),
    3,
    10000,
    (attempt, delay) =>
      consola.warn(
        `Rate limit (429) or connection issue, retry ${attempt}/3 in ${
          delay / 1000
        }s...`
      )
  )
  const txId =
    typeof createTx === 'string' && createTx ? createTx : String(createTx ?? '')
  if (!txId)
    throw new Error('createProxyWithNonce did not return a transaction ID')
  consola.info(`Transaction: ${txId}`)

  await sleep(8000)
  const txInfo = await tronWeb.trx.getTransactionInfo(txId)
  await sleep(5000)
  const logs = txInfo?.log ?? []
  const proxyHex = parseProxyCreationFromLogs(logs)
  const fromInternal =
    !proxyHex && txInfo
      ? parseProxyFromInternalTx(
          tronWeb,
          txInfo,
          factoryAddress,
          singletonAddress
        )
      : null
  let safeAddress: string
  if (proxyHex) {
    safeAddress = tronProxyCreationHexToBase58(tronWeb, proxyHex)
    consola.success(`Safe proxy: ${safeAddress}`)
  } else if (fromInternal) {
    safeAddress = fromInternal
    consola.success(`Safe proxy (from internal tx): ${safeAddress}`)
  } else {
    const txUrl = `https://tronscan.org/#/transaction/${txId}`
    consola.warn(
      'Could not parse ProxyCreation event; get the Safe proxy address from the transaction.'
    )
    consola.info(
      `Open: ${txUrl} → "Internal Transactions" or "Event Logs" tab for the new proxy address (base58, starts with T).`
    )
    const manual = await consola.prompt('Enter Safe proxy address (base58):', {
      type: 'text',
    })
    const manualStr = typeof manual === 'string' ? manual : String(manual ?? '')
    if (!manualStr.trim()) throw new Error('No Safe proxy address provided.')
    safeAddress = manualStr.trim()
  }

  // Verify Safe was initialized: getThreshold() should be >= 1
  await sleep(2000)
  const onChainThreshold = await verifySafeThreshold(tronWeb, safeAddress)
  if (onChainThreshold !== null) {
    if (onChainThreshold === 0) {
      consola.warn(
        'Safe getThreshold() returned 0. The Safe may not be properly initialized (setup() may have failed). Check the deployment transaction and consider redeploying.'
      )
    } else {
      consola.success(`Verified Safe threshold: ${onChainThreshold}`)
    }
  }

  // Update networks.json with final Safe proxy address only (do not persist singleton/factory)
  if (
    !networksContent[TRON_DEPLOY_NETWORK] ||
    typeof networksContent[TRON_DEPLOY_NETWORK] !== 'object'
  ) {
    throw new Error(
      `Missing or invalid networks.json entry for ${TRON_DEPLOY_NETWORK}`
    )
  }
  const networkEntry = networksContent[TRON_DEPLOY_NETWORK] as Record<
    string,
    unknown
  >
  networkEntry.safeAddress = safeAddress
  delete networkEntry.safeSingletonAddress
  delete networkEntry.safeProxyFactoryAddress
  fs.writeFileSync(
    networksPath,
    `${JSON.stringify(networksContent, null, 2)}\n`,
    'utf8'
  )
  consola.success(
    `Updated config/networks.json: tron.safeAddress = ${safeAddress}`
  )
  removeTronSafeTemp()
  consola.info('Removed temp file (deploy completed successfully).')
}

const main = defineCommand({
  plugins: [refuseAmbiguousFlags()],
  meta: {
    name: 'deploy-safe-tron',
    description:
      'Deploy a Safe (Gnosis Safe–style) multisig contract on Tron and set tron.safeAddress in networks.json',
  },
  args: {
    threshold: {
      type: 'string',
      description: 'Number of required confirmations (default: 3)',
      default: '3',
    },
    dryRun: {
      type: 'boolean',
      description: 'Do not send transactions',
    },
    allowOverride: {
      type: 'boolean',
      description:
        'Allow overwriting existing tron.safeAddress in networks.json',
    },
    safetyMargin: {
      type: 'string',
      description:
        'Energy estimate multiplier (default 1.2). Lower (e.g. 1.1) reduces required TRX but may cause deployment to fail if estimate is tight.',
    },
    safeSingletonAddress: {
      type: 'string',
      description:
        'Existing Safe implementation address (base58). If set with --safeProxyFactoryAddress, skips deploying Safe impl and Factory and only runs createProxyWithNonce.',
    },
    safeProxyFactoryAddress: {
      type: 'string',
      description:
        'Existing SafeProxyFactory address (base58). Use with --safeSingletonAddress to skip deploy and only create the Safe proxy.',
    },
    setupOnly: {
      type: 'boolean',
      description:
        'Only call setup() on the existing Safe at tron.safeAddress (no deployment). Use when the proxy was created but never initialized.',
    },
  },
  async run({ args }) {
    const threshold = Number(args.threshold)
    if (isNaN(threshold) || threshold < 1) {
      consola.error('Invalid --threshold; must be a positive integer.')
      process.exit(1)
    }
    const safetyMargin =
      args.safetyMargin === undefined
        ? DEFAULT_SAFETY_MARGIN
        : parseFloat(String(args.safetyMargin))
    if (isNaN(safetyMargin) || safetyMargin < 1 || safetyMargin > 3) {
      consola.error('Invalid --safetyMargin; must be a number between 1 and 3.')
      process.exit(1)
    }
    try {
      await run({
        threshold,
        dryRun: flagIsOn(args.dryRun),
        // Strict, as in the EVM twin: on overwrites tron.safeAddress in
        // networks.json. Absence is off here, so an unreadable value would flip
        // it from the safe direction to the dangerous one.
        allowOverride: readBooleanFlag(process.argv, {
          camel: 'allowOverride',
          kebab: 'allow-override',
        }),
        safetyMargin,
        // Strict: on calls setup() on the live Safe at tron.safeAddress and
        // takes a branch that never reaches the override guard.
        setupOnly: readBooleanFlag(process.argv, {
          camel: 'setupOnly',
          kebab: 'setup-only',
        }),
        safeSingletonAddress: args.safeSingletonAddress || undefined,
        safeProxyFactoryAddress: args.safeProxyFactoryAddress || undefined,
      })
      process.exit(0)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      consola.error('Deploy failed:', message)
      process.exit(1)
    }
  },
})

if (isEntrypoint(import.meta.url)) runMain(main)

export { run }
