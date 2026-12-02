import { Module } from '@nestjs/common';
import { ApprovalController } from './approval.controller.js';
import { ApprovalService } from './approval.service.js';
import { IntentInboxController } from './intent-inbox.controller.js';
import { IntentInboxService } from './intent-inbox.service.js';

@Module({
  controllers: [ApprovalController, IntentInboxController],
  providers: [ApprovalService, IntentInboxService],
  exports: [ApprovalService],
})
export class ApprovalModule {}
