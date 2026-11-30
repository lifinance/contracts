/**
 * Reconciliation of in-flight Safe transactions against on-chain state.
 *
 * Called at startup and at the top of each network's processing pass in
 * confirm-safe-tx, and again before it exits for the executions that run left
 * `submitted`. Two sweeps:
 *
 * - Sweep A walks every `submitted` row in MongoDB and resolves it from
 *   the receipt of its stored `executionHash`. The row is promoted to
 *   `executed`, marked `reverted`, or — when the receipt is still
 *   unavailable past a grace window — sent back to `pending` so the
 *   next proposal can reuse the nonce.
 *
 * - Sweep B is conditional: if the on-chain Safe nonce is higher than
 *   what the DB accounts for, scan `ExecutionSuccess` / `ExecutionFailure`
 *   logs on the Safe, back to the oldest `pending` row, to back-fill rows whose
 *   execution hash never reached our DB (the Case 1 failure mode in
 *   EXSC-248).
 *
 * Read-only on-chain; writes only to MongoDB. Safe to call regardless of
 * whether the caller is a Safe owner.
 */

import { isTronNetworkKey } from '@lifi/tron-devkit'
import { consola } from 'consola'
import { type Collection, type ObjectId } from 'mongodb'
import {
  decodeEventLog,
  toEventSelector,
  TransactionReceiptNotFoundError,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem'

import { sleep } from '../../utils/delay'
import { mapWithConcurrency } from '../../utils/mapWithConcurrency'

import {
  SAFE_EVENTS_ABI_V1_3_0,
  SAFE_EVENTS_ABIS,
  SAFE_SINGLETON_ABI,
  type SafeEventsAbi,
} from './config'
import { buildReadOnlyClient } from './read-only-safe-client'
import {
  NONCE_CONSUMING_STATUSES,
  type ISafeTxDocument,
  type SafeTxStatus,
} from './safe-utils'
import { enqueueTimelockOpIfApplicable } from './timelock-queue'

/**
 * Default cap on how many networks reconcile in parallel at startup — one live
 * RPC connection per network, so left unbounded a signer on many chains would
 * open dozens at once.
 */
export const DEFAULT_RECONCILE_CONCURRENCY = 8

/** Grace period before a `submitted` row with no receipt is sent back to `pending`. */
export const SUBMITTED_GRACE_MS = 10 * 60 * 1000 // 10 minutes

/** Largest block span of one Sweep B getLogs call. Most public RPCs cap getLogs at 10k blocks. */
export const RECONCILE_LOG_CHUNK_BLOCKS = 10_000n

export interface IReconcileResult {
  /** Submitted rows promoted to executed. */
  promoted: number
  /** Submitted rows marked reverted. */
  reverted: number
  /** Submitted rows sent back to pending after grace window. */
  demoted: number
  /** Submitted rows with receipts not yet available (left as submitted). */
  awaiting: number
  /** Pending rows back-filled from on-chain logs in Sweep B. */
  backfilledExecuted: number
  /** Pending rows back-filled as reverted from on-chain logs in Sweep B. */
  backfilledReverted: number
}

export interface IReconcileOptions {
  graceMs?: number
  /** Block span of each Sweep B getLogs call; capped at {@link RECONCILE_LOG_CHUNK_BLOCKS}. */
  logChunkBlocks?: bigint
  /**
   * Event ABI layouts Sweep B decodes with, in order. Defaults to
   * {@link SAFE_EVENTS_ABIS}; exposed so tests can pin a single layout.
   */
  safeEventsAbis?: readonly SafeEventsAbi[]
  /**
   * Override for the timelock-queue upsert. Defaults to the real
   * `enqueueTimelockOpIfApplicable`. Exposed so tests can spy on the call
   * without standing up a MongoDB instance for the queue cluster.
   */
  enqueueTimelockOpFn?: typeof enqueueTimelockOpIfApplicable
  /**
   * Row `_id`s (hex) Sweep B back-fills first when several `pending` rows share
   * an executed `safeTxHash` — the rows this run executed. Without a match it
   * takes the newest row.
   */
  preferredRowIds?: ReadonlySet<string>
}

/**
 * Reconcile MongoDB Safe-tx rows for one network against on-chain reality.
 *
 * @param pendingTransactions - MongoDB collection of Safe tx documents.
 * @param publicClient - viem client for the target chain (read-only use).
 * @param network - Network key (lowercased internally).
 * @param chainId - EVM chain id.
 * @param safeAddress - Safe contract address on this network.
 * @param onChainNonce - Current Safe nonce read from `publicClient` by caller.
 * @param options - Optional grace window and Sweep B scan settings.
 * @returns Counts of state transitions performed by this run.
 */
export async function reconcileSubmittedSafeTxs(
  pendingTransactions: Collection<ISafeTxDocument>,
  publicClient: PublicClient,
  network: string,
  chainId: number,
  safeAddress: Address,
  onChainNonce: bigint,
  options?: IReconcileOptions
): Promise<IReconcileResult> {
  const result: IReconcileResult = {
    promoted: 0,
    reverted: 0,
    demoted: 0,
    awaiting: 0,
    backfilledExecuted: 0,
    backfilledReverted: 0,
  }

  // Reconciliation relies on viem's EVM read API; Tron uses a different
  // protocol and is intentionally out of scope (matches the write-time
  // policy in confirm-safe-tx, which marks Tron rows executed eagerly).
  const networkKey = network.toLowerCase()
  if (isTronNetworkKey(networkKey)) return result

  const graceMs = options?.graceMs ?? SUBMITTED_GRACE_MS
  const requestedChunk = options?.logChunkBlocks ?? RECONCILE_LOG_CHUNK_BLOCKS
  const logChunkBlocks =
    requestedChunk > 0n && requestedChunk < RECONCILE_LOG_CHUNK_BLOCKS
      ? requestedChunk
      : RECONCILE_LOG_CHUNK_BLOCKS
  const enqueueFn =
    options?.enqueueTimelockOpFn ?? enqueueTimelockOpIfApplicable

  await sweepA(
    pendingTransactions,
    publicClient,
    networkKey,
    chainId,
    safeAddress,
    graceMs,
    enqueueFn,
    result
  )

  const { consumedHead, expectedNonce } = await computeExpectedNonce(
    pendingTransactions,
    networkKey,
    chainId,
    safeAddress
  )

  if (onChainNonce <= expectedNonce) return result

  consola.warn(
    `[${network}] Reconcile: detected on-chain nonce gap of ${
      onChainNonce - expectedNonce
    } (chain=${onChainNonce}, db-expected=${expectedNonce}); scanning Safe execution logs`
  )

  await sweepB(
    pendingTransactions,
    publicClient,
    networkKey,
    chainId,
    safeAddress,
    onChainNonce - expectedNonce,
    {
      consumedHead,
      onChainNonce,
      logChunkBlocks,
      safeEventsAbis: options?.safeEventsAbis ?? SAFE_EVENTS_ABIS,
      enqueueFn,
      preferredRowIds: options?.preferredRowIds ?? new Set(),
    },
    result
  )

  return result
}

export interface IReconcileAllOptions extends IReconcileOptions {
  /**
   * Restrict the sweep to a single network. Sweeps every network with
   * `submitted` rows when omitted.
   */
  network?: string
  /**
   * RPC URL override for the read-only client. Honored only by the default
   * client factory and only meaningful for a single-network sweep (one URL
   * cannot serve every chain); ignored when `publicClientFactory` is supplied.
   */
  rpcUrl?: string
  /**
   * Builds a read-only public client for a network. Injectable for tests;
   * defaults to a viem client using `rpcUrl` when set, else the RPC from
   * `networks.json`.
   */
  publicClientFactory?: (network: string) => PublicClient
  /**
   * Reads the Safe's on-chain nonce. Injectable for tests; defaults to a
   * `nonce()` contract read.
   */
  readSafeNonce?: (
    client: PublicClient,
    safeAddress: Address
  ) => Promise<bigint>
  /**
   * Max networks reconciled in parallel. Defaults to
   * {@link DEFAULT_RECONCILE_CONCURRENCY}; each network holds one live RPC
   * connection for the duration of its sweep.
   */
  concurrency?: number
}

/** Reads a Safe's current on-chain nonce via the standard `nonce()` view. */
async function defaultReadSafeNonce(
  client: PublicClient,
  safeAddress: Address
): Promise<bigint> {
  return client.readContract({
    address: safeAddress,
    abi: SAFE_SINGLETON_ABI,
    functionName: 'nonce',
  })
}

/**
 * Coverage key identifying a single Safe on a chain. Producers and consumers of
 * the startup-sweep coverage set MUST use this so an in-loop reconcile is
 * skipped only for the exact `(network, chainId, safeAddress)` that was swept —
 * never for a sibling Safe on the same network.
 *
 * @param network - Network name (case-insensitive).
 * @param chainId - Chain ID.
 * @param safeAddress - Safe address (case-insensitive).
 * @returns A normalized composite key.
 */
export function reconcileCoverageKey(
  network: string,
  chainId: number,
  safeAddress: Address
): string {
  return `${network.toLowerCase()}:${chainId}:${safeAddress.toLowerCase()}`
}

/**
 * Reconciles every network that has `submitted` Safe-tx rows, independent of
 * the pending-only network selection in confirm-safe-tx.
 *
 * Closes the gap where a network whose only row is `submitted` (no sibling
 * `pending` proposal) is never passed to `reconcileSubmittedSafeTxs` and stays
 * stuck — its timelock op never enqueued for auto-execution. Each group runs
 * the full reconcile (Sweep A + Sweep B), so the caller may skip a redundant
 * in-loop reconcile for any returned network.
 *
 * A network can host more than one Safe, so rows are grouped by
 * `(network, chainId, safeAddress)` and reconciled per group. Per-group
 * failures are logged and skipped so one unreachable RPC cannot abort the run.
 * Read-only on-chain; writes only to MongoDB; does not require Safe ownership.
 *
 * @param pendingTransactions - Safe tx collection.
 * @param options - Optional network filter and injectable client/nonce/enqueue seams.
 * @returns `reconcileCoverageKey` values for each Safe that was successfully swept.
 */
export async function reconcileAllSubmittedSafeTxs(
  pendingTransactions: Collection<ISafeTxDocument>,
  options?: IReconcileAllOptions
): Promise<Set<string>> {
  const networkFilter = options?.network?.toLowerCase()

  const submittedRows = await pendingTransactions
    .find({ status: { $eq: 'submitted' } })
    .toArray()

  return reconcileSafesOf(
    pendingTransactions,
    submittedRows.filter(
      (row) => !networkFilter || row.network.toLowerCase() === networkFilter
    ),
    options
  )
}

/**
 * Runs the full reconcile (Sweep A + Sweep B) once for each Safe that owns one
 * of `rows`, skipping Tron. Per-Safe failures are logged and skipped.
 *
 * @returns `reconcileCoverageKey` values for each Safe that was successfully swept.
 */
async function reconcileSafesOf(
  pendingTransactions: Collection<ISafeTxDocument>,
  rows: ISafeTxDocument[],
  options?: IReconcileAllOptions
): Promise<Set<string>> {
  const clientFactory =
    options?.publicClientFactory ??
    ((network: string) => buildReadOnlyClient(network, options?.rpcUrl))
  const nonceReader = options?.readSafeNonce ?? defaultReadSafeNonce

  const groups = new Map<
    string,
    { network: string; chainId: number; safeAddress: Address }
  >()
  for (const row of rows) {
    const network = row.network.toLowerCase()
    if (isTronNetworkKey(network)) continue
    const safeAddress = row.safeAddress as Address
    const key = reconcileCoverageKey(network, row.chainId, safeAddress)
    if (!groups.has(key))
      groups.set(key, { network, chainId: row.chainId, safeAddress })
  }

  const covered = new Set<string>()
  const groupEntries = [...groups.entries()]
  const concurrency = options?.concurrency ?? DEFAULT_RECONCILE_CONCURRENCY

  // Bounded parallelism: one live RPC connection per in-flight network, so an
  // unbounded fan-out would open one per group at once. The mapper never throws
  // (a failed group is logged and skipped), keeping Promise.allSettled's
  // one-failure-doesn't-abort-the-batch semantics.
  const results = await mapWithConcurrency(
    groupEntries,
    concurrency,
    async ([key, { network, chainId, safeAddress }]) => {
      try {
        const client = clientFactory(network)
        const onChainNonce = await nonceReader(client, safeAddress)
        await reconcileSubmittedSafeTxs(
          pendingTransactions,
          client,
          network,
          chainId,
          safeAddress,
          onChainNonce,
          options
        )
        return key
      } catch (error: unknown) {
        const errorMsg = error instanceof Error ? error.message : String(error)
        consola.warn(`[${network}] Reconcile failed: ${errorMsg}`)
        return null
      }
    }
  )

  for (const key of results) if (key !== null) covered.add(key)

  return covered
}

/**
 * How long the end-of-run pass keeps re-checking this run's `submitted`
 * executions. The executor has already polled 30s by then, so this brings a
 * mainnet tx to ~90s (~7 blocks) from broadcast; anything slower is stuck on
 * gas and is left to the next run's startup sweep.
 */
export const END_OF_RUN_WAIT_MS = 60_000 // 60 seconds

/** Pause between end-of-run reconcile rounds — about one mainnet block. */
export const END_OF_RUN_POLL_MS = 10_000 // 10 seconds

/** A Safe tx this run broadcast whose receipt the executor did not see. */
export interface IRunSubmission {
  network: string
  /** The row's `_id` — `safeTxHash` alone can match a re-proposed tx's older row. */
  rowId: ObjectId
}

const isSettled = (status: SafeTxStatus | undefined): boolean =>
  status === 'executed' || status === 'reverted'

export interface IRunSubmissionReconcileOptions extends Omit<
  IReconcileAllOptions,
  'network'
> {
  waitMs?: number
  pollMs?: number
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<void>
  /** Injectable for tests. */
  now?: () => number
}

/**
 * Resolves the executions this run left `submitted` before the run exits.
 *
 * Sweep A reads each receipt once, so a reconcile run right after the last
 * execution would see it as missing and leave it `submitted` — with its
 * timelock op never queued until some later run. This re-runs the reconcile
 * for the Safes those rows belong to until every row is `executed` or
 * `reverted`, or `waitMs` elapses. A row still `pending` keeps the wait going:
 * its status write failed after the broadcast, and Sweep B back-fills it once
 * the execution is mined — which is why the Safes are taken from the rows
 * rather than from the `submitted` rows {@link reconcileAllSubmittedSafeTxs}
 * sweeps.
 *
 * @param pendingTransactions - Safe tx collection.
 * @param submissions - This run's executions that came back without a receipt.
 * @param options - Wait bounds plus the {@link reconcileAllSubmittedSafeTxs} seams.
 * @returns Final status of each submission's row, keyed by `rowId.toHexString()`.
 */
export async function reconcileRunSubmissions(
  pendingTransactions: Collection<ISafeTxDocument>,
  submissions: IRunSubmission[],
  options?: IRunSubmissionReconcileOptions
): Promise<Map<string, SafeTxStatus>> {
  const evmSubmissions = submissions.filter(
    (s) => !isTronNetworkKey(s.network.toLowerCase())
  )
  const statuses = new Map<string, SafeTxStatus>()
  if (evmSubmissions.length === 0) return statuses

  const waitMs = options?.waitMs ?? END_OF_RUN_WAIT_MS
  const pollMs = options?.pollMs ?? END_OF_RUN_POLL_MS
  const wait = options?.sleep ?? sleep
  const now = options?.now ?? Date.now
  const deadline = now() + waitMs
  const readRows = (ids: ObjectId[]) =>
    pendingTransactions.find({ _id: { $in: ids } }).toArray()

  const reconcileOptions: IRunSubmissionReconcileOptions = {
    ...options,
    preferredRowIds: new Set(evmSubmissions.map((s) => s.rowId.toHexString())),
  }

  let open = await readRows(evmSubmissions.map((s) => s.rowId))
  for (;;) {
    await reconcileSafesOf(pendingTransactions, open, reconcileOptions)

    const rows = await readRows(open.map((row) => row._id))
    for (const row of rows) statuses.set(row._id.toHexString(), row.status)

    open = rows.filter((row) => !isSettled(row.status))
    if (open.length === 0 || now() + pollMs > deadline) return statuses

    consola.info(
      `Waiting for ${open.length} execution(s) to confirm before exit…`
    )
    await wait(pollMs)
  }
}

/**
 * Sweep A — resolve every `submitted` row from its receipt.
 *
 * Mutates `result` in place with the count of transitions performed.
 */
async function sweepA(
  pendingTransactions: Collection<ISafeTxDocument>,
  publicClient: PublicClient,
  networkKey: string,
  chainId: number,
  safeAddress: Address,
  graceMs: number,
  enqueueFn: typeof enqueueTimelockOpIfApplicable,
  result: IReconcileResult
): Promise<void> {
  const submittedRows = await pendingTransactions
    .find({
      network: { $eq: networkKey },
      chainId: { $eq: chainId },
      safeAddress: { $eq: safeAddress },
      status: { $eq: 'submitted' },
      executionHash: { $exists: true },
    })
    .toArray()

  if (submittedRows.length === 0) return

  const now = Date.now()
  for (const row of submittedRows) {
    if (!row.executionHash) continue
    const status = await safeGetReceiptStatus(
      publicClient,
      row.executionHash as Hex
    )
    // Distinguish "tx truly absent on-chain" from "RPC failed to answer".
    // Only the former — past the grace window — is safe to demote, because
    // a transient RPC error during a real in-flight tx would otherwise free
    // the nonce for reuse and reintroduce the GS026 race this PR fixes.
    if (status === 'rpc_error') {
      result.awaiting++
      consola.warn(
        `[${networkKey}] Reconcile: receipt lookup failed for ${row.executionHash}; leaving ${row.safeTxHash} as submitted`
      )
      continue
    }
    if (status === 'missing') {
      const submittedAtMs = row.submittedAt
        ? new Date(row.submittedAt).getTime()
        : 0
      if (now - submittedAtMs > graceMs) {
        const droppedHash = row.executionHash
        await pendingTransactions.updateOne(
          { _id: { $eq: row._id } },
          {
            $set: { status: 'pending' },
            $unset: { executionHash: '', submittedAt: '' },
          }
        )
        result.demoted++
        consola.warn(
          `[${networkKey}] Reconcile: tx ${droppedHash} not found past grace; ${row.safeTxHash} sent back to pending`
        )
      } else result.awaiting++

      continue
    }
    if (status === 'success') {
      await pendingTransactions.updateOne(
        { _id: { $eq: row._id } },
        { $set: { status: 'executed' } }
      )
      result.promoted++
      consola.success(
        `[${networkKey}] Reconcile: ${row.safeTxHash} confirmed on-chain → executed`
      )
      // Issue the timelock-queue upsert that was deferred at execution
      // time. The helper short-circuits for non-scheduleBatch calldata
      // and is idempotent on (network, operationId).
      await enqueueFn(
        row.safeTx.data.data as Hex,
        row.safeTx.data.to as Address,
        row.safeTxHash,
        row.executionHash as Hex,
        chainId,
        networkKey
      )
    } else {
      await pendingTransactions.updateOne(
        { _id: { $eq: row._id } },
        { $set: { status: 'reverted' } }
      )
      result.reverted++
      consola.error(
        `[${networkKey}] Reconcile: ${row.safeTxHash} reverted on-chain — flagged for review`
      )
    }
  }
}

/**
 * Chooses which of the `pending` rows sharing an executed `safeTxHash` the
 * execution belongs to: a row in `preferredRowIds`, else the newest — a
 * re-proposed payload gets a new row with the same hash.
 */
function pickBackfillRow<T extends { _id: ObjectId }>(
  candidates: T[],
  preferredRowIds: ReadonlySet<string>
): T | undefined {
  let newest: T | undefined
  for (const row of candidates) {
    const id = row._id.toHexString()
    if (preferredRowIds.has(id)) return row
    if (!newest || id > newest._id.toHexString()) newest = row
  }
  return newest
}

const SAFE_EXECUTION_TOPICS: ReadonlySet<Hex> = new Set(
  SAFE_EVENTS_ABI_V1_3_0.map((event) => toEventSelector(event))
)

interface ISweepBOptions {
  /** Lowest nonce no `executed` row has consumed. */
  consumedHead: bigint
  onChainNonce: bigint
  logChunkBlocks: bigint
  safeEventsAbis: readonly SafeEventsAbi[]
  enqueueFn: typeof enqueueTimelockOpIfApplicable
  preferredRowIds: ReadonlySet<string>
}

type SafeLog = Awaited<ReturnType<PublicClient['getLogs']>>[number]

/**
 * Sweep B — scan ExecutionSuccess/ExecutionFailure logs on the Safe and
 * back-fill any `pending` row whose Safe hash matches an event's `txHash`.
 *
 * Walks back from the chain head one chunk at a time until a chunk starts
 * before the oldest anchor row was proposed (nothing older can execute it),
 * or until as many executions were back-filled as the nonce gap says are
 * missing. Anchor rows are `pending` rows whose nonce lies in the gap
 * (`consumedHead` ≤ nonce < `onChainNonce`); a stale row whose nonce another
 * tx consumed long ago would otherwise pin the scan arbitrarily far back.
 * Without an anchor the scan covers one chunk.
 */
async function sweepB(
  pendingTransactions: Collection<ISafeTxDocument>,
  publicClient: PublicClient,
  networkKey: string,
  chainId: number,
  safeAddress: Address,
  nonceGap: bigint,
  options: ISweepBOptions,
  result: IReconcileResult
): Promise<void> {
  const openRows = await pendingTransactions
    .find(
      {
        network: { $eq: networkKey },
        chainId: { $eq: chainId },
        safeAddress: { $eq: safeAddress },
        status: { $eq: 'pending' },
      },
      { projection: { timestamp: 1, 'safeTx.data.nonce': 1 } }
    )
    .toArray()
  if (openRows.length === 0) return

  // Block timestamps are in seconds. `undefined` when there is no anchor or
  // an anchor's timestamp is unreadable: the scan then covers one chunk
  // rather than guess a range.
  let oldestOpenSeconds: bigint | undefined
  for (const row of openRows) {
    const nonce = toNonce(row.safeTx?.data?.nonce)
    if (
      nonce === undefined ||
      nonce < options.consumedHead ||
      nonce >= options.onChainNonce
    )
      continue
    const ms = toEpochMs(row.timestamp)
    if (ms === undefined) {
      consola.warn(
        `[${networkKey}] Reconcile: pending row ${row._id.toHexString()} has an unreadable timestamp; back-fill scans only the latest ${options.logChunkBlocks} blocks`
      )
      oldestOpenSeconds = undefined
      break
    }
    const seconds = BigInt(Math.floor(ms / 1000))
    if (oldestOpenSeconds === undefined || seconds < oldestOpenSeconds)
      oldestOpenSeconds = seconds
  }

  let toBlock: bigint
  try {
    toBlock = await publicClient.getBlockNumber()
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    consola.warn(
      `[${networkKey}] Reconcile: getBlockNumber failed (${msg}); skipping back-fill`
    )
    return
  }

  let backfilledExecuted = 0n
  for (;;) {
    const fromBlock =
      toBlock >= options.logChunkBlocks
        ? toBlock - options.logChunkBlocks + 1n
        : 0n

    let logs: SafeLog[]
    try {
      logs = await publicClient.getLogs({
        address: safeAddress,
        // Only topic0 filters the query, and it is the same in every layout.
        events: SAFE_EVENTS_ABI_V1_3_0,
        fromBlock,
        toBlock,
      })
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      consola.warn(
        `[${networkKey}] Reconcile: getLogs failed (${msg}); skipping back-fill`
      )
      return
    }

    for (const log of logs) {
      const outcome = await backfillFromLog(
        pendingTransactions,
        log,
        networkKey,
        chainId,
        options,
        result
      )
      if (outcome === 'executed') backfilledExecuted++
    }

    if (backfilledExecuted >= nonceGap) return
    if (fromBlock === 0n || oldestOpenSeconds === undefined) return

    let fromTimestamp: bigint
    try {
      fromTimestamp = (await publicClient.getBlock({ blockNumber: fromBlock }))
        .timestamp
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      consola.warn(
        `[${networkKey}] Reconcile: getBlock(${fromBlock}) failed (${msg}); stopping back-fill scan`
      )
      return
    }
    if (fromTimestamp < oldestOpenSeconds) return

    toBlock = fromBlock - 1n
  }
}

/** A stored Safe nonce as a bigint, or `undefined` when unreadable. */
function toNonce(value: unknown): bigint | undefined {
  if (
    typeof value !== 'bigint' &&
    typeof value !== 'number' &&
    typeof value !== 'string'
  )
    return undefined
  try {
    return BigInt(value)
  } catch {
    return undefined
  }
}

/** Epoch milliseconds of a stored row timestamp, or `undefined` when unreadable. */
function toEpochMs(value: unknown): number | undefined {
  if (
    !(value instanceof Date) &&
    typeof value !== 'number' &&
    typeof value !== 'string'
  )
    return undefined
  const ms = new Date(value).getTime()
  return Number.isNaN(ms) ? undefined : ms
}

/**
 * Decodes a Safe execution log with each layout in turn. Returns `undefined`
 * when none fits.
 */
function decodeExecutionLog(
  log: SafeLog,
  abis: readonly SafeEventsAbi[]
): { safeTxHash: Hex; isSuccess: boolean } | undefined {
  for (const abi of abis) {
    try {
      const decoded = decodeEventLog({
        abi,
        data: log.data,
        topics: log.topics,
      })
      return {
        safeTxHash: (decoded.args as { txHash: Hex }).txHash,
        isSuccess: decoded.eventName === 'ExecutionSuccess',
      }
    } catch {
      // Try the next layout.
    }
  }
  return undefined
}

/**
 * Back-fills the `pending` row a Safe execution log belongs to.
 *
 * @returns The status written, or `undefined` when no row was changed.
 */
async function backfillFromLog(
  pendingTransactions: Collection<ISafeTxDocument>,
  log: SafeLog,
  networkKey: string,
  chainId: number,
  options: ISweepBOptions,
  result: IReconcileResult
): Promise<'executed' | 'reverted' | undefined> {
  const { enqueueFn, preferredRowIds } = options
  const decoded = decodeExecutionLog(log, options.safeEventsAbis)
  if (!decoded) {
    const topic0 = log.topics[0]
    if (topic0 !== undefined && SAFE_EXECUTION_TOPICS.has(topic0))
      consola.warn(
        `[${networkKey}] Reconcile: could not decode Safe execution log in tx ${log.transactionHash ?? '(pending)'}; skipping it`
      )
    return undefined
  }
  // Skip logs from txs still in the mempool — log.transactionHash is
  // populated only once the log is included in a block.
  if (log.transactionHash === null) return undefined
  const { safeTxHash, isSuccess } = decoded

  // Read the row first so we have access to its calldata for the
  // timelock enqueue below. The status:'pending' filter doubles as the
  // "did we actually back-fill anything?" guard.
  const candidates = await pendingTransactions
    .find({
      safeTxHash: { $eq: safeTxHash },
      network: { $eq: networkKey },
      chainId: { $eq: chainId },
      status: { $eq: 'pending' },
    })
    .toArray()
  const candidate = pickBackfillRow(candidates, preferredRowIds)
  if (!candidate) return undefined

  await pendingTransactions.updateOne(
    { _id: { $eq: candidate._id } },
    {
      $set: {
        status: isSuccess ? 'executed' : 'reverted',
        executionHash: log.transactionHash,
        submittedAt: new Date(),
      },
    }
  )
  if (!isSuccess) {
    result.backfilledReverted++
    consola.error(
      `[${networkKey}] Reconcile: back-filled ${safeTxHash} → reverted (tx ${log.transactionHash})`
    )
    return 'reverted'
  }
  result.backfilledExecuted++
  consola.success(
    `[${networkKey}] Reconcile: back-filled ${safeTxHash} → executed (tx ${log.transactionHash})`
  )
  // Same deferred enqueue as Sweep A: the schedule call ran
  // on-chain but the queue upsert never happened because the script
  // lost the hash at the time of execution.
  await enqueueFn(
    candidate.safeTx.data.data as Hex,
    candidate.safeTx.data.to as Address,
    safeTxHash,
    log.transactionHash,
    chainId,
    networkKey
  )
  return 'executed'
}

/**
 * Compute the on-chain nonce expected from MongoDB state: highest consumed
 * (see {@link NONCE_CONSUMING_STATUSES} — `executed` only; a `reverted` tx
 * rolls back its `nonce++` and does NOT consume the nonce) nonce + 1, plus the
 * count of in-flight (`submitted`) rows. If the chain's actual nonce exceeds
 * this, at least one execution was not recorded in the DB and Sweep B should
 * run. Counting `reverted` here would inflate the expected nonce and mask a
 * real gap in the revert → re-execute → lost-hash case, skipping Sweep B's
 * back-fill. Also returns that consumed head (highest executed nonce + 1),
 * which bounds the nonces Sweep B can still back-fill.
 */
async function computeExpectedNonce(
  pendingTransactions: Collection<ISafeTxDocument>,
  networkKey: string,
  chainId: number,
  safeAddress: Address
): Promise<{ consumedHead: bigint; expectedNonce: bigint }> {
  const [highestConsumed] = await pendingTransactions
    .find({
      network: { $eq: networkKey },
      chainId: { $eq: chainId },
      safeAddress: { $eq: safeAddress },
      status: { $in: [...NONCE_CONSUMING_STATUSES] },
    })
    .sort({ 'safeTx.data.nonce': -1 })
    .limit(1)
    .toArray()

  const maxConsumed =
    highestConsumed !== undefined
      ? BigInt(highestConsumed.safeTx.data.nonce)
      : -1n

  const remainingSubmitted = await pendingTransactions.countDocuments({
    network: { $eq: networkKey },
    chainId: { $eq: chainId },
    safeAddress: { $eq: safeAddress },
    status: { $eq: 'submitted' },
  })

  const consumedHead = maxConsumed >= 0n ? maxConsumed + 1n : 0n
  return {
    consumedHead,
    expectedNonce: consumedHead + BigInt(remainingSubmitted),
  }
}

/**
 * Distinguish "tx is not on-chain" from "RPC failed to answer". viem throws
 * `TransactionReceiptNotFoundError` only when the node confirms the hash is
 * unknown; any other error means the lookup itself failed and the row's
 * true state is still unknown.
 */
async function safeGetReceiptStatus(
  publicClient: PublicClient,
  hash: Hex
): Promise<'success' | 'reverted' | 'missing' | 'rpc_error'> {
  try {
    const receipt = await publicClient.getTransactionReceipt({ hash })
    return receipt.status
  } catch (err: unknown) {
    if (err instanceof TransactionReceiptNotFoundError) return 'missing'
    return 'rpc_error'
  }
}
