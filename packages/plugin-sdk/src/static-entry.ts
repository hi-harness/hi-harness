import { parse, type AnyNode as Node, type Program } from 'acorn';
import { ancestor } from 'acorn-walk';
import { checkAuthorImport, dependencyName } from './author-boundary.js';

function propertyName(key: Node, computed: boolean) {
  if (key.type === 'Literal') return String(key.value);
  if (!computed && key.type === 'Identifier') return key.name;
  return undefined;
}

export function parseModule(
  text: string,
  filename: string,
  dependencies?: ReadonlyMap<string, string>,
) {
  const program = parse(text, {
    ecmaVersion: 'latest',
    sourceType: filename.endsWith('.cjs') ? 'commonjs' : 'module',
  });
  const imports = new Map<string, 'require' | 'import'>();
  let computed = false;
  function add(source: Node, names: string[] = [], kind: 'require' | 'import' = 'import') {
    const specifier = source.type === 'Literal' ? source.value : undefined;
    if (typeof specifier !== 'string') {
      computed = true;
      return;
    }
    // Only require() can omit the file extension. An ESM use of the same path must still resolve exactly.
    if (kind === 'import' || !imports.has(specifier)) imports.set(specifier, kind);
    const name = dependencyName(specifier);
    const target = dependencies?.get(name);
    return checkAuthorImport(target ? target + specifier.slice(name.length) : specifier, names);
  }

  const namespaces = new Map<string, Map<Node, string | undefined>>();
  const calls = new Map<Node, string>();
  for (const statement of program.body) {
    if (statement.type !== 'ImportDeclaration') continue;
    const sdk = add(
      statement.source,
      statement.specifiers.flatMap((item) => {
        if (item.type === 'ImportNamespaceSpecifier') return [];
        if (item.type === 'ImportDefaultSpecifier') return ['default'];
        return [
          item.imported.type === 'Identifier' ? item.imported.name : String(item.imported.value),
        ];
      }),
    );
    if (sdk)
      for (const item of statement.specifiers)
        if (item.type === 'ImportNamespaceSpecifier')
          namespaces.set(item.local.name, new Map([[program, sdk]]));
  }

  function namespace(node: Node, parents: Node[]) {
    if (node.type === 'AwaitExpression') return calls.get(node.argument);
    if (node.type === 'CallExpression') return calls.get(node);
    if (node.type !== 'Identifier') return;
    const bindings = namespaces.get(node.name);
    if (!bindings) return;
    // Resolve the nearest binding so a local parameter or variable can shadow an SDK import.
    for (let i = parents.length - 1; i >= 0; i--) {
      const parent = parents[i]!;
      if (bindings.has(parent)) return bindings.get(parent);
      if (
        'params' in parent &&
        parent.params.some((p) => p.type === 'Identifier' && p.name === node.name)
      )
        return;
    }
  }
  function checkProperty(sdk: string, key: Node, dynamic: boolean) {
    const name = propertyName(key, dynamic);
    if (name === undefined) computed = true;
    else checkAuthorImport(sdk, [name]);
  }
  ancestor(program, {
    ExportNamedDeclaration(node) {
      if (node.source)
        add(
          node.source,
          node.specifiers.map(({ local }) =>
            local.type === 'Identifier' ? local.name : String(local.value),
          ),
        );
    },
    ExportAllDeclaration(node) {
      add(node.source);
    },
    ImportExpression(node) {
      const sdk = add(node.source);
      if (sdk) calls.set(node, sdk);
    },
    CallExpression(node) {
      if (
        node.callee.type === 'Identifier' &&
        node.callee.name === 'require' &&
        node.arguments[0]
      ) {
        const sdk = add(node.arguments[0], [], 'require');
        if (sdk) calls.set(node, sdk);
      }
    },
    MemberExpression(node, _, parents) {
      const sdk = namespace(node.object, parents);
      if (sdk) checkProperty(sdk, node.property, node.computed);
    },
    VariableDeclarator(node, _, parents) {
      const sdk = node.init ? namespace(node.init, parents) : undefined;
      if (node.id.type === 'Identifier' && (sdk || namespaces.has(node.id.name))) {
        const block = parents.filter((p) => p.type === 'BlockStatement').at(-1) ?? program;
        const bindings = namespaces.get(node.id.name) ?? new Map<Node, string | undefined>();
        bindings.set(block, sdk);
        namespaces.set(node.id.name, bindings);
      }
      if (!sdk) return;
      if (node.id.type === 'ObjectPattern')
        for (const field of node.id.properties)
          if (field.type === 'Property') checkProperty(sdk, field.key, field.computed);
    },
  });
  return { program, imports, computed };
}

