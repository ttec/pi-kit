import { Body, ConflictException, Controller, Get, HttpCode, Inject, Param, Post } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  type QueueSnapshot,
  type TrackedQueueEdit,
  QueueSnapshotSchema,
  QueueTargetSchema,
  TrackedQueueEditSchema,
} from '@pi-kit/protocol';
import type { z } from 'zod';
import { WorkDeliveryService } from '../agui/work-delivery.service';
import { Fails, Responds, ThreadIdParam, Remote } from '../contract';
import { WorkDeliveryRejected } from '../db/work-deliveries.schema';
import { PiSessionService, QueueStaleError } from '../pi/pi-session.service';

const STALE = 'The queue changed since the client read it: the message is no longer where it was.';
const TRACKED_CONFLICT = 'The queue changed or the requested messages can no longer be safely edited.';

/**
 * The queue of messages that wait for the running turn. Queuing itself is a run request (`streamingBehavior`);
 * these endpoints read and edit pi's queue. Tracked edits require the exact live object and register authority.
 * Every answer is pi's queue after the action, read back from the session.
 * A thread whose session is not open has an empty queue: nothing can be waiting in a session that is not running.
 */
@ApiTags('session')
@ThreadIdParam()
@Controller()
export class QueueController {
  constructor(
    @Inject(PiSessionService) private readonly sessions: PiSessionService,
    @Inject(WorkDeliveryService) private readonly workDelivery: WorkDeliveryService,
  ) {}

  @Remote()
  @Get('threads/:id/queue')
  @ApiOperation({
    summary: 'Get the message queue',
    description:
      'Returns the messages that wait for the running turn: steering messages first, then follow-ups. A thread that is not running has an empty queue.',
  })
  @Responds(QueueSnapshotSchema)
  queue(@Param('id') id: string): QueueSnapshot {
    return this.sessions.queue(id);
  }

  /** Steer now: a follow-up moves to the steering queue (after the others waiting there). */
  @Remote()
  @Post('threads/:id/queue/promote')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Steer with a queued message',
    description: 'Moves a follow-up to the steering queue, after the others waiting there, and answers with the queue.',
  })
  @Responds(QueueSnapshotSchema)
  @Fails({ 409: STALE })
  async promote(
    @Param('id') id: string,
    @Body({ schema: QueueTargetSchema }) body: z.infer<typeof QueueTargetSchema>,
  ): Promise<QueueSnapshot> {
    return await this.guard(async () => await this.sessions.promoteQueued(id, body));
  }

  @Remote()
  @Post('threads/:id/queue/remove')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Remove a queued message',
    description: 'Removes one message from the queue, and answers with the queue.',
  })
  @Responds(QueueSnapshotSchema)
  @Fails({ 409: STALE })
  async remove(
    @Param('id') id: string,
    @Body({ schema: QueueTargetSchema }) body: z.infer<typeof QueueTargetSchema>,
  ): Promise<QueueSnapshot> {
    return await this.guard(async () => await this.sessions.removeQueued(id, body));
  }

  /** Every queued text in one message, joined by blank lines, in delivery order. */
  @Remote()
  @Post('threads/:id/queue/merge')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Merge the queued messages',
    description:
      'Joins every queued text into one message, separated by blank lines in delivery order, and answers with the queue.',
  })
  @Responds(QueueSnapshotSchema)
  async merge(@Param('id') id: string): Promise<QueueSnapshot> {
    return await this.guard(async () => await this.sessions.mergeQueued(id));
  }

  @Remote()
  @Post('threads/:id/queue/clear')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Clear the message queue',
    description: 'Drops every queued message, and answers with the empty queue.',
  })
  @Responds(QueueSnapshotSchema)
  async clear(@Param('id') id: string): Promise<QueueSnapshot> {
    return await this.guard(async () => await this.sessions.clearQueued(id));
  }

  @Remote()
  @Post('threads/:id/queue/tracked')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Edit tracked queue entries',
    description:
      'Requires the exact current queue entry and revision. Replace and merge durably supersede the excluded entries.',
  })
  @Responds(QueueSnapshotSchema)
  @Fails({ 409: TRACKED_CONFLICT })
  async trackedEdit(
    @Param('id') id: string,
    @Body({ schema: TrackedQueueEditSchema }) change: TrackedQueueEdit,
  ): Promise<QueueSnapshot> {
    try {
      return await this.sessions.editTrackedQueue(id, change, this.workDelivery.queueEditor());
    } catch (error) {
      if (error instanceof QueueStaleError || error instanceof WorkDeliveryRejected)
        throw new ConflictException(TRACKED_CONFLICT);
      throw error;
    }
  }

  private async guard<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (error instanceof QueueStaleError) throw new ConflictException(error.message);
      throw error;
    }
  }
}
