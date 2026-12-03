#!/usr/bin/env -S bunx tsx

import { readFile } from 'node:fs/promises'

import {
  MIN_BALANCE_WARNING,
  TronContractDeployer,
  ZERO_ADDRESS,
  createTronWeb,
  evmHexToTronBase58,
  tronAddressToHex,
  type ITronDeploymentConfig,
  type TronTvmNetworkName,
} from '@lifi/tron-devkit'
import { defineCommand } from 'citty'
import { consola } from 'consola'

import type { IDeploymentResult, SupportedChain } from '../../common/types'
import { EnvironmentEnum } from '../../common/types'
import { getPrivateKeyForEnvironment } from '../../demoScripts/utils/demoScriptHelpers'
import {
  getEnvVar,
  getRPCEnvVarName,
  getEnvironment,
  getContractAddress,
  checkExistingDeployment,
  confirmDeployment,
  printDeploymentSummary,
  displayNetworkInfo,
  displayRegistrationInfo,
  getFacetSelectors,
} from '../../utils/utils'
import {
  flagIsOn,
  readBooleanFlag,
  refuseAmbiguousFlags,
  runMain,
} from '../safe/cli-flags'
import { assertTicketPresent } from '../safe/proposal-intent'
import { getContractVersion } from '../shared/getContractVersion'
import { proposeDiamondCut } from '../shared/propose-diamond-cut'

import { buildForgeArtifactsOrThrow } from './assertTronToolchain'
import {
  deployContractWithLogging,
  tronExistingDeploymentMode,
  validateBalance,
} from './tronUtils'

/**
 * Deploy and register SymbiosisFacet to Tron
 */
