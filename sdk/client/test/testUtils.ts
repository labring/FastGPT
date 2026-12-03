export const parseJsonRecord = (raw: unknown): Record<string, unknown> => {
  const parsed: unknown = JSON.parse(typeof raw === 'string' ? raw : String(raw));
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Expected JSON object');
  }
  return parsed as Record<string, unknown>;
};
