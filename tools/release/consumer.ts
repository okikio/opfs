/**
 * The consumer programs that `verify.ts` writes into a fresh directory for each registry: a behavior fixture, a typed
 * import of every entry point, and a compiler check of the installed declarations. Each function returns program text.
 *
 * @module
 */

export type RegistryType = "npm" | "jsr" | "jsr-npm";
export interface PackageType {
  name: string;
  version: string;
  keys: string[];
}
/** Maps only declared package roots; public subpath suffixes retain their meaning. */
export function installed(name: string, registry: RegistryType): string {
  return registry === "jsr-npm" ? "@jsr/" + name.slice(1).replace("/", "__") : name;
}

/** Generates one portable behavior fixture with explicit registry root mapping. */
export function consumer(registry: RegistryType, packages: readonly PackageType[]): string {
  return `import assert from 'node:assert/strict'
import { realpathSync } from 'node:fs'
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises'
import { isAbsolute,relative,sep } from 'node:path'
import { fileURLToPath } from 'node:url'
const packages = ${JSON.stringify(packages)}
const registry = ${JSON.stringify(registry)}
const versions = new Map(packages.map(p => [p.name, p.version]))
const installed = name => registry === 'jsr-npm' ? '@jsr/' + name.slice(1).replace('/', '__') : name
function spec(name) {
  const parts = name.split('/'), root = parts.slice(0, 2).join('/')
  assert.ok(versions.has(root), 'Undeclared public package: ' + name)
  const suffix = parts.length > 2 ? '/' + parts.slice(2).join('/') : ''
  return registry !== 'jsr' ? installed(root) + suffix : 'jsr:' + root + '@' + versions.get(root) + suffix
}
async function load(name) { return await import(spec(name)) }
function contains(root,file) {
  const result = relative(realpathSync(root),realpathSync(file))
  return result !== '' && result !== '..' && !result.startsWith('..' + sep) && !isAbsolute(result)
}
let entries = 0
const installedPackages = []
for (const pkg of packages) {
  if (registry !== 'jsr') {
    const metadata = JSON.parse(await readFile('node_modules/' + installed(pkg.name) + '/package.json', 'utf8'))
    assert.equal(metadata.name, installed(pkg.name)); assert.equal(metadata.version, pkg.version)
    assert.deepEqual(Object.keys(metadata.exports).sort(),pkg.keys)
    if (registry === 'jsr-npm') assert.ok(Number.isSafeInteger(metadata._jsr_revision) && metadata._jsr_revision > 0,'Generated JSR package must identify its compatibility revision')
    installedPackages.push({name:metadata.name,version:metadata.version,revision:metadata._jsr_revision,exports:pkg.keys})
  }
  for (const key of pkg.keys) {
    const name = pkg.name + (key === '.' ? '' : '/' + key.slice(2))
    const resolved = import.meta.resolve(spec(name))
    if (registry !== 'jsr') {
      const root = fileURLToPath(new URL('./node_modules/' + installed(pkg.name) + '/',import.meta.url))
      assert.ok(contains(root,fileURLToPath(resolved)), name + ' resolves outside installed package: ' + resolved)
    } else {
      // Deno preserves the exact jsr: specifier here before module loading.
      assert.ok(resolved === spec(name) || resolved.startsWith('https://jsr.io/' + pkg.name + '/' + pkg.version + '/'), name + ' resolves outside exact JSR release: ' + resolved)
    }
    await load(name); entries++
  }
}
if (versions.has('@okikio/opfs')) {
  const { createFileSystem } = await load('@okikio/opfs')
  const { createMemoryAdapter } = await load('@okikio/opfs/adapter/memory')
  async function workflow(adapter) {
    const fs = createFileSystem(adapter, { coordination: 'local', disposeAdapter: true })
    const errors = []
    try {
      const bytes = Uint8Array.from({ length: 65537 }, (_, i) => i % 251)
      await fs.writeFile('/state/file.bin', bytes, { parents: true })
      assert.deepEqual(await fs.readFile('/state/file.bin'), bytes)
      assert.deepEqual(await fs.readFile('/state/file.bin', { at: 65530, length: 7 }), bytes.slice(65530))
      await fs.copy('/state/file.bin', '/copy.bin'); await fs.move('/copy.bin', '/moved.bin')
      assert.deepEqual(await fs.readFile('/moved.bin'), bytes); assert.equal(await fs.exists('/copy.bin'), false)
      const handle = await fs.getFileHandle('/moved.bin'), writer = await handle.createWritable({ keepExistingData: true })
      const writeErrors = []
      try { await writer.write({ type: 'write', position: 0, data: new Uint8Array([255]) }) } catch (error) { writeErrors.push(error) }
      try { await writer.abort() } catch (error) { writeErrors.push(error) }
      if (writeErrors.length) throw new AggregateError(writeErrors, 'Writer mutation and abort failed')
      assert.deepEqual(await fs.readFile('/moved.bin'), bytes)
      await assert.rejects(fs.writeFile('/aborted.bin', bytes, { signal: AbortSignal.abort() }), error => error.code === 'aborted')
      assert.equal(await fs.exists('/aborted.bin'), false)
    } catch (error) { errors.push(error) }
    try { await fs.close() } catch (error) { errors.push(error) }
    if (errors.length) throw new AggregateError(errors, 'Filesystem behavior and cleanup failed')
  }
  await workflow(createMemoryAdapter())
  const runtime = typeof Bun !== 'undefined' ? 'bun' : typeof Deno !== 'undefined' ? 'deno' : 'node'
  const native = await load('@okikio/opfs/adapter/' + runtime)
  const directory = await mkdtemp(fileURLToPath(new URL('./native-', import.meta.url)))
  const errors = []
  try { await workflow(native['create' + runtime[0].toUpperCase() + runtime.slice(1) + 'Adapter']({ root: directory })) } catch (error) { errors.push(error) }
  try { await rm(directory, { recursive: true }) } catch (error) { errors.push(error) }
  if (errors.length) throw new AggregateError(errors, 'Native behavior and cleanup failed')
} else {
  const rdf = await load('@okikio/rdf'), nquads = await load('@okikio/rdf/nquads'), turtle = await load('@okikio/rdf/turtle')
  const value = rdf.quad(rdf.namedNode('urn:s'), rdf.namedNode('urn:p'), rdf.literal('quote " 雪', 'ja'))
  const dataset = rdf.dataset([value, value]); assert.equal(dataset.size, 1)
  assert.equal([...dataset.match(value.subject)].length, 1)
  const parsed = []
  for await (const q of nquads.parse([nquads.write(dataset)])) parsed.push(q)
  assert.equal(parsed.length, 1); assert.ok(parsed[0].equals(value))
  const compact = []; for await (const q of turtle.parse('@prefix ex: <urn:> . ex:s ex:p "雪" .')) compact.push(q)
  assert.equal(compact.length, 1); assert.ok(compact[0].equals(rdf.quad(value.subject, value.predicate, rdf.literal('雪'))))
  await assert.rejects(async () => { for await (const q of nquads.parse('<urn:s> <urn:p> "unterminated')) void q })
  assert.equal(await (await load('@okikio/rdf/canon')).canonicalize(dataset), nquads.write(dataset))
  const expanded = await (await load('@okikio/rdf/jsonld')).expand({'@context':{label:'urn:p'},'@id':'urn:s',label:'雪'})
  assert.deepEqual(JSON.parse(JSON.stringify(expanded)),[{'@id':'urn:s','urn:p':[{'@value':'雪'}]}])
  const sparql = await load('@okikio/sparql'), http = await load('@okikio/sparql/http')
  const query = sparql.select(['?value']).where(sparql.triple(value.subject, value.predicate, '?value'))
  let request
  const client = http.create({ endpoint: 'https://endpoint.invalid/query', queryMethod:'get', fetch: async (url, options) => {
    request = {url:String(url), options}
    return new Response(JSON.stringify({head:{vars:['value']},results:{bindings:[{value:{type:'literal',value:'雪','xml:lang':'ja'}}]}}), {headers:{'content-type':'application/sparql-results+json'}})
  }})
  const rows = []; for await (const row of await client.queryBindings(query)) rows.push(row)
  assert.equal(rows.length,1); assert.ok(rows[0].get('value').equals(rdf.literal('雪','ja')))
  assert.equal(new URL(request.url).searchParams.get('query'), query.build().value)
  assert.equal(request.options.method,'GET')
  const sent = request
  await assert.rejects(client.queryBindings(query,{signal:AbortSignal.abort()}), error=>error.kind==='abort')
  assert.equal(request,sent)
  const compiler = await load('@okikio/vocab/compile'), shared = rdf.namedNode('urn:Shared')
  const result = await compiler.compile([{id:'fixture',quads:[rdf.quad(shared,rdf.namedNode(rdf.RDF.type),rdf.namedNode('http://www.w3.org/2000/01/rdf-schema#Class')),rdf.quad(shared,rdf.namedNode(rdf.RDF.type),rdf.namedNode('http://www.w3.org/1999/02/22-rdf-syntax-ns#Property'))]}],{vocabulary:'fixture',namespace:'urn:',prefix:'fixture',rdfImport:spec('@okikio/rdf'),runtimeImport:spec('@okikio/vocab/runtime')})
  assert.equal(result.manifest.generator,'@okikio/vocab/' + versions.get('@okikio/vocab'))
  assert.deepEqual(result.manifest.symbols,[{iri:'urn:Shared',kind:'class',name:'Shared'},{iri:'urn:Shared',kind:'property',name:'FixtureSharedProperty'}])
  const emittedFile = new URL('./emitted-vocabulary.ts',import.meta.url)
  await writeFile(emittedFile,result.source)
  const emitted = await import(emittedFile.href)
  assert.ok(emitted.Shared.equals(shared)); assert.ok(emitted.FixtureSharedProperty.equals(shared))
  const schema = await (await load('@okikio/vocab/schema')).ProductSchema['~standard'].validate({'@type':'Product',name:'Widget'})
  assert.ok(!schema.issues)
  const { Store } = await load('@okikio/triplestore')
  const files = new Map(), directories = new Set(['/']), encoder = new TextEncoder()
  let disposed = 0
  const fs = {
    async exists(path) { return files.has(path) || directories.has(path) },
    async ensureDir(path) { directories.add(path) },
    async *readDir(path) { const prefix = path + '/'; for (const name of files.keys()) if (name.startsWith(prefix) && !name.slice(prefix.length).includes('/')) yield {name:name.slice(prefix.length),kind:'file'} },
    async readText(path) { assert.ok(files.has(path)); return new TextDecoder().decode(files.get(path)) },
    async stat(path) { if (files.has(path)) return {kind:'file',size:files.get(path).length}; assert.ok(directories.has(path)); return {kind:'directory'} },
    async writeFile(path,data) { files.set(path, typeof data === 'string' ? encoder.encode(data) : data.slice()) },
    async close() { disposed++ },
    async dispose() { disposed++ },
    async [Symbol.asyncDispose]() { disposed++ },
    [Symbol.dispose]() { disposed++ },
  }
  let store
  const storeErrors = []
  try {
    store = await Store.open(fs)
    await store.add(value); await store.add(value)
    assert.equal(store.size,1); assert.equal(store.generation,1)
    await store.close(); store = await Store.open(fs)
    assert.equal(store.size,1); assert.ok(store.has(value)); assert.equal(disposed,0)
    await store.delete(value); await store.close(); store = await Store.open(fs)
    assert.equal(store.size,0); assert.equal(store.generation,2)
  } catch(error) { storeErrors.push(error) }
  if (store) try { await store.close() } catch(error) { storeErrors.push(error) }
  try { assert.equal(disposed,0) } catch(error) { storeErrors.push(error) }
  if (storeErrors.length) throw new AggregateError(storeErrors,'Persistent store and cleanup failed')
  async function engineWorkflow(client) {
    const rows = []; for await (const row of await client.queryBindings('SELECT ?v WHERE { <urn:s> <urn:p> ?v }')) rows.push(row)
    assert.equal(rows.length,1); assert.ok(rows[0].get('v').equals(rdf.literal('engine')))
    assert.equal(await client.queryBoolean('ASK { <urn:s> <urn:p> "engine" }'),true)
    const graph = []; for await(const q of await client.queryQuads('CONSTRUCT { <urn:s> <urn:p> ?v } WHERE { <urn:s> <urn:p> ?v }')) graph.push(q)
    assert.equal(graph.length,1); assert.ok(graph[0].equals(rdf.quad(value.subject,value.predicate,rdf.literal('engine'))))
    await client.update('DELETE WHERE { <urn:s> <urn:p> ?v }')
    assert.equal(await client.queryBoolean('ASK { <urn:s> <urn:p> ?v }'),false)
    await client.update('INSERT DATA { <urn:s> <urn:p> "restored" }')
    assert.equal(await client.queryBoolean('ASK { <urn:s> <urn:p> "restored" }'),true)
  }
  const ox = await import(registry !== 'jsr' ? 'oxigraph' : 'npm:oxigraph@0.5.9')
  const nativeStore = new ox.Store(), wrappers = [], engineErrors = []
  try {
    nativeStore.load('<urn:s> <urn:p> "engine" .',{format:'application/n-triples'})
    const tracked = { query(query, options) { const result = nativeStore.query(query, options); if(Array.isArray(result)) for(const row of result) if(row instanceof Map) wrappers.push(...row.values()); else wrappers.push(row); return result }, update(query, options) { return nativeStore.update(query,options) } }
    const client = (await load('@okikio/oxigraph')).create(tracked)
    assert.equal(client.store,tracked); await engineWorkflow(client)
    assert.equal(nativeStore.query('ASK { <urn:s> <urn:p> "restored" }'),true)
  } catch(error) { engineErrors.push(error) }
  for(const term of wrappers) try { term.free() } catch(error) { engineErrors.push(error) }
  try { nativeStore.free() } catch(error) { engineErrors.push(error) }
  if(engineErrors.length) throw new AggregateError(engineErrors,'Oxigraph and owned Wasm cleanup failed')
  const { QueryEngine } = await import(registry !== 'jsr' ? '@comunica/query-sparql-rdfjs' : 'npm:@comunica/query-sparql-rdfjs@5.3.0')
  const { Store: RdfStore } = await import(registry !== 'jsr' ? 'n3' : 'npm:n3@2.1.1')
  const source = new RdfStore([rdf.quad(value.subject,value.predicate,rdf.literal('engine'))]), engine = new QueryEngine()
  const adapter = (await load('@okikio/comunica')).create(engine,{context:()=>({sources:[source]})})
  assert.equal(adapter.engine,engine); await engineWorkflow(adapter)
  assert.equal(source.size,1); assert.ok(source.has(rdf.quad(value.subject,value.predicate,rdf.literal('restored'))))
}
console.log(JSON.stringify({registry, packages, installedPackages, entries, behavior:'pass'}))
`;
}

