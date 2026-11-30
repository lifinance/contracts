#!/usr/bin/env bun

/**
 * Report-only timelock watcher: finds every pending operation on every
 * production `LiFiTimelockController` from its logs, re-checks it, and alerts
 * Slack on a mismatch or an unverified finding that lasts three runs. The job
 * fails on a mismatch, an alert it could not deliver, a crash, or a run that
 * read no network; one unreadable network is an unverified finding, not a
 * failed job.
 *
 * Run by `.github/workflows/timelockWatcher.yml`; runnable locally for a dry run
 * (Slack is only posted from CI). It never cancels, executes or signs anything.
 *
 *   bunx tsx ./script/deploy/safe/timelock-watcher.ts [--network <name>] [--stateFile <path>]
 */

import '../../utils/loadEnv'

import { existsSync } from 'fs'
import { readFile, writeFile } from 'fs/promises'

import { isTronNetworkKey } from '@lifi/tron-devkit'
import { defineCommand, runMain } from 'citty'
import { consola } from 'consola'
import { MongoClient } from 'mongodb'
import {
  BaseError,
  createPublicClient,
  encodeFunctionData,
  http,
  keccak256,
  parseAbi,
  stringToHex,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
} from 'viem'

import globalConfig from '../../../config/global.json'
import networksConfig from '../../../config/networks.json'
import timelockConfig from '../../../config/timelockController.json'
import type { INetworksObject, IWhitelistConfig } from '../../common/types'
import { isEntrypoint } from '../../utils/is-entrypoint'
import { mapWithConcurrency } from '../../utils/mapWithConcurrency'
import { redactUrls } from '../../utils/redactUrls'
import { SlackNotifier, isUnattendedRun } from '../../utils/slack-notifier'
import {
  getFallbackTransportForChain,
  getTransportConfigFromRpcUrl,
  getViemChainForNetworkName,
} from '../../utils/viemScriptHelpers'
import {
  verifyCutTargets,
  type IGateReport,
} from '../codehash/verify-cut-targets'
import { PINNED_CODEHASHES_REPO_PATH } from '../codehash/pinned-codehashes'
import { getExpectedPairs } from '../healthCheckInvariants'
import { ZERO_ADDRESS } from '../shared/constants'

import {
  createSignTimeCodehashDeps,
  type ISignTimeCodehashDeps,
} from './codehash-sign-gate-deps'
import {
  PINNED_REF,
  createPinnedAnchor,
  createPinnedBlobReader,
  createPinnedGitRunner,
  type PinnedAnchor,
  type PinnedJsonRead,
} from './pinned-target-state'
import { runPreBroadcastGate, viemGateReaders } from './prebroadcast-gate'
import { collectDiamondCutTargets } from './safe-decode-utils'
import {
  SIGNED_SET_COLLECTION_NAME,
  SIGNED_SET_DB_NAME,
  byOperationKey,
} from './signed-set-record'
import { TIMELOCK_SCHEDULE_BATCH_ABI } from './timelock-abi'
import {
  evaluateCancelDecision,
  renderCancelDecision,
} from './timelock-cancel-decision'
import {
  TIMELOCK_QUEUE_COLLECTION_NAME,
  TIMELOCK_QUEUE_DB_NAME,
  type ITimelockQueueDoc,
} from './timelock-queue'
import {
  decideAlerts,
  findingKey,
  planDelivery,
  type IAlertItem,
  type IAlertRecord,
  type IDeliveryState,
  type IWatchFinding,
} from './timelock-watcher-alerts'
import {
  createRebuildGate,
  WatcherTimeoutError,
  withTimeout,
  type IRebuildGate,
} from './timelock-watcher-rebuild'
import {
  renderJobSummary,
  renderSlackPosts,
  tallyReports,
  type INetworkReport,
  type IOperationReport,
} from './timelock-watcher-report'
import {
  CALL_SALT_EVENT,
  CALL_SCHEDULED_EVENT,
  CANCELLED_EVENT,
  LogRangeBehindError,
  REORG_MARGIN_BLOCKS,
  advanceScan,
  bisectCreationBlock,
  initialScanState,
  isProvenCancelled,
  recomputeOperationIds,
  type INetworkScanState,
  type IScannedOperation,
} from './timelock-watcher-scan'
import {
  tronDeploymentsAsHex,
  tronHex,
  withTronWallets,
} from './tron-gate-addresses'
import {
  buildWatcherCancelInput,
  classifyOperation,
  gradeAuthorities,
  gradeAuthority,
  gradeCodehash,
  gradeDelay,
  gradeDelegatecall,
  gradeIdentity,
  gradeRollback,
  gradeState,
  gradeTargets,
  installedAddresses,
  installsCode,
  pendingRegistrationsOf,
  registrationChangesOf,
  scheduledAtReaderFor,
  stageOf,
  type ICheckOutcome,
  type TCodehashResult,
  type TDeployLogHistory,
  type TOperationStage,
  type TWatcherVerdict,
} from './timelock-watcher-verdict'

const TIMELOCK_READ_ABI = parseAbi([
  'function getTimestamp(bytes32 id) view returns (uint256)',
  'function getMinDelay() view returns (uint256)',
])
const OWNER_ABI = parseAbi(['function owner() view returns (address)'])

const STATE_VERSION = 1

// Defaults live here rather than in citty: a multi-word arg with a citty default
// drops a value passed under its kebab-case spelling.
const DEFAULT_STATE_FILE = 'timelock-watcher-state.json'

/** `eth_getLogs` calls a network's history backfill may spend per run. */
const DEFAULT_HISTORY_BUDGET = 2000

/** Gate K rebuilds per run; each can take minutes. */
const DEFAULT_CODEHASH_BUDGET = 3

/** Networks processed at once. */
const NETWORK_CONCURRENCY = 12

/** One RPC read; an endpoint that hangs must not hold the run. */
const RPC_CALL_TIMEOUT_MS = 20_000 // 20 seconds

/** Minutes a network's history backfill may take per run. */
const DEFAULT_HISTORY_MINUTES = 2

/** History ranges read at once per network; the endpoints are slow per call, not per block. */
const HISTORY_PARALLEL_RANGES = 8

/**
 * TronGrid's cap on one `eth_getLogs` range. Without it the span settles at a
 * tenth of the cap and every run is refused once trying the next width up.
 */
const TRON_MAX_LOG_SPAN = 5_000n // 5,000 blocks

/** Time one network may take beyond its history budget and one gate K rebuild before it counts as unreadable. */
const NETWORK_OVERHEAD_MS = 6 * 60 * 1000 // 6 minutes

/**
 * Runs in which an operation with no `Cancelled` log may read as never
 * scheduled before it is dropped, so one lagging node cannot erase it.
 */
const UNSET_READS_BEFORE_DROP = 3

/**
 * Whether an operation leaves the watch: executed, or read as never scheduled
 * and either proven cancelled or, off Tron, read so for enough runs. Tron's
 * reads cannot be pinned to a block, so a lagging endpoint's 0 is
 * indistinguishable from a reorg there and only a `Cancelled` log drops it.
 *
 * @param network - Network name.
 * @param stage - The stage read this run, or `undefined` when unread.
 * @param unsetReads - Consecutive runs that read it as never scheduled.
 * @param provenCancelled - Whether a `Cancelled` log follows its schedule.
 * @returns True when the operation is to be dropped from the scan state.
 */
