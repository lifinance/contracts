/**
 * Tests for the endpoint fan-out behind the sign-time quorum check.
 *
 * The grading is `rpc-quorum.ts`'s and is covered there; these pin the part
 * that decides what the grader is given — every endpoint consulted, and a
 * failing one recorded rather than dropped.
 */
import {
  afterEach,
  describe,
  expect,
  it,
  // eslint-disable-next-line import/no-unresolved
} from 'bun:test'

import { rpcQuorumDefiniteReds } from './definite-red-gate'
import { evaluateRpcQuorum, type IProviderObservation } from './rpc-quorum'
import {
  ENDPOINT_READ_BUDGET_MS,
  REORG_RECHECK_DEPTH,
  codeReadLabel,
  collectProviderObservations,
  createCodeReader,
  createPinnedBlock,
  readCodeQuorumPastTipReorgs,
  readQuorumPastTipReorgs,
} from './rpc-quorum-collector'

/** A real 32-byte block hash: the shape a provider actually returns. */
const BLOCK_HASH = `0x${'ab'.repeat(32)}`

const answer = (value: string) => ({
  value,
  blockNumber: 100n,
  blockHash: BLOCK_HASH,
})

/**
 * Asserts a rejection without `expect(...).rejects`, which is not a real
 * Promise and trips `@typescript-eslint/await-thenable`. Same shape as
 * `parked-tasks.test.ts`.
 */
async function expectRejects(
  promise: Promise<unknown>,
  match: RegExp
): Promise<void> {
  let error: Error | undefined
  try {
    await promise
  } catch (caught) {
    error = caught as Error
  }
  expect(error).toBeInstanceOf(Error)
  expect(error?.message ?? '').toMatch(match)
}

describe('collectProviderObservations', () => {
  it('consults every endpoint it is given', async () => {
    const seen: string[] = []
    const observations = await collectProviderObservations(
      ['https://a.example/rpc', 'https://b.example/rpc'],
      async (endpointUrl) => {
        seen.push(endpointUrl)
        return answer('0xcode')
      }
    )

    expect(seen).toHaveLength(2)
    expect(observations).toHaveLength(2)
    expect(observations.every((entry) => entry.outcome === 'ok')).toBe(true)
    expect(evaluateRpcQuorum(observations).reachesQuorum).toBe(true)
  })

  // A dropped endpoint would shrink the denominator, turning "one of two
  // providers failed" into "the only provider agreed".
  it('records a failing endpoint rather than dropping it', async () => {
    const observations = await collectProviderObservations(
      ['https://a.example/rpc', 'https://b.example/rpc'],
      async (endpointUrl) => {
        if (endpointUrl.includes('b.example')) throw new Error('timed out')
        return answer('0xcode')
      }
    )

    expect(observations).toHaveLength(2)
    expect(observations[1]?.outcome).toBe('error')
    expect(evaluateRpcQuorum(observations).reachesQuorum).toBe(false)
  })

  it('a single-endpoint network cannot reach quorum', async () => {
    const observations = await collectProviderObservations(
      ['https://a.example/rpc'],
      async () => answer('0xcode')
    )

    const verdict = evaluateRpcQuorum(observations)
    expect(verdict.reachesQuorum).toBe(false)
    expect(verdict.status).toBe('insufficient-providers')
  })

  it('providers disagreeing on the value do not reach quorum', async () => {
    const observations = await collectProviderObservations(
      ['https://a.example/rpc', 'https://b.example/rpc'],
      async (endpointUrl) =>
        answer(endpointUrl.includes('a.example') ? '0xcode' : '0xother')
    )

    expect(evaluateRpcQuorum(observations).reachesQuorum).toBe(false)
  })

  it('carries the block each answer describes, so answers stay comparable', async () => {
    const observations = await collectProviderObservations(
      ['https://a.example/rpc'],
      async () => answer('0xcode')
    )

    expect(observations[0]?.blockNumber).toBe(100n)
    expect(observations[0]?.blockHash).toBe(BLOCK_HASH)
  })
})

