/**
 * Tests for the sign-time executability collector.
 *
 * The decision module is already covered by its own suite, so these pin the
 * things only the collector decides: which account each payload is simulated
 * from, which bytes are replayed, and that a read nobody could make stays
 * absent instead of becoming an answer.
 */
import {
  describe,
  expect,
  it,
  // eslint-disable-next-line import/no-unresolved
} from 'bun:test'
import {
  BaseError,
  CallExecutionError,
  createPublicClient,
  custom,
  encodeFunctionData,
  ExecutionRevertedError,
  http,
  parseAbi,
  RpcRequestError,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem'
import { parseAccount } from 'viem/accounts'

import { DIAMOND_CUT_ABI, ZERO_ADDRESS } from '../shared/constants'

import {
  collectExecutabilityInput,
  createExecutabilityChainReader,
  summariseRpcError,
  type IExecutabilityChainReader,
  type TSimulateInOrder,
} from './executability-collector'
import { executabilityDefiniteReds } from './definite-red-gate'
import { evaluateExecutability } from './executability-simulation'
import {
  TIMELOCK_SCHEDULE_BATCH_ABI,
  TIMELOCK_SCHEDULE_SELECTOR,
  TIMELOCK_ZERO_PREDECESSOR,
} from './timelock-abi'

const SAFE = '0x5555555555555555555555555555555555555555' as Address
const DIAMOND = '0x3333333333333333333333333333333333333333' as Address
const TIMELOCK = '0x4444444444444444444444444444444444444444' as Address
const FACET = '0x1111111111111111111111111111111111111111' as Address
const SELECTOR = '0xaabbccdd' as Hex
const REGISTER_ABI = parseAbi([
  'function registerPeripheryContract(string _name, address _contractAddress)',
])

const cut = (action = 0): Hex =>
  encodeFunctionData({
    abi: DIAMOND_CUT_ABI,
    functionName: 'diamondCut',
    args: [
      [{ facetAddress: FACET, action, functionSelectors: [SELECTOR] }],
      ZERO_ADDRESS as Address,
      '0x' as Hex,
    ],
  })

const scheduleBatch = (targets: Address[], payloads: Hex[]): Hex =>
  encodeFunctionData({
    abi: TIMELOCK_SCHEDULE_BATCH_ABI,
    functionName: 'scheduleBatch',
    args: [
      targets,
      targets.map(() => 0n),
      payloads,
      TIMELOCK_ZERO_PREDECESSOR,
      TIMELOCK_ZERO_PREDECESSOR,
      86400n,
    ],
  })

interface IRecordedCall {
  from: Address
  to: Address
  data: Hex
}

const reader = (
  overrides: Partial<IExecutabilityChainReader> = {}
): IExecutabilityChainReader & { calls: IRecordedCall[] } => {
  const calls: IRecordedCall[] = []
  return {
    calls,
    hasCode: async () => true,
    facetAddress: async () => ZERO_ADDRESS as Address,
    owner: async () => TIMELOCK,
    staticCall: async (call) => {
      calls.push(call)
      return { outcome: 'succeeded' as const }
    },
    ...overrides,
  }
}

describe('collectExecutabilityInput', () => {
  // Every diamondCut is owner-gated, so simulating a timelock-wrapped cut from
  // the Safe would revert for a reason the proposal is not responsible for.
  it('simulates a timelock-wrapped cut from the timelock, against the diamond', async () => {
    const inner = cut()
    const chain = reader()

    const input = await collectExecutabilityInput(
      {
        network: 'arbitrum',
        safeAddress: SAFE,
        to: TIMELOCK,
        data: scheduleBatch([DIAMOND], [inner]),
      },
      chain
    )

    expect(input.staticCalls.attempted).toBe(true)
    expect(chain.calls[0]?.from).toBe(TIMELOCK)
    expect(chain.calls[0]?.to).toBe(DIAMOND)
    // The cut's own bytes, not the scheduling envelope: replaying the envelope
    // would only prove the proposal can be queued.
    expect(chain.calls[0]?.data).toBe(inner)

    // …and the envelope is simulated too, from the Safe. `schedule` can be
    // refused on its own — an operation already queued, a Safe without the
    // proposer role — while the call inside it would have executed.
    expect(chain.calls).toHaveLength(2)
    expect(chain.calls[1]?.from).toBe(SAFE)
    expect(chain.calls[1]?.to).toBe(TIMELOCK)
  })

  // The point of the whole check: an owner-gated call scheduled through the
  // timelock must be simulated as the timelock. Simulated as the Safe it
  // reverts on the ownership check, and simulating only the envelope proves
  // nothing at all — `schedule` succeeds whatever it carries.
  it('simulates a timelock-wrapped non-cut call from the timelock', async () => {
    const inner = encodeFunctionData({
      abi: REGISTER_ABI,
      functionName: 'registerPeripheryContract',
      args: ['FeeCollector', FACET],
    })
    const chain = reader()

    await collectExecutabilityInput(
      {
        network: 'arbitrum',
        safeAddress: SAFE,
        to: TIMELOCK,
        data: scheduleBatch([DIAMOND], [inner]),
      },
      chain
    )

    const scheduled = chain.calls.find((call) => call.data === inner)
    expect(scheduled).toBeDefined()
    expect(scheduled?.from).toBe(TIMELOCK)
    expect(scheduled?.to).toBe(DIAMOND)
  })

  it('reports a reverting scheduled call as the proposal not executing', async () => {
    const inner = encodeFunctionData({
      abi: REGISTER_ABI,
      functionName: 'registerPeripheryContract',
      args: ['FeeCollector', FACET],
    })
    const chain = reader({
      staticCall: async (call) => {
        return call.data === inner
          ? { outcome: 'reverted' as const, revertReason: 'OnlyContractOwner' }
          : { outcome: 'succeeded' as const }
      },
    })
    const verdict = evaluateExecutability(
      await collectExecutabilityInput(
        {
          network: 'arbitrum',
          safeAddress: SAFE,
          to: TIMELOCK,
          data: scheduleBatch([DIAMOND], [inner]),
        },
        chain
      )
    )

    // Before the leaf was unwrapped this proposal came back clean: the only
    // thing simulated was `scheduleBatch`, which succeeds whatever it carries.
    expect(verdict.refuses).toBe(true)
    expect(verdict.reason).toContain('scheduled')
  })

  describe('a batch whose call needs the cut before it', () => {
    // The added function's eth_call runs before the cut, so it reverts on the
    // diamond's fallback whatever it would do once the cut has run.
    const inner = `${SELECTOR}${'00'.repeat(31)}01${'00'.repeat(31)}01` as Hex
    const proposal = {
      network: 'arbitrum',
      safeAddress: SAFE,
      to: TIMELOCK,
      data: scheduleBatch([DIAMOND, DIAMOND], [cut(), inner]),
    }
    const revertsAlone: Partial<IExecutabilityChainReader> = {
      staticCall: async (call) =>
        call.data === inner
          ? { outcome: 'reverted' as const }
          : { outcome: 'succeeded' as const },
    }

    it('simulates the batch in order, as the timelock, and passes it', async () => {
      const sequences: (readonly IRecordedCall[])[] = []
      const chain = reader({
        ...revertsAlone,
        simulateInOrder: async (calls) => {
          sequences.push(calls)
          return {
            kind: 'simulated',
            outcomes: calls.map(() => ({ outcome: 'succeeded' as const })),
          }
        },
      })

      const input = await collectExecutabilityInput(proposal, chain)
      const verdict = evaluateExecutability(input)

      expect(sequences).toEqual([
        [
          { from: TIMELOCK, to: DIAMOND, data: cut() },
          { from: TIMELOCK, to: DIAMOND, data: inner },
        ],
      ])
      expect(verdict.refuses).toBe(false)
      expect(verdict.error).toBe(false)
      const call = verdict.calls.find((c) => c.target === DIAMOND && c.inOrder)
      expect(call?.outcome).toBe('would-execute')
    })

    it('refuses it when the call reverts in order', async () => {
      const chain = reader({
        ...revertsAlone,
        simulateInOrder: async () => ({
          kind: 'simulated',
          outcomes: [
            { outcome: 'succeeded' as const },
            { outcome: 'reverted' as const, revertReason: 'revert data 0x01' },
          ],
        }),
      })

      const verdict = evaluateExecutability(
        await collectExecutabilityInput(proposal, chain)
      )

      expect(verdict.refuses).toBe(true)
    })

    it('reports why when the batch cannot be simulated in order', async () => {
      const chain = reader({
        ...revertsAlone,
        simulateInOrder: async () => ({
          kind: 'unavailable',
          reason: 'eth_simulateV1 failed: Method not found',
        }),
      })

      const verdict = evaluateExecutability(
        await collectExecutabilityInput(proposal, chain)
      )

      expect(verdict.refuses).toBe(false)
      expect(verdict.error).toBe(true)
      expect(verdict.errors.join(' ')).toContain('Method not found')
    })

    it('does not simulate in order when nothing reverted alone', async () => {
      let asked = false
      const chain = reader({
        simulateInOrder: async () => {
          asked = true
          return { kind: 'unavailable', reason: 'unused' }
        },
      })

      await collectExecutabilityInput(proposal, chain)

      expect(asked).toBe(false)
    })

    it('refuses a nested schedule, which it does not simulate in order', async () => {
      // An inner operation runs only once it is executed itself, so nothing
      // orders it after the cut, and its revert still refuses.
      let asked = false
      const chain = reader({
        ...revertsAlone,
        simulateInOrder: async () => {
          asked = true
          return { kind: 'unavailable', reason: 'unused' }
        },
      })

      const verdict = evaluateExecutability(
        await collectExecutabilityInput(
          {
            ...proposal,
            data: scheduleBatch([TIMELOCK], [proposal.data]),
          },
          chain
        )
      )

      expect(asked).toBe(false)
      expect(verdict.refuses).toBe(true)
    })

    it('refuses a batch carrying value, which it does not simulate in order', async () => {
      // The in-order run sends no value, so it would judge calls the batch
      // does not make.
      let asked = false
      const chain = reader({
        ...revertsAlone,
        simulateInOrder: async () => {
          asked = true
          return { kind: 'unavailable', reason: 'unused' }
        },
      })
      const data = encodeFunctionData({
        abi: TIMELOCK_SCHEDULE_BATCH_ABI,
        functionName: 'scheduleBatch',
        args: [
          [DIAMOND, DIAMOND],
          [1n, 0n],
          [cut(), inner],
          TIMELOCK_ZERO_PREDECESSOR,
          TIMELOCK_ZERO_PREDECESSOR,
          86400n,
        ],
      })

      const verdict = evaluateExecutability(
        await collectExecutabilityInput({ ...proposal, data }, chain)
      )

      expect(asked).toBe(false)
      expect(verdict.refuses).toBe(true)
    })

    it('refuses a call placed before the cut that adds it', async () => {
      const chain = reader({
        ...revertsAlone,
        simulateInOrder: async () => ({
          kind: 'unavailable',
          reason: 'eth_simulateV1 failed: Method not found',
        }),
      })

      const verdict = evaluateExecutability(
        await collectExecutabilityInput(
          {
            ...proposal,
            data: scheduleBatch([DIAMOND, DIAMOND], [inner, cut()]),
          },
          chain
        )
      )

      expect(verdict.refuses).toBe(true)
    })

    it('keeps a revert no cut explains, whatever the in-order run says', async () => {
      const register = encodeFunctionData({
        abi: REGISTER_ABI,
        functionName: 'registerPeripheryContract',
        args: ['FeeCollector', FACET],
      })
      const chain = reader({
        staticCall: async (call) =>
          call.data === inner || call.data === register
            ? { outcome: 'reverted' as const }
            : { outcome: 'succeeded' as const },
        simulateInOrder: async (calls) => ({
          kind: 'simulated',
          outcomes: calls.map(() => ({ outcome: 'succeeded' as const })),
        }),
      })

      const verdict = evaluateExecutability(
        await collectExecutabilityInput(
          {
            ...proposal,
            data: scheduleBatch(
              [DIAMOND, DIAMOND, DIAMOND],
              [cut(), register, inner]
            ),
          },
          chain
        )
      )

      expect(verdict.refuses).toBe(true)
    })

    it('does not simulate a batch with a call it could not open', async () => {
      let asked = false
      const chain = reader({
        ...revertsAlone,
        simulateInOrder: async () => {
          asked = true
          return { kind: 'unavailable', reason: 'unused' }
        },
      })

      const verdict = evaluateExecutability(
        await collectExecutabilityInput(
          {
            ...proposal,
            data: scheduleBatch(
              [DIAMOND, TIMELOCK, DIAMOND],
              [cut(), `${TIMELOCK_SCHEDULE_SELECTOR}deadbeef` as Hex, inner]
            ),
          },
          chain
        )
      )

      expect(asked).toBe(false)
      expect(verdict.refuses).toBe(true)
    })

    it('refuses the batch when its cut reverts in order', async () => {
      const chain = reader({
        ...revertsAlone,
        simulateInOrder: async () => ({
          kind: 'simulated',
          outcomes: [
            { outcome: 'reverted' as const },
            { outcome: 'succeeded' as const },
          ],
        }),
      })

      const verdict = evaluateExecutability(
        await collectExecutabilityInput(proposal, chain)
      )

      expect(verdict.refuses).toBe(true)
      expect(
        verdict.calls.find((call) => call.path.includes('diamondCut'))?.outcome
      ).toBe('would-revert')
    })
  })

  it('simulates a direct cut from the Safe', async () => {
    const data = cut()
    const chain = reader()

    await collectExecutabilityInput(
      { network: 'arbitrum', safeAddress: SAFE, to: DIAMOND, data },
      chain
    )

    expect(chain.calls[0]?.from).toBe(SAFE)
    expect(chain.calls[0]?.to).toBe(DIAMOND)
    expect(chain.calls[0]?.data).toBe(data)
  })

  it('carries the owner and selector reads the verdict is graded against', async () => {
    const input = await collectExecutabilityInput(
      {
        network: 'arbitrum',
        safeAddress: SAFE,
        to: TIMELOCK,
        data: scheduleBatch([DIAMOND], [cut()]),
      },
      reader()
    )

    expect(input.observations.available).toBe(true)
    expect(input.observations.owners.get(DIAMOND.toLowerCase())).toBe(TIMELOCK)
    expect(input.observations.selectorFacets.get(SELECTOR)).toBe(ZERO_ADDRESS)
    expect(input.observations.hasCode.get(FACET.toLowerCase())).toBe(true)
  })

  const wrapped = {
    network: 'arbitrum',
    safeAddress: SAFE,
    to: TIMELOCK,
    data: scheduleBatch([DIAMOND], [cut()]),
  }

  // The property the whole module rests on, asserted per read rather than
  // in aggregate — a defaulted read is the false-green path this module's
  // header names, so each of the three is driven on its own.

  it('leaves a failed code read absent rather than defaulting it', async () => {
    const input = await collectExecutabilityInput(
      wrapped,
      reader({ hasCode: async () => undefined })
    )

    expect(input.observations.hasCode.size).toBe(0)
    expect(evaluateExecutability(input).error).toBe(true)
  })

  it('leaves a failed owner read absent rather than defaulting it', async () => {
    const input = await collectExecutabilityInput(
      wrapped,
      reader({ owner: async () => undefined })
    )

    expect(input.observations.owners.size).toBe(0)
    // The one that matters most: `gradeOwner` returns no finding for an owner
    // it was never given, so a defaulted value would read as a verified match.
    expect(evaluateExecutability(input).error).toBe(true)
  })

  it('a malformed diamond loses its own read, not the whole batch', async () => {
    // `Promise.all` rejects on the first throw, so an unguarded address parse
    // anywhere in the fan-out discards every read that did land — and the
    // collection then reports one error where it had real observations.
    // Direct, not wrapped: a timelock envelope carries its own target, so the
    // diamond would come from there and `to` would never be parsed as one.
    const malformed = {
      network: 'arbitrum',
      safeAddress: SAFE,
      to: '0x1234' as Address,
      data: cut(),
    }

    const input = await collectExecutabilityInput(malformed, reader({}))

    // The owner read is the one keyed on the malformed diamond, so it is absent.
    expect(input.observations.owners.size).toBe(0)
    // The paired present: the reads that do not depend on it still landed, so
    // the batch was not thrown away.
    expect(input.observations.hasCode.size).toBeGreaterThan(0)
    // Absent is still unchecked, so the verdict blocks either way.
    expect(evaluateExecutability(input).error).toBe(true)
  })

  // `attempted` gates the "the endpoint answered nothing" claim, so a payload
  // that was never read must not be counted into it. The proposal blocks either
  // way — the absent reads are unchecked — but a malformed `to` would otherwise
  // send the signer after an endpoint outage that never happened.
  it('does not count a skipped owner read as an unanswered one', async () => {
    const skipped = {
      network: 'arbitrum',
      safeAddress: SAFE,
      to: '0x1234' as Address,
      // Every address in the cut is the zero address, which is deliberately
      // not read, so the unparsable diamond is the only read left to skip.
      data: encodeFunctionData({
        abi: DIAMOND_CUT_ABI,
        functionName: 'diamondCut',
        args: [
          [
            {
              facetAddress: ZERO_ADDRESS as Address,
              action: 2,
              functionSelectors: [SELECTOR],
            },
          ],
          ZERO_ADDRESS as Address,
          '0x' as Hex,
        ],
      }),
    }

    const input = await collectExecutabilityInput(skipped, reader({}))

    expect(input.observations.hasCode.size).toBe(0)
    expect(input.observations.owners.size).toBe(0)
    expect(input.observations.available).toBe(true)
    expect(input.observations.unavailableReason).toBeUndefined()
    // The absent reads still block; only the outage claim is withdrawn.
    expect(evaluateExecutability(input).error).toBe(true)
  })

  it('leaves a failed selector read absent rather than defaulting it', async () => {
    const input = await collectExecutabilityInput(
      wrapped,
      reader({ facetAddress: async () => undefined })
    )

    expect(input.observations.selectorFacets.size).toBe(0)
    expect(evaluateExecutability(input).error).toBe(true)
  })

  it('reports the endpoint as unavailable when no read answered', async () => {
    const input = await collectExecutabilityInput(
      {
        network: 'arbitrum',
        safeAddress: SAFE,
        to: TIMELOCK,
        data: scheduleBatch([DIAMOND], [cut()]),
      },
      reader({
        hasCode: async () => undefined,
        owner: async () => undefined,
        facetAddress: async () => undefined,
      })
    )

    expect(input.observations.available).toBe(false)
    expect(evaluateExecutability(input).error).toBe(true)
  })

  // A selector map keyed by bare selector can only describe one diamond, so a
  // proposal touching two must not be graded against either one's answers.
  it('omits the selector map when the proposal touches two diamonds', async () => {
    const other = '0x6666666666666666666666666666666666666666' as Address
    const chain = reader({
      facetAddress: async () => FACET,
    })

    const input = await collectExecutabilityInput(
      {
        network: 'arbitrum',
        safeAddress: SAFE,
        to: TIMELOCK,
        data: scheduleBatch([DIAMOND, other], [cut(), cut()]),
      },
      chain
    )

    expect(
      input.payloads.filter((payload) => payload.kind === 'diamond-cut')
    ).toHaveLength(2)
    expect(input.observations.selectorFacets.size).toBe(0)
  })

  it('reports a call it could not read through', async () => {
    const input = await collectExecutabilityInput(
      {
        network: 'arbitrum',
        safeAddress: SAFE,
        to: DIAMOND,
        data: '0xnothex' as Hex,
      },
      reader()
    )

    expect(input.undecodable).toEqual(['call[0]'])
    expect(evaluateExecutability(input).error).toBe(true)
  })

  it('carries a call with no revert model as an opaque payload', async () => {
    const input = await collectExecutabilityInput(
      {
        network: 'arbitrum',
        safeAddress: SAFE,
        to: DIAMOND,
        data: '0xdeadbeef' as Hex,
      },
      reader()
    )

    expect(input.payloads[0]?.kind).toBe('opaque')
    expect(evaluateExecutability(input).notSimulated).toHaveLength(1)
    expect(evaluateExecutability(input).notSimulated[0]).toContain('call[0]')
  })

  it('a reverting static call reaches the verdict', async () => {
    const input = await collectExecutabilityInput(
      {
        network: 'arbitrum',
        safeAddress: SAFE,
        to: TIMELOCK,
        data: scheduleBatch([DIAMOND], [cut()]),
      },
      reader({
        staticCall: async () => ({
          outcome: 'reverted' as const,
          revertReason: 'FunctionAlreadyExists',
        }),
      })
    )

    const verdict = evaluateExecutability(input)
    expect(verdict.refuses).toBe(true)
  })

  it('carries the proposal nonce through when the caller read it', async () => {
    const input = await collectExecutabilityInput(
      {
        network: 'arbitrum',
        safeAddress: SAFE,
        to: DIAMOND,
        data: cut(),
        nonce: { proposalNonce: 7, safeNonce: 7, pendingNonces: [] },
      },
      reader()
    )

    expect(input.nonce?.proposalNonce).toBe(7)
  })
})

describe('createExecutabilityChainReader', () => {
  // The contract the whole module rests on: a read that fails must resolve to
  // `undefined`, not throw. A throw would abort the collection and lose the
  // reads that did land, and the verdict would then rest on a partial set it
  // could not report as partial.
  const failing = {
    getCode: async () => {
      throw new Error('rpc down')
    },
    readContract: async () => {
      throw new Error('rpc down')
    },
    call: async () => {
      throw new Error('rpc down')
    },
  } as unknown as PublicClient

  // Asserted against what viem is actually handed, not against what the
  // collector passed in. viem names the sender `account`; a `from` key compiles
  // — the argument is a variable, so excess-property checking never sees it —
  // and is then dropped, so every payload simulated as the zero address and
  // every owner-gated call reverted on its ownership check whatever the
  // proposal did. The fake reader the tests above use records whatever it is
  // given, so it cannot see this: only the real client's parameter name can.
  it('hands viem the sender under the name viem reads', async () => {
    const seen: Record<string, unknown>[] = []
    const reader = createExecutabilityChainReader({
      call: async (params: Record<string, unknown>) => {
        seen.push(params)
        return {}
      },
    } as unknown as PublicClient)

    await reader.staticCall({ from: TIMELOCK, to: DIAMOND, data: cut() })

    expect(seen[0]?.['account']).toBe(TIMELOCK)
    expect(seen[0]?.['from']).toBeUndefined()
  })

  it('reports a failed read as unanswered rather than throwing', async () => {
    const reader = createExecutabilityChainReader(failing)

    expect(await reader.hasCode(FACET)).toBeUndefined()
    expect(await reader.facetAddress(DIAMOND, SELECTOR)).toBeUndefined()
    expect(await reader.owner(DIAMOND)).toBeUndefined()
  })

  it('distinguishes a revert from an endpoint that could not answer', async () => {
    const reverting = {
      call: async () => {
        throw Object.assign(
          new Error('execution reverted: FunctionAlreadyExists'),
          { code: -32000 }
        )
      },
    } as unknown as PublicClient
    const unreachable = {
      call: async () => {
        throw new Error('fetch failed')
      },
    } as unknown as PublicClient

    const call = { from: SAFE, to: DIAMOND, data: '0x' as Hex }
    expect(
      (await createExecutabilityChainReader(reverting).staticCall(call)).outcome
    ).toBe('reverted')
    expect(
      (await createExecutabilityChainReader(unreachable).staticCall(call))
        .outcome
    ).toBe('errored')
  })

  it('reads an address holding no code as no code, not as unanswered', async () => {
    const empty = { getCode: async () => '0x' } as unknown as PublicClient
    expect(await createExecutabilityChainReader(empty).hasCode(FACET)).toBe(
      false
    )
  })
})

describe('simulating across several endpoints', () => {
  const clientThat = (behaviour: () => Promise<unknown>): PublicClient =>
    ({ call: behaviour }) as unknown as PublicClient

  /** A node's JSON-RPC answer, which carries a code a wrapper does not. */
  const reverting = (message: string) =>
    clientThat(async () => {
      throw Object.assign(new Error(message), { code: -32000 })
    })
  const succeeding = () => clientThat(async () => ({}))
  /** A transport-level failure, which fails over to the next endpoint. */
  const unreachable = () =>
    clientThat(async () => {
      const error = new Error('HTTP request failed: 503 Service Unavailable')
      error.name = 'HttpRequestError'
      throw error
    })

  // The false green a fallback transport produces. viem stops failing over only
  // for a revert it recognises by wording, so a node answering
  // `-32000 "Reverted 0x…"` is treated as unreachable and the next endpoint's
  // success is recorded as the answer — a reverting proposal reads as fine.
  it('a revert settles the answer, whatever the node calls it', async () => {
    for (const wording of [
      'execution reverted: FunctionAlreadyExists',
      'Reverted 0xdeadbeef',
      'VM Exception while processing transaction: reverted',
    ]) {
      const reader = createExecutabilityChainReader(succeeding(), [
        reverting(wording),
        succeeding(),
      ])

      const outcome = await reader.staticCall({
        from: SAFE,
        to: DIAMOND,
        data: '0x' as Hex,
      })
      expect(outcome.outcome).toBe('reverted')
    }
  })

  // An invalid opcode is the EVM's own answer, so it stops the walk like a
  // revert. An out-of-gas runs under the node's own gas cap and an unworded
  // failure says nothing about the payload, so both ask the next endpoint.
  it('an invalid opcode stops the walk even without the word revert', async () => {
    const reader = createExecutabilityChainReader(succeeding(), [
      reverting('invalid opcode: INVALID'),
      succeeding(),
    ])

    expect(
      (await reader.staticCall({ from: SAFE, to: DIAMOND, data: '0x' as Hex }))
        .outcome
    ).toBe('reverted')
  })

  it('an out-of-gas or an unworded failure asks the next endpoint', async () => {
    for (const wording of [
      'out of gas',
      'CallExecutionError: An unknown error occurred while executing the call',
    ]) {
      const alone = createExecutabilityChainReader(succeeding(), [
        reverting(wording),
      ])
      expect(
        (await alone.staticCall({ from: SAFE, to: DIAMOND, data: '0x' as Hex }))
          .outcome
      ).toBe('errored')

      const reader = createExecutabilityChainReader(succeeding(), [
        reverting(wording),
        succeeding(),
      ])
      expect(
        (
          await reader.staticCall({
            from: SAFE,
            to: DIAMOND,
            data: '0x' as Hex,
          })
        ).outcome
      ).toBe('succeeded')
    }
  })

  it('a code-3 link is a revert with no other signal', async () => {
    const reader = createExecutabilityChainReader(succeeding(), [
      clientThat(async () => {
        throw Object.assign(new Error('call failed'), { code: 3 })
      }),
      succeeding(),
    ])

    expect(
      (await reader.staticCall({ from: SAFE, to: DIAMOND, data: '0x' as Hex }))
        .outcome
    ).toBe('reverted')
  })

  it("viem's revert error over a node answer is a revert with no other signal", async () => {
    const reader = createExecutabilityChainReader(succeeding(), [
      clientThat(async () => {
        throw new ExecutionRevertedError({
          cause: Object.assign(new BaseError('RPC Request failed.'), {
            code: -32000,
          }),
        })
      }),
      succeeding(),
    ])

    expect(
      (await reader.staticCall({ from: SAFE, to: DIAMOND, data: '0x' as Hex }))
        .outcome
    ).toBe('reverted')
  })

  // A proxy's report or an HTTP body is not the chain: only a link carrying
  // a JSON-RPC code is a node's answer.
  it('reads revert wording on a wrapper with no node code as errored', async () => {
    for (const thrown of [
      new Error('execution reverted'),
      Object.assign(new Error('proxy error'), {
        details: 'execution reverted: FunctionAlreadyExists',
      }),
      new ExecutionRevertedError({
        cause: new BaseError('HTTP request failed.', {
          details: 'execution reverted',
        }),
      }),
      Object.assign(new Error('execution reverted'), {
        cause: { code: -32603, message: 'Internal error' },
      }),
    ]) {
      const reader = createExecutabilityChainReader(succeeding(), [
        clientThat(async () => {
          throw thrown
        }),
        succeeding(),
      ])

      expect(
        (
          await reader.staticCall({
            from: SAFE,
            to: DIAMOND,
            data: '0x' as Hex,
          })
        ).outcome
      ).toBe('succeeded')
    }
  })

  // viem's composed message names the endpoint, and a host is not evidence.
  it('judges the node string, not the report around it', async () => {
    const reader = createExecutabilityChainReader(succeeding(), [
      clientThat(async () => {
        throw Object.assign(
          new Error(
            'RPC Request failed.\n\nURL: https://rpc-cache.example/\nDetails: execution reverted'
          ),
          { code: -32000, details: 'execution reverted' }
        )
      }),
      succeeding(),
    ])

    expect(
      (await reader.staticCall({ from: SAFE, to: DIAMOND, data: '0x' as Hex }))
        .outcome
    ).toBe('reverted')
  })

  it('an unreachable endpoint hands the question to the next one', async () => {
    const reader = createExecutabilityChainReader(succeeding(), [
      unreachable(),
      succeeding(),
    ])

    expect(
      (await reader.staticCall({ from: SAFE, to: DIAMOND, data: '0x' as Hex }))
        .outcome
    ).toBe('succeeded')
  })

  it('a revert found after an unreachable endpoint is still the answer', async () => {
    const reader = createExecutabilityChainReader(succeeding(), [
      unreachable(),
      reverting('Reverted 0xdeadbeef'),
    ])

    expect(
      (await reader.staticCall({ from: SAFE, to: DIAMOND, data: '0x' as Hex }))
        .outcome
    ).toBe('reverted')
  })

  it('every endpoint failing is unverified, never a pass', async () => {
    const reader = createExecutabilityChainReader(succeeding(), [
      unreachable(),
      unreachable(),
    ])

    const outcome = await reader.staticCall({
      from: SAFE,
      to: DIAMOND,
      data: '0x' as Hex,
    })
    expect(outcome.outcome).toBe('errored')
    expect(outcome.outcome).not.toBe('succeeded')
  })

  it('stops at the first endpoint that answers', async () => {
    let asked = 0
    const counting = clientThat(async () => {
      asked += 1
      return {}
    })
    const reader = createExecutabilityChainReader(counting, [
      counting,
      counting,
    ])

    await reader.staticCall({ from: SAFE, to: DIAMOND, data: '0x' as Hex })
    expect(asked).toBe(1)
  })
})

describe('summariseRpcError', () => {
  const clientThat = (behaviour: () => Promise<unknown>): PublicClient =>
    ({ call: behaviour }) as unknown as PublicClient

  const realCallError = (data: Hex): string =>
    new CallExecutionError(
      new ExecutionRevertedError({ message: 'execution reverted' }),
      {
        account: parseAccount(SAFE),
        to: DIAMOND,
        data,
      }
    ).message

  it('keeps the revert reason and drops the echoed payload', () => {
    const data = `0x1f931c1c${'ab'.repeat(300)}` as Hex
    const summary = summariseRpcError(realCallError(data))

    expect(summary).toContain('Execution reverted for an unknown reason.')
    expect(summary).not.toContain('Raw Call Arguments')
    expect(summary).not.toContain('ababab')
    expect(summary).not.toContain(DIAMOND)
    expect(summary).not.toContain('viem@')
    expect(summary).not.toContain('\n')
  })

  it('leaves a message it recognises nothing to drop in untouched', () => {
    expect(summariseRpcError('  execution reverted: Ownable  ')).toBe(
      'execution reverted: Ownable'
    )
  })

  it('reports the summary, not the raw report, as the revert reason', async () => {
    const data = `0x1f931c1c${'ab'.repeat(300)}` as Hex
    const reverting = clientThat(async () => {
      throw new CallExecutionError(
        new ExecutionRevertedError({
          cause: new RpcRequestError({
            body: {},
            error: { code: -32000, message: 'execution reverted' },
            url: 'https://node.example/',
          }),
          message: 'execution reverted',
        }),
        { account: parseAccount(SAFE), to: DIAMOND, data }
      )
    })
    const reader = createExecutabilityChainReader(reverting)

    const outcome = await reader.staticCall({ from: SAFE, to: DIAMOND, data })

    expect(outcome.outcome).toBe('reverted')
    expect(outcome.revertReason).not.toContain('ababab')
    expect(outcome.revertReason).toContain('Execution reverted')
  })
})

describe('summariseRpcError and viem’s Details line', () => {
  const callError = (inner: Error): string =>
    new CallExecutionError(inner as never, {
      account: parseAccount(SAFE),
      to: DIAMOND,
      data: `0x1f931c1c${'ab'.repeat(200)}` as Hex,
    }).message

  it('drops a Details line that only restates the reason', () => {
    const summary = summariseRpcError(
      callError(
        new BaseError(
          'Execution reverted with reason: TimelockController: insufficient delay.',
          {
            details:
              'execution reverted: TimelockController: insufficient delay',
          }
        )
      )
    )

    expect(summary).toBe(
      'Execution reverted with reason: TimelockController: insufficient delay.'
    )
    expect(summary).not.toContain('Details:')
  })

  it('keeps a Details line that says something the reason does not', () => {
    const summary = summariseRpcError(
      callError(
        new BaseError('Execution reverted for an unknown reason.', {
          details: 'out of gas',
        })
      )
    )

    expect(summary).toContain('out of gas')
  })
})

describe('the sender a payload is simulated from', () => {
  /**
   * Drives a real viem client rather than a stub with a `call` method. The
   * stubs elsewhere in this file receive whatever object the reader hands
   * them, so they cannot see a key viem would drop on its way to the wire —
   * which is the whole failure this pins.
   *
   * Retries are off so the failover test's throwing transport fails once
   * rather than three times over a second of backoff.
   */
  const capturingClient = (
    captured: { params?: Record<string, unknown> },
    answer: () => unknown = () => '0x'
  ): PublicClient =>
    createPublicClient({
      transport: custom(
        {
          request: async ({ method, params }) => {
            if (method !== 'eth_call') return '0x1'
            captured.params = (params as Record<string, unknown>[])[0]
            return answer()
          },
        },
        { retryCount: 0 }
      ),
    }) as unknown as PublicClient

  it('reaches the node as the account the payload will really be sent from', async () => {
    const captured: { params?: Record<string, unknown> } = {}
    const reader = createExecutabilityChainReader(capturingClient(captured))

    await reader.staticCall({ from: SAFE, to: TIMELOCK, data: '0xdeadbeef' })

    expect(captured.params?.from).toBe(SAFE)
    expect(captured.params?.to).toBe(TIMELOCK)
    expect(captured.params?.data).toBe('0xdeadbeef')
  })

  it('never simulates from the zero address, which no caller gate admits', async () => {
    const captured: { params?: Record<string, unknown> } = {}
    const reader = createExecutabilityChainReader(capturingClient(captured))

    await reader.staticCall({ from: SAFE, to: TIMELOCK, data: '0x' as Hex })

    expect(captured.params?.from).toBeDefined()
    expect(captured.params?.from).not.toBe(ZERO_ADDRESS)
  })

  it('carries the sender to every endpoint it fails over to', async () => {
    const first: { params?: Record<string, unknown> } = {}
    const second: { params?: Record<string, unknown> } = {}
    const unreachable = capturingClient(first, () => {
      throw new Error('fetch failed')
    })
    const reachable = capturingClient(second)

    const reader = createExecutabilityChainReader(unreachable, [
      unreachable,
      reachable,
    ])
    await reader.staticCall({ from: SAFE, to: TIMELOCK, data: '0x' as Hex })

    expect(first.params?.from).toBe(SAFE)
    expect(second.params?.from).toBe(SAFE)
  })

  // The two halves of the sender only meet here. The tests above pin what the
  // collector decides each payload's caller is, against a stub; the ones before
  // them pin that a caller handed to the reader reaches the wire. Neither sees a
  // collector that decided correctly and a reader that then sent every payload
  // from one address.
  it('sends each payload from its own caller, not one sender for all', async () => {
    const seen: Record<string, unknown>[] = []
    const client = createPublicClient({
      transport: custom(
        {
          request: async ({ method, params }) => {
            if (method !== 'eth_call') return '0x1'
            const [request] = params as [Record<string, unknown>]
            seen.push(request)
            return '0x'
          },
        },
        { retryCount: 0 }
      ),
    }) as unknown as PublicClient
    const inner = cut()

    await collectExecutabilityInput(
      {
        network: 'arbitrum',
        safeAddress: SAFE,
        to: TIMELOCK,
        data: scheduleBatch([DIAMOND], [inner]),
      },
      createExecutabilityChainReader(client)
    )

    expect(seen.find((call) => call.data === inner)?.from).toBe(TIMELOCK)
    expect(seen.find((call) => call.to === TIMELOCK)?.from).toBe(SAFE)
  })
})

/**
 * Real endpoint failures, as viem raises them.
 *
 * Built through viem's own client so the error chain is the one a live endpoint
 * produces: every failure arrives as a `CallExecutionError`, so a test that
 * throws a bare `Error` with a chosen name never reaches the case that matters.
 * The two rejections are the bodies a keyless `rpc.ankr.com/eth` and
 * `cloudflare-eth.com` return to `eth_call`; the revert is a node's code-3
 * answer with the custom error's selector as data.
 */
describe('a node error is a revert only when the chain says so', () => {
  const answering = (body: Record<string, unknown>): PublicClient =>
    createPublicClient({
      transport: custom(
        {
          request: async () => {
            throw body
          },
        },
        { retryCount: 0 }
      ),
    })
  const succeeding = createPublicClient({
    transport: custom({ request: async () => '0x' }, { retryCount: 0 }),
  })

  const KEYLESS = {
    code: -32000,
    message:
      'Unauthorized: You must authenticate your request with an API key. Create an account and generate your personal API key for free.',
  }
  const INTERNAL = { code: -32603, message: 'Internal error' }
  const REVERT = { code: 3, message: 'execution reverted', data: '0x277d76f8' }

  const simulate = (simulators: PublicClient[]) =>
    createExecutabilityChainReader(succeeding, simulators).staticCall({
      from: SAFE,
      to: DIAMOND,
      data: '0x8da5cb5b' as Hex,
    })

  it('reads a keyless rejection and an internal error as errored, not reverted', async () => {
    for (const body of [KEYLESS, INTERNAL]) {
      const outcome = await simulate([answering(body)])
      expect(outcome.outcome).toBe('errored')
      expect(outcome.revertReason).toBeUndefined()
    }
  })

  it('asks the next endpoint after a rejection, and takes its answer', async () => {
    for (const body of [KEYLESS, INTERNAL])
      expect((await simulate([answering(body), succeeding])).outcome).toBe(
        'succeeded'
      )
  })

  it('reads a code-3 answer carrying revert data as reverted', async () => {
    const outcome = await simulate([answering(REVERT)])
    expect(outcome.outcome).toBe('reverted')
  })

  it('still finds a revert behind a flaky first endpoint', async () => {
    for (const body of [KEYLESS, INTERNAL])
      expect(
        (await simulate([answering(body), answering(REVERT)])).outcome
      ).toBe('reverted')
  })

  it('lets a revert stop the walk, so a later success cannot overwrite it', async () => {
    for (const body of [
      REVERT,
      { code: 3, message: 'error' },
      { code: 3, message: 'execution reverted: rate limited' },
      { code: -32015, message: 'VM execution error.', data: 'revert' },
      { code: -32015, message: 'VM execution error.', data: '0x08c379a0' },
      { code: -32000, message: 'Reverted 0xdeadbeef' },
      {
        code: -32015,
        message: 'VM execution error.',
        data: 'Reverted 0x08c379a0',
      },
      { code: -32000, message: 'execution failed', data: '0x08c379a0' },
    ])
      expect((await simulate([answering(body), succeeding])).outcome).toBe(
        'reverted'
      )
  })

  // Each says something about the endpoint rather than the payload: a throttle
  // or cache message that happens to contain the word, revert-shaped data on a
  // code no node uses for a revert or beside a node missing the state, and a
  // gas allowance that is the node's own cap. Read as reverts they are definite reds no chain produced.
  // viem names an HTTP failure `ExecutionRevertedError` when its body says so,
  // though no node answered.
  it('reads a gateway body that says reverted as errored', async () => {
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: 'execution reverted' }), {
        status: 502,
        headers: { 'Content-Type': 'application/json' },
      })) as unknown as typeof fetch
    try {
      const gateway = createPublicClient({
        transport: http('https://gateway.example/', { retryCount: 0 }),
      })
      expect((await simulate([gateway])).outcome).toBe('errored')
      expect((await simulate([gateway, succeeding])).outcome).toBe('succeeded')
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('reads endpoint-side failures that look like reverts as errored', async () => {
    for (const body of [
      { code: -32005, message: 'request reverted to cache, try later' },
      { code: -32603, message: 'backend reverted to an archive node' },
      { code: -32000, message: 'upstream timeout: revert' },
      { code: -32601, message: 'the method eth_revert does not exist' },
      { code: -32603, message: 'Internal error', data: '0xdeadbeef' },
      { code: -32000, message: 'execution failed', data: '0x' },
      { code: -32000, message: 'header not found', data: '0xdeadbeef' },
      {
        code: -32000,
        message: 'missing trie node 4a2b (path ) state 0x9c is not available',
        data: '0x08c379a0',
      },
      { code: -32000, message: 'gas required exceeds allowance (0)' },
    ]) {
      expect((await simulate([answering(body)])).outcome).toBe('errored')
      expect((await simulate([answering(body), succeeding])).outcome).toBe(
        'succeeded'
      )
    }
  })

  // The reason after `execution reverted:` is the reverting contract's own
  // string, which a proposer can word as a throttle or a cache miss.
  it('reads endpoint wording inside a revert reason as reverted', async () => {
    for (const body of [
      { code: -32000, message: 'execution reverted: rate limited' },
      { code: -32000, message: 'execution reverted: too many requests' },
      { code: -32000, message: 'execution reverted: cached response expired' },
      { code: -32000, message: 'execution reverted: header not found' },
    ])
      expect((await simulate([answering(body), succeeding])).outcome).toBe(
        'reverted'
      )
    expect(
      (
        await simulate([
          answering({ code: -32005, message: 'rate limited' }),
          succeeding,
        ])
      ).outcome
    ).toBe('succeeded')
  })
})