async function deployAndRegisterSymbiosisFacet(options: {
  dryRun?: boolean
  proposeOnly?: boolean
  skipConfirmation: boolean
  forceRedeploy: boolean
}) {
  consola.start('TRON SymbiosisFacet Deployment & Registration')
  const dryRun = options.dryRun ?? false
  const proposeOnly = options.proposeOnly ?? false
  const deferCut = process.env.DEFER_CUT === 'true'
  if (proposeOnly && deferCut)
    throw new Error(
      '--proposeOnly cannot be combined with DEFER_CUT=true; unset it'
    )
  if (!dryRun) assertTicketPresent()
  buildForgeArtifactsOrThrow()

  const environment = getEnvironment()
  let verbose = true

  try {
    verbose = getEnvVar('VERBOSE') !== 'false'
  } catch {
    // Use default value
  }

  // Get network configuration from networks.json
  // Use tronshasta for staging/testnet, tron for production
  const networkName =
    environment === EnvironmentEnum.production ? 'tron' : 'tronshasta'

  const network = networkName as SupportedChain

  // Get RPC URL from environment variable
  const envVarName = getRPCEnvVarName(network)
  const rpcUrl = getEnvVar(envVarName)

  // Get the correct private key based on environment
  let privateKey: string
  try {
    privateKey = getPrivateKeyForEnvironment(environment)
  } catch (error: any) {
    consola.error(error.message)
    consola.error(
      `Please ensure ${
        environment === EnvironmentEnum.production
          ? 'PRIVATE_KEY_PRODUCTION'
          : 'PRIVATE_KEY'
      } is set in your .env file`
    )
    process.exit(1)
  }

  // Initialize deployer
  const config: ITronDeploymentConfig = {
    fullHost: rpcUrl,
    tvmNetworkKey: networkName as TronTvmNetworkName,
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

    // Use new utility for network info display
    displayNetworkInfo(networkInfo, environment, rpcUrl)

    // Initialize TronWeb
    const tronWeb = createTronWeb({
      rpcUrl,
      networkKey: networkName as TronTvmNetworkName,
      privateKey,
    })

    // Use new utility for balance validation
    if (!proposeOnly) await validateBalance(tronWeb, MIN_BALANCE_WARNING)

    // Load Symbiosis configuration
    const symbiosisConfig = JSON.parse(
      await readFile('config/symbiosis.json', 'utf8')
    )
    const tronSymbiosisConfig = symbiosisConfig.tron

    if (!tronSymbiosisConfig)
      throw new Error('Tron configuration not found in config/symbiosis.json')

    const metaRouter = tronSymbiosisConfig.metaRouter
    const gateway = tronSymbiosisConfig.gateway

    if (!metaRouter || !gateway)
      throw new Error(
        'Symbiosis metaRouter or gateway not found for tron in config/symbiosis.json'
      )

    // The OnchainSwapV3 (syBTC -> Bitcoin) path has no Tron deployment, and the
    // constructor accepts address(0) for it. backendSigner is not optional
    // though - the constructor reverts on a zero signer even when that path is
    // unreachable.
    const onchainSwapV3 = tronSymbiosisConfig.onchainSwapV3 ?? ZERO_ADDRESS
    const onchainSwapV3Gateway =
      tronSymbiosisConfig.onchainSwapV3Gateway ?? ZERO_ADDRESS

    const globalConfig = JSON.parse(
      await readFile('config/global.json', 'utf8')
    )
    const backendSigner =
      environment === EnvironmentEnum.production
        ? globalConfig.backendSigner?.production
        : globalConfig.backendSigner?.staging

    if (!backendSigner)
      throw new Error(
        `backendSigner.${environment} not found in config/global.json`
      )

    // The deployer's energy estimation ABI-encodes these via ethers, which
    // rejects Tron base58, so every address is normalized to EVM hex. The
    // checks below rely on that too: Tron's zero address also has a base58
    // encoding (T9yD14...), which a raw string compare would read as a
    // configured router.
    const constructorArgs = [
      tronAddressToHex(tronWeb, metaRouter),
      tronAddressToHex(tronWeb, gateway),
      tronAddressToHex(tronWeb, onchainSwapV3),
      tronAddressToHex(tronWeb, onchainSwapV3Gateway),
      tronAddressToHex(tronWeb, backendSigner),
    ]
    const [, , onchainSwapV3Hex, onchainSwapV3GatewayHex, backendSignerHex] =
      constructorArgs

    // Mirror the constructor's own checks so a misconfiguration fails here
    // rather than after paying for the deployment.
    if (
      (onchainSwapV3Hex === ZERO_ADDRESS) !==
      (onchainSwapV3GatewayHex === ZERO_ADDRESS)
    )
      throw new Error(
        'onchainSwapV3 and onchainSwapV3Gateway must both be set or both be zero in config/symbiosis.json'
      )

    if (backendSignerHex === ZERO_ADDRESS)
      throw new Error(
        `backendSigner.${environment} in config/global.json is the zero address`
      )

    // Convert addresses to Tron format for display
    const metaRouterTron = evmHexToTronBase58(tronWeb, metaRouter)
    const gatewayTron = evmHexToTronBase58(tronWeb, gateway)

    consola.info('\nSymbiosis Configuration:')
    consola.info(`MetaRouter: ${metaRouterTron} (hex: ${metaRouter})`)
    consola.info(`Gateway: ${gatewayTron} (hex: ${gateway})`)
    const unusedSuffix = (address: string) =>
      address === ZERO_ADDRESS ? ' (not configured)' : ''
    consola.info(
      `OnchainSwapV3: ${onchainSwapV3}${unusedSuffix(onchainSwapV3)}`
    )
    consola.info(
      `OnchainSwapV3Gateway: ${onchainSwapV3Gateway}${unusedSuffix(
        onchainSwapV3Gateway
      )}`
    )
    consola.info(`BackendSigner: ${backendSigner}`)

    // Prepare deployment plan
    const contracts = ['SymbiosisFacet']

    confirmDeployment(environment, network, contracts, {
      skipConfirmation: options.skipConfirmation,
      broadcasts: !dryRun && !proposeOnly,
    })

    const deploymentResults: IDeploymentResult[] = []

    // Deploy SymbiosisFacet
    consola.info('\nDeploying SymbiosisFacet...')

    const { exists, address, shouldRedeploy } = await checkExistingDeployment(
      network,
      'SymbiosisFacet',
      tronExistingDeploymentMode(
        { proposeOnly, forceRedeploy: options.forceRedeploy },
        'SymbiosisFacet',
        tronWeb
      )
    )

    let facetAddress: string
    if (exists && !shouldRedeploy && address) {
      facetAddress = address
      deploymentResults.push({
        contract: 'SymbiosisFacet',
        address: address,
        txId: 'existing',
        cost: 0,
        version: await getContractVersion('SymbiosisFacet'),
        status: 'existing',
      })
    } else
      try {
        // Deploy using new utility
        const result = await deployContractWithLogging(
          deployer,
          'SymbiosisFacet',
          constructorArgs,
          dryRun,
          network
        )

        facetAddress = result.address
        deploymentResults.push(result)
      } catch (error: any) {
        consola.error('Failed to deploy SymbiosisFacet:', error.message)
        deploymentResults.push({
          contract: 'SymbiosisFacet',
          address: 'FAILED',
          txId: 'FAILED',
          cost: 0,
          version: '0.0.0',
          status: 'failed',
        })
        printDeploymentSummary(deploymentResults, dryRun)
        process.exit(1)
      }

    // Register to Diamond
    consola.info('\nProposing SymbiosisFacet diamondCut to Safe...')

    // Get diamond address
    const diamondAddress = await getContractAddress(network, 'LiFiDiamond')
    if (!diamondAddress) throw new Error('LiFiDiamond not found in deployments')

    const selectors = await getFacetSelectors('SymbiosisFacet')

    displayRegistrationInfo(
      'SymbiosisFacet',
      facetAddress,
      diamondAddress,
      selectors
    )

    if (dryRun)
      consola.info('Dry run - skipping diamondCut proposal for SymbiosisFacet')
    else if (deferCut)
      consola.info(
        'DEFER_CUT=true - facet deployed, skipping diamondCut proposal'
      )
    else
      await proposeDiamondCut({
        facetName: 'SymbiosisFacet',
        facetAddressHex: tronAddressToHex(
          tronWeb,
          facetAddress
        ) as `0x${string}`,
        diamondAddress,
        network: network,
      })

    printDeploymentSummary(deploymentResults, dryRun)

    consola.success(
      dryRun
        ? '\nDry run completed successfully! (no Safe tx created)'
        : deferCut
          ? '\nDeployment completed successfully! (diamondCut proposal deferred)'
          : '\nDeployment and proposal completed successfully!'
    )
  } catch (error: any) {
    consola.error('Deployment failed:', error.message)
    if (error.stack) consola.error(error.stack)
    process.exit(1)
  }
}