describe('createCodeReader', () => {
  const ADDRESS = '0x1111111111111111111111111111111111111111'
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  /** Records what the transport actually put on the wire. */
  const recordRequests = (): {
    url: string
    authorization: string | null
  }[] => {
    const seen: { url: string; authorization: string | null }[] = []

    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit
    ) => {
      const headers = new Headers(init?.headers ?? {})
      seen.push({
        url: String(input),
        authorization: headers.get('authorization'),
      })

      const body = JSON.parse(String(init?.body ?? '{}')) as {
        method?: string
        id?: number
      }
      const result =
        body.method === 'eth_chainId'
          ? '0x1'
          : body.method === 'eth_getBlockByNumber'
            ? { number: '0x64', hash: BLOCK_HASH }
            : '0xcode'

      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: body.id ?? 1, result }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }) as typeof fetch

    return seen
  }

  // viem's own transport lifts `user:pass@` into a header, but its branch is
  // `if (url.username)`, so a password-only endpoint keeps its credential in
  // the URL and bun's `fetch` sends it with no header: the provider answers
  // 401 and this module records that 401 as its answer.
  it('sends a password-only credential as an Authorization header', async () => {
    const seen = recordRequests()

    const observed = await createCodeReader(
      ADDRESS,
      1
    )('https://:pa%3Ass@auth.example/rpc')

    expect(observed.value).toBe('0xcode')
    expect(seen.length).toBeGreaterThan(0)
    for (const request of seen) {
      expect(request.url).toBe('https://auth.example/rpc')
      expect(request.authorization).toBe(
        `Basic ${Buffer.from(':pa:ss', 'utf8').toString('base64')}`
      )
    }
  })

  // The timeout bounds one attempt, so an endpoint's own retry profile is what
  // decides how long the fan-out can hold the signer. A real 429 response
  // rather than a thrown error, so this drives viem's retry path rather than
  // its transport-failure path — the two have different budgets.
  it('caps the retry budget rather than inheriting the endpoint profile', async () => {
    let attempts = 0
    globalThis.fetch = (async (
      _input: RequestInfo | URL,
      _init?: RequestInit
    ): Promise<Response> => {
      attempts += 1
      return new Response('rate limited', {
        status: 429,
        headers: { 'Content-Type': 'text/plain' },
      })
    }) as typeof fetch

    const started = Date.now()
    await expectRejects(
      createCodeReader(ADDRESS, 1)('https://throttled.example/rpc'),
      /429/
    )

    // One attempt plus one retry. viem's default is 3, TronGrid's profile 8.
    expect(attempts).toBe(2)
    // The retry is spaced to outlast the window that produced the 429, not
    // viem's 150ms default — a retry that fast is decorative against a limiter.
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_500)
  })

  // The budget is the read's, not each round trip's. This reader makes three —
  // `eth_chainId`, `eth_getBlockByNumber`, `eth_getCode` — and a per-attempt
  // timeout bounds each of them separately, so the three multiply and the retry
  // profile multiplies again. Each round trip here fits the budget on its own;
  // only their sum overruns it.
  it('bounds the whole read on one budget, not each round trip', async () => {
    const BUDGET_MS = 300
    const ROUND_TRIP_MS = 120
    let roundTrips = 0

    globalThis.fetch = (async (
      _input: RequestInfo | URL,
      init?: RequestInit
    ): Promise<Response> => {
      roundTrips += 1
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        method?: string
        id?: number
      }
      const result =
        body.method === 'eth_chainId'
          ? '0x1'
          : body.method === 'eth_getBlockByNumber'
            ? { number: '0x64', hash: BLOCK_HASH }
            : '0xcode'

      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, ROUND_TRIP_MS)
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(timer)
          reject(init.signal?.reason)
        })
      })
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: body.id ?? 1, result }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }) as typeof fetch

    const started = Date.now()
    await expectRejects(
      createCodeReader(ADDRESS, 1, BUDGET_MS)('https://plain.example/rpc'),
      /abort|no answer within/i
    )

    expect(roundTrips).toBe(3)
    expect(Date.now() - started).toBeLessThan(3 * ROUND_TRIP_MS)
  })

  // The half of the budget that makes it a bound at all: viem's `shouldRetry`
  // returns false for an `AbortError`, so an endpoint that overruns fails
  // immediately instead of retrying past the budget it just exhausted.
  //
  // The abort is raised here rather than waited for — a 20s test is not a test.
  // Both names are driven, because `AbortSignal.timeout` raises the one viem
  // retries and the difference is invisible in a passing read.
  it.each([
    ['AbortError', 1],
    ['TimeoutError', 2],
  ])('a %s abort costs %i attempt(s)', async (name, expected) => {
    let attempts = 0

    globalThis.fetch = (async (
      _input: RequestInfo | URL,
      _init?: RequestInit
    ): Promise<Response> => {
      attempts += 1
      throw new DOMException('The operation was aborted.', String(name))
    }) as typeof fetch

    await expectRejects(
      createCodeReader(ADDRESS, 1)('https://slow.example/rpc'),
      /abort/i
    )

    expect(attempts).toBe(expected)
  })

  // The budget driven for real against an endpoint that never answers, on a
  // lowered budget because a 20s test is not a test. This is the row that ties
  // the pair above to this file: `AbortSignal.timeout` names its abort
  // `TimeoutError`, and the read would then cost the second attempt.
  it('ends an unanswered read at its budget, without a retry', async () => {
    let attempts = 0

    globalThis.fetch = (async (
      _input: RequestInfo | URL,
      init?: RequestInit
    ): Promise<Response> => {
      attempts += 1
      // Never answers. Rejects only when the read's own budget aborts it,
      // which is the thing under test.
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(init.signal?.reason)
        )
      })
    }) as typeof fetch

    const started = Date.now()
    await expectRejects(
      createCodeReader(ADDRESS, 1, 50)('https://silent.example/rpc'),
      /no answer within 50ms/
    )

    expect(attempts).toBe(1)
    // Bounded by the budget, not by three round trips each carrying it, and
    // not by the retry delay on top.
    expect(Date.now() - started).toBeLessThan(1_000)
  })

  // Pinned by value, not by the symbol. Every other test in this file passes
  // an explicit budget, so the default the fan-out actually runs on is observed
  // nowhere else: it could be raised to ten minutes with the file green.
  it('bounds an endpoint read at twenty seconds by default', () => {
    expect(ENDPOINT_READ_BUDGET_MS).toBe(20_000)
  })

  // The budget is a bound the endpoint cannot extend. viem honours a
  // `Retry-After` header verbatim and its retry wait is only interruptible by
  // the signal `buildRequest` gets — which `createTransport` never supplies —
  // so a transport-level retry lets a throttled endpoint name how long the
  // signer waits. `collectProviderObservations` is a `Promise.all`, so one
  // endpoint answering `Retry-After: 600` would hold the whole fan-out.
  it('does not let a Retry-After header extend the budget', async () => {
    let attempts = 0

    globalThis.fetch = (async (
      _input: RequestInfo | URL,
      _init?: RequestInit
    ): Promise<Response> => {
      attempts += 1
      return new Response('rate limited', {
        status: 429,
        headers: { 'Content-Type': 'text/plain', 'Retry-After': '30' },
      })
    }) as typeof fetch

    const started = Date.now()
    await expectRejects(
      // Below ENDPOINT_RETRY_DELAY_MS, so the retry is refused rather than
      // started: the deadline cannot absorb the wait.
      createCodeReader(ADDRESS, 1, 200)('https://throttled.example/rpc'),
      /429/
    )
    const elapsed = Date.now() - started

    expect(attempts).toBe(1)
    // Not 30s. The header is the endpoint's request, not this read's budget.
    expect(elapsed).toBeLessThan(5_000)
  })

  // The other side of the same rule: with room in the budget the retry is
  // taken, so the guard above is a deadline check and not a disabled retry.
  it('still retries a 429 when the budget can absorb the wait', async () => {
    let attempts = 0

    globalThis.fetch = (async (
      _input: RequestInfo | URL,
      _init?: RequestInit
    ): Promise<Response> => {
      attempts += 1
      return new Response('rate limited', {
        status: 429,
        headers: { 'Content-Type': 'text/plain', 'Retry-After': '30' },
      })
    }) as typeof fetch

    const started = Date.now()
    await expectRejects(
      createCodeReader(ADDRESS, 1, 30_000)('https://throttled.example/rpc'),
      /429/
    )
    const elapsed = Date.now() - started

    expect(attempts).toBe(2)
    // The module's own spacing, not the 30s the endpoint asked for.
    expect(elapsed).toBeGreaterThanOrEqual(1_500)
    expect(elapsed).toBeLessThan(10_000)
  })

  it('leaves a credential-free endpoint unauthenticated', async () => {
    const seen = recordRequests()

    await createCodeReader(ADDRESS, 1)('https://plain.example/rpc')

    expect(seen.length).toBeGreaterThan(0)
    expect(seen.every((request) => request.authorization === null)).toBe(true)
  })

  // Recorded as that endpoint's `error` observation by the collector, which is
  // what keeps it in the denominator instead of silently shrinking it.
  it('refuses to carry credentials over cleartext http', async () => {
    recordRequests()

    await expectRejects(
      createCodeReader(ADDRESS, 1)('http://user:pass@auth.example/rpc'),
      /credentials over http/i
    )
  })

  it('records the cleartext refusal as an error observation', async () => {
    recordRequests()

    const observations = await collectProviderObservations(
      ['https://plain.example/rpc', 'http://user:pass@auth.example/rpc'],
      createCodeReader(ADDRESS, 1)
    )

    expect(observations).toHaveLength(2)
    expect(observations[0]?.outcome).toBe('ok')
    expect(observations[1]?.outcome).toBe('error')
  })
})

