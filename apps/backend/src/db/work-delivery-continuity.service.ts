import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { Injectable, type BeforeApplicationShutdown } from '@nestjs/common';
import type Database from 'better-sqlite3-multiple-ciphers';
import { DatabaseService } from './database.service';
import { WorkDeliveryRejected, workJson } from './work-deliveries.schema';

import {
  fileIdentity,
  openWorkWitness,
  workWitnessSchema,
  workEnrollmentSchema,
  type WorkWitness,
} from './work-delivery-witness';
export { type WorkWitness } from './work-delivery-witness';

/** Deliberately separate non-secret storage: receipt backups must not roll back this witness. */
@Injectable()
export class WorkDeliveryContinuityService implements BeforeApplicationShutdown {
  readonly scope: string;
  readonly path: string;
  private witness?: Database.Database;
  private identity?: string;
  private readonly receiptIdentity?: string;
  private quarantined = false;

  constructor(private readonly database: DatabaseService) {
    let scope = resolve(dirname(database.path));
    try {
      scope = realpathSync(scope);
      this.receiptIdentity = fileIdentity(database.path);
    } catch {
      // An unprovable delivery store must not prevent unrelated legacy application boot.
      this.quarantined = true;
    }
    this.scope = scope;
    this.path = `${this.scope}.work-delivery-witness.sqlite`;
  }

  /** Caller owns the same main IMMEDIATE transaction, including reads that can assert absence. */
  assert(connection: Database.Database): WorkWitness {
    if (connection !== this.database.db || !connection.inTransaction)
      throw new Error('Continuity requires the owning transaction.');
    try {
      if (this.quarantined || fileIdentity(this.database.path) !== this.receiptIdentity)
        throw new Error('Receipt identity changed.');
      const witness = this.openExisting();
      const local = connection.prepare('SELECT record_json FROM work_delivery_continuity WHERE singleton = 1').get() as
        { record_json: string } | undefined;
      const external = witness.prepare('SELECT record_json FROM continuity WHERE singleton = 1').get() as
        { record_json: string } | undefined;
      if (!local || !external) throw new Error('Missing enrollment.');
      const expected = workWitnessSchema.parse(JSON.parse(local.record_json));
      const enrollmentRow = connection
        .prepare('SELECT record_json FROM work_delivery_enrollment WHERE singleton = 1')
        .get() as { record_json: string } | undefined;
      if (!enrollmentRow) throw new Error('Missing enrollment authority.');
      const enrollment = workEnrollmentSchema.parse(JSON.parse(enrollmentRow.record_json));
      if (
        enrollment.state !== 'ready' ||
        enrollment.witness.scope !== expected.scope ||
        enrollment.witness.ownerInstanceId !== expected.ownerInstanceId ||
        enrollment.witness.registerId !== expected.registerId ||
        enrollment.witness.witnessId !== expected.witnessId
      )
        throw new Error('Enrollment identity mismatch.');
      const actual = workWitnessSchema.parse(JSON.parse(external.record_json));
      const owner = connection.prepare('SELECT instance_id FROM instance_identity WHERE singleton = 1').get() as
        { instance_id: string } | undefined;
      if (
        expected.scope !== this.scope ||
        expected.ownerInstanceId !== owner?.instance_id ||
        workJson(expected) !== workJson(actual)
      )
        throw new Error('Continuity mismatch.');
      return expected;
    } catch {
      this.quarantined = true;
      throw new WorkDeliveryRejected('REGISTER_UNAVAILABLE');
    }
  }

  /** External commit comes first. Main rollback after this method intentionally quarantines on the next check. */
  advance(connection: Database.Database): void {
    const current = this.assert(connection);
    const next = workWitnessSchema.parse({ ...current, revision: current.revision + 1, token: randomUUID() });
    const witness = this.openExisting();
    try {
      witness
        .transaction(() => {
          this.assert(connection);
          witness.prepare('UPDATE continuity SET record_json = ? WHERE singleton = 1').run(workJson(next));
        })
        .immediate();
      connection.prepare('UPDATE work_delivery_continuity SET record_json = ? WHERE singleton = 1').run(workJson(next));
    } catch {
      this.quarantined = true;
      throw new WorkDeliveryRejected('REGISTER_UNAVAILABLE');
    }
  }

  beforeApplicationShutdown(): void {
    this.quarantined = true;
    if (this.witness?.open) this.witness.close();
  }

  private openExisting(): Database.Database {
    const identity = fileIdentity(this.path);
    if (this.identity && identity !== this.identity) throw new Error('Witness identity changed.');
    if (!this.witness) {
      this.witness = openWorkWitness(this.path);
      this.identity = identity;
    }
    return this.witness;
  }
}
