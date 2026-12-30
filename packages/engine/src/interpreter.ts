/**
 * Evaluator: AST -> scene graph.
 *
 * Implements OpenSCAD's semantics as documented, notably the two that surprise
 * people coming from ordinary languages:
 *
 *  - **Assignments are scope-wide.** Within a scope every assignment is
 *    evaluated (in source order) *before* any geometry statement runs, so the
 *    last assignment to a name is what every statement in that scope sees.
 *  - **`$`-variables are dynamically scoped.** They flow down into called
 *    modules, while ordinary variables resolve lexically at the definition
 *    site. Two parent chains are therefore maintained per scope.
 */

import {
  Argument,
  Assignment,
  CENTER_AXES,
  Expr,
  ForClause,
  ListElement,
  MEASURE_FUNCTIONS,
  MeasureExpr,
  ModuleDecl,
  Parameter,
  ScadFile,
  Statement,
  measureKey,
} from './ast.js';
import { BUILTIN_FUNCTIONS, BuiltinContext, echoArgs } from './builtins.js';
import { DiagnosticBag, ScadError, SourceSpan } from './diagnostics.js';
import { resolveContribution } from './roles.js';
import {
  Bounds,
  DEFAULT_RESOLUTION,
  EASE_SLICES,
  IDENTITY,
  Mat4,
  Resolution,
  SceneNode,
  fragments,
  group,
  scopeGroup,
  matMultiply,
  mirrorMatrix,
  node,
  rotationAxis,
  rotationXYZ,
  scaling,
  translation,
} from './scene.js';
import {
  FunctionValue,
  RangeValue,
  Value,
  asNumber,
  asVector,
  compare,
  deepEqual,
  formatValue,
  isTruthy,
  toList,
  toStringValue,
  typeOf,
} from './values.js';

// ---------------------------------------------------------------------------
// Scopes
// ---------------------------------------------------------------------------

interface ModuleDef {
  decl: ModuleDecl;
  scope: Scope;
}

interface FunctionDef {
  name: string;
  params: Parameter[];
  body: Expr;
  scope: Scope;
}

/** Children captured at a module invocation, for `children()` to replay. */
interface ChildrenContext {
  statements: Statement[];
  scope: Scope;
}

class Scope {
  readonly vars = new Map<string, Value>();
  readonly specials = new Map<string, Value>();
  readonly modules = new Map<string, ModuleDef>();
  readonly functions = new Map<string, FunctionDef>();
  children?: ChildrenContext;

  constructor(
    readonly lexicalParent?: Scope,
    readonly dynamicParent?: Scope,
  ) {}

  lookupVar(name: string): { found: boolean; value: Value } {
    if (name.startsWith('$')) {
      for (let s: Scope | undefined = this; s; s = s.dynamicParent) {
        if (s.specials.has(name)) return { found: true, value: s.specials.get(name) };
      }
      return { found: false, value: undefined };
    }
    for (let s: Scope | undefined = this; s; s = s.lexicalParent) {
      if (s.vars.has(name)) return { found: true, value: s.vars.get(name) };
    }
    return { found: false, value: undefined };
  }

  setVar(name: string, value: Value): void {
    if (name.startsWith('$')) this.specials.set(name, value);
    else this.vars.set(name, value);
  }

  lookupModule(name: string): ModuleDef | undefined {
    for (let s: Scope | undefined = this; s; s = s.lexicalParent) {
      const found = s.modules.get(name);
      if (found) return found;
    }
    return undefined;
  }

  lookupFunction(name: string): FunctionDef | undefined {
    for (let s: Scope | undefined = this; s; s = s.lexicalParent) {
      const found = s.functions.get(name);
      if (found) return found;
    }
    return undefined;
  }

  lookupChildren(): ChildrenContext | undefined {
    for (let s: Scope | undefined = this; s; s = s.lexicalParent) {
      if (s.children) return s.children;
    }
    return undefined;
  }

  resolution(): Resolution {
    return {
      fn: asNumber(this.lookupVar('$fn').value, DEFAULT_RESOLUTION.fn),
      fa: asNumber(this.lookupVar('$fa').value, DEFAULT_RESOLUTION.fa),
      fs: asNumber(this.lookupVar('$fs').value, DEFAULT_RESOLUTION.fs),
    };
  }
}

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

export interface EvaluateOptions {
  /** Animation time, bound to `$t` (spec feature 20). */
  time?: number;
  /** `$preview` — true in fast-preview mode (spec feature 14). */
  preview?: boolean;
  /** Viewport state, bound to `$vpr` / `$vpt` / `$vpd` / `$vpf`. */
  viewport?: { rotation?: [number, number, number]; translation?: [number, number, number]; distance?: number; fov?: number };
  /** Values injected by the Customizer, overriding top-level assignments. */
  parameters?: Record<string, Value>;
  /** Parsed files reachable through `include` / `use`, keyed by resolved path. */
  includes?: Map<string, ScadFile>;
  maxRecursionDepth?: number;
  /** Hard ceiling on instantiated nodes; stops runaway recursion killing the tab. */
  maxNodes?: number;
  /**
   * Builds and measures the objects `get_size()` and `get_position()` are
   * given. Without one, both warn and return undef.
   */
  measurer?: Measurer;
}

/** The geometry side of `get_size()`, supplied by whoever owns the kernel. */
export interface Measurer {
  /**
   * Files the object imports that have not been read yet.
   *
   * Reading is asynchronous and evaluation is not, so a measurement that needs
   * one is left as undef and reported in `unloadedAssets`; the caller reads
   * them and evaluates again.
   */
  unloaded(object: SceneNode): string[];
  measure(object: SceneNode): Bounds | undefined;
}

export interface EvaluateResult {
  root: SceneNode;
  diagnostics: DiagnosticBag;
  /** Top-level variable values after evaluation, for the Customizer to read back. */
  topLevelVars: Map<string, Value>;
  /**
   * What each `get_size()` / `get_position()` measured, and the moves each
   * `center()` made, by `measureKey`: every distinct value it produced, in the
   * order they came. One value means the call can be written as that value;
   * more means it measures a different object each time it runs.
   *
   * A `center()` records `[[offset, [dx, dy, dz]], …]`: the source offset of
   * each statement inside it that moved, and how far.
   */
  measurements: Map<string, Value[]>;
  /** Files a measurement needed that were not loaded; see `Measurer.unloaded`. */
  unloadedAssets: Set<string>;
}

/**
 * Built-in constants.
 *
 * Resolved only when no variable of the same name is in scope, so `PI = 3;`
 * shadows the constant rather than being an error — matching OpenSCAD, where
 * these live in the builtin context that parents the root scope.
 *
 * `PI` is the only constant stock OpenSCAD defines. Infinity and NaN are
 * produced arithmetically (`1 / 0`, `0 / 0`), not spelled as identifiers;
 * adding `inf`/`nan`/`E` here would be a language extension, and would need a
 * legacy downgrade path under spec feature 21.
 */
export const BUILTIN_CONSTANTS: Record<string, Value> = {
  PI: Math.PI,
};

const MAX_RECURSION_DEFAULT = 200;
const MAX_NODES_DEFAULT = 250_000;

/** Thrown to unwind when a hard limit is hit; caught at the top of `evaluate`. */
class EvaluationHalt extends Error {}

// ---------------------------------------------------------------------------

class Interpreter {
  readonly diagnostics = new DiagnosticBag();
  private depth = 0;
  private nodeCount = 0;
  private readonly maxDepth: number;
  private readonly maxNodes: number;
  private readonly includes: Map<string, ScadFile>;
  /** Guards against `include` cycles. */
  private readonly includeStack: string[] = [];
  private readonly measurements = new Map<string, Value[]>();
  private readonly unloadedAssets = new Set<string>();

  constructor(private readonly options: EvaluateOptions) {
    this.maxDepth = options.maxRecursionDepth ?? MAX_RECURSION_DEFAULT;
    this.maxNodes = options.maxNodes ?? MAX_NODES_DEFAULT;
    this.includes = options.includes ?? new Map();
  }

  private get builtinContext(): BuiltinContext {
    return {
      warn: (message, span, code) => this.diagnostics.warn(message, span, code),
      random: () => Math.random(),
    };
  }

  private countNode(): void {
    if (++this.nodeCount > this.maxNodes) {
      this.diagnostics.error(
        `Geometry limit reached (${this.maxNodes} nodes). This usually means unbounded recursion.`,
        undefined,
        'eval.node-limit',
      );
      throw new EvaluationHalt();
    }
  }

  // -- entry point ----------------------------------------------------------

  run(file: ScadFile): EvaluateResult {
    const root = new Scope();
    this.seedSpecials(root);

    const children: SceneNode[] = [];
    try {
      this.executeScope(file.body, root, children, file.file, true);
    } catch (err) {
      if (!(err instanceof EvaluationHalt)) {
        if (err instanceof ScadError) this.diagnostics.add(err.diagnostic);
        else throw err;
      }
    }

    return {
      // The top level is itself a brace scope: a negative() written here cuts
      // everything, but that is because *here* is the global scope.
      root: scopeGroup(children),
      diagnostics: this.diagnostics,
      topLevelVars: root.vars,
      measurements: this.measurements,
      unloadedAssets: this.unloadedAssets,
    };
  }

  private seedSpecials(scope: Scope): void {
    scope.specials.set('$fn', DEFAULT_RESOLUTION.fn);
    scope.specials.set('$fa', DEFAULT_RESOLUTION.fa);
    scope.specials.set('$fs', DEFAULT_RESOLUTION.fs);
    scope.specials.set('$t', this.options.time ?? 0);
    scope.specials.set('$preview', this.options.preview ?? true);
    const vp = this.options.viewport;
    scope.specials.set('$vpr', vp?.rotation ? [...vp.rotation] : [55, 0, 25]);
    scope.specials.set('$vpt', vp?.translation ? [...vp.translation] : [0, 0, 0]);
    scope.specials.set('$vpd', vp?.distance ?? 140);
    scope.specials.set('$vpf', vp?.fov ?? 22.5);
    scope.specials.set('$children', 0);
  }

  // -- scope execution ------------------------------------------------------

  /**
   * Runs a list of statements in `scope`, OpenSCAD-style: declarations are
   * hoisted, then assignments are evaluated in source order, then geometry.
   */
  private executeScope(
    statements: Statement[],
    scope: Scope,
    out: SceneNode[],
    file: string,
    isTopLevel = false,
    /**
     * Set for a bare block's body: its declarations and assignments were
     * already gathered into `scope` by the scope it sits in.
     */
    hoisted = false,
    /**
     * Where each statement's nodes go, when a caller needs them kept apart —
     * `center()` measures and moves each statement as one thing. Defaults to
     * `out` for every statement.
     */
    sinkFor: (stmt: Statement) => SceneNode[] = () => out,
  ): void {
    const flattened = this.spliceIncludes(statements, scope, file);
    if (!hoisted) this.declareScope(flattened, scope, isTopLevel);

    // Pass 3: everything that produces geometry or output.
    for (const stmt of flattened) {
      if (stmt.kind === 'assign' || stmt.kind === 'module-decl' || stmt.kind === 'function-decl') {
        continue;
      }
      const sink = sinkFor(stmt);
      if (isBareBlock(stmt)) {
        // Not a scope for names, as in OpenSCAD — its assignments are already
        // in `scope` — but still a group, and so still the boundary a
        // negative() inside it cuts within.
        const kids: SceneNode[] = [];
        this.executeScope(stmt.body, scope, kids, file, false, true);
        this.emit(sink, scopeGroup(kids, stmt.roles, stmt.span));
        continue;
      }
      this.executeStatement(stmt, scope, sink, file);
    }
  }

  /**
   * Passes 1 and 2 of a scope: its declarations, then its assignments.
   *
   * Both reach into bare `{ … }` blocks, because OpenSCAD does not treat an
   * anonymous block as a scope: `{ size = 4; } cube(size);` is a 4 mm cube.
   * They stop at everything else with braces — a module call's children, `if`,
   * `for`, `let`, a module body — which are scopes, and own their names.
   */
  private declareScope(statements: Statement[], scope: Scope, isTopLevel: boolean): void {
    const declared = hoistable(statements);

    // Pass 1: hoist declarations, so a module may be called before it is defined.
    for (const { stmt } of declared) {
      if (stmt.kind === 'module-decl') {
        scope.modules.set(stmt.name, { decl: stmt, scope });
      } else if (stmt.kind === 'function-decl') {
        scope.functions.set(stmt.name, {
          name: stmt.name,
          params: stmt.params,
          body: stmt.body,
          scope,
        });
      }
    }

    // Pass 2: assignments, in source order; the last write to a name wins for
    // the whole scope.
    for (const { stmt, nested } of declared) {
      if (stmt.kind !== 'assign') continue;
      // The Customizer only ever offers the file's own top-level assignments,
      // so only those take its values.
      const override = isTopLevel && !nested ? this.options.parameters?.[stmt.name] : undefined;
      if (override !== undefined) {
        scope.setVar(stmt.name, override);
        continue;
      }
      scope.setVar(stmt.name, this.evalExpr(stmt.value, scope));
    }

    // Customizer parameters for names the script never assigns still need to
    // exist, otherwise a control silently does nothing.
    if (isTopLevel && this.options.parameters) {
      for (const [name, value] of Object.entries(this.options.parameters)) {
        if (!scope.vars.has(name) && !scope.specials.has(name)) scope.setVar(name, value);
      }
    }

  }

  /**
   * Replaces `include` statements with the included file's statements, and
   * registers `use`d files' declarations without running their geometry.
   */
  private spliceIncludes(statements: Statement[], scope: Scope, file: string): Statement[] {
    if (!statements.some((s) => s.kind === 'include' || s.kind === 'use')) return statements;

    const out: Statement[] = [];
    for (const stmt of statements) {
      if (stmt.kind === 'include') {
        const included = this.includes.get(stmt.path);
        if (!included) {
          this.diagnostics.error(
            `Cannot resolve include <${stmt.path}>.`,
            stmt.span,
            'eval.unresolved-include',
            stmt.path,
          );
          continue;
        }
        if (this.includeStack.includes(stmt.path)) {
          this.diagnostics.warn(
            `Circular include <${stmt.path}> ignored.`,
            stmt.span,
            'eval.circular-include',
          );
          continue;
        }
        this.includeStack.push(stmt.path);
        out.push(...this.spliceIncludes(included.body, scope, included.file));
        this.includeStack.pop();
      } else if (stmt.kind === 'use') {
        const used = this.includes.get(stmt.path);
        if (!used) {
          this.diagnostics.error(
            `Cannot resolve use <${stmt.path}>.`,
            stmt.span,
            'eval.unresolved-use',
            stmt.path,
          );
          continue;
        }
        // `use` imports definitions only — never variables, never geometry.
        const usedScope = new Scope(scope, scope);
        // The library's own `include`/`use` lines are part of it: without
        // following them, whatever it pulls in is silently absent and a missing
        // nested file surfaces as an undefined function instead of a missing file.
        if (this.includeStack.includes(stmt.path)) continue;
        this.includeStack.push(stmt.path);
        const body = this.spliceIncludes(used.body, usedScope, used.file);
        this.includeStack.pop();
        for (const s of body) {
          if (s.kind === 'module-decl') scope.modules.set(s.name, { decl: s, scope: usedScope });
          else if (s.kind === 'function-decl') {
            scope.functions.set(s.name, { name: s.name, params: s.params, body: s.body, scope: usedScope });
          }
        }
      } else {
        out.push(stmt);
      }
    }
    return out;
  }

  private executeStatement(stmt: Statement, scope: Scope, out: SceneNode[], file: string): void {
    switch (stmt.kind) {
      case 'empty':
      case 'include':
      case 'use':
      case 'assign':
      case 'module-decl':
      case 'function-decl':
        return;

      case 'block': {
        const inner = new Scope(scope, scope);
        const kids: SceneNode[] = [];
        this.executeScope(stmt.body, inner, kids, file);
        this.emit(out, scopeGroup(kids, stmt.roles, stmt.span));
        return;
      }

      case 'if': {
        const taken = isTruthy(this.evalExpr(stmt.condition, scope)) ? stmt.then : stmt.else;
        if (!taken) return;
        const kids: SceneNode[] = [];
        this.executeStatement(taken, new Scope(scope, scope), kids, file);
        this.emit(out, group(kids, stmt.roles, stmt.span));
        return;
      }

      case 'for':
      case 'intersection-for': {
        const kids: SceneNode[] = [];
        this.iterateForClauses(stmt.clauses, 0, scope, (iterScope) => {
          this.executeStatement(stmt.body, iterScope, kids, file);
        });
        this.emit(
          out,
          stmt.kind === 'for'
            ? group(kids, stmt.roles, stmt.span)
            : node('intersection', {}, kids, stmt.roles, stmt.span),
        );
        return;
      }

      case 'for-c': {
        const kids: SceneNode[] = [];
        let iterScope = new Scope(scope, scope);
        for (const init of stmt.init) iterScope.setVar(init.name, this.evalExpr(init.value, iterScope));
        let guard = 0;
        while (isTruthy(this.evalExpr(stmt.condition, iterScope))) {
          if (++guard > 1_000_000) {
            this.diagnostics.error(
              'C-style `for` exceeded 1,000,000 iterations; aborting.',
              stmt.span,
              'eval.loop-limit',
            );
            break;
          }
          const bodyScope = new Scope(iterScope, iterScope);
          this.executeStatement(stmt.body, bodyScope, kids, file);
          const nextScope = new Scope(scope, scope);
          for (const [k, v] of iterScope.vars) nextScope.vars.set(k, v);
          for (const [k, v] of iterScope.specials) nextScope.specials.set(k, v);
          for (const upd of stmt.update) nextScope.setVar(upd.name, this.evalExpr(upd.value, iterScope));
          iterScope = nextScope;
        }
        this.emit(out, group(kids, stmt.roles, stmt.span));
        return;
      }

      case 'let-stmt': {
        const inner = new Scope(scope, scope);
        for (const b of stmt.bindings) inner.setVar(b.name, this.evalExpr(b.value, inner));
        const kids: SceneNode[] = [];
        this.executeStatement(stmt.body, inner, kids, file);
        this.emit(out, group(kids, stmt.roles, stmt.span));
        return;
      }

      case 'assert-stmt': {
        this.runAssert(stmt.args, scope, stmt.span);
        if (stmt.body) {
          const kids: SceneNode[] = [];
          this.executeStatement(stmt.body, scope, kids, file);
          this.emit(out, group(kids, stmt.roles, stmt.span));
        }
        return;
      }

      case 'echo-stmt': {
        this.runEcho(stmt.args, scope, stmt.span);
        if (stmt.body) {
          const kids: SceneNode[] = [];
          this.executeStatement(stmt.body, scope, kids, file);
          this.emit(out, group(kids, stmt.roles, stmt.span));
        }
        return;
      }

      case 'module-call':
        this.callModule(stmt, scope, out, file);
        return;

      default: {
        const never: never = stmt;
        throw new Error(`Unhandled statement ${(never as Statement).kind}`);
      }
    }
  }

