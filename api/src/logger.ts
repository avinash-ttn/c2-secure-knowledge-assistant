import { pino } from 'pino';
import { config } from './config.js';

/**
 * Structured JSON logger. Any field that could hold a secret is redacted as a
 * second line of defence; the code itself never passes raw keys to the logger.
 */
// Logs go to stderr so the MCP stdio transport can own stdout.
export const logger = pino(
  {
    level: config.LOG_LEVEL,
    redact: {
      paths: [
        'apiKey',
        'key',
        'headers.authorization',
        'headers["x-api-key"]',
        'req.headers.authorization',
        'req.headers["x-api-key"]',
      ],
      censor: '[redacted]',
    },
  },
  pino.destination(2),
);
