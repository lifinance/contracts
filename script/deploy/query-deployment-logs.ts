/**
 * Query Deployment Logs
 *
 * This script provides various query operations for deployment logs stored in MongoDB.
 * It supports listing, filtering, searching, and retrieving deployment records from
 * both production and staging environments with comprehensive CLI commands.
 */

import { defineCommand } from 'citty'
import { consola } from 'consola'
import { MongoClient, type Db, type Collection, type Filter } from 'mongodb'

import type { EnvironmentEnum } from '../common/types'
import { getEnvVar } from '../utils/utils'

import { flagIsOn, refuseAmbiguousFlags, runMain } from './safe/cli-flags'
import {
  type IBatchQuerier,
  executeBatchQueries,
  parseBatchQueries,
} from './shared/batch-deployment-queries'
import { CachedDeploymentQuerier } from './shared/cached-deployment-querier'
import {
  type IDeploymentRecord,
  type IConfig,
  mongoEq,
  ValidationUtils,
} from './shared/mongo-log-utils'

const config: IConfig = {
  mongoUri: getEnvVar('MONGODB_URI'),
  batchSize: 100,
  databaseName: 'contract-deployments',
}

/** Escapes a string for safe use as a literal inside a MongoDB regex pattern. */
function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

class DeploymentLogQuerier {
  private client: MongoClient
  private db!: Db
  private collection!: Collection<IDeploymentRecord>

  public constructor(
    private config: IConfig,
    private environment: keyof typeof EnvironmentEnum
  ) {
    this.client = new MongoClient(this.config.mongoUri)
  }

  public async connect(): Promise<void> {
    try {
      await this.client.connect()
      this.db = this.client.db(this.config.databaseName)
      const collectionName = this.environment
      this.collection = this.db.collection<IDeploymentRecord>(collectionName)
    } catch (error) {
      consola.error('Failed to connect to MongoDB:', error)
      throw error
    }
  }

  public async getLatestDeployment(
    contractName: string,
    network: string
  ): Promise<IDeploymentRecord | null> {
    return this.collection.findOne(
      { contractName: mongoEq(contractName), network: mongoEq(network) },
      { sort: { timestamp: -1 } }
    )
  }

  public async listDeployments(
    contractName?: string,
    network?: string,
    limit = 50,
    page = 1
  ): Promise<{
    data: IDeploymentRecord[]
    pagination: {
      page: number
      limit: number
      total: number
      totalPages: number
      hasNext: boolean
      hasPrev: boolean
    }
  }> {
    const filter: Filter<IDeploymentRecord> = {}
    if (contractName) filter.contractName = mongoEq(contractName)
    if (network) filter.network = mongoEq(network)

    const skip = (page - 1) * limit
    const total = await this.collection.countDocuments(filter)
    const totalPages = Math.ceil(total / limit)

    const data = await this.collection
      .find(filter)
      .sort({ timestamp: -1 })
      .skip(skip)
      .limit(limit)
      .toArray()

    return {
      data,
      pagination: {
        page,
        limit,
        total,
        totalPages,
        hasNext: page < totalPages,
        hasPrev: page > 1,
      },
    }
  }

  public async findByAddress(
    address: string,
    network: string
  ): Promise<IDeploymentRecord | null> {
    const n =
      typeof network === 'string' ? network.trim() : String(network).trim()
    const a =
      typeof address === 'string' ? address.trim() : String(address).trim()
    const exact = await this.collection.findOne({
      address: mongoEq(a),
      network: mongoEq(n),
    })
    if (exact) return exact
    // facetAddresses() is often all-lowercase; Mongo may store checksummed addresses
    const safePattern = escapeRegexLiteral(a)
    return this.collection.findOne({
      network: mongoEq(n),
      address: { $regex: `^${safePattern}$`, $options: 'i' },
    })
  }