  private emit(out: SceneNode[], n: SceneNode): void {
    this.countNode();
    out.push(n);
  }

  /** Recursively expands nested `for` clauses into a cartesian product. */
  private iterateForClauses(
    clauses: ForClause[],
    index: number,
    scope: Scope,
    body: (scope: Scope) => void,
  ): void {
    if (index >= clauses.length) {
      body(scope);
      return;
    }
    const clause = clauses[index];
    const source = this.evalExpr(clause.value, scope);
    const items = this.iterableOf(source, clause.span);
    for (const item of items) {
      const iterScope = new Scope(scope, scope);
      iterScope.setVar(clause.name, item);
      this.iterateForClauses(clauses, index + 1, iterScope, body);
    }
  }

  /** Values a `for` may loop over. Non-iterables yield a single iteration. */
  private iterableOf(v: Value, span?: SourceSpan): Value[] {
    if (Array.isArray(v)) return v;
    if (v instanceof RangeValue) {
      const count = v.length;
      if (count === undefined) {
        this.diagnostics.warn(
          'Range does not terminate (step is zero or points away from the end); skipping.',
          span,
          'eval.bad-range',
        );
        return [];
      }
      if (count > 1_000_000) {
        this.diagnostics.error(
          `Range would produce ${count} iterations; aborting to protect the session.`,
          span,
          'eval.loop-limit',
        );
        throw new EvaluationHalt();
      }
      return v.toArray();
    }
    if (typeof v === 'string') return [...v];
    if (v === undefined) return [];
    return [v];
  }

  // -- module calls ---------------------------------------------------------

  private callModule(
    stmt: Extract<Statement, { kind: 'module-call' }>,
    scope: Scope,
    out: SceneNode[],
    file: string,
  ): void {
    const { name } = stmt;

    // `children()` replays the caller's children rather than instantiating a module.
    if (name === 'children') {
      this.instantiateChildren(stmt, scope, out, file);
      return;
    }

    // Legacy `assign(x = 1) ...`: deprecated in OpenSCAD but still common in
    // older scripts. It binds variables for its children, so — unlike every
    // other built-in module — it must run before they are evaluated.
    if (name === 'assign' && !scope.lookupModule('assign')) {
      const inner = new Scope(scope, scope);
      for (const arg of stmt.args) {
        if (!arg.name) {
          this.diagnostics.warn(
            '`assign()` takes only named arguments.',
            arg.span,
            'eval.assign-positional',
          );
          continue;
        }
        inner.setVar(arg.name, this.evalExpr(arg.value, scope));
      }
      const assigned: SceneNode[] = [];
      for (const child of stmt.children) {
        this.executeStatement(child, new Scope(inner, inner), assigned, file);
      }
      this.emit(out, group(assigned, stmt.roles, stmt.span));
      return;
    }

    const userModule = scope.lookupModule(name);
    if (userModule) {
      this.callUserModule(userModule, stmt, scope, out, file);
      return;
    }

    // Not in the built-in table, because it is not a node: it moves its
    // children and hands them on, so it needs them one statement at a time.
    const axes = CENTER_AXES[name];
    if (axes) {
      this.callCenter(name, axes, stmt, scope, out, file);
      return;
    }

    const builtin = BUILTIN_MODULES[name];
    if (builtin) {
      const kids: SceneNode[] = [];
      // `translate(…) { a; b; }` writes a brace scope; `translate(…) a;` does
      // not. The block is unwrapped either way, so the distinction is recorded
      // here — it is what bounds a negative() written inside those braces.
      const braced = this.hasBracedChildren(stmt.children);
      this.executeChildren(stmt.children, scope, kids, file);
      const args = this.bindArguments(
        builtin.params, stmt.args, scope, name, stmt.nameSpan, builtin.acceptsExtra, builtin.aliases,
      );
      const built = builtin.build(args, kids, scope, this, stmt.span);
      if (built) {
        this.emit(out, {
          ...built,
          params: braced ? { ...built.params, braced: true } : built.params,
          roles: [...stmt.roles, ...built.roles],
        });
      }
      return;
    }

    const replacement = REPLACED_MODULES[name];
    if (replacement) {
      // Naming the new spelling costs one line here and saves a search through
      // the changelog. "Unknown module" is true and useless.
      this.diagnostics.error(
        `\`${name}()\` has been replaced by ${replacement}.`,
        stmt.nameSpan,
        'eval.replaced-module',
      );
      return;
    }

    this.diagnostics.warn(`Ignoring unknown module \`${name}()\`.`, stmt.nameSpan, 'eval.unknown-module');
  }

  /**
   * `center() { … }`, and `centerx()`, `centery()`, `centerz()`, `centerxy()`
   * (BetterSCAD extension): everything inside after the first thing is moved so
   * its bounding box is centred on the first thing's, on the named axes.
   *
   * It moves, and nothing else. The children go into the enclosing list as if
   * the call were not there — not grouped — so `difference() center() { a; b; }`
   * subtracts `b` from `a`, `hull() center() { … }` hulls everything inside,
   * and a `negative()` inside reaches whatever scope encloses the call. The
   * braces are still a scope for names, as any module call's are.
   *
   * Each statement inside is one thing: a `for` loop is measured and moved as a
   * whole, and so is `children()`. That is what lets the export write the move
   * on the statement it was written on.
   *
   * The moves are measured here but applied as ordinary transforms, so the
   * geometry is built once and the kernel never hears of `center()`.
   */
  private callCenter(
    name: string,
    axes: readonly [boolean, boolean, boolean],
    stmt: Extract<Statement, { kind: 'module-call' }>,
    scope: Scope,
    out: SceneNode[],
    file: string,
  ): void {
    // Each statement's nodes kept apart, in source order.
    const things: { stmt: Statement; nodes: SceneNode[] }[] = [];
    const sinkFor = (s: Statement): SceneNode[] => {
      const nodes: SceneNode[] = [];
      things.push({ stmt: s, nodes });
      return nodes;
    };
    if (this.hasBracedChildren(stmt.children)) {
      const block = stmt.children[0] as Extract<Statement, { kind: 'block' }>;
      this.executeScope(block.body, new Scope(scope, scope), [], file, false, false, sinkFor);
    } else {
      for (const child of stmt.children) {
        this.executeStatement(child, new Scope(scope, scope), sinkFor(child), file);
      }
    }

    // Emits every node as it was, with the call's own modifiers on each.
    const unmoved = (): void => {
      for (const thing of things) {
        for (const n of thing.nodes) out.push(this.withRoles(n, stmt.roles));
      }
    };

    // A `*` statement is not there, and nor is one that produced no node —
    // an `if` not taken, an assignment.
    const measurable = (n: SceneNode): boolean => resolveContribution(n.roles) !== 'ignored';
    const present = things.filter((t) => t.nodes.some(measurable));
    if (present.length < 2) {
      if (present.length === 1) {
        this.diagnostics.warn(
          `\`${name}()\` has one thing inside it and nothing to centre it on, so it is left ` +
            'where it is. To centre a shape on the origin, use its `center = true`.',
          stmt.nameSpan,
          'eval.center-alone',
        );
      }
      unmoved();
      return;
    }

    const boxes: (Bounds | undefined)[] = [];
    for (const thing of present) {
      // Measured as the shape it is: a `%` ghost or a negative() is centred on
      // the geometry it would draw, not on nothing.
      const object = group(thing.nodes.filter(measurable).map((n) => (n.roles.length === 0 ? n : { ...n, roles: [] })));
      const box = this.measureBounds(object, name, stmt.nameSpan, 'nothing is moved');
      if (box === 'unavailable') {
        // No kernel, or a file still to be read: already reported, or the
        // compile runs again once the file is in.
        unmoved();
        return;
      }
      boxes.push(box);
    }

    const anchor = boxes[0];
    if (!anchor) {
      this.diagnostics.warn(
        `\`${name}()\`: the first thing inside it has no geometry, so there is nothing to centre ` +
          'the rest on; they are left where they are.',
        stmt.nameSpan,
        'eval.center-empty',
      );
      unmoved();
      return;
    }
    const centre = (box: Bounds): [number, number, number] =>
      [0, 1, 2].map((i) => (box.min[i] + box.max[i]) / 2) as [number, number, number];
    const target = centre(anchor);

    const moves = new Map<Statement, [number, number, number]>();
    const recorded: Value[] = [];
    present.forEach((thing, i) => {
      const box = boxes[i];
      // Nothing to measure — an empty `for` — is nothing to move.
      if (i === 0 || !box) return;
      const own = centre(box);
      const move = [0, 1, 2].map((k) => (axes[k] ? settle(target[k] - own[k]) : 0)) as [number, number, number];
      if (move.every((d) => d === 0)) return;
      moves.set(thing.stmt, move);
      recorded.push([thing.stmt.span.start.offset, [...move]]);
    });

    // Kept like a `get_size()` value: the export writes the moves, and a call
    // that moves things differently from run to run has no one set to write.
    const key = measureKey(stmt.span);
    const seen = this.measurements.get(key);
    if (!seen) this.measurements.set(key, [recorded]);
    else if (!seen.some((v) => deepEqual(v, recorded))) seen.push(recorded);

    for (const thing of things) {
      const move = moves.get(thing.stmt);
      for (const n of thing.nodes) {
        if (!move) {
          out.push(this.withRoles(n, stmt.roles));
          continue;
        }
        // The node's own modifiers go on the moved node: a `#` marks the shape
        // where it now is, and a negative() cuts where it now is.
        const moved = node('transform', { matrix: translation(...move) }, [{ ...n, roles: [] }], n.roles, n.span);
        this.emit(out, this.withRoles(moved, stmt.roles));
      }
    }
  }

  /** `n` with `roles` added in front of its own; `n` itself when there are none. */
  private withRoles(n: SceneNode, roles: string[]): SceneNode {
    return roles.length === 0 ? n : { ...n, roles: [...roles, ...n.roles] };
  }

  private callUserModule(
    def: ModuleDef,
    stmt: Extract<Statement, { kind: 'module-call' }>,
    callerScope: Scope,
    out: SceneNode[],
    file: string,
  ): void {
    if (this.depth >= this.maxDepth) {
      this.diagnostics.error(
        `Maximum module recursion depth (${this.maxDepth}) exceeded in \`${stmt.name}()\`.`,
        stmt.nameSpan,
        'eval.recursion-limit',
      );
      throw new EvaluationHalt();
    }

    // Lexical parent is the definition site; dynamic parent is the call site,
    // which is what makes `$fn` and friends propagate into the callee.
    const invocation = new Scope(def.scope, callerScope);
    this.bindParameters(def.decl.params, stmt.args, callerScope, invocation, stmt.name, stmt.nameSpan);
    invocation.children = { statements: stmt.children, scope: callerScope };
    invocation.specials.set('$children', stmt.children.length === 0 ? 0 : this.countChildStatements(stmt.children));

    const kids: SceneNode[] = [];
    this.depth++;
    try {
      const bodyScope = new Scope(invocation, invocation);
      bodyScope.children = invocation.children;
      this.executeStatement(def.decl.body, bodyScope, kids, file);
    } finally {
      this.depth--;
    }
    // A module body is a scope even when written without braces, so a
    // negative() inside a module can never reach out and cut its caller.
    this.emit(out, scopeGroup(kids, stmt.roles, stmt.span));
  }

  /**
   * `$children` counts the children of the instantiation, where a single block
   * child counts as its contained statements.
   */
  private countChildStatements(children: Statement[]): number {
    if (children.length === 1 && children[0].kind === 'block') {
      return children[0].body.filter((s) => this.isGeometryStatement(s)).length;
    }
    return children.filter((s) => this.isGeometryStatement(s)).length;
  }

  private isGeometryStatement(s: Statement): boolean {
    return !['assign', 'module-decl', 'function-decl', 'empty', 'include', 'use'].includes(s.kind);
  }

  private childStatementList(ctx: ChildrenContext): Statement[] {
    const { statements } = ctx;
    if (statements.length === 1 && statements[0].kind === 'block') {
      return statements[0].body.filter((s) => this.isGeometryStatement(s));
    }
    return statements.filter((s) => this.isGeometryStatement(s));
  }

  /**
   * Instantiates a built-in module's children, one scene node per statement.
   *
   * `difference() { a; b; }` has a single *syntactic* child — the brace block —
   * but two CSG operands. Unwrapping the block here is what makes `difference`,
   * `intersection`, `hull` and `minkowski` see their operands separately;
   * without it every braced boolean would collapse to a no-op union.
   *
   * A block carrying its own modifiers is left intact, because those modifiers
   * apply to the block as a whole.
   */
  /** Whether a module instantiation's children were written as a `{ … }` block. */
  private hasBracedChildren(children: Statement[]): boolean {
    return children.length === 1 && children[0].kind === 'block' && children[0].roles.length === 0;
  }

  private executeChildren(
    children: Statement[],
    scope: Scope,
    out: SceneNode[],
    file: string,
  ): void {
    const only = children[0];
    if (children.length === 1 && only.kind === 'block' && only.roles.length === 0) {
      // A fresh scope so the block's own assignments stay local to it.
      this.executeScope(only.body, new Scope(scope, scope), out, file);
      return;
    }
    for (const child of children) {
      this.executeStatement(child, new Scope(scope, scope), out, file);
    }
  }

  private instantiateChildren(
    stmt: Extract<Statement, { kind: 'module-call' }>,
    scope: Scope,
    out: SceneNode[],
    file: string,
  ): void {
    const ctx = scope.lookupChildren();
    if (!ctx) {
      this.diagnostics.warn(
        '`children()` used outside a module definition.',
        stmt.nameSpan,
        'eval.children-outside-module',
      );
      return;
    }
    const list = this.childStatementList(ctx);
    const selector = stmt.args.length > 0 ? this.evalExpr(stmt.args[0].value, scope) : undefined;

    let indices: number[];
    if (selector === undefined) {
      indices = list.map((_, i) => i);
    } else if (typeof selector === 'number') {
      indices = [Math.floor(selector)];
    } else if (selector instanceof RangeValue) {
      indices = selector.toArray().map((n) => Math.floor(n));
    } else if (Array.isArray(selector)) {
      indices = selector.filter((n): n is number => typeof n === 'number').map((n) => Math.floor(n));
    } else {
      this.diagnostics.warn(
        '`children()` expects a number, range or vector of indices.',
        stmt.nameSpan,
        'eval.children-selector',
      );
      return;
    }

    const kids: SceneNode[] = [];
    for (const i of indices) {
      const child = list[i];
      if (!child) {
        this.diagnostics.warn(
          `children(${i}) is out of range; this module was given ${list.length} child${list.length === 1 ? '' : 'ren'}.`,
          stmt.nameSpan,
          'eval.children-range',
        );
        continue;
      }
      // Children evaluate in the scope they were *written* in, not where
      // `children()` appears — that is what makes them behave like arguments.
      this.executeStatement(child, new Scope(ctx.scope, scope), kids, file);
    }
    this.emit(out, group(kids, stmt.roles, stmt.span));
  }

  // -- argument binding -----------------------------------------------------

  /** Binds call arguments onto a user module's parameters, in the callee scope. */
  private bindParameters(
    params: Parameter[],
    args: Argument[],
    callerScope: Scope,
    calleeScope: Scope,
    what: string,
    span: SourceSpan,
  ): void {
    const filled = new Set<string>();

    // Named arguments first, so positional ones can skip the slots they took.
    for (const arg of args) {
      if (!arg.name) continue;
      const value = this.evalExpr(arg.value, callerScope);
      if (arg.name.startsWith('$')) {
        calleeScope.specials.set(arg.name, value);
        continue;
      }
      if (!params.some((p) => p.name === arg.name)) {
        this.diagnostics.warn(
          `\`${what}()\` has no parameter named \`${arg.name}\`.`,
          arg.span,
          'eval.unknown-argument',
        );
        continue;
      }
      calleeScope.vars.set(arg.name, value);
      filled.add(arg.name);
    }

    let next = 0;
    for (const arg of args) {
      if (arg.name) continue;
      while (next < params.length && filled.has(params[next].name)) next++;
      if (next >= params.length) {
        this.diagnostics.warn(
          `Too many arguments to \`${what}()\`; expected at most ${params.length}.`,
          arg.span,
          'eval.too-many-arguments',
        );
        break;
      }
      const param = params[next++];
      calleeScope.vars.set(param.name, this.evalExpr(arg.value, callerScope));
      filled.add(param.name);
    }

    // Defaults evaluate in the callee scope so they may reference earlier params.
    for (const param of params) {
      if (filled.has(param.name)) continue;
      calleeScope.vars.set(
        param.name,
        param.default ? this.evalExpr(param.default, calleeScope) : undefined,
      );
    }
    void span;
  }

