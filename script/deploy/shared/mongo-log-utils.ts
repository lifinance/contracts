import { execSync } from 'child_process'

import { consola } from 'consola'
import {
  MongoClient,
  type Db,
  type Collection,
  type ObjectId,
  type Document,
  type Filter,
} from 'mongodb'

import type { EnvironmentEnum } from '../../common/types'
import { sleep } from '../../utils/delay'

import {
  captureGitProvenance,
  PROVENANCE_UNKNOWN,
  type ICaptureProvenanceOptions,
  type ProvenanceActor,
} from './git-provenance'
import type { IRecordedCodehash } from './record-codehash'
import { REPO_UNKNOWN, readRepoIdentity } from './repo-identity'

/**
 * Represents a deployment record stored in MongoDB
 * @interface IDeploymentRecord
 */
export interface IDeploymentRecord {
  /** MongoDB document ID */
  _id?: ObjectId
  /** Name of the deployed contract */
  contractName: string
  /** Network where the contract was deployed (e.g., 'mainnet', 'polygon') */
  network: string
  /** Version of the contract */
  version: string
  /** Contract address on the blockchain */
  address: string
  /** Number of optimizer runs used during compilation */
  optimizerRuns: string
  /** Timestamp when the contract was deployed */
  timestamp: Date
  /** Constructor arguments used during deployment */
  constructorArgs: string
  /** Salt value used for CREATE3 deployments (empty string if not used) */
  salt: string
  /** Whether the contract has been verified on block explorer */
  verified: boolean
  /** Solidity compiler version used during deployment (empty string if not specified) */
  solcVersion: string
  /** EVM version used during deployment (empty string if not specified) */
  evmVersion: string
  /** ZK Solidity compiler version for zkSync deployments (empty string if not specified) */
  zkSolcVersion: string
  /** Git commit hash of the local codebase at the time this record was logged */
  gitCommitHash: string
  /**
   * Repository the commit was logged from, as `host/owner/repo`. Absent on
   * records written before this field existed; `'UNKNOWN'` when the capture ran
   * and could not identify a remote.
   */
  repo?: string
  /**
   * Branch checked out when the record was logged, `'HEAD'` on a detached
   * checkout, or `'UNKNOWN'` when the capture failed. Absent on records written
   * before this field existed.
   */
  gitBranch?: string
  /**
   * Working-tree paths that differed from `gitCommitHash` at log time, with the
   * artefacts the deploy pipeline rewrites during its own run excluded. An
   * empty array means the capture ran and found a clean tree; absent means no
   * capture ran, or ran and could not read the tree. Broader on purpose than
   * the build-affecting paths `assertTreeRecordable` refuses a deploy on: this
   * one is a reviewer's view of the whole tree, not the subset that changes
   * what a rebuild produces.
   */
  dirtyTreeScoped?: string[]
  /** True when more dirty paths existed than `dirtyTreeScoped` records. */
  dirtyTreeTruncated?: boolean
  /**
   * Execution context the deploy ran in: `'human'`, `'bot'` (an unattended job
   * that set `SAFE_PROPOSAL_ACTOR=bot`), `'ci'`, or `'UNKNOWN'` when nothing
   * identified the caller.
   */
  actor?: ProvenanceActor
  /**
   * The code found at `address` after the deploy, as observed by the run that
   * deployed it. Absent on any record whose deploy ran no post-deploy check,
   * which is not a statement that the deployed code differs from anything.
   *
   * Reports, never decides: the run that wrote it chose the bytes it hashed, so
   * a check that has to be sound recomputes from the chain and reads this only
   * as what was claimed at deploy time.
   */
  codehash?: IRecordedCodehash
  /** When this record was created in the database */
  createdAt: Date
  /** When this record was last updated in the database */
  updatedAt: Date
  /** Composite key for contract-network lookups */
  contractNetworkKey: string
  /** Composite key for contract-version lookups */
  contractVersionKey: string
}

