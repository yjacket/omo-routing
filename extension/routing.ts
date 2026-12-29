// routing: `/routing` opens an interactive editor (omo TUI only) for the model
// chains of ~/.omo/omo.jsonc: every routing node of the installed OMO with its
// builtin chain, the base/profile overrides on top, rungs of providers this
// session is not connected to hidden, and builtin changes since the last
// review flagged. Edits are staged and saved together.
//
//   /routing                the current profile's layer (OMO_PROFILE > OCX_PROFILE >
//                           OPENCODE_CONFIG_DIR tail) with base one Tab away; base alone when none is set
//   /routing -p <name>      that profile's layer (also --profile <name>)
//   /routing --base         base alone, no profile overlay
//   `/routing edit ...` is the same command under its former name.
//
// Resolution mirrors omo-task.js: layers merge base -> [native] -> profile base
// -> profile [native], where a layer without `[native]` uses its legacy
// `[senpi]` section instead; objects deep-merge, arrays replace. Saves are
// applied to the omo.jsonc text at byte offsets, so comments and formatting
// survive; the file from before the session's first save is kept as
// omo.jsonc.bak. Only the session's connected models
// (ctx.modelRegistry.getAvailable()) are read, to hide and offer candidates.

import { existsSync, readFileSync, writeFileSync, copyFileSync, lstatSync, mkdirSync } from "node:fs"
import { join, dirname, resolve } from "node:path"
import { homedir, userInfo } from "node:os"
import { createHash } from "node:crypto"
import { createRequire } from "node:module"
import { pathToFileURL } from "node:url"
import { createContext, runInContext } from "node:vm"
import { isDeepStrictEqual } from "node:util"
import { promoLanesOf, RoutingPolicies } from "./routing-runtime.ts"
import { activePromoLanes, overlayKey, PROMO_LANES } from "./routing-policy.ts"
import type { PromoLane, PromoThresholds } from "./routing-policy.ts"
import { promoMessage, nudge, omoRoot } from "./routing-signals.ts"

/** A DeepSeek lane's minimum discount cycles through these in the `p` menu. */
const PROMO_STEPS: readonly (number | null)[] = [0.9, 0.75, 0.5, null]
const promoStepText = (threshold: number | null): string =>
  threshold === null ? "끔" : `${Math.round(threshold * 100)}% 이상`

/** `cwd` is where OMO looks for project `.omo/omo.jsonc` files (default: ctx.cwd). */
export type Deps = { env?: Record<string, string | undefined>; home?: string; cwd?: string; now?: () => number; fetcher?: typeof fetch }
type PolicyContext = {
  readonly ui?: {
    readonly setStatus?: (key: string, value: string | undefined) => void
    readonly notify?: (message: string, kind: string) => void
  }
  readonly sessionManager?: { readonly getBranch?: () => readonly unknown[] | Promise<readonly unknown[]> }
}

const SKIP_KEYS = new Set(["__proto__", "constructor", "prototype"])
const HARNESS_KEYS = new Set(["[opencode]", "[native]", "[senpi]", "[codex]", "[omo]"])

/** Strip // and /* *\/ comments without touching string literals. */
export function stripJsonc(src: string): string {
  let out = ""
  let i = 0
  let inStr = false
  while (i < src.length) {
    const c = src[i]
    if (inStr) {
      out += c
      if (c === "\\") { out += src[i + 1] ?? ""; i += 2; continue }
      if (c === '"') inStr = false
      i++
      continue
    }
    if (c === '"') { inStr = true; out += c; i++; continue }
    if (c === "/" && src[i + 1] === "/") { while (i < src.length && src[i] !== "\n") i++; continue }
    if (c === "/" && src[i + 1] === "*") { i += 2; while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i++; i += 2; continue }
    out += c
    i++
  }
  return out
}

export function parseJsonc(src: string): any {
  return JSON.parse(stripJsonc(src))
}

const isObj = (v: any): boolean =>
  typeof v === "object" && v !== null && !Array.isArray(v) && Object.prototype.toString.call(v) === "[object Object]"

function cloneValue(v: any): any {
  if (Array.isArray(v)) return v.map(cloneValue)
  if (!isObj(v)) return v
  const out: Record<string, any> = {}
  for (const [k, x] of Object.entries(v)) if (!SKIP_KEYS.has(k)) out[k] = cloneValue(x)
  return out
}

/** omo merge: objects merge recursively, arrays and scalars replace. */
export function mergeConfig(base: any, overlay: any): any {
  const out: Record<string, any> = { ...base }
  for (const [k, v] of Object.entries(overlay ?? {})) {
    if (SKIP_KEYS.has(k)) continue
    const c = cloneValue(v)
    const cur = out[k]
    out[k] = isObj(cur) && isObj(c) ? mergeConfig(cur, c) : c
  }
  return out
}

const nonEmpty = (v: string | undefined): string | undefined => (v === "" ? undefined : v)

/** Same precedence as omo-task.js: OMO_PROFILE > OCX_PROFILE > OPENCODE_CONFIG_DIR ending in profiles/<name>. */
export function resolveProfileName(env: Record<string, string | undefined>): string | undefined {
  const fromDir = (d: string | undefined) => nonEmpty(d?.match(/(?:^|[\\/])profiles[\\/]([^\\/]+)[\\/]*$/)?.[1])
  return nonEmpty(env.OMO_PROFILE) ?? nonEmpty(env.OCX_PROFILE) ?? fromDir(env.OPENCODE_CONFIG_DIR)
}

const withoutSpecial = (cfg: any): any => {
  const out: Record<string, any> = {}
  for (const [k, v] of Object.entries(cfg ?? {})) if (k !== "profiles" && !HARNESS_KEYS.has(k)) out[k] = v
  return out
}
/** OMO renames a layer's legacy `[senpi]` to `[native]` on load and drops it
 * when `[native]` is already there, so exactly one of them applies per layer. */
const harnessSection = (cfg: any): any => {
  const section = isObj(cfg) && Object.hasOwn(cfg, "[native]") ? cfg["[native]"] : cfg?.["[senpi]"]
  return isObj(section) ? section : {}
}

export function profileNames(raw: any): string[] {
  return isObj(raw?.profiles) ? Object.keys(raw.profiles) : []
}

/**
 * Effective config for the native harness: base -> [native] -> profile base ->
 * profile [native] (`[senpi]` standing in for a missing `[native]`). `profile`
 * is the name actually applied (undefined for base or when the named profile
 * does not exist, in which case `warning` is set).
 */
export function applyProfile(raw: any, profile: string | undefined): { config: any; profile?: string; warning?: string } {
  const profiles = isObj(raw?.profiles) ? raw.profiles : {}
  const overlay = profile && isObj(profiles[profile]) ? profiles[profile] : undefined
  const warning = profile && !overlay ? `profile "${profile}" does not exist; showing the base configuration` : undefined
  let merged: any = {}
  for (const layer of [withoutSpecial(raw), harnessSection(raw), withoutSpecial(overlay), harnessSection(overlay)])
    merged = mergeConfig(merged, layer)
  return { config: withoutSpecial(merged), profile: overlay ? profile : undefined, warning }
}

type BuiltinRung = { providers: string[]; model: string; variant?: string }
type BuiltinSection = "categories" | "agents" | "model_profiles"
type BuiltinDefaults = {
  categories: Record<string, BuiltinRung[]>
  agents: Record<string, BuiltinRung[]>
  model_profiles: Record<string, BuiltinRung[]>
  agentCategories: Record<string, string[]>
  categoryModels: Record<string, string>
  descriptions: { categories: Record<string, string>; agents: Record<string, string>; model_profiles: Record<string, string> }
  /** Sections whose installed table could not be read, with the reason. Their
   * rows show configured chains only; the other sections still load. */
  unavailable: Partial<Record<BuiltinSection, string>>
}
export type BuiltinRouting =
  | { status: "loaded"; defaults: BuiltinDefaults; source: string }
  | { status: "unavailable"; reason: string }

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(v => typeof v === "string")
const rungs = (value: unknown): value is BuiltinRung[] => Array.isArray(value) && value.length > 0 && value.every(v =>
  record(v) && strings(v.providers) && v.providers.length > 0 && typeof v.model === "string" && (v.variant === undefined || typeof v.variant === "string"))
const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error)

// OMO's builtin chains are constants inside its minified bundles, and none of its
// exports or runtime hooks hand them out. The bundles are parsed with the
// @babel/parser that omo-ai itself installs, so JS syntax (`!0`, spreads, quoting,
// field order) is read by a JS parser, not a hand-written tokenizer. Tables are
// recognized by AST shape, never by minifier names or category names, and only
// constant data is evaluated. Since 5.1.48 the tables reach that data through
// names (`model:oa.geminiPro`, `model:Rb`, `providers:[...tae]`), which are
// resolved to the constant data the same bundle binds them to. Since 5.1.51 a
// chain can also be passed through one of the bundle's own functions
// (`architect:va([...])`, a launch gate that drops rungs of an unreleased
// model); such a call is run the way the host runs it, with only the bundle's
// constant data and functions in reach (see `bindFunction`).

type AstNode = { type: string; start: number; end: number; [key: string]: any }
type Bundle = {
  file: string
  source: string
  chainTables: AstNode[]
  profileTables: AstNode[]
  /** Objects with a string `name`: category and agent definitions among others. */
  definitions: AstNode[]
  /** Every value bound to `name` by a declaration or a plain `name=` assignment. */
  bindings: Map<string, AstNode[]>
  /** Names changed after binding: compound or member assignment, ++/--, delete,
   * destructuring, for-in/of, or handed to a call that could mutate them. */
  mutated: Set<string>
  /** Names read by `Object.entries`, which hands out their values: bound only
   * to data without nested objects. */
  exposed: Set<string>
  /** Names given a new value other than by a plain `name=` (compound
   * assignment, ++/--, destructuring, for-in/of): a function so named is not
   * the function its definition shows. Handing a function to a call does not
   * change what calling it does, so functions are checked against this. */
  rebound: Set<string>
  context: Record<string, unknown>
}

/** An installed bundle without the expected shape; its sections are reported
 * unavailable rather than guessed. */
class UnsupportedBundle extends Error {}

const keyOf = (property: AstNode): string | undefined =>
  property.type !== "ObjectProperty" || property.computed ? undefined
    : property.key.type === "Identifier" ? property.key.name
      : property.key.type === "StringLiteral" ? property.key.value : undefined
const propertyOf = (node: AstNode, key: string): AstNode | undefined =>
  node.properties.find((property: AstNode) => keyOf(property) === key)?.value
const keysOf = (node: AstNode): (string | undefined)[] => node.properties.map(keyOf)
const isRung = (node: AstNode | null): boolean => node?.type === "ObjectExpression"
  && propertyOf(node, "providers") !== undefined && propertyOf(node, "model") !== undefined
/** A literal chain, or a literal chain handed to a bundle function: `f([...])`. */
const isChain = (node: AstNode | undefined): boolean => node?.type === "CallExpression"
  ? node.callee.type === "Identifier" && node.arguments.length === 1 && isChain(node.arguments[0])
  : node?.type === "ArrayExpression" && node.elements.length > 0 && node.elements.every(isRung)
const isTableOf = (node: AstNode, entry: (value: AstNode) => boolean): boolean => node.type === "ObjectExpression"
  && node.properties.length > 0 && node.properties.every((property: AstNode) => keyOf(property) !== undefined && entry(property.value))
const isProfile = (node: AstNode): boolean => node.type === "ObjectExpression" && isChain(propertyOf(node, "models"))
// The agent table is the one keyed by `explore`: OMO 5.1.168 retired `librarian`
// into `explore` (#17345), so it is no longer a key of that table.
const isAgentTable = (node: AstNode): boolean => keysOf(node).includes("explore")

const CONSTANT_UNARY = new Set(["!", "-", "+", "~", "void"])
const CONSTANT_GLOBALS = new Set(["undefined", "NaN", "Infinity"])
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"])
/** Deterministic, side-effect-free builtins a bundle function may use. Every
 * other global (console, Date, Math, process...) throws when it is reached. */
const PURE_GLOBALS = new Set([...CONSTANT_GLOBALS, "Array", "Object", "String", "Number", "Boolean", "JSON", "Set", "Map"])
const FUNCTION_TYPES = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"])

/** The root name of a plain reference: `name`, `name.key`, `name["key"]`,
 * `name.key[0]`; undefined for anything else (calls, `this`, computed keys). */
function referenceRoot(node: AstNode): string | undefined {
  if (node.type === "Identifier") return node.name
  if (node.type !== "MemberExpression") return undefined
  const key = !node.computed && node.property.type === "Identifier" ? node.property.name
    : node.computed && (node.property.type === "StringLiteral" || node.property.type === "NumericLiteral") ? String(node.property.value)
      : undefined
  return key === undefined || UNSAFE_KEYS.has(key) ? undefined : referenceRoot(node.object)
}

/** Constant data only: literals, operators over constants, arrays, plain
 * objects, and references (a name, member reads of it, array spreads of it)
 * whose roots are collected into `refs` (name -> how it was used, for errors)
 * and must themselves resolve to constant data. A call is accepted only as
 * `name(constant, ...)`, where `name` must resolve to a function of the same
 * bundle (`bindFunction`). Function literals, method calls and every other
 * expression are rejected before anything is evaluated. */
function isConstant(node: AstNode | null, refs: Map<string, string>): boolean {
  if (node === null) return true // array hole
  switch (node.type) {
    case "Identifier":
      if (!CONSTANT_GLOBALS.has(node.name) && !refs.has(node.name)) refs.set(node.name, node.name)
      return true
    case "MemberExpression": {
      const root = referenceRoot(node)
      if (root === undefined) return false
      if (!refs.has(root)) refs.set(root, root)
      return true
    }
    case "StringLiteral": case "NumericLiteral": case "BooleanLiteral": case "NullLiteral": case "BigIntLiteral":
      return true
    case "TemplateLiteral":
      return node.expressions.every((expression: AstNode) => isConstant(expression, refs))
    case "UnaryExpression":
      return CONSTANT_UNARY.has(node.operator) && isConstant(node.argument, refs)
    case "BinaryExpression":
      return node.operator !== "in" && node.operator !== "instanceof" && isConstant(node.left, refs) && isConstant(node.right, refs)
    case "LogicalExpression":
      return isConstant(node.left, refs) && isConstant(node.right, refs)
    case "ConditionalExpression":
      return [node.test, node.consequent, node.alternate].every(part => isConstant(part, refs))
    case "ArrayExpression":
      return node.elements.every((element: AstNode | null) => {
        if (element?.type !== "SpreadElement") return isConstant(element, refs)
        const root = referenceRoot(element.argument)
        if (root === undefined) return false
        refs.set(root, `...${root}`)
        return true
      })
    case "ObjectExpression":
      return node.properties.every((property: AstNode) => keyOf(property) !== undefined && isConstant(property.value, refs))
    case "AssignmentExpression":
      // `providers:u_=[...]` (OMO 5.1.184): the minifier names a shared list at its
      // first use. Its value is the constant on the right; the name joins `refs`, so
      // every binding of it must agree before the table is evaluated.
      if (node.operator !== "=" || node.left.type !== "Identifier") return false
      if (!refs.has(node.left.name)) refs.set(node.left.name, node.left.name)
      return isConstant(node.right, refs)
    case "CallExpression":
      if (node.callee.type !== "Identifier" || CONSTANT_GLOBALS.has(node.callee.name)) return false
      if (!refs.has(node.callee.name)) refs.set(node.callee.name, `${node.callee.name}(...)`)
      return node.arguments.every((argument: AstNode) => argument.type !== "SpreadElement" && isConstant(argument, refs))
    default:
      return false
  }
}

/** Names a function reads from outside itself. Over-approximates what it
 * declares (any name bound anywhere inside counts as local), so a name it
 * shadows is left out and, if reached at run time, is a ReferenceError. */
function freeNames(fn: AstNode): Set<string> {
  const declared = new Set<string>()
  const used = new Set<string>()
  const visit = (node: AstNode, parent?: AstNode, key?: string): void => {
    if (node.type === "Identifier") {
      const label = key === "label"
      const property = key === "property" && !parent?.computed && /MemberExpression$/.test(parent?.type ?? "")
      const objectKey = key === "key" && !parent?.computed
      if (!label && !property && !objectKey) used.add(node.name)
      return
    }
    if (FUNCTION_TYPES.has(node.type) || node.type === "ObjectMethod" || node.type === "ClassMethod") {
      if (node.id) declared.add(node.id.name)
      for (const param of node.params) for (const name of patternNames(param)) declared.add(name)
    } else if (node.type === "VariableDeclarator") for (const name of patternNames(node.id)) declared.add(name)
    else if (node.type === "CatchClause" && node.param) for (const name of patternNames(node.param)) declared.add(name)
    else if (node.type === "ClassDeclaration" && node.id) declared.add(node.id.name)
    for (const [childKey, child] of Object.entries(node))
      for (const item of Array.isArray(child) ? child : [child])
        if (item !== null && typeof item === "object" && typeof item.type === "string") visit(item, node, childKey)
  }
  visit(fn)
  for (const name of declared) used.delete(name)
  return used
}

/** Binds `name` to a function of the bundle, run as the host runs it. OMO
 * passes chains through its own functions (5.1.51: a launch gate that drops the
 * rungs of a model not released yet), so the chain the host routes is that
 * function's result, not its argument. The function is created inside the vm
 * context, every definition of the name must be the same source, and it must
 * not be rebound. Whatever it reads from outside is bound the same way, as
 * constant data or such a function; a name that is neither (a logger, a
 * mutated list, Date, console...) throws when reached, so a path that depends
 * on it leaves the section unsupported instead of guessing. */
function bindFunction(bundle: Bundle, name: string, use: string, definitions: AstNode[], depth: number): void {
  const sources = new Set(definitions.map(definition => bundle.source.slice(definition.start, definition.end)))
  if (sources.size !== 1) throw new UnsupportedBundle(`${bundle.file}: conflicting definitions of ${use}`)
  const [definition] = definitions
  if (definition.async || definition.generator) throw new UnsupportedBundle(`${bundle.file}: ${use} is not a plain function`)
  if (bundle.rebound.has(name)) throw new UnsupportedBundle(`${bundle.file}: ${use} is changed after it is defined`)
  const [source] = sources
  try {
    bundle.context[name] = runInContext(`(${source})`, bundle.context, { timeout: 100 })
  } catch (error) {
    throw new UnsupportedBundle(`${bundle.file}: cannot evaluate ${use}: ${errorText(error)}`)
  }
  // Bound before its own reads, so recursion and mutual references terminate.
  for (const free of freeNames(definition)) {
    if (Object.hasOwn(bundle.context, free)) continue
    try {
      bind(bundle, free, free, depth - 1)
    } catch (error) {
      if (!(error instanceof UnsupportedBundle)) throw error
      if (PURE_GLOBALS.has(free)) continue
      // Defined from inside the context, so the getter belongs to its realm.
      runInContext(`Object.defineProperty(globalThis, ${JSON.stringify(free)}, { get() { throw new ReferenceError(${JSON.stringify(`${free} is not constant data`)}) } })`, bundle.context)
    }
  }
}

/** Binds a referenced name in the bundle's vm context: constant data, or a
 * function of the bundle (`bindFunction`). */
