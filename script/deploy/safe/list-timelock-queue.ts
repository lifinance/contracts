/**
 * List Timelock Queue
 *
 * Read-only lister for the timelock auto-execution queue (`MONGODB_URI`
 * cluster, DB `timelock-operations`, collection `queue`). Used by the
 * `/finish-rollout` skill as its execution-verification gate and for ops
 * debugging ("what's queued for base?"). Never mutates rows.
 *
 * Exit codes: 0 success; 1 real error (bad args, Mongo query or on-chain
 * check failed); 2 recoverable misconfig (`MONGODB_URI` missing or cluster
 * unreachable). The cluster is the non-sensitive one — no VPN required.
 */

import '../../utils/loadEnv'

import { defineCommand } from 'citty'
import { consola } from 'consola'
import type { Filter } from 'mongodb'
import { createPublicClient, http, parseAbi } from 'viem'

import { isEntrypoint } from '../../utils/is-entrypoint'
import { getViemChainForNetworkName } from '../../utils/viemScriptHelpers'

import { flagIsOn, refuseAmbiguousFlags, runMain } from './cli-flags'
import { printableField } from './printable-field'
import { nonDateTimestampType, toIsoDate } from './stored-timestamp'
import {
  getTimelockQueueCollection,
  queueStatusReason,
  TIMELOCK_QUEUE_STATUSES,
  type ITimelockQueueDoc,
} from './timelock-queue'

const TIMELOCK_STATUS_ABI = parseAbi([
  'function isOperationDone(bytes32 id) view returns (bool)',
  'function isOperationReady(bytes32 id) view returns (bool)',
])

const QUEUE_STATUSES = TIMELOCK_QUEUE_STATUSES

type QueueStatusArg = (typeof QUEUE_STATUSES)[number] | 'all'

/** Row shape printed by this CLI (JSON mode prints an array of these). */
export interface IQueueDisplayRow {
  network: string
  operationId: string
  status: string
  safeTxHash: string
  executionTxHash?: string
  createdAt: string
  executedAt?: string
  /** Present only with --checkOnChain; null when the RPC check failed. */
  onChainDone?: boolean | null
  /** Present only with --checkOnChain for not-done rows; true = delay elapsed, executable now. */
  onChainReady?: boolean | null
  /** Reason text for a `blocked` or `failed` row. */
  statusReason?: string
  /** Set on `blocked` rows. */
  blockedAt?: string
  /** Reverted execution attempts since the last requeue; omitted when none. */
  revertCount?: number
  /** Timestamps the row stores as something other than a Date, as `field (type)`. */
  nonDateTimestamps?: string[]
}

/**
 * True when a row is a live operation the runner will not pick up: executable
 * on-chain right now, but parked in a status the executor does not read.
 *
 * This is the combination worth shouting about — it reads identically to a
 * long-dead row in a flat listing, which is how one stayed invisible for hours
 * (EXSC-816). Requires `--checkOnChain` for `onChainReady` to be populated.
 *
 * @param row - Display row, ideally with on-chain fields filled in.
 * @returns Whether the row needs operator attention.
 */
export function needsAttention(row: IQueueDisplayRow): boolean {
  return (
    row.onChainReady === true &&
    row.onChainDone !== true &&
    row.status !== 'queued'
  )
}

/**
 * Parses the --status argument (case-insensitive).
 *
 * @param raw - Raw CLI value.
 * @returns A known queue status or 'all' (the default).
 * @throws Error on unknown values.
 */
export function parseStatusArg(raw?: string): QueueStatusArg {
  if (!raw) return 'all'
  const status = raw.toLowerCase()
  if (
    status === 'all' ||
    (QUEUE_STATUSES as readonly string[]).includes(status)
  )
    return status as QueueStatusArg
  throw new Error(
    `Invalid --status "${raw}". Use one of: ${QUEUE_STATUSES.join(', ')}, all`
  )
}

/**
 * Splits a comma-separated CLI value into trimmed, lowercased entries.
 *
 * @param raw - Raw CLI value.
 * @returns Entries, or undefined when the input is missing/blank.
 */
export function parseCsvArg(raw?: string): string[] | undefined {
  if (!raw) return undefined
  const entries = raw
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0)
  return entries.length > 0 ? entries : undefined
}

/**
 * Builds the Mongo filter for the queue query. Values are wrapped in
 * $in/$eq so they can never be interpreted as operator expressions.
 *
 * @param networks - Lowercase network names, or undefined for all.
 * @param status - Status filter ('all' adds no constraint).
 * @returns Filter for the queue collection.
 */
export function buildQueueFilter(
  networks: string[] | undefined,
  status: QueueStatusArg
): Filter<ITimelockQueueDoc> {
  const filter: Filter<ITimelockQueueDoc> = {}
  if (networks) filter.network = { $in: networks }
  if (status !== 'all') filter.status = { $eq: status }
  return filter
}