export const isSettled = (
  network: string,
  stage: TOperationStage | undefined,
  unsetReads: number,
  provenCancelled: boolean
): boolean => {
  if (stage === 'done') return true
  if (stage !== 'unset') return false
  if (provenCancelled) return true
  return !isTronNetworkKey(network) && unsetReads >= UNSET_READS_BEFORE_DROP
}

/** An unverifiable gate K result is retried once a day, not every run: each retry is a rebuild. */
const CODEHASH_UNKNOWN_RETRY_MS = 24 * 60 * 60 * 1000 // 24 hours

/** One operation's gate K rebuilds; the queue moves on without it after this. */
const REBUILD_TIMEOUT_MS = 5 * 60 * 1000 // 5 minutes

/** Kept free at the end of a network's time, so its report is written before it is timed out. */
const DEADLINE_MARGIN_MS = 30 * 1000 // 30 seconds

/**
 * A network's time: its history budget, then one gate K rebuild on top, so an
 * operation on a network still backfilling history gets its rebuild too.
 */
const networkTimeoutMs = (ctx: { historyMs: number }): number =>
  ctx.historyMs + REBUILD_TIMEOUT_MS + NETWORK_OVERHEAD_MS

/**
 * @param read - the pin file as `main` carries it
 * @returns A value that changes whenever the file, or why it is unreadable, does
 */
export const pinsFingerprint = (read: PinnedJsonRead): string =>
  read.ok
    ? keccak256(stringToHex(JSON.stringify(read.value)))
    : `unreadable: ${read.reason}`

/** A cached gate K result, reused while the code it judged is unchanged. */
interface ICodehashCacheEntry {
  status: 'pass' | 'fail' | 'unknown'
  detail: string
  /** ISO time of the rebuild, to retry an unverifiable result once it is old. */
  checkedAt?: string
  /**
   * keccak256 of the live code at each judged address, plus the fingerprint of
   * the codehashes `main` pins when the operation registers anything.
   */
  codeHashes: Record<string, string>
}

export interface IWatcherState {
  version: number
  networks: Record<string, INetworkScanState>
  alerts: Record<string, IAlertRecord>
  delivery: IDeliveryState
  codehash: Record<string, ICodehashCacheEntry>
}

const emptyState = (): IWatcherState => ({
  version: STATE_VERSION,
  networks: {},
  alerts: {},
  delivery: { streaks: {}, held: [] },
  codehash: {},
})

// A malformed entry would otherwise throw in planDelivery before the state is
// rewritten, failing every later run; a non-numeric streak would skip the threshold.
const readDeliveryState = (raw: unknown): IDeliveryState => {
  const delivery = (raw ?? {}) as Partial<Record<keyof IDeliveryState, unknown>>
  const streaks =
    delivery.streaks && typeof delivery.streaks === 'object'
      ? Object.fromEntries(
          Object.entries(delivery.streaks).filter(
            (entry): entry is [string, number] =>
              typeof entry[1] === 'number' && Number.isFinite(entry[1])
          )
        )
      : {}
  const held = Array.isArray(delivery.held)
    ? (delivery.held as unknown[]).filter(
        (item): item is IAlertItem =>
          typeof (item as IAlertItem | null)?.finding?.key === 'string' &&
          Array.isArray((item as IAlertItem).finding.reasons)
      )
    : []
  return {
    streaks,
    held,
    ...(typeof delivery.lastPostAt === 'string'
      ? { lastPostAt: delivery.lastPostAt }
      : {}),
  }
}

/**
 * Loads the state an earlier run saved. A missing or unreadable file starts
 * afresh, which re-scans history and re-sends standing alerts: both fail loud.
 *
 * @param path - State file.
 * @returns The state.
 */
export const loadWatcherState = async (
  path: string
): Promise<IWatcherState> => {
  if (!existsSync(path)) return emptyState()
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as IWatcherState
    if (parsed.version !== STATE_VERSION) return emptyState()
    return {
      version: STATE_VERSION,
      networks: parsed.networks ?? {},
      alerts: parsed.alerts ?? {},
      delivery: readDeliveryState(parsed.delivery),
      codehash: parsed.codehash ?? {},
    }
  } catch (error) {
    consola.warn(
      `State file ${path} is unreadable; starting afresh: ${String(error)}`
    )
    return emptyState()
  }
}

/**
 * The same client, with every call it makes bounded by {@link RPC_CALL_TIMEOUT_MS}.
 * Covers the pre-broadcast gate's readers too, which take the client as given.
 */
const timeboxed = (client: PublicClient): PublicClient =>
  new Proxy(client, {
    get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver)
      if (typeof value !== 'function') return value
      return (...args: unknown[]): unknown => {
        const result: unknown = Reflect.apply(value, target, args)
        return result instanceof Promise
          ? withTimeout(result, RPC_CALL_TIMEOUT_MS, String(property))
          : result
      }
    },
  })

// viem's first message line is generic ("Invalid parameters were provided to
// the RPC method."); the provider's own reason is only in `details`.
const describe = (error: unknown): string => {
  const text =
    error instanceof BaseError && error.details
      ? `${error.shortMessage.split('\n')[0]} (${error.details.split('\n')[0]})`
      : error instanceof Error
        ? error.message
        : String(error)
  return redactUrls(text).split('\n')[0]?.slice(0, 300) ?? 'unknown error'
}

/** A block below which a network's timelock history was checked by hand rather than scanned. */
export interface IVouchedFloor {
  block: bigint
  reason: string
}

/**
 * Reads a network's vouched history floor from `config/timelockController.json`.
 *
 * @param network - Network name.
 * @param floors - The config's `historyFloors` map.
 * @returns The floor, or undefined when the network has none.
 * @throws When the network's entry lacks a decimal `block` or a `reason`.
 */
export const vouchedFloorOf = (
  network: string,
  floors: Record<string, unknown> | undefined
): IVouchedFloor | undefined => {
  const entry = floors?.[network]
  if (entry === undefined) return undefined
  const { block, reason } = (entry ?? {}) as Record<string, unknown>
  if (typeof block !== 'string' || !/^\d+$/.test(block))
    throw new Error(
      `config/timelockController.json historyFloors.${network}.block must be a decimal block number string`
    )
  if (typeof reason !== 'string' || reason.trim() === '')
    throw new Error(
      `config/timelockController.json historyFloors.${network}.reason must say how the history below the block was checked`
    )
  return { block: BigInt(block), reason }
}

/** One `eth_getLogs` endpoint, tagged by its host: the only part of its URL a report may name. */
export interface ILogEndpoint {
  host: string
  reader: PublicClient
}

/** Every endpoint failed a log range; its message names each endpoint's redacted error. */
export class LogEndpointsFailedError extends Error {
  /**
   * @param fromBlock - First block of the range.
   * @param toBlock - Last block of the range.
   * @param failures - One `host: error` entry per endpoint, already redacted.
   */
  public constructor(
    fromBlock: bigint,
    toBlock: bigint,
    failures: readonly string[]
  ) {
    super(
      `every endpoint failed blocks ${fromBlock}-${toBlock}: ${failures.join(
        '; '
      )}`
    )
    this.name = 'LogEndpointsFailedError'
  }
}

