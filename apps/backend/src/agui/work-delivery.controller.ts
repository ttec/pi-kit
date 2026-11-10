import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  HttpCode,
  NotFoundException,
  Post,
  Req,
  Res,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { BaseEvent } from '@ag-ui/core';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  DeliveryResultSchema,
  GetDeliveryStatusParamsSchema,
  GetDeliveryStatusResultSchema,
  WorkDeliveryConfirmRequestSchema,
  WorkDeliveryConfirmationSchema,
  WorkDeliveryRetrySchema,
  WorkDeliveryPeerRequestSchema,
  WorkDeliveryPeerReplySchema,
  WorkDeliveryRunSchema,
  WorkDeliveryStreamEventSchema,
  type GetDeliveryStatusResult,
  type WorkDeliveryRun,
  type WorkDeliveryPeerRequest,
} from '@pi-kit/protocol';
import type { Request, Response } from 'express';
import { ReplaySubject } from 'rxjs';
import { ZodError, type z } from 'zod';
import { authenticatedRequest } from '../app/authenticated-request';
import { Fails, Remote, Responds, Streams } from '../contract';
import {
  parseWorkIntake,
  WorkDeliveryRejected,
  type ReceiverScope,
  type WorkGuard,
} from '../db/work-deliveries.schema';
import { HistoryAccessService } from '../peers/history-access.service';
import { AguiService } from './agui.service';
import { WorkDeliveryConfirmations } from './work-delivery-confirmations';
import { WorkDeliveryHost } from './work-delivery-host';
import { WorkPeerDelivery } from './work-peer-delivery';
import { WorkDeliveryService } from './work-delivery.service';

@ApiTags('work delivery')
@Controller('work-delivery')
export class WorkDeliveryController {
  constructor(
    private readonly host: WorkDeliveryHost,
    private readonly delivery: WorkDeliveryService,
    private readonly agui: AguiService,
    private readonly access: HistoryAccessService,
    private readonly confirmations: WorkDeliveryConfirmations,
    private readonly peerDelivery: WorkPeerDelivery,
  ) {}

  @Post('run')
  @Remote()
  @ApiOperation({ summary: 'Submit a durable work composer message and observe the existing run stream' })
  @Streams(WorkDeliveryStreamEventSchema, 'The ordinary CopilotKit AG-UI run stream.', 'text/event-stream')
  @Fails({
    403: 'The caller does not have work delivery access.',
    404: 'The thread is unavailable.',
    409: 'Read the original request status.',
    503: 'Work delivery is unavailable.',
  })
  async run(
    @Req() request: Request,
    @Res() response: Response,
    @Body({ schema: WorkDeliveryRunSchema }) body: WorkDeliveryRun,
  ): Promise<void> {
    const { actor, signal, assertAccess } = this.authority(request, body.intake.threadRef);
    this.requireAvailable();
    let intake;
    try {
      intake = parseWorkIntake(body.intake);
    } catch {
      throw new BadRequestException('The work message could not be validated.');
    }
    let stream: globalThis.Response;
    try {
      stream = await this.agui.openTrackedRun(body, signal, (agent) => {
        this.host.assertAvailable();
        const result = this.delivery.receiveAndQueue(intake, { actor, assertAccess });
        if (result.kind === 'observed')
          throw new ConflictException('This request already has a delivery record. Read its status.');
        const events = new ReplaySubject<BaseEvent>(16);
        this.agui.observeTrackedRun(intake.requestId, body.runId, agent, events, signal, body.presentation);
        this.host.wake();
        return events.asObservable();
      });
    } catch (error) {
      throw this.problem(error);
    }
    response.status(stream.status);
    stream.headers.forEach((value, name) => response.setHeader(name, value));
    if (!stream.body) {
      response.end();
      return;
    }
    response.flushHeaders();
    Readable.fromWeb(stream.body as unknown as WebReadableStream).pipe(response);
  }

  @Post('status')
  @Remote()
  @HttpCode(200)
  @ApiOperation({ summary: 'Read the exact original work delivery status' })
  @Responds(GetDeliveryStatusResultSchema)
  @Fails({
    403: 'The caller does not have work delivery access.',
    404: 'The thread is unavailable.',
    503: 'The work delivery status cannot be proved.',
  })
  status(
    @Req() request: Request,
    @Body({ schema: GetDeliveryStatusParamsSchema }) body: z.output<typeof GetDeliveryStatusParamsSchema>,
  ): GetDeliveryStatusResult {
    const { actor, assertAccess } = this.authority(request, body.threadRef);
    this.requireAvailable();
    try {
      return this.delivery.statusForCaller({ actor, ...body }, assertAccess);
    } catch (error) {
      throw this.problem(error);
    }
  }

