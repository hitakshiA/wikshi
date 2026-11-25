import pino from 'pino'

// Structured JSON logs to stdout. Never log email bodies or tokens.
export const log = pino({
  level: process.env.LOG_LEVEL ?? 'info',
  redact: ['*.token', '*.accessToken', '*.refreshToken', '*.password', 'headers.authorization', 'headers.cookie'],
  // secrets can ride in query strings (OAuth codes, the push token): never write them out
  serializers: {
    req: (req: { method?: string; url?: string; hostname?: string; remoteAddress?: string }) => ({
      method: req.method, url: req.url?.replace(/([?&](token|code|state|key)=)[^&]*/gi, '$1[redacted]'), host: req.hostname, remoteAddress: req.remoteAddress,
    }),
  },
})
