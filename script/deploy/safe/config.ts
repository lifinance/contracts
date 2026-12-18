// Note: All Safe addresses for each chain are stored in config/networks.json
// We no longer need the utility contract addresses as we only interact with the Safe directly

// Safe contract ABIs using explicit JSON format for better Viem compatibility
export const SAFE_SINGLETON_ABI = [
  {
    inputs: [],
    name: 'getOwners',
    outputs: [{ type: 'address[]' }],
    stateMutability: 'view',
    type: 'function',
  },
  {
    inputs: [],
    name: 'getThreshold',
    outputs: [{ type: 'uint256' }],
    stateMutability: 'view',
    type: 'function',
  },
  {
    inputs: [],
    name: 'nonce',
    outputs: [{ type: 'uint256' }],
    stateMutability: 'view',
    type: 'function',
  },
  {
    inputs: [
      { name: 'owner', type: 'address' },
      { name: 'hashToApprove', type: 'bytes32' },
    ],
    name: 'approvedHashes',
    outputs: [{ type: 'uint256' }],
    stateMutability: 'view',
    type: 'function',
  },
  {
    inputs: [
      { name: 'owner', type: 'address' },
      { name: '_threshold', type: 'uint256' },
    ],
    name: 'addOwnerWithThreshold',
    outputs: [],
    stateMutability: 'nonpayable',
    type: 'function',
  },
  {
    inputs: [
      { name: 'prevOwner', type: 'address' },
      { name: 'owner', type: 'address' },
      { name: '_threshold', type: 'uint256' },
    ],
    name: 'removeOwner',
    outputs: [],
    stateMutability: 'nonpayable',
    type: 'function',
  },
  {
    inputs: [{ name: '_threshold', type: 'uint256' }],
    name: 'changeThreshold',
    outputs: [],
    stateMutability: 'nonpayable',
    type: 'function',
  },
  {
    inputs: [
      { name: 'to', type: 'address' },
      { name: 'value', type: 'uint256' },
      { name: 'data', type: 'bytes' },
      { name: 'operation', type: 'uint8' },
      { name: 'safeTxGas', type: 'uint256' },
      { name: 'baseGas', type: 'uint256' },
      { name: 'gasPrice', type: 'uint256' },
      { name: 'gasToken', type: 'address' },
      { name: 'refundReceiver', type: 'address' },
      { name: 'signatures', type: 'bytes' },
    ],
    name: 'execTransaction',
    outputs: [{ name: 'success', type: 'bool' }],
    stateMutability: 'nonpayable',
    type: 'function',
  },
  {
    inputs: [
      { name: 'to', type: 'address' },
      { name: 'value', type: 'uint256' },
      { name: 'data', type: 'bytes' },
      { name: 'operation', type: 'uint8' },
      { name: 'safeTxGas', type: 'uint256' },
      { name: 'baseGas', type: 'uint256' },
      { name: 'gasPrice', type: 'uint256' },
      { name: 'gasToken', type: 'address' },
      { name: 'refundReceiver', type: 'address' },
      { name: '_nonce', type: 'uint256' },
    ],
    name: 'getTransactionHash',
    outputs: [{ type: 'bytes32' }],
    stateMutability: 'view',
    type: 'function',
  },
] as const

// Safe execution outcome events. Used by reconciliation to scan past
// executions when the script lost track of an in-flight tx (e.g. RPC dropped
// after broadcast). The two layouts share topic0, so a log filter on either
// returns both; decoding must try each.
//
// Safe v1.3.0: neither parameter is `indexed`; both are read from `data`.
export const SAFE_EVENTS_ABI_V1_3_0 = [
  {
    anonymous: false,
    inputs: [
      { indexed: false, name: 'txHash', type: 'bytes32' },
      { indexed: false, name: 'payment', type: 'uint256' },
    ],
    name: 'ExecutionSuccess',
    type: 'event',
  },
  {
    anonymous: false,
    inputs: [
      { indexed: false, name: 'txHash', type: 'bytes32' },
      { indexed: false, name: 'payment', type: 'uint256' },
    ],
    name: 'ExecutionFailure',
    type: 'event',
  },
] as const

// Safe v1.4.1: `txHash` is `indexed` (topics[1]); `data` holds only `payment`.
export const SAFE_EVENTS_ABI_V1_4_1 = [
  {
    anonymous: false,
    inputs: [
      { indexed: true, name: 'txHash', type: 'bytes32' },
      { indexed: false, name: 'payment', type: 'uint256' },
    ],
    name: 'ExecutionSuccess',
    type: 'event',
  },
  {
    anonymous: false,
    inputs: [
      { indexed: true, name: 'txHash', type: 'bytes32' },
      { indexed: false, name: 'payment', type: 'uint256' },
    ],
    name: 'ExecutionFailure',
    type: 'event',
  },
] as const

export type SafeEventsAbi =
  | typeof SAFE_EVENTS_ABI_V1_3_0
  | typeof SAFE_EVENTS_ABI_V1_4_1

// Decode order for Safe execution events: most production Safes run v1.4.1.
export const SAFE_EVENTS_ABIS: readonly SafeEventsAbi[] = [
  SAFE_EVENTS_ABI_V1_4_1,
  SAFE_EVENTS_ABI_V1_3_0,
]