  /** Binds call arguments for a built-in module, returning a name -> value map. */
  private bindArguments(
    params: string[],
    args: Argument[],
    scope: Scope,
    what: string,
    span: SourceSpan,
    acceptsExtra = false,
    aliases: Record<string, string> = {},
  ): Map<string, Value> {
    const bound = new Map<string, Value>();
    // Held back until every current name has been read, so that writing both
    // spellings means the same thing whichever order they appear in.
    const legacy = new Map<string, Value>();

    for (const arg of args) {
      if (!arg.name) continue;
      const value = this.evalExpr(arg.value, scope);
      if (arg.name.startsWith('$')) {
        bound.set(arg.name, value);
        continue;
      }
      const renamed = aliases[arg.name];
      if (renamed !== undefined) {
        if (!legacy.has(renamed)) legacy.set(renamed, value);
        continue;
      }
      if (!params.includes(arg.name) && !acceptsExtra) {
        this.diagnostics.warn(
          `\`${what}()\` has no parameter named \`${arg.name}\`.`,
          arg.span,
          'eval.unknown-argument',
        );
        continue;
      }
      bound.set(arg.name, value);
    }

    // The current name wins wherever both were written.
    for (const [name, value] of legacy) if (!bound.has(name)) bound.set(name, value);

    let next = 0;
    for (const arg of args) {
      if (arg.name) continue;
      while (next < params.length && bound.has(params[next])) next++;
      if (next >= params.length) {
        if (!acceptsExtra) {
          this.diagnostics.warn(
            `Too many arguments to \`${what}()\`.`,
            arg.span,
            'eval.too-many-arguments',
          );
        }
        break;
      }
      bound.set(params[next++], this.evalExpr(arg.value, scope));
    }
    void span;
    return bound;
  }

  // -- echo / assert --------------------------------------------------------

  private runEcho(args: Argument[], scope: Scope, span: SourceSpan): void {
    const parts = args.map((a) => ({ name: a.name, value: this.evalExpr(a.value, scope) }));
    this.diagnostics.echo(`ECHO: ${echoArgs(parts)}`, span);
  }

  private runAssert(args: Argument[], scope: Scope, span: SourceSpan): void {
    const positional = args.filter((a) => !a.name);
    const named = new Map(args.filter((a) => a.name).map((a) => [a.name!, a.value]));
    const conditionExpr = named.get('condition') ?? positional[0]?.value;
    const messageExpr = named.get('message') ?? positional[1]?.value;

    if (!conditionExpr) {
      this.diagnostics.error('`assert()` requires a condition.', span, 'eval.assert-no-condition');
      return;
    }
    const condition = this.evalExpr(conditionExpr, scope);
    if (isTruthy(condition)) return;

    const detail = messageExpr ? `: ${toStringValue(this.evalExpr(messageExpr, scope))}` : '';
    throw new ScadError(`Assertion failed${detail}`, span, 'eval.assert-failed');
  }

  // -- expressions ----------------------------------------------------------

  evalExpr(expr: Expr, scope: Scope): Value {
    switch (expr.kind) {
      case 'number':
        return expr.value;
      case 'string':
        return expr.value;
      case 'bool':
        return expr.value;
      case 'undef':
        return undefined;

      case 'identifier': {
        const found = scope.lookupVar(expr.name);
        if (!found.found) {
          // Constants sit below every user scope, so an assignment of the same
          // name shadows them — which is exactly how OpenSCAD behaves.
          if (Object.hasOwn(BUILTIN_CONSTANTS, expr.name)) return BUILTIN_CONSTANTS[expr.name];
          // A bare identifier naming a function is a first-class function value.
          const fn = scope.lookupFunction(expr.name);
          if (fn) return new FunctionValue(fn.params, fn.body, fn.scope, fn.name);
          this.diagnostics.warn(
            `\`${expr.name}\` is not defined; using undef.`,
            expr.span,
            'eval.undefined-variable',
          );
        }
        return found.value;
      }

      case 'list': {
        const out: Value[] = [];
        for (const element of expr.elements) this.evalListElement(element, scope, out);
        return out;
      }

      case 'range': {
        const begin = asNumber(this.evalExpr(expr.start, scope));
        const end = asNumber(this.evalExpr(expr.end, scope));
        const step = expr.step === undefined ? 1 : asNumber(this.evalExpr(expr.step, scope));
        if (Number.isNaN(begin) || Number.isNaN(end) || Number.isNaN(step)) {
          this.diagnostics.warn('Range bounds must be numbers.', expr.span, 'eval.bad-range');
          return undefined;
        }
        if (step === 0) {
          this.diagnostics.warn('Range step is zero; the range is empty.', expr.span, 'eval.bad-range');
        }
        return new RangeValue(begin, step, end);
      }

      case 'index': {
        const target = this.evalExpr(expr.target, scope);
        const index = this.evalExpr(expr.index, scope);
        return this.indexInto(target, index);
      }

      case 'member': {
        const target = this.evalExpr(expr.target, scope);
        const slot = { x: 0, y: 1, z: 2 }[expr.property];
        if (slot === undefined || !Array.isArray(target)) return undefined;
        return target[slot];
      }

      case 'unary': {
        const operand = this.evalExpr(expr.operand, scope);
        if (expr.op === '!') return !isTruthy(operand);
        if (expr.op === '~') return typeof operand === 'number' ? (~toUint32(operand)) >>> 0 : undefined;
        if (expr.op === '+') return typeof operand === 'number' ? operand : undefined;
        if (typeof operand === 'number') return -operand;
        if (Array.isArray(operand)) return operand.map((e) => (typeof e === 'number' ? -e : undefined));
        return undefined;
      }

      case 'binary':
        return this.evalBinary(expr.op, expr.left, expr.right, scope, expr.span);

      case 'ternary':
        return isTruthy(this.evalExpr(expr.condition, scope))
          ? this.evalExpr(expr.then, scope)
          : this.evalExpr(expr.else, scope);

      case 'let': {
        const inner = new Scope(scope, scope);
        for (const b of expr.bindings) inner.setVar(b.name, this.evalExpr(b.value, inner));
        return this.evalExpr(expr.body, inner);
      }

      case 'assert-expr': {
        this.runAssert(expr.args, scope, expr.span);
        return expr.body ? this.evalExpr(expr.body, scope) : undefined;
      }

      case 'echo-expr': {
        this.runEcho(expr.args, scope, expr.span);
        return expr.body ? this.evalExpr(expr.body, scope) : undefined;
      }

      case 'lambda':
        return new FunctionValue(expr.params, expr.body, scope, 'anonymous');

      case 'call':
        return this.evalCall(expr, scope);

      case 'measure':
        return this.evalMeasure(expr, scope);

      default: {
        const never: never = expr;
        throw new Error(`Unhandled expression ${(never as Expr).kind}`);
      }
    }
  }

  private indexInto(target: Value, index: Value): Value {
    if (typeof index !== 'number') return undefined;
    const i = Math.floor(index);
    if (typeof target === 'string') {
      const chars = [...target];
      return i >= 0 && i < chars.length ? chars[i] : undefined;
    }
    if (Array.isArray(target)) return i >= 0 && i < target.length ? target[i] : undefined;
    if (target instanceof RangeValue) {
      const arr = target.toArray();
      return i >= 0 && i < arr.length ? arr[i] : undefined;
    }
    return undefined;
  }

  private evalListElement(element: ListElement, scope: Scope, out: Value[]): void {
    switch (element.kind) {
      case 'item':
        out.push(this.evalExpr(element.value, scope));
        return;

      case 'each': {
        const value = this.evalExpr(element.value, scope);
        // `each undef` contributes nothing, which is how `each` is used to
        // conditionally omit elements.
        if (value === undefined) return;
        out.push(...toList(value));
        return;
      }

      case 'comp-for':
        this.iterateForClauses(element.clauses, 0, scope, (iterScope) => {
          this.evalListElement(element.body, iterScope, out);
        });
        return;

      case 'comp-for-c': {
        let iterScope = new Scope(scope, scope);
        for (const init of element.init) iterScope.setVar(init.name, this.evalExpr(init.value, iterScope));
        let guard = 0;
        while (isTruthy(this.evalExpr(element.condition, iterScope))) {
          if (++guard > 1_000_000) {
            this.diagnostics.error(
              'C-style list comprehension exceeded 1,000,000 iterations; aborting.',
              element.span,
              'eval.loop-limit',
            );
            break;
          }
          this.evalListElement(element.body, iterScope, out);
          const nextScope = new Scope(scope, scope);
          for (const [k, v] of iterScope.vars) nextScope.vars.set(k, v);
          for (const [k, v] of iterScope.specials) nextScope.specials.set(k, v);
          for (const upd of element.update) nextScope.setVar(upd.name, this.evalExpr(upd.value, iterScope));
          iterScope = nextScope;
        }
        return;
      }

      case 'comp-if': {
        if (isTruthy(this.evalExpr(element.condition, scope))) {
          this.evalListElement(element.then, scope, out);
        } else if (element.else) {
          this.evalListElement(element.else, scope, out);
        }
        return;
      }

      case 'comp-let': {
        const inner = new Scope(scope, scope);
        for (const b of element.bindings) inner.setVar(b.name, this.evalExpr(b.value, inner));
        this.evalListElement(element.body, inner, out);
        return;
      }
    }
  }

  private evalBinary(
    op: string,
    leftExpr: Expr,
    rightExpr: Expr,
    scope: Scope,
    span: SourceSpan,
  ): Value {
    // Short-circuit before evaluating the right-hand side.
    if (op === '&&') {
      return isTruthy(this.evalExpr(leftExpr, scope)) ? isTruthy(this.evalExpr(rightExpr, scope)) : false;
    }
    if (op === '||') {
      return isTruthy(this.evalExpr(leftExpr, scope)) ? true : isTruthy(this.evalExpr(rightExpr, scope));
    }

    const a = this.evalExpr(leftExpr, scope);
    const b = this.evalExpr(rightExpr, scope);

    switch (op) {
      case '==':
        return deepEqual(a, b);
      case '!=':
        return !deepEqual(a, b);
      case '<':
        return compare(a, b) < 0;
      case '<=':
        return compare(a, b) <= 0;
      case '>':
        return compare(a, b) > 0;
      case '>=':
        return compare(a, b) >= 0;
      case '+':
        return this.arithmetic(a, b, (x, y) => x + y, span, '+');
      case '-':
        return this.arithmetic(a, b, (x, y) => x - y, span, '-');
      case '%':
        if (typeof a !== 'number' || typeof b !== 'number') return undefined;
        return a % b;
      case '^':
        if (typeof a !== 'number' || typeof b !== 'number') return undefined;
        return Math.pow(a, b);
      case '/':
        return this.divide(a, b);
      case '*':
        return this.multiply(a, b, span);
      case '&':
      case '|':
      case '<<':
      case '>>':
        return bitwise(op, a, b);
      default:
        return undefined;
    }
  }

  /** `+`/`-`: numbers, or elementwise over equal-length vectors. */
  private arithmetic(
    a: Value,
    b: Value,
    f: (x: number, y: number) => number,
    span: SourceSpan,
    op: string,
  ): Value {
    if (typeof a === 'number' && typeof b === 'number') return f(a, b);
    if (Array.isArray(a) && Array.isArray(b)) {
      if (a.length !== b.length) {
        this.diagnostics.warn(
          `Cannot apply \`${op}\` to vectors of different lengths (${a.length} and ${b.length}).`,
          span,
          'eval.vector-length-mismatch',
        );
        return undefined;
      }
      return a.map((e, i) => this.arithmetic(e, b[i], f, span, op));
    }
    return undefined;
  }

  private divide(a: Value, b: Value): Value {
    if (typeof a === 'number' && typeof b === 'number') return a / b;
    if (Array.isArray(a) && typeof b === 'number') return a.map((e) => this.divide(e, b));
    return undefined;
  }

  /**
   * `*` is heavily overloaded in OpenSCAD: scalar product, scaling, dot
   * product, matrix-vector and matrix-matrix multiplication all share it.
   */
  private multiply(a: Value, b: Value, span: SourceSpan): Value {
    if (typeof a === 'number' && typeof b === 'number') return a * b;
    if (typeof a === 'number' && Array.isArray(b)) return b.map((e) => this.multiply(a, e, span));
    if (Array.isArray(a) && typeof b === 'number') return a.map((e) => this.multiply(e, b, span));

    if (!Array.isArray(a) || !Array.isArray(b)) return undefined;

    const aIsMatrix = a.length > 0 && Array.isArray(a[0]);
    const bIsMatrix = b.length > 0 && Array.isArray(b[0]);

    if (!aIsMatrix && !bIsMatrix) {
      // vector · vector -> scalar
      if (a.length !== b.length) {
        this.diagnostics.warn(
          `Dot product needs vectors of equal length (${a.length} and ${b.length}).`,
          span,
          'eval.vector-length-mismatch',
        );
        return undefined;
      }
      let sum = 0;
      for (let i = 0; i < a.length; i++) {
        const x = a[i];
        const y = b[i];
        if (typeof x !== 'number' || typeof y !== 'number') return undefined;
        sum += x * y;
      }
      return sum;
    }

    const asMatrix = (v: Value[]): number[][] | undefined => {
      const rows: number[][] = [];
      for (const row of v) {
        if (!Array.isArray(row)) return undefined;
        const cells: number[] = [];
        for (const cell of row) {
          if (typeof cell !== 'number') return undefined;
          cells.push(cell);
        }
        rows.push(cells);
      }
      return rows;
    };

    const asNumbers = (v: Value[]): number[] | undefined => {
      const out: number[] = [];
      for (const e of v) {
        if (typeof e !== 'number') return undefined;
        out.push(e);
      }
      return out;
    };

    if (aIsMatrix && bIsMatrix) {
      const ma = asMatrix(a);
      const mb = asMatrix(b);
      if (!ma || !mb || ma[0].length !== mb.length) return undefined;
      return ma.map((row) =>
        mb[0].map((_, j) => row.reduce((sum, cell, k) => sum + cell * mb[k][j], 0)),
      );
    }

    if (aIsMatrix && !bIsMatrix) {
      const ma = asMatrix(a);
      const vb = asNumbers(b);
      if (!ma || !vb || ma[0].length !== vb.length) return undefined;
      return ma.map((row) => row.reduce((sum, cell, k) => sum + cell * vb[k], 0));
    }

    // vector * matrix (row-vector convention)
    const va = asNumbers(a);
    const mb = asMatrix(b);
    if (!va || !mb || va.length !== mb.length) return undefined;
    return mb[0].map((_, j) => va.reduce((sum, cell, k) => sum + cell * mb[k][j], 0));
  }

  private evalCall(expr: Extract<Expr, { kind: 'call' }>, scope: Scope): Value {
    // Direct calls to a named function take the fast path; everything else
    // evaluates the callee to a FunctionValue first.
    if (expr.callee.kind === 'identifier') {
      const name = expr.callee.name;

      const userFn = scope.lookupFunction(name);
      if (userFn) {
        return this.invokeFunction(
          new FunctionValue(userFn.params, userFn.body, userFn.scope, userFn.name),
          expr.args,
          scope,
          expr.span,
        );
      }

      // A variable holding a function value shadows nothing but takes priority
      // over a builtin of the same name, matching OpenSCAD.
      const asVar = scope.lookupVar(name);
      if (asVar.found && asVar.value instanceof FunctionValue) {
        return this.invokeFunction(asVar.value, expr.args, scope, expr.span);
      }

      const builtin = BUILTIN_FUNCTIONS[name];
      if (builtin) {
        const args = this.bindBuiltinFunctionArgs(builtin.params, builtin.variadic ?? false, expr.args, scope, name);
        return builtin.fn(args, { ...this.builtinContext, span: expr.span });
      }

      if (Object.hasOwn(MEASURE_FUNCTIONS, name)) {
        // Parsed as a call only because its argument did not look like an
        // object, so "unknown function" would be false as well as unhelpful.
        this.diagnostics.warn(
          `\`${name}()\` measures an object, as in \`${name}(cube(10))\`, not a value; using undef.`,
          expr.span,
          'eval.measure-not-object',
        );
        return undefined;
      }
      this.diagnostics.warn(`\`${name}()\` is not a known function.`, expr.span, 'eval.unknown-function');
      return undefined;
    }

    const callee = this.evalExpr(expr.callee, scope);
    if (callee instanceof FunctionValue) return this.invokeFunction(callee, expr.args, scope, expr.span);
    this.diagnostics.warn(
      `Cannot call a value of type ${typeOf(callee)}.`,
      expr.span,
      'eval.not-callable',
    );
    return undefined;
  }

  /**
   * `get_size(object)` and `get_position(object)`.
   *
   * The object is instantiated exactly as it would be as a statement here,
   * then built and measured. Built in the render's own geometry session, so
   * measuring a part and then drawing it builds it once.
   *
   * Always three numbers, so `.z` works on a flat shape too: its z is 0.
   */
  private evalMeasure(expr: MeasureExpr, scope: Scope): Value {
    const name = expr.measure === 'size' ? 'get_size' : 'get_position';

    // A file written before these existed may have a `get_size()` of its own,
    // and calls it the ordinary way. Its function wins, as a user's function
    // wins over any built-in.
    const own = scope.lookupFunction(name);
    const asArgument = own && callExprOf(expr.body);
    if (own && asArgument) {
      return this.invokeFunction(
        new FunctionValue(own.params, own.body, own.scope, own.name),
        [{ value: asArgument, span: asArgument.span }],
        scope,
        expr.span,
      );
    }

    const kids: SceneNode[] = [];
    this.executeStatement(expr.body, new Scope(scope, scope), kids, expr.span.file);
    const object = group(kids);

    const bounds = this.measureBounds(object, name, expr.nameSpan, 'using undef');
    if (bounds === 'unavailable') return undefined;
    let value: Value;
    if (!bounds) {
      this.diagnostics.warn(
        `\`${name}()\`: the object has no geometry to measure; using undef.`,
        expr.span,
        'eval.measure-empty',
      );
      value = undefined;
    } else if (expr.measure === 'size') {
      value = bounds.max.map((high, i) => settle(high - bounds.min[i]));
    } else {
      value = bounds.min.map(settle);
    }

    const key = measureKey(expr.span);
    const seen = this.measurements.get(key);
    if (!seen) this.measurements.set(key, [value]);
    else if (!seen.some((v) => deepEqual(v, value))) seen.push(value);
    return value;
  }