/**
 * Configuration options for MongoDB connection and operations
 * @interface IConfig
 */
export interface IConfig {
  /** MongoDB connection URI */
  mongoUri: string
  /** Number of records to process in each batch operation */
  batchSize: number
  /** MongoDB database name */
  databaseName: string
}

/**
 * Extended configuration for update operations that need file paths
 */
export interface IUpdateConfig extends IConfig {
  /** Path to local JSON deployment log file */
  logFilePath: string
}

/** Wraps a value in `{ $eq }` so MongoDB treats it as a literal match (blocks operator injection). */
export function mongoEq<T>(value: T): { $eq: T } {
  return { $eq: value }
}

/**
 * Captures the git commit hash of the local codebase HEAD at call time.
 * Returns 'UNKNOWN' (with a warning) if it cannot be determined, e.g. when
 * running outside a git checkout. 'UNKNOWN' is a deliberate sentinel distinct
 * from the empty string used for records logged before EXSC-330, so a failed
 * capture stays visible on later audits instead of blending in as legacy data.
 */
export function getCurrentGitCommitHash(): string {
  try {
    return execSync('git rev-parse HEAD', { encoding: 'utf8' }).trim()
  } catch (error) {
    consola.warn(`Failed to determine git commit hash: ${error}`)
    return 'UNKNOWN'
  }
}

/**
 * Captures the repository the local codebase was cloned from, as
 * `host/owner/repo`. Returns 'UNKNOWN' (with a warning) when there is no
 * `origin` remote or its URL names no host and path — the same sentinel, and
 * the same reason, as the commit hash above: a failed capture has to stay
 * visible on later audits rather than blending in as legacy data.
 */
export function getCurrentRepo(): string {
  const identity = readRepoIdentity()
  if (identity === REPO_UNKNOWN)
    consola.warn('Could not identify a repository from the origin remote')
  return identity
}

/** The record fields describing which code and whose run produced a deployment. */
export type IRecordProvenance = Pick<
  IDeploymentRecord,
  | 'gitCommitHash'
  | 'repo'
  | 'gitBranch'
  | 'dirtyTreeScoped'
  | 'dirtyTreeTruncated'
  | 'actor'
>

/** The provenance halves of an upsert: what to set, and what only to set on insert. */
export interface IProvenanceUpdate {
  set: Partial<IRecordProvenance>
  setOnInsert: Partial<IRecordProvenance>
}

/**
 * Captures every provenance field for a record about to be logged.
 *
 * Reads {@link captureGitProvenance}, the same capture the Safe proposal
 * document is built from, so a deployment and the proposal that installs it
 * cannot disagree about the branch or the dirty tree they came from.
 *
 * @param options - Overrides forwarded to the capture; production passes none.
 * @returns The provenance fields, each degraded to a sentinel on failure, plus
 * any non-fatal capture problems so a sentinel stays explainable.
 */
export function captureRecordProvenance(
  options?: ICaptureProvenanceOptions
): IRecordProvenance & {
  captureErrors?: string[]
} {
  const captured = captureGitProvenance({ resolvePrUrl: false, ...options })
  return {
    gitCommitHash: captured.gitCommit,
    repo: getCurrentRepo(),
    gitBranch: captured.gitBranch,
    ...(captured.dirtyTreeRead
      ? {
          dirtyTreeScoped: captured.dirtyTreeScoped,
          dirtyTreeTruncated: captured.dirtyTreeTruncated === true,
        }
      : {}),
    actor: captured.actor,
    ...(captured.captureErrors?.length
      ? { captureErrors: captured.captureErrors }
      : {}),
  }
}

