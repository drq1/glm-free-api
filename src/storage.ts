/**
 * 存储适配层 - 支持内存模式和 Cloudflare KV 模式
 * 通过环境变量切换：USE_MEMORY_STORAGE=1 使用内存存储
 */

export interface Storage {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
  list(prefix?: string): Promise<{ keys: { name: string }[] }>;
}

class MemoryStorage implements Storage {
  private store = new Map<string, string>();

  async get(key: string): Promise<string | null> {
    return this.store.get(key) ?? null;
  }

  async put(key: string, value: string): Promise<void> {
    this.store.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }

  async list(prefix?: string): Promise<{ keys: { name: string }[] }> {
    const keys: { name: string }[] = [];
    for (const key of this.store.keys()) {
      if (!prefix || key.startsWith(prefix)) {
        keys.push({ name: key });
      }
    }
    return { keys };
  }
}

class KVStorage implements Storage {
  constructor(private kv: KVNamespace) {}

  async get(key: string): Promise<string | null> {
    return await this.kv.get(key);
  }

  async put(key: string, value: string): Promise<void> {
    await this.kv.put(key, value);
  }

  async delete(key: string): Promise<void> {
    await this.kv.delete(key);
  }

  async list(prefix?: string): Promise<{ keys: { name: string }[] }> {
    return await this.kv.list({ prefix });
  }
}

export function createStorage(env?: any): Storage {
  if (env?.GLM_TOKENS && typeof env.GLM_TOKENS.get === 'function') {
    return new KVStorage(env.GLM_TOKENS);
  }
  return new MemoryStorage();
}

export function createMemoryStorage(): Storage {
  return new MemoryStorage();
}