/**
 * Bodies recorded verbatim from public endpoints on 2026-10-01, served back
 * through viem's HTTP transport so the whole client path is the live one. Each
 * source names the chain, the host and the client `web3_clientVersion`
 * reported. No Besu or Erigon endpoint was reachable without a key.
 *
 * Every node family answered a revert with code 3, which is what decides it;
 * the bodies are kept so a change to that rule is measured against what nodes
 * really send rather than against shapes written for the test.
 */
describe('revert bodies captured from live nodes', () => {
  const TRANSFER_REASON =
    '0x08c379a00000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000000002645524332303a207472616e7366657220616d6f756e7420657863656564732062616c616e63650000000000000000000000000000000000000000000000000000'
  const BURN_REASON =
    '0x08c379a00000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000000002245524332303a206275726e20616d6f756e7420657863656564732062616c616e6365000000000000000000000000000000000000000000000000000000000000'

  const REVERTS: ReadonlyArray<[string, Record<string, unknown>]> = [
    [
      'ethereum · ethereum-rpc.publicnode.com · Geth/v1.17.1 · custom error',
      { code: 3, message: 'execution reverted', data: '0x277d76f8' },
    ],
    [
      'ethereum · ethereum-rpc.publicnode.com · Geth/v1.17.1 · Error(string)',
      {
        code: 3,
        message: 'execution reverted: ERC20: transfer amount exceeds balance',
        data: TRANSFER_REASON,
      },
    ],
    [
      'ethereum · ethereum-rpc.publicnode.com · Geth/v1.17.1 · bare require',
      { code: 3, message: 'execution reverted', data: '0x' },
    ],
    [
      'ethereum · eth-mainnet.public.blastapi.io · reth/v2.5.2 · bare require, no data',
      { code: 3, message: 'execution reverted' },
    ],
    [
      'ethereum · mainnet.gateway.tenderly.co · Tenderly/1.0 · unknown selector',
      { code: 3, message: 'execution reverted', data: '0xa9ad62f8' },
    ],
    [
      'arbitrum · arb1.arbitrum.io · nitro/v3.12.0 · Error(string)',
      {
        code: 3,
        message: 'execution reverted: ERC20: burn amount exceeds balance',
        data: BURN_REASON,
      },
    ],
    [
      'base · mainnet.base.org · reth/v2.5.2 base/v1.4.2 · custom error',
      { code: 3, message: 'execution reverted', data: '0x277d76f8' },
    ],
    [
      'gnosis · gnosis-rpc.publicnode.com · Nethermind/v1.39.3 · Error(string) with data 0x',
      { code: 3, message: 'execution reverted', data: '0x' },
    ],
    [
      'gnosis · rpc.gnosischain.com · Tenderly/1.0 · Error(string), no data',
      { code: 3, message: 'execution reverted' },
    ],
    [
      'linea · rpc.linea.build · Geth/v1.16.9 · Error(string)',
      {
        code: 3,
        message: 'execution reverted: ERC20: transfer amount exceeds balance',
        data: TRANSFER_REASON,
      },
    ],
    [
      'zksync · mainnet.era.zksync.io · zkSync/v2.0 · Error(string)',
      {
        code: 3,
        message: 'execution reverted: ERC20: transfer amount exceeds balance',
        data: TRANSFER_REASON,
      },
    ],
    [
      'zksync · mainnet.era.zksync.io · zkSync/v2.0 · bare burn require',
      {
        code: 3,
        message: 'execution reverted: ERC20: burn amount exceeds balance',
        data: BURN_REASON,
      },
    ],
    // Recorded 2026-11-25. java-tron answers a revert on -32000, never 3.
    [
      'tron · api.trongrid.io/jsonrpc · TRON/v4.8.2.4 · custom error',
      {
        code: -32000,
        message: 'REVERT opcode executed',
        data: '0x277d76f8',
      },
    ],
    // A bare `revert()` (a timelock called with an unknown selector) carries
    // `{}` as data, so only the wording says it reverted.
    [
      'tron · api.trongrid.io/jsonrpc · TRON/v4.8.2.4 · bare revert',
      { code: -32000, message: 'REVERT opcode executed', data: '{}' },
    ],
    // java-tron appends the reason after a colon; one a contract chose to word
    // like throttling is still the contract's revert, not the endpoint's.
    [
      'tron · api.trongrid.io/jsonrpc · TRON/v4.8.2.4 · reason after the message',
      {
        code: -32000,
        message: 'REVERT opcode executed: rate limit exceeded',
        data: '{}',
      },
    ],
  ]

  // The same reverting calls, refused by the endpoint instead of answered.
  // cloudflare-eth.com answers every eth_call this way, reverting or not, so a
  // revert behind it is found only by the next endpoint.
  const REFUSALS: ReadonlyArray<[string, number, string]> = [
    [
      'ethereum · cloudflare-eth.com · Internal error on every call',
      200,
      '{"jsonrpc":"2.0","error":{"code":-32603,"message":"Internal error"},"id":1}',
    ],
    [
      'ethereum · rpc.flashbots.net · reth/v1.11.2 · eth_call not whitelisted',
      403,
      '{"jsonrpc":"2.0","error":{"code":-32601,"message":"rpc method is not whitelisted"},"id":1}',
    ],
    [
      'ethereum · 1rpc.io · throttled',
      429,
      '{"jsonrpc":"2.0","error":{"code":-32029,"message":"Too Many Requests, Please apply an OnFinality API key or contact us to receive a higher rate limit"},"id":1}',
    ],
    [
      'ethereum · eth.merkle.io · throttled',
      429,
      '{"id":null,"error":{"code":-32005,"message":"Rate limit exceeded"},"jsonrpc":"2.0"}',
    ],
    [
      'ethereum · eth.llamarpc.com · Cloudflare 525 page',
      525,
      '<!DOCTYPE html><html><head><title>llamarpc.com | 525: SSL handshake failed</title></head></html>',
    ],
    // Recorded 2026-11-25 from a keyless client.
    [
      'tron · api.trongrid.io/jsonrpc · throttled without an API key',
      429,
      '{"Error":"request credit rate exceeded the allowed_credit(300 credits\\/s), and the query server is suspended for 5 s. To obtain higher request quotas and a more stable service, it is recommended to authenticate with an API Key. Please refer to the documentation: https:\\/\\/developers.tron.network\\/reference\\/select-network#how-to-get-an-api-key"}',
    ],
  ]

  const succeeding = createPublicClient({
    transport: custom({ request: async () => '0x' }, { retryCount: 0 }),
  })

  const serving = async (
    status: number,
    body: string,
    run: (endpoint: PublicClient) => Promise<void>
  ): Promise<void> => {
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async () =>
      new Response(body, {
        status,
        headers: {
          'Content-Type': body.startsWith('{')
            ? 'application/json'
            : 'text/html',
        },
      })) as unknown as typeof fetch
    try {
      await run(
        createPublicClient({
          transport: http('https://node.example/', { retryCount: 0 }),
        })
      )
    } finally {
      globalThis.fetch = originalFetch
    }
  }

  const simulate = (simulators: PublicClient[]) =>
    createExecutabilityChainReader(succeeding, simulators).staticCall({
      from: SAFE,
      to: DIAMOND,
      data: '0x8da5cb5b' as Hex,
    })

  for (const [source, error] of REVERTS)
    it(`reads ${source} as reverted, ahead of a later success`, async () => {
      await serving(
        200,
        JSON.stringify({ jsonrpc: '2.0', id: 1, error }),
        async (endpoint) => {
          expect((await simulate([endpoint, succeeding])).outcome).toBe(
            'reverted'
          )
        }
      )
    })

  for (const [source, status, body] of REFUSALS)
    it(`reads ${source} as errored, and asks the next endpoint`, async () => {
      await serving(status, body, async (endpoint) => {
        expect((await simulate([endpoint])).outcome).toBe('errored')
        expect((await simulate([endpoint, succeeding])).outcome).toBe(
          'succeeded'
        )
      })
    })

  // An owner call that returns nothing: an empty `diamondCut` from the timelock.
  it('reads tron · api.trongrid.io/jsonrpc · empty result as succeeded', async () => {
    await serving(
      200,
      '{"jsonrpc":"2.0","id":1,"result":"0x"}',
      async (endpoint) => {
        expect((await simulate([endpoint])).outcome).toBe('succeeded')
      }
    )
  })
})