  /**
   * Builds `object` and reads its bounding box, for `name()`.
   *
   * `undefined` is an object with no geometry. `'unavailable'` is one that
   * cannot be measured now: there is no kernel, which is warned about, or the
   * object imports a file not yet read, which is recorded in `unloadedAssets`
   * for the caller to read before evaluating again.
   */
  private measureBounds(
    object: SceneNode,
    name: string,
    nameSpan: SourceSpan,
    /** What happens instead, for the warning: "using undef", "nothing is moved". */
    instead: string,
  ): Bounds | 'unavailable' | undefined {
    const measurer = this.options.measurer;
    if (!measurer) {
      this.diagnostics.warn(
        `\`${name}()\` needs the geometry kernel, which is not loaded here; ${instead}.`,
        nameSpan,
        'eval.measure-no-kernel',
      );
      return 'unavailable';
    }
    const unloaded = measurer.unloaded(object);
    if (unloaded.length > 0) {
      for (const path of unloaded) this.unloadedAssets.add(path);
      return 'unavailable';
    }
    return measurer.measure(object);
  }

  private bindBuiltinFunctionArgs(
    params: string[],
    variadic: boolean,
    args: Argument[],
    scope: Scope,
    name: string,
  ): Value[] {
    if (variadic) return args.map((a) => this.evalExpr(a.value, scope));

    const slots = new Array<Value>(params.length).fill(undefined);
    const filled = new Set<number>();

    for (const arg of args) {
      if (!arg.name) continue;
      const index = params.indexOf(arg.name);
      if (index < 0) {
        this.diagnostics.warn(
          `\`${name}()\` has no parameter named \`${arg.name}\`.`,
          arg.span,
          'eval.unknown-argument',
        );
        continue;
      }
      slots[index] = this.evalExpr(arg.value, scope);
      filled.add(index);
    }

    let next = 0;
    for (const arg of args) {
      if (arg.name) continue;
      while (next < params.length && filled.has(next)) next++;
      if (next >= params.length) break;
      slots[next] = this.evalExpr(arg.value, scope);
      filled.add(next++);
    }
    return slots;
  }

  private invokeFunction(fn: FunctionValue, args: Argument[], callerScope: Scope, span: SourceSpan): Value {
    if (this.depth >= this.maxDepth) {
      this.diagnostics.error(
        `Maximum function recursion depth (${this.maxDepth}) exceeded in \`${fn.name}()\`.`,
        span,
        'eval.recursion-limit',
      );
      throw new EvaluationHalt();
    }
    const defScope = fn.env as Scope;
    const invocation = new Scope(defScope, callerScope);
    this.bindParameters(fn.params, args, callerScope, invocation, fn.name, span);
    this.depth++;
    try {
      return this.evalExpr(fn.body, invocation);
    } finally {
      this.depth--;
    }
  }

  // -- helpers exposed to the built-in module table -------------------------

  warn(message: string, span?: SourceSpan, code?: string): void {
    this.diagnostics.warn(message, span, code);
  }

  error(message: string, span?: SourceSpan, code?: string): void {
    this.diagnostics.error(message, span, code);
  }
}

/**
 * A measured number with the floating-point dust knocked off.
 *
 * A box translated by 0.1 three times measures 29.999999999999996 wide, and
 * `get_size(box()).x == 30` should be true of it. Twelve significant figures
 * is a nanometre on a metre-long part, far below anything that can be made.
 */
function settle(n: number): number {
  return n === 0 ? 0 : Number.parseFloat(n.toPrecision(12));
}

/**
 * The ordinary call a measured object would be, if it were a value.
 *
 * `get_size(foo(1))` parses as a measurement, but in a file with a
 * `function get_size` of its own it was always a call of `foo(1)`. Only a
 * plain module call reads both ways; a block or a `for` was never a value.
 */
function callExprOf(stmt: Statement): Extract<Expr, { kind: 'call' }> | undefined {
  if (stmt.kind !== 'module-call' || stmt.children.length > 0 || stmt.roles.length > 0) {
    return undefined;
  }
  return {
    kind: 'call',
    callee: { kind: 'identifier', name: stmt.name, span: stmt.nameSpan },
    args: stmt.args,
    span: stmt.span,
  };
}

// ---------------------------------------------------------------------------
// Built-in modules
// ---------------------------------------------------------------------------

interface BuiltinModule {
  params: string[];
  /**
   * Old parameter names still accepted, mapped to what they are called now.
   *
   * Kept working, kept out of sight: an alias binds exactly as its replacement
   * does, but it is absent from `params`, so nothing suggests it, the signature
   * does not list it, and it never takes a positional slot. Files that used the
   * old name go on working; nobody learns it from the editor.
   *
   * Written on the same call rather than in a shared table, because an alias
   * only means anything next to the name it replaced.
   */
  aliases?: Record<string, string>;
  /**
   * What each optional parameter falls back to, written as the source you would
   * type to get the same result.
   *
   * For tooling to show — the editor puts these in the signature it keeps on
   * screen — so they are display strings rather than values. Declared here, next
   * to the `build` that implements them, because the shortest leash available is
   * having the two in the same object literal; `defaults.test.js` then holds
   * them to it by rendering each call with the parameter left out and again with
   * it set to the default, and failing if the geometry differs.
   *
   * Only list a parameter whose fallback a single literal honestly describes.
   * `cylinder`'s `r` is "1, unless `d` or `r1`/`r2` say otherwise", which it
   * does not, so it is absent rather than half-true.
   */
  defaults?: Record<string, string>;
  /** Modules like `color()` tolerate arbitrary extra named arguments. */
  acceptsExtra?: boolean;
  build(
    args: Map<string, Value>,
    children: SceneNode[],
    scope: Scope,
    interp: Interpreter,
    span: SourceSpan,
  ): SceneNode | undefined;
}

/** Reads `$fn/$fa/$fs`, letting a call-site override (`sphere($fn=64)`) win. */
function resolutionFor(args: Map<string, Value>, scope: Scope): Resolution {
  const base = scope.resolution();
  return {
    fn: args.has('$fn') ? asNumber(args.get('$fn'), base.fn) : base.fn,
    fa: args.has('$fa') ? asNumber(args.get('$fa'), base.fa) : base.fa,
    fs: args.has('$fs') ? asNumber(args.get('$fs'), base.fs) : base.fs,
  };
}

function transformNode(matrix: Mat4, children: SceneNode[], span: SourceSpan): SceneNode {
  return node('transform', { matrix }, children, [], span);
}

/**
 * Reads the loose-number form of a vector argument — `translate(x, y, z)` in
 * place of `translate([x, y, z])` (BetterSCAD extension).
 *
 * Returns undefined unless a *second* positional argument is present, which is
 * what keeps every stock call shape on its original path: `translate([1,2,3])`,
 * `translate(v = [1,2,3])` and even `translate(5)` all reach the code they
 * always did. The third component defaults to 0, so `translate(x, y)` works the
 * way a 2D-minded reader expects.
 */
function looseVector(
  args: Map<string, Value>,
  first: string,
  fallback: number,
): [number, number, number] | undefined {
  const y = args.get('y');
  const z = args.get('z');
  if (y === undefined && z === undefined) return undefined;
  return [asNumber(args.get(first), fallback), asNumber(y, fallback), asNumber(z, fallback)];
}

/**
 * A `{ … }` written as a statement in its own right, rather than as the body
 * of a module call, `if`, `for` or module — the anonymous block OpenSCAD does
 * not count as a scope. One disabled with `*` is left out entirely, as though
 * it were commented out: its assignments do not leak either.
 */
function isBareBlock(stmt: Statement): stmt is Extract<Statement, { kind: 'block' }> {
  return stmt.kind === 'block' && !stmt.roles.includes('disabled');
}

/**
 * A scope's declarations and assignments in source order, including those
 * inside bare blocks, which belong to the scope around them. `nested` marks the
 * ones that came from inside a block.
 */
function hoistable(statements: Statement[], nested = false): { stmt: Statement; nested: boolean }[] {
  const out: { stmt: Statement; nested: boolean }[] = [];
  for (const stmt of statements) {
    if (isBareBlock(stmt)) out.push(...hoistable(stmt.body, true));
    else if (stmt.kind === 'assign' || stmt.kind === 'module-decl' || stmt.kind === 'function-decl') {
      out.push({ stmt, nested });
    }
  }
  return out;
}

/**
 * A single-axis transform: `translatex(10)`, `rotatez(45)`, `mirrory()`
 * (BetterSCAD extension).
 *
 * These exist because the axis is the thing being said, and `[0, 0, 45]` says
 * it by counting commas. `takesAmount` is false for the mirrors, which name a
 * plane rather than a distance and so take nothing.
 */
function axisTransform(matrix: (amount: number) => Mat4, takesAmount = true): BuiltinModule {
  return {
    params: takesAmount ? ['d'] : [],
    build: (args, children, _scope, _interp, span) =>
      transformNode(matrix(takesAmount ? asNumber(args.get('d'), 0) : 0), children, span),
  };
}

/** The circumradius of a regular polygon with `sides` sides of length `length`. */
export function circumradius(sides: number, length: number): number {
  return length / (2 * Math.sin(Math.PI / sides));
}

/**
 * A closed loop with every corner replaced by an arc of radius `r`
 * (`polygon(r)` and `regular_polygon(r)`, BetterSCAD extensions).
 *
 * Each arc is tangent to both sides of its corner, meeting them at `t = r /
 * tan(θ / 2)` from the vertex, where θ is the angle between the sides. The
 * arc's centre sits on the bisector, `r / sin(θ / 2)` in; the sweep is `180° -
 * θ`. A reflex corner uses the same arithmetic, and comes out rounded the
 * other way, because the bisector points out of the shape there.
 *
 * **Where the radius does not fit, the corner takes the largest that does.**
 * Two neighbouring corners share the side between them, and together they
 * can use no more of it than its length; a side is split between the two in
 * proportion to what each asks for, so a sharp corner next to a blunt one gets
 * most of it rather than half. The radius a corner ends up with is `t · tan(θ
 * / 2)` for the `t` it was allowed, which is the radius whose arc meets the
 * sides exactly there — every corner is still tangent to both of its sides.
 * For a rectangle this is the same rule `square(r)` uses: half the shortest
 * side. A straight-through vertex and a spike doubling back on itself have no
 * corner to round, and are kept as they are; a repeated point is dropped.
 *
 * The generated export module `rounded_polygon` in transpile.ts is the same
 * arithmetic in OpenSCAD, step for step; change one and change the other.
 */
export function roundCorners(
  loop: [number, number][],
  r: number,
  resolution: Resolution,
): { points: [number, number][]; smallest: number | undefined } {
  // A repeated point is a zero-length side, which would leave the corner
  // beside it looking like no corner at all; a loop closed by repeating its
  // first point is the same thing across the wrap.
  loop = dedupe(loop);
  if (loop.length > 1 && distance(loop[0], loop[loop.length - 1]) < 1e-9) loop = loop.slice(0, -1);
  const n = loop.length;
  if (n < 3 || !(r > 0)) return { points: loop, smallest: undefined };

  const prev = (i: number): [number, number] => loop[(i + n - 1) % n];
  const next = (i: number): [number, number] => loop[(i + 1) % n];
  const sides = (i: number): { u: [number, number]; v: [number, number]; angle: number } | undefined => {
    const u = unit(prev(i), loop[i]);
    const v = unit(next(i), loop[i]);
    if (!u || !v) return undefined;
    const angle = Math.acos(Math.max(-1, Math.min(1, u[0] * v[0] + u[1] * v[1])));
    if (angle < 1e-9 || angle > Math.PI - 1e-9) return undefined;
    return { u, v, angle };
  };

  // What each corner asks for, as a distance along its sides.
  const wants = loop.map((_, i) => {
    const s = sides(i);
    return s ? r / Math.tan(s.angle / 2) : 0;
  });
  // What it gets: no more than its share of either side.
  const share = (i: number, j: number, side: number): number =>
    wants[i] + wants[j] > 0 ? (side * wants[i]) / (wants[i] + wants[j]) : 0;
  const gets = loop.map((p, i) =>
    Math.min(
      wants[i],
      share(i, (i + n - 1) % n, distance(prev(i), p)),
      share(i, (i + 1) % n, distance(p, next(i))),
    ),
  );

  const points: [number, number][] = [];
  let smallest: number | undefined;
  loop.forEach((p, i) => {
    const s = sides(i);
    const t = gets[i];
    if (!s || !(t > 0)) {
      points.push(p);
      return;
    }
    const half = s.angle / 2;
    const radius = t * Math.tan(half);
    if (radius < r * (1 - 1e-9)) smallest = smallest === undefined ? radius : Math.min(smallest, radius);

    const [u, v] = [s.u, s.v];
    const bisector = unit([p[0] + u[0] + v[0], p[1] + u[1] + v[1]], p)!;
    const away = radius / Math.sin(half);
    const centre: [number, number] = [p[0] + bisector[0] * away, p[1] + bisector[1] * away];
    const start: [number, number] = [p[0] + u[0] * t, p[1] + u[1] * t];
    const end: [number, number] = [p[0] + v[0] * t, p[1] + v[1] * t];

    // From one tangent point to the other, the short way round; which way
    // that is comes from the two radii, not from the loop's winding.
    const sweep = Math.PI - s.angle;
    const turn =
      (start[0] - centre[0]) * (end[1] - centre[1]) - (start[1] - centre[1]) * (end[0] - centre[0]) >= 0
        ? 1
        : -1;
    const from = Math.atan2(start[1] - centre[1], start[0] - centre[0]);
    // Nudged before the ceil: a sweep that is exactly a whole number of
    // fragments must not pick up an extra step from floating-point noise, and
    // the export module makes the same nudge so the two agree point for point.
    const steps = Math.max(1, Math.ceil((fragments(radius, resolution) * sweep) / (2 * Math.PI) - 1e-9));
    for (let k = 0; k <= steps; k++) {
      const at = from + (turn * sweep * k) / steps;
      points.push([centre[0] + radius * Math.cos(at), centre[1] + radius * Math.sin(at)]);
    }
  });
  return { points, smallest };
}

/**
 * Rounds every loop of a polygon, reporting once if any corner had to settle
 * for less. Loops are re-indexed into one point list, as `polygon()` takes.
 */
function roundPolygon(
  loops: [number, number][][],
  r: number,
  resolution: Resolution,
  what: string,
  interp: Interpreter,
  span: SourceSpan,
): { points: [number, number][]; paths: number[][] } {
  if (!Number.isFinite(r) || r === 0) return flattenLoops(loops);
  if (r < 0) {
    interp.warn(`${what}(): r = ${r} is negative, so nothing is rounded.`, span, 'eval.radius-negative');
    return flattenLoops(loops);
  }
  let smallest: number | undefined;
  const rounded = loops.map((loop) => {
    const result = roundCorners(loop, r, resolution);
    if (result.smallest !== undefined) smallest = Math.min(smallest ?? Infinity, result.smallest);
    return result.points;
  });
  if (smallest !== undefined) {
    interp.warn(
      `${what}(): r = ${r} does not fit every corner; each takes the largest that fits, down to ${roundTo(smallest, 4)}.`,
      span,
      'eval.radius-clamped',
    );
  }
  return flattenLoops(rounded);
}

function flattenLoops(loops: [number, number][][]): { points: [number, number][]; paths: number[][] } {
  const points: [number, number][] = [];
  const paths: number[][] = [];
  for (const loop of loops) {
    paths.push(loop.map((_, i) => points.length + i));
    points.push(...loop);
  }
  return { points, paths };
}

function roundTo(value: number, places: number): number {
  const scale = 10 ** places;
  return Math.round(value * scale) / scale;
}

/**
 * Segments per turn never drops below this, whatever `$fn` says.
 *
 * A thread is a helix sampled in the same plane a circle is, but a coarse
 * circle is merely faceted while a coarse helix loses the flanks that make it
 * a thread at all. The two want different numbers, so this one is its own.
 */
const MIN_THREAD_SEGMENTS = 24;

/** Past this many slices a thread is worth a word, not a refusal. */
const MAX_THREAD_SLICES = 4000;

/**
 * The 2D profile a `thread()` sweeps.
 *
 * `linear_extrude(twist = …)` turns its profile about Z as it rises, so a point
 * drawn at profile angle `phi` traces a helix. One full turn advances exactly
 * one pitch, which gives the conversion this is built on: a point that belongs
 * `w` millimetres from the tooth centre *along the axis* has to be drawn at
 * profile angle `360 * w / pitch`. The sawtooth everyone pictures in an axial
 * section is therefore drawn here as a polar wedge — 270 degrees wide at the
 * root, 45 at the crest — and the extrusion turns it back into the sawtooth.
 *
 * The flanks are straight in (radius, axial offset), so in this plane they are
 * spirals and have to be sampled. The crest is an arc of the major radius and
 * has to be sampled too — closing it with a single chord would plane the tip of
 * the tooth flat, and since the female profile is the wider of the two its
 * chord cuts deeper, which is exactly how a bolt ends up poking through the
 * hole that is supposed to clear it. Both use the same angular resolution as
 * the circles elsewhere in the shape.
 *
 * The closing edge across the root stays a chord on purpose: it falls *inside*
 * the minor radius, which is what gives the union with the core real overlap
 * instead of a coincident surface.
 */
function threadProfilePoints(
  rmin: number,
  rmaj: number,
  apex: number,
  halfTan: number,
  pitch: number,
  steps: number,
  crestSteps: number,
): [number, number][] {
  const polar = (r: number, degrees: number): [number, number] => {
    const a = (degrees * Math.PI) / 180;
    return [r * Math.cos(a), r * Math.sin(a)];
  };
  const angleAt = (r: number): number => (360 * (apex - r) * halfTan) / pitch;
  const flank = (i: number, sign: number): [number, number] => {
    const r = rmin + ((rmaj - rmin) * i) / steps;
    return polar(r, sign * angleAt(r));
  };

  const crest = angleAt(rmaj);
  const points: [number, number][] = [];
  for (let i = 0; i <= steps; i++) points.push(flank(i, 1));
  // The ends of the arc are the flank endpoints, already placed.
  for (let i = 1; i < crestSteps; i++) points.push(polar(rmaj, crest - (2 * crest * i) / crestSteps));
  for (let i = steps; i >= 0; i--) points.push(flank(i, -1));
  return points;
}