/**
 * Splits a record's provenance fields across `$set` and `$setOnInsert`.
 *
 * The add CLI writes these to Mongo only, so a JSON-sourced record carries
 * none of them and an unconditional `$set` would erase what Mongo already
 * holds. The `UNKNOWN` sentinels of `repo`, `gitBranch` and `actor` are handled
 * the same way for the opposite reason: each is a real answer on a fresh
 * insert, and a downgrade on an existing one, so it goes in only where there is
 * nothing to lose. `gitCommitHash` is the exception, unchanged here: its
 * sentinel is a plain truthy string and still reaches `$set`.
 *
 * A later clean capture must not `$set` an empty dirty list over a dirty one:
 * that is the tell-tale of the deploy this field exists to surface, and the
 * person who produced it is the one who would re-log from a cleaned tree.
 * An empty list is therefore a real answer on insert only, same as the
 * `UNKNOWN` sentinels. A new non-empty list still `$set`s — that is more
 * evidence, not less.
 *
 * @param record - The record about to be written.
 * @returns The two update fragments, either of which may be empty.
 */
export function provenanceUpdate(record: IRecordProvenance): IProvenanceUpdate {
  const capturedDirtyTree = record.dirtyTreeScoped !== undefined
  const dirtyPaths = record.dirtyTreeScoped ?? []
  const dirtyEvidence =
    dirtyPaths.length > 0 || record.dirtyTreeTruncated === true
  return {
    set: {
      ...(record.gitCommitHash ? { gitCommitHash: record.gitCommitHash } : {}),
      ...(record.repo && record.repo !== REPO_UNKNOWN
        ? { repo: record.repo }
        : {}),
      ...(record.gitBranch && record.gitBranch !== PROVENANCE_UNKNOWN
        ? { gitBranch: record.gitBranch }
        : {}),
      ...(record.actor && record.actor !== PROVENANCE_UNKNOWN
        ? { actor: record.actor }
        : {}),
      ...(dirtyEvidence
        ? {
            dirtyTreeScoped: record.dirtyTreeScoped,
            dirtyTreeTruncated: record.dirtyTreeTruncated === true,
          }
        : {}),
    },
    setOnInsert: {
      // '' = "predates EXSC-330"
      ...(record.gitCommitHash ? {} : { gitCommitHash: '' }),
      ...(record.repo === REPO_UNKNOWN ? { repo: REPO_UNKNOWN } : {}),
      ...(record.gitBranch === PROVENANCE_UNKNOWN
        ? { gitBranch: PROVENANCE_UNKNOWN }
        : {}),
      ...(record.actor === PROVENANCE_UNKNOWN
        ? { actor: PROVENANCE_UNKNOWN }
        : {}),
      ...(capturedDirtyTree && !dirtyEvidence
        ? {
            dirtyTreeScoped: [],
            dirtyTreeTruncated: false,
          }
        : {}),
    },
  }
}

/**
 * Renders a record's scoped dirty tree for a one-line human summary.
 *
 * @param record - The record whose dirty tree to describe.
 * @returns `'unknown'` when no readable capture happened — which must never
 * read as a clean tree — `'no'` for a clean one, else the path count.
 */
export function describeDirtyTree(
  record: Pick<IDeploymentRecord, 'dirtyTreeScoped' | 'dirtyTreeTruncated'>
): string {
  const paths = record.dirtyTreeScoped
  if (paths === undefined) return 'unknown'
  if (paths.length === 0) return 'no'
  return `${paths.length}${record.dirtyTreeTruncated ? '+' : ''} path(s)`
}

/** A single-record upsert: the identity it matches on, and the update it applies. */
export interface IDeploymentUpsert {
  filter: Filter<IDeploymentRecord>
  update: {
    $set: Partial<IDeploymentRecord> & { updatedAt: Date }
    $setOnInsert: Partial<IDeploymentRecord> & { createdAt: Date }
  }
}