// Define CLI command
const main = defineCommand({
  plugins: [refuseAmbiguousFlags()],
  meta: {
    name: 'deploy-and-register-symbiosis-facet',
    description: 'Deploy and register SymbiosisFacet to Tron Diamond',
  },
  args: {
    dryRun: {
      type: 'boolean',
      description: 'Perform a dry run without actual deployment',
    },
    proposeOnly: {
      type: 'boolean',
      description:
        'Skip the deploy and propose the address recorded for the network',
    },
    skipConfirmation: {
      type: 'boolean',
      description:
        'Confirm a production deploy up front; production refuses to broadcast without it',
    },
    forceRedeploy: {
      type: 'boolean',
      description:
        'Deploy even when the recorded address holds this build, e.g. after a constructor argument changed',
    },
  },
  async run({ args }) {
    await deployAndRegisterSymbiosisFacet({
      dryRun: flagIsOn(args.dryRun),
      proposeOnly: readBooleanFlag(process.argv, {
        camel: 'proposeOnly',
        kebab: 'propose-only',
      }),
      skipConfirmation: readBooleanFlag(process.argv, {
        camel: 'skipConfirmation',
        kebab: 'skip-confirmation',
      }),
      forceRedeploy: readBooleanFlag(process.argv, {
        camel: 'forceRedeploy',
        kebab: 'force-redeploy',
      }),
    })
  },
})

// Run the command
runMain(main)
