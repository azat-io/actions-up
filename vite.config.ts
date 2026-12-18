import type { ResolvedConfig, PluginOption } from 'vite'

import { readFile, rm } from 'node:fs/promises'
import { defineConfig } from 'vite'
import dts from 'vite-plugin-dts'
import path from 'node:path'
import ts from 'typescript'

/**
 * Give every relative import of a declaration file a `.js` extension.
 *
 * The package is an ES module, so TypeScript resolves its declarations the way
 * Node.js resolves modules under `node16` and `nodenext`: a relative import
 * without an extension does not resolve, and the types it names silently turn
 * into `any` for the consumer.
 *
 * @param content - Emitted declaration file.
 * @returns Declaration file whose relative imports name their files.
 */
function addDeclarationExtensions(content: string): string {
  return content.replaceAll(
    /(?<=\b(?:from\s+|import\s*\(\s*))(?<quote>["'])(?<specifier>\.{1,2}\/[^"']+)(?<!\.js)\k<quote>/gu,
    '$<quote>$<specifier>.js$<quote>',
  )
}

/**
 * Check if a module is external.
 *
 * @param id - The module ID.
 * @returns True if the module is external, false otherwise.
 */
function external(id: string): boolean {
  return !id.startsWith('.') && !path.isAbsolute(id)
}

/**
 * Path of a script or declaration file of the build in package.json; `name` is
 * its path in the build without the extension. A pattern does not match.
 */
const BUILT_MODULE = /^(?:\.\/)?dist\/(?<name>[^*]+)\.(?:d\.ts|js)$/u

/**
 * Extension of a relative specifier in a written declaration file. TypeScript
 * takes the types of the script from the declaration file beside it.
 */
const SCRIPT_EXTENSION = /\.js$/u

/**
 * Delete the declaration files that no typed entry point of the package
 * reaches. The walk starts from the files that `exports`, `types` and `main` of
 * package.json lead to and follows relative specifiers, so a consumer that
 * imports the package by its name never needs a deleted file.
 *
 * @param files - Content of each written declaration file, by its path.
 * @param config - Resolved configuration of the build.
 * @throws {Error} When package.json names no declaration file or has
 *   `typesVersions`, or when package.json or a reached file leads to a file
 *   that the build did not write or that the walk cannot follow.
 */
async function pruneDeclarations(
  files: Map<string, string>,
  config: ResolvedConfig,
): Promise<void> {
  let { typesVersions, exports, typings, types, main } = JSON.parse(
    await readFile(path.join(config.root, 'package.json'), 'utf8'),
  ) as Record<string, unknown>
  if (typesVersions !== undefined) {
    throw new Error('Cannot follow typesVersions in package.json.')
  }
  let written = new Map(
    [...files].map(([file, content]) => [path.resolve(file), content]),
  )
  let queue = findDeclarationFiles(
    [exports, types, typings, main],
    path.resolve(config.root, config.build.outDir),
  )
  if (queue.length === 0) {
    throw new Error('Cannot find typed entry points in package.json.')
  }
  let reached = new Set<string>()
  while (queue.length > 0) {
    let file = queue.pop()!
    let content = written.get(file)
    if (content === undefined) {
      throw new Error(`Cannot find ${file} from package.json in the build.`)
    }
    if (!reached.has(file)) {
      reached.add(file)
      for (let specifier of findRelativeSpecifiers(file, content)) {
        let target = path.resolve(
          path.dirname(file),
          specifier.replace(SCRIPT_EXTENSION, '.d.ts'),
        )
        if (!written.has(target)) {
          throw new Error(
            `Cannot find ${target}, which ${file} imports, in the build.`,
          )
        }
        queue.push(target)
      }
    }
  }
  await Promise.all(
    written
      .keys()
      .filter(file => !reached.has(file))
      .map(file => rm(file)),
  )
}

/**
 * Find the relative module specifiers of a declaration file. Parsing finds
 * them, so text in comments does not count.
 *
 * @param filePath - Path of the declaration file.
 * @param content - Content of the declaration file.
 * @returns Relative module specifiers.
 * @throws {Error} When the declaration file loads a file through a reference
 *   directive, a `#` subpath import or an absolute path, which the pruning of
 *   declaration files would not follow.
 */
function findRelativeSpecifiers(filePath: string, content: string): string[] {
  let sourceFile = ts.createSourceFile(
    filePath,
    content,
    ts.ScriptTarget.Latest,
  )
  let fileReferences = sourceFile.typeReferenceDirectives.filter(
    ({ fileName }) => fileName.startsWith('.') || path.isAbsolute(fileName),
  )
  if (sourceFile.referencedFiles.length + fileReferences.length > 0) {
    throw new Error(`Cannot follow the /// <reference> in ${filePath}.`)
  }
  let specifiers: string[] = []

  /**
   * Collect the relative module specifiers of a node and its descendants.
   *
   * @param node - Node of the declaration file.
   * @throws {Error} When a specifier is a `#` subpath import or an absolute
   *   path.
   */
  function visit(node: ts.Node): void {
    let specifier = getModuleSpecifier(node)
    if (specifier && ts.isStringLiteral(specifier)) {
      if (specifier.text.startsWith('#') || path.isAbsolute(specifier.text)) {
        throw new Error(`Cannot follow ${specifier.text} in ${filePath}.`)
      }
      if (specifier.text.startsWith('.')) {
        specifiers.push(specifier.text)
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sourceFile)
  return specifiers
}

/**
 * Writes the declaration files of the build, then deletes those that no typed
 * entry point of the package reaches, since they would only add to its size.
 *
 * @returns Vite plugins.
 */
function declarations(): PluginOption[] {
  let resolved: ResolvedConfig | undefined
  return [
    {
      configResolved(config) {
        resolved = config
      },
      name: 'actions-up:declarations',
      apply: 'build',
    },
    dts({
      beforeWriteFile: (_filePath, content) => ({
        content: addDeclarationExtensions(content),
      }),
      afterBuild: files => pruneDeclarations(files, resolved!),
      include: ['core', 'types'],
      insertTypesEntry: true,
      copyDtsFiles: true,
      strictOutput: true,
      entryRoot: '.',
    }),
  ]
}

/**
 * Find the declaration files that fields of package.json lead TypeScript to,
 * through all conditions and fallbacks of `exports`. The types of a script come
 * from the declaration file beside it.
 *
 * @param target - Value of a field, or a part of it.
 * @param outDirectory - Output directory of the build.
 * @returns Paths of the declaration files.
 * @throws {Error} When a target other than package.json is not a script or
 *   declaration file of the build.
 */
function findDeclarationFiles(target: unknown, outDirectory: string): string[] {
  if (typeof target === 'object' && target !== null) {
    return Object.values(target).flatMap(value =>
      findDeclarationFiles(value, outDirectory),
    )
  }
  if (typeof target !== 'string' || target === './package.json') {
    return []
  }
  let name = BUILT_MODULE.exec(target)?.groups?.['name']
  if (name === undefined) {
    throw new Error(
      `Cannot find the declaration file of ${target} in package.json.`,
    )
  }
  return [path.join(outDirectory, `${name}.d.ts`)]
}

/**
 * Find the module specifier of a node that loads a module: an import, an
 * export, an `import()` type, an `import = require()` or a module
 * augmentation.
 *
 * @param node - Node of a declaration file.
 * @returns Module specifier, or undefined if the node loads no module.
 */
function getModuleSpecifier(node: ts.Node): undefined | ts.Node {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
    return node.moduleSpecifier
  }
  if (ts.isExternalModuleReference(node)) {
    return node.expression
  }
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
    return node.argument.literal
  }
  if (ts.isModuleDeclaration(node)) {
    return node.name
  }
  return undefined
}

/**
 * Vite configuration.
 */
export default defineConfig({
  build: {
    rolldownOptions: {
      output: {
        chunkFileNames: '[name]-[hash].js',
        entryFileNames: '[name].js',
        preserveModules: true,
        exports: 'auto',
      },
      experimental: {
        attachDebugInfo: 'none',
      },
      external,
    },
    lib: {
      entry: ['cli/index.ts', 'core/index.ts'],
      formats: ['es'],
    },
    minify: true,
  },
  plugins: [declarations()],
})
