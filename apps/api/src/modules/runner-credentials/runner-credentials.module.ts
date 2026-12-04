import { Module } from '@nestjs/common';
import { CommonModule } from '../../common/common.module.js';
import { RunnerCredentialsController } from './runner-credentials.controller.js';
import { RunnerCredentialsService } from './runner-credentials.service.js';

@Module({
  imports: [CommonModule],
  controllers: [RunnerCredentialsController],
  providers: [RunnerCredentialsService],
  exports: [RunnerCredentialsService],
})
export class RunnerCredentialsModule {}