  public async filterDeployments(filters: {
    contractName?: string
    network?: string
    version?: string
    verified?: boolean
    limit?: number
  }): Promise<IDeploymentRecord[]> {
    const query: Filter<IDeploymentRecord> = {}

    if (filters.contractName) query.contractName = mongoEq(filters.contractName)
    if (filters.network) query.network = mongoEq(filters.network)
    if (filters.version) query.version = mongoEq(filters.version)
    if (filters.verified !== undefined)
      query.verified = mongoEq(filters.verified)

    return this.collection
      .find(query)
      .sort({ timestamp: -1 })
      .limit(filters.limit || 50)
      .toArray()
  }

  public async getDeploymentHistory(
    contractName: string,
    network: string
  ): Promise<IDeploymentRecord[]> {
    return this.collection
      .find({
        contractName: mongoEq(contractName),
        network: mongoEq(network),
      })
      .sort({ timestamp: -1 })
      .toArray()
  }

  public async disconnect(): Promise<void> {
    await this.client.close()
  }
}

// Helper function to format deployment record for display
function formatDeployment(deployment: IDeploymentRecord): string {
  return `
Contract: ${deployment.contractName}
Network: ${deployment.network}
Version: ${deployment.version}
Address: ${deployment.address}
Timestamp: ${deployment.timestamp.toISOString()}
Created: ${deployment.createdAt.toISOString()}
Updated: ${deployment.updatedAt.toISOString()}
Verified: ${deployment.verified}
Optimizer Runs: ${deployment.optimizerRuns}
${deployment.salt ? `Salt: ${deployment.salt}` : ''}
---`
}

// Helper function to output JSON without logging
function outputJSON(data: unknown): void {
  console.log(JSON.stringify(data, null, 2))
}

// Define latest command
const latestCommand = defineCommand({
  plugins: [refuseAmbiguousFlags()],
  meta: {
    name: 'latest',
    description: 'Get latest deployment for a contract on a network',
  },
  args: {
    env: {
      type: 'string',
      description: 'Environment (staging or production)',
      default: 'production',
    },
    contract: {
      type: 'string',
      description: 'Contract name',
      required: true,
    },
    network: {
      type: 'string',
      description: 'Network name',
      required: true,
    },
    format: {
      type: 'string',
      description: 'Output format (json or table)',
      default: 'json',
    },
    useCache: {
      type: 'boolean',
      description:
        'Use local cache (default: true, use --no-use-cache to disable)',
    },
  },
  async run({ args }) {
    // Validate environment
    if (args.env !== 'staging' && args.env !== 'production') {
      consola.error('Environment must be either "staging" or "production"')
      process.exit(1)
    }

    // Validate format
    if (args.format !== 'json' && args.format !== 'table') {
      consola.error('Format must be either "json" or "table"')
      process.exit(1)
    }

    // Use cached querier by default
    if (flagIsOn(args.useCache, { whenAbsent: true })) {
      const cachedQuerier = new CachedDeploymentQuerier(
        config,
        args.env as keyof typeof EnvironmentEnum
      )

      try {
        const deployment = await cachedQuerier.getLatestDeployment(
          args.contract,
          args.network
        )

        if (deployment) {
          if (args.format === 'table') console.log(formatDeployment(deployment))
          else outputJSON(deployment)
        } else {
          process.exit(1)
        }
      } catch (error) {
        consola.error('Query failed:', error)
        process.exit(1)
      }
    } else {
      // Fallback to direct MongoDB query (when --no-use-cache is specified)
      const querier = new DeploymentLogQuerier(
        config,
        args.env as keyof typeof EnvironmentEnum
      )

      let exitCode = 0
      try {
        await querier.connect()
        const deployment = await querier.getLatestDeployment(
          args.contract,
          args.network
        )
        if (deployment) {
          if (args.format === 'table') console.log(formatDeployment(deployment))
          else outputJSON(deployment)
        } else {
          exitCode = 1
        }
      } catch (error) {
        consola.error('Query failed:', error)
        exitCode = 1
      } finally {
        await querier.disconnect()
      }
      if (exitCode !== 0) process.exit(exitCode)
    }
  },
})

