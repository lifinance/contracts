/**
 * Writes one viem-ready `export const <Contract>Abi = [...] as const` module per forge
 * artifact, plus an `index.ts`, into `abis/`. The Types Bindings workflow runs it after
 * `bun typechain` and publishes the result to lifi-contract-types under `src/abis/`.
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'fs'
import { join } from 'path'

import { defineCommand } from 'citty'
import { consola } from 'consola'

import { isEntrypoint } from '../script/utils/is-entrypoint'
import { runMain } from '../script/deploy/safe/cli-flags'

export interface IAbiArtifact {
  /** Artifact path relative to the forge `out/` directory, e.g. `IPool.sol/IPool.json`. */
  path: string
  contractName: string
  abi: unknown[]
}

export interface IAbiExport {
  exportName: string
  abi: unknown[]
}

/**
 * Fixed export names for artifacts whose contract name is in more than one artifact.
 * Published names must not change between tags, so a new collision fails the run
 * instead of renaming an export consumers already import. To resolve one, map the
 * already-published artifact to its own contract name and alias only the new artifact.
 */
export const EXPORT_ALIASES: Readonly<Record<string, string>> = {
  'LiFiDEXAggregator.sol/IPool.json': 'LiFiDEXAggregator_IPool',
  'ReceiverStargateV2.sol/IPool.json': 'ReceiverStargateV2_IPool',
}

/**
 * Reads the artifacts `bun typechain` reads (`out/!(*.t).sol/*.json`), skipping the ones
 * with an empty ABI as TypeChain does.
 *
 * @param outDir - The forge output directory.
 * @returns The artifacts with a non-empty ABI, sorted by path.
 * @throws When `outDir` is missing or an artifact is not JSON with an `abi` array.
 */
export const collectArtifacts = (outDir: string): IAbiArtifact[] => {
  if (!existsSync(outDir))
    throw new Error(
      `Forge output directory ${outDir} not found. Run \`bun typechain\` first.`
    )

  const artifacts: IAbiArtifact[] = []
  const sourceDirs = readdirSync(outDir, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() &&
        entry.name.endsWith('.sol') &&
        !entry.name.endsWith('.t.sol')
    )
    .map((entry) => entry.name)

  for (const sourceDir of sourceDirs) {
    const jsonFiles = readdirSync(join(outDir, sourceDir)).filter((file) =>
      file.endsWith('.json')
    )
    for (const file of jsonFiles) {
      const path = `${sourceDir}/${file}`
      const abi = readAbi(join(outDir, path))
      if (abi.length === 0) continue
      artifacts.push({
        path,
        contractName: file.slice(0, -'.json'.length),
        abi,
      })
    }
  }

  return artifacts.sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0
  )
}

const readAbi = (file: string): unknown[] => {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(`Cannot parse forge artifact ${file}: ${reason}`)
  }
  const abi = (parsed as { abi?: unknown } | null)?.abi
  if (!Array.isArray(abi))
    throw new Error(`Forge artifact ${file} has no \`abi\` array.`)
  return abi
}

/**
 * Names each artifact's export `<name>Abi`, where `<name>` is the alias from `aliases`
 * when there is one and the contract name otherwise.
 *
 * @param artifacts - The artifacts to name.
 * @param aliases - Fixed names keyed by artifact path.
 * @returns One export per artifact, in input order.
 * @throws When a contract name is in more than one artifact and one of them has no alias,
 *   or when two artifacts end up with the same export name.
 */
export const assignExportNames = (
  artifacts: readonly IAbiArtifact[],
  aliases: Readonly<Record<string, string>> = EXPORT_ALIASES
): IAbiExport[] => {
  const pathsByContract = new Map<string, string[]>()
  for (const { contractName, path } of artifacts)
    pathsByContract.set(contractName, [
      ...(pathsByContract.get(contractName) ?? []),
      path,
    ])

  const exports: IAbiExport[] = []
  const pathByExport = new Map<string, string>()
  for (const { contractName, path, abi } of artifacts) {
    const alias = aliases[path]
    const paths = pathsByContract.get(contractName) ?? []
    if (alias === undefined && paths.length > 1)
      throw new Error(
        `Contract name ${contractName} is in more than one artifact (${paths.join(', ')}) ` +
          `and ${path} has no alias. In EXPORT_ALIASES in tasks/generateViemAbis.ts, map ` +
          `the artifact that is already published to its own name ('${contractName}') ` +
          `and give the new one a new alias, so no published export is renamed.`
      )

    const exportName = `${alias ?? contractName}Abi`
    // Each export becomes `<exportName>.ts`; names differing only in case are one file on
    // case-insensitive filesystems.
    const fileKey = exportName.toLowerCase()
    const clash = pathByExport.get(fileKey)
    if (clash !== undefined)
      throw new Error(
        `Export ${exportName} would share a file name with the export from ${clash} ` +
          `(names compare case-insensitively). Give ${path} a different alias in ` +
          `EXPORT_ALIASES in tasks/generateViemAbis.ts.`
      )
    pathByExport.set(fileKey, path)
    exports.push({ exportName, abi })
  }
  return exports
}

/**
 * @param entry - The export to render.
 * @returns The source of the module that exports the ABI `as const`.
 */
export const renderAbiModule = ({ exportName, abi }: IAbiExport): string =>
  `export const ${exportName} = ${JSON.stringify(abi, null, 2)} as const\n`

/**
 * @param exports - The exports to re-export.
 * @returns The source of `index.ts`, one line per export.
 */
export const renderIndex = (exports: readonly IAbiExport[]): string =>
  exports
    .map(
      ({ exportName }) => `export { ${exportName} } from './${exportName}'\n`
    )
    .join('')

/**
 * Replaces `abisDir` with one module per artifact in `outDir` plus an `index.ts`.
 *
 * @param outDir - The forge output directory.
 * @param abisDir - The directory to write; its previous contents are removed.
 * @returns The number of ABI modules written.
 * @throws What `collectArtifacts` and `assignExportNames` throw; nothing is written then.
 */
export const generateViemAbis = (outDir: string, abisDir: string): number => {
  const exports = assignExportNames(collectArtifacts(outDir))

  rmSync(abisDir, { recursive: true, force: true })
  mkdirSync(abisDir, { recursive: true })
  for (const entry of exports)
    writeFileSync(
      join(abisDir, `${entry.exportName}.ts`),
      renderAbiModule(entry)
    )
  writeFileSync(join(abisDir, 'index.ts'), renderIndex(exports))
  return exports.length
}

const main = defineCommand({
  meta: {
    name: 'generate-viem-abis',
    description:
      'Writes viem `as const` ABI modules for the forge artifacts in out/ to abis/. ' +
      'Run after `bun typechain`, which leaves only src/ and the libraries it ' +
      'imports in out/.',
  },
  run() {
    try {
      const count = generateViemAbis('out', 'abis')
      consola.success(`Wrote ${count} ABI modules and abis/index.ts`)
    } catch (error) {
      consola.error(error instanceof Error ? error.message : String(error))
      process.exit(1)
    }
  },
})

if (isEntrypoint(import.meta.url)) runMain(main)