function bind(bundle: Bundle, name: string, use: string, depth: number): void {
  const definitions = bundle.bindings.get(name) ?? []
  if (!definitions.length) throw new UnsupportedBundle(`${bundle.file}: no constant data defines ${use}`)
  if (depth <= 0) throw new UnsupportedBundle(`${bundle.file}: ${use} is nested too deeply`)
  if (definitions.every(definition => FUNCTION_TYPES.has(definition.type))) {
    bindFunction(bundle, name, use, definitions, depth)
    return
  }
  if (bundle.mutated.has(name)) throw new UnsupportedBundle(`${bundle.file}: ${use} is changed after it is defined`)
  const values = new Set(definitions.map(definition => {
    if (!isConstant(definition, new Map()))
      throw new UnsupportedBundle(`${bundle.file}: ${use} is bound to non-constant data at offset ${definition.start}`)
    try {
      return JSON.stringify(evaluate(bundle, definition, depth - 1)) ?? "undefined"
    } catch (error) {
      if (!(error instanceof UnsupportedBundle)) throw error
      throw new UnsupportedBundle(`${bundle.file}: ${use} is bound to non-constant data at offset ${definition.start} (${error.message})`)
    }
  }))
  if (values.size !== 1) throw new UnsupportedBundle(`${bundle.file}: conflicting definitions of ${use}`)
  const [value] = values
  const data = value === "undefined" ? undefined : JSON.parse(value)
  if (bundle.exposed.has(name) && data !== null && typeof data === "object"
    && Object.values(data).some(item => item !== null && typeof item === "object"))
    throw new UnsupportedBundle(`${bundle.file}: ${use} is changed after it is defined`)
  bundle.context[name] = data
}

/** `Object.entries(...)`: reads its argument without changing it (OMO 5.1.100
 * walks its model family table this way), but hands out the values. */
const isEntriesCall = (callee: AstNode): boolean =>
  callee.type === "MemberExpression" && !callee.computed
  && callee.object.type === "Identifier" && callee.object.name === "Object"
  && callee.property.type === "Identifier" && callee.property.name === "entries"

/** Whether a node binds or assigns the name `Object` (a declaration, parameter,
 * class, catch or loop target, `Object.x =`, `globalThis.Object =`): then
 * `Object.entries` may not be the built-in. */
function bindsObject(node: AstNode): boolean {
  const targets: (AstNode | null | undefined)[] = []
  if (node.type === "VariableDeclarator") targets.push(node.id)
  else if (node.type === "CatchClause") targets.push(node.param)
  else if (node.type === "ClassDeclaration" || node.type === "ClassExpression") targets.push(node.id)
  else if (FUNCTION_TYPES.has(node.type) || node.type === "ObjectMethod" || node.type === "ClassMethod") targets.push(node.id, ...node.params)
  else if (node.type === "ForInStatement" || node.type === "ForOfStatement") {
    if (node.left.type !== "VariableDeclaration") targets.push(node.left)
  }
  else if (node.type === "UpdateExpression") targets.push(node.argument)
  else if (node.type === "AssignmentExpression") {
    const left = node.left
    if (left.type === "MemberExpression" && (left.computed
      ? left.property.type === "StringLiteral" && left.property.value === "Object"
      : left.property.type === "Identifier" && left.property.name === "Object")) return true
    targets.push(left)
  }
  return targets.some(target => patternNames(target ?? null).includes("Object"))
}

/** The value of a constant-data node. A referenced name reads the constant data
 * bound to it in the same bundle; minifiers reuse short names across scopes, so
 * every binding of the name must be constant data with the same value, and the
 * name must never be changed after binding. No binding, a non-constant one,
 * differing ones or a mutation are unsupported rather than guessed. */