// Define list command
const listCommand = defineCommand({
  plugins: [refuseAmbiguousFlags()],
  meta: {
    name: 'list',
    description: 'List deployments with optional filters',
  },
  args: {
    env: {
      type: 'string',
      description: 'Environment (staging or production)',
      default: 'production',
    },
    contract: {
      type: 'string',
      description: 'Contract name (optional)',
      required: false,
    },
    network: {
      type: 'string',
      description: 'Network name (optional)',
      required: false,
    },
    limit: {
      type: 'string',
      description: 'Maximum number of results (default: 50)',
      required: false,
    },
    page: {
      type: 'string',
      description: 'Page number (default: 1)',
      required: false,
    },
    format: {
      type: 'string',
      description: 'Output format (json or table)',
      default: 'json',
    },
    useCache: {
      type: 'boolean',
      description:
        'Use local cache (default: true, use --no-use-cache to disable)',
    },
  },
  async run({ args }) {
    // Validate environment
    if (args.env !== 'staging' && args.env !== 'production') {
      consola.error('Environment must be either "staging" or "production"')
      process.exit(1)
    }

    // Validate format
    if (args.format !== 'json' && args.format !== 'table') {
      consola.error('Format must be either "json" or "table"')
      process.exit(1)
    }

    const limit = ValidationUtils.safeParseInt(args.limit, 50, 1, 1000)
    const page = ValidationUtils.safeParseInt(args.page, 1, 1)

    // Use cached querier by default
    if (flagIsOn(args.useCache, { whenAbsent: true })) {
      const cachedQuerier = new CachedDeploymentQuerier(
        config,
        args.env as keyof typeof EnvironmentEnum
      )

      try {
        const result = await cachedQuerier.listDeployments(
          args.contract,
          args.network,
          limit,
          page
        )

        if (result.data.length > 0)
          if (args.format === 'table') {
            consola.success(
              `Found ${result.data.length} deployment(s) (Page ${result.pagination.page} of ${result.pagination.totalPages}, Total: ${result.pagination.total}):`
            )
            result.data.forEach((deployment) => {
              console.log(formatDeployment(deployment))
            })

            if (result.pagination.hasNext)
              consola.info(
                `Use --page ${result.pagination.page + 1} to see more results`
              )
          } else
            outputJSON({
              data: result.data,
              pagination: result.pagination,
            })
        else if (args.format === 'table')
          consola.warn('No deployments found matching criteria')
        else
          outputJSON({
            data: [],
            pagination: result.pagination,
          })
      } catch (error) {
        consola.error('Query failed:', error)
        process.exit(1)
      }
    } else {
      // Fallback to direct MongoDB query (when --no-use-cache is specified)
      const querier = new DeploymentLogQuerier(
        config,
        args.env as keyof typeof EnvironmentEnum
      )

      let exitCode = 0
      try {
        await querier.connect()
        const result = await querier.listDeployments(
          args.contract,
          args.network,
          limit,
          page
        )

        if (result.data.length > 0)
          if (args.format === 'table') {
            consola.success(
              `Found ${result.data.length} deployment(s) (Page ${result.pagination.page} of ${result.pagination.totalPages}, Total: ${result.pagination.total}):`
            )
            result.data.forEach((deployment) => {
              console.log(formatDeployment(deployment))
            })

            if (result.pagination.hasNext)
              consola.info(
                `Use --page ${result.pagination.page + 1} to see more results`
              )
          } else
            outputJSON({
              data: result.data,
              pagination: result.pagination,
            })
        else if (args.format === 'table')
          consola.warn('No deployments found matching criteria')
        else
          outputJSON({
            data: [],
            pagination: result.pagination,
          })
      } catch (error) {
        consola.error('Query failed:', error)
        exitCode = 1
      } finally {
        await querier.disconnect()
      }
      if (exitCode !== 0) process.exit(exitCode)
    }
  },
})

