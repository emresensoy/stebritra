import { Global, Module } from '@nestjs/common';
import { ENV, loadEnv } from './config.js';

/** Provides the parsed environment under the `ENV` token, so tests can override it. */
@Global()
@Module({ providers: [{ provide: ENV, useFactory: () => loadEnv() }], exports: [ENV] })
export class ConfigModule {}
