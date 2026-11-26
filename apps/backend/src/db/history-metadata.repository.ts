import { randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { DatabaseService } from './database.service';

@Injectable()
export class HistoryMetadataRepository {
  constructor(private readonly database: DatabaseService) {}

  async generation(threadId: string): Promise<number> {
    const row = (await this.database.db
      .prepare('SELECT generation FROM history_navigation WHERE thread_id = ?')
      .get(threadId)) as { generation: number } | undefined;
    return row?.generation ?? 0;
  }

  async bumpGeneration(threadId: string): Promise<void> {
    await this.database.durable(async () => {
      await this.database.db
        .prepare(
          `
        INSERT INTO history_navigation (thread_id, generation) VALUES (?, 1)
        ON CONFLICT (thread_id) DO UPDATE SET generation = generation + 1
      `,
        )
        .run(threadId);
    });
  }

  async cursorSigningKey(): Promise<Buffer> {
    const select = this.database.db.prepare('SELECT signing_key FROM history_cursor_key WHERE singleton = 1');
    const existing = (await select.get()) as { signing_key: Buffer } | undefined;
    if (existing) return existing.signing_key;
    return await this.database.durable(async () => {
      await this.database.db
        .prepare('INSERT OR IGNORE INTO history_cursor_key (singleton, signing_key) VALUES (1, ?)')
        .run(randomBytes(32));
      return ((await select.get()) as { signing_key: Buffer }).signing_key;
    });
  }
}