// Define find command
const findCommand = defineCommand({
  plugins: [refuseAmbiguousFlags()],
  meta: {
    name: 'find',
    description: 'Find deployment by address',
  },
  args: {
    env: {
      type: 'string',
      description: 'Environment (staging or production)',
      default: 'production',
    },
    address: {
      type: 'string',
      description: 'Contract address',
      required: true,
    },
    network: {
      type: 'string',
      description: 'Network name',
      required: true,
    },
    format: {
      type: 'string',
      description: 'Output format (json or table)',
      default: 'json',
    },
    useCache: {
      type: 'boolean',
      description:
        'Use local cache (default: true, use --no-use-cache to disable)',
    },
  },
  async run({ args }) {
    // Validate environment
    if (args.env !== 'staging' && args.env !== 'production') {
      consola.error('Environment must be either "staging" or "production"')
      process.exit(1)
    }

    // Validate format
    if (args.format !== 'json' && args.format !== 'table') {
      consola.error('Format must be either "json" or "table"')
      process.exit(1)
    }

    // Use cached querier by default
    if (flagIsOn(args.useCache, { whenAbsent: true })) {
      const cachedQuerier = new CachedDeploymentQuerier(
        config,
        args.env as keyof typeof EnvironmentEnum
      )

      try {
        const deployment = await cachedQuerier.findByAddress(
          args.address,
          args.network
        )

        if (deployment)
          if (args.format === 'table') console.log(formatDeployment(deployment))
          else outputJSON(deployment)
        else {
          process.exit(1)
        }
      } catch (error) {
        consola.error('Query failed:', error)
        process.exit(1)
      }
    } else {
      // Fallback to direct MongoDB query (when --no-use-cache is specified)
      const querier = new DeploymentLogQuerier(
        config,
        args.env as keyof typeof EnvironmentEnum
      )

      let exitCode = 0
      try {
        await querier.connect()
        const deployment = await querier.findByAddress(
          args.address,
          args.network
        )

        if (deployment)
          if (args.format === 'table') console.log(formatDeployment(deployment))
          else outputJSON(deployment)
        else {
          exitCode = 1
        }
      } catch (error) {
        consola.error('Query failed:', error)
        exitCode = 1
      } finally {
        await querier.disconnect()
      }
      if (exitCode !== 0) process.exit(exitCode)
    }
  },
})

// Define filter command
const filterCommand = defineCommand({
  plugins: [refuseAmbiguousFlags()],
  meta: {
    name: 'filter',
    description: 'Filter deployments by multiple criteria',
  },
  args: {
    env: {
      type: 'string',
      description: 'Environment (staging or production)',
      default: 'production',
    },
    contract: {
      type: 'string',
      description: 'Contract name',
      required: false,
    },
    network: {
      type: 'string',
      description: 'Network name',
      required: false,
    },

    version: {
      type: 'string',
      description: 'Contract version',
      required: false,
    },
    verified: {
      type: 'string',
      description: 'Verification status (true or false)',
      required: false,
    },
    limit: {
      type: 'string',
      description: 'Maximum number of results (default: 50)',
      required: false,
    },
    format: {
      type: 'string',
      description: 'Output format (json or table)',
      default: 'json',
    },
    useCache: {
      type: 'boolean',
      description:
        'Use local cache (default: true, use --no-use-cache to disable)',
    },
  },
  async run({ args }) {
    // Validate environment
    if (args.env !== 'staging' && args.env !== 'production') {
      consola.error('Environment must be either "staging" or "production"')
      process.exit(1)
    }

    // Validate format
    if (args.format !== 'json' && args.format !== 'table') {
      consola.error('Format must be either "json" or "table"')
      process.exit(1)
    }

    const filters: Record<string, unknown> = {}
    if (args.contract) filters.contractName = args.contract
    if (args.network) filters.network = args.network
    if (args.version) filters.version = args.version
    if (args.verified) filters.verified = args.verified === 'true'
    if (args.limit)
      filters.limit = ValidationUtils.safeParseInt(args.limit, 50, 1, 1000)

    // Use cached querier by default
    if (flagIsOn(args.useCache, { whenAbsent: true })) {
      const cachedQuerier = new CachedDeploymentQuerier(
        config,
        args.env as keyof typeof EnvironmentEnum
      )

      try {
        const deployments = await cachedQuerier.filterDeployments(filters)

        if (deployments.length > 0) {
          if (args.format === 'table') {
            consola.success(`Found ${deployments.length} deployment(s):`)
            deployments.forEach((deployment) => {
              console.log(formatDeployment(deployment))
            })
          } else outputJSON(deployments)
        } else if (args.format === 'table')
          consola.warn('No deployments found matching criteria')
        else outputJSON([])
      } catch (error) {
        consola.error('Query failed:', error)
        process.exit(1)
      }
    } else {
      // Fallback to direct MongoDB query (when --no-use-cache is specified)
      const querier = new DeploymentLogQuerier(
        config,
        args.env as keyof typeof EnvironmentEnum
      )

      let exitCode = 0
      try {
        await querier.connect()
        const deployments = await querier.filterDeployments(filters)

        if (deployments.length > 0) {
          if (args.format === 'table') {
            consola.success(`Found ${deployments.length} deployment(s):`)
            deployments.forEach((deployment) => {
              console.log(formatDeployment(deployment))
            })
          } else outputJSON(deployments)
        } else if (args.format === 'table')
          consola.warn('No deployments found matching criteria')
        else outputJSON([])
      } catch (error) {
        consola.error('Query failed:', error)
        exitCode = 1
      } finally {
        await querier.disconnect()
      }
      if (exitCode !== 0) process.exit(exitCode)
    }
  },
})

