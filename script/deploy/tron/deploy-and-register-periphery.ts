#!/usr/bin/env -S bunx tsx

import { resolve } from 'path'

import {
  REGISTRATION_RPC_DELAY_MS,
  TRON_ZERO_ADDRESS,
  TronContractDeployer,
  createTronWeb,
  evmHexToTronBase58,
  loadForgeArtifact,
  tronAddressLikeToBase58,
  tronAddressToHex,
  tronRegistrationAddressToEvmHex,
  type ITronDeploymentConfig,
  type TronTvmNetworkName,
} from '@lifi/tron-devkit'
import { defineCommand } from 'citty'
import { consola } from 'consola'
import type { TronWeb } from 'tronweb'

import type { ExistingDeploymentMode, SupportedChain } from '../../common/types'
import { EnvironmentEnum } from '../../common/types'
import { getPrivateKeyForEnvironment } from '../../demoScripts/utils/demoScriptHelpers'
import type { IPeripheryRouteConfig } from '../../tasks/proposePeripheryWithWhitelist'
import { sleep } from '../../utils/delay'
import { normalizeAddressForNetwork } from '../../utils/normalizeAddressStringForViem'
import { redactUrls } from '../../utils/redactUrls'
import {
  getEnvVar,
  getRPCEnvVarName,
  assertDeploymentConfirmed,
  checkExistingDeployment,
  getContractAddress,
  getEnvironment,
  getNetworkConfig,
  readJsonFile,
  saveContractAddress,
  updateDiamondJsonPeriphery,
} from '../../utils/utils'
import {
  flagIsOn,
  readBooleanFlag,
  refuseAmbiguousFlags,
  runMain,
} from '../safe/cli-flags'
import { assertTicketPresent } from '../safe/proposal-intent'
import { ZERO_ADDRESS } from '../shared/constants.js'
import { getContractVersion } from '../shared/getContractVersion'
import { retryWithRateLimit } from '../shared/rateLimit.js'

import { buildForgeArtifactsOrThrow } from './assertTronToolchain'
import { getTronCorePeriphery } from './helpers/tronContractLists.js'
import {
  proposeTronPeripheryRegistrations,
  readTronWhitelistedSelectors,
  tronHasCode,
} from './propose-periphery-registrations.js'
import {
  assertTronDeploymentRecordable,
  getTronWallet,
  keepUnlessNamed,
  recordTronDeployment,
  tronExistingDeploymentMode,
  withTronDependencyCheck,
} from './tronUtils.js'

const ERC20_PROXY_ABI = [
  {
    name: 'setAuthorizedCaller',
    type: 'function' as const,
    inputs: [
      { name: 'caller', type: 'address' },
      { name: 'authorized', type: 'boolean' },
    ],
    outputs: [],
    stateMutability: 'nonpayable',
  },
  {
    name: 'authorizedCallers',
    type: 'function' as const,
    inputs: [{ name: '', type: 'address' }],
    outputs: [{ name: '', type: 'bool' }],
    stateMutability: 'view',
  },
] as const

function isVersionAtLeast(version: string, minimum: string): boolean {
  const v = version.split('.').map((part) => parseInt(part, 10))
  const m = minimum.split('.').map((part) => parseInt(part, 10))
  for (let i = 0; i < 3; i++) {
    const a = v[i] ?? 0
    const b = m[i] ?? 0
    if (a > b) return true
    if (a < b) return false
  }
  return true
}

async function ensureExecutorAuthorizedOnErc20Proxy(
  tronWeb: TronWeb,
  erc20ProxyAddress: string,
  executorAddress: string,
  erc20ProxyVersion: string,
  dryRun: boolean
): Promise<void> {
  if (!isVersionAtLeast(erc20ProxyVersion, '1.2.0')) return

  const erc20ProxyBase58 = tronAddressLikeToBase58(tronWeb, erc20ProxyAddress)
  const executorBase58 = tronAddressLikeToBase58(tronWeb, executorAddress)
  const contract = tronWeb.contract(ERC20_PROXY_ABI, erc20ProxyBase58)

  const isAuthorized = await contract.authorizedCallers(executorBase58).call()
  if (isAuthorized) {
    consola.info('Executor already authorized in ERC20Proxy')
    return
  }

  if (dryRun) {
    consola.info(
      `[DRY RUN] Would authorize Executor ${executorBase58} on ERC20Proxy ${erc20ProxyBase58}`
    )
    return
  }

  consola.info(
    `Authorizing Executor ${executorBase58} on ERC20Proxy ${erc20ProxyBase58}...`
  )
  const tx = await contract
    .setAuthorizedCaller(executorBase58, true)
    .send({ feeLimit: 10_000_000, shouldPollResponse: true })
  consola.success(`Executor authorized on ERC20Proxy (tx: ${tx})`)
}

/**
 * Deploy and register periphery contracts to Tron
 */