interface LexicalBinding {
  readonly scope: Node;
  declarations: number;
  mutated: boolean;
}

const helperNames = new Set(['defineChannel', 'defineExtension']);
const mutatingObjectMethods = new Set([
  'assign',
  'defineProperties',
  'defineProperty',
  'setPrototypeOf',
]);
const mutatingReflectMethods = new Set([
  'defineProperty',
  'deleteProperty',
  'set',
  'setPrototypeOf',
]);

function collectPatternNames(pattern: Node | null | undefined, out: string[]) {
  if (!pattern) return;
  if (pattern.type === 'Identifier') {
    out.push(pattern.name);
    return;
  }
  if (pattern.type === 'ObjectPattern') {
    for (const prop of pattern.properties) {
      if (prop.type === 'Property') collectPatternNames(prop.value, out);
      else if (prop.type === 'RestElement') collectPatternNames(prop.argument, out);
    }
    return;
  }
  if (pattern.type === 'ArrayPattern') {
    for (const element of pattern.elements) collectPatternNames(element, out);
    return;
  }
  if (pattern.type === 'RestElement') {
    collectPatternNames(pattern.argument, out);
    return;
  }
  if (pattern.type === 'AssignmentPattern') {
    collectPatternNames(pattern.left, out);
  }
}

function rootObjectIdentifier(member: Node): string | undefined {
  let target = member;
  while (target.type === 'MemberExpression' || target.type === 'ChainExpression') {
    target = target.type === 'MemberExpression' ? target.object : target.expression;
  }
  return target.type === 'Identifier' ? target.name : undefined;
}

function isFunctionNode(
  node: Node,
): node is Extract<
  Node,
  { type: 'FunctionDeclaration' | 'FunctionExpression' | 'ArrowFunctionExpression' }
> {
  return (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression'
  );
}

function isLexicalScopeNode(node: Node) {
  return (
    node.type === 'Program' ||
    node.type === 'BlockStatement' ||
    node.type === 'ForStatement' ||
    node.type === 'ForInStatement' ||
    node.type === 'ForOfStatement' ||
    node.type === 'SwitchStatement' ||
    node.type === 'StaticBlock'
  );
}

function enclosingLexicalScope(parents: readonly Node[], program: Program): Node {
  for (let i = parents.length - 2; i >= 0; i--) {
    const candidate = parents[i]!;
    if (isLexicalScopeNode(candidate)) return candidate;
  }
  return program;
}

function enclosingVarScope(parents: readonly Node[], program: Program): Node {
  for (let i = parents.length - 2; i >= 0; i--) {
    const candidate = parents[i]!;
    if (candidate.type === 'StaticBlock') return candidate;
    if (isFunctionNode(candidate)) {
      return candidate.body.type === 'BlockStatement' ? candidate.body : candidate;
    }
  }
  return program;
}