/**
 * The reason an unreadable network gives for a failed log scan.
 *
 * @param error - What the scan threw.
 * @returns A redacted, single-line reason.
 */
export const logScanFailureReason = (error: unknown): string =>
  `the log scan failed: ${
    error instanceof LogEndpointsFailedError ? error.message : describe(error)
  }`

/**
 * One client per endpoint, for `eth_getLogs` only. An endpoint that refuses a
 * range is not retried behind the fallback transport's back-off on every call:
 * the scan moves to the endpoint that last answered and stays there.
 */
const createLogEndpoints = (chain: Chain): ILogEndpoint[] =>
  chain.rpcUrls.default.http.flatMap((rpcUrl) => {
    try {
      const config = getTransportConfigFromRpcUrl(rpcUrl)
      return [
        {
          host: new URL(config.url).hostname,
          reader: timeboxed(
            createPublicClient({
              chain,
              transport: http(config.url, {
                ...(config.fetchOptions
                  ? { fetchOptions: config.fetchOptions }
                  : {}),
                retryCount: 1,
              }),
            }) as PublicClient
          ),
        },
      ]
    } catch {
      return []
    }
  })

/**
 * Reads log ranges from the first endpoint that serves them, starting at the
 * one that last answered.
 *
 * @param endpoints - The network's `eth_getLogs` endpoints.
 * @param timelock - The timelock whose logs to read.
 * @returns A reader of one range's timelock logs.
 * @throws {LogRangeBehindError} When no endpoint has reached the range's end
 *   and none refused it, or one has reached part of it.
 * @throws {LogEndpointsFailedError} When every endpoint failed the range.
 */
export const createLogRangeReader = (
  endpoints: readonly ILogEndpoint[],
  timelock: Address
) => {
  let preferred = 0
  // An endpoint that answers eth_getLogs only up to its own head, without an
  // error, would let the scan record blocks it never saw as covered.
  const heads = new Map<number, bigint>()
  return async (fromBlock: bigint, toBlock: bigint) => {
    const failures: string[] = []
    let lastError: unknown
    let furthest = -1n
    let refused = false
    for (let k = 0; k < endpoints.length; k++) {
      const at = (preferred + k) % endpoints.length
      const { host, reader } = endpoints[at] as ILogEndpoint
      try {
        let head = heads.get(at)
        if (head === undefined || head < toBlock) {
          head = await reader.getBlockNumber()
          heads.set(at, head)
        }
        if (head < toBlock) {
          if (head > furthest) furthest = head
          throw new LogRangeBehindError(
            `the endpoint is at block ${head}, behind ${toBlock}`,
            head
          )
        }
        const logs = await readTimelockLogs(
          reader,
          timelock,
          fromBlock,
          toBlock
        )
        preferred = at
        return logs
      } catch (error) {
        lastError = error
        if (!(error instanceof LogRangeBehindError)) refused = true
        failures.push(`${host}: ${describe(error)}`)
      }
    }
    // An endpoint that has reached part of the range can serve it up to its
    // head, whatever the others did; the next range narrows from there.
    if (furthest >= fromBlock)
      throw new LogRangeBehindError(
        `no endpoint served the range; the furthest is at block ${furthest}`,
        furthest,
        refused
      )
    if (!refused) throw lastError
    throw new LogEndpointsFailedError(fromBlock, toBlock, failures)
  }
}

/**
 * Reads one range of a timelock's schedule, salt and cancel logs.
 *
 * @param reader - Client for one endpoint.
 * @param timelock - The timelock whose logs to read.
 * @param fromBlock - First block of the range.
 * @param toBlock - Last block of the range.
 * @returns The decoded logs the timelock itself emitted.
 */
export const readTimelockLogs = async (
  reader: PublicClient,
  timelock: Address,
  fromBlock: bigint,
  toBlock: bigint
) => {
  const logs = await reader.getLogs({
    address: timelock,
    events: [CALL_SCHEDULED_EVENT, CALL_SALT_EVENT, CANCELLED_EVENT],
    fromBlock,
    toBlock,
    strict: true,
  })
  // Some endpoints ignore the address filter and return every contract's logs
  // with these topics; trusting them attributes another timelock's operations to ours.
  return logs.filter(
    (log) => log.address.toLowerCase() === timelock.toLowerCase()
  )
}

/** Queue rows per network, as a cross-check on the log scan. */
type TQueueIndex = Map<string, Set<string>> | { error: string }

/** Reads, never writes: the shared openers also create indexes. */
interface IWatcherStore {
  queue: TQueueIndex
  signedSetExists: (network: string, operationId: string) => Promise<boolean>
  close: () => Promise<void>
}

/**
 * Opens the watcher's Mongo reads.
 *
 * @param uri - Connection string; unset makes every read report that.
 * @param connect - Opens the client.
 * @returns The store.
 */
export const openWatcherStore = async (
  uri = process.env.MONGODB_URI,
  connect: (uri: string) => Pick<MongoClient, 'db' | 'close'> = (u) =>
    new MongoClient(u)
): Promise<IWatcherStore> => {
  if (!uri) {
    const error = 'MONGODB_URI is not set'
    return {
      queue: { error },
      signedSetExists: async () => {
        throw new Error(error)
      },
      close: async () => undefined,
    }
  }
  const client = connect(uri)
  const db = client.db(TIMELOCK_QUEUE_DB_NAME)
  const signedSets = client
    .db(SIGNED_SET_DB_NAME)
    .collection(SIGNED_SET_COLLECTION_NAME)
  let queue: TQueueIndex
  try {
    const rows = await db
      .collection<ITimelockQueueDoc>(TIMELOCK_QUEUE_COLLECTION_NAME)
      .find(
        { status: { $in: ['queued', 'blocked'] } },
        { projection: { network: 1, operationId: 1 } }
      )
      .toArray()
    const index = new Map<string, Set<string>>()
    for (const row of rows) {
      const set = index.get(row.network) ?? new Set<string>()
      set.add(row.operationId.toLowerCase())
      index.set(row.network, set)
    }
    queue = index
  } catch (error) {
    queue = { error: describe(error) }
  }
  return {
    queue,
    signedSetExists: async (network, operationId) =>
      (await signedSets.countDocuments(byOperationKey(network, operationId), {
        limit: 1,
      })) > 0,
    close: () => client.close().catch(() => undefined),
  }
}

interface IRunContext {
  state: IWatcherState
  queue: TQueueIndex
  signedSetExists: IWatcherStore['signedSetExists']
  historyBudget: number
  historyMs: number
  codehash: {
    gate: IRebuildGate
    deps: () => ISignTimeCodehashDeps
  }
  readPinned: ReturnType<typeof createPinnedBlobReader>
  readDeployLogHistory: (
    network: string,
    deadline: number
  ) => Promise<TDeployLogHistory>
  expired: Set<string>
  found: Map<string, INetworkFindings>
}

/**
 * What a network's watch has established so far. It lives on the run context
 * so a network that overruns its timeout still reports what it found.
 */
export interface INetworkFindings {
  timelock: string
  mismatch: boolean
  notes: string[]
  operations: IOperationReport[]
}

const DEPLOY_LOG_ENTRY =
  /"([^"]+)"\s*:\s*"(0x[0-9a-fA-F]{40}|T[1-9A-HJ-NP-Za-km-z]{33})"/g