/** The tooth shapes `thread(profile = …)` names. */
const THREAD_PROFILES = ['iso', 'trapezoid', 'square'] as const;
type ThreadProfile = (typeof THREAD_PROFILES)[number];

/** What `crest` and `root` may be. */
const THREAD_TIPS = ['flat', 'round'] as const;

/** Each profile's included flank angle, when `angle` does not say. */
const THREAD_ANGLES: Record<ThreadProfile, number> = { iso: 60, trapezoid: 30, square: 0 };

interface ToothSpec {
  /** Crest radius before any clearance. */
  rmaj: number;
  depth: number;
  /** Half the width of the crest flat, along the axis. */
  crestHalf: number;
  /** Half the included flank angle, in degrees. */
  halfAngle: number;
  roundCrest: boolean;
  roundRoot: boolean;
  /** How far the whole outline is offset outward: half the clearance, inside. */
  grow: number;
  pitch: number;
  seg: number;
}

/**
 * The 2D profile a `thread()` sweeps, for any tooth but the original ISO one.
 *
 * The tooth is drawn in its axial section first — `w` along the axis from the
 * centre of the tooth, `r` out from it — as a radius for every `w` across one
 * pitch, root included. Mapped into the plane by the same `360 * w / pitch`
 * rule {@link threadProfilePoints} is built on, that is the bolt's whole cross
 * section: a closed curve around the axis, with no core cylinder to add and no
 * seam where a root would otherwise have to meet the next turn's.
 *
 * `w` is sampled at `pitch / seg`, which is exactly how far the extrusion turns
 * between slices, so each slice's points land on the last one's and the helix
 * is an even grid rather than a field of skewed slivers. The corners where one
 * piece of the outline gives way to the next are added on top, so a flat crest
 * keeps its edges and a square flank stays square.
 *
 * Clearance is a true offset of the outline, piece by piece. A flank moves out
 * by `grow / cos(half-angle)` along the axis, a convex arc (a round crest)
 * grows its radius by `grow` and a concave one (a round root) loses it, each
 * about the same centre, so every tangency survives the offset.
 *
 * Returns the reason, rather than points, when the numbers cannot make a tooth.
 * `{clearance}` in it is filled in by the caller.
 */
function threadToothOutline(spec: ToothSpec): [number, number][] | string {
  const { rmaj, depth, crestHalf: c, halfAngle, roundCrest, roundRoot, grow, pitch, seg } = spec;
  const rad = Math.PI / 180;
  const t = Math.tan(halfAngle * rad);
  const ca = Math.cos(halfAngle * rad);
  const sa = Math.sin(halfAngle * rad);
  const rmin = rmaj - depth;
  const s = grow / ca;
  const top = rmaj + grow;
  const core = rmin + grow;
  // Half the flat left at the bottom of the groove, on the bolt.
  const rootHalf = pitch / 2 - c - depth * t;

  if (!(c > 0) || !(rootHalf > 0)) {
    return `depth ${+depth.toFixed(4)} leaves no room between the flanks at pitch ${pitch}; make it shallower or the angle smaller.`;
  }
  // The same margin the ISO tooth keeps: five degrees of groove at the core.
  if (rootHalf - (grow * (1 - sa)) / ca < (5 * pitch) / 360) {
    return `clearance {clearance} is too large for pitch ${pitch}; the groove closes up.`;
  }

  // The arcs tangent to both flanks that keep the crest at the major radius
  // and the root at the minor one.
  const rhoC = (c * ca) / (1 - sa);
  const rhoR = (rootHalf * ca) / (1 - sa);
  const qc = rhoC + grow;
  const qr = rhoR - grow;
  const cc = rmaj - rhoC;
  const cr = rmin + rhoR;

  // Where the crest gives way to the flank, and the flank to the root.
  const head: [number, number] = roundCrest ? [qc * ca, cc + qc * sa] : [c + s - grow * t, top];
  const foot: [number, number] = roundRoot
    ? [pitch / 2 - qr * ca, cr - qr * sa]
    : [c + s + (rmaj - core) * t, core];
  if (head[0] > foot[0] + 1e-9 || head[1] < foot[1] - 1e-9) {
    return `depth ${+depth.toFixed(4)} is too shallow for a rounded ${roundCrest && roundRoot ? 'crest and root' : roundCrest ? 'crest' : 'root'}; the curves would overlap.`;
  }

  const crestAt = (w: number): number =>
    roundCrest ? cc + Math.sqrt(Math.max(0, qc * qc - w * w)) : top;
  const flankAt = (w: number): number =>
    head[1] + ((foot[1] - head[1]) * (w - head[0])) / (foot[0] - head[0]);
  const rootAt = (w: number): number =>
    roundRoot ? cr - Math.sqrt(Math.max(0, qr * qr - (pitch / 2 - w) * (pitch / 2 - w))) : core;

  // The grid points strictly inside (a, b), then b itself.
  const step = pitch / seg;
  const across = (a: number, b: number, at: (w: number) => number, end: [number, number]) => {
    const out: [number, number][] = [];
    for (let k = 0; k * step < b - 1e-9; k++) {
      if (k * step > a + 1e-9) out.push([k * step, at(k * step)]);
    }
    out.push(end);
    return out;
  };
  // One side of the tooth, from the middle of the crest to the middle of the
  // groove.
  const half: [number, number][] = [
    [0, crestAt(0)],
    ...across(0, head[0], crestAt, head),
    ...across(head[0], foot[0], flankAt, foot),
    ...across(foot[0], pitch / 2, rootAt, [pitch / 2, rootAt(pitch / 2)]),
  ];

  const polar = ([w, r]: [number, number]): [number, number] => {
    const a = (360 * w * rad) / pitch;
    return [r * Math.cos(a), r * Math.sin(a)];
  };
  // Round from the middle of one groove to the middle of the next, which is
  // the same point and so is drawn once.
  const points: [number, number][] = [];
  for (let i = half.length - 1; i >= 1; i--) points.push(polar([-half[i][0], half[i][1]]));
  for (let i = 0; i < half.length - 1; i++) points.push(polar(half[i]));
  return points;
}

/**
 * The solid a thread is trimmed to.
 *
 * The helix is generated a turn long at each end and cut back to length here,
 * so a partial turn never has to be closed off by hand and the ends are always
 * a clean cut through full material.
 *
 * With a `cut`, the ends are shaped too, and the two kinds of thread are shaped
 * in opposite directions. An external thread tapers *in*, so its first turn
 * runs out instead of ending in a knife edge that will not print and will not
 * start a nut. An internal thread flares *out*, because the mouth of a hole has
 * to be wider than the thread — that flare is the countersink that lets a bolt
 * find the hole square rather than cross-threading into it.
 */
function threadTrimProfile(
  rmaj: number,
  h: number,
  cut1: number,
  cut2: number,
  internal: boolean,
): [number, number][] {
  const mouth = (cut: number): number => (internal ? rmaj + cut : rmaj - cut);
  return [
    [0, 0],
    ...(cut1 > 0
      ? ([
          [mouth(cut1), 0],
          [rmaj, cut1],
        ] as [number, number][])
      : ([[rmaj, 0]] as [number, number][])),
    ...(cut2 > 0
      ? ([
          [rmaj, h - cut2],
          [mouth(cut2), h],
        ] as [number, number][])
      : ([[rmaj, h]] as [number, number][])),
    [0, h],
  ];
}

/**
 * The cone that fills one end of an internal thread out to its countersink.
 *
 * Flaring the trim is not enough on its own: an intersection can only take
 * material away, and there is no thread out at the mouth radius for it to keep.
 * So the cone is unioned into the thread *before* the trim, where it sits
 * entirely inside the flare and survives it — which keeps the whole shape a
 * single boolean rather than a pile of overlapping pieces.
 */
function threadMouthProfile(
  rmaj: number,
  h: number,
  cut: number,
  top: boolean,
): [number, number][] {
  return top
    ? [
        [0, h - cut],
        [rmaj, h - cut],
        [rmaj + cut, h],
        [0, h],
      ]
    : [
        [0, 0],
        [rmaj + cut, 0],
        [rmaj, cut],
        [0, cut],
      ];
}

/**
 * Facets per turn never drops below this many *per tooth*, whatever `$fn` says.
 *
 * Every other round shape floors its fragment count at a number of its own, but
 * the feature a gear has to resolve is the tooth, not the circle the teeth sit
 * on — a 60-tooth gear drawn with 30 facets has half a facet per tooth and is
 * not a gear. So the floor counts teeth. Four is the fewest that still leaves
 * an arc across the tip and another across the root once the flanks have taken
 * their share.
 */
const MIN_GEAR_SEGMENTS_PER_TOOTH = 4;

/** Past this many profile points times slices a gear is worth a word. */
const MAX_GEAR_VERTICES = 60000;

/**
 * The involute function, `inv a = tan a - a`, in degrees in and degrees out.
 *
 * Degrees rather than radians because every other angle in this file is in
 * degrees, and because the legacy `.scad` export has no choice — OpenSCAD's
 * trigonometry is in degrees — and the two have to be the same function.
 */
function involuteDegrees(degrees: number): number {
  return (Math.tan((degrees * Math.PI) / 180) * 180) / Math.PI - degrees;
}

/**
 * The 2D profile a `gear()` extrudes: `teeth` involute teeth around one closed
 * loop.
 *
 * A tooth flank is the involute of the base circle, which is the curve traced
 * by the end of a string unwound from it, and is the whole reason gears made
 * separately mesh: two involutes of the right base circles roll against each
 * other at a constant ratio wherever they happen to touch, so nothing depends
 * on the two being positioned exactly. `flankAngle` is where that curve sits at
 * a given radius, measured from the centre line of a tooth.
 *
 * Four pieces per tooth, in order: the flank up one side, an arc across the
 * tip, the flank back down the other, and an arc along the root to the next
 * tooth. The tip is sampled as an arc rather than closed with a chord for the
 * same reason a thread's crest is — a chord planes the tip flat and quietly
 * makes the gear smaller than the diameter it claims.
 *
 * Below the base circle there is no involute to draw: the string has run out.
 * The flank runs radially in to the root there, rather than following the
 * trochoid a hob's tip would sweep. Nothing meshes that far down on an ordinary
 * pair — the contact has left the flank by then — so the difference is material
 * a real cutter would have taken away and this one leaves. It only becomes
 * visible at very low tooth counts, where a large mate's tip reaches past the
 * base circle and finds it.
 */
function gearProfilePoints(
  teeth: number,
  rTip: number,
  rRoot: number,
  rBase: number,
  flankAngle: (radius: number) => number,
  flankSteps: number,
  tipSteps: number,
  rootSteps: number,
): [number, number][] {
  const polar = (r: number, degrees: number): [number, number] => {
    const a = (degrees * Math.PI) / 180;
    return [r * Math.cos(a), r * Math.sin(a)];
  };
  const start = Math.max(rBase, rRoot);
  const flank = (i: number): number => start + ((rTip - start) * i) / flankSteps;

  const pitchAngle = 360 / teeth;
  const tipAngle = flankAngle(rTip);
  const rootAngle = flankAngle(start);
  const rootSpan = pitchAngle - 2 * rootAngle;
  const undercut = rRoot < rBase;

  const points: [number, number][] = [];
  for (let k = 0; k < teeth; k++) {
    const centre = k * pitchAngle;
    if (undercut) points.push(polar(rRoot, centre - rootAngle));
    for (let i = 0; i <= flankSteps; i++) points.push(polar(flank(i), centre - flankAngle(flank(i))));
    // The ends of the tip arc are the flank endpoints, already placed.
    for (let i = 1; i < tipSteps; i++) {
      points.push(polar(rTip, centre - tipAngle + (2 * tipAngle * i) / tipSteps));
    }
    for (let i = flankSteps; i >= 0; i--) points.push(polar(flank(i), centre + flankAngle(flank(i))));
    if (undercut) points.push(polar(rRoot, centre + rootAngle));
    for (let i = 1; i < rootSteps; i++) {
      points.push(polar(rRoot, centre + rootAngle + (rootSpan * i) / rootSteps));
    }
  }
  return points;
}

/**
 * Clamps a corner radius to what the shape can actually hold.
 *
 * A radius past half the shortest side has no geometry to round — the straight
 * section it is cut from would be negative — so it is clamped and reported
 * rather than producing a shape that silently is not the size asked for.
 */
/**
 * A cylinder or cone whose ends are eased, built as a revolved profile.
 *
 * The profile is the shape's own cross-section — axis, base, side, top — with
 * the two outer corners replaced by a tangent arc (`"round"`) or the chord
 * across it (`"chamfer"`). Revolving that is exact for a cone as well as a
 * cylinder,
 * which a quarter-torus glued to a plain cylinder would not be: on a taper the
 * corner is not a right angle, so the arc that meets both edges tangentially is
 * not a quarter circle.
 *
 * Built as the scene subtree the legacy export prints, like the other added
 * shapes, so the two cannot disagree.
 */
function chamferedCylinder(
  spec: {
    h: number;
    r1: number;
    r2: number;
    center: boolean;
    resolution: Resolution;
    f1: number;
    f2: number;
    /** A straight cut rather than an arc. Not `chamfer`: that is the size. */
    flat: boolean;
  },
  interp: Interpreter,
  span: SourceSpan,
): SceneNode {
  const { h, r1, r2, center, resolution, flat } = spec;

  // Axis-side corners first: the profile runs base-outward, up the side, then
  // back to the axis at the top.
  const corners: [number, number][] = [
    [0, 0],
    [r1, 0],
    [r2, h],
    [0, h],
  ];

  /** An outer corner that has something to ease, and how far its arc reaches. */
  interface Eased {
    chamfer: number;
    corner: [number, number];
    toPrevious: [number, number];
    toNext: [number, number];
    angle: number;
    /** How far back along each edge the arc meets it. */
    reach: number;
    /** The edge this corner has to itself: the base or the top. */
    own: number;
  }
  const eased = (index: 1 | 2): Eased | undefined => {
    const chamfer = index === 1 ? spec.f1 : spec.f2;
    const corner = corners[index];
    const previous = corners[index - 1];
    const next = corners[index + 1];

    // A corner at the axis is the tip of a cone: there are no two edges to sit
    // an arc between, so there is nothing to ease.
    if (chamfer <= 0 || corner[0] <= 0) return undefined;

    const toPrevious = unit(previous, corner);
    const toNext = unit(next, corner);
    if (!toPrevious || !toNext) return undefined;

    // Interior angle between the two edges at this corner.
    const cosine = clamp(toPrevious[0] * toNext[0] + toPrevious[1] * toNext[1], -1, 1);
    const angle = Math.acos(cosine);
    if (!(angle > 1e-6) || Math.PI - angle < 1e-6) return undefined;

    const reach = chamfer / Math.tan(angle / 2);
    const own = distance(index === 1 ? previous : next, corner);
    return { chamfer, corner, toPrevious, toNext, angle, reach, own };
  };
  const ends: Record<1 | 2, Eased | undefined> = { 1: eased(1), 2: eased(2) };

  // A chamfer that reaches past the edges it sits on would fold the profile
  // inside out, so it is clamped to them. The side is shared between the two
  // ends, so they are fitted to it together: two 1 mm chamfers on a 1.5 mm
  // side are not each within 1.5, they are 2 mm in 1.5, and each gets its
  // share. Then each is fitted to the edge it has to itself.
  //
  // "Past" allows for floating point: a 1 mm chamfer on a 1 mm edge reaches
  // 1 / tan(45°), which is 1.0000000000000002, and fits.
  const past = (reach: number, edge: number): boolean => reach > edge * (1 + 1e-9);
  const side = distance(corners[1], corners[2]);
  const wanted = (ends[1]?.reach ?? 0) + (ends[2]?.reach ?? 0);
  const share = (reach: number): number => (past(wanted, side) ? (side * reach) / wanted : side);

  const points: [number, number][] = [corners[0]];
  for (const index of [1, 2] as const) {
    const easing = ends[index];
    if (!easing) {
      points.push(corners[index]);
      continue;
    }
    const { chamfer, corner, toPrevious, toNext, angle, reach } = easing;
    const limit = Math.min(easing.own, share(reach));
    const scale = past(reach, limit) ? limit / reach : 1;
    if (scale < 1) {
      interp.warn(
        `cylinder(): chamfer ${chamfer} does not fit this end; using ${round6(chamfer * scale)}.`,
        span,
        'eval.chamfer-clamped',
      );
    }
    const t = reach * scale;
    const radius = chamfer * scale;

    const start: [number, number] = [corner[0] + toPrevious[0] * t, corner[1] + toPrevious[1] * t];
    const end: [number, number] = [corner[0] + toNext[0] * t, corner[1] + toNext[1] * t];

    if (flat) {
      // The chord across the same two tangent points: one straight cut, and the
      // reason style is an argument rather than a second shape.
      points.push(start, end);
      continue;
    }

    const bisector = unit(
      [corner[0] + toPrevious[0] + toNext[0], corner[1] + toPrevious[1] + toNext[1]],
      corner,
    );
    if (!bisector) {
      points.push(start, end);
      continue;
    }
    const away = radius / Math.sin(angle / 2);
    const centre: [number, number] = [corner[0] + bisector[0] * away, corner[1] + bisector[1] * away];

    // The arc runs from one tangent point to the other, the short way round.
    const from = Math.atan2(start[1] - centre[1], start[0] - centre[0]);
    const to = Math.atan2(end[1] - centre[1], end[0] - centre[0]);
    let sweep = to - from;
    while (sweep > Math.PI) sweep -= 2 * Math.PI;
    while (sweep < -Math.PI) sweep += 2 * Math.PI;

    // Segments follow the same resolution rule the rest of the curve does, so
    // the eased corner is no smoother or coarser than the wall it joins.
    const steps = Math.max(2, Math.ceil(fragments(radius, resolution) * Math.abs(sweep) / (2 * Math.PI)));
    for (let step = 0; step <= steps; step++) {
      const at = from + (sweep * step) / steps;
      points.push([centre[0] + radius * Math.cos(at), centre[1] + radius * Math.sin(at)]);
    }
  }
  points.push(corners[3]);

  const revolved = node(
    'rotate_extrude',
    { angle: 360, start: 0, resolution },
    [node('polygon', { points: dedupe(points), paths: undefined }, [], [], span)],
    [],
    span,
  );

  return center ? transformNode(translation(0, 0, -h / 2), [revolved], span) : revolved;
}