/**
 * A real Tron proposal, simulated end to end over java-tron-shaped answers.
 *
 * The calldata is the `scheduleBatch` the Tron Safe signed at nonce 38 for the
 * EcoFacet v3.0.0 rollout (EXSC-1282, tx 6f84d460…f9f3): one `diamondCut`
 * adding two selectors, replacing one and removing two. java-tron serves
 * `eth_call` with `from` on `/jsonrpc`, answers a revert with `-32000
 * "REVERT opcode executed"` and has no `eth_simulateV1`.
 */
describe('a Tron scheduleBatch simulated through java-tron', () => {
  const TRON_SAFE = '0x43761F2fB70C8cAbD94707cb34D0a012f5857936' as Address
  const TRON_TIMELOCK = '0x161f35951702E93ffeE662ED16fb538C283462A5' as Address
  const TRON_DIAMOND = '0xc6594CD50C39bA5F23538fDC3B8492c95EDb6FE1' as Address
  const ECO_FACET = '0xe7b7AD30E0771f46DFa5124D5d96a101506178CA' as Address
  const PREVIOUS_FACET = '0x2222222222222222222222222222222222222222' as Address
  const ADDED = new Set(['0x05c54990', '0x8352664c'])

  const NONCE_38_SCHEDULE_BATCH = `0x${[
    '8f2a0bb000000000000000000000000000000000000000000000000000000000000000c000000000',
    '00000000000000000000000000000000000000000000000000000100000000000000000000000000',
    '00000000000000000000000000000000000001400000000000000000000000000000000000000000',
    '000000000000000000000000f9009e2fc296d972aa5b950949e88e496aa8cdb037d90dbeeddd91cf',
    'a1732b1c0000000000000000000000000000000000000000000000000000000000002a3000000000',
    '00000000000000000000000000000000000000000000000000000001000000000000000000000000',
    'c6594cd50c39ba5f23538fdc3b8492c95edb6fe10000000000000000000000000000000000000000',
    '00000000000000000000000100000000000000000000000000000000000000000000000000000000',
    '00000000000000000000000000000000000000000000000000000000000000000000000100000000',
    '00000000000000000000000000000000000000000000000000000020000000000000000000000000',
    '00000000000000000000000000000000000003241f931c1c00000000000000000000000000000000',
    '00000000000000000000000000000060000000000000000000000000000000000000000000000000',
    '00000000000000000000000000000000000000000000000000000000000000000000000000000300',
    '00000000000000000000000000000000000000000000000000000000000000030000000000000000',
    '00000000000000000000000000000000000000000000006000000000000000000000000000000000',
    '00000000000000000000000000000120000000000000000000000000000000000000000000000000',
    '00000000000001c0000000000000000000000000e7b7ad30e0771f46dfa5124d5d96a101506178ca',
    '00000000000000000000000000000000000000000000000000000000000000000000000000000000',
    '00000000000000000000000000000000000000000000006000000000000000000000000000000000',
    '0000000000000000000000000000000205c549900000000000000000000000000000000000000000',
    '00000000000000008352664c00000000000000000000000000000000000000000000000000000000',
    '000000000000000000000000e7b7ad30e0771f46dfa5124d5d96a101506178ca0000000000000000',
    '00000000000000000000000000000000000000000000000100000000000000000000000000000000',
    '00000000000000000000000000000060000000000000000000000000000000000000000000000000',
    '00000000000000010ff754ea00000000000000000000000000000000000000000000000000000000',
    '00000000000000000000000000000000000000000000000000000000000000000000000000000000',
    '00000000000000000000000000000000000000000000000200000000000000000000000000000000',
    '00000000000000000000000000000060000000000000000000000000000000000000000000000000',
    '0000000000000002bff90b6100000000000000000000000000000000000000000000000000000000',
    '762aea18000000000000000000000000000000000000000000000000000000000000000000000000',
    '00000000000000000000000000000000000000000000000000000000000000000000000000000000',
    '000000000000000000000000',
  ].join('')}` as Hex

  const OWNER_SELECTOR = '0x8da5cb5b'
  const FACET_ADDRESS_SELECTOR = '0xcdffacc6'
  const DIAMOND_CUT_SELECTOR = '0x1f931c1c'
  const ONLY_CONTRACT_OWNER = {
    code: -32000,
    message: 'REVERT opcode executed',
    data: '0x277d76f8',
  }
  const METHOD_NOT_FOUND = { code: -32601, message: 'method not found' }
  // `FunctionDoesNotExist()`: the diamond's fallback for a selector no facet serves.
  const FUNCTION_DOES_NOT_EXIST = {
    code: -32000,
    message: 'REVERT opcode executed',
    data: '0xa9ad62f8',
  }

  const word = (address: Address): Hex =>
    `0x${address.slice(2).toLowerCase().padStart(64, '0')}`

  /**
   * Answers the way java-tron does: `eth_call` at `latest`, a revert as a
   * thrown `-32000`, and no `eth_simulateV1`.
   */
  const javaTron = (cutReverts: boolean): PublicClient =>
    createPublicClient({
      transport: custom(
        {
          request: async ({ method, params }) => {
            if (method === 'eth_getCode') return '0x6080604052'
            if (method !== 'eth_call') throw METHOD_NOT_FOUND
            const [{ data }] = params as [{ data: Hex }]
            const selector = data.slice(0, 10)
            if (selector === OWNER_SELECTOR) return word(TRON_TIMELOCK)
            if (selector === FACET_ADDRESS_SELECTOR)
              return word(
                ADDED.has(`0x${data.slice(10, 18)}`)
                  ? (ZERO_ADDRESS as Address)
                  : PREVIOUS_FACET
              )
            if (ADDED.has(selector)) throw FUNCTION_DOES_NOT_EXIST
            if (selector === DIAMOND_CUT_SELECTOR && cutReverts)
              throw ONLY_CONTRACT_OWNER
            return '0x'
          },
        },
        { retryCount: 0 }
      ),
    }) as unknown as PublicClient

  const simulate = async (cutReverts: boolean) => {
    const client = javaTron(cutReverts)
    return evaluateExecutability(
      await collectExecutabilityInput(
        {
          network: 'tron',
          safeAddress: TRON_SAFE,
          to: TRON_TIMELOCK,
          data: NONCE_38_SCHEDULE_BATCH,
        },
        createExecutabilityChainReader(client)
      )
    )
  }

  it('decodes the cut the rollout carried', () => {
    expect(NONCE_38_SCHEDULE_BATCH.slice(0, 10)).toBe('0x8f2a0bb0')
    for (const address of [TRON_DIAMOND, ECO_FACET])
      expect(NONCE_38_SCHEDULE_BATCH.toLowerCase()).toContain(
        address.slice(2).toLowerCase()
      )
  })

  it('passes when every payload executes', async () => {
    const verdict = await simulate(false)

    expect(verdict.error).toBe(false)
    expect(verdict.refuses).toBe(false)
    expect(verdict.calls.length).toBeGreaterThan(1)
    expect(executabilityDefiniteReds(verdict)).toEqual([])
  })

  it('gives a definite red when the cut reverts', async () => {
    const verdict = await simulate(true)

    expect(verdict.refuses).toBe(true)
    const reds = executabilityDefiniteReds(verdict)
    expect(reds.length).toBeGreaterThan(0)
    expect(reds.every((red) => red.gate === 'I')).toBe(true)
  })

  // A call to a function the same batch adds reverts on its own, and java-tron
  // cannot run the batch in order, so the call is left undecided rather than
  // refused or cleared.
  it('leaves a call the batch adds undecided, with no definite red', async () => {
    const [added] = ADDED
    const addCut = encodeFunctionData({
      abi: DIAMOND_CUT_ABI,
      functionName: 'diamondCut',
      args: [
        [
          {
            facetAddress: ECO_FACET,
            action: 0,
            functionSelectors: [added as Hex],
          },
        ],
        ZERO_ADDRESS as Address,
        '0x' as Hex,
      ],
    })
    const setter = `${added}${'00'.repeat(31)}01` as Hex

    const verdict = evaluateExecutability(
      await collectExecutabilityInput(
        {
          network: 'tron',
          safeAddress: TRON_SAFE,
          to: TRON_TIMELOCK,
          data: scheduleBatch([TRON_DIAMOND, TRON_DIAMOND], [addCut, setter]),
        },
        createExecutabilityChainReader(javaTron(false))
      )
    )

    expect(verdict.error).toBe(true)
    expect(verdict.refuses).toBe(false)
    expect(
      verdict.findings.some(
        (finding) => finding.code === 'composed-call-not-simulated'
      )
    ).toBe(true)
    expect(executabilityDefiniteReds(verdict)).toEqual([])
  })
})