/**
 * Builds the upsert for one deployment record.
 *
 * The filter is deliberately the four identity fields only. Provenance stays
 * out of it: matching on branch or dirtiness would make every re-log from a
 * different tree insert a second row for the same deployed address.
 *
 * @param record - The record about to be written.
 * @param now - Timestamp for the `updatedAt`/`createdAt` stamps.
 * @returns The filter and update to hand to `updateOne`.
 */
export function buildDeploymentUpsert(
  record: IDeploymentRecord,
  now: Date = new Date()
): IDeploymentUpsert {
  const provenance = provenanceUpdate(record)
  return {
    filter: {
      contractName: mongoEq(record.contractName),
      network: mongoEq(record.network),
      version: mongoEq(record.version),
      address: mongoEq(record.address),
    },
    update: {
      $set: {
        contractName: record.contractName,
        network: record.network,
        version: record.version,
        address: record.address,
        optimizerRuns: record.optimizerRuns,
        timestamp: record.timestamp,
        constructorArgs: record.constructorArgs,
        salt: record.salt,
        verified: record.verified,
        solcVersion: record.solcVersion,
        evmVersion: record.evmVersion,
        zkSolcVersion: record.zkSolcVersion,
        // Spread rather than assigned, because the driver runs with
        // `ignoreUndefined: false` and would write an absent value as a null: a
        // re-log from a run that took no post-deploy observation has nothing to
        // say about the code at this address, and must not erase what a run
        // that did observe it stored.
        ...(record.codehash ? { codehash: record.codehash } : {}),
        ...provenance.set,
        contractNetworkKey: record.contractNetworkKey,
        contractVersionKey: record.contractVersionKey,
        updatedAt: now,
      },
      $setOnInsert: {
        createdAt: now,
        ...provenance.setOnInsert,
      },
    },
  }
}

const DEPLOYMENT_QUERY_EQ_KEYS = [
  'contractName',
  'network',
  'version',
  'address',
  'optimizerRuns',
  'salt',
  'verified',
  'solcVersion',
  'evmVersion',
  'zkSolcVersion',
  'gitCommitHash',
  'repo',
  'contractNetworkKey',
  'contractVersionKey',
  'timestamp',
  'createdAt',
  'updatedAt',
] as const satisfies readonly (keyof IDeploymentRecord)[]

/** Builds a strict equality filter from partial deployment fields (whitelist only). */
export function deploymentRecordEqFilter(
  filters: Partial<IDeploymentRecord>
): Filter<IDeploymentRecord> {
  const out: Record<string, { $eq: unknown }> = {}
  for (const key of DEPLOYMENT_QUERY_EQ_KEYS) {
    const v = filters[key]
    if (v !== undefined) out[key] = mongoEq(v)
  }
  return out as Filter<IDeploymentRecord>
}

/**
 * Singleton class for managing MongoDB database connections
 * Provides a shared connection instance to avoid connection overhead
 * @class DatabaseConnectionManager
 */
export class DatabaseConnectionManager {
  private static instance: DatabaseConnectionManager
  private client: MongoClient | null = null
  private db: Db | null = null
  private isConnected = false

  /**
   * Private constructor to enforce singleton pattern
   * @param config - Database configuration options
   */
  private constructor(private config: IConfig) {}

  /**
   * Gets the singleton instance of the database connection manager
   * @param config - Database configuration options
   * @returns The singleton DatabaseConnectionManager instance
   */
  public static getInstance(config: IConfig): DatabaseConnectionManager {
    if (!DatabaseConnectionManager.instance)
      DatabaseConnectionManager.instance = new DatabaseConnectionManager(config)

    return DatabaseConnectionManager.instance
  }

