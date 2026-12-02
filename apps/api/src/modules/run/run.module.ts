import { Module } from '@nestjs/common';
import { RunController } from './run.controller.js';
import { RunService } from './run.service.js';
import { TimelineSseController } from './timeline-sse.controller.js';
import { LiveController } from './live.controller.js';
import { LiveService } from './live.service.js';

@Module({
  controllers: [RunController, TimelineSseController, LiveController],
  providers: [RunService, LiveService],
  exports: [RunService],
})
export class RunModule {}
