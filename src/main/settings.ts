import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';
import { DEFAULT_SIM_SETTINGS, SimSettingsSchema, type SimSettings } from '../shared/ipc';

/** JSON settings persisted in userData. Invalid or missing files fall back to defaults. */
export class SettingsStore {
  private value: SimSettings;

  constructor(private readonly path: string) {
    this.value = this.load();
  }

  get(): SimSettings {
    return { ...this.value };
  }

  update(patch: unknown): SimSettings {
    const partial = SimSettingsSchema.partial().parse(patch);
    const next = SimSettingsSchema.parse({ ...this.value, ...stripUndefined(partial) });
    this.value = next;
    this.save();
    return this.get();
  }

  private load(): SimSettings {
    try {
      const raw: unknown = JSON.parse(readFileSync(this.path, 'utf8'));
      const parsed = SimSettingsSchema.partial().safeParse(raw);
      if (parsed.success)
        return SimSettingsSchema.parse({ ...DEFAULT_SIM_SETTINGS, ...stripUndefined(parsed.data) });
    } catch {
      /* first run or unreadable: defaults */
    }
    return { ...DEFAULT_SIM_SETTINGS };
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