  /**
   * Establishes connection to MongoDB with retry logic
   * Uses exponential backoff for retries on connection failures
   * @throws {Error} When connection fails after all retry attempts
   */
  public async connect(): Promise<void> {
    if (this.isConnected && this.client && this.db) return

    const maxRetries = 3
    let retryCount = 0

    while (retryCount < maxRetries)
      try {
        this.client = new MongoClient(this.config.mongoUri)
        await this.client.connect()
        this.db = this.client.db(this.config.databaseName)
        this.isConnected = true
        // Use stderr so stdout stays JSON-only when used from bash (e.g. query-deployment-logs batch)
        process.stderr.write(
          '[info] Connected to MongoDB (shared connection)\n'
        )
        return
      } catch (error) {
        retryCount++
        if (retryCount === maxRetries) {
          consola.error('Failed to connect to MongoDB after retries:', error)
          throw error
        }

        const delay = Math.pow(2, retryCount) * 1000
        consola.warn(`MongoDB connection failed, retrying in ${delay}ms...`)
        await sleep(delay)
      }
  }

  /**
   * Gets a MongoDB collection for the specified environment
   * @template T - The document type for the collection
   * @param environment - The deployment environment ('staging' or 'production')
   * @returns MongoDB collection instance
   * @throws {Error} When database is not connected
   */
  public getCollection<T extends Document = IDeploymentRecord>(
    environment: keyof typeof EnvironmentEnum
  ): Collection<T> {
    if (!this.db)
      throw new Error('Database not connected. Call connect() first.')

    return this.db.collection<T>(environment)
  }

  /**
   * Closes the MongoDB connection and cleans up resources
   */
  public async disconnect(): Promise<void> {
    if (this.client && this.isConnected) {
      await this.client.close()
      this.client = null
      this.db = null
      this.isConnected = false
      // Use stderr so stdout stays JSON-only when used from bash (e.g. query-deployment-logs batch)
      process.stderr.write('[info] Disconnected from MongoDB\n')
    }
  }

  /**
   * Checks if the database connection is currently active
   * @returns True if connected, false otherwise
   */
  public isConnectionActive(): boolean {
    return this.isConnected && this.client !== null && this.db !== null
  }
}

/**
 * Utility class for validating deployment data and input parameters
 * Contains static methods for various validation scenarios
 * @class ValidationUtils
 */
export class ValidationUtils {
  /**
   * Validates if a timestamp string is valid and within reasonable bounds
   * @param timestamp - The timestamp string to validate
   * @returns True if the timestamp is valid, false otherwise
   */
  public static isValidTimestamp(timestamp: string): boolean {
    if (!timestamp || typeof timestamp !== 'string') return false

    if (timestamp.trim() === '' || timestamp === 'Invalid Date') return false

    const parsedDate = new Date(timestamp)

    if (isNaN(parsedDate.getTime())) return false

    const now = new Date()
    const minDate = new Date('2020-01-01')
    const maxDate = new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000)

