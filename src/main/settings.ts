import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';
import type { z } from 'zod';
import { DEFAULT_SIM_SETTINGS, SimSettingsSchema, type SimSettings } from '../shared/ipc';

type ObjectSchema<T> = z.ZodType<T> & { partial(): z.ZodType<Partial<T>> };

/** JSON settings persisted in userData. Invalid or missing files fall back to defaults. */
export class SettingsStore<T extends object = SimSettings> {
  private value: T;

  constructor(
    private readonly path: string,
    private readonly schema: ObjectSchema<T> = SimSettingsSchema as unknown as ObjectSchema<T>,
    private readonly defaults: T = DEFAULT_SIM_SETTINGS as unknown as T,
  ) {
    this.value = this.load();
  }

  get(): T {
    return structuredClone(this.value);
  }

  update(patch: unknown): T {
    const partial = this.schema.partial().parse(patch);
    const next = this.schema.parse({ ...this.value, ...stripUndefined(partial) });
    this.value = next;
    this.save();
    return this.get();
  }

  private load(): T {
    try {
      const raw: unknown = JSON.parse(readFileSync(this.path, 'utf8'));
      const parsed = this.schema.partial().safeParse(raw);
      if (parsed.success)
        return this.schema.parse({ ...this.defaults, ...stripUndefined(parsed.data as object) });
    } catch {
      /* first run or unreadable: defaults */
    }
    return structuredClone(this.defaults);
  }

  private save(): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.value, null, 2));
    renameSync(tmp, this.path);
  }
}

function stripUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}