/**
 * Every address a `git log -p --reverse` of a deploy log added, per name, with
 * the position at which each was first added, so an earlier position is an
 * older address. Reads every pair on an added line, so compact JSON counts too.
 * Tron's logs spell addresses in base58; each is keyed by its hex.
 *
 * @param patch - The log's patch text, oldest commit first.
 * @param network - Network the log belongs to.
 * @returns Name → lowercased hex address → first position.
 * @throws When a Tron entry is base58-shaped but fails its checksum
 *   or its version byte is not 0x41.
 */
export const parseDeployLogHistory = (
  patch: string,
  network: string
): Map<string, Map<string, number>> => {
  const tron = isTronNetworkKey(network)
  const firstListed = new Map<string, Map<string, number>>()
  let position = 0
  for (const line of patch.split('\n')) {
    if (!line.startsWith('+') || line.startsWith('+++')) continue
    for (const [, name, address] of line.matchAll(DEPLOY_LOG_ENTRY)) {
      if (!name || !address) continue
      const base58 = !address.startsWith('0x')
      if (base58 && !tron) continue
      const key = (base58 ? tronHex(network, address) : address).toLowerCase()
      const addresses = firstListed.get(name) ?? new Map<string, number>()
      if (!addresses.has(key)) addresses.set(key, position)
      firstListed.set(name, addresses)
      position++
    }
  }
  return firstListed
}

/** A history read, and whether it can change within the run. */
interface IHistoryAttempt {
  read: TDeployLogHistory
  final: boolean
}

/**
 * Reads every address `deployments/<network>.json` listed per name along
 * main's first-parent history (a merge commit's own changes included, a side
 * branch's intermediate states not), at the commit the other pinned reads use.
 * A shallow clone is unreadable rather than read, since its history would hide
 * the addresses a rollback returns to. No `--follow`: combined with
 * `--first-parent` it drops commits, and a history cut short by a rename
 * surfaces in {@link gradeRollback} as main's current address missing.
 *
 * Results are kept per network only when they cannot change within the run;
 * a git failure, a timeout or a transient anchor failure is read again.
 *
 * @param anchor - The pinned `origin/main`.
 * @param git - Runs git in this checkout and returns its stdout.
 * @returns A reader taking a network name and the time by which it must answer.
 */
export const createDeployLogHistoryReader = (
  anchor: PinnedAnchor,
  git: (args: string[]) => Promise<string> = createPinnedGitRunner()
): ((network: string, deadline: number) => Promise<TDeployLogHistory>) => {
  const reads = new Map<string, Promise<TDeployLogHistory>>()
  let shallow: Promise<boolean> | undefined
  const isShallow = (): Promise<boolean> => {
    shallow ??= git(['rev-parse', '--is-shallow-repository']).then(
      (out) => out.trim() !== 'false',
      (error: unknown) => {
        shallow = undefined
        throw error
      }
    )
    return shallow
  }
  const attempt = async (
    network: string,
    deadline: number
  ): Promise<IHistoryAttempt> => {
    const anchored = await anchor()
    if (!anchored.ok)
      return {
        read: {
          ok: false,
          reason: `${PINNED_REF} could not be pinned (${anchored.reason})`,
        },
        final: anchored.reason === 'remote-unexpected',
      }
    try {
      if (await isShallow())
        return {
          read: { ok: false, reason: 'the clone is shallow' },
          final: true,
        }
      const patch = await withTimeout(
        git([
          'log',
          '--first-parent',
          '--diff-merges=first-parent',
          '--reverse',
          '-p',
          '--format=',
          '--unified=0',
          '--no-color',
          '--no-ext-diff',
          anchored.revision,
          '--',
          `deployments/${network}.json`,
        ]),
        deadline - Date.now(),
        `reading main's history of deployments/${network}.json`
      )
      let firstListed: Map<string, Map<string, number>>
      try {
        firstListed = parseDeployLogHistory(patch, network)
      } catch (error) {
        return {
          read: {
            ok: false,
            reason: `${PINNED_REF}'s history of the file holds an address that could not be read: ${describe(error)}`,
          },
          final: true,
        }
      }
      return firstListed.size > 0
        ? { read: { ok: true, firstListed }, final: true }
        : {
            read: {
              ok: false,
              reason: `${PINNED_REF} has no history of the file`,
            },
            final: true,
          }
    } catch (error) {
      return {
        read: { ok: false, reason: `git failed: ${describe(error)}` },
        final: false,
      }
    }
  }
  return (network, deadline) => {
    const known = reads.get(network)
    if (known) return known
    const pending = attempt(network, deadline).then(({ read, final }) => {
      if (!final) reads.delete(network)
      return read
    })
    reads.set(network, pending)
    return pending
  }
}

const encodeOperation = (op: IScannedOperation): Hex =>
  encodeFunctionData({
    abi: TIMELOCK_SCHEDULE_BATCH_ABI,
    functionName: 'scheduleBatch',
    args: [
      op.calls.map((c) => c.target),
      op.calls.map((c) => BigInt(c.value)),
      op.calls.map((c) => c.data),
      op.predecessor,
      op.salt,
      BigInt(op.delay),
    ],
  })

/**
 * Runs gate K over the code an operation wires in, reusing a cached result
 * while the live code at every judged address is unchanged.
 */
const runCodehash = async (
  network: string,
  op: IScannedOperation,
  client: PublicClient,
  ctx: IRunContext,
  isZkEVM: boolean,
  deadline: number
): Promise<TCodehashResult> => {
  const collected = collectDiamondCutTargets(encodeOperation(op))
  if (!installsCode(collected)) return { kind: 'not-applicable', collected }

  const judged = [
    ...collected.calls.flatMap((c) => [
      ...c.cuts.map((cut) => cut.facetAddress),
      c.init,
    ]),
    ...collected.registrations.map((r) => r.address),
  ].filter((a) => a.toLowerCase() !== ZERO_ADDRESS)

  const codeHashes: Record<string, string> = {}
  try {
    for (const address of judged)
      codeHashes[address.toLowerCase()] = keccak256(
        (await client.getCode({ address: address as Address })) ?? '0x'
      )
  } catch (error) {
    return {
      kind: 'error',
      reason: `the code at the operation's targets could not be read: ${describe(
        error
      )}`,
    }
  }

  // A registration can pass on a codehash `main` pins, which the live code does
  // not reflect: keying the cache on the pin file too re-judges it once main
  // adds, corrects or removes a pin.
  if (collected.registrations.length > 0)
    codeHashes[PINNED_CODEHASHES_REPO_PATH] = pinsFingerprint(
      await ctx.readPinned(PINNED_CODEHASHES_REPO_PATH)
    )

  const key = findingKey(network, op.id)
  const cached = ctx.state.codehash[key]
  const retryDue =
    cached?.status === 'unknown' &&
    !(
      Date.now() - Date.parse(cached.checkedAt ?? '') <
      CODEHASH_UNKNOWN_RETRY_MS
    )
  if (
    cached &&
    !retryDue &&
    JSON.stringify(cached.codeHashes) === JSON.stringify(codeHashes)
  )
    return { kind: 'cached', status: cached.status, detail: cached.detail }

  if (isZkEVM)
    return {
      kind: 'error',
      reason:
        'gate K cannot rebuild zkEVM code in this job (no foundry-zksync), so the code this operation installs is not verified',
    }

  const installations = [
    ...collected.calls,
    ...(collected.registrations.length > 0
      ? [
          {
            cuts: [],
            init: ZERO_ADDRESS,
            registrations: collected.registrations.map((r) => r.address),
          },
        ]
      : []),
  ]
  if (installations.length === 0)
    return { kind: 'evaluated', collected, reports: [] }

  const reports: IGateReport[] = []
  const outcome = await ctx.codehash.gate.run(async () => {
    for (const call of installations)
      reports.push(
        await verifyCutTargets(
          {
            cuts: call.cuts,
            init: call.init,
            network,
            ...('registrations' in call
              ? { registrations: call.registrations }
              : {}),
          },
          ctx.codehash.deps()
        )
      )
  }, deadline)
  if (outcome.kind === 'deferred')
    return { kind: 'deferred', reason: outcome.reason }
  if (outcome.kind === 'timed-out' || outcome.kind === 'failed') {
    // Cached like an unverifiable result, so a rebuild that always overruns or
    // throws is retried daily rather than spending the budget every run.
    ctx.state.codehash[key] = {
      status: 'unknown',
      detail: outcome.reason,
      codeHashes,
      checkedAt: new Date().toISOString(),
    }
    return { kind: 'error', reason: outcome.reason }
  }

  const result: TCodehashResult = { kind: 'evaluated', collected, reports }
  const graded = gradeCodehash(result)
  if (graded.status === 'skip') delete ctx.state.codehash[key]
  else
    ctx.state.codehash[key] = {
      status: graded.status,
      detail: graded.detail,
      codeHashes,
      checkedAt: new Date().toISOString(),
    }
  return result
}