    return parsedDate >= minDate && parsedDate <= maxDate
  }

  /**
   * Type guard to validate environment strings
   * @param env - The environment string to validate
   * @returns True if env is 'staging' or 'production'
   */
  public static isValidEnvironment(
    env: string
  ): env is keyof typeof EnvironmentEnum {
    return env === 'staging' || env === 'production'
  }

  /**
   * Type guard to validate if a partial record contains all required fields
   * @param record - Partial deployment record to validate
   * @returns True if all required fields are present
   */
  public static isValidDeploymentRecord(
    record: Partial<IDeploymentRecord>
  ): record is IDeploymentRecord {
    const required = ['contractName', 'network', 'version', 'address']
    return required.every((field) => record[field as keyof IDeploymentRecord])
  }

  /**
   * Validates raw deployment data from JSON files
   * Checks for required fields and proper data types
   * ALL fields must be strings - NO null or undefined allowed
   * Empty strings "" are acceptable for optional data
   * @param data - Unknown data to validate
   * @returns True if data matches expected raw deployment structure
   */
  public static isValidRawDeploymentData(data: unknown): boolean {
    if (typeof data !== 'object' || data === null) return false

    const deployment = data as Record<string, unknown>

    // ALL fields are required and must be strings (can be empty string "")
    const requiredStringFields = [
      'ADDRESS',
      'OPTIMIZER_RUNS',
      'TIMESTAMP',
      'CONSTRUCTOR_ARGS',
      'SALT',
      'VERIFIED',
      'SOLC_VERSION',
      'EVM_VERSION',
      'ZK_SOLC_VERSION',
    ]

    // Check that all fields exist and are strings (NOT null or undefined)
    for (const field of requiredStringFields) {
      const value = deployment[field]
      // Explicitly reject null and undefined - only strings allowed
      if (value === null || value === undefined) return false
      if (typeof value !== 'string') return false
    }

    // ADDRESS must not be empty
    if (!deployment.ADDRESS) return false

    if (!ValidationUtils.isValidTimestamp(deployment.TIMESTAMP as string))
      return false

    const verified = deployment.VERIFIED as string
    if (verified !== 'true' && verified !== 'false') return false

    return true
  }

  /**
   * Validates that compiler version fields are present based on network type
   * @param record - The deployment record to validate
   * @param networkConfig - Optional network configuration (from networks.json)
   * @returns Array of warning messages for missing compiler versions (empty if all good)
   */
  public static validateCompilerVersions(
    record: IDeploymentRecord,
    networkConfig?: { isZkEVM?: boolean }
  ): string[] {
    const warnings: string[] = []

    // For zkEVM networks, we need zkSolcVersion
    if (networkConfig?.isZkEVM) {
      if (!record.zkSolcVersion || record.zkSolcVersion === '') {
        warnings.push(
          `zkEVM network '${record.network}' should have ZK_SOLC_VERSION but it's empty`
        )
      }
      // zkEVM networks may also have solcVersion and evmVersion
      if (!record.solcVersion || record.solcVersion === '') {
        warnings.push(
          `zkEVM network '${record.network}' should have SOLC_VERSION but it's empty`
        )
      }
    } else {
      // For regular EVM networks, we need solcVersion and evmVersion
      if (!record.solcVersion || record.solcVersion === '') {
        warnings.push(
          `EVM network '${record.network}' should have SOLC_VERSION but it's empty`
        )
      }
      if (!record.evmVersion || record.evmVersion === '') {
        warnings.push(
          `EVM network '${record.network}' should have EVM_VERSION but it's empty`
        )
      }
      // zkSolcVersion should be empty for non-zkEVM networks
      if (record.zkSolcVersion && record.zkSolcVersion !== '') {
        warnings.push(
          `Non-zkEVM network '${record.network}' has ZK_SOLC_VERSION but shouldn't`
        )
      }
    }

    return warnings
  }

  /**
   * Safely parses a string to integer with validation and constraints
   * @param value - String value to parse
   * @param defaultValue - Default value to return if parsing fails
   * @param min - Optional minimum value constraint
   * @param max - Optional maximum value constraint
   * @returns Parsed integer within constraints, or default value
   */
  public static safeParseInt(
    value: string | undefined,
    defaultValue: number,
    min?: number,
    max?: number
  ): number {
    if (!value || typeof value !== 'string') return defaultValue

    const trimmed = value.trim()
    if (trimmed === '') return defaultValue

    // Check if the string contains only digits (and optional leading minus for negative numbers)
    if (!/^-?\d+$/.test(trimmed)) return defaultValue

    const parsed = parseInt(trimmed, 10)

    // Check for NaN (shouldn't happen with our regex, but safety first)
    if (isNaN(parsed)) return defaultValue

    // Apply min/max constraints if provided
    if (min !== undefined && parsed < min) return min

    if (max !== undefined && parsed > max) return max

    return parsed
  }
}

/**
 * Manages MongoDB indexes for optimal query performance
 * Ensures required indexes exist on deployment collections
 * @class IndexManager
 */
