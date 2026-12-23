/**
 * Tests for the local-fork fallback of gate I's in-order simulation.
 *
 * No anvil and no endpoint is reached: the fork, its head and its simulation
 * are stubbed, and the readiness loop runs against a fake child process.
 */
import { EventEmitter } from 'node:events'
import { request as httpRequest } from 'node:http'
import type { ChildProcess } from 'node:child_process'

import {
  afterEach,
  beforeEach,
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
  startRelay,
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
const RELAY = 'http://127.0.0.1:9000'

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
  it('pins the fork of the relay to the block on a local port', () => {
    expect(anvilArgs(RELAY, 123n, 8555)).toEqual([
      '--host',
      '127.0.0.1',
      '--port',
      '8555',
      '--fork-url',
      RELAY,
      '--fork-block-number',
      '123',
      '--no-storage-caching',
      '--quiet',
    ])
  })
})

describe('startRelay', () => {
  const realFetch = globalThis.fetch
  let relayed: { url: string; init: RequestInit | undefined }[] = []

  beforeEach(() => {
    relayed = []
  })
  afterEach(() => {
    globalThis.fetch = realFetch
  })

  const stubFetch = (answer: () => Promise<Response>): void => {
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      relayed.push({ url, init })
      return answer()
    }) as typeof fetch
  }

  // Through node:http rather than fetch, which the case stubs for the relay.
  const post = (url: string, body: string): Promise<[number, string]> =>
    new Promise((resolve, reject) => {
      const request = httpRequest(url, { method: 'POST' }, (response) => {
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer) => chunks.push(chunk))
        response.on('end', () =>
          resolve([
            response.statusCode ?? 0,
            Buffer.concat(chunks).toString('utf8'),
          ])
        )
      })
      request.on('error', reject)
      request.end(body)
    })

  it('relays a request to the endpoint with its credentials as a header', async () => {
    stubFetch(async () =>
      Response.json({ jsonrpc: '2.0', id: 1, result: '0x8f' })
    )
    const relay = await startRelay('https://user:pass@rpc.example.org/x')

    try {
      expect(relay.url).toStartWith('http://127.0.0.1:')
      const [status, body] = await post(relay.url, '{"id":1}')

      expect(status).toBe(200)
      expect(JSON.parse(body).result).toBe('0x8f')
      expect(relayed).toHaveLength(1)
      expect(relayed[0]?.url).toBe('https://rpc.example.org/x')
      expect(relayed[0]?.init?.body).toBe('{"id":1}')
      expect(relayed[0]?.init?.headers).toMatchObject({
        Authorization: `Basic ${Buffer.from('user:pass').toString('base64')}`,
      })
    } finally {
      relay.stop()
    }
  })

  it('relays nothing to a request without its random path', async () => {
    stubFetch(async () => Response.json({ result: '0x8f' }))
    const relay = await startRelay(KEYED)

    try {
      const { origin } = new URL(relay.url)
      expect(new URL(relay.url).pathname).toMatch(/^\/[0-9a-f]{32}$/u)
      expect(await post(`${origin}/`, '{}')).toEqual([404, ''])
      expect(relayed).toEqual([])
    } finally {
      relay.stop()
    }
  })

  it('answers a bare 502 when the endpoint cannot be reached', async () => {
    stubFetch(async () => {
      throw new Error(`could not reach ${KEYED}`)
    })
    const relay = await startRelay(KEYED)

    try {
      expect(await post(relay.url, '{}')).toEqual([502, ''])
    } finally {
      relay.stop()
    }
  })

  it('refuses credentials over cleartext http before listening', async () => {
    let message = ''
    try {
      await startRelay('http://user:pass@rpc.example.org/x')
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }

    expect(message).toContain('use https')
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
  ): IAnvilLauncher & {
    launched: (readonly string[])[]
    relayStopped: () => boolean
  } => {
    const launched: (readonly string[])[] = []
    let relayStopped = false
    return {
      launched,
      relayStopped: () => relayStopped,
      relay: async () => ({
        url: RELAY,
        stop: () => {
          relayStopped = true
        },
      }),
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
    expect(anvil.launched).toEqual([anvilArgs(RELAY, 7n, 8555)])
    expect(child.killed).toBe(false)
    expect(anvil.relayStopped()).toBe(false)
    fork.stop()
    expect(child.killed).toBe(true)
    expect(anvil.relayStopped()).toBe(true)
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
    expect(anvil.relayStopped()).toBe(true)
  })

  it('reports a fork that exits while its probe answers', async () => {
    const child = fakeChild()
    const anvil = launcher(child, {
      answers: async () => {
        child.emit('exit', 1, null)
        return true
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

describe('startAnvilFork without a port', () => {
  it('closes the relay when no port can be reserved for anvil', async () => {
    let relayStopped = false
    let message = ''
    try {
      await startAnvilFork(OTHER, 7n, {
        relay: async () => ({
          url: RELAY,
          stop: () => {
            relayStopped = true
          },
        }),
        freePort: async () => {
          throw new Error('no local port could be reserved for anvil')
        },
        launch: () => {
          throw new Error('anvil must not be launched without a port')
        },
        answers: async () => false,
        readyTimeoutMs: 0,
      })
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }

    expect(message).toBe('no local port could be reserved for anvil')
    expect(relayStopped).toBe(true)
  })
})
