import { Body, Controller, Headers, HttpCode, Param, Post } from '@nestjs/common';
import {
  ArrayMaxSize,
  IsArray,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
} from 'class-validator';
import { RunnerCredentialsService, type StepSecrets } from './runner-credentials.service.js';

class InstallationTokenDto {
  @IsString()
  @Matches(/^[0-9]{1,20}$/)
  installationId!: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(1)
  @IsInt({ each: true })
  repositoryIds?: number[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(1)
  @IsString({ each: true })
  @MaxLength(100, { each: true })
  repositoryNames?: string[];

  @IsOptional()
  @IsObject()
  permissions?: Record<string, string>;
}

/**
 * Step-scoped credentials for the runner supervisor. Authenticated with
 * the step credential the orchestrator put in the step's job
 * (`Authorization: Bearer mcs1....`), valid only while that step is
 * pending or running.
 *
 *   POST /v1/runner/steps/:stepId/credentials
 *     → the step's LLM provider keys, tracker / error-tracker tokens and
 *       (GitHub Actions profile) runner token, decrypted.
 *   POST /v1/runner/steps/:stepId/installation-token
 *     → a GitHub installation token for the project's connected
 *       repository, with explicit, bounded permissions.
 */
@Controller('v1/runner/steps')
export class RunnerCredentialsController {
  constructor(private readonly svc: RunnerCredentialsService) {}

  @Post(':stepId/credentials')
  @HttpCode(200)
  async credentials(
    @Headers('authorization') authHeader: string | undefined,
    @Param('stepId') stepId: string,
  ): Promise<StepSecrets> {
    const claims = await this.svc.authorize(authHeader, stepId);
    return this.svc.stepSecrets(claims);
  }

  @Post(':stepId/installation-token')
  @HttpCode(200)
  async installationToken(
    @Headers('authorization') authHeader: string | undefined,
    @Param('stepId') stepId: string,
    @Body() body: InstallationTokenDto,
  ): Promise<{ token: string }> {
    const claims = await this.svc.authorize(authHeader, stepId);
    return this.svc.installationToken(claims, body);
  }
}