/** Unit vector from `from` toward `to`, or undefined when they coincide. */
function unit(to: [number, number], from: [number, number]): [number, number] | undefined {
  const dx = to[0] - from[0];
  const dy = to[1] - from[1];
  const length = Math.hypot(dx, dy);
  return length > 1e-12 ? [dx / length, dy / length] : undefined;
}

function distance(a: [number, number], b: [number, number]): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1]);
}

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

/** Drops points a revolve would turn into zero-area slivers. */
function dedupe(points: [number, number][]): [number, number][] {
  const out: [number, number][] = [];
  for (const point of points) {
    const last = out[out.length - 1];
    if (last && distance(last, point) < 1e-9) continue;
    out.push(point);
  }
  return out;
}

/**
 * Shapes that used to exist, and what replaced them.
 *
 * `rounded_cube()` and `rounded_square()` folded into `cube()` and `square()`
 * as an `r` argument: one name for a box, whether or not its edges are eased.
 */
const REPLACED_MODULES: Record<string, string> = {
  rounded_cube: '`cube(size, center, r)` — pass `r` to the cube itself',
  rounded_square: '`square(size, center, r)` — pass `r` to the square itself',
};

function cornerRadius(
  r: number,
  size: number[],
  what: string,
  interp: Interpreter,
  span: SourceSpan,
  param: 'r' | 'chamfer' = 'r',
): number {
  const limit = Math.min(...size) / 2;
  if (!Number.isFinite(r) || r === 0) return 0;
  // Negative has never done anything here, and it reads as though it might —
  // offset(r = -2) shrinks, so a negative radius looks like a request for
  // something rather than a slip. Said, then treated as 0, as it always was.
  if (r < 0) {
    interp.warn(
      param === 'r'
        ? `${what}(): r = ${r} is negative, so nothing is rounded. For a flat cut on the edges, use chamfer = ${-r}.`
        : `${what}(): chamfer = ${r} is negative, so nothing is cut.`,
      span,
      'eval.radius-negative',
    );
    return 0;
  }
  if (r > limit + 1e-9) {
    interp.warn(
      `${what}(): ${param} = ${r} is larger than half the shortest side; using ${limit}.`,
      span,
      'eval.radius-clamped',
    );
    return Math.max(0, limit);
  }
  return r;
}

/**
 * The edge treatment a `cube()` or `square()` call asked for.
 *
 * `r` rounds and `chamfer` cuts flat; they are two answers to one question, so
 * a call giving both gets one of them and a warning rather than some blend.
 * `r` wins because it was there first — a file written before `chamfer`
 * existed keeps its shape.
 */
function edgeTreatment(
  args: Map<string, Value>,
  size: number[],
  what: 'cube' | 'square',
  interp: Interpreter,
  span: SourceSpan,
): { r: number; chamfer: number } {
  const r = cornerRadius(asNumber(args.get('r'), 0), size, what, interp, span);
  const chamfer = cornerRadius(asNumber(args.get('chamfer'), 0), size, what, interp, span, 'chamfer');
  if (r > 0 && chamfer > 0) {
    interp.warn(
      `${what}(): r rounds the edges and chamfer cuts them flat; give one or the other. Using r = ${r}.`,
      span,
      'eval.edge-both',
    );
    return { r, chamfer: 0 };
  }
  return { r, chamfer };
}

/**
 * The boxes that put a rounded `cube(r)` or `square(r)`'s flat faces where its
 * size says they are.
 *
 * The rounding is a hull of corner spheres (or circles), and a faceted sphere
 * is inscribed in the true one: its top ring sits below the pole, and with few
 * fragments its sides fall short too. At the default `$fs` an `r = 2` sphere
 * reaches only 0.87 r up, so a 5-thick cube came out 4.46 thick, floating clear
 * of both of its faces — and as a `negative()` it cut a sealed pocket inside the
 * part rather than a slot through it.
 *
 * One slab per axis, full length along it and inset by `r` across the others,
 * is exactly the flat face a true rounded box has there. In the hull it pins
 * each face to the size while the corners still come from the spheres, and
 * every point stays inside the true shape, so nothing gets larger than asked.
 * Where `r` is half a side there is no flat face, only a line; the slab is then
 * a sliver along that line, which is where the true shape touches the face.
 */
function faceSlabs(size: number[], r: number, span: SourceSpan): SceneNode[] {
  const kind = size.length === 3 ? 'cube' : 'square';
  return size.map((_, axis) =>
    node(
      kind,
      {
        size: size.map((s, i) => (i === axis ? s : Math.max(s - 2 * r, 1e-6))),
        center: true,
      },
      [],
      [],
      span,
    ),
  );
}

/** OpenSCAD's cylinder parameter juggling: r/d, r1/r2, d1/d2. */
/**
 * Reads the `ease` argument into `[bottom, top]`.
 *
 * A number eases both ends by that much; `[a, b]` eases each end separately,
 * which is what makes a one-sided flare expressible. `0` is a straight taper
 * and is exactly what the stock extrude does, so the parameter costs nothing
 * until it is used.
 *
 * The named spellings bind silently and appear in no documentation: they are a
 * convenience for the common cases, on the same footing as the old `fillet*`
 * names on `cylinder()`. `in` and `out` follow the animation sense of the
 * words — `in` eases away from the start, which is the bottom.
 */
const EASE_NAMES: Record<string, [number, number]> = {
  none: [0, 0],
  in: [1, 0],
  out: [0, 1],
  in_out: [1, 1],
};

function easePair(value: Value | undefined, interp: Interpreter, span: SourceSpan): [number, number] {
  if (value === undefined) return [0, 0];

  if (typeof value === 'string') {
    const named = EASE_NAMES[value];
    if (named) return named;
    interp.warn(
      `linear_extrude(): ease must be a number, [bottom, top], or one of ` +
        `${Object.keys(EASE_NAMES).join(', ')}; got "${value}". Using 0.`,
      span,
      'eval.ease',
    );
    return [0, 0];
  }

  const pair = Array.isArray(value)
    ? (asVector(value, 2, 0) ?? [0, 0])
    : [asNumber(value, 0), asNumber(value, 0)];

  // Clamped rather than rejected, the way an oversized chamfer is: the useful
  // reading of `ease = 2` is "as eased as it goes", and a render that stops is
  // a worse answer than one that goes as far as the parameter can.
  const clamped: [number, number] = [clamp01(pair[0]), clamp01(pair[1])];
  if (clamped[0] !== pair[0] || clamped[1] !== pair[1]) {
    interp.warn(
      `linear_extrude(): ease is clamped to the range 0 to 1.`,
      span,
      'eval.ease-range',
    );
  }
  return clamped;
}

function clamp01(value: number): number {
  return !Number.isFinite(value) ? 0 : Math.min(1, Math.max(0, value));
}

function cylinderRadii(args: Map<string, Value>): { r1: number; r2: number } {
  const r = args.get('r');
  const d = args.get('d');
  const r1 = args.get('r1');
  const r2 = args.get('r2');
  const d1 = args.get('d1');
  const d2 = args.get('d2');

  const base = d !== undefined ? asNumber(d, 2) / 2 : r !== undefined ? asNumber(r, 1) : 1;
  const top = d2 !== undefined ? asNumber(d2, 2) / 2 : r2 !== undefined ? asNumber(r2, base) : base;
  const bottom = d1 !== undefined ? asNumber(d1, 2) / 2 : r1 !== undefined ? asNumber(r1, base) : base;
  return { r1: Math.max(0, bottom), r2: Math.max(0, top) };
}

