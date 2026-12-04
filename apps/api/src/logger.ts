import { LoggerModule } from 'nestjs-pino';
import { redactRequest } from './common/redact.js';
import { loadEnv } from './config.js';

const env = loadEnv();

export const AppLoggerModule = LoggerModule.forRoot({
  pinoHttp: {
    level: env.LOG_LEVEL,
    // Never log credentials or session cookies.
    redact: ['req.headers.authorization', 'req.headers.cookie', 'res.headers["set-cookie"]'],
    serializers: {
      // Receives pino's serialized request; strip sign-in tokens and OAuth codes from the URL.
      req: redactRequest,
    },
    transport: env.NODE_ENV === 'development' ? { target: 'pino-pretty', options: { singleLine: true } } : undefined,
  },
});
