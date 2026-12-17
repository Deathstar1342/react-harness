import type { ApprovalMode, Chat, ConnectionReport, Preferences, RoleModels } from '../shared/types';
import { id, request } from './api';

export const getPreferences = () => request<Preferences>('/preferences');
export const savePreferences = (patch: Partial<Preferences>) => request<Preferences>('/preferences', { method: 'PATCH', body: JSON.stringify(patch) });
export const saveChatApproval = (chatId: string, approvalMode: ApprovalMode) => request<Chat>(`/chats/${id(chatId)}`, { method: 'PATCH', body: JSON.stringify({ approvalMode }) });
export const saveChatPatch = (chatId: string, patch: { title?: string; approvalMode?: ApprovalMode; mode?: 'plan' | 'execute'; models?: Partial<RoleModels> }) =>
  request<Chat>(`/chats/${id(chatId)}`, { method: 'PATCH', body: JSON.stringify(patch) });
export const testConnection = (signal: AbortSignal) => request<ConnectionReport>('/connection-check', {
  method: 'POST', body: '{}', signal: AbortSignal.any([signal, AbortSignal.timeout(190_000)]),
});
export const approvalNames: Record<ApprovalMode, string> = {
  balanced: 'Balanced', ai: 'AI command review', review: 'Review every change', autonomous: 'Full workspace autonomy',
};
export const approvalShortNames: Record<ApprovalMode, string> = {
  balanced: 'Default permissions',
  ai: 'AI command review',
  review: 'Ask every change',
  autonomous: 'Full access',
};
