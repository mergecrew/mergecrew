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

class DeployDispatchDto {
  @IsString()
  @MaxLength(255)
  @Matches(/^[A-Za-z0-9._/-]+$/)
  branch!: string;

  @IsOptional()
  @IsString()
  @Matches(/^[0-9a-f]{40}$/)
  sha?: string;

  @IsString()
  @Matches(/^[A-Za-z0-9._:-]{1,128}$/)
  correlationId!: string;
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
 *   POST /v1/runner/steps/:stepId/deploy-dispatch
 *     → starts the project's GitHub Actions dev deploy workflow on one
 *       of its changeset branches.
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

  @Post(':stepId/deploy-dispatch')
  @HttpCode(200)
  async deployDispatch(
    @Headers('authorization') authHeader: string | undefined,
    @Param('stepId') stepId: string,
    @Body() body: DeployDispatchDto,
  ): Promise<{ correlationInputSent: boolean }> {
    const claims = await this.svc.authorize(authHeader, stepId);
    return this.svc.deployDispatch(claims, body);
  }
}
