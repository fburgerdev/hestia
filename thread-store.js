import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const isId = (id) => typeof id === 'string'
  && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id);
export const describe = ({ id, title, createdAt, updatedAt }) => ({ id, title, createdAt, updatedAt });

export function threadStore(directory) {
  async function save(thread) {
    const target = join(directory, `${thread.id}.json`);
    const temporary = join(directory, `${thread.id}.${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, JSON.stringify(thread, null, 2) + '\n', {
        flag: 'wx',
        mode: 0o600,
        flush: true,
      });
      await rename(temporary, target);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  async function get(id) {
    if (!isId(id)) return null;
    try {
      return JSON.parse(await readFile(join(directory, `${id}.json`), 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  return {
    init: () => mkdir(directory, { recursive: true, mode: 0o700 }),
    async create() {
      const now = new Date().toISOString();
      const thread = {
        version: 1,
        id: randomUUID(),
        title: 'Untitled thread',
        createdAt: now,
        updatedAt: now,
        messages: [],
      };
      await save(thread);
      return thread;
    },
    get,
    save,
    async list() {
      const entries = await readdir(directory, { withFileTypes: true });
      const threads = await Promise.all(entries
        .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
        .map((entry) => get(entry.name.slice(0, -5))));
      return threads.filter(Boolean).map(describe)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
    },
  };
}
