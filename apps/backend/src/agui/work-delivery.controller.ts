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
  GetDeliveryStatusParamsSchema,
  GetDeliveryStatusResultSchema,
  WorkDeliveryRunSchema,
  WorkDeliveryStreamEventSchema,
  type GetDeliveryStatusResult,
  type WorkDeliveryRun,
} from '@pi-kit/protocol';
import type { Request, Response } from 'express';
import { ReplaySubject } from 'rxjs';
import { ZodError, type z } from 'zod';
import { authenticatedRequest } from '../app/authenticated-request';
import { Fails, Responds, Streams } from '../contract';
import {
  parseWorkIntake,
  WorkDeliveryRejected,
  type ReceiverScope,
  type WorkGuard,
} from '../db/work-deliveries.schema';
import { HistoryAccessService } from '../peers/history-access.service';
import { AguiService } from './agui.service';
import { WorkDeliveryHost } from './work-delivery-host';
import { WorkDeliveryService } from './work-delivery.service';

@ApiTags('work delivery')
@Controller('work-delivery')
export class WorkDeliveryController {
  constructor(
    private readonly host: WorkDeliveryHost,
    private readonly delivery: WorkDeliveryService,
    private readonly agui: AguiService,
    private readonly access: HistoryAccessService,
  ) {}

  @Post('run')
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
        this.agui.observeTrackedRun(intake.requestId, body.runId, agent, events, signal);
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

  private authority(request: Request, target: ReceiverScope['threadRef']) {
    const requestContext = authenticatedRequest(request);
    if (requestContext.identity.kind !== 'owner')
      throw new ForbiddenException('This work delivery endpoint requires the owning desktop.');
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
    if (error instanceof ConflictException || error instanceof ForbiddenException) return error;
    if (error instanceof ZodError) return new BadRequestException('The work message could not be validated.');
    if (error instanceof WorkDeliveryRejected && error.code === 'ID_CONFLICT')
      return new ConflictException('The request identity is already in use. Read the original delivery status.');
    return new ServiceUnavailableException('The work delivery outcome could not be confirmed.');
  }
}
