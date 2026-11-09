import { DatabaseService } from './database.service';
import { VoiceHistoryRepository } from './voice-history.repository';
import { VoiceSessionWriteGuard } from './voice-session-write-guard';
import { WorkDeliveryContinuityService } from './work-delivery-continuity.service';
import { WorkDeliveriesRepository } from './work-deliveries.repository';

// Executed only by the process-crash spec in a scratch directory with synthetic inputs.
const [dataDir, boundary, raw] = process.argv.slice(2);
const database = new DatabaseService({ dataDir });
const continuity = new WorkDeliveryContinuityService(database);
const history = new VoiceHistoryRepository(database, new VoiceSessionWriteGuard(database, { now: () => Date.now() }));
const repository = new WorkDeliveriesRepository(database, history, continuity);
if (boundary === 'claim') {
  try {
    repository.claim(JSON.parse(raw).requestId, 1);
    process.exit(92);
  } catch {
    process.exit(93);
  }
}
database.db.function('terminate_delivery_test', () => process.exit(91));
if (boundary === 'beforeWitness')
  database.db.exec(
    'CREATE TEMP TRIGGER terminate_delivery BEFORE INSERT ON work_deliveries BEGIN SELECT terminate_delivery_test(); END',
  );
if (boundary === 'afterWitness')
  database.db.exec(
    'CREATE TEMP TRIGGER terminate_delivery AFTER UPDATE ON work_delivery_continuity BEGIN SELECT terminate_delivery_test(); END',
  );
repository.receive(JSON.parse(raw));
process.exit(92);