async function deployAndRegisterPeripheryImpl(options: {
  dryRun: boolean
  verbose: boolean
  skipConfirmation: boolean
  onlyContracts?: string[]
  registerOnly?: boolean
  forceRedeploy: boolean
}) {
  consola.start('TRON Periphery Contracts Deployment & Registration')
  if (!options.dryRun) assertTicketPresent()
  buildForgeArtifactsOrThrow()

  const environment = getEnvironment()

  // Load environment variables
  const dryRun = options.dryRun
  const verbose = options.verbose
  const onlyContracts = options.onlyContracts

  // Get network configuration from networks.json
  // Use tronshasta for staging/testnet, tron for production
  const networkName =
    environment === EnvironmentEnum.production ? 'tron' : 'tronshasta'
  let tronConfig
  try {
    tronConfig = getNetworkConfig(networkName as SupportedChain)
  } catch (error: any) {
    consola.error(redactUrls(error.message))
    consola.error(
      `Please ensure "${networkName}" network is configured in config/networks.json`
    )
    process.exit(1)
  }

  const network = networkName as SupportedChain

  // Get RPC URL from environment variable
  let rpcUrl: string
  try {
    const envVarName = getRPCEnvVarName(networkName)
    rpcUrl = getEnvVar(envVarName)
  } catch (error: any) {
    consola.error(
      `Failed to get RPC URL from environment variable: ${redactUrls(
        error.message
      )}`
    )
    consola.error(
      `Please ensure the RPC URL environment variable is set for ${networkName}`
    )
    process.exit(1)
  }

  // Get the correct private key based on environment
  let privateKey: string
  try {
    privateKey = getPrivateKeyForEnvironment(environment)
  } catch (error: any) {
    consola.error(redactUrls(error.message))
    consola.error(
      `Please ensure ${
        environment === EnvironmentEnum.production
          ? 'PRIVATE_KEY_PRODUCTION'
          : 'PRIVATE_KEY'
      } is set in your .env file`
    )
    process.exit(1)
  }

  const tvmKey = networkName as TronTvmNetworkName

  const tronWeb = createTronWeb({
    rpcUrl,
    networkKey: tvmKey,
    privateKey,
  })

  // Initialize deployer
  const config: ITronDeploymentConfig = {
    fullHost: rpcUrl,
    tvmNetworkKey: tvmKey,
    privateKey,
    verbose,
    dryRun,
    maxRetries: 3,
    confirmationTimeout: 120000,
  }

  const deployer = new TronContractDeployer(config)

  try {
    // Get network info
    const networkInfo = await deployer.getNetworkInfo()
    consola.info('Network Info:', {
      network: network.includes('shasta') ? 'Shasta Testnet' : 'Mainnet',
      rpcUrl: network,
      environment:
        environment === EnvironmentEnum.production ? 'PRODUCTION' : 'STAGING',
      address: networkInfo.address,
      balance: `${networkInfo.balance} TRX`,
      block: networkInfo.block,
    })

    if (networkInfo.balance < 100)
      consola.warn('Low balance detected. Deployment may fail.')

    // Check if LiFiDiamond exists
    const diamondAddress = await getContractAddress(network, 'LiFiDiamond')
    if (!diamondAddress) {
      consola.error('LiFiDiamond not found in deployment file')
      consola.error(
        'Please deploy core facets first using deploy-core-facets.ts'
      )
      process.exit(1)
    }

    consola.info(`\n LiFiDiamond address: ${diamondAddress}`)
    consola.info(
      `   Base58: ${tronAddressLikeToBase58(tronWeb, diamondAddress)}`
    )

    // Load configurations (Tron addresses under globalConfig.tronWallets via getTronWallet)
    const globalConfig = await readJsonFile<{
      refundWallet: string
      feeCollectorOwner: string
      withdrawWallet: string
      deployerWallet?: string
      tronWallets?: {
        refundWallet?: string
        feeCollectorOwner?: string
        withdrawWallet?: string
        deployerWallet?: string
      }
    }>(resolve(process.cwd(), 'config/global.json'))
    if (!globalConfig) throw new Error('Failed to load config/global.json')

    const globalConfigRecord = globalConfig as Record<string, unknown>

    if (!options.registerOnly) {
      consola.info('\n Deployment Plan:')
      consola.info('1. Deploy ERC20Proxy')
      consola.info('2. Deploy Executor (depends on ERC20Proxy)')
      consola.info('3. Deploy FeeCollector')
      consola.info('4. Deploy FeeForwarder')
      consola.info('5. Deploy TokenWrapper')
      consola.info('6. Deploy OutputValidator')
      consola.info('7. Deploy ReceiverOIF (depends on Executor)')
      consola.info(
        '8. Deploy LiFiTimelockController (if tron.safeAddress set; not registered with Diamond)'
      )
      consola.info(
        '9. Register periphery contracts with PeripheryRegistryFacet\n'
      )

      if (!dryRun)
        consola.info(
          'Tip: renting energy (e.g. from Zinergy.ag for 1 hour) reduces the TRX burned by the deploy.'
        )

      assertDeploymentConfirmed(environment, network, {
        skipConfirmation: options.skipConfirmation,
        broadcasts: !dryRun,
      })
    } else {
      consola.info(
        '\n Register-only mode: will register contract(s) from deployments file with the Diamond.\n'
      )
    }

    // Delay before first RPC to avoid 429 rate limits
    if (!dryRun) await sleep(10000)

    const deployedContracts: Record<string, string> = {}
    const deploymentResults: Array<{
      contract: string
      address: string
      txId: string
      cost: number
      version: string
    }> = []
    const deployedThisRun = (contract: string) =>
      deploymentResults.some(
        (r) =>
          r.contract === contract &&
          !['existing', 'FAILED', 'SKIPPED'].includes(r.txId)
      )
    const deployFlags = {
      proposeOnly: false,
      forceRedeploy: options.forceRedeploy,
    }
    // The code match ignores the dependency address a contract stores, so a reused one is
    // also checked against the dependency this run uses, and redeployed when it differs.
    const modeAfterDependency = (
      contract: string,
      dependency: string,
      getter: string
    ): ExistingDeploymentMode =>
      deployedThisRun(dependency)
        ? {
            kind: 'redeploy',
            reason: `${dependency} was deployed in this run and ${contract} is built against it`,
          }
        : withTronDependencyCheck(
            tronExistingDeploymentMode(deployFlags, contract, tronWeb),
            {
              tronWeb,
              getter,
              dependency,
              expected: async () =>
                deployedContracts[dependency] ||
                (await getContractAddress(network, dependency)),
            }
          )

    if (options.registerOnly) {
      consola.info(
        'Loading deployed contract addresses from deployments file...'
      )
      const toLoad: string[] =
        onlyContracts !== undefined && onlyContracts.length > 0
          ? onlyContracts
          : getTronCorePeriphery()
      for (const name of toLoad) {
        const addr = await getContractAddress(network, name)
        if (addr) deployedContracts[name] = addr
      }
      if (Object.keys(deployedContracts).length === 0) {
        consola.error(
          'No deployed addresses found for the specified contract(s). Run deploy first or check --only.'
        )
        process.exit(1)
      }
      consola.info(
        `Loaded ${
          Object.keys(deployedContracts).length
        } contract(s) for registration.`
      )
    } else {
      // 1. Deploy ERC20Proxy
      if (!onlyContracts || onlyContracts.includes('ERC20Proxy')) {
        consola.info('\n Deploying ERC20Proxy...')

        try {
          // Check if already deployed
          const erc20Deployment = await checkExistingDeployment(
            network,
            'ERC20Proxy',
            tronExistingDeploymentMode(deployFlags, 'ERC20Proxy', tronWeb)
          )

          if (
            erc20Deployment.exists &&
            erc20Deployment.address &&
            !erc20Deployment.shouldRedeploy
          ) {
            consola.info(
              `Using existing ERC20Proxy at: ${erc20Deployment.address}`
            )
            deployedContracts['ERC20Proxy'] = erc20Deployment.address

            const version = await getContractVersion('ERC20Proxy')
            deploymentResults.push({
              contract: 'ERC20Proxy',
              address: erc20Deployment.address,
              txId: 'existing',
              cost: 0,
              version,
            })
          } else {
            // Deploy new ERC20Proxy (no existing deployment or redeploy requested)
            const artifact = await loadForgeArtifact('ERC20Proxy')
            const version = await getContractVersion('ERC20Proxy')

            const ownerHex = tronAddressToHex(tronWeb, networkInfo.address)
            const constructorArgs = [ownerHex, ZERO_ADDRESS]

            consola.info(
              ` Using owner: ${networkInfo.address} (hex: ${ownerHex})`
            )
            consola.info(
              ' Executor pre-authorization skipped at deploy (Tron); will authorize after Executor deploy'
            )
            consola.info(`Version: ${version}`)

            assertTronDeploymentRecordable(
              artifact,

              constructorArgs,

              'ERC20Proxy',

              network
            )

            const result = await deployer.deployContract(
              artifact,
              constructorArgs
            )

            deployedContracts['ERC20Proxy'] = result.contractAddress
            deploymentResults.push({
              contract: 'ERC20Proxy',
              address: result.contractAddress,
              txId: result.transactionId,
              cost: result.actualCost.trxCost,
              version,
            })

            consola.success(
              ` ERC20Proxy deployed to: ${result.contractAddress}`
            )
            consola.info(`Transaction: ${result.transactionId}`)
            consola.info(`Cost: ${result.actualCost.trxCost} TRX`)

            if (!dryRun) {
              await saveContractAddress(
                network,
                'ERC20Proxy',
                result.contractAddress
              )
              await recordTronDeployment({
                contractName: 'ERC20Proxy',
                network,
                address: result.contractAddress,
                version,
                artifact,
                constructorArgs,
                verified: false,
              })
            }
          }

          if (!dryRun) await sleep(8000)
        } catch (error: any) {
          consola.error(
            ` Failed to deploy ERC20Proxy:`,
            redactUrls(error.message)
          )
          process.exit(1)
        }
      }

      // 2. Deploy Executor (depends on ERC20Proxy)
      if (!onlyContracts || onlyContracts.includes('Executor')) {
        consola.info('\n Deploying Executor...')

        try {
          // Check if already deployed
          const executorDeployment = await checkExistingDeployment(
            network,
            'Executor',
            modeAfterDependency('Executor', 'ERC20Proxy', 'erc20Proxy')
          )

          if (
            executorDeployment.exists &&
            executorDeployment.address &&
            !executorDeployment.shouldRedeploy
          ) {
            consola.info(
              `Using existing Executor at: ${executorDeployment.address}`
            )
            deployedContracts['Executor'] = executorDeployment.address

            const version = await getContractVersion('Executor')
            deploymentResults.push({
              contract: 'Executor',
              address: executorDeployment.address,
              txId: 'existing',
              cost: 0,
              version,
            })
          } else {
            // Deploy new Executor (no existing deployment or redeploy requested)
            const artifact = await loadForgeArtifact('Executor')
            const version = await getContractVersion('Executor')

            const erc20ProxyAddress =
              deployedContracts['ERC20Proxy'] ||
              (await getContractAddress(network, 'ERC20Proxy'))
            if (!erc20ProxyAddress)
              throw new Error('ERC20Proxy address not found')

            // Convert addresses to hex format for constructor
            const erc20ProxyHex = erc20ProxyAddress.startsWith('0x')
              ? erc20ProxyAddress
              : tronAddressToHex(tronWeb, erc20ProxyAddress)
            const refundWalletHex = tronRegistrationAddressToEvmHex(
              tronWeb,
              getTronWallet(globalConfigRecord, 'refundWallet')
            )

            const constructorArgs = [erc20ProxyHex, refundWalletHex]

            consola.info(`Using ERC20Proxy: ${erc20ProxyAddress}`)
            consola.info(`Using refundWallet: ${refundWalletHex}`)
            consola.info(`Version: ${version}`)

            assertTronDeploymentRecordable(
              artifact,

              constructorArgs,

              'Executor',

              network
            )

            const result = await deployer.deployContract(
              artifact,
              constructorArgs
            )

            deployedContracts['Executor'] = result.contractAddress
            deploymentResults.push({
              contract: 'Executor',
              address: result.contractAddress,
              txId: result.transactionId,
              cost: result.actualCost.trxCost,
              version,
            })

            consola.success(`Executor deployed to: ${result.contractAddress}`)
            consola.info(`Transaction: ${result.transactionId}`)
            consola.info(`Cost: ${result.actualCost.trxCost} TRX`)

            if (!dryRun) {
              await saveContractAddress(
                network,
                'Executor',
                result.contractAddress
              )
              await recordTronDeployment({
                contractName: 'Executor',
                network,
                address: result.contractAddress,
                version,
                artifact,
                constructorArgs,
                verified: false,
              })
            }
          }

          const erc20ProxyAddress =
            deployedContracts['ERC20Proxy'] ||
            (await getContractAddress(network, 'ERC20Proxy'))
          const executorAddress =
            deployedContracts['Executor'] ||
            (await getContractAddress(network, 'Executor'))
          if (
            erc20ProxyAddress &&
            executorAddress &&
            executorAddress !== 'FAILED'
          ) {
            const erc20ProxyVersion = await getContractVersion('ERC20Proxy')
            await ensureExecutorAuthorizedOnErc20Proxy(
              tronWeb,
              erc20ProxyAddress,
              executorAddress,
              erc20ProxyVersion,
              dryRun
            )
          }

          if (!dryRun) await sleep(8000)
        } catch (error: any) {
          consola.error(
            ` Failed to deploy Executor:`,
            redactUrls(error.message)
          )
          deploymentResults.push({
            contract: 'Executor',
            address: 'FAILED',
            txId: 'FAILED',
            cost: 0,
            version: '0.0.0',
          })
        }
      }

      // 3. Deploy FeeCollector
      if (!onlyContracts || onlyContracts.includes('FeeCollector')) {
        consola.info('\n Deploying FeeCollector...')

        try {
          // Check if already deployed
          const feeCollectorDeployment = await checkExistingDeployment(
            network,
            'FeeCollector',
            tronExistingDeploymentMode(deployFlags, 'FeeCollector', tronWeb)
          )

          if (
            feeCollectorDeployment.exists &&
            feeCollectorDeployment.address &&
            !feeCollectorDeployment.shouldRedeploy
          ) {
            consola.info(
              `Using existing FeeCollector at: ${feeCollectorDeployment.address}`
            )
            deployedContracts['FeeCollector'] = feeCollectorDeployment.address

            const version = await getContractVersion('FeeCollector')
            deploymentResults.push({
              contract: 'FeeCollector',
              address: feeCollectorDeployment.address,
              txId: 'existing',
              cost: 0,
              version,
            })
          } else {
            // Deploy new FeeCollector (no existing deployment or redeploy requested)
            const artifact = await loadForgeArtifact('FeeCollector')
            const version = await getContractVersion('FeeCollector')

            const feeCollectorOwnerHex = tronRegistrationAddressToEvmHex(
              tronWeb,
              getTronWallet(globalConfigRecord, 'feeCollectorOwner')
            )
            const constructorArgs = [feeCollectorOwnerHex]

            consola.info(`Using feeCollectorOwner: ${feeCollectorOwnerHex}`)
            consola.info(`Version: ${version}`)

            assertTronDeploymentRecordable(
              artifact,

              constructorArgs,

              'FeeCollector',

              network
            )

            const result = await deployer.deployContract(
              artifact,
              constructorArgs
            )

            deployedContracts['FeeCollector'] = result.contractAddress
            deploymentResults.push({
              contract: 'FeeCollector',
              address: result.contractAddress,
              txId: result.transactionId,
              cost: result.actualCost.trxCost,
              version,
            })

            consola.success(
              ` FeeCollector deployed to: ${result.contractAddress}`
            )
            consola.info(`Transaction: ${result.transactionId}`)
            consola.info(`Cost: ${result.actualCost.trxCost} TRX`)

            if (!dryRun) {
              await saveContractAddress(
                network,
                'FeeCollector',
                result.contractAddress
              )
              await recordTronDeployment({
                contractName: 'FeeCollector',
                network,
                address: result.contractAddress,
                version,
                artifact,
                constructorArgs,
                verified: false,
              })
            }
          }

          if (!dryRun) await sleep(8000)
        } catch (error: any) {
          consola.error(
            ` Failed to deploy FeeCollector:`,
            redactUrls(error.message)
          )
          deploymentResults.push({
            contract: 'FeeCollector',
            address: 'FAILED',
            txId: 'FAILED',
            cost: 0,
            version: '0.0.0',
          })
        }
      }

      // 4. Deploy FeeForwarder
      if (!onlyContracts || onlyContracts.includes('FeeForwarder')) {
        consola.info('\n Deploying FeeForwarder...')

        try {
          // Check if already deployed
          const feeForwarderDeployment = await checkExistingDeployment(
            network,
            'FeeForwarder',
            tronExistingDeploymentMode(deployFlags, 'FeeForwarder', tronWeb)
          )

          if (
            feeForwarderDeployment.exists &&
            feeForwarderDeployment.address &&
            !feeForwarderDeployment.shouldRedeploy
          ) {
            consola.info(
              `Using existing FeeForwarder at: ${feeForwarderDeployment.address}`
            )
            deployedContracts['FeeForwarder'] = feeForwarderDeployment.address

            const version = await getContractVersion('FeeForwarder')
            deploymentResults.push({
              contract: 'FeeForwarder',
              address: feeForwarderDeployment.address,
              txId: 'existing',
              cost: 0,
              version,
            })
          } else {
            // Deploy new FeeForwarder (no existing deployment or redeploy requested)
            const artifact = await loadForgeArtifact('FeeForwarder')
            const version = await getContractVersion('FeeForwarder')

            const withdrawWallet = tronRegistrationAddressToEvmHex(
              tronWeb,
              getTronWallet(globalConfigRecord, 'withdrawWallet')
            )
            const constructorArgs = [withdrawWallet]

            consola.info(
              `Using withdrawWallet as contract owner: ${withdrawWallet}`
            )
            consola.info(`Version: ${version}`)

            assertTronDeploymentRecordable(
              artifact,

              constructorArgs,

              'FeeForwarder',

              network
            )

            const result = await deployer.deployContract(
              artifact,
              constructorArgs
            )

            deployedContracts['FeeForwarder'] = result.contractAddress
            deploymentResults.push({
              contract: 'FeeForwarder',
              address: result.contractAddress,
              txId: result.transactionId,
              cost: result.actualCost.trxCost,
              version,
            })

            consola.success(
              ` FeeForwarder deployed to: ${result.contractAddress}`
            )
            consola.info(`Transaction: ${result.transactionId}`)
            consola.info(`Cost: ${result.actualCost.trxCost} TRX`)

            if (!dryRun) {
              await saveContractAddress(
                network,
                'FeeForwarder',
                result.contractAddress
              )
              await recordTronDeployment({
                contractName: 'FeeForwarder',
                network,
                address: result.contractAddress,
                version,
                artifact,
                constructorArgs,
                verified: false,
              })
            }
          }

          if (!dryRun) await sleep(8000)
        } catch (error: any) {
          consola.error(
            ` Failed to deploy FeeForwarder:`,
            redactUrls(error.message)
          )
          deploymentResults.push({
            contract: 'FeeForwarder',
            address: 'FAILED',
            txId: 'FAILED',
            cost: 0,
            version: '0.0.0',
          })
        }
      }

      // 5. Deploy TokenWrapper
      if (!onlyContracts || onlyContracts.includes('TokenWrapper')) {
        consola.info('\n Deploying TokenWrapper...')

        // Check if wrapped native address is valid (not zero address)
        const wrappedNativeBase58Check = tronConfig.wrappedNativeAddress
        const wrappedNativeHexCheck = wrappedNativeBase58Check
          ? tronAddressToHex(tronWeb, wrappedNativeBase58Check)
          : '0x0000000000000000000000000000000000000000'

        if (
          wrappedNativeHexCheck === '0x0000000000000000000000000000000000000000'
        ) {
          consola.warn(
            '  Wrapped native address is zero address. Skipping TokenWrapper deployment.'
          )
          consola.warn(
            '   Please update networks.json with a valid wrapped TRX address.'
          )
          deploymentResults.push({
            contract: 'TokenWrapper',
            address: 'SKIPPED',
            txId: 'SKIPPED',
            cost: 0,
            version: '0.0.0',
          })
        } else
          try {
            // Check if already deployed
            const tokenWrapperDeployment = await checkExistingDeployment(
              network,
              'TokenWrapper',
              tronExistingDeploymentMode(deployFlags, 'TokenWrapper', tronWeb)
            )

            if (
              tokenWrapperDeployment.exists &&
              tokenWrapperDeployment.address &&
              !tokenWrapperDeployment.shouldRedeploy
            ) {
              consola.info(
                `Using existing TokenWrapper at: ${tokenWrapperDeployment.address}`
              )
              deployedContracts['TokenWrapper'] = tokenWrapperDeployment.address

              const version = await getContractVersion('TokenWrapper')
              deploymentResults.push({
                contract: 'TokenWrapper',
                address: tokenWrapperDeployment.address,
                txId: 'existing',
                cost: 0,
                version,
              })
            } else {
              // Deploy new TokenWrapper (no existing deployment or redeploy requested)
              const artifact = await loadForgeArtifact('TokenWrapper')
              const version = await getContractVersion('TokenWrapper')

              // Get wrapped native address from networks.json (tronConfig already loaded)
              // Use tronConfig that was already loaded at the beginning
              const wrappedNativeBase58 = tronConfig.wrappedNativeAddress
              if (!wrappedNativeBase58)
                throw new Error(
                  `wrappedNativeAddress not found for ${network} in networks.json`
                )

              // wrappedNativeAddress is already in base58 format (T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb)
              // Convert to hex, ensuring it's not the zero address
              const wrappedNativeHex = tronAddressToHex(
                tronWeb,
                wrappedNativeBase58
              )

              // Verify it's not zero address
              if (
                wrappedNativeHex ===
                '0x0000000000000000000000000000000000000000'
              )
                throw new Error(
                  `Invalid wrapped native address conversion: ${wrappedNativeBase58} -> ${wrappedNativeHex}`
                )

              const refundWalletHex = tronRegistrationAddressToEvmHex(
                tronWeb,
                getTronWallet(globalConfigRecord, 'refundWallet')
              )

              // Try to get converter address, default to zero address if not found
              const converterHex = tronConfig.converterAddress
                ? tronAddressToHex(tronWeb, tronConfig.converterAddress)
                : '0x0000000000000000000000000000000000000000'

              const constructorArgs = [
                wrappedNativeHex,
                converterHex,
                refundWalletHex,
              ]

              consola.info(
                ` Using wrappedNative: ${wrappedNativeBase58} (hex: ${wrappedNativeHex})`
              )
              consola.info(
                `Using converter: ${
                  converterHex === '0x0000000000000000000000000000000000000000'
                    ? 'None (zero address)'
                    : converterHex
                }`
              )
              consola.info(`Using refundWallet: ${refundWalletHex}`)
              consola.info(`Version: ${version}`)

              assertTronDeploymentRecordable(
                artifact,

                constructorArgs,

                'TokenWrapper',

                network
              )

              const result = await deployer.deployContract(
                artifact,
                constructorArgs
              )

              deployedContracts['TokenWrapper'] = result.contractAddress
              deploymentResults.push({
                contract: 'TokenWrapper',
                address: result.contractAddress,
                txId: result.transactionId,
                cost: result.actualCost.trxCost,
                version,
              })

              consola.success(
                ` TokenWrapper deployed to: ${result.contractAddress}`
              )
              consola.info(`Transaction: ${result.transactionId}`)
              consola.info(`Cost: ${result.actualCost.trxCost} TRX`)

              if (!dryRun) {
                await saveContractAddress(
                  network,
                  'TokenWrapper',
                  result.contractAddress
                )
                await recordTronDeployment({
                  contractName: 'TokenWrapper',
                  network,
                  address: result.contractAddress,
                  version,
                  artifact,
                  constructorArgs,
                  verified: false,
                })
              }
            }

            if (!dryRun) await sleep(8000)
          } catch (error: any) {
            consola.error(
              ` Failed to deploy TokenWrapper:`,
              redactUrls(error.message)
            )
            deploymentResults.push({
              contract: 'TokenWrapper',
              address: 'FAILED',
              txId: 'FAILED',
              cost: 0,
              version: '0.0.0',
            })
          }
      }

      // 6. Deploy OutputValidator
      if (!onlyContracts || onlyContracts.includes('OutputValidator')) {
        consola.info('\n Deploying OutputValidator...')

        try {
          const outputValidatorDeployment = await checkExistingDeployment(
            network,
            'OutputValidator',
            tronExistingDeploymentMode(deployFlags, 'OutputValidator', tronWeb)
          )

          if (
            outputValidatorDeployment.exists &&
            outputValidatorDeployment.address &&
            !outputValidatorDeployment.shouldRedeploy
          ) {
            consola.info(
              `Using existing OutputValidator at: ${outputValidatorDeployment.address}`
            )
            deployedContracts['OutputValidator'] =
              outputValidatorDeployment.address

            const version = await getContractVersion('OutputValidator')
            deploymentResults.push({
              contract: 'OutputValidator',
              address: outputValidatorDeployment.address,
              txId: 'existing',
              cost: 0,
              version,
            })
          } else {
            // Constructor: owner address (deployer)
            const artifact = await loadForgeArtifact('OutputValidator')
            const version = await getContractVersion('OutputValidator')
            const ownerHex = tronAddressToHex(tronWeb, networkInfo.address)
            const constructorArgs = [ownerHex]

            consola.info(
              ` Using owner: ${networkInfo.address} (hex: ${ownerHex})`
            )
            consola.info(`Version: ${version}`)

            assertTronDeploymentRecordable(
              artifact,

              constructorArgs,

              'OutputValidator',

              network
            )

            const result = await deployer.deployContract(
              artifact,
              constructorArgs
            )

            deployedContracts['OutputValidator'] = result.contractAddress
            deploymentResults.push({
              contract: 'OutputValidator',
              address: result.contractAddress,
              txId: result.transactionId,
              cost: result.actualCost.trxCost,
              version,
            })

            consola.success(
              ` OutputValidator deployed to: ${result.contractAddress}`
            )
            consola.info(`Transaction: ${result.transactionId}`)
            consola.info(`Cost: ${result.actualCost.trxCost} TRX`)

            if (!dryRun) {
              await saveContractAddress(
                network,
                'OutputValidator',
                result.contractAddress
              )
              await recordTronDeployment({
                contractName: 'OutputValidator',
                network,
                address: result.contractAddress,
                version,
                artifact,
                constructorArgs,
                verified: false,
              })
            }
          }

          if (!dryRun) await sleep(8000)
        } catch (error: any) {
          consola.error(
            ` Failed to deploy OutputValidator:`,
            redactUrls(error.message)
          )
          deploymentResults.push({
            contract: 'OutputValidator',
            address: 'FAILED',
            txId: 'FAILED',
            cost: 0,
            version: '0.0.0',
          })
        }
      }

      // 7. Deploy ReceiverOIF
      if (!onlyContracts || onlyContracts.includes('ReceiverOIF')) {
        consola.info('\n Deploying ReceiverOIF...')

        try {
          const receiverOIFDeployment = await checkExistingDeployment(
            network,
            'ReceiverOIF',
            modeAfterDependency('ReceiverOIF', 'Executor', 'EXECUTOR')
          )

          if (
            receiverOIFDeployment.exists &&
            receiverOIFDeployment.address &&
            !receiverOIFDeployment.shouldRedeploy
          ) {
            consola.info(
              `Using existing ReceiverOIF at: ${receiverOIFDeployment.address}`
            )
            deployedContracts['ReceiverOIF'] = receiverOIFDeployment.address

            const version = await getContractVersion('ReceiverOIF')
            deploymentResults.push({
              contract: 'ReceiverOIF',
              address: receiverOIFDeployment.address,
              txId: 'existing',
              cost: 0,
              version,
            })
          } else {
            // Constructor: owner (refundWallet), Executor, OIF output settler
            const artifact = await loadForgeArtifact('ReceiverOIF')
            const version = await getContractVersion('ReceiverOIF')

            const executorAddress =
              deployedContracts['Executor'] ||
              (await getContractAddress(network, 'Executor'))
            if (!executorAddress) throw new Error('Executor address not found')

            const escrowConfig = await readJsonFile<
              Record<string, { OIFOutputSettlerSimple?: string }>
            >(resolve(process.cwd(), 'config/lifiintentescrow.json'))
            if (!escrowConfig)
              throw new Error('Failed to load config/lifiintentescrow.json')

            const outputSettlerTron =
              escrowConfig[networkName]?.OIFOutputSettlerSimple
            // Tron's OIF settlers are not at the deterministic EVM vanity addresses the flat
            // top-level keys hold, so the network-scoped block is the only valid source here.
            if (!outputSettlerTron)
              throw new Error(
                `OIFOutputSettlerSimple not found for ${networkName} in config/lifiintentescrow.json`
              )

            const refundWalletHex = tronRegistrationAddressToEvmHex(
              tronWeb,
              getTronWallet(globalConfigRecord, 'refundWallet')
            )
            const executorHex = executorAddress.startsWith('0x')
              ? executorAddress
              : tronAddressToHex(tronWeb, executorAddress)
            const outputSettlerHex = tronAddressToHex(
              tronWeb,
              outputSettlerTron
            )

            const constructorArgs = [
              refundWalletHex,
              executorHex,
              outputSettlerHex,
            ]

            consola.info(`Using refundWallet as owner: ${refundWalletHex}`)
            consola.info(`Using Executor: ${executorAddress}`)
            consola.info(
              `Using OIF output settler: ${outputSettlerTron} (hex: ${outputSettlerHex})`
            )
            consola.info(`Version: ${version}`)

            assertTronDeploymentRecordable(
              artifact,

              constructorArgs,

              'ReceiverOIF',

              network
            )

            const result = await deployer.deployContract(
              artifact,
              constructorArgs
            )

            deployedContracts['ReceiverOIF'] = result.contractAddress
            deploymentResults.push({
              contract: 'ReceiverOIF',
              address: result.contractAddress,
              txId: result.transactionId,
              cost: result.actualCost.trxCost,
              version,
            })

            consola.success(
              ` ReceiverOIF deployed to: ${result.contractAddress}`
            )
            consola.info(`Transaction: ${result.transactionId}`)
            consola.info(`Cost: ${result.actualCost.trxCost} TRX`)

            if (!dryRun) {
              await saveContractAddress(
                network,
                'ReceiverOIF',
                result.contractAddress
              )
              await recordTronDeployment({
                contractName: 'ReceiverOIF',
                network,
                address: result.contractAddress,
                version,
                artifact,
                constructorArgs,
                verified: false,
              })
            }
          }

          if (!dryRun) await sleep(8000)
        } catch (error: any) {
          consola.error(
            ` Failed to deploy ReceiverOIF:`,
            redactUrls(error.message)
          )
          deploymentResults.push({
            contract: 'ReceiverOIF',
            address: 'FAILED',
            txId: 'FAILED',
            cost: 0,
            version: '0.0.0',
          })
        }
      }

      // 8. Deploy LiFiTimelockController (same phase as EVM Stage 7; not registered with Diamond)
      if (!onlyContracts || onlyContracts.includes('LiFiTimelockController')) {
        consola.info(
          '\n Deploying LiFiTimelockController (if Safe configured)...'
        )
        const safeAddress = (tronConfig.safeAddress ?? '').trim()
        if (safeAddress) {
          try {
            // Check if already deployed
            const timelockDeployment = await checkExistingDeployment(
              network,
              'LiFiTimelockController',
              onlyContracts?.includes('LiFiTimelockController')
                ? tronExistingDeploymentMode(
                    deployFlags,
                    'LiFiTimelockController',
                    tronWeb
                  )
                : keepUnlessNamed(tronWeb)
            )

            if (
              timelockDeployment.exists &&
              timelockDeployment.address &&
              !timelockDeployment.shouldRedeploy
            ) {
              consola.info('Skipping LiFiTimelockController deployment.')
              deployedContracts['LiFiTimelockController'] =
                timelockDeployment.address
            } else {
              const timelockConfig = await readJsonFile<{ minDelay: number }>(
                resolve(process.cwd(), 'config/timelockController.json')
              )
              if (
                timelockConfig?.minDelay === undefined ||
                timelockConfig?.minDelay === null ||
                Number.isNaN(Number(timelockConfig.minDelay))
              ) {
                consola.warn(
                  '  config/timelockController.json missing or invalid minDelay; skipping LiFiTimelockController.'
                )
              } else {
                let cancellerWallet: string
                try {
                  cancellerWallet = getTronWallet(
                    globalConfigRecord,
                    'deployerWallet'
                  )
                } catch {
                  cancellerWallet = ''
                }
                if (!cancellerWallet) {
                  consola.warn(
                    '  global.json missing tronWallets.deployerWallet/deployerWallet; skipping LiFiTimelockController.'
                  )
                } else {
                  const safeHex = safeAddress.startsWith('T')
                    ? tronAddressToHex(tronWeb, safeAddress)
                    : safeAddress.startsWith('0x')
                      ? safeAddress
                      : '0x' + safeAddress
                  const diamondHex = diamondAddress.startsWith('T')
                    ? tronAddressToHex(tronWeb, diamondAddress)
                    : diamondAddress.startsWith('0x')
                      ? diamondAddress
                      : '0x' + diamondAddress
                  const cancellerHex = cancellerWallet.startsWith('T')
                    ? tronAddressToHex(tronWeb, cancellerWallet)
                    : cancellerWallet.startsWith('0x')
                      ? cancellerWallet
                      : '0x' + cancellerWallet
                  const minDelay = Number(timelockConfig.minDelay)
                  const proposers = [safeHex]
                  const executors = [ZERO_ADDRESS]
                  const constructorArgs = [
                    minDelay,
                    proposers,
                    executors,
                    cancellerHex,
                    safeHex,
                    diamondHex,
                  ]
                  const artifact = await loadForgeArtifact(
                    'LiFiTimelockController'
                  )
                  const version = await getContractVersion(
                    'LiFiTimelockController'
                  )
                  assertTronDeploymentRecordable(
                    artifact,
                    constructorArgs,
                    'LiFiTimelockController',
                    network
                  )
                  const result = await deployer.deployContract(
                    artifact,
                    constructorArgs
                  )
                  deployedContracts['LiFiTimelockController'] =
                    result.contractAddress
                  deploymentResults.push({
                    contract: 'LiFiTimelockController',
                    address: result.contractAddress,
                    txId: result.transactionId,
                    cost: result.actualCost.trxCost,
                    version,
                  })
                  consola.success(
                    ` LiFiTimelockController deployed: ${result.contractAddress}`
                  )
                  if (!dryRun) {
                    await saveContractAddress(
                      network,
                      'LiFiTimelockController',
                      result.contractAddress
                    )
                    await recordTronDeployment({
                      contractName: 'LiFiTimelockController',
                      network,
                      address: result.contractAddress,
                      version,
                      artifact,
                      constructorArgs,
                      verified: false,
                    })
                  }
                }
              }
            }

            const attemptedTimelockDeploy =
              !timelockDeployment.exists || timelockDeployment.shouldRedeploy
            if (attemptedTimelockDeploy && !dryRun) await sleep(8000)
          } catch (error: any) {
            consola.error(
              ` Failed to deploy LiFiTimelockController:`,
              redactUrls(error.message)
            )
            deploymentResults.push({
              contract: 'LiFiTimelockController',
              address: 'FAILED',
              txId: 'FAILED',
              cost: 0,
              version: '0.0.0',
            })
          }
        } else {
          consola.warn(
            '  tron.safeAddress not set in config/networks.json; skipping LiFiTimelockController. Deploy Safe first (deploy-safe-tron.ts), then run this script again.'
          )
        }
      }
    }

    // Register all periphery contracts with the diamond via Safe proposals
    // (LiFiTimelockController is a governance contract and is never registered)
    consola.info(
      '\n Registering periphery contracts with PeripheryRegistryFacet (via Safe proposals)...'
    )

    // Load PeripheryRegistryFacet artifact for read-only "already registered" checks
    const peripheryRegistryArtifact = await loadForgeArtifact(
      'PeripheryRegistryFacet'
    )
    const diamond = tronWeb.contract(
      peripheryRegistryArtifact.abi,
      diamondAddress
    )

    await sleep(REGISTRATION_RPC_DELAY_MS)

    const candidates = Object.entries(deployedContracts)
      // governance contract, not registered with PeripheryRegistryFacet (same as EVM)
      .filter(([name]) => name !== 'LiFiTimelockController')
      .filter(
        ([, address]) =>
          address && address !== 'FAILED' && address !== 'SKIPPED'
      )
      .map(([name, address]) => ({
        name,
        address,
        simulated: dryRun && deployedThisRun(name),
      }))

    const toEvm = (value: string) =>
      normalizeAddressForNetwork(
        tvmKey,
        tronAddressLikeToBase58(tronWeb, value)
      )
    const withRateLimit = <T>(read: () => Promise<T>) =>
      retryWithRateLimit(read, 3, REGISTRATION_RPC_DELAY_MS, (attempt, delay) =>
        consola.warn(
          `Rate limit (429) or connection issue, retry ${attempt}/3 in ${
            delay / 1000
          }s...`
        )
      )

    const registrationOutcome = await proposeTronPeripheryRegistrations(
      candidates,
      {
        network: tvmKey,
        diamond: diamondAddress,
        pairWithWhitelist: environment === EnvironmentEnum.production,
        dryRun,
        routeConfig: globalConfigRecord as IPeripheryRouteConfig,
        toEvm,
        readRegistered: async (name) => {
          await sleep(REGISTRATION_RPC_DELAY_MS)
          const registered = await withRateLimit(() =>
            diamond.getPeripheryContract(name).call()
          )
          return typeof registered === 'string' &&
            registered !== TRON_ZERO_ADDRESS
            ? toEvm(registered)
            : undefined
        },
        readWhitelistedSelectors: (contract) =>
          withRateLimit(() =>
            readTronWhitelistedSelectors(tronWeb, diamondAddress, contract)
          ),
        hasCode: tronHasCode(async (address) => {
          const contract = await withRateLimit(() =>
            tronWeb.trx.getContract(evmHexToTronBase58(tronWeb, address))
          )
          return contract?.bytecode
        }),
        propose: async (targets, calldatas) => {
          // Registration goes through the Safe → Timelock governance flow: this
          // creates a pending proposal in MongoDB rather than sending a direct tx,
          // so other Safe owners can co-sign before it executes on-chain.
          const { runPropose } = await import('./propose-to-safe-tron.js')
          await runPropose({
            network: tvmKey,
            to: targets,
            calldata: calldatas,
            timelock: true,
            dryRun,
          })
        },
        recordPending: (name, address) =>
          updateDiamondJsonPeriphery(
            tronAddressLikeToBase58(tronWeb, address),
            name,
            network
          ),
        log: {
          info: (message) => consola.info(message),
          warn: (message) => consola.warn(message),
          error: (message) => consola.error(message),
        },
      }
    )
    if (registrationOutcome.failed.length)
      consola.error(
        `Registration not proposed for: ${registrationOutcome.failed.join(
          ', '
        )}`
      )

    // Print summary
    consola.success('\n Deployment Complete!')
    // Check for failed deployments
    const failedDeployments = deploymentResults.filter(
      (r) => r.txId === 'FAILED'
    )
    if (failedDeployments.length > 0) {
      consola.error(`\n Failed deployments (${failedDeployments.length}):`)
      failedDeployments.forEach((f) => {
        consola.error(`   - ${f.contract}`)
      })
      consola.warn(
        '\nPlease review the errors above and retry failed deployments individually.'
      )
    }

    if (dryRun)
      consola.info(
        '\n This was a DRY RUN - no contracts were actually deployed'
      )
    if (failedDeployments.length || registrationOutcome.failed.length)
      process.exit(1)
  } catch (error: any) {
    consola.error('Deployment failed:', redactUrls(error.message))
    process.exit(1)
  }
}