/**
 * The `<contract>:<selector>` pairs main's `config/whitelist.json` lists for a
 * network, the same expansion the health check compares the diamond against.
 *
 * @param network - Network name.
 * @param deployments - Main's deployments file for it, as main spells it
 *   (base58 on Tron, like the whitelist).
 * @param readPinned - Reader of files at main.
 * @returns The pairs, contracts in lowercase hex, or why the file could not be
 *   read or expanded.
 */
export const expectedWhitelist = async (
  network: string,
  deployments: Record<string, unknown>,
  readPinned: IRunContext['readPinned']
): Promise<{ pairs: Set<string> } | { reason: string }> => {
  const pinned = await readPinned('config/whitelist.json')
  if (!pinned.ok)
    return {
      reason: `main's config/whitelist.json could not be read (${pinned.reason})`,
    }
  const tron = isTronNetworkKey(network)
  const errors: string[] = []
  const pairs = await getExpectedPairs(
    network,
    deployments as Record<string, string>,
    pinned.value as unknown as IWhitelistConfig,
    (message) => {
      errors.push(message)
    },
    () => undefined,
    tron
  )
  if (errors.length > 0)
    return {
      reason: `main's config/whitelist.json could not be expanded: ${errors.join('; ')}`,
    }
  const keys = new Set<string>()
  for (const p of pairs) {
    let contract = p.contract
    if (tron)
      try {
        contract = tronHex(network, p.contract)
      } catch (error) {
        return {
          reason: `main's config/whitelist.json lists ${p.contract}, which is not a Tron address: ${describe(error)}`,
        }
      }
    keys.add(`${contract.toLowerCase()}:${p.selector.toLowerCase()}`)
  }
  return { pairs: keys }
}

const knownAddresses = (
  deployments: Record<string, unknown>,
  safe: string | undefined,
  timelock: string
): Map<string, string> => {
  const known = new Map<string, string>()
  for (const [name, value] of Object.entries(deployments))
    if (typeof value === 'string' && /^0x[0-9a-fA-F]{40}$/.test(value))
      known.set(value.toLowerCase(), name)
  if (safe) known.set(safe.toLowerCase(), 'Safe')
  known.set(timelock.toLowerCase(), 'LiFiTimelockController')
  return known
}

const networkVerdict = (
  report: Omit<INetworkReport, 'verdict'>,
  flags: { mismatch: boolean; unverified: boolean }
): TWatcherVerdict =>
  flags.mismatch
    ? 'mismatch'
    : flags.unverified || report.status === 'unreadable'
      ? 'unverified'
      : 'ok'

/**
 * The report of a network that could not be read to the end.
 *
 * @param network - Network name.
 * @param reason - Why it could not be read.
 * @param found - What was established before the read failed: the timelock, a
 *   network mismatch already found (the diamond's owner, the minimum delay),
 *   the notes saying so, and the operations already graded.
 * @returns An unreadable report: a mismatch when one was found, else unverified.
 */
export const unreadableReport = (
  network: string,
  reason: string,
  found: Partial<INetworkFindings> = {}
): INetworkReport => ({
  network,
  status: 'unreadable',
  reason,
  ...(found.timelock ? { timelock: found.timelock } : {}),
  verdict: found.mismatch ? 'mismatch' : 'unverified',
  operations: found.operations ?? [],
  notes: found.notes ?? [],
})

/**
 * Runs one network's watch under its timeout. A watch that times out or
 * throws is reported unreadable, keeping a copy of what it found before then,
 * so a mismatch it saw still fails the job and pages.
 *
 * @param name - Network name.
 * @param ctx - The run context: its timeout budget, the networks that
 *   overran, and what each watch has found so far.
 * @param watch - The network's watch.
 * @returns The watch's report, or the unreadable report that replaces it.
 */
export const watchNetworkWithin = async (
  name: string,
  ctx: Pick<IRunContext, 'historyMs' | 'expired' | 'found'>,
  watch: () => Promise<INetworkReport>
): Promise<INetworkReport> => {
  try {
    const started = Date.now()
    const report = await withTimeout(
      watch(),
      networkTimeoutMs(ctx),
      `watching ${name}`
    )
    consola.info(
      `[${name}] ${report.status}, ${report.verdict}, ${
        report.operations.length
      } pending, ${Math.round((Date.now() - started) / 1000)}s`
    )
    return report
  } catch (error) {
    ctx.expired.add(name)
    // The watch keeps running after a timeout, so its findings are copied.
    const found = ctx.found.get(name)
    return {
      ...unreadableReport(
        name,
        `the watcher failed on this network: ${describe(error)}`,
        found
          ? {
              ...found,
              notes: [...found.notes],
              operations: [...found.operations],
            }
          : {}
      ),
      ...(error instanceof WatcherTimeoutError ? {} : { crashed: true }),
    }
  }
}

/**
 * Watches one network.
 *
 * @param network - The network, from `config/networks.json`.
 * @param ctx - State, stores and budgets shared by the run.
 * @returns Its report. The scan state is written into `ctx.state` only when the
 *   network was read; an unreadable network keeps what the last run saved.
 */
