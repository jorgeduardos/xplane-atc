import { appendFile, mkdirSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Plain-text AI session log in userData/logs/ai-YYYY-MM-DD.log: tool calls,
 * refusals, errors, transcripts and what the model was given each turn, so a
 * flight can be diagnosed afterwards. Local only; holds no API key (secrets
 * never reach these lines).
 */
export class SessionLog {
  constructor(private readonly dir: string) {
    mkdirSync(dir, { recursive: true });
  }

  write(kind: string, line: string): void {
    const now = new Date();
    const day = now.toISOString().slice(0, 10);
    const text = `${now.toISOString()} ${kind} ${line.replace(/\s*\n\s*/g, ' ')}\n`;
    appendFile(join(this.dir, `ai-${day}.log`), text, () => {});
  }
}
