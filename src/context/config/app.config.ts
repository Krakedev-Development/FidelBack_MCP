import { plainToInstance } from "class-transformer";
import {
  IsEnum,
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  validateSync,
} from "class-validator";

export enum Environment {
  Development = "development",
  Production = "production",
  Test = "test",
}

export class EnvironmentVariables {
  @IsEnum(Environment)
  @IsOptional()
  NODE_ENV: Environment = Environment.Development;

  @IsNumber()
  @IsOptional()
  PORT: number = 4000;

  @IsString()
  DATABASE_URL: string;

  @IsString()
  JWT_SECRET: string;

  @IsString()
  @IsOptional()
  JWT_EXPIRES_IN: string = "8h";

  @IsString()
  @IsOptional()
  JWT_REFRESH_EXPIRES_IN: string = "7d";

  @IsString()
  @IsOptional()
  FRONTEND_URL: string = "http://localhost:3000";

  @IsString()
  @IsOptional()
  COOKIE_SAMESITE: string = "lax";

  @IsString()
  @IsOptional()
  COOKIE_PATH: string = "/";

  @IsString()
  @IsOptional()
  GEMINI_API_KEY?: string;

  @IsString()
  @IsOptional()
  OPENAI_API_KEY?: string;

  @IsIn(["openai", "gemini"])
  @IsOptional()
  LLM_DEFAULT_PROVIDER: "openai" | "gemini" = "openai";

  @IsString()
  @IsOptional()
  OPENAI_DEFAULT_MODEL: string = "gpt-4.1-mini";

  @IsString()
  @IsOptional()
  GEMINI_DEFAULT_MODEL: string = "gemini-flash-lite-latest";

  @IsString()
  @IsOptional()
  OPENAI_VECTOR_STORE_ID?: string;
}

export function validateConfig(config: Record<string, unknown>) {
  const validatedConfig = plainToInstance(EnvironmentVariables, config, {
    enableImplicitConversion: true,
  });

  const errors = validateSync(validatedConfig, {
    skipMissingProperties: false,
  });

  if (errors.length > 0) {
    throw new Error(`Config validation error: ${errors.toString()}`);
  }

  return validatedConfig;
}