export class IndexManager {
  /**
   * Creates necessary indexes on the deployment collection if they don't exist
   * Indexes are created for common query patterns:
   * - contract_network_version: For finding specific contract deployments
   * - contract_network_key_version: For composite key lookups
   * - timestamp_desc: For chronological queries (latest first)
   * - address: For address-based lookups
   *
   * @param collection - MongoDB collection to create indexes on
   */
  public static async ensureIndexes(
    collection: Collection<IDeploymentRecord>
  ): Promise<void> {
    const indexSpecs: Array<{
      key: Record<string, 1 | -1>
      name: string
    }> = [
      {
        key: { contractName: 1, network: 1, version: 1 },
        name: 'contract_network_version',
      },
      {
        key: { contractNetworkKey: 1, version: 1 },
        name: 'contract_network_key_version',
      },
      {
        key: { timestamp: -1 },
        name: 'timestamp_desc',
      },
      {
        key: { address: 1 },
        name: 'address',
      },
    ]

    try {
      const existingIndexes = await collection.listIndexes().toArray()
      const existingIndexNames = new Set(existingIndexes.map((idx) => idx.name))

      for (const indexSpec of indexSpecs)
        if (!existingIndexNames.has(indexSpec.name))
          try {
            await collection.createIndex(
              indexSpec.key,
              {
                name: indexSpec.name,
              },
              undefined
            )
            // Use stderr so stdout stays JSON-only when used from bash
            process.stderr.write(`[info] Created index: ${indexSpec.name}\n`)
          } catch (error) {
            consola.warn(`Failed to create index ${indexSpec.name}:`, error)
          }
    } catch (error) {
      consola.warn('Failed to list existing indexes:', error)
    }
  }
}

/**
 * Formats a deployment record for human-readable display
 * @param deployment - The deployment record to format
 * @returns Formatted string representation of the deployment
 */
export function formatDeployment(deployment: IDeploymentRecord): string {
  return `
Contract: ${deployment.contractName}
Network: ${deployment.network}
Version: ${deployment.version}
Address: ${deployment.address}
Timestamp: ${deployment.timestamp.toISOString()}
Verified: ${deployment.verified}
Optimizer Runs: ${deployment.optimizerRuns}
${deployment.salt ? `Salt: ${deployment.salt}` : ''}
---`
}

/**
 * Creates a unique key for a deployment record
 * Used for deduplication and comparison operations
 * @param record - The deployment record to create a key for
 * @returns Unique string key combining contract name, network, version, and address
 */
export function createDeploymentKey(record: IDeploymentRecord): string {
  return `${record.contractName}-${record.network}-${record.version}-${record.address}`
}

/**
 * Raw deployment data structure from JSON files
 * All fields are required - use empty string "" for not applicable fields
 * NO null or undefined values allowed
 */
export interface IRawDeploymentData {
  ADDRESS: string
  OPTIMIZER_RUNS: string
  TIMESTAMP: string
  CONSTRUCTOR_ARGS: string
  SALT: string
  VERIFIED: string
  SOLC_VERSION: string
  EVM_VERSION: string
  ZK_SOLC_VERSION: string
  /** Optional: absent on records logged before EXSC-330 */
  GIT_COMMIT_HASH?: string
}

/**
 * Options for processing JSON data
 */
export interface IProcessJsonOptions {
  /** Callback for logging warnings about skipped records */
  onSkip?: (message: string) => void
}

/**
 * Handles transformation of raw JSON data to structured deployment records
 * Provides methods for converting between different data formats
 * @class RecordTransformer
 */
