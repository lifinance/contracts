/**
 * Tests for the local-fork fallback of gate I's in-order simulation.
 *
 * No anvil and no endpoint is reached: the fork, its head and its simulation
 * are stubbed, and the readiness loop runs against a fake child process.
 */
import { EventEmitter } from 'node:events'
import type { ChildProcess } from 'node:child_process'

import {
  describe,
  expect,
  it,
  // eslint-disable-next-line import/no-unresolved
} from 'bun:test'
import type { Address, Hex } from 'viem'

import type { TInOrderSimulation } from './executability-collector'
import {
  anvilArgs,
  createLocalForkInOrder,
  startAnvilFork,
  type IAnvilLauncher,
  type ILocalForkDeps,
} from './local-fork-simulator'

const TIMELOCK = '0x4444444444444444444444444444444444444444' as Address
const DIAMOND = '0x3333333333333333333333333333333333333333' as Address
const CALLS = [
  { from: TIMELOCK, to: DIAMOND, data: '0x01' as Hex },
  { from: TIMELOCK, to: DIAMOND, data: '0x02' as Hex },
]
const KEYED = 'https://rpc.example.org/v1/secret-api-key'
const OTHER = 'https://other.example.org/rpc'

const succeeded: TInOrderSimulation = {
  kind: 'simulated',
  outcomes: [{ outcome: 'succeeded' }, { outcome: 'succeeded' }],
}
const revertsSecond: TInOrderSimulation = {
  kind: 'simulated',
  outcomes: [
    { outcome: 'succeeded' },
    { outcome: 'reverted', revertReason: 'revert data 0xdeadbeef' },
  ],
}

const deps = (
  overrides: Partial<ILocalForkDeps> = {}
): ILocalForkDeps & { started: [string, bigint][]; stopped: string[] } => {
  const started: [string, bigint][] = []
  const stopped: string[] = []
  return {
    started,
    stopped,
    headOf: async () => 100n,
    startFork: async (endpointUrl, blockNumber) => {
      started.push([endpointUrl, blockNumber])
      return {
        url: `fork-of:${endpointUrl}`,
        stop: () => stopped.push(endpointUrl),
      }
    },
    simulate: async () => succeeded,
    ...overrides,
  }
}

describe('createLocalForkInOrder', () => {
  it('forks no Tron network', () => {
    expect(
      createLocalForkInOrder(
        { network: 'tron', isZkEVM: false, endpointUrls: [KEYED] },
        deps()
      )
    ).toBeUndefined()
  })

  it('forks no zkEVM network', () => {
    expect(
      createLocalForkInOrder(
        { network: 'zksync', isZkEVM: true, endpointUrls: [KEYED] },
        deps()
      )
    ).toBeUndefined()
  })

  it('forks nothing without endpoints', () => {
    expect(
      createLocalForkInOrder(
        { network: 'monad', isZkEVM: false, endpointUrls: [] },
        deps()
      )
    ).toBeUndefined()
  })

  it('starts one fork per endpoint at its own head, and stops each', async () => {
    const stub = deps({
      headOf: async (url) => (url === KEYED ? 100n : 99n),
    })
    const simulate = createLocalForkInOrder(
      { network: 'monad', isZkEVM: false, endpointUrls: [KEYED, OTHER] },
      stub
    )

    expect(await simulate?.(CALLS)).toEqual(succeeded)
    expect(stub.started).toEqual([
      [KEYED, 100n],
      [OTHER, 99n],
    ])
    expect(stub.stopped.sort()).toEqual([KEYED, OTHER].sort())
  })

  it('takes a revert from any fork over another fork’s success', async () => {
    const simulate = createLocalForkInOrder(
      { network: 'injective', isZkEVM: false, endpointUrls: [KEYED, OTHER] },
      deps({
        simulate: async (forkUrl) =>
          forkUrl === `fork-of:${OTHER}` ? revertsSecond : succeeded,
      })
    )

    const result = await simulate?.(CALLS)

    expect(
      result?.kind === 'simulated' ? result.outcomes[1]?.outcome : undefined
    ).toBe('reverted')
  })

  it('answers from the forks that started when another did not', async () => {
    const simulate = createLocalForkInOrder(
      { network: 'monad', isZkEVM: false, endpointUrls: [KEYED, OTHER] },
      deps({
        startFork: async (endpointUrl) => {
          if (endpointUrl === KEYED) throw new Error('anvil exited (code 1)')
          return { url: 'fork', stop: () => undefined }
        },
      })
    )

    expect((await simulate?.(CALLS))?.kind).toBe('simulated')
  })

  it('leaves the batch unsimulated, redacted, when no fork starts', async () => {
    const stub = deps({
      startFork: async (endpointUrl) => {
        throw new Error(`could not fork ${endpointUrl}`)
      },
    })
    const simulate = createLocalForkInOrder(
      { network: 'monad', isZkEVM: false, endpointUrls: [KEYED] },
      stub
    )

    const result = await simulate?.(CALLS)

    expect(result?.kind).toBe('unavailable')
    const reason = result?.kind === 'unavailable' ? result.reason : ''
    expect(reason).toStartWith('local anvil fork: could not fork')
    expect(reason).not.toContain('secret-api-key')
    expect(stub.stopped).toEqual([])
  })

  it('stops a fork whose simulation failed', async () => {
    const stub = deps({
      simulate: async () => {
        throw new Error(`timed out talking to ${KEYED}`)
      },
    })
    const simulate = createLocalForkInOrder(
      { network: 'monad', isZkEVM: false, endpointUrls: [KEYED] },
      stub
    )

    const result = await simulate?.(CALLS)

    expect(result?.kind === 'unavailable' ? result.reason : '').not.toContain(
      'secret-api-key'
    )
    expect(stub.stopped).toEqual([KEYED])
  })

  it('carries a fork’s own unavailable answer through', async () => {
    const simulate = createLocalForkInOrder(
      { network: 'monad', isZkEVM: false, endpointUrls: [KEYED] },
      deps({
        simulate: async () => ({
          kind: 'unavailable',
          reason: 'eth_simulateV1 call 1 failed without revert data',
        }),
      })
    )

    expect(await simulate?.(CALLS)).toEqual({
      kind: 'unavailable',
      reason:
        'local anvil fork: eth_simulateV1 call 1 failed without revert data',
    })
  })
})