/**
 * Case-insensitive in-memory filter by originating Safe tx hash. Done in JS
 * (not Mongo) because stored hash casing is not normalized.
 *
 * @param rows - Queue rows from Mongo.
 * @param safeTxHashes - Lowercased hashes to keep, or undefined for all.
 * @returns Matching rows.
 */
export function filterBySafeTxHashes(
  rows: ITimelockQueueDoc[],
  safeTxHashes: string[] | undefined
): ITimelockQueueDoc[] {
  if (!safeTxHashes) return rows
  return rows.filter((row) =>
    safeTxHashes.includes(row.safeTxHash.toLowerCase())
  )
}

/**
 * Keeps rows where any payload contains any of the given hex needles
 * (case-insensitive, leading 0x optional). Used to correlate queue rows with
 * a rollout by the deployed contract address embedded in the scheduled call.
 *
 * @param rows - Queue rows from Mongo.
 * @param needles - Hex fragments to search for, or undefined for all rows.
 * @returns Matching rows.
 */
export function filterByPayloadContains(
  rows: ITimelockQueueDoc[],
  needles: string[] | undefined
): ITimelockQueueDoc[] {
  if (!needles) return rows
  const normalized = needles
    .map((needle) => needle.toLowerCase().replace(/^0x/, ''))
    .filter((needle) => needle.length > 0)
  if (normalized.length === 0) return rows
  return rows.filter((row) =>
    row.payloads.some((payload) => {
      const haystack = payload.toLowerCase()
      return normalized.some((needle) => haystack.includes(needle))
    })
  )
}

/**
 * Classifies a Mongo connection/query error for exit-code mapping.
 *
 * @param error - The thrown value.
 * @returns 'misconfig' (exit 2: missing env var or unreachable cluster) or 'error' (exit 1).
 */
export function classifyMongoError(error: unknown): 'misconfig' | 'error' {
  const message = error instanceof Error ? error.message : String(error)
  const name = error instanceof Error ? error.name : ''
  if (message.includes('MONGODB_URI')) return 'misconfig'
  // Server-selection / socket-level failures are how an unreachable cluster
  // presents (bad URI, network trouble).
  if (
    name === 'MongoServerSelectionError' ||
    /ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EHOSTUNREACH/.test(message)
  )
    return 'misconfig'
  return 'error'
}

/**
 * Maps a queue doc to the printable row shape.
 *
 * @param doc - Queue row from Mongo.
 * @param onChainDone - isOperationDone result (undefined when not checked, null when the check failed).
 * @param onChainReady - isOperationReady result (undefined when not checked, null when the check failed).
 * @returns Display row with ISO-string dates.
 */
export function toDisplayRow(
  doc: ITimelockQueueDoc,
  onChainDone?: boolean | null,
  onChainReady?: boolean | null
): IQueueDisplayRow {
  const row: IQueueDisplayRow = {
    network: doc.network,
    operationId: doc.operationId,
    status: doc.status,
    safeTxHash: doc.safeTxHash,
    createdAt: toIsoDate(doc.createdAt),
  }
  if (doc.executionTxHash) row.executionTxHash = doc.executionTxHash
  if (doc.executedAt !== undefined) row.executedAt = toIsoDate(doc.executedAt)
  if (onChainDone !== undefined) row.onChainDone = onChainDone
  if (onChainReady !== undefined) row.onChainReady = onChainReady
  const reason = queueStatusReason(doc)
  if (reason) row.statusReason = reason
  if (doc.blockedAt !== undefined) row.blockedAt = toIsoDate(doc.blockedAt)
  if (doc.revertCount) row.revertCount = doc.revertCount
  const nonDate = nonDateTimestamps(doc)
  if (nonDate.length > 0) row.nonDateTimestamps = nonDate
  return row
}

/**
 * Lists the row's timestamps that are not stored as a `Date`, so a listing
 * shows that a row was written outside the executor instead of rendering it
 * like a normal row. `createdAt` is checked even when absent, since it is
 * always printed.
 *
 * @param doc - Queue row from Mongo.
 * @returns One `field (type)` entry per timestamp stored with another type.
 */
export function nonDateTimestamps(doc: ITimelockQueueDoc): string[] {
  const stored: [string, unknown, boolean][] = [
    ['createdAt', doc.createdAt, true],
    ['executedAt', doc.executedAt, doc.executedAt !== undefined],
    ['blockedAt', doc.blockedAt, doc.blockedAt !== undefined],
  ]
  const entries: string[] = []
  for (const [field, value, present] of stored) {
    const type = present ? nonDateTimestampType(value) : undefined
    if (type) entries.push(`${field} (${type})`)
  }
  return entries
}