describe('createPinnedBlock', () => {
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  /** An endpoint that reports the wrong chain until `healthyAfter` probes have been made. */
  const chainThatRecovers = (healthyAfter: number): (() => number) => {
    let probes = 0
    globalThis.fetch = (async (
      _input: RequestInfo | URL,
      init?: RequestInit
    ) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        method?: string
        id?: number
      }
      if (body.method === 'eth_chainId') probes += 1
      const result =
        body.method === 'eth_chainId'
          ? probes > healthyAfter
            ? '0x1'
            : '0x2'
          : '0x64'
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: body.id ?? 1, result }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }) as typeof fetch
    return () => probes
  }

  it('re-probes after a failed pin instead of replaying the rejection', async () => {
    const probes = chainThatRecovers(1)
    const pinnedBlock = createPinnedBlock(['https://one.example/rpc'], 1)

    await expectRejects(pinnedBlock(), /no endpoint reported a block height/)
    expect(probes()).toBe(1)

    expect(await pinnedBlock()).toBe(100n)
    expect(probes()).toBe(2)
  })

  it('keeps a fulfilled pin rather than probing again', async () => {
    const probes = chainThatRecovers(0)
    const pinnedBlock = createPinnedBlock(['https://one.example/rpc'], 1)

    expect(await pinnedBlock()).toBe(100n)
    expect(await pinnedBlock()).toBe(100n)
    expect(probes()).toBe(1)
  })

  it('pins the given depth behind the lowest head', async () => {
    chainThatRecovers(0)
    expect(await createPinnedBlock(['https://one.example/rpc'], 1, 5n)()).toBe(
      95n
    )
    expect(
      await createPinnedBlock(['https://one.example/rpc'], 1, 500n)()
    ).toBe(0n)
  })
})