describe('anvilArgs', () => {
  it('pins the fork to the endpoint and block on a local port', () => {
    expect(anvilArgs(OTHER, 123n, 8555)).toEqual([
      '--host',
      '127.0.0.1',
      '--port',
      '8555',
      '--fork-url',
      OTHER,
      '--fork-block-number',
      '123',
      '--no-storage-caching',
      '--quiet',
    ])
  })

  it('moves URL credentials into a header', () => {
    const args = anvilArgs('https://user:pass@rpc.example.org/x', 1n, 1)

    expect(args).toContain('https://rpc.example.org/x')
    expect(args.join(' ')).not.toContain('user:pass@')
    expect(args.slice(-2)).toEqual([
      '--fork-header',
      `Authorization: Basic ${Buffer.from('user:pass').toString('base64')}`,
    ])
  })
})

describe('startAnvilFork', () => {
  const fakeChild = (): ChildProcess & { killed: boolean } => {
    const child = new EventEmitter() as ChildProcess & { killed: boolean }
    child.killed = false
    child.kill = () => {
      child.killed = true
      return true
    }
    return child
  }

  const launcher = (
    child: ChildProcess,
    overrides: Partial<IAnvilLauncher> = {}
  ): IAnvilLauncher & { launched: (readonly string[])[] } => {
    const launched: (readonly string[])[] = []
    return {
      launched,
      freePort: async () => 8555,
      launch: (args) => {
        launched.push(args)
        return child
      },
      answers: async () => true,
      readyTimeoutMs: 1000,
      ...overrides,
    }
  }

  const failure = async (promise: Promise<unknown>): Promise<string> => {
    try {
      await promise
    } catch (error) {
      return error instanceof Error ? error.message : String(error)
    }
    throw new Error('expected a rejection')
  }

  it('returns the fork once it answers, and stops it on demand', async () => {
    const child = fakeChild()
    const anvil = launcher(child)

    const fork = await startAnvilFork(OTHER, 7n, anvil)

    expect(fork.url).toBe('http://127.0.0.1:8555')
    expect(anvil.launched).toEqual([anvilArgs(OTHER, 7n, 8555)])
    expect(child.killed).toBe(false)
    fork.stop()
    expect(child.killed).toBe(true)
  })

  it('polls until the fork answers', async () => {
    let probes = 0
    const fork = await startAnvilFork(
      OTHER,
      7n,
      launcher(fakeChild(), { answers: async () => ++probes > 1 })
    )

    expect(probes).toBe(2)
    fork.stop()
  })

  it('reports a fork that exits before it answers, and stops it', async () => {
    const child = fakeChild()
    const anvil = launcher(child, {
      answers: async () => {
        child.emit('exit', 1, null)
        return false
      },
    })

    expect(await failure(startAnvilFork(OTHER, 7n, anvil))).toBe(
      'anvil exited (code 1) before it answered'
    )
    expect(child.killed).toBe(true)
  })

  it('reports a fork stopped by a signal', async () => {
    const child = fakeChild()
    const anvil = launcher(child, {
      answers: async () => {
        child.emit('exit', null, 'SIGKILL')
        return false
      },
    })

    expect(await failure(startAnvilFork(OTHER, 7n, anvil))).toBe(
      'anvil exited (SIGKILL) before it answered'
    )
  })

  it('reports anvil that cannot be started', async () => {
    const child = fakeChild()
    const anvil = launcher(child, {
      answers: async () => {
        child.emit('error', new Error('spawn anvil ENOENT'))
        return false
      },
    })

    expect(await failure(startAnvilFork(OTHER, 7n, anvil))).toBe(
      'anvil could not be started: spawn anvil ENOENT'
    )
  })

  it('gives up on a fork that does not answer in time, and stops it', async () => {
    const child = fakeChild()
    const anvil = launcher(child, {
      answers: async () => false,
      readyTimeoutMs: 0,
    })

    expect(await failure(startAnvilFork(OTHER, 7n, anvil))).toBe(
      'anvil did not answer within 0 seconds'
    )
    expect(child.killed).toBe(true)
  })
})