export const watchNetwork = async (
  network: INetworksObject[string],
  ctx: IRunContext
): Promise<INetworkReport> => {
  const name = network.name
  const startedAt = Date.now()
  const unreadable = (reason: string, timelock?: string): INetworkReport =>
    unreadableReport(name, reason, timelock ? { timelock } : {})

  const pinned = await ctx.readPinned(`deployments/${name}.json`)
  if (!pinned.ok)
    return unreadable(
      `main's deployments/${name}.json could not be read (${pinned.reason})`
    )
  const tron = isTronNetworkKey(name)
  let deployments: Record<string, unknown>
  let networkGlobal: Record<string, unknown>
  let safe: string | undefined
  try {
    deployments = tron ? tronDeploymentsAsHex(name, pinned.value) : pinned.value
    networkGlobal = tron
      ? withTronWallets(name, globalConfig)
      : (globalConfig as unknown as Record<string, unknown>)
    safe =
      tron && network.safeAddress
        ? tronHex(name, network.safeAddress)
        : network.safeAddress
  } catch (error) {
    return unreadable(
      `main's Tron addresses could not be read as hex: ${describe(error)}`
    )
  }
  const timelock = deployments['LiFiTimelockController'] as Address | undefined
  const diamond = deployments['LiFiDiamond'] as Address | undefined
  if (!timelock)
    return {
      network: name,
      status: 'skipped',
      reason: 'no-timelock-deployed',
      verdict: 'ok',
      operations: [],
      notes: [],
    }

  let client: PublicClient
  let logEndpoints: ILogEndpoint[]
  try {
    const chain = getViemChainForNetworkName(name)
    logEndpoints = createLogEndpoints(chain)
    if (logEndpoints.length === 0)
      throw new Error('no RPC endpoint can serve eth_getLogs')
    client = timeboxed(
      createPublicClient({
        chain,
        transport: getFallbackTransportForChain(chain),
      }) as PublicClient
    )
  } catch (error) {
    return unreadable(describe(error), timelock)
  }

  // An unreadable network no longer fails the job, so a mismatch found before
  // the read failed or timed out must stay on its report.
  const found: INetworkFindings = {
    timelock,
    mismatch: false,
    notes: [],
    operations: [],
  }
  ctx.found.set(name, found)
  const { notes, operations } = found
  let flagUnverified = false
  const unreadableAfterOwner = (reason: string): INetworkReport =>
    unreadableReport(name, reason, found)

  if (diamond)
    try {
      const owner = await client.readContract({
        address: diamond,
        abi: OWNER_ABI,
        functionName: 'owner',
      })
      if (owner.toLowerCase() !== timelock.toLowerCase()) {
        found.mismatch = true
        notes.push(
          `LiFiDiamond is owned by ${owner}, not by the timelock main names; operations on that owner are not watched`
        )
      }
    } catch (error) {
      return unreadable(
        `LiFiDiamond.owner() could not be read: ${describe(error)}`,
        timelock
      )
    }
  else {
    flagUnverified = true
    notes.push(
      `main's deployments/${name}.json names no LiFiDiamond, so the timelock is not checked against the diamond's owner`
    )
  }

  let vouched: IVouchedFloor | undefined
  try {
    vouched = vouchedFloorOf(name, timelockConfig.historyFloors)
  } catch (error) {
    return unreadableAfterOwner(describe(error))
  }
  const previous = initialScanState(ctx.state.networks[name], timelock)
  const readLogRange = createLogRangeReader(logEndpoints, timelock)
  let scan: Awaited<ReturnType<typeof advanceScan>>
  let floorError: string | undefined
  try {
    scan = await advanceScan(
      previous,
      {
        head: () => client.getBlockNumber(),
        floor: async () => {
          // Tron's JSON-RPC serves code only at the latest block, so the
          // creation block cannot be bisected; history is scanned from genesis once.
          if (tron) return 0n
          const head = await client.getBlockNumber()
          try {
            return await bisectCreationBlock(head, async (blockNumber) => {
              const code = await client.getCode({
                address: timelock,
                blockNumber,
              })
              return code !== undefined && code !== '0x'
            })
          } catch (error) {
            floorError = describe(error)
            return undefined
          }
        },
        getLogs: async (fromBlock, toBlock) => {
          const logs = await readLogRange(fromBlock, toBlock)
          const scheduled = []
          const salts = []
          const cancels = []
          for (const log of logs)
            if (log.eventName === 'Cancelled')
              cancels.push({
                id: log.args.id,
                blockNumber: log.blockNumber,
                logIndex: log.logIndex,
              })
            else if (log.eventName === 'CallScheduled')
              scheduled.push({
                id: log.args.id,
                index: log.args.index,
                target: log.args.target,
                value: log.args.value,
                data: log.args.data,
                predecessor: log.args.predecessor,
                delay: log.args.delay,
                blockNumber: log.blockNumber,
                logIndex: log.logIndex,
              })
            else salts.push({ id: log.args.id, salt: log.args.salt })
          return { scheduled, salts, cancels }
        },
      },
      ctx.historyBudget,
      {
        until: startedAt + ctx.historyMs,
        parallel: HISTORY_PARALLEL_RANGES,
        ...(tron ? { maxSpan: TRON_MAX_LOG_SPAN } : {}),
        ...(vouched ? { vouchedFloor: vouched.block } : {}),
      }
    )
  } catch (error) {
    return unreadableAfterOwner(logScanFailureReason(error))
  }
  if (floorError !== undefined)
    notes.push(
      `creation block unknown (${floorError}); history is scanned from ${
        scan.historyFloor > 0n ? `block ${scan.historyFloor}` : 'genesis'
      } this run, and the next run tries again`
    )
  if (vouched && scan.historyFloor === vouched.block)
    notes.push(
      `history below block ${vouched.block} is vouched for, not scanned: ${vouched.reason}`
    )
  if (vouched && vouched.block > scan.head) {
    flagUnverified = true
    notes.push(
      `config/timelockController.json historyFloors.${name}.block ${vouched.block} is above the head (${scan.head}), so it is ignored`
    )
  }
  if (scan.historyError !== undefined)
    notes.push(
      `no endpoint would serve the next history range: ${redactUrls(
        scan.historyError
      )
        .split('\n')[0]
        ?.slice(0, 200)}`
    )
  if (scan.forwardLag > REORG_MARGIN_BLOCKS) {
    flagUnverified = true
    notes.push(
      `blocks after ${scan.state.high} are not scanned yet; an operation scheduled since is not yet visible`
    )
  }
  if (!scan.historyComplete) {
    flagUnverified = true
    notes.push(
      `history before block ${scan.state.low} is not scanned yet; an operation scheduled earlier is not yet visible`
    )
  }

  let now: bigint
  let latestBlock: bigint
  let liveMinimum: bigint | undefined
  try {
    const latest = await client.getBlock()
    now = latest.timestamp
    latestBlock = latest.number
  } catch (error) {
    return unreadableAfterOwner(
      `the latest block could not be read: ${describe(error)}`
    )
  }
  try {
    liveMinimum = await client.readContract({
      address: timelock,
      abi: TIMELOCK_READ_ABI,
      functionName: 'getMinDelay',
    })
  } catch {
    liveMinimum = undefined
  }

  const agreedMinimum = BigInt(timelockConfig.minDelay)
  if (liveMinimum === undefined) {
    flagUnverified = true
    notes.push('getMinDelay() could not be read')
  } else if (liveMinimum < agreedMinimum) {
    found.mismatch = true
    notes.push(
      `the timelock's minimum delay is ${liveMinimum}s, below the agreed ${agreedMinimum}s`
    )
  }
  const known = knownAddresses(deployments, safe, timelock)
  // The call-target names go in last, so a wallet sharing an address with the
  // Safe or the timelock can never relabel it.
  const knownForArguments = new Map<string, string>()
  for (const [key, value] of Object.entries(networkGlobal))
    if (typeof value === 'string' && /^0x[0-9a-fA-F]{40}$/.test(value))
      knownForArguments.set(value.toLowerCase(), key)
  for (const [address, label] of known) knownForArguments.set(address, label)
  // Safe owners stay in EVM hex on Tron too: the same key controls the same
  // 20 bytes there, so no Tron spelling is needed.
  const safeOwners = new Set(
    globalConfig.safeOwners.map((owner) => owner.toLowerCase())
  )
  const whitelistRead = await expectedWhitelist(
    name,
    pinned.value,
    ctx.readPinned
  )
  if ('reason' in whitelistRead)
    consola.warn(`[${name}] ${whitelistRead.reason}`)
  const whitelist = 'pairs' in whitelistRead ? whitelistRead.pairs : undefined
  const pendingRegistrations = diamond
    ? pendingRegistrationsOf(
        Object.values(scan.state.operations),
        diamond,
        knownForArguments
      )
    : new Set<string>()
  const livePending = new Set<string>()

  for (const op of Object.values(scan.state.operations)) {
    let readyAt: bigint | undefined
    let stage: TOperationStage | undefined
    try {
      readyAt = await client.readContract({
        address: timelock,
        abi: TIMELOCK_READ_ABI,
        functionName: 'getTimestamp',
        args: [op.id],
        // Pinned, so a fallback endpoint behind this block errors instead of
        // reading 0 for an operation it has not seen. Tron's JSON-RPC reads
        // only the latest block, so there a 0 never drops the operation alone.
        ...(tron ? {} : { blockNumber: latestBlock }),
      })
      stage = stageOf(readyAt, now)
      // A node behind the scheduling block reads 0 for an operation it has not
      // seen yet; that read says nothing about whether it was cancelled.
      if (stage === 'unset' && latestBlock < BigInt(op.blockNumber))
        stage = undefined
    } catch {
      stage = undefined
    }
    const unsetReads = stage === 'unset' ? (op.unsetReads ?? 0) + 1 : 0
    if (isSettled(name, stage, unsetReads, isProvenCancelled(op, scan.state))) {
      delete scan.state.operations[op.id]
      delete ctx.state.codehash[findingKey(name, op.id)]
      continue
    }
    if (stage !== undefined)
      scan.state.operations[op.id] =
        unsetReads > 0
          ? { ...op, unsetReads }
          : { ...op, unsetReads: undefined }
    livePending.add(op.id.toLowerCase())

    const identity = gradeIdentity(op.id, recomputeOperationIds(op))
    const checks: ICheckOutcome[] = [
      identity.outcome,
      gradeState(stage, readyAt),
      gradeDelay(op, agreedMinimum, liveMinimum, timelock),
      gradeTargets(op, known),
      gradeDelegatecall(op),
      gradeAuthority(op, {
        known: knownForArguments,
        safeOwners,
        whitelist,
        pendingRegistrations,
        installed: installedAddresses(
          collectDiamondCutTargets(encodeOperation(op))
        ),
      }),
    ]

    let signTimeRecordPresent = false
    let signTimeRecordRead = false
    const opNotes: string[] = []
    try {
      signTimeRecordPresent = await ctx.signedSetExists(name, op.id)
      signTimeRecordRead = true
    } catch (error) {
      opNotes.push(
        `the sign-time record store could not be read: ${describe(error)}`
      )
    }

    let authorities: ICheckOutcome
    try {
      authorities = gradeAuthorities(
        await runPreBroadcastGate(
          {
            operationId: op.id,
            targets: op.calls.map((c) => c.target),
            payloads: op.calls.map((c) => c.data),
          },
          {
            ...viemGateReaders(client, name),
            deployments,
            pinnedDeployments: deployments,
            globalConfig: networkGlobal,
            signTimeRecord: signTimeRecordPresent ? {} : null,
            readScheduledAt: scheduledAtReaderFor(stage, readyAt),
          }
        )
      )
    } catch (error) {
      authorities = gradeAuthorities({ error: describe(error) })
    }
    checks.push(authorities)

    const deadline = startedAt + networkTimeoutMs(ctx) - DEADLINE_MARGIN_MS
    const codehash = gradeCodehash(
      await runCodehash(name, op, client, ctx, network.isZkEVM, deadline)
    )
    checks.push(codehash)
    const rollback = await gradeRollback(
      registrationChangesOf(op, diamond, deployments),
      () => ctx.readDeployLogHistory(name, deadline)
    )
    checks.push(rollback)

    if (signTimeRecordRead && !signTimeRecordPresent)
      opNotes.push(
        'no sign-time record: this operation was not signed through confirm-safe-tx'
      )
    if (
      !('error' in ctx.queue) &&
      !ctx.queue.get(name)?.has(op.id.toLowerCase())
    )
      opNotes.push(
        'not in the execution queue, so the executor cron will not run it'
      )

    const { verdict, reasons } = classifyOperation(checks)
    const decision = evaluateCancelDecision(
      buildWatcherCancelInput({
        identity: identity.leg,
        codehash,
        authorities,
        rollback,
        stage,
        signTimeRecordPresent,
      })
    )
    operations.push({
      id: op.id,
      calls: op.calls.length,
      scheduledInBlock: op.blockNumber,
      verdict,
      checks,
      reasons,
      cancelRecommendation: renderCancelDecision(decision),
      notes: opNotes,
    })
  }

  if ('error' in ctx.queue)
    notes.push(
      `the execution queue could not be read for a cross-check: ${ctx.queue.error}`
    )
  else
    for (const queued of ctx.queue.get(name) ?? [])
      if (!livePending.has(queued))
        try {
          const readyAt = await client.readContract({
            address: timelock,
            abi: TIMELOCK_READ_ABI,
            functionName: 'getTimestamp',
            args: [queued as Hex],
            ...(tron ? {} : { blockNumber: latestBlock }),
          })
          if (readyAt > 1n) {
            flagUnverified = true
            notes.push(
              `queued operation ${queued} is pending on chain but the log scan did not find it`
            )
          }
        } catch (error) {
          flagUnverified = true
          notes.push(
            `queued operation ${queued} could not be checked on chain: ${describe(
              error
            )}`
          )
        }

  // A network that overran its timeout was already reported unreadable; its
  // late result must not overwrite the state that report kept.
  if (!ctx.expired.has(name)) ctx.state.networks[name] = scan.state
  const base = {
    network: name,
    status: 'watched' as const,
    timelock,
    scan: {
      floor: scan.state.floor ?? '0',
      low: scan.state.low ?? '0',
      high: scan.state.high ?? '0',
      historyComplete: scan.historyComplete,
      logCalls: scan.logCalls,
      scheduledLogs: scan.scheduledLogs,
    },
    operations,
    notes,
  }
  return {
    ...base,
    verdict: networkVerdict(base, {
      mismatch: found.mismatch,
      unverified: flagUnverified,
    }),
  }
}