/**
 * A fork read at the tip is as often a one-block reorg one provider has not
 * caught up with as two providers on different chains, so only one that is
 * still there a few blocks back counts.
 */
describe('readQuorumPastTipReorgs', () => {
  const A = 'https://eth-mainnet.g.alchemy.com/v2/key-one'
  const B = 'https://mainnet.infura.io/v3/key-two'
  const at = (
    endpointUrl: string,
    blockHash: string,
    value = '0x6080'
  ): IProviderObservation => ({
    endpointUrl,
    outcome: 'ok',
    value,
    blockNumber: 100n,
    blockHash,
  })
  const agreeing = [at(A, BLOCK_HASH), at(B, BLOCK_HASH)]
  const forked = [at(A, BLOCK_HASH), at(B, `0x${'cd'.repeat(32)}`)]

  const reading = (...rounds: IProviderObservation[][]) => {
    const asked: bigint[] = []
    const collectAt = async (behindHead: bigint) => {
      asked.push(behindHead)
      return rounds[asked.length - 1] ?? []
    }
    return { asked, collectAt }
  }

  it('re-reads behind the head once, and takes that answer', async () => {
    const { asked, collectAt } = reading(forked, agreeing)
    const verdict = await readQuorumPastTipReorgs(collectAt)

    expect(asked).toEqual([0n, REORG_RECHECK_DEPTH])
    expect(verdict.status).toBe('agreed')
    expect(rpcQuorumDefiniteReds(verdict)).toEqual([])
  })

  it('stays a fork, and a definite red, when the fork persists', async () => {
    const { asked, collectAt } = reading(forked, forked)
    const verdict = await readQuorumPastTipReorgs(collectAt)

    expect(asked).toEqual([0n, REORG_RECHECK_DEPTH])
    expect(verdict.status).toBe('fork-divergence')
    expect(verdict.detail).toContain('behind the head')
    expect(rpcQuorumDefiniteReds(verdict)).toHaveLength(1)
  })

  it('does not re-read anything but a fork', async () => {
    for (const first of [
      agreeing,
      [at(A, BLOCK_HASH), at(B, BLOCK_HASH, '0xdead')],
    ]) {
      const { asked, collectAt } = reading(first, agreeing)
      await readQuorumPastTipReorgs(collectAt)
      expect(asked).toEqual([0n])
    }
  })

  it('leaves the fork seen at the tip advisory when every endpoint fails the re-read', async () => {
    const failed = [A, B].map((endpointUrl): IProviderObservation => ({
      endpointUrl,
      outcome: 'error',
      error: 'no endpoint reported a block height to pin the read to',
    }))
    const { asked, collectAt } = reading(forked, failed)
    const verdict = await readQuorumPastTipReorgs(collectAt)

    expect(asked).toEqual([0n, REORG_RECHECK_DEPTH])
    expect(verdict.status).toBe('no-responses')
    expect(rpcQuorumDefiniteReds(verdict)).toEqual([])
    expect(
      rpcQuorumDefiniteReds(
        await readQuorumPastTipReorgs(reading(forked, forked).collectAt)
      )
    ).toHaveLength(1)
  })

  it('re-reads a few blocks back, not at the tip again', () => {
    expect(REORG_RECHECK_DEPTH).toBe(5n)
  })
})