/**
 * Formats the `[network] operationId — status` lead of a printed row, with each
 * stored value through the printable primitive ([CONV:SAFE-DECODE]).
 *
 * @param row - Display row.
 * @returns The heading text.
 */
export function rowHeading(row: IQueueDisplayRow): string {
  return `[${printableField(row.network)}] ${printableField(
    row.operationId
  )} — ${printableField(row.status)}`
}

/**
 * Builds the composite key for on-chain status maps. `operationId` alone is
 * not unique — structurally identical batches scheduled on two chains share
 * an id (see the queue's unique index on `(network, operationId)`).
 *
 * @param network - Lowercase network name.
 * @param operationId - Timelock operation id.
 * @returns Key scoping the operation to its network.
 */
export function statusKey(network: string, operationId: string): string {
  return `${network}:${operationId}`
}

/**
 * Reads isOperationDone (and isOperationReady for not-done rows) for every
 * row, grouped per network (one client per network; rows sequential within a
 * network to stay under RPC rate caps).
 *
 * @param rows - Queue rows to check.
 * @returns statusKey->done and statusKey->ready maps (null where the check failed) and error count.
 */
async function checkOnChainStatus(rows: ITimelockQueueDoc[]): Promise<{
  doneByKey: Map<string, boolean | null>
  readyByKey: Map<string, boolean | null>
  errorCount: number
}> {
  const doneByKey = new Map<string, boolean | null>()
  const readyByKey = new Map<string, boolean | null>()
  let errorCount = 0
  const byNetwork = new Map<string, ITimelockQueueDoc[]>()
  for (const row of rows) {
    const group = byNetwork.get(row.network) ?? []
    group.push(row)
    byNetwork.set(row.network, group)
  }
  await Promise.all(
    [...byNetwork.entries()].map(async ([network, networkRows]) => {
      let publicClient
      try {
        publicClient = createPublicClient({
          chain: getViemChainForNetworkName(network),
          transport: http(),
        })
      } catch (error) {
        consola.error(`[${network}] Could not create RPC client:`, error)
        errorCount += networkRows.length
        for (const row of networkRows) {
          doneByKey.set(statusKey(network, row.operationId), null)
          readyByKey.set(statusKey(network, row.operationId), null)
        }
        return
      }
      for (const row of networkRows) {
        const key = statusKey(network, row.operationId)
        try {
          const done = await publicClient.readContract({
            address: row.timelockAddress,
            abi: TIMELOCK_STATUS_ABI,
            functionName: 'isOperationDone',
            args: [row.operationId],
          })
          doneByKey.set(key, done)
          if (!done)
            try {
              const ready = await publicClient.readContract({
                address: row.timelockAddress,
                abi: TIMELOCK_STATUS_ABI,
                functionName: 'isOperationReady',
                args: [row.operationId],
              })
              readyByKey.set(key, ready)
            } catch (readyError) {
              // A failed ready-check must not clobber the successful done result.
              errorCount++
              readyByKey.set(key, null)
              consola.error(
                `[${network}] isOperationReady check failed for ${row.operationId}:`,
                readyError
              )
            }
        } catch (error) {
          errorCount++
          doneByKey.set(key, null)
          readyByKey.set(key, null)
          consola.error(
            `[${network}] on-chain status check failed for ${row.operationId}:`,
            error
          )
        }
      }
    })
  )
  return { doneByKey, readyByKey, errorCount }
}

