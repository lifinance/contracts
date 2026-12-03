/**
 * Audit — and optionally repair — the priority order of the `RpcEndpoints` collection.
 *
 * Reports which endpoint each chain currently resolves to, whether it carries provider
 * credentials, and (with `--probe`, implied by `--apply`) whether it actually answers.
 * `--apply` rewrites priorities where the chain resolves to the wrong primary, ranking a
 * reachable endpoint above an unreachable one and, among reachable endpoints, a credentialed one
 * above an uncredentialed one. Fallback order is reported but not rewritten.
 *
 * Hosts are printed without their path or query string: an RPC URL routinely carries an API key.
 */
import '../utils/loadEnv'
import { defineCommand } from 'citty'
import { consola } from 'consola'
import { MongoClient } from 'mongodb'

import { mongoEq } from '../deploy/shared/mongo-log-utils'
import { mapWithConcurrency } from '../utils/mapWithConcurrency'

import { probeEndpoint } from './probeEndpoint'
import {
  hasApiCredentials,
  hostOf,
  normalizeRpcUrlForNetwork,
  repairOrder,
  selectEndpoints,
  type IRpcEndpoint,
} from './rpcEndpoints'
import { runMain } from '../deploy/safe/cli-flags'

interface IChainAudit {
  chainName: string
  /** The stored `rpcs` array, so a repair can address entries by their position in it. */
  rpcs: IRpcEndpoint[]
  ordered: IRpcEndpoint[]
  repaired: IRpcEndpoint[]
  needsRepair: boolean
}

/** Endpoints that answered the probe, keyed by {@link reachabilityKey}. */
type ReachableEndpoints = Set<string> | undefined

const PROBE_CONCURRENCY = 6

/**
 * A stored URL alone does not identify what was probed: the URL a chain's JSON-RPC traffic goes to
 * is network-dependent, so two chains sharing a stored URL can have different probe results. The
 * chain name keeps one chain's verdict from being read as another's.
 */
function reachabilityKey(chainName: string, storedUrl: string): string {
  return `${chainName}\u0000${storedUrl}`
}

function auditChain(
  chainName: string,
  rpcs: IRpcEndpoint[],
  environment: string,
  reachable: ReachableEndpoints
): IChainAudit {
  const ordered = selectEndpoints(rpcs, environment)
  const repaired = repairOrder(
    ordered,
    reachable
      ? (url) => reachable.has(reachabilityKey(chainName, url))
      : undefined
  )
  return {
    chainName,
    rpcs,
    ordered,
    repaired,
    // Only the primary is worth a write. Reachability is momentary and stored priority is durable
    // config, so ranking the whole list on a probe makes every run disagree with the last about
    // which flaky fallback goes where — churn that never settles. A misordered fallback costs one
    // failed request at runtime; the fallback transport moves past it.
    needsRepair: ordered[0]?.url !== repaired[0]?.url,
  }
}

/** A stored endpoint together with the URL its network's JSON-RPC traffic actually goes to. */
interface IProbeTarget {
  chainName: string
  storedUrl: string
  probeUrl: string
}

/**
 * Probe every distinct endpoint once, regardless of how many chains list it.
 *
 * Probing the stored URL is not the same as probing the endpoint: Tron stores the TronGrid root,
 * which answers JSON-RPC only under `/jsonrpc`. Reachability is decided on the URL callers will
 * really use, and reported back under the chain and stored URL the rest of the audit keys on.
 */
async function probeAll(targets: IProbeTarget[]): Promise<Set<string>> {
  const keysByProbeUrl = new Map<string, string[]>()
  for (const { chainName, storedUrl, probeUrl } of targets) {
    const keys = keysByProbeUrl.get(probeUrl)
    if (keys) keys.push(reachabilityKey(chainName, storedUrl))
    else keysByProbeUrl.set(probeUrl, [reachabilityKey(chainName, storedUrl)])
  }

  const distinct = [...keysByProbeUrl.keys()]
  consola.info(`Probing ${distinct.length} distinct endpoint(s)...`)
  const results = await mapWithConcurrency(
    distinct,
    PROBE_CONCURRENCY,
    async (probeUrl) => ({ probeUrl, ok: await probeEndpoint(probeUrl) })
  )
  return new Set(
    results
      .filter((result) => result.ok)
      .flatMap((result) => keysByProbeUrl.get(result.probeUrl) ?? [])
  )
}

function printChain(audit: IChainAudit, reachable: ReachableEndpoints) {
  const { chainName, ordered, repaired, needsRepair } = audit
  const marker = needsRepair ? '✗' : '✓'
  consola.log(`${marker} ${chainName}`)
  ordered.forEach((endpoint, index) => {
    const role = index === 0 ? 'primary ' : `fallback${index}`
    const keyed = hasApiCredentials(endpoint.url) ? 'keyed ' : 'NO KEY'
    const health = !reachable
      ? ''
      : reachable.has(reachabilityKey(chainName, endpoint.url))
        ? ' up  '
        : ' DOWN'
    consola.log(
      `    ${role} p=${String(endpoint.priority).padStart(
        4
      )} ${keyed}${health} ${hostOf(endpoint.url)}`
    )
  })
  if (needsRepair)
    consola.log(
      `    -> would become: ${repaired
        .map((endpoint) => hostOf(endpoint.url))
        .join(' , ')}`
    )
}