export const BUILTIN_MODULES: Record<string, BuiltinModule> = {
  // --- 3D primitives ---
  /**
   * `cube(size, center, r)` — a box, with an optional corner radius
   * (BetterSCAD extension).
   *
   * `r` comes *after* `center`, not before it, because `cube(10, true)` has
   * meant one thing since OpenSCAD was written and has to keep meaning it.
   *
   * With `r` at its default of 0 this is the stock primitive, and exports
   * untouched. Above 0 it is built as the scene subtree its legacy export
   * prints — a hull of eight corner spheres, which is `minkowski()` of the box
   * and a sphere without the cost of running one — so the downgrade is
   * equivalent by construction rather than by two implementations happening to
   * agree.
   */
  cube: {
    // `centerxy` (BetterSCAD) centres on X and Y and leaves the base on Z = 0,
    // which is how most parts want to sit: centred over the origin, standing
    // on the grid. `center` keeps its stock meaning, and wins when both are
    // given — it already centres X and Y, so there is nothing to reconcile.
    //
    // `chamfer` (BetterSCAD) cuts every edge flat at 45 degrees, where `r`
    // rounds it: the same word, meaning the same thing, as on `cylinder()`.
    params: ['size', 'center', 'r', 'centerxy', 'chamfer'],
    defaults: { size: '1', center: 'false', r: '0', centerxy: 'false', chamfer: '0' },
    build: (args, _children, scope, interp, span) => {
      const size = asVector(args.get('size') ?? 1, 3, 1) ?? [1, 1, 1];
      const center = isTruthy(args.get('center'));
      const centerxy = !center && isTruthy(args.get('centerxy'));
      const { r, chamfer } = edgeTreatment(args, size, 'cube', interp, span);

      const place = (shape: SceneNode): SceneNode => {
        if (center) return shape;
        if (centerxy) return transformNode(translation(0, 0, size[2] / 2), [shape], span);
        return transformNode(translation(size[0] / 2, size[1] / 2, size[2] / 2), [shape], span);
      };

      // The three face slabs on their own *are* the chamfered box: hulled,
      // each pair of neighbouring faces is joined by a flat plane at 45
      // degrees, and each corner by a triangle. Exact, with no curve to facet.
      if (chamfer > 0) return place(node('hull', {}, faceSlabs(size, chamfer, span), [], span));

      if (r <= 0) {
        const box = node('cube', { size, center }, [], [], span);
        return centerxy
          ? transformNode(translation(-size[0] / 2, -size[1] / 2, 0), [box], span)
          : box;
      }

      const corners: SceneNode[] = [];
      for (const sx of [-1, 1]) {
        for (const sy of [-1, 1]) {
          for (const sz of [-1, 1]) {
            corners.push(
              transformNode(
                translation(sx * (size[0] / 2 - r), sy * (size[1] / 2 - r), sz * (size[2] / 2 - r)),
                [node('sphere', { r, resolution: resolutionFor(args, scope) }, [], [], span)],
                span,
              ),
            );
          }
        }
      }

      return place(node('hull', {}, [...corners, ...faceSlabs(size, r, span)], [], span));
    },
  },

  sphere: {
    params: ['r', 'd'],
    defaults: { r: '1' },
    build: (args, _children, scope, _interp, span) => {
      const d = args.get('d');
      const r = d !== undefined ? asNumber(d, 2) / 2 : asNumber(args.get('r'), 1);
      return node('sphere', { r: Math.max(0, r), resolution: resolutionFor(args, scope) }, [], [], span);
    },
  },

  /**
   * `cylinder(h, r | r1, r2, center, chamfer, chamfer1, chamfer2, edge_style)`
   * — a cylinder or cone, with optional eased ends (BetterSCAD extension).
   *
   * `chamfer` sets both ends and `chamfer1` / `chamfer2` override the bottom
   * and the top, exactly as `r` / `r1` / `r2` already do for the radii. Naming
   * them the same way is the whole point: there is one convention on this
   * module for "both, or each", and a second one would have to be remembered
   * separately.
   *
   * `edge_style` is `"chamfer"` — a straight cut — or `"round"`, a true
   * tangent arc. Both are described by the same tangent-point construction,
   * which is why they are one argument and not two shapes: the chamfer is the
   * chord of the arc.
   *
   * A straight cut is the default because it is the one people reach for. A
   * broken edge on a printed part is there to stop it cutting a hand and to
   * keep the first layer from lifting, and a flat cut does both with fewer
   * facets than an arc. A round is the deliberate choice, so it is the one you
   * ask for.
   *
   * These were called `fillet*` first, which was the wrong word for something
   * that is flat by default. The style is `edge_style` rather than
   * `chamfer_style` for the same reason: a chamfer whose style is round is a
   * sentence that argues with itself, and what is being styled is the edge.
   * The old names still bind — see `aliases` — and appear nowhere.
   *
   * With no chamfer this is the stock primitive and exports untouched.
   */
  cylinder: {
    params: [
      'h', 'r', 'r1', 'r2', 'center', 'd', 'd1', 'd2',
      'chamfer', 'chamfer1', 'chamfer2', 'edge_style',
    ],
    aliases: {
      fillet: 'chamfer',
      fillet1: 'chamfer1',
      fillet2: 'chamfer2',
      fillet_style: 'edge_style',
    },
    defaults: { h: '1', center: 'false', chamfer: '0', edge_style: '"chamfer"' },
    build: (args, _children, scope, interp, span) => {
      const { r1, r2 } = cylinderRadii(args);
      const h = Math.max(0, asNumber(args.get('h'), 1));
      const center = isTruthy(args.get('center'));
      const resolution = resolutionFor(args, scope);

      const both = asNumber(args.get('chamfer'), 0);
      const f1 = Math.max(0, asNumber(args.get('chamfer1'), both));
      const f2 = Math.max(0, asNumber(args.get('chamfer2'), both));

      const rawStyle = args.get('edge_style');
      const style = typeof rawStyle === 'string' ? rawStyle : 'chamfer';
      if (rawStyle !== undefined && style !== 'round' && style !== 'chamfer') {
        interp.warn(
          `cylinder(): edge_style must be "chamfer" or "round"; got "${style}". Using "chamfer".`,
          span,
          'eval.edge-style',
        );
      }

      if ((f1 <= 0 && f2 <= 0) || h <= 0) {
        return node('cylinder', { h, r1, r2, center, resolution }, [], [], span);
      }

      return chamferedCylinder(
        { h, r1, r2, center, resolution, f1, f2, flat: style === 'chamfer' },
        interp,
        span,
      );
    },
  },

  polyhedron: {
    params: ['points', 'faces', 'convexity', 'triangles'],
    build: (args, _children, _scope, interp, span) => {
      const rawPoints = args.get('points');
      // `triangles` is the pre-2014 spelling of `faces`, still found in the wild.
      const rawFaces = args.get('faces') ?? args.get('triangles');
      if (args.get('faces') === undefined && args.get('triangles') !== undefined) {
        interp.warn(
          '`triangles=` is deprecated; use `faces=`.',
          span,
          'eval.deprecated-triangles',
        );
      }
      const points: [number, number, number][] = [];
      for (const p of toList(rawPoints)) {
        const v = asVector(p, 3);
        if (!v) {
          interp.warn('polyhedron(): every point must be a 3-vector.', span, 'eval.bad-polyhedron');
          return undefined;
        }
        points.push([v[0], v[1], v[2]]);
      }
      const faces: number[][] = [];
      for (const f of toList(rawFaces)) {
        const indices = toList(f)
          .map((n) => (typeof n === 'number' ? Math.floor(n) : Number.NaN))
          .filter((n) => Number.isFinite(n));
        if (indices.length >= 3) faces.push(indices);
      }
      return node('polyhedron', { points, faces }, [], [], span);
    },
  },

  // --- 2D primitives ---
  /**
   * `square(size, center, r)` — a rectangle, with an optional corner radius
   * (BetterSCAD extension). `r` follows `center` for the same reason it does
   * on `cube`.
   *
   * A hull of four corner circles, which *is* the Minkowski sum of the
   * rectangle and a disc. `offset(r)` of an inset square says the same thing
   * until `r` reaches half the shortest side, at which point that square
   * collapses to a zero-height line and the offset has nothing to work with.
   * The hull still has four circles.
   */
  square: {
    // `chamfer` (BetterSCAD) cuts each corner flat, where `r` rounds it.
    params: ['size', 'center', 'r', 'chamfer'],
    defaults: { size: '1', center: 'false', r: '0', chamfer: '0' },
    build: (args, _children, scope, interp, span) => {
      const size = asVector(args.get('size') ?? 1, 2, 1) ?? [1, 1];
      const center = isTruthy(args.get('center'));
      const { r, chamfer } = edgeTreatment(args, size, 'square', interp, span);

      const place = (shape: SceneNode): SceneNode =>
        center ? shape : transformNode(translation(size[0] / 2, size[1] / 2, 0), [shape], span);

      // Two crossed rectangles, hulled: an octagon with 45-degree corners.
      if (chamfer > 0) return place(node('hull', {}, faceSlabs(size, chamfer, span), [], span));

      if (r <= 0) return node('square', { size, center }, [], [], span);

      const corners: SceneNode[] = [];
      for (const sx of [-1, 1]) {
        for (const sy of [-1, 1]) {
          corners.push(
            transformNode(
              translation(sx * (size[0] / 2 - r), sy * (size[1] / 2 - r), 0),
              [node('circle', { r, resolution: resolutionFor(args, scope) }, [], [], span)],
              span,
            ),
          );
        }
      }

      return place(node('hull', {}, [...corners, ...faceSlabs(size, r, span)], [], span));
    },
  },

  /**
   * `thread(d, pitch, h, …)` — a helical screw thread (BetterSCAD extension).
   *
   * Built, like the other added shapes, as the scene subtree its legacy export
   * prints: a core cylinder, a profile swept up a twisted extrusion, and an
   * intersection that cuts the result to length and shapes its ends.
   *
   * **A bolt and the hole it screws into are the same construction.** One
   * number, `grow`, separates them — it is zero for an external thread and half
   * the clearance for an internal one, and it feeds the core radius, the major
   * radius and the apex of the tooth together. Growing the apex by *twice* the
   * offset is what makes the clearance uniform rather than merely radial: the
   * tooth is a wedge of half-angle `angle / 2`, and offsetting a wedge outward
   * by `x` moves its apex out by `x / sin(half-angle)`, which for the standard
   * 60 degrees is `2x`. So the female groove ends up wider on the flanks as
   * well as deeper, and the pair actually turns.
   *
   * That is the whole mating story, and it is one code path: there is no second
   * formula for the female thread that could drift out of step with this one.
   */
  thread: {
    params: [
      'd',
      'pitch',
      'h',
      'internal',
      'clearance',
      'angle',
      'chamfer',
      'center',
      'segments',
      // Added later, so appended: a call that counts its arguments out by
      // position still lands each one where it always did.
      'chamfer1',
      'chamfer2',
      'profile',
      'crest',
      'root',
      'depth',
    ],
    defaults: {
      internal: 'false',
      clearance: 'min(0.4, 0.32 * pitch)',
      profile: '"iso"',
      crest: '"flat"',
      root: 'crest',
      chamfer: 'true',
      center: 'false',
    },
    build: (args, _children, scope, interp, span) => {
      const d = asNumber(args.get('d'), 0);
      const pitch = asNumber(args.get('pitch'), 0);
      const h = asNumber(args.get('h'), 0);

      const reject = (message: string): undefined => {
        interp.error(`thread(): ${message}`, span, 'eval.bad-thread');
        return undefined;
      };
      // A name that is not one of the choices falls back with a warning, as
      // `edge_style` does: a typo should not cost the whole model.
      const choice = <T extends string>(key: string, options: readonly T[], fallback: T): T => {
        const raw = args.get(key);
        if (raw === undefined) return fallback;
        if (typeof raw === 'string' && (options as readonly string[]).includes(raw)) return raw as T;
        const list = options.map((o) => `"${o}"`).join(', ');
        interp.warn(
          `thread(): ${key} must be one of ${list}; got ${typeof raw === 'string' ? `"${raw}"` : String(raw)}. Using "${fallback}".`,
          span,
          'eval.thread-choice',
        );
        return fallback;
      };
      const profile = choice('profile', THREAD_PROFILES, 'iso');
      const crest = choice('crest', THREAD_TIPS, 'flat');
      const root = choice('root', THREAD_TIPS, crest);
      const depthArg = args.get('depth');
      const angleArg = args.get('angle');
      const angle =
        angleArg === undefined ? THREAD_ANGLES[profile] : asNumber(angleArg, THREAD_ANGLES[profile]);

      // The thread every model before `profile` existed was written against
      // keeps its own construction, untouched: same points, same numbers.
      const legacy = profile === 'iso' && crest === 'flat' && root === 'flat' && depthArg === undefined;

      if (!(d > 0)) return reject(`d must be greater than 0, got ${d}.`);
      if (!(pitch > 0)) return reject(`pitch must be greater than 0, got ${pitch}.`);
      if (!(h > 0)) return reject(`h must be greater than 0, got ${h}.`);
      if (legacy ? !(angle > 0 && angle < 180) : !(angle >= 0 && angle < 180)) {
        return reject(`angle must be between 0 and 180, got ${angle}.`);
      }
      if (!legacy && profile === 'iso' && depthArg === undefined && angle === 0) {
        return reject('an "iso" tooth at angle 0 has no depth; give depth=, or use profile = "square".');
      }
      if (profile === 'square' || (angle === 0 && !legacy)) {
        interp.warn(
          'thread(): square teeth leave a flat overhang under every turn, which sags when ' +
            'printed standing up. "trapezoid" prints cleaner, or lay the part on its side.',
          span,
          'eval.thread-overhang',
        );
      }

      const internal = isTruthy(args.get('internal'));
      // Loose enough for an FDM print, capped where a fine pitch runs out of
      // groove: past about 0.38 × pitch the turns of the cut solid overlap.
      // So M8 and up get 0.4, and finer threads the most they can take.
      const fit = Math.min(0.4, 0.32 * pitch);
      const clearance =
        args.get('clearance') === undefined ? fit : asNumber(args.get('clearance'), fit);
      // `chamfer` sets both ends and `chamfer1` / `chamfer2` override the bottom
      // and the top, numbered as they are on `cylinder`.
      const chamfer = args.get('chamfer') === undefined ? true : isTruthy(args.get('chamfer'));
      const end = (key: string): boolean =>
        args.get(key) === undefined ? chamfer : isTruthy(args.get(key));
      const chamfer1 = end('chamfer1');
      const chamfer2 = end('chamfer2');
      const center = isTruthy(args.get('center'));

      const grow = internal ? clearance / 2 : 0;
      const halfTan = Math.tan(((angle / 2) * Math.PI) / 180);
      const res = resolutionFor(args, scope);
      const segArg = args.get('segments');
      // `segments = 0` is "work it out", as the exported module reads it.
      const segCount = segArg !== undefined ? Math.floor(asNumber(segArg, 0)) : 0;
      const segmentsFor = (radius: number): number =>
        Math.max(MIN_THREAD_SEGMENTS, segCount > 0 ? segCount : fragments(radius, res));

      // What the rest of the construction needs from the tooth: the crest and
      // core radii, how deep it is, and the outline to sweep.
      let rmaj: number;
      let rmin: number;
      let seg: number;
      let profilePoints: [number, number][];

      if (legacy) {
        // Height of the sharp V the profile is truncated from, as ISO defines
        // it, with ISO's truncations: H/8 off the crest and H/4 off the root.
        const vHeight = pitch / 2 / halfTan;
        rmaj = d / 2 + grow;
        rmin = d / 2 - (5 * vHeight) / 8 + grow;
        const apex = d / 2 + vHeight / 8 + 2 * grow;

        if (rmin <= 0) {
          return reject(
            `pitch ${pitch} is too coarse for d = ${d}; the thread would cut past the axis.`,
          );
        }
        // The tooth already spans 270 degrees of the profile at its root. Past
        // a half turn either side it wraps onto itself and the groove
        // disappears.
        if ((360 * (apex - rmin) * halfTan) / pitch >= 175) {
          return reject(`clearance ${clearance} is too large for pitch ${pitch}; the groove closes up.`);
        }

        seg = segmentsFor(rmaj);
        // Flank and crest are both sampled at the fragment count's angular
        // step, so the tooth is exactly as smooth as the cylinder it sits on.
        const steps = Math.max(4, Math.ceil((seg * (rmaj - rmin) * halfTan) / pitch));
        const crestAngle = (360 * (apex - rmaj) * halfTan) / pitch;
        const crestSteps = Math.max(1, Math.ceil((2 * crestAngle * seg) / 360));
        profilePoints = threadProfilePoints(rmin, rmaj, apex, halfTan, pitch, steps, crestSteps);
      } else {
        const depth =
          depthArg !== undefined
            ? asNumber(depthArg, 0)
            : profile === 'iso'
              ? (5 * pitch) / (16 * halfTan)
              : pitch / 2;
        if (!(depth > 0)) return reject(`depth must be greater than 0, got ${depth}.`);
        // ISO keeps its crest at an eighth of the pitch whatever the depth;
        // the trapezoid and the square share the pitch evenly between the
        // crest flat and the root flat, which is what ISO 2904 does.
        const crestHalf = profile === 'iso' ? pitch / 16 : (pitch / 2 - depth * halfTan) / 2;
        rmaj = d / 2 + grow;
        rmin = d / 2 - depth + grow;
        if (rmin <= 0) {
          return reject(
            `depth ${depth.toFixed(3)} is too deep for d = ${d}; the thread would cut past the axis.`,
          );
        }
        seg = segmentsFor(rmaj);
        const outline = threadToothOutline({
          rmaj: d / 2,
          depth,
          crestHalf,
          halfAngle: angle / 2,
          roundCrest: crest === 'round',
          roundRoot: root === 'round',
          grow,
          pitch,
          seg,
        });
        if (typeof outline === 'string') {
          return reject(outline.replace('{clearance}', String(clearance)));
        }
        profilePoints = outline;
      }

      // A turn of margin at each end, so the trim below always cuts through
      // full material rather than having to close a partial turn.
      const turns = Math.ceil(h / pitch) + 2;
      const slices = turns * seg;
      if (slices > MAX_THREAD_SLICES) {
        interp.warn(
          `thread(): this is ${slices} slices of geometry; pass a smaller segments= if it drags.`,
          span,
          'eval.thread-dense',
        );
      }

      const threadRes: Resolution = { fn: seg, fa: res.fa, fs: res.fs };
      const core = node(
        'cylinder',
        { h, r1: rmin, r2: rmin, center: false, resolution: threadRes },
        [],
        [],
        span,
      );

      const ridge = transformNode(
        translation(0, 0, -pitch),
        [
          node(
            'linear_extrude',
            {
              height: turns * pitch,
              center: false,
              // Negative is the right-hand helix: OpenSCAD's positive twist
              // turns clockwise looking down +Z, and a right-hand thread rises
              // the other way.
              twist: -turns * 360,
              slices,
              scaleTop: [1, 1],
              v: undefined,
              resolution: threadRes,
            },
            [
              node(
                'polygon',
                {
                  points: profilePoints,
                  paths: undefined,
                },
                [],
                [],
                span,
              ),
            ],
            [],
            span,
          ),
        ],
        span,
      );

      // Too short to shape the ends asked for and still have thread between
      // them, and there is nothing to chamfer.
      const depth = rmaj - rmin;
      const fits = (Number(chamfer1) + Number(chamfer2)) * depth < h;
      const cut1 = chamfer1 && fits ? depth : 0;
      const cut2 = chamfer2 && fits ? depth : 0;
      const revolve = (points: [number, number][]): SceneNode =>
        node(
          'rotate_extrude',
          { angle: 360, start: 0, resolution: threadRes },
          [node('polygon', { points, paths: undefined }, [], [], span)],
          [],
          span,
        );

      // The general outline is the whole cross-section; only the ISO tooth
      // sits on a core.
      const parts = legacy ? [core, ridge] : [ridge];
      if (internal && cut1 > 0) parts.push(revolve(threadMouthProfile(rmaj, h, cut1, false)));
      if (internal && cut2 > 0) parts.push(revolve(threadMouthProfile(rmaj, h, cut2, true)));

      // One intersection, so this comes back as a single solid: `intersection`
      // unions each operand within itself first, where a bare `union` would
      // hand back overlapping pieces and a volume counted twice.
      const solid = node(
        'intersection',
        {},
        [node('union', {}, parts, [], span), revolve(threadTrimProfile(rmaj, h, cut1, cut2, internal))],
        [],
        span,
      );
      return center ? transformNode(translation(0, 0, -h / 2), [solid], span) : solid;
    },
  },

  /**
   * `gear(m, teeth, h, …)` — an involute spur or helical gear (BetterSCAD
   * extension).
   *
   * Built, like the other added shapes, as the scene subtree its legacy export
   * prints: one polygon of `teeth` involute teeth, extruded — straight for a
   * spur gear, twisted for a helical one.
   *
   * **Two gears mesh because they share a module and a pressure angle, not
   * because they were made together.** That is the property involute teeth
   * have and the reason this takes `m` and `teeth` rather than a diameter: the
   * pitch circle is `m * teeth / 2`, two gears run at the sum of their pitch
   * radii, and nothing else has to be agreed on. Change `teeth` and the gear
   * grows; the mate still fits, at a centre distance the same arithmetic gives.
   *
   * **A ring gear is the same construction with one number flipped.** `grow` is
   * −1 for an external gear and +1 for an internal one, and it moves three
   * things together: the tip and the root trade places (a ring gear's teeth
   * point inward, so its addendum is where the other's dedendum was), and the
   * tooth takes the backlash the external one gives up. `internal = true`
   * builds the solid to *subtract*, whose teeth are the ring's spaces — which
   * is why the same involute, at the same angles, describes both.
   *
   * The clearance is split in half between the two gears rather than loaded
   * onto one, because unlike a bolt and its nut neither of a meshing pair is
   * the male one. Any two gears from these numbers therefore open exactly
   * `clearance` of backlash between them, whichever kinds they are.
   */
  gear: {
    params: [
      'm',
      'teeth',
      'h',
      'internal',
      'clearance',
      'pressure_angle',
      'helix',
      'center',
      'segments',
    ],
    defaults: {
      internal: 'false',
      clearance: '0.2',
      pressure_angle: '20',
      helix: '0',
      center: 'false',
    },
    build: (args, _children, scope, interp, span) => {
      const m = asNumber(args.get('m'), 0);
      const teeth = Math.round(asNumber(args.get('teeth'), 0));
      const h = asNumber(args.get('h'), 0);
      const alpha =
        args.get('pressure_angle') === undefined ? 20 : asNumber(args.get('pressure_angle'), 20);

      const reject = (message: string): undefined => {
        interp.error(`gear(): ${message}`, span, 'eval.bad-gear');
        return undefined;
      };
      if (!(m > 0)) return reject(`m must be greater than 0, got ${m}.`);
      if (!Number.isFinite(teeth) || teeth < 3) {
        return reject(`teeth must be at least 3 to close a gear, got ${teeth}.`);
      }
      if (!(h > 0)) return reject(`h must be greater than 0, got ${h}.`);
      if (!(alpha > 0 && alpha < 45)) {
        return reject(`pressure_angle must be between 0 and 45, got ${alpha}.`);
      }

      const internal = isTruthy(args.get('internal'));
      const clearance =
        args.get('clearance') === undefined ? 0.2 : asNumber(args.get('clearance'), 0.2);
      const helix = args.get('helix') === undefined ? 0 : asNumber(args.get('helix'), 0);
      const center = isTruthy(args.get('center'));
      if (!(Math.abs(helix) < 90)) {
        return reject(`helix must be between -90 and 90, got ${helix}.`);
      }

      const rPitch = (m * teeth) / 2;
      const rBase = rPitch * Math.cos((alpha * Math.PI) / 180);
      // ISO proportions: one module of addendum, a quarter more of dedendum,
      // and that extra quarter is the clearance under a mating tooth's tip.
      const grow = internal ? 1 : -1;
      const rTip = internal ? rPitch + 1.25 * m : rPitch + m;
      const rRoot = internal ? rPitch - m : rPitch - 1.25 * m;
      // Half the tooth at the pitch circle. Nominally a quarter of the angular
      // pitch; each gear then gives up half the backlash, so a pair opens all
      // of it. In degrees, like every other angle here.
      const half = 90 / teeth + (grow * 45 * clearance) / (Math.PI * rPitch);
      if (!(half > 0)) {
        return reject(`clearance ${clearance} is too large for a module of ${m}; the tooth vanishes.`);
      }

      const invAlpha = involuteDegrees(alpha);
      const flankAngle = (radius: number): number =>
        half +
        invAlpha -
        involuteDegrees((Math.acos(Math.min(1, rBase / radius)) * 180) / Math.PI);

      const start = Math.max(rBase, rRoot);
      const pitchAngle = 360 / teeth;
      const tipAngle = flankAngle(rTip);
      const rootAngle = flankAngle(start);
      if (!(tipAngle > 0)) {
        return reject(
          `the tooth comes to a point before its tip at ${teeth} teeth; raise teeth or pressure_angle.`,
        );
      }
      if (!(rootAngle < pitchAngle / 2)) {
        return reject(`clearance ${clearance} closes the space between the teeth.`);
      }

      const res = resolutionFor(args, scope);
      const segArg = args.get('segments');
      const seg = Math.max(
        MIN_GEAR_SEGMENTS_PER_TOOTH * teeth,
        segArg !== undefined ? Math.floor(asNumber(segArg, 0)) : fragments(rTip, res),
      );
      // The flank is sampled so no chord of it is longer than a facet of the
      // tip circle — the tooth is exactly as smooth as the blank it was cut
      // from. Tip and root are arcs and take the fragment count's angular step,
      // as the circles elsewhere in the shape do.
      const flankSteps = Math.max(4, Math.ceil((seg * (rTip - start)) / (2 * Math.PI * rTip)));
      const tipSteps = Math.max(1, Math.ceil((2 * tipAngle * seg) / 360));
      const rootSteps = Math.max(1, Math.ceil(((pitchAngle - 2 * rootAngle) * seg) / 360));

      // A helix of angle `helix` at the pitch cylinder turns the profile
      // `h * tan(helix) / rPitch` as it rises. Negative is the right-hand one,
      // for the reason the thread's twist is negative: OpenSCAD's positive
      // twist turns clockwise looking down +Z.
      const twist = -(180 * h * Math.tan((helix * Math.PI) / 180)) / (Math.PI * rPitch);
      const slices = Math.max(1, Math.ceil((Math.abs(twist) * seg) / 360));

      const perTooth =
        2 * (flankSteps + 1) + (rRoot < rBase ? 2 : 0) + (tipSteps - 1) + rootSteps;
      if (teeth * perTooth * slices > MAX_GEAR_VERTICES) {
        interp.warn(
          `gear(): this is ${teeth * perTooth * slices} points of geometry; pass a smaller segments= if it drags.`,
          span,
          'eval.gear-dense',
        );
      }
      return node(
        'linear_extrude',
        {
          height: h,
          center,
          twist,
          slices,
          scaleTop: [1, 1],
          v: undefined,
          resolution: { fn: seg, fa: res.fa, fs: res.fs } as Resolution,
        },
        [
          node(
            'polygon',
            {
              points: gearProfilePoints(
                teeth,
                rTip,
                rRoot,
                rBase,
                flankAngle,
                flankSteps,
                tipSteps,
                rootSteps,
              ),
              paths: undefined,
            },
            [],
            [],
            span,
          ),
        ],
        [],
        span,
      );
    },
  },

  /**
   * `regular_polygon(sides, length)` — an equilateral polygon given one side
   * (BetterSCAD extension).
   *
   * A circle forced to `$fn = sides` is already a regular polygon; the only
   * work here is turning a side length into the circumradius that produces it.
   */
  regular_polygon: {
    params: ['sides', 'length', 'r'],
    defaults: { r: '0' },
    build: (args, _children, scope, interp, span) => {
      const sides = Math.round(asNumber(args.get('sides'), 0));
      const length = asNumber(args.get('length'), 0);
      const r = asNumber(args.get('r'), 0);

      if (!Number.isFinite(sides) || sides < 3) {
        interp.error(
          `regular_polygon(): needs at least 3 sides to close a shape, got ${sides}.`,
          span,
          'eval.bad-polygon',
        );
        return undefined;
      }
      if (!Number.isFinite(length) || length <= 0) {
        interp.error(
          `regular_polygon(): side length must be greater than 0, got ${length}.`,
          span,
          'eval.bad-polygon',
        );
        return undefined;
      }

      const radius = circumradius(sides, length);
      if (!Number.isFinite(r) || r === 0) {
        return node('circle', { r: radius, resolution: { fn: sides, fa: 12, fs: 2 } }, [], [], span);
      }

      // The same vertices the circle would have, first one on +X, each corner
      // then rounded. Every corner is alike, so the largest radius that fits
      // is the apothem, where the sides vanish and the shape is a circle.
      const corners: [number, number][] = [];
      for (let i = 0; i < sides; i++) {
        const angle = (2 * Math.PI * i) / sides;
        corners.push([radius * Math.cos(angle), radius * Math.sin(angle)]);
      }
      const rounded = roundPolygon([corners], r, resolutionFor(args, scope), 'regular_polygon', interp, span);
      return node('polygon', { points: rounded.points, paths: undefined }, [], [], span);
    },
  },

  circle: {
    params: ['r', 'd'],
    defaults: { r: '1' },
    build: (args, _children, scope, _interp, span) => {
      const d = args.get('d');
      const r = d !== undefined ? asNumber(d, 2) / 2 : asNumber(args.get('r'), 1);
      return node('circle', { r: Math.max(0, r), resolution: resolutionFor(args, scope) }, [], [], span);
    },
  },

  polygon: {
    // `r` (BetterSCAD) rounds every corner; see `roundCorners`.
    params: ['points', 'paths', 'convexity', 'r'],
    defaults: { r: '0' },
    build: (args, _children, scope, interp, span) => {
      const points: [number, number][] = [];
      for (const p of toList(args.get('points'))) {
        const v = asVector(p, 2);
        if (!v) {
          interp.warn('polygon(): every point must be a 2-vector.', span, 'eval.bad-polygon');
          return undefined;
        }
        points.push([v[0], v[1]]);
      }
      const rawPaths = args.get('paths');
      let paths: number[][] | undefined;
      if (rawPaths !== undefined && rawPaths !== 'undef') {
        paths = [];
        for (const path of toList(rawPaths)) {
          paths.push(
            toList(path)
              .map((n) => (typeof n === 'number' ? Math.floor(n) : Number.NaN))
              .filter((n) => Number.isFinite(n)),
          );
        }
      }
      const r = asNumber(args.get('r'), 0);
      if (r === 0 || !Number.isFinite(r)) return node('polygon', { points, paths }, [], [], span);

      // Each path is its own loop with its own corners; with none given, the
      // points are one loop, as `polygon()` reads them.
      const loops = paths
        ? paths.map((path) => path.filter((i) => i >= 0 && i < points.length).map((i) => points[i]))
        : [points];
      const rounded = roundPolygon(loops, r, resolutionFor(args, scope), 'polygon', interp, span);
      return node('polygon', { points: rounded.points, paths: paths ? rounded.paths : undefined }, [], [], span);
    },
  },

  text: {
    params: [
      'text', 'size', 'font', 'halign', 'valign', 'spacing',
      'direction', 'language', 'script',
      // BetterSCAD: lay the run on a circle rather than a straight baseline.
      'radius', 'start', 'facing',
    ],
    defaults: {
      size: '10',
      halign: '"left"',
      valign: '"baseline"',
      spacing: '1',
      direction: '"ltr"',
      language: '"en"',
      script: '"latin"',
    },
    build: (args, _children, scope, _interp, span) =>
      node(
        'text',
        {
          text: args.get('text') === undefined ? '' : toStringValue(args.get('text')),
          size: asNumber(args.get('size'), 10),
          font: args.get('font') === undefined ? '' : toStringValue(args.get('font')),
          halign: args.get('halign') === undefined ? 'left' : toStringValue(args.get('halign')),
          valign: args.get('valign') === undefined ? 'baseline' : toStringValue(args.get('valign')),
          spacing: asNumber(args.get('spacing'), 1),
          direction: args.get('direction') === undefined ? 'ltr' : toStringValue(args.get('direction')),
          language: args.get('language') === undefined ? 'en' : toStringValue(args.get('language')),
          script: args.get('script') === undefined ? 'latin' : toStringValue(args.get('script')),
          // Absent rather than 0: a radius of 0 is a mistake worth reporting,
          // and "not on a circle" has to be distinguishable from it.
          radius: args.get('radius') === undefined ? undefined : asNumber(args.get('radius'), 0),
          start: asNumber(args.get('start'), 90),
          facing: args.get('facing') === undefined ? 'out' : toStringValue(args.get('facing')),
          resolution: resolutionFor(args, scope),
        },
        [],
        [],
        span,
      ),
  },

  // --- transforms ---
  // `translate`, `rotate` and `mirror` also take loose numbers — `translate(x, y, z)`
  // rather than `translate([x, y, z])` (BetterSCAD extension). The extra slots are
  // only read when a second positional argument is actually present, so every
  // stock call shape reaches exactly the code it always did.
  translate: {
    params: ['v', 'y', 'z'],
    build: (args, children, _scope, _interp, span) => {
      const loose = looseVector(args, 'v', 0);
      const v = loose ?? asVector(args.get('v') ?? 0, 3, 0) ?? [0, 0, 0];
      return transformNode(translation(v[0], v[1], v[2]), children, span);
    },
  },

  rotate: {
    params: ['a', 'v', 'z'],
    build: (args, children, _scope, _interp, span) => {
      const a = args.get('a');
      const axis = args.get('v');

      // `rotate(x, y, z)`: three loose numbers. Checked before the axis form
      // because `rotate(a, v)` is stock syntax whose second argument is a
      // vector, which is what tells the two apart.
      if (args.get('z') !== undefined && typeof axis === 'number') {
        return transformNode(
          rotationXYZ(asNumber(a, 0), axis, asNumber(args.get('z'), 0)),
          children,
          span,
        );
      }
      if (axis !== undefined) {
        const v = asVector(axis, 3, 0) ?? [0, 0, 1];
        return transformNode(rotationAxis([v[0], v[1], v[2]], asNumber(a, 0)), children, span);
      }
      if (Array.isArray(a)) {
        const v = asVector(a, 3, 0) ?? [0, 0, 0];
        return transformNode(rotationXYZ(v[0], v[1], v[2]), children, span);
      }
      // `rotate(45)` is a rotation about Z.
      return transformNode(rotationXYZ(0, 0, asNumber(a, 0)), children, span);
    },
  },

  translatex: axisTransform((d) => translation(d, 0, 0)),
  translatey: axisTransform((d) => translation(0, d, 0)),
  translatez: axisTransform((d) => translation(0, 0, d)),

  rotatex: axisTransform((a) => rotationXYZ(a, 0, 0)),
  rotatey: axisTransform((a) => rotationXYZ(0, a, 0)),
  rotatez: axisTransform((a) => rotationXYZ(0, 0, a)),

  // Mirroring names a plane, not a distance, so these take no argument.
  mirrorx: axisTransform(() => mirrorMatrix(1, 0, 0), false),
  mirrory: axisTransform(() => mirrorMatrix(0, 1, 0), false),
  mirrorz: axisTransform(() => mirrorMatrix(0, 0, 1), false),

  scale: {
    params: ['v'],
    build: (args, children, _scope, _interp, span) => {
      const v = asVector(args.get('v') ?? 1, 3, 1) ?? [1, 1, 1];
      return transformNode(scaling(v[0], v[1], v[2]), children, span);
    },
  },

  mirror: {
    params: ['v', 'y', 'z'],
    build: (args, children, _scope, _interp, span) => {
      const loose = looseVector(args, 'v', 0);
      const v = loose ?? asVector(args.get('v') ?? [1, 0, 0], 3, 0) ?? [1, 0, 0];
      return transformNode(mirrorMatrix(v[0], v[1], v[2]), children, span);
    },
  },

  multmatrix: {
    params: ['m'],
    build: (args, children, _scope, interp, span) => {
      const rows = toList(args.get('m'));
      // Row-major 4x4 (or 3x4) in source; the scene graph is column-major.
      const m: number[][] = [];
      for (const row of rows) m.push(toList(row).map((n) => asNumber(n, 0)));
      while (m.length < 4) m.push([0, 0, 0, 1].slice(0, 4));
      if (m.some((row) => row.length < 4)) {
        for (const row of m) while (row.length < 4) row.push(row.length === 3 ? 0 : 0);
        m[3] = [0, 0, 0, 1];
      }
      if (rows.length === 0) {
        interp.warn('multmatrix(): missing matrix.', span, 'eval.bad-matrix');
        return group(children, [], span);
      }
      const matrix: Mat4 = [
        m[0][0], m[1][0], m[2][0], m[3][0],
        m[0][1], m[1][1], m[2][1], m[3][1],
        m[0][2], m[1][2], m[2][2], m[3][2],
        m[0][3], m[1][3], m[2][3], m[3][3],
      ];
      return transformNode(matrix, children, span);
    },
  },

  resize: {
    params: ['newsize', 'auto', 'convexity'],
    build: (args, children, _scope, _interp, span) => {
      const newsize = asVector(args.get('newsize') ?? 0, 3, 0) ?? [0, 0, 0];
      const rawAuto = args.get('auto');
      const auto = Array.isArray(rawAuto)
        ? rawAuto.map((v) => isTruthy(v))
        : [isTruthy(rawAuto), isTruthy(rawAuto), isTruthy(rawAuto)];
      return node('resize', { newsize, auto }, children, [], span);
    },
  },

  color: {
    params: ['c', 'alpha'],
    build: (args, children, _scope, _interp, span) => {
      const c = args.get('c');
      const alpha = args.get('alpha');
      return node(
        'color',
        { color: c, alpha: alpha === undefined ? undefined : asNumber(alpha, 1) },
        children,
        [],
        span,
      );
    },
  },

  offset: {
    params: ['r', 'delta', 'chamfer'],
    defaults: { chamfer: 'false' },
    build: (args, children, scope, _interp, span) => {
      const r = args.get('r');
      const delta = args.get('delta');
      return node(
        'offset',
        {
          amount: r !== undefined ? asNumber(r, 0) : asNumber(delta, 0),
          round: r !== undefined,
          chamfer: isTruthy(args.get('chamfer')),
          resolution: resolutionFor(args, scope),
        },
        children,
        [],
        span,
      );
    },
  },

  // --- booleans and grouping ---
  union: { params: [], build: (_a, children, _s, _i, span) => node('union', {}, children, [], span) },
  difference: {
    params: [],
    build: (_a, children, _s, _i, span) => node('difference', {}, children, [], span),
  },
  intersection: {
    params: [],
    build: (_a, children, _s, _i, span) => node('intersection', {}, children, [], span),
  },
  group: { params: [], build: (_a, children, _s, _i, span) => group(children, [], span) },
  hull: { params: [], build: (_a, children, _s, _i, span) => node('hull', {}, children, [], span) },
  minkowski: {
    params: ['convexity'],
    build: (_a, children, _s, _i, span) => node('minkowski', {}, children, [], span),
  },

  render: {
    params: ['convexity'],
    // `render()` forces full evaluation of its subtree; in this engine every
    // boolean is already exact, so it is a pass-through that preserves intent.
    build: (_a, children, _s, _i, span) => node('render', {}, children, [], span),
  },

  // --- 2D <-> 3D ---
  linear_extrude: {
    params: ['height', 'center', 'convexity', 'twist', 'slices', 'scale', 'v', 'ease'],
    defaults: { height: '100', center: 'false', twist: '0', scale: '1', ease: '0' },
    build: (args, children, scope, interp, span) => {
      const scaleArg = args.get('scale');
      const scaleTop = scaleArg === undefined ? [1, 1] : (asVector(scaleArg, 2, 1) ?? [1, 1]);
      const twist = asNumber(args.get('twist'), 0);
      const height = asNumber(args.get('height'), 100);
      const res = resolutionFor(args, scope);
      const ease = easePair(args.get('ease'), interp, span);
      const eased = ease[0] !== 0 || ease[1] !== 0;
      const slicesArg = args.get('slices');
      // Twisted extrusions need enough slices to stay smooth; OpenSCAD derives
      // a default from the twist angle and $fa/$fs when `slices` is absent.
      // An eased taper is a curve rather than a straight line, so it needs the
      // same treatment for the same reason: the slices are where the curve
      // lives, and at one slice there is no curve left to see.
      const slices =
        slicesArg !== undefined
          ? Math.max(1, Math.floor(asNumber(slicesArg, 1)))
          : twist === 0
            ? eased
              ? EASE_SLICES
              : 1
            : Math.max(
                eased ? EASE_SLICES : 1,
                Math.ceil(Math.abs(twist) / Math.max(res.fa, 1)),
              );
      return node(
        'linear_extrude',
        {
          height,
          center: isTruthy(args.get('center')),
          twist,
          slices,
          scaleTop,
          ease,
          // `v=` extrudes along an arbitrary vector rather than straight up.
          v: args.get('v') === undefined ? undefined : asVector(args.get('v'), 3, 0),
          resolution: res,
        },
        children,
        [],
        span,
      );
    },
  },

  rotate_extrude: {
    params: ['angle', 'convexity', 'start'],
    defaults: { angle: '360', start: '0' },
    build: (args, children, scope, _interp, span) =>
      node(
        'rotate_extrude',
        {
          angle: args.get('angle') === undefined ? 360 : asNumber(args.get('angle'), 360),
          start: asNumber(args.get('start'), 0),
          resolution: resolutionFor(args, scope),
        },
        children,
        [],
        span,
      ),
  },

  projection: {
    params: ['cut'],
    defaults: { cut: 'false' },
    build: (args, children, _scope, _interp, span) =>
      node('projection', { cut: isTruthy(args.get('cut')) }, children, [], span),
  },

  // --- imports ---
  import: {
    params: ['file', 'convexity', 'layer', 'origin', 'scale', 'center', 'id', 'dpi'],
    defaults: { scale: '1', center: 'false', dpi: '72' },
    build: (args, _children, scope, _interp, span) =>
      node(
        'import',
        {
          file: toStringValue(args.get('file') ?? ''),
          layer: args.get('layer') === undefined ? undefined : toStringValue(args.get('layer')),
          origin: asVector(args.get('origin') ?? 0, 2, 0) ?? [0, 0],
          scale: asNumber(args.get('scale'), 1),
          center: isTruthy(args.get('center')),
          dpi: asNumber(args.get('dpi'), 72),
          resolution: resolutionFor(args, scope),
        },
        [],
        [],
        span,
      ),
  },

  surface: {
    params: ['file', 'center', 'convexity', 'invert'],
    defaults: { center: 'false', invert: 'false' },
    build: (args, _children, _scope, _interp, span) =>
      node(
        'surface',
        {
          file: toStringValue(args.get('file') ?? ''),
          center: isTruthy(args.get('center')),
          invert: isTruthy(args.get('invert')),
        },
        [],
        [],
        span,
      ),
  },
};