const cmd = defineCommand({
  plugins: [refuseAmbiguousFlags()],
  meta: {
    name: 'list-timelock-queue',
    description:
      'List timelock auto-execution queue rows (read-only; optional on-chain isOperationDone cross-check)',
  },
  args: {
    network: {
      type: 'string',
      description:
        'Only show rows for these networks (comma-separated, e.g. "arbitrum,base")',
      required: false,
    },
    safeTxHash: {
      type: 'string',
      description:
        'Only show rows originating from these Safe tx hashes (comma-separated, case-insensitive)',
      required: false,
    },
    payloadContains: {
      type: 'string',
      description:
        'Only show rows where a payload contains one of these hex fragments, e.g. deployed contract addresses (comma-separated, 0x optional)',
      required: false,
    },
    status: {
      type: 'string',
      description: `Filter by status: ${QUEUE_STATUSES.join(
        '|'
      )}|all (default all)`,
      required: false,
    },
    checkOnChain: {
      type: 'boolean',
      description:
        "Cross-check isOperationDone on each row's timelock controller",
      required: false,
    },
    attention: {
      type: 'boolean',
      description:
        'Only show rows that are executable on-chain but in a status the runner ignores (implies --checkOnChain)',
      required: false,
      default: false,
    },
    json: {
      type: 'boolean',
      description: 'Machine-readable JSON output',
      required: false,
      default: false,
    },
  },
  async run({ args }) {
    // JSON consumers parse stdout; suppress info/success but keep errors visible
    if (args.json) consola.level = 0

    let status: QueueStatusArg
    let networks: string[] | undefined
    let safeTxHashes: string[] | undefined
    let payloadNeedles: string[] | undefined
    try {
      status = parseStatusArg(args.status)
      networks = parseCsvArg(args.network)
      safeTxHashes = parseCsvArg(args.safeTxHash)
      payloadNeedles = parseCsvArg(args.payloadContains)
    } catch (error) {
      consola.error(error instanceof Error ? error.message : String(error))
      process.exit(1)
    }

    let client
    let timelockQueue
    try {
      ;({ client, timelockQueue } = await getTimelockQueueCollection())
    } catch (error) {
      consola.error(
        `Could not connect to timelock queue MongoDB: ${
          error instanceof Error ? error.message : String(error)
        }`
      )
      process.exit(classifyMongoError(error) === 'misconfig' ? 2 : 1)
    }

    let rows: ITimelockQueueDoc[]
    try {
      rows = await timelockQueue
        .find(buildQueueFilter(networks, status))
        .toArray()
    } catch (error) {
      consola.error('Failed to query timelock queue:', error)
      await client.close()
      process.exit(classifyMongoError(error) === 'misconfig' ? 2 : 1)
    }
    await client.close()

    rows = filterByPayloadContains(
      filterBySafeTxHashes(rows, safeTxHashes),
      payloadNeedles
    )

    // --attention is defined in terms of on-chain readiness, so it cannot be
    // evaluated without the cross-check.
    const checkOnChain = flagIsOn(args.checkOnChain) || Boolean(args.attention)

    let doneByKey = new Map<string, boolean | null>()
    let readyByKey = new Map<string, boolean | null>()
    let onChainErrors = 0
    if (checkOnChain && rows.length > 0)
      ({
        doneByKey,
        readyByKey,
        errorCount: onChainErrors,
      } = await checkOnChainStatus(rows))

    let displayRows = rows.map((row) =>
      toDisplayRow(
        row,
        checkOnChain
          ? (doneByKey.get(statusKey(row.network, row.operationId)) ?? null)
          : undefined,
        checkOnChain
          ? readyByKey.get(statusKey(row.network, row.operationId))
          : undefined
      )
    )

    const attentionRows = displayRows.filter(needsAttention)
    if (args.attention) displayRows = attentionRows

    if (!args.json && attentionRows.length > 0) {
      consola.error(
        `🚨 ${attentionRows.length} timelock op(s) are READY on-chain but in a status the runner ignores — these will never auto-execute:`
      )
      for (const row of attentionRows)
        consola.error(
          `   ${rowHeading(row)}${
            row.statusReason ? `: ${printableField(row.statusReason)}` : ''
          }`
        )
      consola.error(
        '   Re-drive with: bunx tsx ./script/deploy/safe/requeue-timelock-op.ts --network <network> --operationId <id>'
      )
    }

    if (args.json) console.log(JSON.stringify(displayRows, null, 2))
    else if (displayRows.length === 0) consola.info('No matching queue rows.')
    else
      for (const row of displayRows) {
        consola.info(
          rowHeading(row) +
            (row.onChainDone === undefined
              ? ''
              : ` (on-chain done: ${
                  row.onChainDone === null ? 'CHECK FAILED' : row.onChainDone
                }${
                  row.onChainReady === undefined
                    ? ''
                    : `, ready: ${
                        row.onChainReady === null
                          ? 'CHECK FAILED'
                          : row.onChainReady
                      }`
                })`)
        )
        consola.info(`   safeTxHash: ${printableField(row.safeTxHash)}`)
        if (row.executionTxHash)
          consola.info(
            `   executionTxHash: ${printableField(row.executionTxHash)}`
          )
        if (row.statusReason)
          consola.info(`   reason: ${printableField(row.statusReason)}`)
        if (row.revertCount)
          consola.info(
            `   on-chain reverts: ${printableField(row.revertCount)}`
          )
        consola.info(
          `   createdAt: ${printableField(row.createdAt)}` +
            (row.blockedAt === undefined
              ? ''
              : ` — blockedAt: ${printableField(row.blockedAt)}`) +
            (row.executedAt === undefined
              ? ''
              : ` — executedAt: ${printableField(row.executedAt)}`)
        )
        if (row.nonDateTimestamps)
          consola.warn(
            `   not stored as a Date: ${row.nonDateTimestamps.join(', ')}`
          )
      }

    if (onChainErrors > 0) {
      consola.error(`${onChainErrors} on-chain check(s) failed`)
      process.exit(1)
    }
  },
})

// A guard that wrongly answers false exits 0 having listed nothing, which
// /finish-rollout's gate cannot tell from an empty queue ([CONV:NODE-RUNTIME-APIS]).
if (isEntrypoint(import.meta.url)) runMain(cmd)
