import { Module } from '@nestjs/common';
import { RunController } from './run.controller.js';
import { RunService } from './run.service.js';
import { TimelineSseController } from './timeline-sse.controller.js';
import { LiveController } from './live.controller.js';
import { LiveService } from './live.service.js';
import { RunEfficiencyController } from './run-efficiency.controller.js';
import { StepActivityService } from './step-activity.service.js';

@Module({
  controllers: [RunController, RunEfficiencyController, TimelineSseController, LiveController],
  providers: [RunService, LiveService, StepActivityService],
  exports: [RunService],
})
export class RunModule {}
