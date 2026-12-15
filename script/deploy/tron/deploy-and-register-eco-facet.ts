#!/usr/bin/env -S bunx tsx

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

async function deployAndRegisterEcoFacet(options: {
  dryRun?: boolean
  proposeOnly?: boolean
  skipConfirmation: boolean
  forceRedeploy: boolean
}) {
  consola.start('TRON EcoFacet Deployment & Registration')
  const dryRun = options.dryRun ?? false
  const proposeOnly = options.proposeOnly ?? false
  if (!dryRun) assertTicketPresent()
  buildForgeArtifactsOrThrow()

  const environment = getEnvironment()

  let verbose = true

  try {
    verbose = getEnvVar('VERBOSE') !== 'false'
  } catch {}

  const networkName =
    environment === EnvironmentEnum.production ? 'tron' : 'tronshasta'

  const network = networkName as SupportedChain

  const envVarName = getRPCEnvVarName(network)
  const rpcUrl = getEnvVar(envVarName)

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

    const ecoConfig = JSON.parse(await readFile('config/eco.json', 'utf8'))
    const tronEcoConfig = ecoConfig.tron

    if (!tronEcoConfig)
      throw new Error('Tron configuration not found in config/eco.json')

    const portalTron = tronEcoConfig.portal

    if (!portalTron)
      throw new Error('Eco portal not found for tron in config/eco.json')

    const portal = tronAddressToHex(tronWeb, portalTron)

    const globalConfig = JSON.parse(
      await readFile('config/global.json', 'utf8')
    )
    const backendSigner =
      environment === EnvironmentEnum.production
        ? globalConfig.backendSigner?.production
        : globalConfig.backendSigner?.staging

    if (!backendSigner)
      throw new Error(
        'Backend signer not found in config/global.json for this environment'
      )

    consola.info('\nEco Configuration:')
    consola.info(`Portal: ${portalTron} (hex: ${portal})`)
    consola.info(`Backend signer: ${backendSigner}`)

    const contracts = ['EcoFacet']

    confirmDeployment(environment, network, contracts, {
      skipConfirmation: options.skipConfirmation,
      broadcasts: !dryRun && !proposeOnly,
    })

    const deploymentResults: IDeploymentResult[] = []

    consola.info('\nDeploying EcoFacet...')

    const { exists, address, shouldRedeploy } = await checkExistingDeployment(
      network,
      'EcoFacet',
      tronExistingDeploymentMode(
        { proposeOnly, forceRedeploy: options.forceRedeploy },
        'EcoFacet',
        tronWeb
      )
    )

    let facetAddress: string
    if (exists && !shouldRedeploy && address) {
      facetAddress = address
      deploymentResults.push({
        contract: 'EcoFacet',
        address: address,
        txId: 'existing',
        cost: 0,
        version: await getContractVersion('EcoFacet'),
        status: 'existing',
      })
    } else
      try {
        const constructorArgs = [portal, backendSigner]

        const result = await deployContractWithLogging(
          deployer,
          'EcoFacet',
          constructorArgs,
          dryRun,
          network
        )

        facetAddress = result.address
        deploymentResults.push(result)
      } catch (error: any) {
        consola.error('Failed to deploy EcoFacet:', error.message)
        deploymentResults.push({
          contract: 'EcoFacet',
          address: 'FAILED',
          txId: 'FAILED',
          cost: 0,
          version: '0.0.0',
          status: 'failed',
        })
        printDeploymentSummary(deploymentResults, dryRun)
        process.exit(1)
      }

    consola.info('\nProposing EcoFacet diamondCut to Safe...')

    const diamondAddress = await getContractAddress(network, 'LiFiDiamond')
    if (!diamondAddress) throw new Error('LiFiDiamond not found in deployments')

    const selectors = await getFacetSelectors('EcoFacet')

    displayRegistrationInfo('EcoFacet', facetAddress, diamondAddress, selectors)

    if (!dryRun)
      await proposeDiamondCut({
        facetName: 'EcoFacet',
        facetAddressHex: tronAddressToHex(
          tronWeb,
          facetAddress
        ) as `0x${string}`,
        diamondAddress,
        network: network,
      })
    else consola.info('Dry run - skipping diamondCut proposal for EcoFacet')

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
    name: 'deploy-and-register-eco-facet',
    description: 'Deploy and register EcoFacet to Tron Diamond',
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
    await deployAndRegisterEcoFacet({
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
