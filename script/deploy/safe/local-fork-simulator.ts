/**
 * Runs a `scheduleBatch` in order on a local anvil fork of each endpoint, for
 * gate I on a chain whose endpoints do not answer `eth_simulateV1`. Import it
 * where the executability reader is wired; the reader asks it only after every
 * endpoint failed to simulate the batch itself.
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'

import { isTronNetworkKey } from '@lifi/tron-devkit'
import { createPublicClient, http } from 'viem'

import { sleep } from '../../utils/delay'
import { redactUrls } from '../../utils/redactUrls'
import { getTransportConfigFromRpcUrl } from '../../utils/viemScriptHelpers'

import {
  mergeInOrder,
  simulateOn,
  type TInOrderSimulation,
  type TSimulateInOrder,
} from './executability-collector'
import { getSignTimeTransportConfig } from './sign-time-transport'
import { freshChildEnv } from './spawn-env'

/** How long a fork has to answer after anvil starts. */
const FORK_READY_TIMEOUT_MS = 30_000 // 30 seconds
/** Between readiness probes of a starting fork. */
const FORK_READY_POLL_MS = 250 // 250 milliseconds
/**
 * The in-order simulation on a fork. Generous, because the fork fetches every
 * account and slot the batch touches from the remote endpoint on first use.
 */
const FORK_SIMULATION_TIMEOUT_MS = 120_000 // 2 minutes

const LOCALHOST = '127.0.0.1'

/** A running fork. */
export interface ILocalFork {
  url: string
  stop: () => void
}

/** What a fork-backed simulation needs from outside this process. */
export interface ILocalForkDeps {
  /** The endpoint's head, which its fork is pinned to. */
  headOf: (endpointUrl: string) => Promise<bigint>
  /** Starts a fork of one endpoint at one block, once it answers. */
  startFork: (endpointUrl: string, blockNumber: bigint) => Promise<ILocalFork>
  /** The in-order simulation, run against a fork's own URL. */
  simulate: TSimulateInFork
}

type TSimulateInFork = (
  forkUrl: string,
  calls: Parameters<TSimulateInOrder>[0]
) => Promise<TInOrderSimulation>

/** What starting one anvil process needs, so the readiness logic runs without one. */
export interface IAnvilLauncher {
  freePort: () => Promise<number>
  /** Starts anvil with these arguments and its output discarded. */
  launch: (args: readonly string[]) => ChildProcess
  /** Whether the fork at this URL answers yet. */
  answers: (forkUrl: string) => Promise<boolean>
  readyTimeoutMs: number
}

/**
 * The anvil command line for a fork of one endpoint.
 *
 * Credentials embedded in the URL travel as a header rather than in the URL,
 * the same split every viem transport here makes.
 *
 * @param endpointUrl - The endpoint to fork.
 * @param blockNumber - The block the fork is pinned to.
 * @param port - The local port the fork listens on.
 * @returns The arguments to pass to anvil.
 * @throws When the URL carries credentials over cleartext http.
 */
export const anvilArgs = (
  endpointUrl: string,
  blockNumber: bigint,
  port: number
): string[] => {
  const { url, fetchOptions } = getTransportConfigFromRpcUrl(endpointUrl)
  return [
    '--host',
    LOCALHOST,
    '--port',
    String(port),
    '--fork-url',
    url,
    '--fork-block-number',
    blockNumber.toString(),
    // Every read goes to the endpoint, so no forked state is left on disk.
    '--no-storage-caching',
    '--quiet',
    ...Object.entries(fetchOptions?.headers ?? {}).flatMap(([name, value]) => [
      '--fork-header',
      `${name}: ${value}`,
    ]),
  ]
}

/**
 * Starts one anvil fork and waits until it answers.
 *
 * A fork that exits or does not answer in time is stopped and reported as a
 * failure; its process is also stopped if this one exits first.
 *
 * @param endpointUrl - The endpoint to fork.
 * @param blockNumber - The block the fork is pinned to.
 * @param launcher - How anvil is started and probed.
 * @returns The running fork.
 * @throws When anvil cannot start, exits, or does not answer in time.
 */
