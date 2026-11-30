import { SandboxUnavailableReasonEnum } from './constants';
import z from 'zod';

export const SandboxUnavailableReasonSchema = z.enum(SandboxUnavailableReasonEnum);
export type SandboxUnavailableReason = z.infer<typeof SandboxUnavailableReasonSchema>;

export type ExecuteResult = {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  truncated?: boolean;
  durationMs?: number;
};