const deployCommand = defineCommand({
  plugins: [refuseAmbiguousFlags()],
  meta: {
    name: 'deploy-and-register-periphery',
    description: 'Deploy and register periphery contracts to Tron',
  },
  args: {
    dryRun: {
      type: 'boolean',
      description: 'Simulate deployment without executing',
    },
    verbose: {
      type: 'boolean',
      description: 'Enable verbose logging',
      default: true,
    },
    skipConfirmation: {
      type: 'boolean',
      description:
        'Confirm a production deploy up front; production refuses to broadcast without it',
    },
    forceRedeploy: {
      type: 'boolean',
      description:
        'Deploy even when the recorded address holds this build, e.g. after a constructor argument changed; combine with --only',
    },
    only: {
      type: 'string',
      description:
        'Comma-separated contract names to deploy and register only (e.g. FeeCollector). If omitted, all periphery contracts are deployed.',
      default: undefined,
    },
    registerOnly: {
      type: 'boolean',
      description:
        'Skip deployment; only register contract(s) from deployments file with the Diamond. Use with --only to register a single contract (e.g. after a failed registration).',
    },
  },
  async run({ args }) {
    try {
      // Also check environment variables for backward compatibility
      let dryRun = flagIsOn(args.dryRun)
      let verbose = args.verbose

      try {
        const envDryRun = getEnvVar('DRY_RUN')
        if (!dryRun && envDryRun === 'true') dryRun = true
      } catch (error) {
        // Use default value when environment variable is not set
        consola.debug(
          'DRY_RUN environment variable not set, using default value'
        )
      }

      try {
        const envVerbose = getEnvVar('VERBOSE')
        if (envVerbose === 'false') verbose = false
      } catch (error) {
        // Use default value when environment variable is not set
        consola.debug(
          'VERBOSE environment variable not set, using default value'
        )
      }

      const onlyContracts = args.only
        ? args.only
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined

      await deployAndRegisterPeripheryImpl({
        dryRun,
        verbose,
        // Strict: on lets a production broadcast through, so an unreadable
        // value must be refused.
        skipConfirmation: readBooleanFlag(process.argv, {
          camel: 'skipConfirmation',
          kebab: 'skip-confirmation',
        }),
        onlyContracts,
        // Strict for the same reason: on bypasses the production
        // confirmation gate.
        registerOnly: readBooleanFlag(process.argv, {
          camel: 'registerOnly',
          kebab: 'register-only',
        }),
        forceRedeploy: readBooleanFlag(process.argv, {
          camel: 'forceRedeploy',
          kebab: 'force-redeploy',
        }),
      })
    } catch (error: unknown) {
      const errorMessage =
        error instanceof Error ? error.message : String(error)
      consola.error('Deployment failed:', redactUrls(errorMessage))
      process.exit(1)
    }
  },
})

// Run the command
runMain(deployCommand)
