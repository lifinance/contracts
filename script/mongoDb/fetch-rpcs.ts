import fs from 'fs'

import { defineCommand } from 'citty'
import { consola } from 'consola'
import '../utils/loadEnv'
import { MongoClient } from 'mongodb'

import networks from '../../config/networks.json'
import { getRPCEnvVarName } from '../utils/utils'

import {
  buildEnvLines,
  findUncredentialedPrimaries,
  isPublicPrimaryActionable,
  readEnvEndpoints,
  selectEndpoints,
  type IRpcEndpoint,
} from './rpcEndpoints'
import { runMain } from '../deploy/safe/cli-flags'

async function fetchRpcEndpoints(environment: string): Promise<{
  [network: string]: IRpcEndpoint[]
}> {
  const MONGODB_URI = process.env.MONGODB_URI
  if (!MONGODB_URI)
    throw new Error('MONGODB_URI is not defined in the environment')

  const client = new MongoClient(MONGODB_URI)

  try {
    await client.connect()
    const db = client.db('blockchain-configs')
    const collection = db.collection('RpcEndpoints')

    const cursor = collection.find({})
    const endpoints: { [network: string]: IRpcEndpoint[] } = {}

    for await (const doc of cursor) {
      if (doc?.chainName && Array.isArray(doc?.rpcs)) {
        const usableEndpoints = selectEndpoints(doc.rpcs, environment)
        if (usableEndpoints.length > 0) {
          const envVar = getRPCEnvVarName(doc.chainName)
          endpoints[envVar] = usableEndpoints
        }
      }
    }

    return endpoints
  } catch (error) {
    throw new Error(`Failed to fetch RPC endpoints: ${error}`)
  } finally {
    // Ensure the client is always closed, even if there's an error
    await client.close()
  }
}

/** Network name per `config/networks.json`, keyed by the env var its RPC URL is written to. */
const NETWORK_NAME_BY_ENV_VAR = new Map(
  Object.keys(networks).map((name) => [getRPCEnvVarName(name), name])
)

/**
 * Surface chains whose primary endpoint carries no provider credentials.
 *
 * A shared public endpoint answers a handful of calls and then rate-limits, which reads
 * downstream as chain drift rather than as throttling — so promoting one to primary has to be
 * visible when the env file is written, not once a fleet sweep goes red.
 *
 * Only the mainnets this repo operates are reported: every endpoint is still written to the env
 * file, but a chain this repo has deprecated, never onboarded, or cannot buy a keyed endpoint for
 * would warn on every run with nothing to do about it, which is how the actionable ones get
 * skimmed past.
 */
function reportUncredentialedPrimaries(endpointsByEnvVar: {
  [network: string]: IRpcEndpoint[]
}) {
  const flagged = findUncredentialedPrimaries(endpointsByEnvVar, (envVar) =>
    isPublicPrimaryActionable(NETWORK_NAME_BY_ENV_VAR.get(envVar), networks)
  )
  if (!flagged.length) return

  consola.warn(
    `${flagged.length} network(s) resolve to a primary RPC with no API credentials:`
  )
  for (const { network, host } of flagged)
    consola.warn(`  ${network.replace('ETH_NODE_URI_', '')} -> ${host}`)
  consola.warn(
    'Promote a credentialed endpoint with: bun run add-network-rpc --network <name> --rpcUrl <url> --priority <n>'
  )
}

function networksJsonEndpoints(): { [network: string]: IRpcEndpoint[] } {
  return Object.entries(networks).reduce(
    (acc, [networkName, config]) => {
      const envVar = getRPCEnvVarName(networkName)
      acc[envVar] = [
        {
          url: config.rpcUrl,
          priority: 1,
          isActive: true,
          network: networkName,
        },
      ]
      return acc
    },
    {} as { [network: string]: IRpcEndpoint[] }
  )
}

async function mergeEndpointsIntoEnv(environment: string) {
  try {
    let envContent = ''
    try {
      envContent = fs.readFileSync('.env', 'utf8')
    } catch (err) {
      consola.warn('.env file not found; a new one will be created.')
    }

    let newEndpoints: { [network: string]: IRpcEndpoint[] } = {}
    try {
      newEndpoints = await fetchRpcEndpoints(environment)
    } catch (error) {
      // networks.json holds a single public URL per network with no environment split, so it can
      // only stand in for production. Answering a staging request with production endpoints would
      // be a silent wrong-environment success.
      if (environment !== 'production')
        throw new Error(
          `MongoDB is unavailable and the networks.json fallback only covers production, not '${environment}'`
        )
      consola.warn(
        'Failed to fetch from MongoDB; keeping the RPC endpoints already in .env and filling only missing networks from networks.json:',
        error
      )
      // The public URLs are rate-limited, so they must never replace an endpoint already set.
      newEndpoints = {
        ...networksJsonEndpoints(),
        ...readEnvEndpoints(envContent),
      }
    }

    const newLines = buildEnvLines(newEndpoints)

    // Filter out any existing content, including both RPC lines and category headers
    const filteredLines = envContent.split('\n').filter((line) => {
      return !(
        /^\s*#?\s*ETH_NODE_URI_[A-Z0-9_]+\s*=/.test(line) ||
        /^\s*#\s*=+\s*[A-Z]\s*=+\s*$/.test(line)
      )
    })

    // Get any remaining non-RPC configuration
    const remainingConfig = filteredLines
      .filter((line) => line.trim() !== '')
      .join('\n')

    // Combine everything together
    const mergedContent = [
      // Add RPC endpoints with categories
      ...newLines,
      // Add a blank line if there's remaining config
      ...(remainingConfig ? ['', remainingConfig] : []),
      // Ensure file ends with newline
      '',
    ].join('\n')

    fs.writeFileSync('.env', mergedContent)
    consola.success('RPC endpoints fetched successfully into .env')

    reportUncredentialedPrimaries(newEndpoints)
  } catch (error) {
    consola.error('Failed to fetch RPC endpoints into .env:', error)
    process.exit(1)
  }
}

const main = defineCommand({
  meta: {
    name: 'fetch-rpcs',
    description:
      'Fetch prioritized RPC endpoints from MongoDB into the env file',
  },
  args: {
    environment: {
      type: 'string',
      description: 'Environment to fetch endpoints for (default is production)',
      required: false,
      default: 'production',
    },
  },
  async run({ args }) {
    await mergeEndpointsIntoEnv(args.environment)
  },
})

runMain(main)