describe('createExecutabilityChainReader simulateInOrder', () => {
  const simulatorThat = (behaviour: () => Promise<unknown>): PublicClient =>
    ({ simulateBlocks: behaviour }) as unknown as PublicClient
  const unused = simulatorThat(async () => [])
  const calls = [
    { from: TIMELOCK, to: DIAMOND, data: '0x01' as Hex },
    { from: TIMELOCK, to: DIAMOND, data: '0x02' as Hex },
  ]

  it('maps each call to its own outcome', async () => {
    const reader = createExecutabilityChainReader(unused, [
      simulatorThat(async () => [
        {
          calls: [
            { status: 'success', data: '0x' },
            { status: 'failure', data: '0xdeadbeef' },
          ],
        },
      ]),
    ])

    expect(await reader.simulateInOrder?.(calls)).toEqual({
      kind: 'simulated',
      outcomes: [
        { outcome: 'succeeded' },
        { outcome: 'reverted', revertReason: 'revert data 0xdeadbeef' },
      ],
    })
  })

  it('fails over to the next endpoint when one cannot simulate', async () => {
    const reader = createExecutabilityChainReader(unused, [
      simulatorThat(async () => {
        throw new Error('Method not found')
      }),
      simulatorThat(async () => [
        {
          calls: [
            { status: 'success', data: '0x' },
            { status: 'success', data: '0x' },
          ],
        },
      ]),
    ])

    expect((await reader.simulateInOrder?.(calls))?.kind).toBe('simulated')
  })

  it('takes a revert from any endpoint over another endpoint’s success', async () => {
    const reader = createExecutabilityChainReader(unused, [
      simulatorThat(async () => [
        {
          calls: [
            { status: 'success', data: '0x' },
            { status: 'success', data: '0x' },
          ],
        },
      ]),
      simulatorThat(async () => [
        {
          calls: [
            { status: 'success', data: '0x' },
            { status: 'failure', data: '0xdeadbeef' },
          ],
        },
      ]),
    ])

    const result = await reader.simulateInOrder?.(calls)

    expect(
      result?.kind === 'simulated' ? result.outcomes[1]?.outcome : undefined
    ).toBe('reverted')
  })

  it('does not count a failure without revert data as a revert', async () => {
    // Out of gas under the node's own cap comes back the same way.
    const reader = createExecutabilityChainReader(unused, [
      simulatorThat(async () => [
        {
          calls: [
            { status: 'failure', data: '0x' },
            { status: 'success', data: '0x' },
          ],
        },
      ]),
    ])

    const result = await reader.simulateInOrder?.(calls)

    expect(result?.kind === 'unavailable' ? result.reason : '').toContain(
      'failed without revert data'
    )
  })

  it('keeps a revert with data beside a call that failed without any', async () => {
    const reader = createExecutabilityChainReader(unused, [
      simulatorThat(async () => [
        {
          calls: [
            { status: 'failure', data: '0xdeadbeef' },
            { status: 'failure', data: '0x' },
          ],
        },
      ]),
    ])

    expect(await reader.simulateInOrder?.(calls)).toEqual({
      kind: 'simulated',
      outcomes: [
        { outcome: 'reverted', revertReason: 'revert data 0xdeadbeef' },
        {
          outcome: 'errored',
          errorReason: 'eth_simulateV1 call failed without revert data',
        },
      ],
    })
  })

  it('does not pair outcomes when the node returns fewer than it was sent', async () => {
    const reader = createExecutabilityChainReader(unused, [
      simulatorThat(async () => [
        { calls: [{ status: 'success', data: '0x' }] },
      ]),
    ])

    const result = await reader.simulateInOrder?.(calls)

    expect(result?.kind === 'unavailable' ? result.reason : '').toContain(
      '1 results for 2 calls'
    )
  })

  describe('falling back to local forks', () => {
    const noSimulateV1 = simulatorThat(async () => {
      throw new Error('Method not found')
    })
    const succeedsOnFork = async () => ({
      kind: 'simulated' as const,
      outcomes: calls.map(() => ({ outcome: 'succeeded' as const })),
    })

    it('runs the batch on local forks when no endpoint can', async () => {
      const reader = createExecutabilityChainReader(
        unused,
        [noSimulateV1],
        succeedsOnFork
      )

      expect(await reader.simulateInOrder?.(calls)).toEqual({
        kind: 'simulated',
        outcomes: [{ outcome: 'succeeded' }, { outcome: 'succeeded' }],
        onLocalFork: true,
      })
    })

    it('does not fork when an endpoint answered', async () => {
      let forked = false
      const reader = createExecutabilityChainReader(
        unused,
        [
          simulatorThat(async () => [
            {
              calls: [
                { status: 'success', data: '0x' },
                { status: 'success', data: '0x' },
              ],
            },
          ]),
        ],
        async () => {
          forked = true
          return succeedsOnFork()
        }
      )

      const result = await reader.simulateInOrder?.(calls)

      expect(forked).toBe(false)
      expect(result).not.toHaveProperty('onLocalFork')
    })

    it('does not fork when an endpoint ran the batch without a gradable answer', async () => {
      // Out of gas under the endpoint's own cap: the fork's other gas limit
      // must not turn that into a pass.
      let forked = false
      const reader = createExecutabilityChainReader(
        unused,
        [
          noSimulateV1,
          simulatorThat(async () => [
            {
              calls: [
                { status: 'success', data: '0x' },
                { status: 'failure', data: '0x' },
              ],
            },
          ]),
        ],
        async () => {
          forked = true
          return succeedsOnFork()
        }
      )

      const result = await reader.simulateInOrder?.(calls)

      expect(forked).toBe(false)
      expect(result?.kind === 'unavailable' ? result.reason : '').toContain(
        'failed without revert data'
      )
    })

    it('does not fork when an endpoint refused the whole batch as a revert', async () => {
      let forked = false
      const reader = createExecutabilityChainReader(
        unused,
        [
          simulatorThat(async () => {
            throw Object.assign(new Error('execution reverted'), { code: 3 })
          }),
        ],
        async () => {
          forked = true
          return succeedsOnFork()
        }
      )

      const result = await reader.simulateInOrder?.(calls)

      expect(forked).toBe(false)
      expect(result?.kind).toBe('unavailable')
    })

    it('says why both the endpoints and the forks failed, redacted', async () => {
      const reader = createExecutabilityChainReader(
        unused,
        [noSimulateV1],
        async () => ({
          kind: 'unavailable',
          reason:
            'local anvil fork: could not reach https://rpc.example.org/key',
        })
      )

      const result = await reader.simulateInOrder?.(calls)
      const reason = result?.kind === 'unavailable' ? result.reason : ''

      expect(reason).toContain('Method not found; local anvil fork:')
      expect(reason).not.toContain('/key')
    })

    // The added function reverts alone on the diamond's fallback, and the
    // endpoint has no eth_simulateV1, so only the fork can run it in order.
    const gradeWithFork = async (onFork: TSimulateInOrder) => {
      const inner = `${SELECTOR}${'00'.repeat(32)}` as Hex
      const endpoint = {
        getCode: async () => '0x01',
        readContract: async ({ functionName }: { functionName: string }) =>
          functionName === 'owner' ? TIMELOCK : ZERO_ADDRESS,
        call: async ({ data }: { data: Hex }) => {
          if (data === inner)
            throw Object.assign(new Error('execution reverted'), { code: 3 })
          return { data: '0x' }
        },
        simulateBlocks: async () => {
          throw new Error('Method not found')
        },
      } as unknown as PublicClient

      return evaluateExecutability(
        await collectExecutabilityInput(
          {
            network: 'monad',
            safeAddress: SAFE,
            to: TIMELOCK,
            data: scheduleBatch([DIAMOND, DIAMOND], [cut(), inner]),
          },
          createExecutabilityChainReader(endpoint, [endpoint], onFork)
        )
      )
    }

    it('passes a batch that succeeds in order on the fork, and says so', async () => {
      const verdict = await gradeWithFork(succeedsOnFork)

      expect(verdict.refuses).toBe(false)
      expect(verdict.errors).toEqual([])
      const call = verdict.calls.find((c) => c.inOrder && c.target === DIAMOND)
      expect(call?.onLocalFork).toBe(true)
    })

    it('refuses a batch whose call reverts in order on the fork', async () => {
      const verdict = await gradeWithFork(async () => ({
        kind: 'simulated',
        outcomes: [
          { outcome: 'succeeded' },
          { outcome: 'reverted', revertReason: 'revert data 0x7a08a22d' },
        ],
      }))

      expect(verdict.refuses).toBe(true)
    })

    it('leaves the batch unchecked when the fork cannot run it', async () => {
      const verdict = await gradeWithFork(async () => ({
        kind: 'unavailable',
        reason: 'local anvil fork: anvil exited (code 1) before it answered',
      }))

      expect(verdict.refuses).toBe(false)
      expect(verdict.error).toBe(true)
      expect(verdict.errors.join(' ')).toContain(
        'Method not found; local anvil fork: anvil exited'
      )
    })
  })

  it('says why when no endpoint can simulate in order', async () => {
    const reader = createExecutabilityChainReader(unused, [
      simulatorThat(async () => {
        throw new Error('the method eth_simulateV1 does not exist')
      }),
    ])

    const result = await reader.simulateInOrder?.(calls)

    expect(result?.kind === 'unavailable' ? result.reason : '').toContain(
      'eth_simulateV1 does not exist'
    )
  })
})