// Inspect literal definitions only. Never evaluate the module, getters or arbitrary calls.
export function staticManifest(
  program: Program,
  name: string,
  kind?: string,
  dependencies?: ReadonlyMap<string, string>,
) {
  const bindings = new Map<string, Node>();
  const sdkNamespaces = new Set<string>();
  const sdkHelpers = new Set<string>();
  const scopes = new Map<Node, Map<string, LexicalBinding>>();
  const mutatedGlobals = new Set<string>();
  let definition: Node | undefined;
  let forwarded = false;

  function declareBinding(scope: Node, identifier: string, mutated = false) {
    let table = scopes.get(scope);
    if (!table) {
      table = new Map<string, LexicalBinding>();
      scopes.set(scope, table);
    }
    const existing = table.get(identifier);
    if (existing) {
      existing.declarations += 1;
      if (mutated) existing.mutated = true;
    } else {
      table.set(identifier, { scope, declarations: 1, mutated });
    }
  }

  function declarePattern(scope: Node, pattern: Node | null | undefined, mutated = false) {
    const names: string[] = [];
    collectPatternNames(pattern, names);
    for (const bound of names) declareBinding(scope, bound, mutated);
  }

  ancestor(program, {
    ImportDeclaration(node) {
      for (const item of node.specifiers) declareBinding(program, item.local.name);
    },
    VariableDeclaration(node, _, parents) {
      const parent = parents[parents.length - 2];
      const inLoopHead =
        (parent?.type === 'ForInStatement' || parent?.type === 'ForOfStatement') &&
        parent.left === node;
      if (node.kind === 'var') {
        const targetScope = enclosingVarScope(parents, program);
        const topStatement = parents[1];
        const hoistedFromNestedBlock =
          targetScope === program &&
          !(
            topStatement === node ||
            (topStatement?.type === 'ExportNamedDeclaration' && topStatement.declaration === node)
          );
        for (const { id, init } of node.declarations) {
          declarePattern(targetScope, id, hoistedFromNestedBlock || inLoopHead || !init);
        }
        return;
      }
      const targetScope = enclosingLexicalScope(parents, program);
      for (const { id, init } of node.declarations) {
        declarePattern(targetScope, id, inLoopHead || !init);
      }
    },
    FunctionDeclaration(node, _, parents) {
      if (node.id?.type === 'Identifier') {
        const lexicalScope = enclosingLexicalScope(parents, program);
        declareBinding(lexicalScope, node.id.name);
        if (program.sourceType === 'script') {
          const varScope = enclosingVarScope(parents, program);
          if (varScope !== lexicalScope) declareBinding(varScope, node.id.name, true);
        }
      }
      for (const param of node.params) declarePattern(node, param);
    },
    FunctionExpression(node) {
      if (node.id?.type === 'Identifier') declareBinding(node, node.id.name);
      for (const param of node.params) declarePattern(node, param);
    },
    ArrowFunctionExpression(node) {
      for (const param of node.params) declarePattern(node, param);
    },
    ClassDeclaration(node, _, parents) {
      if (node.id?.type === 'Identifier') {
        declareBinding(enclosingLexicalScope(parents, program), node.id.name);
      }
    },
    ClassExpression(node) {
      if (node.id?.type === 'Identifier') declareBinding(node, node.id.name);
    },
    CatchClause(node) {
      declarePattern(node, node.param, true);
    },
  });

  function resolveBinding(
    identifier: string,
    parents: readonly Node[],
  ): LexicalBinding | undefined {
    for (let i = parents.length - 1; i >= 0; i--) {
      const found = scopes.get(parents[i]!)?.get(identifier);
      if (found) return found;
    }
    return undefined;
  }

  function markNameMutation(identifier: string, parents: readonly Node[]) {
    const binding = resolveBinding(identifier, parents);
    if (binding) binding.mutated = true;
    else mutatedGlobals.add(identifier);
  }

  function markTargetMutation(target: Node | undefined, parents: readonly Node[]) {
    if (!target) return;
    if (target.type === 'Identifier') {
      markNameMutation(target.name, parents);
      return;
    }
    if (target.type === 'MemberExpression' || target.type === 'ChainExpression') {
      const owner = rootObjectIdentifier(target);
      if (owner) markNameMutation(owner, parents);
    }
  }

  function markAssignmentTarget(target: Node | null | undefined, parents: readonly Node[]) {
    if (!target) return;
    if (
      target.type === 'Identifier' ||
      target.type === 'MemberExpression' ||
      target.type === 'ChainExpression'
    ) {
      markTargetMutation(target, parents);
      return;
    }
    if (target.type === 'ObjectPattern') {
      for (const prop of target.properties) {
        if (prop.type === 'Property') markAssignmentTarget(prop.value, parents);
        else if (prop.type === 'RestElement') markAssignmentTarget(prop.argument, parents);
      }
      return;
    }
    if (target.type === 'ArrayPattern') {
      for (const element of target.elements) markAssignmentTarget(element, parents);
      return;
    }
    if (target.type === 'RestElement') {
      markAssignmentTarget(target.argument, parents);
      return;
    }
    if (target.type === 'AssignmentPattern') {
      markAssignmentTarget(target.left, parents);
    }
  }

  ancestor(program, {
    AssignmentExpression(node, _, parents) {
      markAssignmentTarget(node.left, parents);
    },
    UpdateExpression(node, _, parents) {
      if (node.argument.type === 'Identifier' || node.argument.type === 'MemberExpression')
        markTargetMutation(node.argument, parents);
    },
    UnaryExpression(node, _, parents) {
      if (
        node.operator === 'delete' &&
        (node.argument.type === 'MemberExpression' || node.argument.type === 'ChainExpression')
      )
        markTargetMutation(node.argument, parents);
    },
    CallExpression(node, _, parents) {
      if (node.callee.type !== 'MemberExpression' || node.callee.object.type !== 'Identifier')
        return;
      const owner = node.callee.object.name;
      const method = propertyName(node.callee.property, node.callee.computed);
      if (!method) return;
      if (
        (owner === 'Object' && mutatingObjectMethods.has(method)) ||
        (owner === 'Reflect' && mutatingReflectMethods.has(method))
      )
        markTargetMutation(node.arguments[0], parents);
    },
    ForInStatement(node, _, parents) {
      if (node.left.type !== 'VariableDeclaration') markAssignmentTarget(node.left, parents);
    },
    ForOfStatement(node, _, parents) {
      if (node.left.type !== 'VariableDeclaration') markAssignmentTarget(node.left, parents);
    },
  });

  const topScope = scopes.get(program);
  const isImmutable = (identifier: string) => {
    const binding = topScope?.get(identifier);
    return binding !== undefined && binding.declarations === 1 && !binding.mutated;
  };
  const shadowedRequire = Boolean(topScope?.has('require')) || mutatedGlobals.has('require');

  function isPluginSdkSource(source: Node | undefined) {
    if (source?.type !== 'Literal' || typeof source.value !== 'string') return false;
    const pkg = dependencyName(source.value);
    const target = dependencies?.get(pkg);
    const resolved = target ? target + source.value.slice(pkg.length) : source.value;
    return resolved === '@hi-harness/plugin-sdk';
  }
  function resolve(node: Node | undefined): Node | undefined {
    const seen = new Set<Node>();
    while (node?.type === 'Identifier') {
      if (seen.has(node) || !isImmutable(node.name)) return;
      seen.add(node);
      node = bindings.get(node.name);
    }
    return node;
  }
  function isSdkNamespace(node: Node | undefined): boolean {
    let current = node;
    const seen = new Set<Node>();
    while (current?.type === 'Identifier') {
      if (seen.has(current) || !isImmutable(current.name)) return false;
      if (sdkNamespaces.has(current.name)) return true;
      seen.add(current);
      current = bindings.get(current.name);
    }
    if (
      !shadowedRequire &&
      current?.type === 'CallExpression' &&
      !current.optional &&
      current.callee.type === 'Identifier' &&
      current.callee.name === 'require' &&
      current.arguments.length === 1 &&
      isPluginSdkSource(current.arguments[0])
    )
      return true;
    return (
      current?.type === 'AwaitExpression' &&
      current.argument.type === 'ImportExpression' &&
      isPluginSdkSource(current.argument.source)
    );
  }
  function isSdkHelper(node: Node | undefined): boolean {
    let current = node;
    const seen = new Set<Node>();
    while (current?.type === 'Identifier') {
      if (seen.has(current) || !isImmutable(current.name)) return false;
      if (sdkHelpers.has(current.name)) return true;
      seen.add(current);
      current = bindings.get(current.name);
    }
    if (current?.type !== 'MemberExpression' || current.optional) return false;
    const prop = propertyName(current.property, current.computed);
    return prop !== undefined && helperNames.has(prop) && isSdkNamespace(current.object);
  }

  // Process hoisted ESM imports before evaluating top-level variable aliases or destructuring.
  for (const statement of program.body) {
    if (statement.type !== 'ImportDeclaration' || !isPluginSdkSource(statement.source)) continue;
    for (const item of statement.specifiers) {
      if (!isImmutable(item.local.name)) continue;
      if (item.type === 'ImportNamespaceSpecifier') {
        sdkNamespaces.add(item.local.name);
      } else if (item.type === 'ImportSpecifier') {
        const imported =
          item.imported.type === 'Identifier' ? item.imported.name : String(item.imported.value);
        if (helperNames.has(imported)) sdkHelpers.add(item.local.name);
      }
    }
  }

  for (const statement of program.body) {
    if (statement.type === 'ImportDeclaration') continue;
    const decl = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
    if (decl?.type === 'VariableDeclaration') {
      for (const { id, init } of decl.declarations) {
        if (id.type === 'ObjectPattern' && init && isSdkNamespace(init)) {
          for (const field of id.properties) {
            if (
              field.type === 'Property' &&
              field.kind === 'init' &&
              field.value.type === 'Identifier' &&
              isImmutable(field.value.name)
            ) {
              const prop = propertyName(field.key, field.computed);
              if (prop && helperNames.has(prop)) sdkHelpers.add(field.value.name);
            }
          }
          continue;
        }
        if (id.type !== 'Identifier' || !init) continue;
        if (isImmutable(id.name)) {
          bindings.set(id.name, init);
          if (isSdkNamespace(init)) sdkNamespaces.add(id.name);
          else if (isSdkHelper(init)) sdkHelpers.add(id.name);
        }
        if (statement.type === 'ExportNamedDeclaration' && id.name === name) definition = id;
      }
    }
    if (statement.type === 'ExportDefaultDeclaration' && name === 'default')
      definition = statement.declaration;
    if (statement.type === 'ExportNamedDeclaration') {
      for (const { exported, local } of statement.specifiers)
        if (exported.type === 'Identifier' && exported.name === name) definition = local;
    }
    if (statement.type === 'ExportAllDeclaration') forwarded = true;
    if (
      statement.type === 'ExpressionStatement' &&
      statement.expression.type === 'AssignmentExpression'
    ) {
      const { left, right } = statement.expression;
      if (left.type !== 'MemberExpression' || left.property.type !== 'Identifier') continue;
      if (
        left.object.type === 'Identifier' &&
        left.object.name === 'module' &&
        left.property.name === 'exports'
      ) {
        if (name === 'default') definition = right;
        else if (right.type === 'ObjectExpression') definition = fields(right)?.get(name);
      }
      if (
        left.property.name === name &&
        ((left.object.type === 'Identifier' && left.object.name === 'exports') ||
          (left.object.type === 'MemberExpression' &&
            left.object.object.type === 'Identifier' &&
            left.object.object.name === 'module' &&
            left.object.property.type === 'Identifier' &&
            left.object.property.name === 'exports'))
      )
        definition = right;
    }
  }
  if (!definition) {
    if (forwarded && name !== 'default') return;
    throw new Error('Missing plugin export: ' + name);
  }
  function fields(node: Node | undefined) {
    if (node?.type !== 'ObjectExpression') return;
    const properties = new Map<string, Node>();
    for (const field of node.properties) {
      if (field.type !== 'Property' || field.computed || field.kind !== 'init') return;
      const key = field.key;
      if (key.type === 'Identifier' || key.type === 'Literal')
        properties.set(key.type === 'Identifier' ? key.name : String(key.value), field.value);
    }
    return properties;
  }
  // Limit recursive expansion of references in generated JavaScript.
  let budget = 4096;
  function literal(input: Node, depth: number): unknown {
    if (depth > 32 || --budget < 0) return;
    const node = resolve(input);
    if (node?.type === 'Literal') return node.value;
    if (node?.type === 'ArrayExpression') {
      const items = [];
      for (const child of node.elements) {
        const item = child && literal(child, depth + 1);
        if (item === undefined) return;
        items.push(item);
      }
      return items;
    }
    const entries = fields(node);
    if (!entries) return;
    const value: Record<string, unknown> = Object.create(null);
    for (const [key, child] of entries) {
      const item = literal(child, depth + 1);
      if (item === undefined) return;
      value[key] = item;
    }
    return value;
  }

  let plugin = resolve(definition);
  if (plugin?.type === 'CallExpression' && !plugin.optional) {
    const call = plugin;
    if (call.arguments[0]?.type !== 'SpreadElement' && isSdkHelper(call.callee))
      plugin = resolve(call.arguments[0]);
  }
  if (plugin?.type === 'Literal') throw new Error('Expected a plugin definition');
  const properties = fields(plugin);
  if (!properties) return;
  const manifest = properties.get('manifest');
  const key = kind === 'channel' && !properties.has('create') ? 'setup' : 'create';
  if (!properties.has(key) || resolve(properties.get(key))?.type === 'Literal')
    throw new Error('Missing plugin factory: ' + key);
  if (!manifest) throw new Error('Missing plugin manifest');
  return literal(manifest, 0);
}