  @Post('confirmation')
  @HttpCode(200)
  @Remote()
  @ApiOperation({ summary: 'Confirm one explicitly requested retry after proven non-delivery' })
  @Responds(WorkDeliveryConfirmationSchema)
  @Fails({
    403: 'Work delivery access denied.',
    404: 'The thread is unavailable.',
    409: 'Retry is no longer supported by this receipt.',
    503: 'Work delivery is unavailable.',
  })
  confirm(
    @Req() request: Request,
    @Body({ schema: WorkDeliveryConfirmRequestSchema }) body: z.output<typeof WorkDeliveryConfirmRequestSchema>,
  ) {
    const { actor, assertAccess } = this.authority(request, body.threadRef);
    this.requireAvailable();
    try {
      return this.confirmations.issue(
        { actor, requestId: body.requestId, threadRef: body.threadRef },
        body.expectedDeliveryRevision,
        assertAccess,
      );
    } catch (error) {
      throw this.problem(error);
    }
  }

  @Post('retry')
  @HttpCode(200)
  @Remote()
  @ApiOperation({ summary: 'Apply one workbench-confirmed retry to the original request' })
  @Responds(DeliveryResultSchema)
  @Fails({
    403: 'Work delivery access denied.',
    404: 'The thread is unavailable.',
    409: 'The confirmation is no longer usable.',
    503: 'Work delivery is unavailable.',
  })
  async retry(
    @Req() request: Request,
    @Body({ schema: WorkDeliveryRetrySchema }) body: z.output<typeof WorkDeliveryRetrySchema>,
  ) {
    const { actor, assertAccess } = this.authority(request, body.threadRef);
    this.requireAvailable();
    try {
      return (await this.confirmations.retry({ ...body, callerId: actor }, assertAccess)).delivery;
    } catch (error) {
      throw this.problem(error);
    }
  }

  @Post('peer')
  @HttpCode(200)
  @Remote()
  @ApiOperation({ summary: 'Execute a bounded and signed work operation from an authorized reciprocal host' })
  @Responds(WorkDeliveryPeerReplySchema)
  @Fails({
    403: 'Host work permission denied.',
    404: 'The work target is unavailable.',
    409: 'Work identity conflict.',
    503: 'The original outcome is unverified.',
  })
  async peer(@Req() request: Request, @Body({ schema: WorkDeliveryPeerRequestSchema }) body: WorkDeliveryPeerRequest) {
    try {
      return await this.peerDelivery.receive(request, body);
    } catch (error) {
      throw this.problem(error);
    }
  }

  private authority(request: Request, target: ReceiverScope['threadRef']) {
    const requestContext = authenticatedRequest(request);
    if (requestContext.identity.kind === 'unverified')
      throw new ForbiddenException('This work delivery endpoint requires authenticated workbench access.');
    const principal = this.access.forRequest(request);
    const { principalId } = principal.authorize();
    if (!this.host.ownsTarget(target)) throw new NotFoundException('The work chat is unavailable.');
    const actor = createHash('sha256')
      .update('pi-kit:work-actor:v1\n' + principalId)
      .digest('hex');
    const assertAccess: WorkGuard<ReceiverScope> = (scope) => {
      const current = principal.authorize();
      if (
        current.principalId !== principalId ||
        scope.actor !== actor ||
        scope.threadRef.instanceId !== target.instanceId ||
        scope.threadRef.threadId !== target.threadId ||
        !this.host.ownsTarget(target)
      )
        throw new ForbiddenException('The work chat access changed.');
      return true;
    };
    return { actor, signal: requestContext.signal, assertAccess };
  }

  private requireAvailable(): void {
    try {
      this.host.assertAvailable();
    } catch (error) {
      throw this.problem(error);
    }
  }

  private problem(error: unknown): Error {
    if (error instanceof ConflictException || error instanceof ForbiddenException || error instanceof NotFoundException)
      return error;
    if (error instanceof ZodError) return new BadRequestException('The work message could not be validated.');
    if (error instanceof WorkDeliveryRejected && error.code === 'ID_CONFLICT')
      return new ConflictException('The request identity is already in use. Read the original delivery status.');
    if (
      error instanceof WorkDeliveryRejected &&
      ['REVISION_CONFLICT', 'UNCONFIRMED_RETRY', 'UNSAFE_ATTEMPT'].includes(error.code)
    )
      return new ConflictException('The retry is unavailable. Read the original delivery status.');
    return new ServiceUnavailableException('The work delivery outcome could not be confirmed.');
  }
}
