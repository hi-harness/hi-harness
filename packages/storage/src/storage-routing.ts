import { AsyncLocalStorage } from 'node:async_hooks';
import type { StorageService } from './api.js';

interface StorageRoute<Service> {
  readonly storage: Service;
  active: number;
}

/** A stable service facade, including nested handles retained by Runtime services. */
export class StorageRouter<Service extends StorageService> {
  readonly service: Service;
  readonly #route = new AsyncLocalStorage<StorageRoute<Service>>();
  #paused: ReturnType<typeof storageSignal> | undefined;
  #idle: ReturnType<typeof storageSignal> | undefined;
  #active = 0;
  #unavailable = false;

  constructor(private current: Service) {
    this.service = this.#facade([]) as Service;
  }

  select(storage: Service): void {
    this.current = storage;
  }

  stop(): Promise<void> {
    this.#unavailable = true;
    return this.#active === 0 ? Promise.resolve() : (this.#idle ??= storageSignal()).promise;
  }

  async pause<T>(work: () => Promise<T>): Promise<T> {
    if (this.#paused || this.#unavailable) throw new Error('storage_route_unavailable');
    const paused = storageSignal();
    this.#paused = paused;
    try {
      if (this.#active) {
        this.#idle = storageSignal();
        await this.#idle.promise;
      }
      return await work();
    } finally {
      this.#idle = undefined;
      this.#paused = undefined;
      paused.resolve();
    }
  }

  #currentRoute(): StorageRoute<Service> | undefined {
    const route = this.#route.getStore();
    return route?.active ? route : undefined;
  }

  async #run<T>(operation: (storage: Service) => T): Promise<T> {
    let route = this.#currentRoute();
    if (!route) {
      while (this.#paused) await this.#paused.promise;
      if (this.#unavailable) throw new Error('storage_route_unavailable');
      route = { storage: this.current, active: 0 };
    }
    route.active++;
    this.#active++;
    try {
      return await this.#route.run(route, () => operation(route.storage));
    } finally {
      route.active--;
      this.#active--;
      if (!this.#active) this.#idle?.resolve();
    }
  }

  #facade(path: readonly PropertyKey[]): object {
    const nodes = new Map<PropertyKey, object>();
    const read = () => atPath(this.#currentRoute()?.storage ?? this.current, path);
    return new Proxy(
      {},
      {
        get: (_target, key) => {
          const parent = read();
          const value = parent && Reflect.get(parent, key);
          if (typeof value !== 'function' && (!value || typeof value !== 'object')) return value;
          let node = nodes.get(key);
          if (!node) {
            if (typeof value === 'function') {
              const invoke = (storage: Service, args: unknown[]) => {
                const receiver = atPath(storage, path);
                const method = receiver && Reflect.get(receiver, key);
                if (typeof method !== 'function')
                  throw new Error('storage_route_method_unavailable');
                return Reflect.apply(method, receiver, args);
              };
              // The Goal version getter is the synchronous read on the SQLite service.
              node =
                path.length === 1 && path[0] === 'goals' && key === 'versions'
                  ? (...args: unknown[]) => {
                      const route = this.#currentRoute();
                      if (!route && this.#unavailable) throw new Error('storage_route_unavailable');
                      return invoke(route?.storage ?? this.current, args);
                    }
                  : (...args: unknown[]) => this.#run((storage) => invoke(storage, args));
            } else {
              node = this.#facade([...path, key]);
            }
            nodes.set(key, node);
          }
          return node;
        },
        ownKeys: () => Reflect.ownKeys(read() ?? {}),
        getOwnPropertyDescriptor: (_target, key) => {
          const descriptor = Reflect.getOwnPropertyDescriptor(read() ?? {}, key);
          return descriptor && { ...descriptor, configurable: true };
        },
        has: (_target, key) => Reflect.has(read() ?? {}, key),
      },
    );
  }
}

function storageSignal() {
  let resolve!: () => void;
  const promise = new Promise<void>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

function atPath(value: object, path: readonly PropertyKey[]): object | undefined {
  let current: unknown = value;
  for (const key of path) {
    if (!current || typeof current !== 'object') return undefined;
    current = Reflect.get(current, key);
  }
  return current && typeof current === 'object' ? current : undefined;
}