const main = defineCommand({
  meta: {
    name: 'audit-rpc-priorities',
    description:
      'Report (and optionally repair) RPC endpoint priority order per network',
  },
  args: {
    environment: {
      type: 'string',
      description: 'Environment to audit (default is production)',
      required: false,
      default: 'production',
    },
    network: {
      type: 'string',
      description: 'Audit a single network instead of all of them',
      required: false,
    },
    apply: {
      type: 'boolean',
      description:
        'Write the repaired priorities back to MongoDB (implies --probe)',
      required: false,
      default: false,
    },
    probe: {
      type: 'boolean',
      description:
        'Check each endpoint answers eth_chainId and eth_getCode from here before ranking it',
      required: false,
      default: false,
    },
  },
  async run({ args }) {
    const MONGODB_URI = process.env.MONGODB_URI
    if (!MONGODB_URI) {
      consola.error('MONGODB_URI is not defined in the environment')
      process.exit(1)
    }

    const client = new MongoClient(MONGODB_URI)
    try {
      await client.connect()
      const collection = client
        .db('blockchain-configs')
        .collection('RpcEndpoints')

      const filter = args.network ? { chainName: mongoEq(args.network) } : {}
      const docs = await collection.find(filter).toArray()
      const usable = docs.filter(
        (doc) => doc?.chainName && Array.isArray(doc?.rpcs)
      )

      // --apply always probes: a credentialed endpoint can be expired or gone, and ranking one
      // above a chain's only working public endpoint takes that chain down.
      const reachable =
        args.apply || args.probe
          ? await probeAll(
              usable.flatMap((doc) =>
                selectEndpoints(
                  doc.rpcs as IRpcEndpoint[],
                  args.environment
                ).map((endpoint) => ({
                  chainName: doc.chainName as string,
                  storedUrl: endpoint.url,
                  probeUrl: normalizeRpcUrlForNetwork(
                    doc.chainName as string,
                    endpoint.url
                  ),
                }))
              )
            )
          : undefined

      const audits = usable
        .map((doc) =>
          auditChain(
            doc.chainName,
            doc.rpcs as IRpcEndpoint[],
            args.environment,
            reachable
          )
        )
        .filter((audit) => audit.ordered.length > 0)
        .sort((a, b) => a.chainName.localeCompare(b.chainName))

      for (const audit of audits) printChain(audit, reachable)

      const broken = audits.filter((audit) => audit.needsRepair)
      consola.info(
        `${audits.length} network(s) audited [${args.environment}], ${broken.length} resolving to the wrong primary`
      )
      if (reachable) {
        const stranded = audits.filter(
          (audit) =>
            audit.repaired.length > 0 &&
            !audit.repaired.some((endpoint) =>
              reachable.has(reachabilityKey(audit.chainName, endpoint.url))
            )
        )
        if (stranded.length)
          consola.warn(
            `${
              stranded.length
            } network(s) have no reachable endpoint at all: ${stranded
              .map((audit) => audit.chainName)
              .join(', ')}`
          )
      }

      if (!broken.length) return
      if (!args.apply) {
        consola.info(
          'Dry run — re-run with --apply to write the repaired order'
        )
        return
      }

      for (const audit of broken) {
        // Lift the correct primary above the rest and touch nothing else. Writing the whole
        // repaired ranking would persist probe-derived fallback order over the operator's, on a
        // signal too momentary to justify it.
        //
        // Addressed by position in the stored array rather than by URL: a chain can list the same
        // URL twice under different keys, and a URL-keyed write hits both.
        const newPrimary = audit.repaired[0]
        const storedIndex = newPrimary ? audit.rpcs.indexOf(newPrimary) : -1
        if (storedIndex === -1) continue
        const highestPriority = Math.max(
          ...audit.rpcs.map((endpoint) => endpoint.priority ?? 0)
        )
        const update: Record<string, unknown> = {
          lastUpdated: new Date(),
          [`rpcs.${storedIndex}.priority`]: highestPriority + 1,
        }
        await collection.updateOne(
          { chainName: mongoEq(audit.chainName) },
          { $set: update }
        )
        consola.success(
          `${audit.chainName}: primary is now ${hostOf(
            audit.repaired[0]?.url ?? ''
          )}`
        )
      }
    } catch (error) {
      consola.error('MongoDB operation failed:', error)
      process.exit(1)
    } finally {
      await client.close()
    }
  },
})

runMain(main)