// --- BetterSCAD language extensions ---------------------------------------
//
// Both carry a downgrade path to legacy `.scad` (spec feature 21); see
// `transpile.ts`, which performs the rewrite.

/**
 * `negative() { ... }` — marks a subtree as negative space, subtracted from
 * every sibling in the enclosing scope. Implemented purely by attaching the
 * `negative` role, with no change to the CSG evaluator: exactly the "contained
 * change" the role architecture exists to make possible (spec feature 3a).
 */
BUILTIN_MODULES.negative = {
  params: [],
  build: (_args, children, _scope, _interp, span) => group(children, ['negative'], span),
};

/** `import_stl`/`import_dxf`/`import_off` are legacy aliases for `import`. */
for (const alias of ['import_stl', 'import_dxf', 'import_off']) {
  BUILTIN_MODULES[alias] = BUILTIN_MODULES.import;
}

export function evaluate(file: ScadFile, options: EvaluateOptions = {}): EvaluateResult {
  return new Interpreter(options).run(file);
}

export { IDENTITY, matMultiply };

/**
 * A number as an unsigned 32-bit integer, the way the bitwise operators read
 * it: the fraction is dropped, and the value wraps modulo 2^32, so `-1` is
 * `4294967295`. Infinities and NaN read as `0`.
 */
function toUint32(x: number): number {
  return x >>> 0;
}

/**
 * `&`, `|`, `<<` and `>>` on two numbers; anything else is `undef`.
 *
 * Results are unsigned 32-bit. `>>` fills with zeros. A shift count is read
 * the same way as its operand, and shifting by 32 or more clears every bit
 * rather than wrapping the count as JavaScript's own shifts would.
 */
function bitwise(op: '&' | '|' | '<<' | '>>', a: Value, b: Value): Value {
  if (typeof a !== 'number' || typeof b !== 'number') return undefined;
  const x = toUint32(a);
  const y = toUint32(b);
  switch (op) {
    case '&':
      return (x & y) >>> 0;
    case '|':
      return (x | y) >>> 0;
    case '<<':
      return y >= 32 ? 0 : (x << y) >>> 0;
    case '>>':
      return y >= 32 ? 0 : x >>> y;
  }
}