// Define history command
const historyCommand = defineCommand({
  plugins: [refuseAmbiguousFlags()],
  meta: {
    name: 'history',
    description: 'Get deployment history for a contract on a network',
  },
  args: {
    env: {
      type: 'string',
      description: 'Environment (staging or production)',
      default: 'production',
    },
    contract: {
      type: 'string',
      description: 'Contract name',
      required: true,
    },
    network: {
      type: 'string',
      description: 'Network name',
      required: true,
    },
    format: {
      type: 'string',
      description: 'Output format (json or table)',
      default: 'json',
    },
    useCache: {
      type: 'boolean',
      description:
        'Use local cache (default: true, use --no-use-cache to disable)',
    },
  },
  async run({ args }) {
    // Validate environment
    if (args.env !== 'staging' && args.env !== 'production') {
      consola.error('Environment must be either "staging" or "production"')
      process.exit(1)
    }

    // Validate format
    if (args.format !== 'json' && args.format !== 'table') {
      consola.error('Format must be either "json" or "table"')
      process.exit(1)
    }

    // Use cached querier by default
    if (flagIsOn(args.useCache, { whenAbsent: true })) {
      const cachedQuerier = new CachedDeploymentQuerier(
        config,
        args.env as keyof typeof EnvironmentEnum
      )

      try {
        const deployments = await cachedQuerier.getDeploymentHistory(
          args.contract,
          args.network
        )

        if (deployments.length > 0)
          if (args.format === 'table') {
            consola.success(`Found ${deployments.length} deployment(s):`)
            deployments.forEach((deployment) => {
              console.log(formatDeployment(deployment))
            })
          } else outputJSON(deployments)
        else {
          process.exit(1)
        }
      } catch (error) {
        consola.error('Query failed:', error)
        process.exit(1)
      }
    } else {
      // Fallback to direct MongoDB query (when --no-use-cache is specified)
      const querier = new DeploymentLogQuerier(
        config,
        args.env as keyof typeof EnvironmentEnum
      )

      let exitCode = 0
      try {
        await querier.connect()
        const deployments = await querier.getDeploymentHistory(
          args.contract,
          args.network
        )

        if (deployments.length > 0)
          if (args.format === 'table') {
            consola.success(`Found ${deployments.length} deployment(s):`)
            deployments.forEach((deployment) => {
              console.log(formatDeployment(deployment))
            })
          } else outputJSON(deployments)
        else {
          exitCode = 1
        }
      } catch (error) {
        consola.error('Query failed:', error)
        exitCode = 1
      } finally {
        await querier.disconnect()
      }
      if (exitCode !== 0) process.exit(exitCode)
    }
  },
})

