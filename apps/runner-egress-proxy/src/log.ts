/** One JSON object per line on stdout: the egress audit trail. */
export interface Logger {
  info: (fields: Record<string, unknown>, msg: string) => void;
  warn: (fields: Record<string, unknown>, msg: string) => void;
  error: (fields: Record<string, unknown>, msg: string) => void;
}

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 } as const;

export function jsonLogger(
  level: string | undefined = process.env.LOG_LEVEL,
  write: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
): Logger {
  const min = LEVELS[(level ?? 'info') as keyof typeof LEVELS] ?? LEVELS.info;
  const emit = (lvl: keyof typeof LEVELS) => (fields: Record<string, unknown>, msg: string) => {
    if (LEVELS[lvl] < min) return;
    write(
      JSON.stringify({
        level: lvl,
        time: new Date().toISOString(),
        service: 'runner-egress-proxy',
        ...fields,
        msg,
      }),
    );
  };
  return { info: emit('info'), warn: emit('warn'), error: emit('error') };
}