/**
 * The findings the dedupe judges: one per network, one per pending operation.
 *
 * @param reports - This run's network reports.
 * @returns The findings.
 */
export const findingsOf = (
  reports: readonly INetworkReport[]
): IWatchFinding[] =>
  reports.flatMap((r) => [
    {
      key: findingKey(r.network, 'network'),
      network: r.network,
      verdict: r.verdict,
      reasons: [r.reason, ...r.notes].filter((x): x is string => Boolean(x)),
    },
    ...r.operations.map((op) => ({
      key: findingKey(r.network, op.id),
      network: r.network,
      verdict: op.verdict,
      reasons: op.reasons,
    })),
  ])

/**
 * Whether the run fails the job. One unreadable network does not: it is an
 * unverified network finding, which pages Slack once it lasts three runs. A
 * watcher crash does, and so does a run where no network could be read, since
 * both point at the watcher or its inputs rather than at one network's RPCs.
 *
 * @param reports - This run's network reports.
 * @param deliveryFailed - Whether an alert could not be delivered.
 * @returns True on an operation or network mismatch, an undelivered alert, a
 *   watcher crash, or every readable network being unreadable.
 */
export const jobFails = (
  reports: readonly INetworkReport[],
  deliveryFailed: boolean
): boolean => {
  const readable = reports.filter(
    (r) => r.status === 'watched' || r.status === 'unreadable'
  )
  const noneRead =
    readable.length > 0 && readable.every((r) => r.status === 'unreadable')
  return (
    deliveryFailed ||
    noneRead ||
    reports.some(
      (r) =>
        r.crashed === true ||
        r.verdict === 'mismatch' ||
        r.operations.some((op) => op.verdict === 'mismatch')
    )
  )
}