export class RecordTransformer {
  /**
   * Creates a transformer function that converts raw deployment data to IDeploymentRecord
   * Uses currying to pre-configure contract metadata
   * @param contractName - Name of the contract being deployed
   * @param network - Network where the contract was deployed
   * @param version - Version of the contract
   * @returns Function that transforms raw data to IDeploymentRecord or null if invalid
   */
  public static transformRawToDeployment =
    (contractName: string, network: string, version: string) =>
    (rawData: unknown): IDeploymentRecord | null => {
      if (!ValidationUtils.isValidRawDeploymentData(rawData)) return null

      // Type assertion is safe here because validation passed
      const validData = rawData as {
        ADDRESS: string
        OPTIMIZER_RUNS: string
        TIMESTAMP: string
        CONSTRUCTOR_ARGS: string
        VERIFIED: string
        SALT?: string
        SOLC_VERSION?: string
        EVM_VERSION?: string
        ZK_SOLC_VERSION?: string
        GIT_COMMIT_HASH?: string
      }

      try {
        return {
          contractName,
          network,
          version,
          address: validData.ADDRESS,
          optimizerRuns: validData.OPTIMIZER_RUNS,
          timestamp: new Date(validData.TIMESTAMP),
          constructorArgs: validData.CONSTRUCTOR_ARGS,
          // JSON is source of truth - all optional fields default to empty string
          salt: validData.SALT || '',
          verified: validData.VERIFIED === 'true',
          solcVersion: validData.SOLC_VERSION || '',
          evmVersion: validData.EVM_VERSION || '',
          zkSolcVersion: validData.ZK_SOLC_VERSION || '',
          // Absent on records logged before EXSC-330 - default to empty string
          gitCommitHash: validData.GIT_COMMIT_HASH || '',
          createdAt: new Date(),
          updatedAt: new Date(),
          contractNetworkKey: `${contractName}-${network}`,
          contractVersionKey: `${contractName}-${version}`,
        }
      } catch {
        return null
      }
    }

  /**
   * Processes nested JSON data structure and extracts deployment records
   * Handles the complex nested structure: contract -> network -> environment -> version -> deployments[]
   * Filters by environment and validates each deployment record
   * @param jsonData - Raw JSON data from deployment log files
   * @param environment - Target environment to filter by ('staging' or 'production')
   * @param options - Optional configuration for logging and callbacks
   * @returns Array of valid deployment records
   */
  public static processJsonData(
    jsonData: unknown,
    environment: string,
    options: IProcessJsonOptions = {}
  ): IDeploymentRecord[] {
    const { onSkip = () => {} } = options

    if (!jsonData || typeof jsonData !== 'object') return []

    return Object.entries(jsonData).flatMap(
      ([contractName, contractData]: [string, unknown]) => {
        if (typeof contractData !== 'object' || contractData === null) {
          onSkip(`Skipping invalid contract data for: ${contractName}`)
          return []
        }

        return Object.entries(contractData).flatMap(
          ([network, networkData]: [string, unknown]) => {
            if (typeof networkData !== 'object' || networkData === null) {
              onSkip(
                `Skipping invalid network data for: ${contractName}.${network}`
              )
              return []
            }

            return Object.entries(networkData)
              .filter(([env]) => env === environment)
              .flatMap(([envName, envData]: [string, unknown]) => {
                if (typeof envData !== 'object' || envData === null) {
                  onSkip(
                    `Skipping invalid environment data for: ${contractName}.${network}.${envName}`
                  )
                  return []
                }

                return Object.entries(envData).flatMap(
                  ([version, deployments]: [string, unknown]) => {
                    if (!Array.isArray(deployments)) {
                      onSkip(
                        `Skipping invalid deployments array for: ${contractName}.${network}.${envName}.${version}`
                      )
                      return []
                    }

                    return deployments
                      .map((deployment) => {
                        const record =
                          RecordTransformer.transformRawToDeployment(
                            contractName,
                            network,
                            version
                          )(deployment)

                        if (record === null) {
                          onSkip(
                            `Skipping invalid deployment data: ${contractName} on ${network} (${envName}) v${version}`
                          )
                        }

                        return record
                      })
                      .filter(
                        (record): record is IDeploymentRecord => record !== null
                      )
                  }
                )
              })
          }
        )
      }
    )
  }
}