function evaluate(bundle: Bundle, node: AstNode, depth = 6): unknown {
  const refs = new Map<string, string>()
  if (!isConstant(node, refs))
    throw new UnsupportedBundle(`${bundle.file}: non-constant expression in builtin data at offset ${node.start}`)
  for (const [name, use] of refs) if (!Object.hasOwn(bundle.context, name)) bind(bundle, name, use, depth)
  // Constant data cannot run code; the VM only supplies JS semantics, and the
  // result is copied out of its realm.
  let value: unknown
  try {
    value = runInContext(`(${bundle.source.slice(node.start, node.end)})`, bundle.context, { timeout: 100 })
  } catch (error) {
    throw new UnsupportedBundle(`${bundle.file}: cannot evaluate builtin data at offset ${node.start}: ${errorText(error)}`)
  }
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

/** A constant string property, or undefined when absent or not constant data. */
function textOf(bundle: Bundle, node: AstNode, key: string): string | undefined {
  const value = propertyOf(node, key)
  if (value === undefined || !isConstant(value, new Map())) return undefined
  const text = evaluate(bundle, value)
  return typeof text === "string" ? text : undefined
}

function parseBundle(file: string, source: string, parse: (source: string) => AstNode): Bundle | UnsupportedBundle {
  let program: AstNode
  try {
    program = parse(source)
  } catch (error) {
    return new UnsupportedBundle(`cannot parse ${file}: ${errorText(error)}`)
  }
  const bundle: Bundle = {
    file, source, chainTables: [], profileTables: [], definitions: [], bindings: new Map(), mutated: new Set(),
    exposed: new Set(), rebound: new Set(), context: createContext(Object.create(null)),
  }
  const entriesReads: AstNode[] = []
  let objectBound = false
  const mutate = (target: AstNode | null | undefined, rebinding = true): void => {
    if (!target) return
    if (target.type === "MemberExpression") {
      const root = memberRoot(target)
      if (root !== undefined) bundle.mutated.add(root)
      return
    }
    const names = target.type === "Identifier" ? [target.name] : patternNames(target)
    for (const name of names) {
      bundle.mutated.add(name)
      if (rebinding) bundle.rebound.add(name)
    }
  }
  const stack = [program]
  while (stack.length) {
    const node = stack.pop() as AstNode
    if (!objectBound && bindsObject(node)) objectBound = true
    if (node.type === "VariableDeclarator") {
      if (node.id.type === "Identifier") {
        if (node.init) bundle.bindings.set(node.id.name, [...(bundle.bindings.get(node.id.name) ?? []), node.init])
      } else mutate(node.id)
    } else if (node.type === "AssignmentExpression") {
      if (node.operator === "=" && node.left.type === "Identifier")
        bundle.bindings.set(node.left.name, [...(bundle.bindings.get(node.left.name) ?? []), node.right])
      else mutate(node.left)
    } else if (node.type === "UpdateExpression" || (node.type === "UnaryExpression" && node.operator === "delete")) mutate(node.argument)
    else if (node.type === "ForInStatement" || node.type === "ForOfStatement") {
      if (node.left.type !== "VariableDeclaration") mutate(node.left)
    } else if (node.type === "CallExpression" || node.type === "NewExpression" || node.type === "OptionalCallExpression") {
      const read = node.type === "CallExpression" && isEntriesCall(node.callee)
      for (const argument of node.arguments)
        if (read && argument.type !== "SpreadElement") entriesReads.push(argument)
        else mutate(argument.type === "SpreadElement" ? argument.argument : argument, false)
      // `name.method(...)` may change name in place (push, splice, sort...).
      if (!read && (node.callee.type === "MemberExpression" || node.callee.type === "OptionalMemberExpression")) mutate(node.callee.object, false)
    } else if (node.type === "FunctionDeclaration" && node.id)
      bundle.bindings.set(node.id.name, [...(bundle.bindings.get(node.id.name) ?? []), node])
    if (node.type === "ObjectExpression") {
      if (isTableOf(node, isChain)) bundle.chainTables.push(node)
      else if (isTableOf(node, isProfile)) bundle.profileTables.push(node)
      else if (propertyOf(node, "name")?.type === "StringLiteral") bundle.definitions.push(node)
    }
    for (const child of Object.values(node))
      for (const item of Array.isArray(child) ? child : [child])
        if (item !== null && typeof item === "object" && typeof item.type === "string") stack.push(item)
  }
  for (const argument of entriesReads) {
    if (objectBound) mutate(argument, false)
    else {
      const root = memberRoot(argument)
      if (root !== undefined) bundle.exposed.add(root)
    }
  }
  return bundle
}

/** The name a member chain is read from (`a` in `a.b[c].d`), if any. */
function memberRoot(node: AstNode): string | undefined {
  while (node.type === "MemberExpression" || node.type === "OptionalMemberExpression") node = node.object
  return node.type === "Identifier" ? node.name : undefined
}

/** Every name a destructuring pattern assigns. */
function patternNames(node: AstNode | null): string[] {
  if (!node) return []
  switch (node.type) {
    case "Identifier": return [node.name]
    case "MemberExpression": { const root = memberRoot(node); return root === undefined ? [] : [root] }
    case "ArrayPattern": return node.elements.flatMap(patternNames)
    case "ObjectPattern": return node.properties.flatMap((property: AstNode) => patternNames(property.type === "RestElement" ? property : property.value))
    case "RestElement": return patternNames(node.argument)
    case "AssignmentPattern": return patternNames(node.left)
    default: return []
  }
}

/** The one table of a kind; none or several are unsupported, never chosen by file order. */
function onlyTable(bundle: Bundle, tables: AstNode[], kind: string): Record<string, unknown> {
  if (tables.length !== 1) throw new UnsupportedBundle(`${bundle.file}: expected one builtin ${kind} table, found ${tables.length}`)
  return evaluate(bundle, tables[0]) as Record<string, unknown>
}

function chainTable(bundle: Bundle, tables: AstNode[], kind: string): Record<string, BuiltinRung[]> {
  const table = onlyTable(bundle, tables, kind)
  for (const [name, chain] of Object.entries(table))
    if (!rungs(chain)) throw new UnsupportedBundle(`${bundle.file}: unsupported builtin ${kind} chain ${name}`)
  return table as Record<string, BuiltinRung[]>
}

function readCategories(bundle: Bundle, defaults: BuiltinDefaults): void {
  // Category definitions carry the preferred model that precedes the fallback table.
  const definitions = bundle.definitions.filter(node => {
    const config = propertyOf(node, "config")
    return config?.type === "ObjectExpression" && propertyOf(config, "model") !== undefined
  })
  const names = definitions.map(node => (propertyOf(node, "name") as AstNode).value as string)
  // Tables are told apart by shape, never by a particular category name: OMO
  // renames categories (deep -> deep-low/deep-high).
  const categories = chainTable(bundle, bundle.chainTables.filter(node => !isAgentTable(node)
    && (!names.length || keysOf(node).some(name => name !== undefined && names.includes(name)))), "category")
  const categoryModels: Record<string, string> = {}
  const descriptions: Record<string, string> = {}
  for (const node of definitions) {
    const name = (propertyOf(node, "name") as AstNode).value as string
    const config = propertyOf(node, "config") as AstNode
    const model = textOf(bundle, config, "model")
    if (model === undefined) throw new UnsupportedBundle(`${bundle.file}: unsupported default model for category ${name}`)
    const variant = textOf(bundle, config, "variant")
    categoryModels[name] = variant === undefined ? model : `${model}:${variant}`
    // Role descriptions are context, never routing data: an absent or unreadable
    // description leaves the cell empty instead of inventing one.
    const description = textOf(bundle, node, "description")
    if (description) descriptions[name] = description
  }
  defaults.categories = categories
  defaults.categoryModels = categoryModels
  defaults.descriptions.categories = descriptions
}

function readAgents(bundle: Bundle, defaults: BuiltinDefaults): void {
  const agents = chainTable(bundle, bundle.chainTables.filter(isAgentTable), "agent")
  const agentCategories: Record<string, string[]> = {}
  const descriptions: Record<string, string> = {}
  for (const node of bundle.definitions) {
    const name = (propertyOf(node, "name") as AstNode).value as string
    if (propertyOf(node, "mode")?.value === "subagent") {
      const description = textOf(bundle, node, "description")
      if (description) descriptions[name] = description
    }
    // Some builtin agents route through categories rather than their own table.
    const categories = propertyOf(node, "categories")
    if (categories?.type !== "ArrayExpression") continue
    const value = evaluate(bundle, categories)
    if (!strings(value)) throw new UnsupportedBundle(`${bundle.file}: unsupported categories for agent ${name}`)
    agentCategories[name] = value
  }
  defaults.agents = agents
  defaults.agentCategories = agentCategories
  defaults.descriptions.agents = descriptions
}

function readProfiles(bundle: Bundle, defaults: BuiltinDefaults): void {
  const profiles: Record<string, BuiltinRung[]> = {}
  const descriptions: Record<string, string> = {}
  for (const [name, entry] of Object.entries(onlyTable(bundle, bundle.profileTables, "main model profile"))) {
    if (!record(entry) || !rungs(entry.models)) throw new UnsupportedBundle(`${bundle.file}: unsupported builtin main model profile ${name}`)
    profiles[name] = entry.models
    const label = [entry.description, entry.displayName].find(text => typeof text === "string" && text.trim())
    if (typeof label === "string") descriptions[name] = label
  }
  defaults.model_profiles = profiles
  defaults.descriptions.model_profiles = descriptions
}

/** The @babel/parser installed with OMO, resolved from the install root so the
 * reader follows whatever syntax that OMO build emits. The standalone binary
 * runtime bundles its dependencies into the executable and ships no parser
 * file, so this package's own @babel/parser dependency is used there. */
function omoParser(root: string): (source: string) => AstNode {
  let installed: { parse: (source: string, options: object) => { program: AstNode } }
  try {
    installed = createRequire(join(root, "package.json"))("@babel/parser")
  } catch {
    installed = createRequire(import.meta.url)("@babel/parser")
  }
  const { parse } = installed
  return source => parse(source, { sourceType: "module" }).program
}

// Parsing the bundles takes a few hundred milliseconds, so the result is kept
// until their contents change.
let cached: { key: string; routing: BuiltinRouting } | undefined

/** OMO's launcher exports OMO_BIN. Do not guess a different global installation. */
export function loadBuiltinRouting(env: Record<string, string | undefined>): BuiltinRouting {
  if (!env.OMO_BIN) return { status: "unavailable", reason: "OMO_BIN is not set; installed OMO source cannot be located" }
  const root = omoRoot(env.OMO_BIN)
  const extensions = join(root, "plugin", "extensions")
  const sources = new Map(["omo-task.js", "omo.js"].map(name => {
    const file = join(extensions, name)
    try {
      return [name, readFileSync(file, "utf8")] as const
    } catch (error) {
      return [name, new UnsupportedBundle(`cannot read ${file}: ${errorText(error)}`)] as const
    }
  }))
  const hash = createHash("sha256").update(root)
  for (const source of sources.values()) hash.update("\0").update(typeof source === "string" ? source : source.message)
  const key = hash.digest("hex")
  if (cached?.key === key) return cached.routing

  let parse: (source: string) => AstNode
  try {
    parse = omoParser(root)
  } catch (error) {
    return { status: "unavailable", reason: `cannot load @babel/parser from OMO in ${root} or from omo-routing: ${errorText(error)}` }
  }
  const bundles = new Map([...sources].map(([name, source]) =>
    [name, typeof source === "string" ? parseBundle(join(extensions, name), source, parse) : source] as const))
  const bundle = (name: string): Bundle => {
    const value = bundles.get(name)
    if (value instanceof UnsupportedBundle) throw value
    return value as Bundle
  }
  const defaults: BuiltinDefaults = {
    categories: {}, agents: {}, model_profiles: {}, agentCategories: {}, categoryModels: {},
    descriptions: { categories: {}, agents: {}, model_profiles: {} }, unavailable: {},
  }
  // Each section stands alone: one unreadable table must not hide the others.
  for (const [section, read] of [
    ["categories", () => readCategories(bundle("omo-task.js"), defaults)],
    ["agents", () => readAgents(bundle("omo-task.js"), defaults)],
    ["model_profiles", () => readProfiles(bundle("omo.js"), defaults)],
  ] as const) {
    try {
      read()
    } catch (error) {
      if (!(error instanceof UnsupportedBundle)) throw error
      defaults.unavailable[section] = error.message
    }
  }
  const failures = Object.values(defaults.unavailable)
  const routing: BuiltinRouting = failures.length === 3
    ? { status: "unavailable", reason: [...new Set(failures)].join("; ") }
    : { status: "loaded", defaults, source: extensions }
  cached = { key, routing }
  return routing
}

const builtinModels = (chain: BuiltinRung[]): string[] => chain.flatMap(rung =>
  rung.providers.map(provider => `${provider}/${rung.model}${rung.variant ? `:${rung.variant}` : ""}`))
const builtinDisplay = (chain: BuiltinRung[]): string[] => chain.map(rung =>
  `${rung.providers.length === 1 ? rung.providers[0] : `{${rung.providers.join("|")}}`}/${rung.model}${rung.variant ? `:${rung.variant}` : ""}`)

type ChainSource = "configured" | "builtin" | "configured + builtin" | "categories" | "disabled" | "unresolved"
type ChainSections<T> = { categories: Record<string, T>; agents: Record<string, T>; model_profiles: Record<string, T> }

/** Resolve candidate chains before provider availability/auth checks. Category models
 * replace the singular model; agents prepend it. Empty main profiles override
 * builtins, unlike empty category/agent chains, which still fall back.
 */
export function resolveRouting(config: Record<string, unknown>, builtin: BuiltinRouting) {
  const defaults = builtin.status === "loaded" ? builtin.defaults : undefined
  const effective = mergeConfig({}, config)
  const sources: ChainSections<ChainSource> = { categories: {}, agents: {}, model_profiles: {} }
  const display: ChainSections<string[]> = { categories: {}, agents: {}, model_profiles: {} }
  const fallbacks: ChainSections<string[]> = { categories: {}, agents: {}, model_profiles: {} }
  const fallbackModels: ChainSections<string[]> = { categories: {}, agents: {}, model_profiles: {} }
  for (const section of ["categories", "agents", "model_profiles"] as const) {
    const configured = record(config[section]) ? config[section] : {}
    const builtinEntries = defaults?.[section] ?? {}
    effective[section] = {}
    const names = new Set([...Object.keys(builtinEntries), ...Object.keys(configured), ...(section === "agents" ? Object.keys(defaults?.agentCategories ?? {}) : [])])
    for (const name of names) {
      const entry = record(configured[name]) ? configured[name] : {}
      const defaultChain = builtinEntries[name] ?? []
      let chain = section === "categories" && Array.isArray(entry.models) && entry.models.length
        ? chainOf({ models: entry.models })
        : section === "categories"
          ? chainOf({ model: entry?.model, models: typeof entry?.fallback_models === "string" ? [entry.fallback_models] : entry?.fallback_models })
          : section === "model_profiles" ? chainOf({ models: entry?.models }) : chainOf(entry)
      let source: ChainSource = chain.length || (section === "model_profiles" && Object.hasOwn(configured, name)) ? "configured" : "unresolved"
      if (entry?.disable === true) source = "disabled"
      else if (section === "categories" && !(Array.isArray(entry.models) && entry.models.length) && !entry.model && defaultChain.length) {
        const primary = defaults?.categoryModels[name]
        const prefix = [...(primary ? [primary] : []), ...chain]
        source = chain.length ? "configured + builtin" : "builtin"
        chain = [...prefix, ...builtinModels(defaultChain)]
        display.categories[name] = [...prefix, ...builtinDisplay(defaultChain)]
      } else if (source === "unresolved" && section === "agents" && defaults?.agentCategories[name]) {
        const categories = defaults.agentCategories[name]
        chain = categories.flatMap(category => sources.categories[category] === "disabled" ? [] : effective.categories[category]?.models ?? [])
        display.agents[name] = categories.flatMap(category => sources.categories[category] === "disabled" ? [] : display.categories[category] ?? [])
        source = "categories"
      } else if (source === "unresolved" && defaultChain.length) {
        chain = builtinModels(defaultChain)
        display[section][name] = builtinDisplay(defaultChain)
        source = "builtin"
      }
      if (source === "configured" && section === "agents") {
        const categories = defaults?.agentCategories[name] ?? []
        const live = (category: string) => sources.categories[category] !== "disabled"
        fallbacks.agents[name] = [...categories.filter(live).flatMap(category => display.categories[category] ?? []), ...builtinDisplay(defaultChain)]
        fallbackModels.agents[name] = [...categories.filter(live).flatMap(category => effective.categories[category]?.models ?? []), ...builtinModels(defaultChain)]
      }
      sources[section][name] = source
      display[section][name] ??= chain
      // Materialized model lists are for editing only; provider alternatives stay
      // grouped for display. Never merge these defaults into the raw file.
      effective[section][name] = { ...entry, model: undefined, models: chain }
    }
  }
  const mainSelection = typeof config?.model_profile === "string" ? config.model_profile.trim() || undefined : undefined
  const mainChain = mainSelection?.includes("/") ? [mainSelection] : display.model_profiles[mainSelection ?? ""] ?? []
  return { config: effective, sources, display, fallbacks, fallbackModels, mainSelection, mainChain }
}

/** Chain of an agent/category/model_profile entry as "provider/model:variant" strings. */
export function chainOf(entry: any): string[] {
  if (!isObj(entry)) return []
  const specs = [...(entry.model !== undefined ? [entry.model] : []), ...(Array.isArray(entry.models) ? entry.models : [])]
  return specs
    .map((s) => {
      if (!isObj(s) || typeof s.model !== "string") return s
      const effort = s.reasoning ?? s.variant
      return s.model + (effort ? `:${effort}` : "")
    })
    .filter((s): s is string => typeof s === "string" && s.length > 0)
}

// OMO renamed the subscription providers in 2026-09 (openai-codex ->
// chatgpt-subscription, claude-sdk-oauth -> anthropic-subscription); both
// generations keep the approved short labels.
const PROVIDER_LABELS: ReadonlyMap<string, string> = new Map([
  ["openai-codex", "codex"], ["chatgpt-subscription", "codex"],
  ["claude-sdk-oauth", "claude"], ["anthropic-subscription", "claude"],
  ["github-copilot", "gh"],
])
// Single letters for the efforts that appear in chains; `minimal` and `auto`
// keep their two-letter labels. `off` and `none` share a letter on screen but
// stay separate canonical values everywhere else.
const EFFORT_LABELS: ReadonlyMap<string, string> = new Map([
  ["max", "X"], ["xhigh", "E"], ["high", "H"], ["medium", "M"],
  ["low", "L"], ["off", "O"], ["none", "O"], ["minimal", "mi"], ["auto", "au"],
])

/** Presentation only: never feed labels back into resolution, parsing or writes. */
const labelProvider = (id: string): string => PROVIDER_LABELS.get(id) ?? id
const labelProviderGroup = (group: string): string =>
  group.startsWith("{") && group.endsWith("}")
    ? `{${group.slice(1, -1).split("|").map(labelProvider).join("|")}}`
    : labelProvider(group)
// Only the final colon suffix is an effort; swe-2-high is a model name.
const labelModel = (id: string): string => id.replace(/:([^:]+)$/, (suffix: string, effort: string) =>
  EFFORT_LABELS.has(effort) ? `:${EFFORT_LABELS.get(effort)}` : suffix)

type Rung = { group: string; providers: string[]; id: string }

/** Split one candidate spec into its provider(s) and its canonical model ID
 * (model plus effort). A builtin `{a|b}/model` group is one rung. */
function splitRung(spec: string): Rung | undefined {
  const slash = spec.indexOf("/")
  if (slash < 0) return undefined
  const group = spec.slice(0, slash)
  const providers = group.startsWith("{") && group.endsWith("}") ? group.slice(1, -1).split("|") : [group]
  return { group, providers, id: spec.slice(slash + 1) }
}

function formatChain(chain: readonly string[]): string {
  return chain.length ? chain.map(spec => {
    const rung = splitRung(spec)
    return rung ? `${labelProviderGroup(rung.group)}/${labelModel(rung.id)}` : spec
  }).join(" → ") : "(no chain configured)"
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" })

/** Cell width of plain text (not ANSI-styled terminal output).
 * Ambiguous-width characters, including →, use the usual one-cell setting.
 */
function graphemeWidth(text: string): number {
  if (/\p{Emoji_Presentation}|\p{Extended_Pictographic}\uFE0F|\u20E3/u.test(text)) return 2
  let width = 0
  for (const char of text.replace(/[\p{Mark}\p{Default_Ignorable_Code_Point}]/gu, "")) {
    const cp = char.codePointAt(0) ?? 0
    const wide = cp >= 0x1100 && (
      cp <= 0x115f || cp === 0x2329 || cp === 0x232a ||
      (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
      (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe19) || (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff01 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1b000 && cp <= 0x1b2ff) || (cp >= 0x1f200 && cp <= 0x1f251) ||
      (cp >= 0x20000 && cp <= 0x3fffd))
    width = Math.max(width, wide ? 2 : 1)
  }
  return width
}

const displayWidth = (text: string): number =>
  [...graphemes.segment(text)].reduce((sum, { segment }) => sum + graphemeWidth(segment), 0)

/** A two-cell glyph cannot physically fit a one-cell viewport. Show its code
 * points losslessly instead of clipping it or splitting a grapheme. */
const wrapUnits = (text: string, width: number): { text: string; cells: number }[] =>
  [...graphemes.segment(text)].flatMap(({ segment }) => {
    const cells = graphemeWidth(segment)
    return cells > width
      ? [...[...segment].map(char => `\\u{${char.codePointAt(0)?.toString(16)}}`).join("")].map(text => ({ text, cells: 1 }))
      : [{ text: segment, cells }]
  })

/** Wrap one line, preferring chain arrows, then provider-group `|`, then spaces,
 * then graphemes. Continuations take `indent`; nothing is ever clipped. */
function wrapText(text: string, width: number, indent: string): string[] {
  if (!(width > 0)) return [text]
  const units = wrapUnits(text, width)
  if (units.reduce((sum, unit) => sum + unit.cells, 0) <= width) return [text]
  const out: string[] = []
  let start = 0
  let prefix = ""
  while (start < units.length) {
    let end = start
    let cells = prefix.length
    let space = start
    let arrow = start
    let group = start
    while (end < units.length && cells + units[end].cells <= width) {
      cells += units[end].cells
      if (units[end].text === " ") space = end
      if (units[end].text === "→" && units[end - 1]?.text === " " && units[end + 1]?.text === " ") arrow = end + 1
      if (units[end].text === "|") group = end + 1
      end++
    }
    const cut = end === units.length ? end : arrow > start ? arrow : group > start ? group : space > start ? space : end
    out.push(prefix + units.slice(start, cut).map(unit => unit.text).join("").trimEnd())
    start = cut
    while (units[start]?.text === " ") start++
    prefix = indent
  }
  return out
}

const EMPTY_CELL = "-"

/** A node's configured or builtin role text, shortened to its first sentence
 * so the description column stays a column. Never a guess about routing. */
export function summarize(value: unknown, limit = 60): string {
  if (typeof value !== "string") return ""
  const clean = value.replace(/\s+/gu, " ").trim()
  if (!clean) return ""
  let text = clean.match(/^.*?[.!?。！？](?=\s|$)/u)?.[0] ?? clean
  if (displayWidth(text) > limit) {
    let cut = ""
    for (const { segment } of graphemes.segment(text)) {
      if (displayWidth(cut + segment) > limit - 1) break
      cut += segment
    }
    const space = cut.lastIndexOf(" ")
    text = (space > limit / 2 ? cut.slice(0, space) : cut).trimEnd()
  }
  return text === clean ? text : `${text.replace(/[.,;:]$/u, "")}…`
}

const SECTION_LABELS: Record<BuiltinSection, string> = {
  categories: "category chains", agents: "agent chains", model_profiles: "main model profiles",
}

// ---------------------------------------------------------------------------
// JSONC editing: a position-aware parse of the source so a single value can be
// replaced, inserted, or removed in place without touching anything else.

export type JsoncNode = {
  start: number
  end: number
  kind: "object" | "array" | "scalar"
  members?: { key: string; keyStart: number; value: JsoncNode }[]
}

/** Like stripJsonc but keeps offsets: every comment character becomes a space. */
function blankJsonc(src: string): string {
  let out = ""
  let i = 0
  let inStr = false
  while (i < src.length) {
    const c = src[i]
    if (inStr) {
      out += c
      if (c === "\\") { out += src[i + 1] ?? ""; i += 2; continue }
      if (c === '"') inStr = false
      i++
      continue
    }
    if (c === '"') { inStr = true; out += c; i++; continue }
    if (c === "/" && (src[i + 1] === "/" || src[i + 1] === "*")) {
      const block = src[i + 1] === "*"
      const stop = block ? src.indexOf("*/", i + 2) : src.indexOf("\n", i)
      const end = stop === -1 ? src.length : block ? stop + 2 : stop
      for (let j = i; j < end; j++) out += src[j] === "\n" ? "\n" : " "
      i = end
      continue
    }
    out += c
    i++
  }
  return out
}

/** Parse JSONC into a tree of source ranges. Throws on malformed input. */
export function parseJsoncTree(src: string): JsoncNode {
  const s = blankJsonc(src)
  let i = 0
  const ws = () => { while (i < s.length && /\s/.test(s[i])) i++ }
  const fail = (what: string): never => { throw new Error(`omo.jsonc: ${what} at offset ${i}`) }
  const str = (): string => {
    const start = i
    i++
    while (i < s.length && s[i] !== '"') i += s[i] === "\\" ? 2 : 1
    if (s[i] !== '"') fail("unterminated string")
    i++
    return JSON.parse(s.slice(start, i))
  }
  const value = (): JsoncNode => {
    ws()
    const start = i
    if (s[i] === "{") {
      i++
      const members: NonNullable<JsoncNode["members"]> = []
      ws()
      while (s[i] !== "}") {
        if (s[i] !== '"') fail("expected string key")
        const keyStart = i
        const key = str()
        ws()
        if (s[i] !== ":") fail("expected ':'")
        i++
        const v = value()
        members.push({ key, keyStart, value: v })
        ws()
        if (s[i] === ",") { i++; ws(); continue }
        if (s[i] !== "}") fail("expected ',' or '}'")
      }
      i++
      return { start, end: i, kind: "object", members }
    }
    if (s[i] === "[") {
      i++
      ws()
      while (s[i] !== "]") {
        value()
        ws()
        if (s[i] === ",") { i++; ws(); continue }
        if (s[i] !== "]") fail("expected ',' or ']'")
      }
      i++
      return { start, end: i, kind: "array" }
    }
    if (s[i] === '"') { str(); return { start, end: i, kind: "scalar" } }
    while (i < s.length && !/[\s,\]}]/.test(s[i])) i++
    if (i === start) fail("unexpected character")
    return { start, end: i, kind: "scalar" }
  }
  const root = value()
  ws()
  if (i !== s.length) fail("trailing content")
  return root
}

function nodeAt(root: JsoncNode, path: string[]): JsoncNode | undefined {
  let cur: JsoncNode | undefined = root
  for (const key of path) cur = cur?.members?.find((m) => m.key === key)?.value
  return cur
}

/** Leading whitespace of the line containing `offset`. */
const lineIndent = (src: string, offset: number): string => {
  const ls = src.lastIndexOf("\n", offset - 1) + 1
  return src.slice(ls, offset).match(/^[ \t]*/)?.[0] ?? ""
}

/** Indentation of an object's members and of the object's own line, plus the unit between them. */
function indentOf(src: string, obj: JsoncNode, root: JsoncNode): { inner: string; outer: string } {
  const outer = lineIndent(src, obj.start)
  const first = obj.members?.[0]
  if (first && src.slice(obj.start, first.keyStart).includes("\n")) return { inner: lineIndent(src, first.keyStart), outer }
  const rootFirst = root.members?.[0]
  const unit = rootFirst ? lineIndent(src, rootFirst.keyStart) || "  " : "  "
  return { inner: outer + unit, outer }
}

function fmtValue(v: any, indent: string, unit: string, multiline: boolean): string {
  if (Array.isArray(v)) {
    if (!v.length) return "[]"
    if (!multiline) return `[${v.map((x) => JSON.stringify(x)).join(", ")}]`
    return `[\n${v.map((x) => indent + unit + fmtValue(x, indent + unit, unit, true)).join(",\n")}\n${indent}]`
  }
  if (isObj(v)) {
    const entries = Object.entries(v)
    if (!entries.length) return "{}"
    if (!multiline) return `{ ${entries.map(([k, x]) => `${JSON.stringify(k)}: ${fmtValue(x, indent, unit, false)}`).join(", ")} }`
    return `{\n${entries.map(([k, x]) => `${indent + unit}${JSON.stringify(k)}: ${fmtValue(x, indent + unit, unit, true)}`).join(",\n")}\n${indent}}`
  }
  return JSON.stringify(v)
}

/** Set `path` to `value` in the JSONC text, creating missing objects along the way. */
export function setJsoncPath(src: string, path: string[], value: any): string {
  const root = parseJsoncTree(src)
  if (root.kind !== "object") throw new Error("omo.jsonc: top level is not an object")
  let depth = 0
  let obj = root
  while (depth < path.length) {
    const next = obj.members?.find((m) => m.key === path[depth])?.value
    if (!next || (next.kind !== "object" && depth < path.length - 1)) break
    obj = next
    depth++
  }
  const multiline = (n: JsoncNode) => src.slice(n.start, n.end).includes("\n")
  const unitOf = (inner: string, outer: string) => (inner.length > outer.length ? inner.slice(outer.length) : "  ")
  if (depth === path.length) {
    // exact node exists: replace its text, keeping its inline/multiline style
    const { inner, outer } = indentOf(src, root, root)
    return src.slice(0, obj.start) + fmtValue(value, lineIndent(src, obj.start), unitOf(inner, outer), multiline(obj)) + src.slice(obj.end)
  }
  // insert `path[depth..]` as a nested literal into `obj`
  const { inner, outer } = indentOf(src, obj, root)
  const unit = unitOf(inner, outer)
  let nested: any = value
  for (let k = path.length - 1; k > depth; k--) nested = { [path[k]]: nested }
  const ml = obj.members?.length ? multiline(obj) : true
  const member = `${JSON.stringify(path[depth])}: ${fmtValue(nested, inner, unit, ml)}`
  const last = obj.members?.at(-1)
  if (!last) return src.slice(0, obj.start) + (ml ? `{\n${inner}${member}\n${outer}}` : `{ ${member} }`) + src.slice(obj.end)
  const sep = ml ? `,\n${inner}` : ", "
  return src.slice(0, last.value.end) + sep + member + src.slice(last.value.end)
}

/** Remove the member at `path` from the JSONC text (no-op when absent). Only
 * the member and one separating comma go: comments above, beside or below it,
 * including those of its neighbours, stay; a line the removal leaves blank is dropped. */
export function removeJsoncPath(src: string, path: string[]): string {
  const root = parseJsoncTree(src)
  const parent = nodeAt(root, path.slice(0, -1))
  const idx = parent?.members?.findIndex((m) => m.key === path.at(-1)) ?? -1
  if (!parent?.members || idx < 0) return src
  const blank = blankJsonc(src)
  const commaAfter = (offset: number): number => {
    let i = offset
    while (i < blank.length && /\s/.test(blank[i])) i++
    return blank[i] === "," ? i : -1
  }
  const m = parent.members[idx]
  const next = parent.members[idx + 1]
  const prev = parent.members[idx - 1]
  let start = m.keyStart
  let end = m.value.end
  // A middle member takes its own comma; the last one takes the previous comma.
  const comma = next ? -1 : prev ? commaAfter(prev.value.end) : -1
  if (next) {
    const own = commaAfter(end)
    if (own >= 0) end = own + 1
    while (src[end] === " " || src[end] === "\t") end++
  }
  const lineStart = src.lastIndexOf("\n", start - 1) + 1
  const newline = src.indexOf("\n", end)
  const lineEnd = newline === -1 ? src.length : newline
  if (/^[ \t]*$/.test(src.slice(lineStart, start)) && /^[ \t\r]*$/.test(src.slice(end, lineEnd))) {
    start = lineStart
    end = newline === -1 ? src.length : newline + 1
  }
  const out = src.slice(0, start) + src.slice(end)
  return comma >= 0 ? out.slice(0, comma) + out.slice(comma + 1) : out
}

/** `/routing [--profile <name>|-p <name>|--base]`: the layer to open. */
export function parseEditorArgs(words: readonly string[]): { profile?: string; base: boolean } | string {
  let profile: string | undefined
  let base = false
  for (let i = 0; i < words.length; i++) {
    const word = words[i]
    if (word === "--base") base = true
    else if (word === "--profile" || word === "-p") {
      profile = words[++i]
      if (!profile) return "--profile needs a profile name"
    } else return `"${word}" is not an option; use /routing [--profile <name>|-p <name>|--base]`
  }
  return { profile, base }
}

// ---------------------------------------------------------------------------
// /routing: the interactive editor. The component and everything it uses
// are exported and free of host imports, so the fake harness drives them.

export type Section = "categories" | "agents" | "model_profiles"
const SECTIONS: readonly Section[] = ["categories", "agents", "model_profiles"]
/** The effort suffixes OMO understands on `provider/model:effort`. */
const EFFORTS = new Set(["off", "none", "minimal", "low", "medium", "high", "xhigh", "max", "auto"])

export type Spec = { providers: string[]; model: string; effort?: string }

/** Split `provider/model[:effort]` or a builtin `{a|b}/model[:effort]` group.
 * The final `:x` is an effort only when x is a known effort, so model names
 * such as `swe-2-high` keep their text. */
export function splitSpec(spec: string): Spec | undefined {
  const slash = spec.indexOf("/")
  if (slash <= 0) return undefined
  const group = spec.slice(0, slash)
  const providers = group.startsWith("{") && group.endsWith("}") ? group.slice(1, -1).split("|") : [group]
  const rest = spec.slice(slash + 1)
  const colon = rest.lastIndexOf(":")
  return colon > 0 && EFFORTS.has(rest.slice(colon + 1))
    ? { providers, model: rest.slice(0, colon), effort: rest.slice(colon + 1) }
    : { providers, model: rest }
}

export const joinSpec = (provider: string, model: string, effort?: string): string =>
  `${provider}/${model}${effort ? `:${effort}` : ""}`

const labelSpec = (spec: string): string => formatChain([spec])

export type ModelInfo = { provider: string; id: string; name: string; reasoning: boolean; source: unknown }
/** The models this session can run. `known: false` means the registry could not
 * be read: nothing is hidden and nothing can be picked. */
export type Availability = { known: boolean; providers: string[]; models: Map<string, ModelInfo>; reason?: string }

/** Connected models from `ctx.modelRegistry.getAvailable()`, the list OMO
 * filters builtin rungs with. Providers keep the registry's order. */
export function availabilityOf(registry: any): Availability {
  const unknown = (reason: string): Availability => ({ known: false, providers: [], models: new Map(), reason })
  if (typeof registry?.getAvailable !== "function") return unknown("no model registry in this context")
  let list: unknown
  try {
    list = registry.getAvailable()
  } catch (error) {
    return unknown(`the model registry failed: ${errorText(error)}`)
  }
  if (!Array.isArray(list)) return unknown("the model registry returned no model list")
  const providers: string[] = []
  const models = new Map<string, ModelInfo>()
  for (const model of list) {
    if (!record(model) || typeof model.provider !== "string" || typeof model.id !== "string") continue
    if (!providers.includes(model.provider)) providers.push(model.provider)
    models.set(`${model.provider}/${model.id}`, {
      provider: model.provider, id: model.id,
      name: typeof model.name === "string" && model.name ? model.name : model.id,
      reasoning: model.reasoning === true, source: model,
    })
  }
  return { known: true, providers, models }
}

export type RungView = { visible: boolean; connected: string[]; hidden: string[]; unknown: boolean }

/** One candidate in this session: which of its providers are connected, and
 * whether a connected provider lacks that model id. */
export function rungView(spec: string, availability: Availability): RungView {
  const parts = splitSpec(spec)
  if (!parts || !availability.known) return { visible: true, connected: parts?.providers ?? [], hidden: [], unknown: false }
  const connected = parts.providers.filter(provider => availability.providers.includes(provider))
  return {
    visible: connected.length > 0,
    connected,
    hidden: parts.providers.filter(provider => !connected.includes(provider)),
    unknown: connected.length > 0 && !connected.some(provider => availability.models.has(`${provider}/${parts.model}`)),
  }
}

/** A provider group narrowed to its connected providers, for display. */
function connectedSpec(spec: string, view: RungView): string {
  if (!view.hidden.length || !view.connected.length) return spec
  const rest = spec.slice(spec.indexOf("/") + 1)
  return `${view.connected.length === 1 ? view.connected[0] : `{${view.connected.join("|")}}`}/${rest}`
}

const THINKING_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"]
export type ThinkingLevelsOf = (model: unknown) => readonly string[] | undefined

/** Efforts to offer for a model: the host's own `getSupportedThinkingLevels`
 * when it could be loaded, else a conservative reading of the model metadata
 * (xhigh/max only when the model's level map names them). An unknown model is
 * offered every effort OMO accepts. */
export function effortLevels(model: ModelInfo | undefined, host?: ThinkingLevelsOf): string[] {
  if (!model) return ["off", ...THINKING_LEVELS]
  try {
    const levels = host?.(model.source)
    if (Array.isArray(levels) && levels.length && levels.every(level => typeof level === "string")) return [...levels]
  } catch {
    // the metadata reading below still applies
  }
  if (!model.reasoning) return ["off"]
  const map = (model.source as any)?.thinkingLevelMap
  return THINKING_LEVELS.filter(level => !record(map)
    ? level !== "xhigh" && level !== "max"
    : map[level] !== null && (level !== "xhigh" && level !== "max" || map[level] !== undefined))
}

/** `getSupportedThinkingLevels` from the pi-ai copy the installed OMO runs,
 * imported from its file (package exports are not assumed). */
export async function hostThinkingLevels(env: Record<string, string | undefined>): Promise<ThinkingLevelsOf | undefined> {
  if (!env.OMO_BIN) return undefined
  const root = omoRoot(env.OMO_BIN)
  // npm nests omo-ai's dependencies under it; a bun global install hoists them beside it.
  const file = [join(root, "node_modules"), dirname(root)]
    .flatMap(modules => [join(modules, "@code-yeongyu", "senpi", "node_modules"), modules])
    .map(dir => join(dir, "@earendil-works", "pi-ai", "dist", "models.js")).find(path => existsSync(path))
  if (!file) return undefined
  try {
    const loaded = await import(pathToFileURL(file).href)
    return typeof loaded.getSupportedThinkingLevels === "function" ? loaded.getSupportedThinkingLevels : undefined
  } catch {
    return undefined
  }
}

/** One config layer: base (`profile` undefined) or one profile. */
export type LayerRef = { profile?: string }

const layerObject = (raw: any, layer: LayerRef): any => layer.profile === undefined ? raw : pathValue(raw, ["profiles", layer.profile])
/** The harness section OMO applies for a layer, as applyProfile reads it. */
function harnessKey(layer: any): string | undefined {
  if (!isObj(layer)) return undefined
  if (Object.hasOwn(layer, "[native]")) return isObj(layer["[native]"]) ? "[native]" : undefined
  return isObj(layer["[senpi]"]) ? "[senpi]" : undefined
}
const pathValue = (value: any, path: readonly string[]): any =>
  path.reduce((current, key) => (isObj(current) && Object.hasOwn(current, key) ? current[key] : undefined), value)
const samePath = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((key, i) => key === b[i])

/** Where a node lives in one layer: the locations defining it now (layer root,
 * harness section) and the one a write targets: the harness section, else
 * the root when it already holds routing keys, else
 * a new `[native]`. */
function entryLocations(raw: any, layer: LayerRef, section: Section, name: string) {
  const prefix = layer.profile === undefined ? [] : ["profiles", layer.profile]
  const object = layerObject(raw, layer)
  const key = harnessKey(object)
  const root = [...prefix, section, name]
  const harness = key ? [...prefix, key, section, name] : undefined
  // A `[native]` that is present but not an object still hides `[senpi]` (OMO
  // applies it as empty); a write replaces it with an object, never adds a twin key.
  const blocked = key === undefined && isObj(object) && Object.hasOwn(object, "[native]")
  const target = harness ?? (!blocked && ["categories", "agents", "model_profiles"].some(k => isObj(object?.[k]))
    ? root : [...prefix, "[native]", section, name])
  return {
    target,
    existing: [root, ...(harness ? [harness] : [])].filter(path => isObj(pathValue(raw, path))),
    reset: blocked ? [...prefix, "[native]"] : undefined,
  }
}

/** One layer's own entry for a node: its root definition merged with its harness section's. */
export function layerEntry(raw: any, layer: LayerRef, section: Section, name: string): Record<string, any> | undefined {
  const { existing } = entryLocations(raw, layer, section, name)
  return existing.length ? existing.reduce((merged, path) => mergeConfig(merged, pathValue(raw, path)), {}) : undefined
}

/** What one layer sets for a node: its own chain (by OMO's rules for that
 * section) and its `disable` flag; undefined when the layer does not name it. */
export type Override = { chain?: string[]; disable?: boolean }
export function overrideOf(section: Section, entry: Record<string, any> | undefined): Override | undefined {
  if (!entry) return undefined
  const chain = section === "categories"
    ? Array.isArray(entry.models) && entry.models.length ? chainOf({ models: entry.models })
      : chainOf({ model: entry.model, models: typeof entry.fallback_models === "string" ? [entry.fallback_models] : entry.fallback_models })
    : section === "model_profiles" ? chainOf({ models: entry.models }) : chainOf(entry)
  return {
    ...(chain.length || (section === "model_profiles" && Array.isArray(entry.models)) ? { chain } : {}),
    ...(typeof entry.disable === "boolean" ? { disable: entry.disable } : {}),
  }
}

/** A staged change to one node in one layer. `chain`: the new candidates;
 * `null` drops this layer's chain so the node follows base or OMO's builtin;
 * absent leaves it. `disable`: true/false, or `null` to drop the key. */
export type EditorDraft = { profile?: string; section: Section; name: string; chain?: string[] | null; disable: boolean | null }

type EditOp = { remove: string[] } | { set: string[]; value: unknown }

/** The edits one draft makes. The layer ends up with exactly the drafted
 * routing: `model` and `fallback_models` go wherever the layer defines the node
 * (they would precede or extend `models`); `models` stays only at the target. */
function draftOps(raw: any, draft: EditorDraft): { ops: EditOp[]; prune: string[][] } {
  const { target, existing, reset } = entryLocations(raw, { profile: draft.profile }, draft.section, draft.name)
  const ops: EditOp[] = []
  if (reset && ((Array.isArray(draft.chain) && draft.chain.length) || draft.disable !== null)) ops.push({ set: reset, value: {} })
  const specs = Array.isArray(draft.chain) ? [...new Set(draft.chain)] : draft.chain
  // OMO's agent resolver does not parse a ":effort" suffix in string rungs: write { model, variant }.
  const chain = specs && draft.section === "agents" ? specs.map(spec => {
    const parsed = splitSpec(spec)
    if (!parsed?.effort) return spec
    const slash = spec.indexOf("/")
    return { model: `${spec.slice(0, slash)}/${parsed.model}`, variant: parsed.effort }
  }) : specs
  if (chain !== undefined) {
    for (const path of existing) {
      ops.push({ remove: [...path, "model"] }, { remove: [...path, "fallback_models"] })
      if (!(chain?.length && samePath(path, target))) ops.push({ remove: [...path, "models"] })
    }
    if (chain?.length) ops.push({ set: [...target, "models"], value: chain })
  }
  for (const path of existing) if (draft.disable === null || !samePath(path, target)) ops.push({ remove: [...path, "disable"] })
  if (draft.disable !== null) ops.push({ set: [...target, "disable"], value: draft.disable })
  return { ops, prune: [...existing, target] }
}

const emptyObject = (value: unknown): boolean => isObj(value) && Object.keys(value as object).length === 0

/** Apply drafts to omo.jsonc text in place: comments, key order and the style
 * of untouched values survive, and an entry left empty is removed. */
export function applyDrafts(src: string, drafts: readonly EditorDraft[]): string {
  let text = src
  for (const draft of drafts) {
    const { ops, prune } = draftOps(parseJsonc(text), draft)
    for (const op of ops) text = "remove" in op ? removeJsoncPath(text, op.remove) : setJsoncPath(text, op.set, op.value)
    for (const path of prune) if (emptyObject(pathValue(parseJsonc(text), path))) text = removeJsoncPath(text, path)
  }
  return text
}

/** The same edits on a parsed config: what the editor shows before saving. */
export function applyDraftsToConfig(raw: any, drafts: readonly EditorDraft[]): any {
  const out = cloneValue(isObj(raw) ? raw : {})
  const parentOf = (path: readonly string[], create: boolean): any => {
    let current = out
    // Own keys only: `__proto__` and friends would reach Object.prototype.
    if (path.some(key => SKIP_KEYS.has(key))) {
      if (create) throw new Error(`refusing to edit through the key ${path.find(key => SKIP_KEYS.has(key))}`)
      return undefined
    }
    for (const key of path.slice(0, -1)) {
      if (!Object.hasOwn(current, key) || !isObj(current[key])) {
        if (!create) return undefined
        current[key] = {}
      }
      current = current[key]
    }
    return current
  }
  for (const draft of drafts) {
    const { ops, prune } = draftOps(out, draft)
    for (const op of ops) {
      if ("remove" in op) delete parentOf(op.remove, false)?.[op.remove[op.remove.length - 1]]
      else parentOf(op.set, true)[op.set[op.set.length - 1]] = cloneValue(op.value)
    }
    for (const path of prune) if (emptyObject(pathValue(out, path))) delete parentOf(path, false)?.[path[path.length - 1]]
  }
  return out
}

const ROUTING_KEYS = ["model_profile", "model_profiles", "categories", "agents"] as const

/** The configured routing of an effective config, copied verbatim. */
const pickRouting = (config: unknown): Record<string, unknown> => {
  const out: Record<string, unknown> = {}
  for (const key of ROUTING_KEYS) if (record(config) && Object.hasOwn(config, key)) out[key] = cloneValue(config[key])
  return out
}

const ownValue = (value: unknown, key: string): unknown => (record(value) && Object.hasOwn(value, key) ? value[key] : undefined)

/** Path of the first difference between two values, undefined when equal. */
function firstDifference(want: unknown, got: unknown, path = ""): string | undefined {
  if (isDeepStrictEqual(want, got)) return undefined
  if (record(want) && record(got))
    for (const key of new Set([...Object.keys(want), ...Object.keys(got)])) {
      const found = firstDifference(ownValue(want, key), ownValue(got, key), path ? `${path}.${key}` : key)
      if (found) return found
    }
  return path || "(root)"
}

/** Why `name` cannot become a new profile of `raw`, or undefined. `name` must
 * already be trimmed. Duplicates are exact: profile names are JSON keys. */
export function validateProfileName(name: string, raw: unknown): string | undefined {
  if (!name) return "프로필 이름을 입력하세요"
  if (SKIP_KEYS.has(name) || HARNESS_KEYS.has(name)) return `"${name}"은 예약된 이름이라 쓸 수 없습니다`
  if (/[\s/\\\p{Cc}]/u.test(name)) return "프로필 이름에는 공백, 제어 문자, / 와 \\ 를 쓸 수 없습니다"
  if (!record(raw)) return "omo.jsonc의 최상위가 객체가 아니라 프로필을 추가할 수 없습니다"
  if (Object.hasOwn(raw, "profiles") && !isObj(raw.profiles)) return "omo.jsonc의 profiles가 객체가 아니라 프로필을 추가할 수 없습니다"
  if (profileNames(raw).includes(name)) return `프로필 "${name}"이 이미 있습니다`
  return undefined
}

/** Why a profile holding `routing` would not resolve to exactly `routing` once
 * added to `raw` (an overlay cannot delete what base sets), or undefined. */
function snapshotMismatch(raw: unknown, name: string, routing: Record<string, unknown>): string | undefined {
  const applied = applyProfile(raw, name)
  const difference = applied.profile === name ? firstDifference(routing, pickRouting(applied.config)) : "(profile)"
  return difference === undefined ? undefined
    : `프로필로 표현할 수 없습니다 (${difference}): base에 남아 있는 설정이 이 프로필에서 지워지지 않습니다. 변경을 base에 먼저 저장하거나 u로 취소하세요`
}

const withProfile = (raw: Record<string, unknown>, name: string, routing: Record<string, unknown>): Record<string, unknown> =>
  ({ ...raw, profiles: { ...(record(raw.profiles) ? raw.profiles : {}), [name]: { "[native]": routing } } })

/** The configured routing the editor shows for `profile` (undefined: base)
 * with `drafts` applied, as the content of a new profile: model_profile,
 * model_profiles, categories and agents of the merged config, verbatim (hidden
 * providers, metadata and object rungs included, no builtin default added).
 * Never touches `raw`. */
export function snapshotRouting(raw: unknown, drafts: readonly EditorDraft[], profile: string | undefined): { routing: Record<string, unknown> } | { error: string } {
  let routing: Record<string, unknown>
  try {
    routing = pickRouting(applyProfile(applyDraftsToConfig(raw, drafts), profile).config)
  } catch (error) {
    return { error: errorText(error) }
  }
  const error = snapshotMismatch(withProfile(record(raw) ? raw : {}, "\u0000snapshot", routing), "\u0000snapshot", routing)
  return error ? { error } : { routing }
}

/** `src` with `profiles.<name>["[native]"] = routing` added and nothing else
 * changed. The name is checked against `src` itself, and the profile must
 * resolve to exactly `routing` there; otherwise this throws. */
export function applySnapshot(src: string, name: string, routing: Record<string, unknown>): string {
  const invalid = validateProfileName(name, parseJsonc(src))
  if (invalid) throw new Error(invalid)
  const next = setJsoncPath(src, ["profiles", name], { "[native]": routing })
  const mismatch = snapshotMismatch(parseJsonc(next), name, routing)
  if (mismatch) throw new Error(mismatch)
  return next
}

export type SaveResult =
  | { status: "saved"; text: string; diskText?: string; count: number; backup?: string }
  | { status: "external-change" }
  | { status: "error"; message: string }

/** Write drafts to the config file. `openedText` (the file as the editor read
 * it) guards against silently overwriting an edit made meanwhile; the result
 * must parse, the previous file is kept as `.bak`, a missing file is created. */
export function saveConfig(options: { path: string; openedText?: string; drafts: readonly EditorDraft[]; confirmExternal?: boolean; backup?: boolean; profile?: { name: string; routing: Record<string, unknown> }; policies?: RoutingPolicies; builtin?: BuiltinRouting }): SaveResult {
  const { path, openedText, drafts } = options
  let current: string | undefined
  try {
    current = existsSync(path) ? readFileSync(path, "utf8") : undefined
  } catch (error) {
    return { status: "error", message: `cannot read ${path}: ${errorText(error)}` }
  }
  if (current !== openedText && !options.confirmExternal) return { status: "external-change" }
  let next: string
  let baseBefore: string
  try {
    baseBefore = current === undefined ? "{\n}\n" : options.policies?.base(current, path) ?? current
    next = options.profile ? applySnapshot(baseBefore, options.profile.name, options.profile.routing) : applyDrafts(baseBefore, drafts)
    parseJsonc(next)
  } catch (error) {
    return { status: "error", message: `refusing to write ${path}: ${errorText(error)}` }
  }
  // `backup: false` keeps an existing .bak, e.g. the file as it was before an
  // editor session's first save.
  const backup = current !== undefined && options.backup !== false
  let diskText: string | undefined
  try {
    if (options.policies && options.builtin) {
      diskText = options.policies.write({ path, base: next, current, baseBefore, builtin: options.builtin, backup })
    } else {
      if (current === undefined) mkdirSync(dirname(path), { recursive: true })
      else if (backup) copyFileSync(path, `${path}.bak`)
      writeFileSync(path, next, "utf8")
    }
  } catch (error) {
    return { status: "error", message: `cannot write ${path}: ${errorText(error)}` }
  }
  return { status: "saved", text: next, ...(diskText === undefined ? {} : { diskText }), count: drafts.length, ...(backup ? { backup: `${path}.bak` } : {}) }
}

export type EditorNode = {
  section: Section
  name: string
  /** `section:name`; stable across edits. */
  key: string
  label: string
  description: string
  /** OMO's builtin chain for this node in the installed build, if it has one. */
  builtin?: { display: string[]; models: string[] }
  base?: Override
  profile?: Override
  effective: { display: string[]; models: string[]; source: string }
  /** Absent from a readable builtin table: a node only the user defines. */
  userOnly: boolean
  readOnly?: string
}

/** Every routing node the editor lists: the selected main profile, then the
 * categories and agents that are builtin or configured in either layer, each
 * with its builtin chain, both layers' overrides and the effective chain. */
export function editorNodes(input: { raw: any; profile?: string; builtin: BuiltinRouting }): EditorNode[] {
  const { raw, profile, builtin } = input
  const defaults = builtin.status === "loaded" ? builtin.defaults : undefined
  const baseline = defaults ? resolveRouting({}, builtin) : undefined
  const resolved = resolveRouting(applyProfile(raw, profile).config, builtin)
  const node = (section: Section, name: string, label: string): EditorNode => {
    const builtinDisplay = baseline && Object.hasOwn(baseline.display[section], name) ? baseline.display[section][name] : undefined
    const configured = (resolved.config as any)[section]?.[name]
    return {
      section, name, key: `${section}:${name}`, label,
      description: summarize(configured?.description ?? configured?.display_name ?? defaults?.descriptions[section][name], 160) || EMPTY_CELL,
      ...(builtinDisplay ? { builtin: { display: builtinDisplay, models: (baseline?.config as any)[section]?.[name]?.models ?? [] } } : {}),
      base: overrideOf(section, layerEntry(raw, {}, section, name)),
      ...(profile === undefined ? {} : { profile: overrideOf(section, layerEntry(raw, { profile }, section, name)) }),
      effective: { display: resolved.display[section][name] ?? [], models: configured?.models ?? [], source: resolved.sources[section][name] ?? "unresolved" },
      userOnly: defaults !== undefined && !(section in defaults.unavailable) && !builtinDisplay,
    }
  }
  const fixedMain = (text: string): EditorNode => ({
    section: "model_profiles", name: "", key: "main", label: "main", description: EMPTY_CELL,
    effective: { display: resolved.mainChain, models: [], source: "configured pin" }, userOnly: false, readOnly: text,
  })
  const selection = resolved.mainSelection
  const nodes: EditorNode[] = [
    !selection ? fixedMain("model_profile이 설정되지 않았습니다: 메인 세션은 OMO 기본 동작을 따릅니다 (이 편집기는 선택 자체는 바꾸지 않음)")
      : selection.includes("/") ? fixedMain(`model_profile이 모델을 직접 고정합니다: ${selection}`)
      : node("model_profiles", selection, `main (${selection})`),
  ]
  for (const section of ["categories", "agents"] as const)
    for (const name of Object.keys(resolved.display[section]).sort()) nodes.push(node(section, name, name))
  return nodes
}

/** The state word of a node while editing a layer (`profile` undefined = base). */
export function nodeState(node: EditorNode, profile?: string): string {
  if (node.readOnly) return "-"
  if (node.effective.source === "disabled") return "비활성"
  if ((profile === undefined ? node.base : node.profile)?.chain) return "커스텀"
  if (profile !== undefined && node.base?.chain) return "base"
  return node.builtin ? "빌트인" : "없음"
}

/** The chain an edit starts from in a layer: the layer's own chain when it has
 * one, else what it inherits (base, then OMO's builtin) without the rungs of
 * unconnected providers unless `showHidden`. */
export function workingChain(node: EditorNode, profile: string | undefined, availability: Availability, showHidden: boolean): string[] {
  const own = profile === undefined ? node.base : node.profile
  // A category with only fallback_models runs builtin primary + those + builtin rungs.
  const merged = node.effective.source === "configured + builtin"
  if (own?.chain?.length && !merged) return [...own.chain]
  // An agent with no chain of its own runs the configured chains of its categories.
  const viaCategories = node.effective.source === "categories" && !(profile !== undefined && node.base?.chain?.length)
  const inherited = merged || viaCategories ? node.effective.models
    : profile !== undefined && node.base?.chain?.length ? node.base.chain : node.builtin?.models ?? []
  return showHidden ? [...inherited] : inherited.filter(spec => rungView(spec, availability).visible)
}

/** Problems in a candidate list: adjacent rungs that differ only in effort
 * (limits are per account, so they are no fallback), ids the connected
 * providers do not list, and a list with no connected candidate at all. */
export function chainWarnings(chain: readonly string[], availability: Availability): string[] {
  const out: string[] = []
  chain.forEach((spec, index) => {
    const here = splitSpec(spec)
    const next = index + 1 < chain.length ? splitSpec(chain[index + 1]) : undefined
    if (here && next && here.model === next.model && here.providers.join("|") === next.providers.join("|") && here.effort !== next.effort)
      out.push(`${index + 1}·${index + 2}번: 같은 모델 ${here.model}의 effort만 다릅니다 (한도가 계정 단위라 폴백 효과가 없음)`)
    if (rungView(spec, availability).unknown) out.push(`${index + 1}번: ${spec}은 연결된 모델 목록에 없습니다`)
  })
  if (chain.length && availability.known && !chain.some(spec => rungView(spec, availability).visible))
    out.push("연결된 후보가 하나도 없어 이 노드는 실행되지 않습니다")
  return out
}

/** Warnings for a node's effective chain; OMO's own builtin chains are only
 * checked for having no connected candidate. */
export function nodeWarnings(node: EditorNode, availability: Availability): string[] {
  if (node.readOnly || node.effective.source === "disabled") return []
  const warnings = chainWarnings(node.effective.models, availability)
  return node.effective.source === "configured" || node.effective.source === "configured + builtin"
    ? warnings : warnings.filter(warning => warning.startsWith("연결된 후보"))
}

/** The builtin routing a user last reviewed, kept beside omo.jsonc. */
export type Snapshot = { version: 1; omo?: string; reviewedAt: string; sections: Partial<Record<Section, Record<string, string[]>>> }
export type DriftEntry = { kind: "new" | "changed" | "removed"; before?: string[]; after?: string[] }
export type Drift = { since?: string; count: number; sections: Partial<Record<Section, Record<string, DriftEntry>>> }

export const snapshotPath = (home: string): string => join(home, ".omo", "routing-builtin-snapshot.json")

/** The installed OMO version, from the package the launcher belongs to. */
export function omoVersion(env: Record<string, string | undefined>): string | undefined {
  if (!env.OMO_BIN) return undefined
  try {
    const version = JSON.parse(readFileSync(join(omoRoot(env.OMO_BIN), "package.json"), "utf8")).version
    return typeof version === "string" ? version : undefined
  } catch {
    return undefined
  }
}

/** The installed builtin routing as display chains. Sections the loader could
 * not read are left out, so they are never compared or overwritten. */
export function builtinSnapshot(builtin: BuiltinRouting, omo?: string, now = new Date()): Snapshot {
  const sections: Snapshot["sections"] = {}
  if (builtin.status === "loaded") {
    const { defaults } = builtin
    const baseline = resolveRouting({}, builtin)
    if (!("categories" in defaults.unavailable)) sections.categories = { ...baseline.display.categories }
    if (!("agents" in defaults.unavailable)) {
      const names = [...new Set([...Object.keys(defaults.agents), ...Object.keys(defaults.agentCategories)])].sort()
      sections.agents = Object.fromEntries(names.map(name => [name, [
        ...(defaults.agents[name] ? builtinDisplay(defaults.agents[name]) : []),
        ...(defaults.agentCategories[name] ? [`categories: ${defaults.agentCategories[name].join(", ")}`] : []),
      ]]))
    }
    if (!("model_profiles" in defaults.unavailable))
      sections.model_profiles = Object.fromEntries(Object.entries(defaults.model_profiles).map(([name, chain]) => [name, builtinDisplay(chain)]))
  }
  return { version: 1, ...(omo ? { omo } : {}), reviewedAt: now.toISOString(), sections }
}

/** What changed between the reviewed snapshot and the installed build, for
 * sections both could read. */
export function snapshotDrift(reviewed: Snapshot, current: Snapshot): Drift {
  const drift: Drift = { ...(reviewed.omo ? { since: reviewed.omo } : {}), count: 0, sections: {} }
  for (const section of SECTIONS) {
    const before = reviewed.sections[section]
    const after = current.sections[section]
    if (!before || !after) continue
    const entries: Record<string, DriftEntry> = {}
    for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
      const a = Object.hasOwn(before, name) ? before[name] : undefined
      const b = Object.hasOwn(after, name) ? after[name] : undefined
      const kind = !a ? "new" : !b ? "removed" : JSON.stringify(a) !== JSON.stringify(b) ? "changed" : undefined
      if (kind) entries[name] = { kind, ...(a ? { before: a } : {}), ...(b ? { after: b } : {}) }
    }
    if (Object.keys(entries).length) {
      drift.sections[section] = entries
      drift.count += Object.keys(entries).length
    }
  }
  return drift
}