// Define exists command (for bash script compatibility)
const existsCommand = defineCommand({
  plugins: [refuseAmbiguousFlags()],
  meta: {
    name: 'exists',
    description:
      'Check if a deployment exists (bash-compatible - returns exit code 0 if exists, 1 if not)',
  },
  args: {
    env: {
      type: 'string',
      description: 'Environment (staging or production)',
      default: 'production',
    },
    contract: {
      type: 'string',
      description: 'Contract name',
      required: true,
    },
    network: {
      type: 'string',
      description: 'Network name',
      required: true,
    },
    version: {
      type: 'string',
      description: 'Contract version',
      required: true,
    },
    useCache: {
      type: 'boolean',
      description:
        'Use local cache (default: true, use --no-use-cache to disable)',
    },
  },
  async run({ args }) {
    // Validate environment
    if (args.env !== 'staging' && args.env !== 'production') {
      consola.error('Environment must be either "staging" or "production"')
      process.exit(1)
    }

    // Use cached querier by default
    if (flagIsOn(args.useCache, { whenAbsent: true })) {
      const cachedQuerier = new CachedDeploymentQuerier(
        config,
        args.env as keyof typeof EnvironmentEnum
      )

      try {
        const deployments = await cachedQuerier.filterDeployments({
          contractName: args.contract,
          network: args.network,
          version: args.version,
          limit: 1,
        })

        // Exit with code 0 if exists, 1 if not (bash-compatible)
        process.exit(deployments.length > 0 ? 0 : 1)
      } catch (error) {
        // Exit with error code on failure
        consola.error('Error checking deployment existence:', error)
        process.exit(1)
      }
    } else {
      // Fallback to direct MongoDB query (when --no-use-cache is specified)
      const querier = new DeploymentLogQuerier(
        config,
        args.env as keyof typeof EnvironmentEnum
      )

      let exitCode = 0
      try {
        await querier.connect()
        const deployments = await querier.filterDeployments({
          contractName: args.contract,
          network: args.network,
          version: args.version,
          limit: 1,
        })

        // Exit with code 0 if exists, 1 if not (bash-compatible)
        exitCode = deployments.length > 0 ? 0 : 1
      } catch (error) {
        // Exit with error code on failure
        consola.error('Error checking deployment existence:', error)
        exitCode = 1
      } finally {
        await querier.disconnect()
      }
      process.exit(exitCode)
    }
  },
})

// Define get command (for bash script data retrieval)
const getCommand = defineCommand({
  plugins: [refuseAmbiguousFlags()],
  meta: {
    name: 'get',
    description: 'Get deployment info as JSON',
  },
  args: {
    env: {
      type: 'string',
      description: 'Environment (staging or production)',
      default: 'production',
    },
    contract: {
      type: 'string',
      description: 'Contract name',
      required: true,
    },
    network: {
      type: 'string',
      description: 'Network name',
      required: true,
    },
    version: {
      type: 'string',
      description: 'Contract version',
      required: true,
    },
    format: {
      type: 'string',
      description: 'Output format (json or table)',
      default: 'json',
    },
    useCache: {
      type: 'boolean',
      description:
        'Use local cache (default: true, use --no-use-cache to disable)',
    },
  },
  async run({ args }) {
    // Validate environment
    if (args.env !== 'staging' && args.env !== 'production') {
      consola.error('Environment must be either "staging" or "production"')
      process.exit(1)
    }

    // Validate format
    if (args.format !== 'json' && args.format !== 'table') {
      consola.error('Format must be either "json" or "table"')
      process.exit(1)
    }

    // Use cached querier by default
    if (flagIsOn(args.useCache, { whenAbsent: true })) {
      const cachedQuerier = new CachedDeploymentQuerier(
        config,
        args.env as keyof typeof EnvironmentEnum
      )

      try {
        const deployments = await cachedQuerier.filterDeployments({
          contractName: args.contract,
          network: args.network,
          version: args.version,
          limit: 1,
        })

        if (deployments.length === 0) {
          process.exit(1)
        }

        const deployment = deployments[0]
        if (!deployment) {
          process.exit(1)
        }

        if (args.format === 'table') console.log(formatDeployment(deployment))
        else console.log(JSON.stringify(deployment, null, 2))
      } catch (error) {
        consola.error('Error querying cached deployment logs:', error)
        process.exit(1)
      }
    } else {
      // Fallback to direct MongoDB query (when --no-use-cache is specified)
      const querier = new DeploymentLogQuerier(
        config,
        args.env as keyof typeof EnvironmentEnum
      )

      let exitCode = 0
      try {
        await querier.connect()
        const deployments = await querier.filterDeployments({
          contractName: args.contract,
          network: args.network,
          version: args.version,
          limit: 1,
        })

        if (deployments.length === 0) {
          exitCode = 1
        } else {
          const deployment = deployments[0]
          if (!deployment) {
            exitCode = 1
          } else {
            if (args.format === 'table')
              console.log(formatDeployment(deployment))
            else console.log(JSON.stringify(deployment, null, 2))
          }
        }
      } catch (error) {
        consola.error('Error querying deployment logs:', error)
        exitCode = 1
      } finally {
        await querier.disconnect()
      }
      if (exitCode !== 0) process.exit(exitCode)
    }
  },
})

