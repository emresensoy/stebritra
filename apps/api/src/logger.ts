import { LoggerModule } from 'nestjs-pino';
import { loadEnv } from './config.js';
import { pinoHttpOptions } from './logging.js';

// Never log credentials, session cookies or URLs with tokens (see logging.ts).
export const AppLoggerModule = LoggerModule.forRoot({ pinoHttp: pinoHttpOptions(loadEnv()) });