/** Statically imports every entry and assigns representative public API types in strict consumers. */
export function typed(registry: RegistryType, packages: readonly PackageType[]): string {
  const spec = (pkg: PackageType, key: string): string =>
    registry !== "jsr"
      ? installed(pkg.name, registry) + (key === "." ? "" : "/" + key.slice(2))
      : `jsr:${pkg.name}@${pkg.version}${key === "." ? "" : "/" + key.slice(2)}`;
  const entries = packages.flatMap((pkg) => pkg.keys.map((key) => spec(pkg, key)));
  const header = entries.map((name, index) =>
    `import * as entry${index} from ${JSON.stringify(name)}\nvoid entry${index}`
  ).join("\n");
  const owned = (name: string): string => {
    const pkg = packages.find((pkg) => name === pkg.name || name.startsWith(pkg.name + "/"));
    if (!pkg) throw new Error(`Undeclared typed fixture package ${name}`);
    const key = name === pkg.name ? "." : "." + name.slice(pkg.name.length);
    if (!pkg.keys.includes(key)) throw new Error(`Undeclared typed fixture export ${name}`);
    return JSON.stringify(spec(pkg, key));
  };
  if (packages.some((pkg) => pkg.name === "@okikio/opfs")) {
    return `${header}
import { createFileSystem, type FileSystemType } from ${owned("@okikio/opfs")}
import { createMemoryAdapter } from ${owned("@okikio/opfs/adapter/memory")}
const fs: FileSystemType = createFileSystem(createMemoryAdapter(), {coordination:'local'})
const bytes: Promise<Uint8Array> = fs.readFile('/type-fixture')
const text: Promise<string> = fs.readText('/type-fixture')
const closed: Promise<void> = fs.close()
// @ts-expect-error Byte offsets must be numbers.
const invalidRange = fs.readFile('/type-fixture', {at:'0'})
void bytes; void text; void closed; void invalidRange
`;
  }
  return `${header}
import { namedNode, literal, quad, type Quad } from ${owned("@okikio/rdf")}
import { select, triple, type BindingType, type Queryable } from ${owned("@okikio/sparql")}
import { create } from ${owned("@okikio/sparql/http")}
import { Store, type FileSystemType } from ${owned("@okikio/triplestore")}
import { ProductSchema, type ProductType } from ${owned("@okikio/vocab/schema")}
const value: Quad = quad(namedNode('urn:s'),namedNode('urn:p'),literal('value'))
const client: Queryable = create({endpoint:'https://endpoint.invalid/'})
const rows: Promise<AsyncIterable<BindingType>> = client.queryBindings(select(['?value']).where(triple(value.subject,value.predicate,'?value')))
declare const fs: FileSystemType
const opened: Promise<Store> = Store.open(fs)
const product: ProductType = {'@type':'Product',name:'Widget'}
const validated = ProductSchema['~standard'].validate(product)
// @ts-expect-error Stored RDF subjects must be RDF terms.
const invalidQuad = quad('urn:s',value.predicate,value.object)
// @ts-expect-error A Product node keeps its class discriminator.
const invalidProduct: ProductType = {'@type':'Other'}
void rows; void opened; void validated; void invalidQuad; void invalidProduct
`;
}