/** The new review baseline: the current build, keeping previously reviewed
 * sections the current build could not read. */
export const mergeSnapshot = (reviewed: Snapshot | undefined, current: Snapshot): Snapshot =>
  ({ ...current, sections: { ...reviewed?.sections, ...current.sections } })

/** The stored snapshot, or undefined when absent or not a snapshot. */
export function readSnapshot(path: string): Snapshot | undefined {
  try {
    const value = JSON.parse(readFileSync(path, "utf8"))
    if (!record(value) || value.version !== 1 || !record(value.sections)) return undefined
    for (const [section, entries] of Object.entries(value.sections))
      if (!SECTIONS.includes(section as Section) || !record(entries) || !Object.values(entries).every(strings)) return undefined
    return value as Snapshot
  } catch {
    return undefined
  }
}

export function writeSnapshot(path: string, snapshot: Snapshot): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8")
}

const driftName = (section: Section, name: string): string =>
  section === "categories" ? name : section === "agents" ? `agent:${name}` : `main:${name}`
const driftNames = (drift: Drift, kind: DriftEntry["kind"]): string[] =>
  SECTIONS.flatMap(section => Object.entries(drift.sections[section] ?? {})
    .filter(([, entry]) => entry.kind === kind).map(([name]) => driftName(section, name)))