// Define batch command (multiple lookups in one process / few MongoDB round-trips)
const batchCommand = defineCommand({
  plugins: [refuseAmbiguousFlags()],
  meta: {
    name: 'batch',
    description:
      'Run multiple lookups (get/latest/find/exists/history) in one invocation. ' +
      'Pass a JSON array of query objects via --queries (use --queries=- to read from stdin).',
  },
  args: {
    env: {
      type: 'string',
      description:
        'Default environment for queries without a per-query env (staging or production)',
      default: 'production',
    },
    queries: {
      type: 'string',
      description:
        'JSON array of queries: [{id?, op, env?, contract?, network?, version?, address?}]. ' +
        'Use --queries=- to read the JSON from stdin (equals form required; ' +
        'citty parses a bare "-" after a flag as empty).',
      required: true,
    },
    useCache: {
      type: 'boolean',
      description:
        'Use local cache (default: true, use --no-use-cache to disable)',
    },
  },
  async run({ args }) {
    // Validate environment
    if (args.env !== 'staging' && args.env !== 'production') {
      consola.error('Environment must be either "staging" or "production"')
      process.exit(1)
    }
    const defaultEnv = args.env as keyof typeof EnvironmentEnum

    let queriesJson = args.queries
    if (queriesJson === '-') {
      let input = ''
      process.stdin.setEncoding('utf8')
      for await (const chunk of process.stdin) input += chunk
      queriesJson = input
    }

    // One DeploymentLogQuerier per environment is shared across all direct (no-cache)
    // queries in the batch; track them so connections are closed on exit.
    const directQueriers: DeploymentLogQuerier[] = []
    let exitCode = 0
    try {
      const requests = parseBatchQueries(queriesJson)
      const results = await executeBatchQueries(
        requests,
        defaultEnv,
        async (env): Promise<IBatchQuerier> => {
          if (flagIsOn(args.useCache, { whenAbsent: true }))
            return new CachedDeploymentQuerier(config, env)
          const querier = new DeploymentLogQuerier(config, env)
          await querier.connect()
          directQueriers.push(querier)
          return querier
        }
      )
      outputJSON(results)
    } catch (error) {
      consola.error('Batch query failed:', error)
      exitCode = 1
    } finally {
      await Promise.all(directQueriers.map((querier) => querier.disconnect()))
    }
    // Always exit explicitly: shell callers capture this command via $(...) and
    // block until the process exits, so any stray handle (e.g. a leaked MongoDB
    // monitor socket) would otherwise hang the calling deploy script forever.
    process.exit(exitCode)
  },
})

// Main command with subcommands
const main = defineCommand({
  plugins: [refuseAmbiguousFlags()],
  meta: {
    name: 'query-deployment-logs',
    description: 'Query deployment logs from MongoDB',
    version: '1.0.0',
  },
  subCommands: {
    latest: latestCommand,
    list: listCommand,
    find: findCommand,
    filter: filterCommand,
    history: historyCommand,
    exists: existsCommand,
    get: getCommand,
    batch: batchCommand,
  },
})

// Run the CLI
runMain(main)

export { DeploymentLogQuerier }