const command = defineCommand({
  meta: {
    name: 'timelock-watcher',
    description:
      'Report-only: re-check every pending timelock operation and alert on mismatch',
  },
  args: {
    network: {
      type: 'string',
      description: 'Watch only this network',
      required: false,
    },
    stateFile: {
      type: 'string',
      description: `Scan cursors and alert records carried between runs (default ${DEFAULT_STATE_FILE})`,
      required: false,
    },
    summaryFile: {
      type: 'string',
      description:
        'Where to write the Markdown report (default: $GITHUB_STEP_SUMMARY)',
      required: false,
    },
    historyBudget: {
      type: 'string',
      description: `eth_getLogs calls per network for the history backfill (default ${DEFAULT_HISTORY_BUDGET})`,
      required: false,
    },
    historyMinutes: {
      type: 'string',
      description: `Minutes per network for the history backfill (default ${DEFAULT_HISTORY_MINUTES})`,
      required: false,
    },
    codehashBudget: {
      type: 'string',
      description: `Gate K rebuilds per run (default ${DEFAULT_CODEHASH_BUDGET})`,
      required: false,
    },
  },
  async run({ args }) {
    const stateFile = args.stateFile ?? DEFAULT_STATE_FILE
    const historyBudget = Number(args.historyBudget ?? DEFAULT_HISTORY_BUDGET)
    const codehashBudget = Number(
      args.codehashBudget ?? DEFAULT_CODEHASH_BUDGET
    )
    const historyMinutes = Number(
      args.historyMinutes ?? DEFAULT_HISTORY_MINUTES
    )
    if (!(historyMinutes >= 0))
      throw new Error('--historyMinutes must be a non-negative number')
    if (!Number.isInteger(historyBudget) || historyBudget < 0)
      throw new Error('--historyBudget must be a non-negative integer')
    if (!Number.isInteger(codehashBudget) || codehashBudget < 0)
      throw new Error('--codehashBudget must be a non-negative integer')

    const all = Object.values(networksConfig as INetworksObject).filter(
      (n) => n.status === 'active' && n.type !== 'testnet'
    )
    const networks = args.network
      ? all.filter((n) => n.name === args.network?.toLowerCase())
      : all
    if (networks.length === 0)
      throw new Error(`No active production network matches ${args.network}`)

    const state = await loadWatcherState(stateFile)
    const anchor = createPinnedAnchor()
    const readPinned = createPinnedBlobReader({ anchor })
    let codehashDeps: ISignTimeCodehashDeps | undefined
    const store = await openWatcherStore()
    const ctx: IRunContext = {
      state,
      queue: store.queue,
      signedSetExists: store.signedSetExists,
      historyBudget,
      historyMs: historyMinutes * 60 * 1000,
      readPinned,
      readDeployLogHistory: createDeployLogHistoryReader(anchor),
      codehash: {
        gate: createRebuildGate({
          budget: codehashBudget,
          timeoutMs: REBUILD_TIMEOUT_MS,
          describe,
        }),
        deps: () =>
          (codehashDeps ??= createSignTimeCodehashDeps({
            readPinnedBlob: readPinned,
          })),
      },
      expired: new Set<string>(),
      found: new Map<string, INetworkFindings>(),
    }

    let reports: INetworkReport[]
    try {
      reports = await mapWithConcurrency(networks, NETWORK_CONCURRENCY, (n) =>
        watchNetworkWithin(n.name, ctx, () => watchNetwork(n, ctx))
      )
    } finally {
      await codehashDeps?.close()
      await store.close()
    }

    const now = new Date()
    const settled = new Set(
      reports.filter((r) => r.status === 'watched').map((r) => r.network)
    )
    const decision = decideAlerts(
      state.alerts,
      findingsOf(reports),
      settled,
      now
    )
    const plan = planDelivery(
      state.alerts,
      decision,
      state.delivery,
      settled,
      now
    )
    const runUrl = process.env.TIMELOCK_WATCHER_RUN_URL
    const posts = renderSlackPosts(plan.actionable, plan.digest, runUrl)
    state.delivery = plan.undelivered
    let deliveryFailed = false
    if (posts.length > 0) {
      const webhook = process.env.WEBHOOK_DEV_SC_GITHUB_CI_NOTIFICATIONS
      if (!isUnattendedRun())
        consola.info(
          `Slack alert (not posted from a local run):\n${posts.join('\n\n')}`
        )
      else if (!webhook) {
        consola.error(
          'Alert delivery failed: there are alerts to send and no Slack webhook is configured'
        )
        deliveryFailed = true
      } else
        try {
          const notifier = new SlackNotifier(webhook, runUrl)
          for (const text of posts)
            await notifier.sendNotificationWithRetry({ text }, 3, true)
          state.alerts = plan.next
          state.delivery = plan.delivered
        } catch (error) {
          consola.error(`Alert delivery failed: ${describe(error)}`)
          deliveryFailed = true
        }
    } else {
      state.alerts = plan.next
      state.delivery = plan.delivered
    }

    await writeFile(stateFile, `${JSON.stringify(state, null, 2)}\n`)

    const summary = renderJobSummary(reports, now)
    const summaryFile = args.summaryFile ?? process.env.GITHUB_STEP_SUMMARY
    if (summaryFile) await writeFile(summaryFile, summary, { flag: 'a' })
    consola.log(summary)

    const tally = tallyReports(reports)
    consola.info(
      `Checked ${tally.watched} of ${tally.networks} network(s): ${tally.operations} pending operation(s), ${tally.byVerdict.mismatch} mismatch, ${tally.byVerdict.unverified} unverified, ${tally.byVerdict.ok} ok; ${tally.unreadable} unreadable, ${tally.skipped} skipped`
    )
    if (jobFails(reports, deliveryFailed)) process.exit(1)
    // A timed-out rebuild keeps running after its network was reported; it must
    // not hold the job open.
    process.exit(0)
  },
})

if (isEntrypoint(import.meta.url)) void runMain(command)