export type ProjectConfig = { path: string; dir: string; problem?: string }

const hasRouting = (config: any): boolean => isObj(config) && (
  ["categories", "agents", "model_profile", "model_profiles"].some(key => Object.hasOwn(config, key))
  || ["[native]", "[senpi]"].some(key => hasRouting(config[key]))
  || (isObj(config.profiles) && Object.values(config.profiles).some(hasRouting)))

const isLink = (path: string): boolean => {
  try {
    return lstatSync(path).isSymbolicLink()
  } catch {
    return false
  }
}

/** Project configs OMO also merges for sessions started in `cwd`: the
 * `.omo/omo.jsonc` (else `omo.json`) of `cwd` and each parent up to, not
 * including, `home`; symlinks are skipped as OMO skips them. Only files that
 * set routing (or cannot be read) are returned. */
export function projectConfigs(cwd: string, home: string): ProjectConfig[] {
  const same = (a: string, b: string): boolean => process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b
  const stop = resolve(home)
  const found: ProjectConfig[] = []
  let dir = resolve(cwd)
  for (let depth = 0; depth < 256 && !same(dir, stop); depth++) {
    const omo = join(dir, ".omo")
    const file = isLink(omo) ? undefined : ["omo.jsonc", "omo.json"].map(name => join(omo, name)).find(path => {
      try {
        return lstatSync(path).isFile()
      } catch {
        return false
      }
    })
    if (file) {
      try {
        if (hasRouting(parseJsonc(readFileSync(file, "utf8")))) found.push({ path: file, dir })
      } catch (error) {
        found.push({ path: file, dir, problem: errorText(error) })
      }
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return found
}

export const projectNotice = (config: ProjectConfig): string => config.problem === undefined
  ? `프로젝트 설정 ${config.path}도 라우팅을 정합니다: ${config.dir} 아래에서 시작한 세션에서는 이 설정이 ~/.omo/omo.jsonc 위에 덮입니다`
  : `프로젝트 설정 ${config.path}을 읽지 못했습니다 (${config.problem}): 라우팅을 정한다면 OMO가 적용합니다`

const RAW_KEYS: Record<string, string> = {
  "\x1b[A": "up", "\x1bOA": "up", "\x1b[B": "down", "\x1bOB": "down",
  "\x1b[C": "right", "\x1bOC": "right", "\x1b[D": "left", "\x1bOD": "left",
  "\x1b[1;2A": "shift-up", "\x1b[1;2B": "shift-down",
  "\x1b[5~": "pgup", "\x1b[6~": "pgdn",
  "\x1b[H": "home", "\x1bOH": "home", "\x1b[1~": "home", "\x1b[F": "end", "\x1bOF": "end", "\x1b[4~": "end",
  // "\b" is decided in decodeKey (Windows Terminal sends it for ctrl+Backspace).
  "\r": "enter", "\n": "enter", "\x1b": "esc", "\t": "tab", "\x7f": "backspace", "\x1b[3~": "delete",
}
const SELECT_BINDINGS = [
  ["tui.select.up", "up"], ["tui.select.down", "down"], ["tui.select.pageUp", "pgup"],
  ["tui.select.pageDown", "pgdn"], ["tui.select.confirm", "enter"], ["tui.select.cancel", "esc"],
] as const
const CSI_U_KEYS: Record<number, string> = { 8: "backspace", 9: "tab", 13: "enter", 27: "esc", 127: "backspace" }

type KeyMatcher = { matches?(data: string, id: string): boolean }

/** One key press as the editor names it (`up`, `enter`, `ch:a`, ...), from legacy,
 * xterm or kitty (CSI u) sequences; the host's select keybindings count too.
 * Printable keys held with ctrl/alt/super are ignored, never read as letters. */
export function decodeKey(data: string, keybindings?: KeyMatcher, env: Record<string, string | undefined> = process.env): string | undefined {
  if (Object.hasOwn(RAW_KEYS, data)) return RAW_KEYS[data]
  // ^H is Backspace, except under Windows Terminal, which sends it for
  // ctrl+Backspace (pi-tui reads it the same way).
  if (data === "\b") return env.WT_SESSION ? undefined : "backspace"
  for (const [id, key] of SELECT_BINDINGS) {
    try {
      if (keybindings?.matches?.(data, id)) return key
    } catch {
      // a host without that binding id
    }
  }
  // kitty CSI u (`code;mods u`) and xterm modifyOtherKeys (`27;mods;code ~`).
  const csi = data.startsWith("\x1b[27;") ? /^(\d+);(\d+)~$/.exec(data.slice(5))?.slice(1).reverse()
    : data.startsWith("\x1b[") ? /^(\d+)(?::\d+)*(?:;(\d+)(?::\d+)*)?u$/.exec(data.slice(2))?.slice(1) : undefined
  if (csi) {
    const code = Number(csi[0])
    // Caps Lock (64) and Num Lock (128) are not held keys; pi-tui masks them too.
    const modifiers = (Number(csi[1] ?? "1") - 1) & ~(64 | 128)
    // Held ctrl/alt/super never edit: ctrl+Backspace is not Backspace.
    if ((modifiers & ~1) !== 0) return undefined
    if (CSI_U_KEYS[code]) return CSI_U_KEYS[code]
    if (code < 32) return undefined
    const char = String.fromCodePoint(code)
    return `ch:${modifiers & 1 ? char.toUpperCase() : char}`
  }
  return [...data].length === 1 && data >= " " ? `ch:${data}` : undefined
}

/** Exactly `width` terminal cells: padded with spaces, or cut with `…`. */
export function fitCells(text: string, width: number): string {
  if (width <= 0) return ""
  const cells = displayWidth(text)
  if (cells <= width) return text + " ".repeat(width - cells)
  let out = ""
  let used = 0
  for (const { segment } of graphemes.segment(text)) {
    const size = graphemeWidth(segment)
    if (used + size > width - 1) break
    out += segment
    used += size
  }
  return `${out}…${" ".repeat(Math.max(0, width - used - 1))}`
}
const padCells = (text: string, width: number): string => text + " ".repeat(Math.max(0, width - displayWidth(text)))

type Painter = { fg?(color: string, text: string): string; bold?(text: string): string }
type Tone = "info" | "success" | "warning" | "error"
type Confirm = "discard" | "external" | "follow-all" | undefined
type ChainMode = { kind: "chain"; key: string; cursor: number }
type PickerMode = { kind: "picker"; key: string; rung: number; add: boolean; filter: string; pick: number }
type EffortMode = { kind: "effort"; key: string; rung: number; action: "add" | "replace" | "effort"; provider: string; model: string; options: string[]; pick: number }
type ProfilesMode = { kind: "profiles"; cursor: number }
type NameMode = { kind: "name"; text: string }
/** Confirmation before applying a saved profile: row 0 cancels, row 1 applies. */
type ApplyMode = { kind: "apply"; name: string; pick: number }
type EditorMode = { kind: "list" } | ChainMode | PickerMode | EffortMode | ProfilesMode | NameMode | ApplyMode
type Item = { text: string; color?: string; bold?: boolean; header?: boolean }

/** Bracketed-paste markers a terminal may wrap pasted text in. */
const PASTE_START = "\x1b[200~"
const PASTE_END = "\x1b[201~"
const NO_EFFORT = "(없음)"
const TONES: Record<Tone, string> = { info: "accent", success: "success", warning: "warning", error: "error" }
/** Detail pane height: description, builtin, previous builtin, base, profile, effective, two warnings. */
const DETAIL_ROWS = 8
/** Overlay placement for ctx.ui.custom; the component lays itself out to the
 * same height. Not full height: omo renders inline below the shell prompt, so
 * until a session fills the terminal the top rows of the frame are off-screen,
 * and a centered overlay needs that much room above it (history search uses 80% too). */
export const EDITOR_OVERLAY = { width: "96%", maxHeight: "80%", minWidth: 40, margin: 1 } as const
/** Descriptions are prompt prose; markdown emphasis only clutters a cell. */
const plainText = (text: string): string => text.replace(/\*\*|__|`/g, "")
/** Why a reload waits while the editor is open (the host shows it as "Hot-reload deferred: …"). */
export const EDITOR_RELOAD_VETO = "the /routing editor is open; the reload runs when it closes"
const EDITOR_HEIGHT = 0.8
const draftKey = (profile: string | undefined, section: Section, name: string): string => `${profile ?? ""}\u0000${section}\u0000${name}`

/** A confirmed request to apply a saved profile: the editor closes with it and
 * hands over what a reopened editor needs if the host does not reload. */
export type ApplyRequest = { name: string; drafts: EditorDraft[]; layer?: string }
export type EditorResult = { saved: number; profiles?: string[]; apply?: ApplyRequest }
/** What a reopened editor takes over from the one that asked to apply a profile. */
export type EditorResume = { drafts: readonly EditorDraft[]; layer?: string; saved: number; profiles: readonly string[]; message?: string }

export type EditorOptions = {
  /** The parsed config as opened (or `{}` when there is no file). */
  raw: any
  builtin: BuiltinRouting
  availability: Availability
  /** The profile layer, when one is edited besides base; the editor opens on it. */
  profile?: string
  omo?: string
  drift?: Drift
  warnings?: readonly string[]
  /** Editing always uses raw base chains; these callbacks are display-only. */
  policies?: {
    view: () => {
      lanes: PromoThresholds; active: readonly PromoLane[]
      switchProfile: string | null; switching: boolean; summary: string; lines: readonly string[]
    }
    setPromoLane: (lane: PromoLane, threshold: number | null) => void
    setSwitchProfile: (name: string | null) => void
  }
  policyConfig?: (raw: unknown) => unknown
  configPath?: string
  levels?: (model: ModelInfo | undefined) => string[]
  save: (drafts: EditorDraft[], confirmExternal: boolean) => SaveResult
  /** Writes a new profile holding `routing`; the editor's drafts are not part of the file write. */
  saveProfile?: (name: string, routing: Record<string, unknown>, confirmExternal: boolean) => SaveResult
  /** Called when applying an existing profile was confirmed: the reason it cannot
   * be applied right now, or undefined when the editor may close with the request. */
  selectProfile?: (name: string) => string | undefined
  /** The profile the running session resolves from its environment, shown in the profile menu. */
  active?: string
  /** Pending edits and counters of an editor whose apply request the host did not carry out. */
  resume?: EditorResume
  markReviewed?: () => Drift
  done: (result: EditorResult) => void
  rows?: () => number
  requestRender?: () => void
}

/** The `/routing edit` overlay: a pi-tui component (render/handleInput/
 * invalidate). It never touches files itself: saving and marking the builtin
 * reviewed go through the callbacks. */
export class RoutingEditor {
  private readonly options: EditorOptions
  private readonly theme: Painter | undefined
  private readonly keybindings: KeyMatcher | undefined
  private raw: any
  private readonly drafts = new Map<string, EditorDraft>()
  private layer: string | undefined
  private showHidden = false
  private mode: EditorMode = { kind: "list" }
  private cursor = 0
  private readonly scrolls: Record<string, number> = {}
  private listRows = 10
  private message: { text: string; tone: Tone } | undefined
  private confirm: Confirm
  private saved = 0
  /** Profiles saved from this editor, in order (not counted in `saved`). */
  private readonly profilesSaved: string[] = []
  private drift: Drift | undefined
  private version = 0
  private cache: { version: number; nodes: EditorNode[]; applied?: EditorNode[] } | undefined

  constructor(options: EditorOptions, theme?: Painter, keybindings?: KeyMatcher) {
    this.options = options
    this.theme = theme
    this.keybindings = keybindings
    this.raw = isObj(options.raw) ? options.raw : {}
    this.layer = options.profile
    this.drift = options.drift
    const resume = options.resume
    if (resume) {
      for (const draft of resume.drafts) this.drafts.set(draftKey(draft.profile, draft.section, draft.name), structuredClone(draft))
      this.layer = resume.layer
      this.saved = resume.saved
      this.profilesSaved.push(...resume.profiles)
      if (resume.message) this.say(resume.message, "warning")
    }
  }

  invalidate(): void {
    this.cache = undefined
  }

  /** Staged drafts, in the order they were made. */
  pending(): EditorDraft[] {
    return [...this.drafts.values()]
  }

  handleInput(data: string): void {
    const mode = this.mode
    // Pasted text, without the bracketed-paste markers a terminal may add.
    const pasted = data.startsWith(PASTE_START) && data.endsWith(PASTE_END) ? data.slice(PASTE_START.length, -PASTE_END.length) : data
    if ((mode.kind === "picker" || mode.kind === "name") && [...pasted].length > 1 && [...pasted].every(char => char >= " " && char !== "\x7f")) {
      this.confirm = undefined
      this.message = undefined
      if (mode.kind === "picker") {
        mode.filter += pasted
        mode.pick = 0
      } else mode.text += pasted
    } else {
      const key = decodeKey(data, this.keybindings)
      if (key !== undefined) this.dispatch(key)
    }
    this.options.requestRender?.()
  }

  private dispatch(key: string): void {
    const confirm = this.confirm
    this.confirm = undefined
    this.message = undefined
    const mode = this.mode
    if (mode.kind === "list") this.listKey(key, confirm)
    else if (mode.kind === "chain") this.chainKey(key, mode, confirm)
    else if (mode.kind === "picker") this.pickerKey(key, mode)
    else if (mode.kind === "profiles") this.profilesKey(key, mode)
    else if (mode.kind === "name") this.nameKey(key, mode, confirm)
    else if (mode.kind === "apply") this.applyKey(key, mode)
    else this.effortKey(key, mode)
  }

  private nodes(): EditorNode[] {
    if (this.cache?.version === this.version) return this.cache.nodes
    const raw = this.drafts.size ? applyDraftsToConfig(this.raw, this.pending()) : this.raw
    const nodes = editorNodes({ raw, profile: this.options.profile, builtin: this.options.builtin })
    const applied = this.options.policyConfig
      ? editorNodes({ raw: this.options.policyConfig(raw), profile: this.options.profile, builtin: this.options.builtin }) : undefined
    this.cache = { version: this.version, nodes, applied }
    return nodes
  }

  private appliedNode(node: EditorNode): EditorNode {
    return this.cache?.applied?.find(candidate => candidate.key === node.key) ?? node
  }

  private changed(): void {
    this.version++
    this.cache = undefined
  }

  private node(key: string): EditorNode | undefined {
    return this.nodes().find(node => node.key === key)
  }

  private editChain(node: EditorNode): string[] {
    return workingChain(node, this.layer, this.options.availability, this.showHidden)
  }

  /** Whether dropping this layer's chain leaves something to follow. */
  private canFollow(node: EditorNode): boolean {
    return node.builtin !== undefined || (this.layer !== undefined && !!node.base?.chain?.length)
  }

  private say(text: string, tone: Tone = "info"): void {
    this.message = { text, tone }
  }

  private layerLabel(): string {
    return this.layer === undefined ? "base" : `profile ${this.layer}`
  }

  private dirty(node: EditorNode): boolean {
    return this.drafts.has(draftKey(undefined, node.section, node.name))
      || (this.options.profile !== undefined && this.drafts.has(draftKey(this.options.profile, node.section, node.name)))
  }

  private driftOf(node: EditorNode): DriftEntry | undefined {
    const entries = this.drift?.sections[node.section]
    return entries && Object.hasOwn(entries, node.name) ? entries[node.name] : undefined
  }

  /** Stage a change for the current layer; a draft that ends up equal to what
   * the layer already says is dropped. */
  private stage(node: EditorNode, change: { chain?: string[] | null; disable?: boolean | null }): void {
    const key = draftKey(this.layer, node.section, node.name)
    const original = overrideOf(node.section, layerEntry(this.raw, { profile: this.layer }, node.section, node.name))
    const draft: EditorDraft = {
      ...(this.drafts.get(key) ?? {
        ...(this.layer === undefined ? {} : { profile: this.layer }),
        section: node.section, name: node.name, disable: original?.disable ?? null,
      }),
      ...change,
    }
    if (Array.isArray(draft.chain) && !draft.chain.length) draft.chain = null
    const sameChain = draft.chain === undefined
      || (draft.chain === null ? !original?.chain : JSON.stringify(draft.chain) === JSON.stringify(original?.chain))
    if (sameChain && (draft.disable ?? undefined) === original?.disable) this.drafts.delete(key)
    else this.drafts.set(key, draft)
    this.changed()
  }

  private updateChain(node: EditorNode, next: string[]): boolean {
    if (!next.length && !this.canFollow(node)) {
      this.say("빌트인 기본값이 없는 노드라 마지막 모델은 지울 수 없습니다", "warning")
      return false
    }
    this.stage(node, { chain: next.length ? next : null })
    return true
  }

  private follow(node: EditorNode): void {
    if (node.readOnly) {
      this.say(node.readOnly, "warning")
      return
    }
    if (!this.canFollow(node)) {
      this.say("빌트인 기본값이 없는 노드라 따를 대상이 없습니다", "warning")
      return
    }
    this.stage(node, { chain: null })
    this.say(this.layer !== undefined && node.base?.chain?.length
      ? `${node.label}: 이 레이어의 체인을 지웁니다, base 설정을 따릅니다`
      : `${node.label}: 이 레이어의 체인을 지웁니다, OMO 빌트인 기본값을 따릅니다 (업데이트도 따라감)`)
  }

  /** `R`: every node this layer sets a chain or `disable` for follows again, once
   * confirmed by a second `R`. Nodes with nothing to follow keep their settings. */
  private followAll(confirmed: boolean): void {
    const owned = this.nodes().filter(node => {
      const own = this.layer === undefined ? node.base : node.profile
      return !node.readOnly && (own?.chain !== undefined || own?.disable !== undefined)
    })
    const targets = owned.filter(node => this.canFollow(node))
    const target = this.layer === undefined ? "OMO 빌트인 기본값" : "base와 OMO 빌트인 설정"
    if (!targets.length) {
      this.say(`${this.layerLabel()}: 지울 체인이나 비활성 설정이 없습니다`)
      return
    }
    if (!confirmed) {
      this.confirm = "follow-all"
      this.say(`${this.layerLabel()}: 노드 ${targets.length}개의 체인과 비활성 설정을 지우고 ${target}을 따릅니다. R을 한 번 더 누르면 적용 (다른 키: 취소)`, "warning")
      return
    }
    for (const node of targets) this.stage(node, node.section === "model_profiles" ? { chain: null } : { chain: null, disable: null })
    const kept = owned.filter(node => !targets.includes(node)).map(node => node.label)
    this.say(`${this.layerLabel()}: 노드 ${targets.length}개가 ${target}을 따릅니다 (s 저장, u 노드별 취소)${kept.length ? `. 빌트인이 없어 그대로 둔 노드: ${kept.join(", ")}` : ""}`)
  }

  private toggleDisable(node: EditorNode): void {
    if (node.readOnly || node.section === "model_profiles") {
      this.say("main은 비활성화할 수 없습니다", "warning")
      return
    }
    const disabled = node.effective.source === "disabled"
    if (disabled && this.layer === undefined && node.profile?.disable === true) {
      this.say(`profile ${this.options.profile}에서 비활성화되어 있습니다: Tab으로 그 레이어로 가서 바꾸세요`, "warning")
      return
    }
    const lower = this.layer !== undefined && node.base?.disable === true
    this.stage(node, { disable: disabled ? (lower ? false : null) : true })
    this.say(`${node.label}: ${disabled ? "다시 사용" : "비활성화"}`)
  }

  private undo(node: EditorNode): void {
    if (!this.drafts.delete(draftKey(this.layer, node.section, node.name))) {
      this.say("이 레이어에서 취소할 변경이 없습니다")
      return
    }
    this.changed()
    this.say(`${node.label}: ${this.layerLabel()} 변경을 취소했습니다`)
  }

  private toggleHidden(): void {
    this.showHidden = !this.showHidden
    this.say(`미연결 프로바이더 후보를 ${this.showHidden ? "표시합니다" : "숨깁니다"}`)
  }

  private switchLayer(): void {
    if (this.options.profile === undefined) {
      this.say("편집할 프로필이 없어 base만 편집합니다")
      return
    }
    this.layer = this.layer === undefined ? this.options.profile : undefined
    this.changed()
    this.say(`편집 레이어: ${this.layerLabel()}`)
  }

  private markReviewed(): void {
    if (!this.drift?.count || !this.options.markReviewed) {
      this.say("확인할 빌트인 변경이 없습니다")
      return
    }
    try {
      this.drift = this.options.markReviewed()
    } catch (error) {
      this.say(`스냅샷을 쓰지 못했습니다: ${errorText(error)}`, "error")
      return
    }
    this.say("빌트인 변경을 확인 처리했습니다: 다음 비교 기준이 지금 설치된 OMO가 됩니다", "success")
  }

  private save(confirmed: boolean): void {
    const drafts = this.pending()
    if (!drafts.length) {
      this.say("저장할 변경이 없습니다")
      return
    }
    let result: SaveResult
    try {
      result = this.options.save(drafts, confirmed)
    } catch (error) {
      this.say(`저장하지 못했습니다: ${errorText(error)}`, "error")
      return
    }
    if (result.status === "external-change") {
      this.confirm = "external"
      this.say("omo.jsonc가 편집기를 연 뒤 바뀌었습니다. s를 한 번 더 누르면 지금 파일에 이 변경을 적용합니다 (다른 키: 취소)", "warning")
      return
    }
    if (result.status === "error") {
      this.say(result.message, "error")
      return
    }
    this.raw = parseJsonc(result.text)
    this.drafts.clear()
    this.saved += result.count
    this.changed()
    this.say(`저장했습니다: ${result.count}건 (${this.options.configPath ?? "omo.jsonc"}${result.backup ? ", 이전 파일은 .bak" : ""}). 편집기를 닫으면 OMO가 다시 불러와 적용합니다 (자동 반영이 꺼져 있으면 /reload)`, "success")
  }

  private close(confirmed: boolean): void {
    if (this.drafts.size && !confirmed) {
      this.confirm = "discard"
      this.say(`저장 안 된 변경 ${this.drafts.size}건: q/Esc를 한 번 더 누르면 버리고 닫습니다 (s: 저장)`, "warning")
      return
    }
    this.options.done({ saved: this.saved, ...(this.profilesSaved.length ? { profiles: [...this.profilesSaved] } : {}) })
  }

  private listKey(key: string, confirm: Confirm): void {
    const nodes = this.nodes()
    const node = nodes[this.cursor]
    const last = Math.max(0, nodes.length - 1)
    const page = Math.max(1, this.listRows - 2)
    switch (key) {
      case "up": this.cursor = Math.max(0, this.cursor - 1); return
      case "down": this.cursor = Math.min(last, this.cursor + 1); return
      case "pgup": this.cursor = Math.max(0, this.cursor - page); return
      case "pgdn": this.cursor = Math.min(last, this.cursor + page); return
      case "home": this.cursor = 0; return
      case "end": this.cursor = last; return
      case "enter": case "right":
        if (!node) return
        if (node.readOnly) {
          this.say(node.readOnly, "warning")
          return
        }
        this.mode = { kind: "chain", key: node.key, cursor: 0 }
        return
      case "ch:r": if (node) this.follow(node); return
      case "ch:R": this.followAll(confirm === "follow-all"); return
      case "ch:x": if (node) this.toggleDisable(node); return
      case "ch:u": if (node) this.undo(node); return
      case "ch:h": this.toggleHidden(); return
      case "tab": this.switchLayer(); return
      case "ch:c": this.markReviewed(); return
      case "ch:p": this.mode = { kind: "profiles", cursor: 0 }; return
      case "ch:s": this.save(confirm === "external"); return
      case "ch:q": case "esc": this.close(confirm === "discard"); return
    }
  }

  /** The profile menu: row 0 saves the current routing as a new profile, then the existing profiles. */
  private profilesKey(key: string, mode: ProfilesMode): void {
    const names = profileNames(this.raw)
    const policies = this.options.policies
    const last = names.length + (policies ? PROMO_LANES.length + 1 : 0)
    switch (key) {
      case "up": mode.cursor = Math.max(0, mode.cursor - 1); return
      case "down": mode.cursor = Math.min(last, mode.cursor + 1); return
      case "home": case "pgup": mode.cursor = 0; return
      case "end": case "pgdn": mode.cursor = last; return
      case "enter": case "right": {
        if (policies && mode.cursor > names.length) {
          try {
            const view = policies.view()
            const lane = PROMO_LANES[mode.cursor - names.length - 1]?.key
            if (lane) {
              const next = PROMO_STEPS[(PROMO_STEPS.indexOf(view.lanes[lane]) + 1) % PROMO_STEPS.length]
              policies.setPromoLane(lane, next)
              this.say(`DeepSeek ${lane} ${promoStepText(next)}`, "success")
            } else {
              const next = names[(view.switchProfile === null ? -1 : names.indexOf(view.switchProfile)) + 1] ?? null
              policies.setSwitchProfile(next)
              this.say(`리셋 공지 때 전환 ${next ?? "끔"}`, "success")
            }
            this.changed()
          } catch (error) {
            this.say(errorText(error), "error")
          }
          return
        }
        if (mode.cursor === 0) {
          this.mode = { kind: "name", text: "" }
          return
        }
        const name = names[mode.cursor - 1]
        if (!this.options.selectProfile) {
          this.say("이 환경에서는 프로필을 고를 수 없습니다", "warning")
          return
        }
        // Cancel is the default when applying would discard staged edits.
        this.mode = { kind: "apply", name, pick: this.drafts.size ? 0 : 1 }
        return
      }
      case "esc": case "left": case "ch:q": case "ch:p": this.mode = { kind: "list" }; return
    }
  }

  /** Apply confirmation. Only Enter on the apply row asks the host; the editor
   * closes with the request (staged edits ride along in case the host refuses). */
  private applyKey(key: string, mode: ApplyMode): void {
    const back = (): void => { this.mode = { kind: "profiles", cursor: profileNames(this.raw).indexOf(mode.name) + 1 } }
    switch (key) {
      case "up": case "down": case "home": case "end": mode.pick = key === "up" || key === "home" ? 0 : 1; return
      case "esc": case "left": case "ch:q": back(); return
      case "enter": {
        if (mode.pick === 0) {
          back()
          this.say(`프로필 ${mode.name} 적용을 취소했습니다: 편집 내용과 환경은 그대로입니다`)
          return
        }
        let refusal: string | undefined
        try {
          refusal = this.options.selectProfile?.(mode.name)
        } catch (error) {
          refusal = errorText(error)
        }
        if (refusal) {
          back()
          this.say(`프로필 ${mode.name}: ${refusal}`, "error")
          return
        }
        this.options.done({
          saved: this.saved, ...(this.profilesSaved.length ? { profiles: [...this.profilesSaved] } : {}),
          apply: { name: mode.name, drafts: this.pending(), ...(this.layer === undefined ? {} : { layer: this.layer }) },
        })
      }
    }
  }

  private nameKey(key: string, mode: NameMode, confirm: Confirm): void {
    switch (key) {
      case "esc": this.mode = { kind: "profiles", cursor: 0 }; return
      case "backspace": mode.text = [...graphemes.segment(mode.text)].slice(0, -1).map(part => part.segment).join(""); return
      case "enter": this.saveProfile(mode, confirm === "external"); return
      default:
        if (key.startsWith("ch:")) mode.text += key.slice(3)
    }
  }

  /** Save the current preview (drafts included) as a new profile. Source layer,
   * base and the staged drafts stay as they are. */
  private saveProfile(mode: NameMode, confirmed: boolean): void {
    const name = mode.text.trim()
    const invalid = validateProfileName(name, this.raw)
    if (invalid) {
      this.say(invalid, "error")
      return
    }
    const snapshot = snapshotRouting(this.raw, this.pending(), this.options.profile)
    if ("error" in snapshot) {
      this.say(snapshot.error, "error")
      return
    }
    if (!this.options.saveProfile) {
      this.say("이 환경에서는 프로필을 저장할 수 없습니다", "warning")
      return
    }
    let result: SaveResult
    try {
      result = this.options.saveProfile(name, snapshot.routing, confirmed)
    } catch (error) {
      this.say(`저장하지 못했습니다: ${errorText(error)}`, "error")
      return
    }
    if (result.status === "external-change") {
      this.confirm = "external"
      this.say("omo.jsonc가 편집기를 연 뒤 바뀌었습니다. Enter를 한 번 더 누르면 지금 파일에 프로필을 추가합니다 (다른 키: 취소)", "warning")
      return
    }
    if (result.status === "error") {
      this.say(result.message, "error")
      return
    }
    this.raw = parseJsonc(result.text)
    this.profilesSaved.push(name)
    this.changed()
    this.mode = { kind: "profiles", cursor: profileNames(this.raw).indexOf(name) + 1 }
    this.say(`프로필 "${name}" 저장 완료 · 원본 유지 · Enter 적용`, "success")
  }

  private chainKey(key: string, mode: ChainMode, confirm: Confirm): void {
    const node = this.node(mode.key)
    if (!node) {
      this.mode = { kind: "list" }
      return
    }
    const chain = this.editChain(node)
    const last = chain.length
    const swap = (to: number): void => {
      const from = mode.cursor
      if (from >= last || to < 0 || to >= last) return
      const next = [...chain]
      ;[next[from], next[to]] = [next[to], next[from]]
      if (this.updateChain(node, next)) mode.cursor = to
    }
    switch (key) {
      case "up": mode.cursor = Math.max(0, mode.cursor - 1); return
      case "down": mode.cursor = Math.min(last, mode.cursor + 1); return
      case "home": case "pgup": mode.cursor = 0; return
      case "end": case "pgdn": mode.cursor = last; return
      case "enter": this.openPicker(node, mode, mode.cursor >= last); return
      case "ch:a": this.openPicker(node, mode, true); return
      case "ch:e": if (mode.cursor < last) this.openEffort(node, mode.cursor, "effort", chain[mode.cursor]); return
      case "ch:d": case "delete": case "backspace": {
        if (mode.cursor >= last) return
        const next = chain.filter((_, index) => index !== mode.cursor)
        if (this.updateChain(node, next)) {
          this.say(`${labelSpec(chain[mode.cursor])} 삭제${next.length ? "" : ": 이제 기본값을 따릅니다"}`)
          mode.cursor = Math.max(0, Math.min(mode.cursor, next.length - 1))
        }
        return
      }
      case "ch:K": case "shift-up": swap(mode.cursor - 1); return
      case "ch:J": case "shift-down": swap(mode.cursor + 1); return
      case "ch:b": {
        const models = node.builtin?.models ?? []
        if (!models.length) {
          this.say("이 노드에는 OMO 빌트인 체인이 없습니다", "warning")
          return
        }
        const next = this.showHidden ? models : models.filter(spec => rungView(spec, this.options.availability).visible)
        if (!next.length) {
          this.say("연결된 빌트인 후보가 없습니다 (h: 미연결 후보 보기)", "warning")
          return
        }
        if (this.updateChain(node, [...next])) {
          mode.cursor = 0
          this.say("빌트인 체인을 복사했습니다: 이렇게 고정하면 OMO 업데이트를 따라가지 않습니다 (따라가려면 r)", "warning")
        }
        return
      }
      case "ch:r": this.follow(node); this.mode = { kind: "list" }; return
      case "ch:x": this.toggleDisable(node); return
      case "ch:h": this.toggleHidden(); return
      case "ch:u": this.undo(node); mode.cursor = 0; return
      case "ch:s": this.save(confirm === "external"); return
      case "esc": case "left": case "ch:q": this.mode = { kind: "list" }; return
    }
  }

  private pickerModels(filter: string): ModelInfo[] {
    const { availability } = this.options
    const order = (provider: string): number => availability.providers.indexOf(provider)
    const words = filter.toLowerCase().split(/\s+/).filter(Boolean)
    return [...availability.models.values()]
      .sort((a, b) => order(a.provider) - order(b.provider) || a.id.localeCompare(b.id))
      .filter(model => {
        const text = `${model.provider}/${model.id} ${labelProvider(model.provider)}/${model.id} ${model.name}`.toLowerCase()
        return words.every(word => text.includes(word))
      })
  }

  private openPicker(node: EditorNode, mode: ChainMode, add: boolean): void {
    const { availability } = this.options
    if (!availability.known) {
      this.say(`연결된 모델 목록이 없어 새 모델을 고를 수 없습니다 (${availability.reason}); 삭제·순서·effort는 바꿀 수 있습니다`, "warning")
      return
    }
    const models = this.pickerModels("")
    if (!models.length) {
      this.say("이 세션에 연결된 모델이 없습니다", "warning")
      return
    }
    const current = add ? undefined : splitSpec(this.editChain(node)[mode.cursor] ?? "")
    const pick = current ? models.findIndex(model => current.providers.includes(model.provider) && model.id === current.model) : -1
    this.scrolls.picker = 0
    this.mode = { kind: "picker", key: node.key, rung: mode.cursor, add, filter: "", pick: Math.max(0, pick) }
  }

  private pickerKey(key: string, mode: PickerMode): void {
    const models = this.pickerModels(mode.filter)
    const last = Math.max(0, models.length - 1)
    switch (key) {
      case "up": mode.pick = Math.max(0, mode.pick - 1); return
      case "down": mode.pick = Math.min(last, mode.pick + 1); return
      case "pgup": mode.pick = Math.max(0, mode.pick - 10); return
      case "pgdn": mode.pick = Math.min(last, mode.pick + 10); return
      case "home": mode.pick = 0; return
      case "end": mode.pick = last; return
      case "esc": this.mode = { kind: "chain", key: mode.key, cursor: mode.rung }; return
      case "backspace": mode.filter = [...mode.filter].slice(0, -1).join(""); mode.pick = 0; return
      case "enter": {
        const model = models[mode.pick]
        const node = this.node(mode.key)
        if (!model || !node) {
          this.say("필터와 맞는 모델이 없습니다", "warning")
          return
        }
        this.openEffort(node, mode.rung, mode.add ? "add" : "replace", joinSpec(model.provider, model.id))
        return
      }
      default:
        if (key.startsWith("ch:")) {
          mode.filter += key.slice(3)
          mode.pick = 0
        }
    }
  }

  private openEffort(node: EditorNode, rung: number, action: EffortMode["action"], spec: string): void {
    const parts = splitSpec(spec)
    if (!parts) {
      this.say(`${spec}: provider/model 형식이 아닙니다`, "error")
      return
    }
    const provider = parts.providers[0]
    const levels = (this.options.levels ?? (model => effortLevels(model)))(this.options.availability.models.get(`${provider}/${parts.model}`))
    const current = action === "add" ? undefined : splitSpec(this.editChain(node)[rung] ?? "")?.effort
    const options = [NO_EFFORT, ...levels, ...(current && !levels.includes(current) ? [current] : [])]
    // A new rung starts at high when the model offers it, else at no suffix.
    const wanted = current ?? (action === "add" && levels.includes("high") ? "high" : undefined)
    this.mode = { kind: "effort", key: node.key, rung, action, provider, model: parts.model, options, pick: Math.max(0, options.indexOf(wanted ?? NO_EFFORT)) }
  }

  private effortKey(key: string, mode: EffortMode): void {
    switch (key) {
      case "up": mode.pick = Math.max(0, mode.pick - 1); return
      case "down": mode.pick = Math.min(mode.options.length - 1, mode.pick + 1); return
      case "home": case "pgup": mode.pick = 0; return
      case "end": case "pgdn": mode.pick = mode.options.length - 1; return
      case "esc": case "left": this.mode = { kind: "chain", key: mode.key, cursor: mode.rung }; return
      case "enter": this.applyEffort(mode); return
    }
  }

  private applyEffort(mode: EffortMode): void {
    const back: ChainMode = { kind: "chain", key: mode.key, cursor: mode.rung }
    this.mode = back
    const node = this.node(mode.key)
    if (!node) return
    const choice = mode.options[mode.pick]
    const spec = joinSpec(mode.provider, mode.model, choice === NO_EFFORT ? undefined : choice)
    const chain = this.editChain(node)
    const existing = chain.indexOf(spec)
    if (mode.action !== "add" && chain[mode.rung] === spec) return
    if (existing >= 0) {
      back.cursor = existing
      this.say(`${labelSpec(spec)}은 이미 ${existing + 1}번째에 있습니다`, "warning")
      return
    }
    if (mode.action === "add") {
      const at = mode.rung < chain.length ? mode.rung + 1 : chain.length
      if (this.updateChain(node, [...chain.slice(0, at), spec, ...chain.slice(at)])) {
        back.cursor = at
        this.say(`${at + 1}번에 ${labelSpec(spec)} 추가`, "success")
      }
      return
    }
    if (this.updateChain(node, chain.map((item, index) => (index === mode.rung ? spec : item))))
      this.say(`${mode.rung + 1}번: ${labelSpec(spec)}`, "success")
  }

  /** Header, the list (or the chain, picker, effort view), the selected node's
   * details and the key help, each line exactly `width` cells wide and the whole
   * view within the overlay height. */
  render(width: number): string[] {
    const w = Math.max(1, Math.floor(width))
    // A frame with one cell of padding marks the overlay's edge over the chat
    // behind it. Every frame is laid out for the current width, so a resize
    // redraws it whole; a view too small for it goes unframed.
    const framed = w >= 20 && this.height() >= 10
    const iw = framed ? w - 4 : w
    const nodes = this.nodes()
    this.cursor = Math.max(0, Math.min(this.cursor, nodes.length - 1))
    if ("key" in this.mode && !this.node(this.mode.key)) this.mode = { kind: "list" }
    const mode = this.mode
    const focus = "key" in mode ? this.node(mode.key) : nodes[this.cursor]
    const height = this.height() - (framed ? 2 : 0)
    // One size while moving around, so the centered overlay never jumps: key
    // help and status get the rows their longest variant needs, the body is as
    // tall as the list (not the whole budget), the detail pane keeps a fixed
    // height, and the picker and effort views use the list and detail space
    // together. Short of rows, key help and then header notes give way; the
    // body keeps at least three rows.
    const header = [...(framed ? [] : [{ text: this.titleText(), color: "accent", bold: true }]), ...this.headerItems(iw)]
    const keyText = this.wrapped(this.keyHelp(mode.kind), iw, "dim")
    const keys = [...keyText]
    const keyRows = Math.max(...(["list", "chain", "profiles", "name", "apply"] as const).map(kind => this.wrapped(this.keyHelp(kind), iw).length))
    while (keys.length < keyRows) keys.push({ text: "" })
    const status = this.statusItems(iw)
    while (status.length < 2) status.push({ text: "" })
    const fixed = (): number => header.length + keys.length + status.length + 1
    while (fixed() + 3 > height && keys.length > 1) keys.pop()
    if (keys.length < keyText.length) keys[keys.length - 1] = { ...keys[keys.length - 1], text: `${keys[keys.length - 1].text.trimEnd()} …` }
    while (fixed() + 3 > height && header.length > 1) header.pop()
    const room = Math.max(3, height - fixed())
    const body = mode.kind === "list" ? this.listItems(nodes, iw)
      : mode.kind === "chain" ? this.chainItems(focus as EditorNode, mode)
      : mode.kind === "picker" ? this.pickerItems(mode) : mode.kind === "effort" ? this.effortItems(mode)
      : mode.kind === "profiles" ? this.profileItems(mode, iw) : mode.kind === "apply" ? this.applyItems(mode, iw) : this.nameItems(mode)
    const listLength = mode.kind === "list" ? body.items.length : this.listItems(nodes, iw).items.length
    let detailRows = Math.min(DETAIL_ROWS, Math.floor(room * 0.4), room - 4)
    if (detailRows < 2) detailRows = 0
    const detailSpace = detailRows ? detailRows + 1 : 0
    const listRows = Math.max(3, Math.min(listLength, room - detailSpace))
    const pane = (mode.kind === "list" || mode.kind === "chain") && detailRows > 0
    const bodyRows = pane ? listRows : listRows + detailSpace
    if (mode.kind === "list") this.listRows = bodyRows
    const detail = pane ? this.detailItems(focus, iw) : []
    const shown = detail.length > detailRows ? [...detail.slice(0, detailRows - 1), { text: "  …", color: "dim" }] : detail
    while (pane && shown.length < detailRows) shown.push({ text: "" })
    // null: a rule between sections.
    const rows: (string | null)[] = [
      ...header.map(item => this.line(item, iw)), null,
      ...this.window(body.items, body.focus, bodyRows, iw, mode.kind),
      ...(pane ? [null, ...shown.map(item => this.line(item, iw))] : []),
      // Reserved rows go above the footer, so key help sits on the bottom edge.
      ...[...keys, ...status].filter(item => !item.text).map(() => " ".repeat(iw)),
      ...[...status, ...keys].filter(item => item.text).map(item => this.line(item, iw)),
    ]
    if (!framed) return rows.map(row => row ?? this.line({ text: "─".repeat(w), color: "borderMuted" }, w))
    const edge = (text: string): string => this.paint("border", text)
    const title = fitCells(this.titleText(), w - 6).trimEnd()
    return [
      `${edge("╭─ ")}${this.line({ text: title, color: "accent", bold: true }, displayWidth(title))}${edge(` ${"─".repeat(w - 5 - displayWidth(title))}╮`)}`,
      ...rows.map(row => (row === null ? edge(`├${"─".repeat(w - 2)}┤`) : `${edge("│")} ${row} ${edge("│")}`)),
      edge(`╰${"─".repeat(w - 2)}╯`),
    ]
  }

  private titleText(): string {
    const { omo, profile } = this.options
    const section = harnessKey(layerObject(this.raw, { profile: this.layer }))
    return `라우팅 편집${omo ? ` · OMO ${omo}` : ""} · 편집 레이어: ${this.layerLabel()}${section ? ` ${section}` : ""}${profile !== undefined ? " (Tab 전환)" : ""}`
  }

  private paint(color: string, text: string): string {
    try {
      return this.theme?.fg ? this.theme.fg(color, text) : text
    } catch {
      return text
    }
  }

  private line(item: Item, width: number): string {
    const text = fitCells(item.text, width)
    const bold = item.bold && this.theme?.bold ? this.theme.bold(text) : text
    return item.color ? this.paint(item.color, bold) : bold
  }

  private wrapped(text: string, width: number, color?: string): Item[] {
    return wrapText(text, width, width >= 8 ? "  " : "").map(line => ({ text: line, color }))
  }

  /** `rows` lines of `items`, scrolled so the focused item (and the section
   * title right above it) stays visible. */
  private window(items: Item[], focus: number, rows: number, width: number, key: string): string[] {
    let start = this.scrolls[key] ?? 0
    const top = focus > 0 && items[focus - 1]?.header ? focus - 1 : focus
    if (top < start) start = top
    if (focus >= start + rows) start = focus - rows + 1
    start = Math.max(0, Math.min(start, items.length - rows))
    this.scrolls[key] = start
    const out = items.slice(start, start + rows).map(item => this.line(item, width))
    while (out.length < rows) out.push(" ".repeat(width))
    return out
  }

  /** A chain for display: provider labels, groups narrowed to connected
   * providers, unconnected rungs dropped with a count (`hide`) or marked. */
  private chainText(specs: readonly string[], hide: boolean): string {
    const shown: string[] = []
    let hidden = 0
    for (const spec of specs) {
      const view = rungView(spec, this.options.availability)
      if (!view.visible && hide && !this.showHidden) hidden++
      else shown.push(view.visible ? labelSpec(connectedSpec(spec, view)) : `${labelSpec(spec)}(미연결)`)
    }
    const text = shown.length ? shown.join(" → ") : specs.length ? "(연결된 후보 없음)" : "(체인 없음)"
    return hidden ? `${text}  +${hidden} 숨김` : text
  }

  private overrideText(override: Override | undefined, fallback: string): string {
    if (!override || (!override.chain && override.disable === undefined)) return `설정 없음 (${fallback})`
    const parts: string[] = []
    if (override.chain) parts.push(override.chain.length ? this.chainText(override.chain, false) : "(빈 체인)")
    if (override.disable !== undefined) parts.push(`disable: ${override.disable}`)
    return parts.join(" · ")
  }

  /** Header notes below the title: connected providers, builtin changes, warnings. */
  private headerItems(width: number): Item[] {
    const { availability, warnings = [] } = this.options
    const items: Item[] = []
    if (this.options.policies) items.push(...this.wrapped(this.options.policies.view().summary, width, "muted"))
    items.push(...this.wrapped(availability.known
      ? `연결된 프로바이더: ${availability.providers.map(labelProvider).join(", ") || "없음"} · 미연결 후보 ${this.showHidden ? "표시 중" : "숨김"} (h)`
      : `구독 정보를 읽지 못해 모든 후보를 표시합니다 (${availability.reason})`, width, availability.known ? "muted" : "warning"))
    // Builtin changes come before other notes: they are what a review is for.
    if (this.drift?.count) items.push(...this.wrapped(this.driftSummary(), width, "warning").slice(0, 3))
    const notes = warnings.flatMap(text => this.wrapped(`⚠ ${text}`, width, "warning"))
    items.push(...(notes.length > 4 ? [...notes.slice(0, 3), { text: `⚠ 경고가 더 있습니다 (${warnings.length}건)`, color: "warning" }] : notes))
    return items
  }

  private driftSummary(): string {
    const drift = this.drift as Drift
    const parts = ([["new", "신규"], ["changed", "변경"], ["removed", "제거"]] as const).flatMap(([kind, label]) => {
      const names = driftNames(drift, kind)
      return names.length ? [`${label} ${names.length} (${names.join(", ")})`] : []
    })
    return `빌트인 변경${drift.since ? ` (OMO ${drift.since}에서 확인한 뒤)` : ""}: ${parts.join(" · ")} · c: 확인 처리`
  }

  private keyHelp(kind: EditorMode["kind"]): string {
    switch (kind) {
      case "list":
        return ["↑↓ 이동", "Enter 체인 편집", "r 기본값 따르기", "R 모두 기본값 따르기", "x 비활성 전환", "u 변경 취소", "h 미연결 후보", "p 프로필",
          ...(this.options.profile !== undefined ? ["Tab 레이어"] : []), ...(this.drift?.count ? ["c 변경 확인"] : []), "s 저장", "q 닫기"].join(" · ")
      case "chain":
        return ["↑↓ 이동", "a 추가", "Enter 교체/추가", "e effort", "d 삭제", "K/J 위·아래로", "b 빌트인 복사", "r 기본값 따르기",
          "x 비활성", "h 미연결 후보", "u 변경 취소", "s 저장", "Esc 목록"].join(" · ")
      case "picker":
        return "글자 입력: 필터 · Backspace 지우기 · ↑↓ 이동 · Enter 선택 · Esc 취소"
      case "profiles":
        return "↑↓ 이동 · Enter 선택/바꾸기 · Esc 목록"
      case "name":
        return "이름 입력 (붙여넣기 가능) · Backspace 지우기 · Enter 저장 · Esc 취소"
      case "apply":
        return "↑↓ 이동 · Enter 선택 · Esc 취소"
      default:
        return "↑↓ 이동 · Enter 선택 · Esc 취소"
    }
  }

  private statusItems(width: number): Item[] {
    const status = this.message
      ?? (this.drafts.size ? { text: `저장 안 된 변경 ${this.drafts.size}건 · s 저장`, tone: "warning" as Tone }
        : this.saved || this.profilesSaved.length ? {
          // Closing reloads saved edits of the active layer; a new profile is only saved until it is applied from p.
          text: [...(this.saved ? [`변경 ${this.saved}건 저장됨`] : []),
            ...(this.profilesSaved.length ? [`프로필 ${this.profilesSaved.join(", ")} 저장됨`] : [])].join(" · "), tone: "success" as Tone,
        } : undefined)
    return status ? this.wrapped(status.text, width, TONES[status.tone]).slice(0, 2) : [{ text: "" }]
  }

  private badge(node: EditorNode): string {
    const kind = this.driftOf(node)?.kind
    return kind === "new" ? "NEW" : kind === "changed" ? "변경됨" : kind === "removed" ? "제거됨" : ""
  }

  private listItems(nodes: EditorNode[], width: number): { items: Item[]; focus: number } {
    const nameWidth = Math.min(24, Math.max(4, ...nodes.map(node => displayWidth(node.label))))
    // What each node is for, in its own column while the chain keeps 36 cells;
    // the detail pane always has it for the selected node.
    const rest = width - (2 + nameWidth + 2 + 6 + 2 + 8 + 2)
    const described = nodes.some(node => node.description !== EMPTY_CELL)
    const descriptionWidth = described && rest >= 36 + 14 + 2
      ? Math.min(40, Math.max(14, Math.floor(rest * 0.35)), Math.max(...nodes.map(node => displayWidth(plainText(node.description)))))
      : 0
    const items: Item[] = []
    let focus = 0
    let section: string | undefined
    nodes.forEach((node, index) => {
      const title = node.section === "model_profiles" ? "main" : node.section
      if (title !== section) {
        section = title
        items.push({ text: title, color: "muted", bold: true, header: true })
      }
      const selected = index === this.cursor
      if (selected) focus = items.length
      const badges = [this.badge(node), this.dirty(node) ? "*" : "", nodeWarnings(node, this.options.availability).length ? "⚠" : ""].filter(Boolean).join(" ")
      const applied = this.appliedNode(node)
      const summary = node.readOnly ?? (applied.effective.source === "disabled" ? "(비활성)" : this.chainText(applied.effective.display, true))
      items.push({
        text: `${selected ? "▸" : " "} ${padCells(node.label, nameWidth)}  ${descriptionWidth ? `${fitCells(plainText(node.description), descriptionWidth)}  ` : ""}${padCells(nodeState(node, this.layer), 6)}  ${padCells(badges, 8)}  ${summary}`,
        color: selected ? "accent" : node.effective.source === "disabled" ? "dim" : undefined, bold: selected,
      })
    })
    return { items, focus }
  }

  private chainItems(node: EditorNode, mode: ChainMode): { items: Item[]; focus: number } {
    const chain = this.editChain(node)
    mode.cursor = Math.min(mode.cursor, chain.length)
    const own = (this.layer === undefined ? node.base : node.profile)?.chain?.length
    const items: Item[] = [{ text: `${node.label} · ${this.layerLabel()} 편집 · 상태 ${nodeState(node, this.layer)}`, bold: true, header: true }]
    if (!own) items.push({ text: "  아래 레이어/빌트인 체인을 보여 줍니다. 바꾸면 이 레이어의 커스텀 체인이 됩니다 (r: 다시 따르기)", color: "dim", header: true })
    const specWidth = Math.min(40, Math.max(8, ...chain.map(spec => displayWidth(labelSpec(spec)))))
    const first = items.length
    chain.forEach((spec, index) => {
      const view = rungView(spec, this.options.availability)
      const parts = splitSpec(spec)
      const info = parts && this.options.availability.models.get(`${parts.providers[0]}/${parts.model}`)
      const tag = !view.visible ? "미연결" : view.unknown ? "⚠ 연결된 모델 목록에 없음" : info?.name ?? ""
      const selected = index === mode.cursor
      items.push({
        text: `${selected ? "▸" : " "} ${String(index + 1).padStart(2)}. ${padCells(labelSpec(spec), specWidth)}  ${tag}`,
        color: selected ? "accent" : view.visible ? undefined : "dim", bold: selected,
      })
    })
    const onAdd = mode.cursor >= chain.length
    items.push({ text: `${onAdd ? "▸" : " "}  + 모델 추가`, color: onAdd ? "accent" : "muted", bold: onAdd })
    for (const warning of chainWarnings(chain, this.options.availability)) items.push({ text: `⚠ ${warning}`, color: "warning" })
    return { items, focus: first + mode.cursor }
  }

  private pickerItems(mode: PickerMode): { items: Item[]; focus: number } {
    const models = this.pickerModels(mode.filter)
    mode.pick = Math.max(0, Math.min(mode.pick, models.length - 1))
    const total = this.options.availability.models.size
    const items: Item[] = [{
      text: `모델 선택 (${mode.add ? "추가" : `${mode.rung + 1}번 교체`}) · 필터: ${mode.filter}▏ · ${models.length}/${total}`,
      bold: true, header: true,
    }]
    const idWidth = Math.min(44, Math.max(8, ...models.map(model => displayWidth(`${labelProvider(model.provider)}/${model.id}`))))
    models.forEach((model, index) => {
      const selected = index === mode.pick
      items.push({ text: `${selected ? "▸" : " "} ${padCells(`${labelProvider(model.provider)}/${model.id}`, idWidth)}  ${model.name}`, color: selected ? "accent" : undefined, bold: selected })
    })
    if (!models.length) items.push({ text: "  (필터와 맞는 모델 없음)", color: "dim" })
    return { items, focus: models.length ? 1 + mode.pick : 1 }
  }

  private profileItems(mode: ProfilesMode, width: number): { items: Item[]; focus: number } {
    const names = profileNames(this.raw)
    const policies = this.options.policies?.view()
    mode.cursor = Math.min(mode.cursor, names.length + (policies ? PROMO_LANES.length + 1 : 0))
    const row = (index: number, text: string): Item => {
      const selected = index === mode.cursor
      return { text: `${selected ? "▸" : " "} ${text}`, color: selected ? "accent" : undefined, bold: selected }
    }
    const items: Item[] = [{ text: "프로필", bold: true, header: true }, row(0, "+ 새 프로필 저장")]
    for (const [index, name] of names.entries()) {
      const tags = [...(name === this.options.profile ? ["편집 중"] : []), ...(name === this.options.active ? ["활성"] : [])]
      items.push(row(index + 1, `${name}${tags.map(tag => ` · ${tag}`).join("")}`))
    }
    if (policies) {
      items.push(
        { text: "정책", bold: true, header: true },
        ...PROMO_LANES.map(({ key }, index) => row(names.length + 1 + index,
          `DeepSeek ${key} · ${promoStepText(policies.lanes[key])}${policies.active.includes(key) ? " · 적용 중" : ""}`)),
        row(names.length + PROMO_LANES.length + 1, `리셋 공지 때 전환 · ${policies.switchProfile ?? "끔"}${policies.switching ? " · 전환 중" : ""}`),
        ...policies.lines.flatMap(line => this.wrapped(line, width, "dim")),
      )
    }
    return { items, focus: 1 + mode.cursor + (mode.cursor > names.length ? 1 : 0) }
  }

  private applyItems(mode: ApplyMode, width: number): { items: Item[]; focus: number } {
    const pending = this.drafts.size
    const row = (index: number, text: string): Item => {
      const selected = index === mode.pick
      return { text: `${selected ? "▸" : " "} ${text}`, color: selected ? "accent" : undefined, bold: selected }
    }
    return {
      items: [
        { text: `프로필 "${mode.name}" 적용`, bold: true, header: true },
        row(0, pending ? "취소 (편집 유지)" : "취소"),
        row(1, pending ? `저장 안 된 변경 ${pending}건 버리고 적용` : "적용"),
        ...this.wrapped(`현재: ${this.options.active ?? "기본 구성"} → ${mode.name}`, width, "dim"),
        ...this.wrapped("대화 · 작업 폴더 · 메인 모델 유지", width, "dim"),
      ],
      focus: 1 + mode.pick,
    }
  }

  private nameItems(mode: NameMode): { items: Item[]; focus: number } {
    const source = this.options.profile ?? "기본 구성"
    return {
      items: [
        { text: "새 프로필 저장", bold: true, header: true },
        { text: `프로필 이름: ${mode.text}▏`, color: "accent" },
        { text: `복사할 구성: ${source}${this.drafts.size ? ` · 편집 ${this.drafts.size}건 포함` : ""}`, color: "dim" },
      ],
      focus: 1,
    }
  }

  private effortItems(mode: EffortMode): { items: Item[]; focus: number } {
    const items: Item[] = [{ text: `effort 선택 · ${labelProvider(mode.provider)}/${mode.model}`, bold: true, header: true }]
    mode.options.forEach((option, index) => {
      const selected = index === mode.pick
      items.push({ text: `${selected ? "▸" : " "} ${option}`, color: selected ? "accent" : undefined, bold: selected })
    })
    return { items, focus: 1 + mode.pick }
  }

  private detailItems(node: EditorNode | undefined, width: number): Item[] {
    if (!node) return []
    const out: Item[] = []
    const add = (text: string, color?: string): void => {
      out.push(...wrapText(text, width, width >= 12 ? "    " : "").map(line => ({ text: line, color })))
    }
    add(`${node.label}: ${plainText(node.description)}`)
    if (node.readOnly) {
      add(node.readOnly)
      return out
    }
    const drift = this.driftOf(node)
    const { profile, omo, availability } = this.options
    const inherits = node.effective.source === "categories" ? "카테고리를 따름" : "빌트인을 따름"
    add(`base: ${this.overrideText(node.base, inherits)}`)
    if (profile !== undefined) add(`profile ${profile}: ${this.overrideText(node.profile, node.base?.chain ? "base를 따름" : inherits)}`)
    const applied = this.appliedNode(node)
    add(`${isDeepStrictEqual(applied.effective.display, node.effective.display) ? "적용" : "정책 적용"}: ${applied.effective.source === "disabled" ? "(비활성)" : `${this.chainText(applied.effective.display, true)}  [${applied.effective.source}]`}`, "accent")
    add(`빌트인${omo ? ` (OMO ${omo})` : ""}: ${node.builtin ? this.chainText(node.builtin.display, true) : node.userOnly ? "없음 (사용자 정의 노드)" : "읽지 못함"}`)
    if (drift?.kind === "changed" && drift.before) add(`이전 빌트인${this.drift?.since ? ` (OMO ${this.drift.since})` : ""}: ${formatChain(drift.before)}`, "dim")
    if (drift?.kind === "new") add("이번 OMO에서 새로 생긴 노드입니다", "warning")
    if (drift?.kind === "removed") add("OMO 빌트인에서 빠졌습니다: 지금은 내 설정만 남아 있습니다", "warning")
    if (drift?.kind === "changed" && (node.base?.chain || node.profile?.chain))
      add("⚠ 빌트인이 바뀌었지만 내 체인이 그 위를 덮고 있습니다: r로 기본값을 따르면 업데이트가 반영됩니다", "warning")
    if (this.layer === undefined && profile !== undefined && node.profile?.chain)
      add(`⚠ profile ${profile}의 체인이 이 노드를 덮습니다: base 변경은 이 프로필 세션에 보이지 않습니다`, "warning")
    for (const warning of nodeWarnings(node, availability)) add(`⚠ ${warning}`, "warning")
    return out
  }

  private height(): number {
    const rows = Math.floor(Number(this.options.rows?.()) || 30)
    return Math.max(1, Math.min(Math.floor(rows * EDITOR_HEIGHT), rows - 2))
  }
}

export function createRouting(pi: any, deps: Deps = {}) {
  const env = deps.env ?? process.env
  const home = deps.home ?? (userInfo().homedir || homedir())

  // OMO hot-reloads omo.jsonc when it changes, and a reload tears down an open
  // editor with its unsaved edits; the editor holds reloads off until it
  // closes (the host defers and retries, then applies the saved file).
  let editing = false
  // Set while a profile apply waits on the host: `session_shutdown` with reason
  // reload is the only proof the host reloaded (ctx.reload() resolves void when
  // it refuses because the agent is busy or another extension vetoed).
  let reloading: { reloaded: boolean } | undefined
  let stopPolicies = (): void => {}
  if (typeof pi.on === "function") {
    pi.on("session_before_reload", async () => editing ? { cancel: true, reason: EDITOR_RELOAD_VETO } : undefined)
    pi.on("session_shutdown", (event: { reason?: string } | undefined) => {
      stopPolicies()
      if (reloading && event?.reason === "reload") reloading.reloaded = true
    })
  }

  /** Point OMO_PROFILE at `name` and reload the session in place. A refusal
   * before teardown restores the environment and lets the editor resume. */
  const applyToHost = async (name: string, ctx: { waitForIdle?: () => Promise<void>; reload: () => Promise<void> }, validate: () => string | undefined): Promise<{ reloaded: true } | { reloaded: false; message: string }> => {
    const had = Object.hasOwn(env, "OMO_PROFILE")
    const previous = env.OMO_PROFILE
    const restoreProfile = (): void => {
      if (had) env.OMO_PROFILE = previous
      else delete env.OMO_PROFILE
    }
    const watch = { reloaded: false }
    // Keep automatic reloads from retiring this command while it waits for idle.
    editing = true
    try {
      await ctx.waitForIdle?.()
      const refusal = validate()
      if (refusal) return { reloaded: false, message: refusal }
      env.OMO_PROFILE = name
      reloading = watch
      editing = false
      await ctx.reload()
    } catch (error) {
      // The host got as far as tearing the old session down: nothing to restore on a dead runner.
      if (watch.reloaded) throw error
      restoreProfile()
      return { reloaded: false, message: `다시 불러오지 못했습니다: ${errorText(error)} (환경과 편집 내용은 그대로)` }
    } finally {
      reloading = undefined
      editing = false
    }
    if (watch.reloaded) return { reloaded: true }
    restoreProfile()
    return { reloaded: false, message: "호스트가 다시 불러오기를 하지 않았습니다 (응답 또는 압축 중이거나 다른 확장이 막음): 환경과 편집 내용은 그대로입니다" }
  }

  const omoDir = join(home, ".omo")
  const findConfig = () => ["omo.jsonc", "omo.json"].map((f) => join(omoDir, f)).find((p) => existsSync(p))
  const policies = new RoutingPolicies(home, { now: deps.now, fetcher: deps.fetcher })
  const applyPolicies = (): void => {
    const path = findConfig()
    if (!path) return
    const current = readFileSync(path, "utf8")
    const base = policies.base(current, path)
    policies.write({ path, base, current, baseBefore: base, builtin: loadBuiltinRouting(env), backup: false })
  }
  const announce = (ctx: PolicyContext): void => {
    const notice = policies.takeNotice()
    if (notice) ctx.ui?.notify?.(`routing: ${notice}`, "warning")
  }
  if (typeof pi.on === "function") {
    let generation = 0
    pi.on("session_start", (_event: unknown, ctx: PolicyContext) => {
      stopPolicies()
      const active = ++generation
      let timer: ReturnType<typeof setInterval> | undefined
      let refreshing = false
      const updateStatus = (): void => {
        try {
          ctx.ui?.setStatus?.("omo-routing", policies.status())
          announce(ctx)
        } catch { /* A replaced extension runner no longer owns this UI. */ }
      }
      const refresh = async (): Promise<void> => {
        if (refreshing || editing) return
        refreshing = true
        try {
          await policies.refresh()
          if (active !== generation) return
          // Fetching may have outlived opening the editor. Its staged base
          // remains untouched until it saves or closes.
          if (!editing) applyPolicies()
          updateStatus()
        } catch (error) {
          if (active === generation) ctx.ui?.notify?.(`routing: ${errorText(error)}`, "warning")
        } finally { refreshing = false }
      }
      stopPolicies = () => { generation++; if (timer) clearInterval(timer) }
      updateStatus()
      timer = setInterval(() => { void refresh() }, 60_000)
      timer.unref?.()
      return refresh()
    })
    pi.on("before_agent_start", async (event: { readonly preview?: boolean; readonly trigger?: string } | undefined, ctx: PolicyContext) => {
      if (event?.preview === true || (event?.trigger ?? "prompt") !== "prompt") return undefined
      const path = findConfig()
      if (!path) return undefined
      try {
        const state = policies.state()
        announce(ctx)
        const disk = readFileSync(path, "utf8")
        const preview = policies.preview(policies.base(disk, path), loadBuiltinRouting(env))
        const configured = applyProfile(parseJsonc(disk), resolveProfileName(env)).config
        const model = "opengateway/deepseek/deepseek-v4.1-flash-ultrafast"
        const lanes = PROMO_LANES.filter(({ section, key }) => preview.promoLanes.includes(key)
          && chainOf(configured?.[section]?.[key]).some(spec => spec.split(":")[0] === model)).map(({ key }) => key)
        const promo = state.promo
        const discount = promo && promo.nextAt !== null && Date.now() >= promo.nextAt ? promo.discountNext ?? 0 : promo?.discountNow ?? 0
        // senpi 2026.11.29-2 and later answer session reads with a Promise; older engines return the array.
        const branch = (await ctx?.sessionManager?.getBranch?.()) ?? []
        const message = promoMessage(lanes.length > 0, promo?.nextAt ?? null, branch, nudge(env, lanes, discount))
        return message && { message }
      } catch (error) {
        ctx.ui?.notify?.(`routing: ${errorText(error)}`, "warning")
        return undefined
      }
    }, { previewSafe: true })
  }
  /** OMO also merges project configs found from the session's cwd upward. */
  const projectCwd = (ctx: any): string | undefined => deps.cwd ?? (typeof ctx?.cwd === "string" ? ctx.cwd : undefined)
  const projectFound = (ctx: any): ProjectConfig[] => {
    const cwd = projectCwd(ctx)
    return cwd ? projectConfigs(cwd, home) : []
  }

  /** The interactive overlay. Opens on the current (or named) profile's layer
   * with base one Tab away, or on base alone with --base. */
  const editor = async (words: string[], ctx: any) => {
    const parsed = parseEditorArgs(words)
    if (typeof parsed === "string") { ctx.ui.notify(`routing: ${parsed}`, "error"); return }
    if (typeof ctx?.ui?.custom !== "function" || (ctx.mode !== undefined && ctx.mode !== "tui")) {
      ctx.ui.notify("routing: the /routing editor needs the interactive omo TUI", "error")
      return
    }
    const cfgPath = findConfig() ?? join(omoDir, "omo.jsonc")
    let openedText = existsSync(cfgPath) ? readFileSync(cfgPath, "utf8") : undefined
    let raw: any
    try {
      raw = openedText === undefined ? {} : parseJsonc(policies.base(openedText, cfgPath))
    } catch (error) {
      ctx.ui.notify(`routing: cannot parse ${cfgPath}: ${errorText(error)}`, "error")
      return
    }
    const profiles = profileNames(raw)
    if (parsed.profile && !profiles.includes(parsed.profile)) {
      ctx.ui.notify(`routing: no profile "${parsed.profile}" in omo.jsonc (available profiles: ${profiles.length ? profiles.join(", ") : "none"})`, "error")
      return
    }
    const envProfile = resolveProfileName(env)
    const profile = parsed.base ? undefined : parsed.profile ?? (envProfile !== undefined && profiles.includes(envProfile) ? envProfile : undefined)
    if (profile !== undefined && SKIP_KEYS.has(profile)) {
      ctx.ui.notify(`routing: a profile named "${profile}" cannot be edited here (OMO's config merge skips that key); use --base or rename it`, "error")
      return
    }
    const warnings: string[] = []
    if (!parsed.base && !parsed.profile && envProfile !== undefined && !profiles.includes(envProfile))
      warnings.push(`환경이 가리키는 프로필 "${envProfile}"이 omo.jsonc에 없어 base만 편집합니다`)
    const builtin = loadBuiltinRouting(env)
    if (builtin.status !== "loaded") warnings.push(`OMO 빌트인 기본값을 읽지 못해 설정된 체인만 보입니다 (${builtin.reason})`)
    else for (const [section, reason] of Object.entries(builtin.defaults.unavailable))
      warnings.push(`빌트인 ${SECTION_LABELS[section as BuiltinSection]}을 읽지 못해 그 노드는 설정된 체인만 보입니다 (${reason})`)
    for (const found of projectFound(ctx)) warnings.push(projectNotice(found))
    const omo = omoVersion(env)
    const snapshotFile = snapshotPath(home)
    const current = builtinSnapshot(builtin, omo)
    let reviewed = readSnapshot(snapshotFile)
    // Whatever the snapshot does not cover yet is recorded as reviewed now, so
    // only later OMO updates count as changes: everything on the first open, a
    // section that could not be read when the snapshot was taken.
    const unrecorded = SECTIONS.filter(section => current.sections[section] && !reviewed?.sections[section])
    if (unrecorded.length) {
      const recorded: Snapshot = reviewed
        ? { ...reviewed, sections: { ...reviewed.sections, ...Object.fromEntries(unrecorded.map(section => [section, current.sections[section]])) } }
        : current
      try {
        writeSnapshot(snapshotFile, recorded)
        reviewed = recorded
      } catch (error) {
        warnings.push(`빌트인 스냅샷을 쓰지 못해 변경 추적이 꺼집니다: ${errorText(error)}`)
      }
    }
    const levels = await hostThinkingLevels(env)
    const availability = availabilityOf(ctx.modelRegistry)
    let backedUp = false
    let backupPath: string | undefined
    // After a write the file is the new baseline, and the pre-session file is
    // in .bak (or there was none); later writes keep that backup.
    const written = (saved: SaveResult): SaveResult => {
      if (saved.status === "saved") {
        openedText = saved.diskText ?? saved.text
        backedUp = true
        backupPath ??= saved.backup
      }
      return saved
    }
    /** Why `name` cannot be applied now, judged on the file as it is on disk. */
    const applyRefusal = (name: string): string | undefined => {
      if (typeof ctx.reload !== "function") return "이 OMO에는 다시 불러오기(reload) API가 없어 적용할 수 없습니다: 편집 내용은 그대로입니다"
      if (SKIP_KEYS.has(name) || HARNESS_KEYS.has(name) || resolveProfileName({ OMO_PROFILE: name }) !== name)
        return `"${name}"은 프로필 이름으로 쓸 수 없어 적용하지 않습니다`
      let disk: unknown
      try {
        disk = existsSync(cfgPath) ? parseJsonc(readFileSync(cfgPath, "utf8")) : undefined
      } catch (error) {
        return `omo.jsonc를 읽지 못했습니다: ${errorText(error)}`
      }
      const profiles = record(disk) && Object.hasOwn(disk, "profiles") ? disk.profiles : undefined
      if (!record(profiles) || !Object.hasOwn(profiles, name) || !record(profiles[name]))
        return `프로필 "${name}"이 omo.jsonc에 없거나 객체가 아닙니다: 환경과 편집 내용은 그대로입니다`
      return undefined
    }
    const open = (resume?: EditorResume) => ctx.ui.custom((tui: any, theme: any, keybindings: any, done: (result: EditorResult) => void) => new RoutingEditor({
      raw, builtin, availability, profile, omo, warnings, configPath: cfgPath,
      policies: {
        view: () => {
          const state = policies.state()
          return {
            lanes: promoLanesOf(state), active: activePromoLanes(state.promo, promoLanesOf(state)),
            switchProfile: state.switchProfile, switching: policies.switching() !== null,
            summary: policies.summary(), lines: policies.details().split("\n").slice(1),
          }
        },
        setPromoLane: (lane, threshold) => policies.setPromoLane(lane, threshold),
        setSwitchProfile: name => policies.setSwitchProfile(name),
      },
      policyConfig: base => parseJsonc(policies.preview(JSON.stringify(base), builtin).text),
      active: resolveProfileName(env), resume, selectProfile: applyRefusal,
      drift: reviewed ? snapshotDrift(reviewed, current) : undefined,
      levels: model => effortLevels(model, levels),
      save: (drafts, confirmExternal) => {
        // .bak keeps the file as it was before this session's first save.
        if (policies.switching() !== null)
          policies.exclude(drafts.map(draft => overlayKey(draft.profile, draft.section, draft.name)))
        return written(saveConfig({ path: cfgPath, openedText, drafts, confirmExternal, backup: !backedUp, policies, builtin }))
      },
      saveProfile: (name, routing, confirmExternal) =>
        written(saveConfig({ path: cfgPath, openedText, drafts: [], profile: { name, routing }, confirmExternal, backup: !backedUp, policies, builtin })),
      markReviewed: () => {
        reviewed = mergeSnapshot(reviewed, current)
        writeSnapshot(snapshotFile, reviewed)
        return snapshotDrift(reviewed, current)
      },
      done,
      rows: () => tui?.terminal?.rows ?? 30,
      requestRender: () => tui?.requestRender?.(),
    }, theme, keybindings), { overlay: true, overlayOptions: { ...EDITOR_OVERLAY } })
    let result: EditorResult | undefined
    let resume: EditorResume | undefined
    for (;;) {
      editing = true
      try {
        result = await open(resume)
      } finally {
        editing = false
      }
      const request = result?.apply
      if (!result || !request) break
      // The overlay is closed, so this extension's own reload veto is off. The
      // file may have changed since the confirmation: check it again before the environment moves.
      const refusal = applyRefusal(request.name)
      const outcome = refusal ? { reloaded: false as const, message: refusal } : await applyToHost(request.name, ctx, () => applyRefusal(request.name))
      // A reloaded host has replaced this extension runner: touch nothing of it.
      if (outcome.reloaded) return
      raw = openedText === undefined ? {} : parseJsonc(policies.base(openedText, cfgPath))
      resume = { drafts: request.drafts, layer: request.layer, saved: result.saved, profiles: result.profiles ?? [], message: `프로필 ${request.name} 적용 안 됨: ${outcome.message}` }
    }
    try { applyPolicies() }
    catch (error) { ctx.ui.notify(`routing: ${errorText(error)}`, "warning") }
    const saved = typeof result?.saved === "number" ? result.saved : 0
    const profilesSaved: string[] = Array.isArray(result?.profiles) ? result.profiles : []
    const backup = backupPath ? ` (previous version: ${backupPath})` : ""
    if (profilesSaved.length)
      ctx.ui.notify(`routing: saved new profile(s) ${profilesSaved.join(", ")} to ${cfgPath}${backup}; the active profile is unchanged (apply it from p in /routing)`, "info")
    if (!saved) return
    ctx.ui.notify(`routing: saved ${saved} change(s) to ${cfgPath}${backup}; OMO hot-reloads it now that the editor is closed (/reload if hot reload is off)`, "info")
  }

  pi.registerCommand("routing", {
    description: "edit the model chains of ~/.omo/omo.jsonc over the installed OMO defaults in an interactive editor",
    argumentHint: "[--profile <p>|-p <p>|--base]",
    handler: async (args: string, ctx: any) => {
      const words = (args ?? "").trim().split(/\s+/).filter(Boolean)
      // `edit` is the command's former form and still opens the editor.
      await editor(words[0] === "edit" ? words.slice(1) : words, ctx)
    },
  })
}

export default function (pi: any): void {
  createRouting(pi)
}
