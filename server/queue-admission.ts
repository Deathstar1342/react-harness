import {queueCompletedGoal} from './queue-goals.js';
import {z} from 'zod';
import type {Store} from './store.js';
import {parseNativeJSON} from './native-json.js';
import {queueError} from './queue-state.js';
const id=z.uuid(),time=z.string().datetime(),mode=z.enum(['autonomous','balanced','review','ai']);
const roleModelsSchema=z.union([
  z.strictObject({agent:z.string().max(1024),subagent:z.string().max(1024)}),
  z.strictObject({architect:z.string().max(1024),coder:z.string().max(1024),critic:z.string().max(1024)}),
]);
const chatSchema=z.strictObject({id,projectId:id,title:z.string().max(200),status:z.enum(['idle','running','awaiting_approval','paused','interrupted','error']),approvalMode:mode,createdAt:time,updatedAt:time,mode:z.enum(['plan','execute']).optional(),modeVersion:z.number().int().safe().nonnegative().optional(),models:roleModelsSchema.optional()});
export function queueChat(store:Store,chatId:string,projectId:string){
 const row=store.db.prepare("SELECT CASE WHEN typeof(id)='text' AND length(CAST(id AS BLOB))<=200 THEN id END AS id,CASE WHEN typeof(project_id)='text' AND length(CAST(project_id AS BLOB))<=200 THEN project_id END AS project_id,CASE WHEN typeof(data)='text' AND length(CAST(data AS BLOB))<=8192 THEN data END AS data FROM chats WHERE id=?").get(chatId);
 if(row?.id!==chatId||row.project_id!==projectId||typeof row.data!=='string')throw queueError('Queue chat reference unavailable.',503);
 try{const chat=chatSchema.parse(parseNativeJSON(row.data,8192));if(chat.id!==chatId||chat.projectId!==projectId)throw Error();return chat;}catch{throw queueError('Queue chat reference unavailable.',503);}
}
/** SQL byte/type/row/aggregate gates precede raw validation and curated projection.
 * queue_json_ok scans grammar/decoded duplicate keys without constructing RunState. */