export const startAnvilFork = async (
  endpointUrl: string,
  blockNumber: bigint,
  launcher: IAnvilLauncher = anvilLauncher
): Promise<ILocalFork> => {
  const port = await launcher.freePort()
  const url = `http://${LOCALHOST}:${port}`
  const child = launcher.launch(anvilArgs(endpointUrl, blockNumber, port))

  let exited: string | undefined
  child.once('error', (error) => {
    exited = `anvil could not be started: ${error.message}`
  })
  child.once('exit', (code, signal) => {
    exited = `anvil exited (${signal ?? `code ${code}`}) before it answered`
  })
  const kill = (): void => {
    child.kill()
  }
  process.once('exit', kill)
  const stop = (): void => {
    process.removeListener('exit', kill)
    kill()
  }

  const deadline = Date.now() + launcher.readyTimeoutMs
  while (exited === undefined && Date.now() < deadline) {
    if (await launcher.answers(url)) return { url, stop }
    await sleep(FORK_READY_POLL_MS)
  }

  stop()
  throw new Error(
    exited ??
      `anvil did not answer within ${launcher.readyTimeoutMs / 1000} seconds`
  )
}

const anvilLauncher: IAnvilLauncher = {
  freePort: () =>
    new Promise((resolve, reject) => {
      const server = createServer()
      server.once('error', reject)
      server.listen(0, LOCALHOST, () => {
        const address = server.address()
        server.close(() =>
          typeof address === 'object' && address !== null
            ? resolve(address.port)
            : reject(new Error('no local port could be reserved for anvil'))
        )
      })
    }),
  // Nothing of this process's environment is handed on, and the working
  // directory holds no env file or foundry.toml for anvil to pick up.
  launch: (args) =>
    spawn('anvil', args, {
      stdio: 'ignore',
      env: freshChildEnv(),
      cwd: tmpdir(),
    }),
  answers: async (forkUrl) => {
    try {
      await createPublicClient({
        transport: http(forkUrl, { retryCount: 0 }),
      }).getChainId()
      return true
    } catch {
      return false
    }
  },
  readyTimeoutMs: FORK_READY_TIMEOUT_MS,
}

const anvilForkDeps: ILocalForkDeps = {
  headOf: async (endpointUrl) => {
    const { url, fetchOptions, retryCount, retryDelay } =
      getSignTimeTransportConfig(endpointUrl)
    return createPublicClient({
      transport: http(url, {
        ...(fetchOptions ? { fetchOptions } : {}),
        retryCount,
        retryDelay,
      }),
    }).getBlockNumber()
  },
  startFork: (endpointUrl, blockNumber) =>
    startAnvilFork(endpointUrl, blockNumber),
  simulate: (forkUrl, calls) =>
    simulateOn(
      createPublicClient({
        transport: http(forkUrl, {
          retryCount: 0,
          timeout: FORK_SIMULATION_TIMEOUT_MS,
        }),
      }),
      calls
    ),
}

/**
 * One endpoint's fork, simulated and stopped.
 *
 * @returns The fork's answer, or why it gave none, redacted.
 */
const simulateOnFork = async (
  endpointUrl: string,
  calls: Parameters<TSimulateInOrder>[0],
  deps: ILocalForkDeps
): Promise<TInOrderSimulation> => {
  let fork: ILocalFork | undefined
  try {
    fork = await deps.startFork(endpointUrl, await deps.headOf(endpointUrl))
    return await deps.simulate(fork.url, calls)
  } catch (error) {
    return {
      kind: 'unavailable',
      reason: redactUrls(
        error instanceof Error ? error.message : String(error)
      ),
    }
  } finally {
    fork?.stop()
  }
}

/**
 * The local-fork fallback for one network's endpoints, or none where forking
 * does not apply.
 *
 * One anvil per endpoint, never one anvil over several: anvil round-robins
 * across its fork URLs, so one fork would mix the endpoints' state. Each is
 * pinned to its own endpoint's head, the state that endpoint's isolated
 * `eth_call` just read. A revert from any fork wins, as it does across the
 * endpoints themselves.
 *
 * Tron has no anvil fork, and anvil does not run zkEVM bytecode, so neither
 * gets one: their batches stay as unsimulated in order as before.
 *
 * @param target - The network, whether it is a zkEVM, and its endpoints.
 * @param deps - How forks are started and simulated against.
 * @returns The fallback, or `undefined` when the network cannot be forked.
 */
export const createLocalForkInOrder = (
  target: {
    network: string
    isZkEVM: boolean
    endpointUrls: readonly string[]
  },
  deps: ILocalForkDeps = anvilForkDeps
): TSimulateInOrder | undefined => {
  if (
    isTronNetworkKey(target.network) ||
    target.isZkEVM ||
    target.endpointUrls.length === 0
  )
    return undefined

  return async (calls) => {
    const answers = await Promise.all(
      target.endpointUrls.map((endpointUrl) =>
        simulateOnFork(endpointUrl, calls, deps)
      )
    )
    const merged = mergeInOrder(answers, 'no endpoint could be forked')
    return merged.kind === 'simulated'
      ? merged
      : { kind: 'unavailable', reason: `local anvil fork: ${merged.reason}` }
  }
}
