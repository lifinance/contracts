#!/usr/bin/env -S bunx tsx

/**
 * Deploys LayerSwapFacet to the Tron Diamond and proposes its diamondCut to the
 * Tron Safe. Use this instead of the generic core-facet deploy because
 * LayerSwapFacet takes constructor arguments (the LayerSwap Depository address
 * and the backend signer), which the core-facet loop does not supply.
 */

import { readFile } from 'node:fs/promises'

import {
  MIN_BALANCE_WARNING,
  TronContractDeployer,
  createTronWeb,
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
 * Deploy and register LayerSwapFacet to Tron.
 *
 * @param options - `dryRun` estimates and prints the plan without deploying or
 *        creating a Safe proposal.
 * @throws If required config (depository, backend signer, diamond address) is
 *         missing, or the deploy/propose step fails.
 */
async function deployAndRegisterLayerSwapFacet(options: {
  dryRun?: boolean
  proposeOnly?: boolean
  skipConfirmation: boolean
  forceRedeploy: boolean
}) {
  consola.start('TRON LayerSwapFacet Deployment & Registration')
  const dryRun = options.dryRun ?? false
  const proposeOnly = options.proposeOnly ?? false
  if (!dryRun) assertTicketPresent()
  buildForgeArtifactsOrThrow()

  const environment = getEnvironment()

  let verbose = true

  try {
    verbose = getEnvVar('VERBOSE') !== 'false'
  } catch {
    // Use default value
  }

  if (environment !== EnvironmentEnum.production) {
    consola.error(
      'LayerSwapFacet Tron deploy targets tron mainnet (production) only — tronshasta is not configured'
    )
    process.exit(1)
  }

  const networkName = 'tron'

  const network = networkName as SupportedChain

  const envVarName = getRPCEnvVarName(network)
  const rpcUrl = getEnvVar(envVarName)

  let privateKey: string
  try {
    privateKey = getPrivateKeyForEnvironment(environment)
  } catch (error: any) {
    consola.error(error.message)
    consola.error(
      'Please ensure PRIVATE_KEY_PRODUCTION is set in your .env file'
    )
    process.exit(1)
  }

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
    const networkInfo = await deployer.getNetworkInfo()

    displayNetworkInfo(networkInfo, environment, rpcUrl)

    const tronWeb = createTronWeb({
      rpcUrl,
      networkKey: networkName as TronTvmNetworkName,
      privateKey,
    })

    if (!proposeOnly) await validateBalance(tronWeb, MIN_BALANCE_WARNING)

    const layerSwapConfig = JSON.parse(
      await readFile('config/layerswap.json', 'utf8')
    )
    const depositoryRaw = layerSwapConfig.layerSwapDepository?.[networkName]

    if (!depositoryRaw)
      throw new Error(
        `LayerSwap depository not found for '${networkName}' in config/layerswap.json`
      )

    const globalConfig = JSON.parse(
      await readFile('config/global.json', 'utf8')
    )
    const backendSignerRaw = globalConfig.backendSigner?.production

    if (!backendSignerRaw)
      throw new Error(
        "backendSigner not found for 'production' in config/global.json"
      )

    const depository = tronAddressToHex(tronWeb, depositoryRaw)
    const backendSigner = tronAddressToHex(tronWeb, backendSignerRaw)

    consola.info('\nLayerSwap Configuration:')
    consola.info(`Depository: ${depositoryRaw} (hex: ${depository})`)
    consola.info(`Backend Signer: ${backendSignerRaw} (hex: ${backendSigner})`)

    const contracts = ['LayerSwapFacet']

    confirmDeployment(environment, network, contracts, {
      skipConfirmation: options.skipConfirmation,
      broadcasts: !dryRun && !proposeOnly,
    })

    const deploymentResults: IDeploymentResult[] = []

    consola.info('\nDeploying LayerSwapFacet...')

    const { exists, address, shouldRedeploy } = await checkExistingDeployment(
      network,
      'LayerSwapFacet',
      tronExistingDeploymentMode(
        { proposeOnly, forceRedeploy: options.forceRedeploy },
        'LayerSwapFacet',
        tronWeb
      )
    )

    let facetAddress: string
    if (exists && !shouldRedeploy && address) {
      facetAddress = address
      deploymentResults.push({
        contract: 'LayerSwapFacet',
        address: address,
        txId: 'existing',
        cost: 0,
        version: await getContractVersion('LayerSwapFacet'),
        status: 'existing',
      })
    } else
      try {
        const constructorArgs = [depository, backendSigner]

        const result = await deployContractWithLogging(
          deployer,
          'LayerSwapFacet',
          constructorArgs,
          dryRun,
          network
        )

        facetAddress = result.address
        deploymentResults.push(result)
      } catch (error: any) {
        consola.error('Failed to deploy LayerSwapFacet:', error.message)
        deploymentResults.push({
          contract: 'LayerSwapFacet',
          address: 'FAILED',
          txId: 'FAILED',
          cost: 0,
          version: '0.0.0',
          status: 'failed',
        })
        printDeploymentSummary(deploymentResults, dryRun)
        process.exit(1)
      }

    consola.info('\nProposing LayerSwapFacet diamondCut to Safe...')

    const diamondAddress = await getContractAddress(network, 'LiFiDiamond')
    if (!diamondAddress) throw new Error('LiFiDiamond not found in deployments')

    const selectors = await getFacetSelectors('LayerSwapFacet')

    displayRegistrationInfo(
      'LayerSwapFacet',
      facetAddress,
      diamondAddress,
      selectors
    )

    if (!dryRun)
      await proposeDiamondCut({
        facetName: 'LayerSwapFacet',
        facetAddressHex: tronAddressToHex(
          tronWeb,
          facetAddress
        ) as `0x${string}`,
        diamondAddress,
        network: network,
      })
    else
      consola.info('Dry run - skipping diamondCut proposal for LayerSwapFacet')

    printDeploymentSummary(deploymentResults, dryRun)

    consola.success(
      dryRun
        ? '\nDry run completed successfully! (no Safe tx created)'
        : '\nDeployment and proposal completed successfully!'
    )
  } catch (error: any) {
    consola.error('Deployment failed:', error.message)
    if (error.stack) consola.error(error.stack)
    process.exit(1)
  }
}

const main = defineCommand({
  plugins: [refuseAmbiguousFlags()],
  meta: {
    name: 'deploy-and-register-layerswap-facet',
    description: 'Deploy and register LayerSwapFacet to Tron Diamond',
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
    await deployAndRegisterLayerSwapFacet({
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

runMain(main)