export function queueAdmissionChats(store:Store,projectId:string){
 const rows=store.db.prepare("WITH recent AS MATERIALIZED (SELECT id,project_id,data,CASE WHEN typeof(data)='text' THEN length(CAST(data AS BLOB)) ELSE 8193 END bytes FROM chats WHERE project_id=? ORDER BY rowid LIMIT 257),bounded AS MATERIALIZED (SELECT *,SUM(bytes) OVER(ORDER BY rowid) total FROM (SELECT *,ROW_NUMBER() OVER() rowid FROM recent)) SELECT CASE WHEN typeof(id)='text' AND length(CAST(id AS BLOB))<=200 THEN id END id,CASE WHEN typeof(project_id)='text' AND length(CAST(project_id AS BLOB))<=200 THEN project_id END project_id,CASE WHEN bytes<=8192 AND total<=1048576 THEN data END data FROM bounded").all(projectId);
 if(rows.length>256)throw queueError('Queue admission chat observation capacity reached.');
 return rows.map(row=>{if(typeof row.id!=='string'||row.project_id!==projectId||typeof row.data!=='string')throw queueError('Queue chat observation unavailable.',503);let c;try{c=chatSchema.parse(parseNativeJSON(row.data,8192));}catch{throw queueError('Queue chat observation unavailable.',503);}if(c.id!==row.id||c.projectId!==projectId)throw queueError('Queue chat identity unavailable.',503);return c;});
}
export function assertQueueConversationIdle(store:Store,projectId:string){
 const chats=queueAdmissionChats(store,projectId);
 const records=store.db.prepare(`WITH recent AS MATERIALIZED (SELECT s.key,s.data,CASE WHEN typeof(s.data)='text' THEN length(CAST(s.data AS BLOB)) ELSE 1100001 END bytes FROM state s JOIN chats c ON s.key='run:'||c.id OR s.key='goal:'||c.id WHERE c.project_id=? ORDER BY s.rowid LIMIT 513), bounded AS MATERIALIZED (SELECT *,SUM(bytes) OVER() total FROM recent), safe AS MATERIALIZED (SELECT CASE WHEN typeof(key)='text' AND length(CAST(key AS BLOB))<=205 THEN key END key,CASE WHEN bytes<=1100000 AND total<=16777216 THEN data END data FROM bounded), checked AS MATERIALIZED (SELECT key,CASE WHEN queue_json_ok(data,1100000)=1 THEN data END data FROM safe) SELECT key,CASE WHEN data IS NULL THEN -1 WHEN key LIKE 'run:%' THEN CASE WHEN queue_run_idle(data)=1 THEN 0 ELSE -1 END ELSE CASE WHEN queue_goal_ok(data)=1 AND json_type(data,'$.status')='text' AND json_extract(data,'$.status')='completed' AND json_type(data,'$.id')='text' AND json_type(data,'$.uncertainEventIds')='array' AND json_array_length(data,'$.uncertainEventIds')=0 AND COALESCE(json_extract(data,'$.uncertaintyOverflow'),0)=0 AND COALESCE(json_extract(data,'$.evidenceOverflow'),0)=0 THEN 0 ELSE -1 END END AS blocking FROM checked`).all(projectId);
 if(records.length>512||records.some(r=>typeof r.key!=='string'||r.blocking!==0))throw queueError('A project task remains unfinished, uncertain or unavailable.');
 const approvals=store.db.prepare(`WITH recent AS MATERIALIZED (SELECT a.id,a.chat_id,a.data,CASE WHEN typeof(a.data)='text' THEN length(CAST(a.data AS BLOB)) ELSE 262145 END bytes FROM approvals a JOIN chats c ON c.id=a.chat_id WHERE c.project_id=? ORDER BY a.rowid LIMIT 257),bounded AS MATERIALIZED (SELECT *,SUM(bytes) OVER() total FROM recent),safe AS MATERIALIZED (SELECT CASE WHEN typeof(id)='text' AND length(CAST(id AS BLOB))<=200 THEN id END id,CASE WHEN typeof(chat_id)='text' AND length(CAST(chat_id AS BLOB))<=200 THEN chat_id END chat_id,CASE WHEN bytes<=262144 AND total<=8388608 AND queue_json_ok(data,262144)=1 THEN data END data FROM bounded) SELECT id,chat_id,CASE WHEN data IS NOT NULL AND json_extract(data,'$.id')=id AND json_extract(data,'$.chatId')=chat_id AND json_type(data,'$.status')='text' AND json_extract(data,'$.status') IN ('approved','denied','stale') THEN 0 ELSE 1 END blocking FROM safe`).all(projectId);
 if(approvals.length>256||approvals.some(a=>!id.safeParse(a.id).success||!chats.some(c=>c.id===a.chat_id)||a.blocking!==0))throw queueError('A project approval remains pending or unavailable.');
 for(const record of records)if(String(record.key).startsWith('goal:'))queueCompletedGoal(store,String(record.key).slice(5));
 return chats;
}
/** Original events supplement mutable status projections; no absence waiver on overflow. */
export function assertQueueOriginalEvents(store:Store,projectId:string){
 const rows=store.db.prepare(`WITH recent AS MATERIALIZED (SELECT e.type,e.data,CASE WHEN typeof(e.data)='text' THEN length(CAST(e.data AS BLOB)) ELSE 1100001 END bytes FROM events e JOIN queue_links l ON l.chat_id=e.chat_id WHERE l.project_id=? ORDER BY e.id LIMIT 4097),bounded AS MATERIALIZED (SELECT *,SUM(bytes) OVER() total FROM recent),safe AS MATERIALIZED (SELECT CASE WHEN typeof(type)='text' AND length(CAST(type AS BLOB)) BETWEEN 1 AND 64 THEN type END type,CASE WHEN bytes<=1100000 AND total<=8388608 THEN data END data FROM bounded),checked AS MATERIALIZED (SELECT type,CASE WHEN queue_json_ok(data,1100000)=1 THEN data END data FROM safe) SELECT CASE WHEN type IS NULL OR data IS NULL OR json_type(data,'$')<>'object' THEN 1 WHEN type IN ('error','goal_uncertainty') THEN 1 WHEN type='command' AND json_extract(data,'$.status') IN ('failed','interrupted','uncertain','not_started') THEN 1 WHEN type='tool' AND (json_extract(data,'$.result.ok')=0 OR json_extract(data,'$.result.data.uncertain')=1 OR json_extract(data,'$.result.data.recoveryRequired')=1 OR json_extract(data,'$.result.data.state')='uncertain') THEN 1 ELSE 0 END hazard FROM checked`).all(projectId);
 if(rows.length>4096||rows.some(r=>r.hazard!==0))throw queueError('Original queue evidence contains failure, uncertainty, unavailable data or exceeded observation bounds.');
}