/** Uses the pinned compiler's public diagnostics and actual declaration graph. */
export function typecheck(): string {
  return `import assert from 'node:assert/strict'
import ts from 'typescript'
import { realpathSync } from 'node:fs'
const config = ts.getParsedCommandLineOfConfigFile('tsconfig.json',{}, {
  ...ts.sys,
  onUnRecoverableConfigFileDiagnostic(diagnostic) { throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText,'\\n')) }
})
assert.ok(config)
const program = ts.createProgram({rootNames:config.fileNames,options:config.options})
const diagnostics = [...config.errors,...ts.getPreEmitDiagnostics(program)]
if(diagnostics.length) {
  console.error(ts.formatDiagnosticsWithColorAndContext(diagnostics,{getCanonicalFileName:name=>name,getCurrentDirectory:ts.sys.getCurrentDirectory,getNewLine:()=> '\\n'}))
  process.exitCode = 1
} else {
  const sources = program.getSourceFiles().map(file=>realpathSync(file.fileName))
  console.log(JSON.stringify({compiler:ts.version,strict:program.getCompilerOptions().strict,skipLibCheck:program.getCompilerOptions().skipLibCheck,sourceFiles:sources.length}))
}
`;
})
assert.ok(config)
const program = ts.createProgram({rootNames:config.fileNames,options:config.options})
const diagnostics = [...config.errors,...ts.getPreEmitDiagnostics(program)]
if(diagnostics.length) {
  console.error(ts.formatDiagnosticsWithColorAndContext(diagnostics,{getCanonicalFileName:name=>name,getCurrentDirectory:ts.sys.getCurrentDirectory,getNewLine:()=> '\\n'}))
  process.exitCode = 1
} else {
  const sources = program.getSourceFiles().map(file=>realpathSync(file.fileName))
  if(${packages.some((pkg) => pkg.name === "@okikio/opfs")}) {
    const foreign = realpathSync('node_modules/drizzle-orm')
    assert.equal(sources.filter(file=>contains(foreign,file)).length,0,'Public OPFS types must not reach upstream Drizzle dialect declarations')
    const resolved = ts.resolveModuleName(${
    JSON.stringify(installed("@okikio/opfs", registry) + "/driver/drizzle")
  },resolve('types.ts'),config.options,ts.sys,undefined,undefined,ts.ModuleKind.ESNext).resolvedModule
    assert.ok(resolved,'Public Drizzle driver must resolve under the consumer compiler options')
    assert.ok(sources.some(file=>relative(file,realpathSync(resolved.resolvedFileName))===''),'All-entry fixture must include actual resolved Drizzle declarations')
  }
  console.log(JSON.stringify({compiler:ts.version,strict:program.getCompilerOptions().strict,skipLibCheck:program.getCompilerOptions().skipLibCheck,sourceFiles:sources.length,drizzlePublicGraphIsolated:${
    packages.some((pkg) => pkg.name === "@okikio/opfs")
  }}))
}
`;
}
