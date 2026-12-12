import { parse, type AnyNode as Node, type Program } from 'acorn';
import { simple } from 'acorn-walk';
import { checkAuthorImport } from './author-boundary.js';

export function parseModule(text: string, filename: string) {
  const program = parse(text, {
    ecmaVersion: 'latest',
    sourceType: filename.endsWith('.cjs') ? 'commonjs' : 'module',
  });
  const imports = new Set<string>();
  let computed = false;
  function add(source: Node, names: string[] = []) {
    const specifier = source.type === 'Literal' ? source.value : undefined;
    if (typeof specifier !== 'string') {
      computed = true;
      return;
    }
    checkAuthorImport(specifier, names);
    imports.add(specifier);
  }
  simple(program, {
    ImportDeclaration(node) {
      add(
        node.source,
        node.specifiers.flatMap((item) => {
          if (item.type === 'ImportNamespaceSpecifier') return [];
          if (item.type === 'ImportDefaultSpecifier') return ['default'];
          return [
            item.imported.type === 'Identifier' ? item.imported.name : String(item.imported.value),
          ];
        }),
      );
    },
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
      add(node.source);
    },
    CallExpression(node) {
      if (node.callee.type === 'Identifier' && node.callee.name === 'require' && node.arguments[0])
        add(node.arguments[0]);
    },
  });
  return { program, imports, computed };
}

// Inspect literal definitions only. Never evaluate the module, getters or arbitrary calls.
export function staticManifest(program: Program, name: string) {
  const bindings = new Map<string, Node>();
  let definition: Node | undefined;
  let forwarded = false;
  for (const statement of program.body) {
    const decl = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
    if (decl?.type === 'VariableDeclaration') {
      for (const { id, init } of decl.declarations) {
        if (id.type !== 'Identifier' || !init) continue;
        bindings.set(id.name, init);
        if (statement.type === 'ExportNamedDeclaration' && id.name === name) definition = init;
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
  function resolve(node: Node | undefined): Node | undefined {
    const seen = new Set<Node>();
    while (node?.type === 'Identifier') {
      if (seen.has(node)) return;
      seen.add(node);
      node = bindings.get(node.name);
    }
    return node;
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
  if (plugin?.type === 'CallExpression') {
    const call = plugin;
    if (
      call.callee.type === 'Identifier' &&
      ['defineChannel', 'defineExtension'].includes(call.callee.name)
    )
      plugin = resolve(call.arguments[0]);
  }
  if (plugin?.type === 'Literal') throw new Error('Expected a plugin definition');
  const properties = fields(plugin);
  if (!properties) return;
  if (!properties.has('create') || resolve(properties.get('create'))?.type === 'Literal')
    throw new Error('Missing plugin factory: create');
  const manifest = properties.get('manifest');
  if (!manifest) throw new Error('Missing plugin manifest');
  return literal(manifest, 0);
}
