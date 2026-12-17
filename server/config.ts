import path from 'node:path';
import { homedir } from 'node:os';
import { applicationHome } from './locations.js';
import type { AgentRole, ApprovalMode, PublicSettings } from '../shared/types.js';

export interface Config {
  baseUrl: string; apiKey: string; streaming: boolean; host: string; port: number; dataDir: string; workspaceRoot: string;
  models: Record<AgentRole, string>; approvalMode: ApprovalMode;
  promptFiles: Partial<Record<AgentRole,string>>;
  appHome?: string;
  limits: PublicSettings['limits']; contextLimits: Record<AgentRole, number>; maxOutputTokens: number;
  requestTimeoutMs: number;
}
export function normalizeProviderEndpoint(input:string):string {
  if(input.length>2048||input!==input.trim()||/[\x00-\x20\x7f\u2028\u2029\\?#]/.test(input))throw new Error('STARK_BASE_URL must be a bounded single-line URL without whitespace, query or fragment');
  if(!input)return '';
  const url=new URL(input);
  if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.search||url.hash)throw new Error('STARK_BASE_URL must be HTTP(S) without credentials, query or fragment');
  return input.replace(/\/+$/,'');
}
export function readConfig(env: NodeJS.ProcessEnv = process.env, baseDirectory = process.cwd()): Config {
  const positive = (key: string, fallback: number) => {
    const value = Number(env[key] ?? fallback);
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${key} must be a positive integer`);
    return value;
  };
  const baseUrl = normalizeProviderEndpoint(env.STARK_BASE_URL ?? '');
  if (baseUrl) {
    const url = new URL(baseUrl);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('STARK_BASE_URL must be an HTTP(S) API URL without credentials, query, or fragment');
  }
  const mode = env.APPROVAL_MODE ?? 'balanced';
  if (!['autonomous', 'balanced', 'review', 'ai'].includes(mode)) throw new Error('APPROVAL_MODE must be autonomous, balanced, review, or ai');
  const host = env.HOST ?? '127.0.0.1';
  if(!['127.0.0.1','localhost','::1'].includes(host))throw new Error('This local application must bind to a loopback address');
  const promptFiles: Partial<Record<AgentRole,string>> = {};
  const promptEnv: Record<AgentRole, readonly [string, string]> = {
    agent: ['AGENT_PROMPT_FILE', 'ARCHITECT_PROMPT_FILE'],
    subagent: ['SUBAGENT_PROMPT_FILE', 'CODER_PROMPT_FILE'],
  };
  for(const role of ['agent','subagent'] as const) {
    const [primaryKey, legacyKey] = promptEnv[role];
    const usedKey = env[primaryKey] !== undefined ? primaryKey : legacyKey;
    const file = env[usedKey]?.trim();
    if (!file) continue;
    if (file.length>4096 || file.includes('\0')) throw new Error(`${usedKey} is invalid`);
    promptFiles[role] = path.resolve(baseDirectory,file);
  }
  const agentModel = env.AGENT_MODEL ?? env.ARCHITECT_MODEL ?? 'gemini-3.5-pro';
  const subagentModel = env.SUBAGENT_MODEL ?? env.CODER_MODEL ?? agentModel;
  const agentContextLimit = env.AGENT_INPUT_TOKEN_LIMIT !== undefined
    ? positive('AGENT_INPUT_TOKEN_LIMIT', 128000)
    : positive('ARCHITECT_INPUT_TOKEN_LIMIT', 128000);
  const subagentContextLimit = env.SUBAGENT_INPUT_TOKEN_LIMIT !== undefined
    ? positive('SUBAGENT_INPUT_TOKEN_LIMIT', 128000)
    : positive('CODER_INPUT_TOKEN_LIMIT', agentContextLimit);
  return {
    baseUrl, apiKey: env.STARK_API_KEY ?? '', streaming: env.MODEL_STREAMING !== 'false', host,
    port: positive('PORT', 3000), dataDir: path.resolve(baseDirectory,env.HARNESS_DATA_DIR ?? applicationHome(baseDirectory)),
    appHome: env.HARNESS_HOME ?? applicationHome(baseDirectory),
    workspaceRoot: path.resolve(baseDirectory,env.HARNESS_WORKSPACE_ROOT || path.join(homedir(),'React Harness Projects')),
    models: { agent: agentModel, subagent: subagentModel },
    promptFiles,
    approvalMode: mode as ApprovalMode,
    limits: { requestsPerMinute: positive('REQUESTS_PER_MINUTE', 60), tokensPerMinute: positive('TOKENS_PER_MINUTE', 500000), tokensPerDay: positive('TOKENS_PER_DAY', 50000000) },
    contextLimits: { agent: agentContextLimit, subagent: subagentContextLimit },
    maxOutputTokens: positive('MODEL_MAX_OUTPUT_TOKENS', 16384),
    requestTimeoutMs: positive('MODEL_REQUEST_TIMEOUT_MS', 600_000),
  };
}
export function publicSettings(config: Config): PublicSettings {
  return { executionAvailable:true,limitSource:'application-budget',providerLimits:'unknown',configured: Boolean(config.baseUrl && config.apiKey), models: config.models, approvalMode: config.approvalMode, platform: process.platform, protocol: 'native-tools-v1', limits: config.limits, contextLimits: config.contextLimits };
}