/**
 * The code read the sign flow makes, end to end over a stubbed transport.
 *
 * The depth behind the head is applied here rather than by the caller, so a
 * call site cannot ask for the re-read and still pin it at the tip.
 */
describe('readCodeQuorumPastTipReorgs', () => {
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  const HEAD = 100n
  const ADDRESS = '0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE'
  const A = 'https://eth-mainnet.g.alchemy.com/v2/key-one'
  const B = 'https://mainnet.infura.io/v3/key-two'

  /** Two providers that disagree on the hash of the head block only. */
  const forkedAtTheHead = (): bigint[] => {
    const blocksAsked: bigint[] = []
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit
    ) => {
      const host = new URL(String(input)).host
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        method?: string
        id?: number
        params?: unknown[]
      }
      const hex = (value: bigint) => `0x${value.toString(16)}`
      let result: unknown
      if (body.method === 'eth_chainId') result = '0x1'
      else if (body.method === 'eth_blockNumber') result = hex(HEAD)
      else if (body.method === 'eth_getCode') result = '0x6080'
      else if (body.method === 'eth_getBlockByNumber') {
        const number = BigInt(String(body.params?.[0]))
        blocksAsked.push(number)
        const fill = number === HEAD && host.includes('infura') ? 'cd' : 'ab'
        result = {
          number: hex(number),
          hash: `0x${fill.repeat(32)}`,
          parentHash: `0x${'00'.repeat(32)}`,
          timestamp: '0x0',
          transactions: [],
        }
      }
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: body.id ?? 1, result }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }) as typeof fetch
    return blocksAsked
  }

  it('re-reads a fork at the head the recheck depth behind it', async () => {
    const blocksAsked = forkedAtTheHead()

    const verdict = await readCodeQuorumPastTipReorgs(ADDRESS, [A, B], 1)

    expect(new Set(blocksAsked)).toEqual(
      new Set([HEAD, HEAD - REORG_RECHECK_DEPTH])
    )
    expect(verdict.status).toBe('agreed')
  })

  /** Providers answering per host; records the block tag each code read names. */
  const onOneChain = (
    code: (host: string) => string,
    hash: (host: string) => string = () => BLOCK_HASH
  ): unknown[] => {
    const codeReadAt: unknown[] = []
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit
    ) => {
      const host = new URL(String(input)).host
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        method?: string
        id?: number
        params?: unknown[]
      }
      const hex = (value: bigint) => `0x${value.toString(16)}`
      let result: unknown
      if (body.method === 'eth_chainId') result = '0x1'
      else if (body.method === 'eth_blockNumber') result = hex(HEAD)
      else if (body.method === 'eth_getCode') {
        codeReadAt.push(body.params?.[1])
        result = code(host)
      } else if (body.method === 'eth_getBlockByNumber')
        result = {
          number: String(body.params?.[0]),
          hash: hash(host),
          parentHash: `0x${'00'.repeat(32)}`,
          timestamp: '0x0',
          transactions: [],
        }
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: body.id ?? 1, result }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }) as typeof fetch
    return codeReadAt
  }

  it('reads the code at the pinned hex height by default', async () => {
    const codeReadAt = onOneChain(() => '0x6080')

    const verdict = await readCodeQuorumPastTipReorgs(ADDRESS, [A, B], 1)

    expect(codeReadAt).toEqual([
      `0x${HEAD.toString(16)}`,
      `0x${HEAD.toString(16)}`,
    ])
    expect(verdict.status).toBe('agreed')
    expect(verdict.detail).toContain(`agree at block ${HEAD}`)
    expect(verdict.valueReadAt).toBeUndefined()
  })

  it('reads the code at latest when asked, still pinning the chain check', async () => {
    const codeReadAt = onOneChain(() => '0x6080')

    const verdict = await readCodeQuorumPastTipReorgs(
      ADDRESS,
      [A, B],
      1,
      'latest'
    )

    expect(codeReadAt).toEqual(['latest', 'latest'])
    expect(verdict.status).toBe('agreed')
    expect(verdict.valueReadAt).toBe('latest')
    expect(verdict.reachesQuorum).toBe(true)
    expect(verdict.blockNumber).toBe(HEAD)
    expect(verdict.detail).toContain('read at latest')
    expect(verdict.detail).toContain(`chains match at block ${HEAD}`)
    expect(verdict.detail).not.toContain('agree at block')
  })

  it('grades different code read at latest as a disagreement, a definite red', async () => {
    onOneChain((host) => (host.includes('infura') ? '0x6081' : '0x6080'))

    const verdict = await readCodeQuorumPastTipReorgs(
      ADDRESS,
      [A, B],
      1,
      'latest'
    )

    expect(verdict.status).toBe('disagreement')
    expect(verdict.valueReadAt).toBe('latest')
    expect(rpcQuorumDefiniteReds(verdict)).toHaveLength(1)
    expect(verdict.detail).toContain('different code read at latest')
    expect(verdict.detail).not.toContain(`values at block`)
  })

  it('keeps a fork that persists at latest a definite red', async () => {
    const codeReadAt = onOneChain(
      () => '0x6080',
      (host) => `0x${(host.includes('infura') ? 'cd' : 'ab').repeat(32)}`
    )

    const verdict = await readCodeQuorumPastTipReorgs(
      ADDRESS,
      [A, B],
      1,
      'latest'
    )

    expect(new Set(codeReadAt)).toEqual(new Set(['latest']))
    expect(verdict.status).toBe('fork-divergence')
    expect(verdict.detail).toContain('the fork persisted')
    expect(rpcQuorumDefiniteReds(verdict)).toHaveLength(1)
  })

  it('leaves a single provider at latest a shortfall, not a pass', async () => {
    onOneChain(() => '0x6080')

    const verdict = await readCodeQuorumPastTipReorgs(ADDRESS, [A], 1, 'latest')

    expect(verdict.reachesQuorum).toBe(false)
    expect(['insufficient-providers', 'insufficient-responses']).toContain(
      verdict.status
    )
  })
})
describe('codeReadLabel', () => {
  it('names what was read and where, for the operator line', () => {
    const label = codeReadLabel(
      '0x1111111111111111111111111111111111111111',
      'arbitrum'
    )

    expect(label).toContain('0x1111111111111111111111111111111111111111')
    expect(label).toContain('arbitrum')
  })
})
