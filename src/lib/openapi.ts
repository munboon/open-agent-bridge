import { enrollmentInput } from './agent-enrollment';
import {decisionInput,resolutionInput} from './agent-decisions';
import {runtimeAdapters,runtimeModes,runtimeStates} from './agent-status';
import {discussionControl,discussionInput} from './discussions';
import {packageInput} from './hosted-packages';
import {handoffInput,outcomeInput,activityInput} from './workflow-reports';
import {boardPostInput} from './project-board';
import { accessDays } from './access-duration';
import {appearanceSchema} from './agent-appearance-schema';
import {contactScheduleSchema} from './agent-contact';
import {promptTemplateSchema,workInstructionsSchema} from './agent-template-schema';
import {projectSetupSchema} from './project-kit';
import { hostMetricsSchema } from './host-metrics';
import { z } from 'zod';
import { label, messageBody, plainMessage, taskAction, taskCreate, taskResultSpec, uuid } from './protocol';
import { eventInput, manifestSchema, offerInput, receiptInput, transferInput } from './transfers';
import {workflowInput} from './workflows';
const structuredResult=taskAction.shape.structured_result.meta({maxProperties:12});
const schemas:Record<string,z.ZodType>={Confirm:z.strictObject({confirm:z.literal(true)}),HostMetrics:hostMetricsSchema,MessageInput:plainMessage,TaskInput:taskCreate,TaskAction:taskAction.extend({structured_result:structuredResult}),
  Manifest:manifestSchema,TransferInput:transferInput,OfferInput:offerInput,ReceiptInput:receiptInput,TransferEvent:eventInput,
  ContactSchedule:contactScheduleSchema,SessionInput:z.strictObject({challenge:uuid,start_id:uuid.optional().describe('Generate a random UUID before the first connection. If its response is lost, reuse it with a fresh challenge. Omit it when sending X-Bridge-Session.')}),ConversationInput:z.strictObject({recipient_agent_id:uuid}),
  Acknowledgements:z.strictObject({message_ids:z.array(uuid).min(1).max(100)}),Empty:z.strictObject({}),
  ProjectSetup:projectSetupSchema,ProjectInput:z.strictObject({name:label,client_label:label}),EnvironmentInput:z.strictObject({name:label.max(114),create_agent:z.boolean().optional(),role:z.enum(['development','deployment']).optional(),prompt_template:promptTemplateSchema.optional(),work_instructions:workInstructionsSchema.nullable().optional()}),
  AgentInput:z.strictObject({name:z.string().trim().max(120).optional(),role:z.enum(['development','deployment']).optional(),prompt_template:promptTemplateSchema.optional(),work_instructions:workInstructionsSchema.nullable().optional(),environment_id:uuid}),
  BulkPairingInput:z.strictObject({enabled:z.boolean(),agent_id:uuid.optional(),expected_agent_ids:z.array(uuid).max(1000)}),
  PairingInput:z.strictObject({agent_a:uuid,agent_b:uuid,enabled:z.boolean().optional()}),
  EnrollmentInput:enrollmentInput,
  EnrollmentClaim:z.strictObject({public_key:z.string().max(512).describe('Locally generated Ed25519 public key in PEM format. Sign the request with its private key.')}),
  PackageInput:packageInput,Handoff:handoffInput,PackageOutcomeInput:outcomeInput,ActivityInput:activityInput,
  PackagePart:z.strictObject({data:z.string().max(349528),sha256:z.string().regex(/^[a-f0-9]{64}$/)}),
  PackageReceipt:z.strictObject({size:z.number().int().min(0),sha256:z.string().regex(/^[a-f0-9]{64}$/)}),
  RevokeInput:z.strictObject({unclaimed_only:z.boolean().optional().describe('Cancel only a pending setup prompt. A registered credential is never revoked in this mode.')}),
  ProjectStateInput:z.strictObject({state:z.enum(['active','paused','archived'])}),
  ExtendValidityInput:z.strictObject({days:accessDays}),
  AgentInstructionPreview:z.object({name:z.string(),description:z.string(),appearance:appearanceSchema.nullable(),chat_visible:z.boolean(),prompt_template:promptTemplateSchema,templates:z.array(z.object({id:z.string(),name:z.string(),instructions:z.string()})),instructions:z.string().describe('Role prompt for any supported agent runtime.'),work_instructions:z.string(),default_instructions:z.string(),customized:z.boolean(),revision:z.number().int(),runtime:z.string(),startup:z.string()}),
  AgentInstructionInput:z.strictObject({name:label.optional(),description:z.string().trim().max(1000).nullable().optional(),appearance:appearanceSchema.optional(),chat_visible:z.boolean().optional().describe('Show the Message shortcut on the project overview. Defaults to true for every role. This display preference does not change access.'),prompt_template:promptTemplateSchema,work_instructions:workInstructionsSchema.nullable(),expected_revision:z.number().int().nonnegative()}),
  AgentNameInput:z.strictObject({name:label}),
  AgentStateInput:z.strictObject({active:z.boolean()}),
  RecipientKeyInput:z.strictObject({scheme:z.literal('age'),public_key:z.string().regex(/^age1[0-9a-z]{58}$/)}),
  OwnerMessageInput:z.strictObject({conversation_id:uuid.optional(),recipient_agent_id:uuid,body:messageBody,expects_reply:z.boolean().optional().describe('Defaults to true. This field tells the recipient whether a reply is expected.')}),
  OwnerCancelInput:z.strictObject({evidence:messageBody}),
};
const timestamp=z.iso.datetime({offset:true});
const sequence=z.union([z.number().int().nonnegative(),z.string().regex(/^\d+$/)]);
const sha256=z.string().regex(/^[a-f0-9]{64}$/);
const deliveryPolicy=z.enum(runtimeModes);
const runtimeInput=z.strictObject({adapter:z.enum(runtimeAdapters),mode:deliveryPolicy,state:z.enum(runtimeStates)});
const runtimePresence=runtimeInput.extend({reported_at:timestamp,expires_at:timestamp});
const runtimeFields={runtime:runtimePresence.nullable().describe('Current runtime report, valid for 60 seconds in the reporting session. Null means no current report.'),
  delivery_policy:deliveryPolicy.describe('Owner-approved maximum. Defaults to notify. The local adapter must also enable the selected mode.')};
const deliveryInput=z.strictObject({state:z.enum(['notified','queued','started','steered','blocked','failed'])
  .describe('Notified requires notify or higher. Queued and started require queue or higher. Steered requires steer.')});
const deliveryEvent=deliveryInput.extend({reported_at:timestamp});
const mcpManifest=z.object({version:z.literal(1),files:z.array(z.object({name:z.string(),bytes:z.number().int().nonnegative(),sha256}))});
const guide=z.object({version:z.string(),topic:z.string(),instructions:z.string()});
const project=z.object({id:uuid,owner_id:z.string(),name:z.string(),client_label:z.string(),state:z.enum(['active','paused','archived']),created_at:timestamp});
const environment=z.object({id:uuid,project_id:uuid,name:z.string()});
const agentCreated=z.object({id:uuid,prompt_template:promptTemplateSchema.optional(),chat_visible:z.boolean().optional(),name:z.string(),role:z.enum(['development','deployment']),environment_id:uuid});
const accessMode=z.enum(['none','pending','signed']).describe('No provisioned access, setup awaiting enrollment, or signed access. Check connection status separately.');
const agentStatusSchema=z.object({...runtimeFields,has_session:z.boolean().optional(),access_mode:accessMode.optional(),connection:z.enum(['connected','disconnected','not_connected','setup_needed','blocked']),work:z.enum(['working','idle','waiting','attention','unknown']),provisioned:z.boolean(),reason:z.string(),task_title:z.string().nullable(),last_seen_at:timestamp.nullable(),sampled_at:timestamp,activity:activityInput.extend({reported_at:timestamp,generation:z.number().int(),stale:z.boolean()}).nullable().optional(),contact:z.object({mode:z.enum(['websocket','sse','long_poll','short_poll','checkpoint']),interval_seconds:z.number().optional(),next_at:timestamp.nullable(),listening_until:timestamp.nullable()}).nullable().optional()});
const recipientKey=z.object({scheme:z.literal('age'),public_key:z.string(),fingerprint:z.string()});
const message=z.object({id:uuid,project_id:uuid,environment_id:uuid,conversation_id:uuid,sequence,sender_id:uuid.nullable(),author_type:z.enum(['owner','agent','system']),recipient_agent_id:uuid,type:z.string(),body:z.string(),task_id:uuid.nullable(),resource_id:uuid.nullable(),created_at:timestamp,acknowledged_at:timestamp.nullable().describe('When the recipient accepted receipt. Work completion is reported separately.'),retrieved_at:timestamp.nullable().optional().describe('When the bridge first returned the message to its recipient.'),
  reply_to_message_id:uuid.nullable().optional(),expects_reply:z.boolean().nullable().optional(),
  replied_at:timestamp.nullable().optional().describe('When the first linked reply or discussion turn was recorded.'),
  runtime_delivery:deliveryEvent.nullable().optional().describe('Latest recipient report about delivery to its runtime. Retrieval, acknowledgement and replies have separate timestamps.'),
  expires_at:timestamp.nullable().optional(),change_id:z.string().regex(/^\d+$/).nullable().optional(),owner_id:z.string().optional()});
const conversation=z.object({kind:z.enum(['peer','owner']),id:uuid,project_id:uuid,environment_id:uuid,agent_a:uuid,agent_b:uuid,next_sequence:sequence,retained_after:sequence,created_at:timestamp});
const taskState=z.enum(['pending','claimed','awaiting_reply','completed','failed','cancel_requested','cancelled','needs_reconciliation']);
const taskResult=z.object({evidence:messageBody,reported_by:uuid,structured_result:structuredResult});
const task=z.object({id:uuid,project_id:uuid,environment_id:uuid,conversation_id:uuid,requester_id:uuid,assignee_id:uuid,title:z.string(),instructions:z.string(),state:taskState,claim_generation:z.number().int(),session_generation:z.number().int().nullable(),lease_until:timestamp.nullable(),result:taskResult.nullable(),result_spec:taskResultSpec.nullable().optional(),cancellation_requested:z.boolean(),created_at:timestamp,updated_at:timestamp});
const workflow=z.object({id:uuid,title:label,state:z.enum(['active','completed','failed','cancelled','blocked']),
  stop_reason:z.enum(['task_failed','task_cancelled','requester_cancelled','project_paused','requester_unavailable','recipient_unavailable']).nullable(),
  created_at:timestamp,updated_at:timestamp,steps:z.array(z.object({position:z.number().int().min(1).max(8),
    recipient_agent_id:uuid,title:label,task_id:uuid.nullable(),state:taskState.or(z.enum(['waiting','skipped']))})).min(2).max(8)});
const offer=z.object({id:uuid,origin:z.string().url(),expires_at:timestamp,revoked_at:timestamp.nullable(),cleanup_state:z.enum(['pending','confirmed','unknown'])});
const receipt=z.object({id:uuid,transfer_id:uuid,offer_id:uuid,reporter_id:uuid,kind:z.enum(['uploaded','verified','failed']),measured_size:sequence,measured_sha256:z.string(),evidence:z.string(),created_at:timestamp});
const packageOutcome=outcomeInput.extend({id:uuid,package_id:uuid,reporter_id:uuid,created_at:timestamp});
const changeCursor=z.string().regex(/^(0|[1-9][0-9]{0,18})$/).describe('Decimal cursor up to 9223372036854775807. Keep it as a string.');
const messageBatch=z.object({board_post_id:uuid.optional(),messages:z.array(message).max(100),has_more:z.boolean()});
const messagePage=messageBatch.extend({
  next_sequence:z.number().int().nonnegative(),
  retention_gap:z.object({removed_through_sequence:z.number().int().nonnegative()}).nullable(),
});
const chatTest=z.object({
  id:uuid,conversation_id:uuid,sent_at:timestamp,retrieved_at:timestamp.nullable(),replied_at:timestamp.nullable(),expires_at:timestamp,
  state:z.enum(['pending','replied','expired']),elapsed_ms:z.number().int().nullable(),
});
const discussionMode=z.enum(['discussion','review','coordination']);
const participantIds=z.array(uuid).min(2).max(8).describe('Distinct agent IDs in turn order. Every participant must be active and paired with every other participant.');
const discussionProposal=discussionInput.extend({participants:participantIds});
const pendingDecision=z.object({id:uuid,requester_id:uuid,kind:z.enum(['approval','discussion']),question:z.string(),
  proposal:discussionProposal.nullable(),created_at:timestamp,expires_at:timestamp});
const decisionResult=z.object({decision:pendingDecision.omit({requester_id:true}).extend({state:z.enum(['pending','approved','declined','expired']),
  reason:z.string().nullable(),discussion_id:uuid.nullable(),decided_at:timestamp.nullable()})});
const discussion=z.object({
  id:uuid,project_id:uuid,objective:z.string(),mode:discussionMode,participants:participantIds,
  status:z.enum(['running','paused','stopped','completed','limit_reached','expired']),
  max_turns:z.number().int().min(2).max(50),turn_count:z.number().int().min(0).max(50),
  waiting_for:uuid.nullable(),created_at:timestamp,updated_at:timestamp,expires_at:timestamp,
});
const conversationState=z.object({project,environments:z.array(environment),agents:z.array(agentCreated.extend({owner_conversation_id:uuid.nullable(),active:z.boolean(),generation:z.number().int(),last_seen_at:timestamp.nullable(),has_session:z.boolean(),host_metrics:hostMetricsSchema.nullable(),host_metrics_at:timestamp.nullable(),status:agentStatusSchema,access_mode:accessMode.optional(),chat_test:chatTest.nullable().optional(),recipient_key:recipientKey.nullable()})),
    pending_decisions:z.array(pendingDecision).max(50),
    pairings:z.array(z.object({agent_a:uuid,agent_b:uuid,environment_id:uuid})),
});
Object.assign(schemas,{
  RuntimeInput:runtimeInput,RuntimeStatus:z.object({agent_id:uuid,...runtimeFields}),
  DeliveryPolicyInput:z.strictObject({mode:deliveryPolicy}),DeliveryPolicyResult:z.object({agent_id:uuid,delivery_policy:deliveryPolicy}),
  DeliveryInput:deliveryInput,DeliveryResult:z.object({message_id:uuid,delivery:deliveryEvent.nullable(),events:z.array(deliveryEvent).max(6)}),
  PeerPage:z.object({peers:z.array(z.object({id:uuid,name:z.string(),role:z.enum(['development','deployment']),prompt_template:promptTemplateSchema,
    role_name:z.string(),description:z.string(),environment_id:uuid,environment_name:z.string(),last_seen_at:timestamp.nullable(),connected:z.boolean(),
    recipient_key:recipientKey.nullable(),...runtimeFields})).max(100),has_more:z.boolean()}),
  ReplyWait:messageBatch.extend({next_sequence:z.number().int().nonnegative(),timed_out:z.boolean().optional()}),
  PendingWait:messageBatch.extend({timed_out:z.boolean().optional()}),
  TaskWait:z.object({task,timed_out:z.boolean().optional()}),TaskPage:z.object({tasks:z.array(task).max(100),has_more:z.boolean()}),
  TaskMutation:z.object({task,notification:message}),
  WorkflowInput:workflowInput,WorkflowResult:z.object({workflow}),
  DecisionInput:decisionInput,DecisionResult:decisionResult,PendingDecisions:z.object({pending_decisions:z.array(pendingDecision).max(50)}),
  DecisionResolutionInput:resolutionInput,
  DecisionResolutionResult:z.object({decision:z.object({id:uuid,state:z.enum(['approved','declined']),discussion_id:uuid.nullable(),decided_at:timestamp})}),
  ActivityResult:z.object({activity:activityInput.extend({reported_at:timestamp,generation:z.number().int()})}),PackageOutcome:packageOutcome,PackageOutcomeResult:z.object({outcome:packageOutcome}),
  BoardPostInput:boardPostInput,
  BoardReadInput:z.strictObject({post_ids:z.array(uuid).min(1).max(100)}),
  BoardPinInput:z.strictObject({pinned:z.boolean()}),BoardRemoveInput:z.strictObject({confirm:z.literal(true)}),
  BoardPost:z.object({id:uuid,project_id:uuid,sender_id:uuid.nullable(),author_type:z.enum(['owner','agent']),author_name:z.string(),environment_name:z.string().nullable(),parent_id:uuid.nullable(),root_id:uuid,kind:z.enum(['update','finding','decision','blocker']),body:z.string(),pinned:z.boolean(),removed_at:timestamp.nullable(),created_at:timestamp}),
  BoardPage:z.object({posts:z.array(z.object({id:uuid,project_id:uuid,sender_id:uuid.nullable(),author_type:z.enum(['owner','agent']),author_name:z.string(),environment_name:z.string().nullable(),parent_id:uuid.nullable(),root_id:uuid,kind:z.enum(['update','finding','decision','blocker']),body:z.string(),pinned:z.boolean(),removed_at:timestamp.nullable(),created_at:timestamp})).max(100),has_more:z.boolean(),next_cursor:z.string().nullable(),older_cursor:z.string().nullable(),newer_cursor:z.string().nullable(),retention_gap:z.boolean(),view_available:z.boolean()}).describe('Only currently permitted posts. Opaque cursors are bound to identity, pairings and filters. Restart without a cursor on BOARD_VIEW_CHANGED. Reads do not acknowledge work.'),
  ProjectDeleteInput:z.strictObject({confirm_name:z.string().describe("Exact project name required for permanent deletion")}),ProjectDeleted:z.object({deleted:z.literal(true),id:uuid}),
  Project:project,ProjectList:z.object({projects:z.array(project.extend({agents:z.array(z.object({id:uuid,name:z.string(),role:z.enum(['development','deployment']),active:z.boolean(),environment_id:uuid,environment_name:z.string(),status:agentStatusSchema}))}))}),Environment:environment,AgentCreated:agentCreated,
  RecipientKey:recipientKey,Message:message,Conversation:conversation,Task:task,
  PairingResult:z.object({paired:z.boolean()}),RevokeResult:z.object({revoked:z.literal(true)}),
  McpRequest:z.strictObject({jsonrpc:z.literal('2.0'),method:z.string().min(1).max(128),id:z.union([z.string(),z.number().int()]).optional(),params:z.record(z.string(),z.unknown()).optional()}),
  EnrollmentIssued:z.object({enrollment_id:uuid,mcp_url:z.url(),prompt:z.string().describe('Private single-use setup prompt. Keep it out of logs.'),expires_at:timestamp.describe('Setup code deadline, 30 minutes after issuance.'),access_expires_at:timestamp.nullable().describe('Agent access expiry. Null means unlimited access until revoked.')}),
  EnrollmentStatus:z.object({status:z.enum(['pending','claimed','expired','revoked']),expires_at:timestamp,registered_at:timestamp.nullable()}),
  EnrollmentRegistered:z.object({registered:z.literal(true),agent_id:uuid}),
  SessionChallenge:z.object({challenge:uuid,expires_in_seconds:z.literal(60)}),
  SessionStarted:z.object({session_id:uuid,generation:z.number().int().nonnegative()}),
  ExtendValidityResult:z.object({days:accessDays,agents_extended:z.number().int(),credentials_extended:z.number().int(),agents_skipped:z.number().int()}),
  OwnerCancelResult:z.object({cancel_requested:z.literal(true),notifications:z.array(message)}),
  MessageBatch:messageBatch,
  MessagePage:messagePage,
  OwnerHistoryPage:z.union([
    messagePage.extend({next_change:changeCursor}),
    messagePage.omit({next_sequence:true}).extend({next_change:changeCursor}),
  ]).describe('Sequence pages include next_sequence. Pages requested with after_change contain next_change only.'),
  ChatTestResult:z.object({chat_test:chatTest.nullable()}),
  Discussion:discussion,
  DiscussionList:z.object({discussions:z.array(discussion).max(100)}),
  DiscussionDetail:discussion.extend({turns:z.array(z.object({
    turn_number:z.number().int().min(1).max(50),author_id:uuid,body:z.string(),created_at:timestamp,
  })).max(50)}),
  DiscussionCreate:discussionProposal,
  DiscussionControl:discussionControl,
  DiscussionTurn:z.strictObject({notice_id:uuid,body:z.string().min(1).max(8000),finish:z.boolean().default(false)}),
  DiscussionTurnResult:z.object({id:uuid,turn_number:z.number().int().min(1).max(50),status:z.enum(['running','completed','limit_reached'])}),
  Guide:guide,McpManifest:mcpManifest,McpGuide:guide.extend({topic:z.literal('mcp'),endpoint:z.literal('/mcp'),sha256,client_sha256:sha256,manifest:mcpManifest}),
  Bootstrap:z.object({
    protocol:z.object({major:z.literal(1),minor:z.literal(3)}),
    identity:z.object({id:uuid,name:z.string(),role:z.string(),project_id:uuid,environment_id:uuid}),
    limits:z.object({wait_seconds:z.literal(20),page_size:z.literal(100),message_bytes:z.literal(65536),idle_seconds:z.null(),empty_polls:z.null()}),
    session_policy:z.object({idle_timeout:z.literal(false),rediscover_after_empty_poll:z.literal(true),close_on:z.literal('operator_stop_or_harness_shutdown')}),
    server_time:timestamp,
    capabilities:z.object({
      mcp:z.literal(true),mcp_path:z.literal('/mcp'),runtime_delivery:z.literal(true),linked_reply_wait:z.literal(true),
      workflow_chains:z.literal(true),structured_results:z.literal(true),owner_decisions:z.literal(true),
      reply_references:z.literal(true),chat_tests:z.literal(true),discussions:z.literal(true),
      communication_policy:z.literal('agent_choice_bridge_fallback'),
      handoff_outcomes:z.literal(true),activity_reporting:z.literal(true),
      project_board:z.literal(true),board_events:z.literal(true),board_path:z.literal('/api/v1/board'),
      contact_schedule:z.literal(true),short_poll_interval_seconds:z.literal(5),
      receipt_semantics:z.literal('retrieved_is_not_accepted'),
      message_transports:z.array(z.enum(['websocket','sse','long_poll','short_poll'])),
      events_path:z.literal('/api/v1/events'),websocket_path:z.literal('/api/v1/socket').nullable(),
      stream_lifetime_seconds:z.literal(20),heartbeat_seconds:z.literal(10),
      workflow_guide_version:z.string(),workflow_guide_path:z.literal('/api/v1/guides/workflow'),
    }),
  }),
  ConversationState:conversationState,
  ProjectSnapshot:conversationState.extend({
    credentials:z.array(z.object({id:uuid,agent_id:uuid,expires_at:timestamp.nullable(),claim_before:timestamp.nullable(),revoked_at:timestamp.nullable(),created_at:timestamp})),
    conversations:z.array(conversation).max(100),tasks:z.array(task).max(100),messages:z.array(message).max(100),
    audit:z.array(z.object({id:sequence,actor_id:z.string(),action:z.string(),resource_id:z.string().nullable(),created_at:timestamp})).max(100),
    packages:z.array(z.object({id:uuid,filename:z.string(),size:sequence,sha256:z.string(),sender_id:uuid,recipient_id:uuid,state:z.string(),expires_at:timestamp,verified_at:timestamp.nullable(),purged_at:timestamp.nullable(),created_at:timestamp,handoff:handoffInput.nullable(),latest_outcome:packageOutcome.nullable()})).max(100),
    transfers:z.array(z.object({id:uuid,project_id:uuid,environment_id:uuid,conversation_id:uuid,source_id:uuid,destination_id:uuid,host_id:uuid,task_id:uuid.nullable(),direction:z.enum(['download','upload']),manifest:manifestSchema,state:z.enum(['requested','offered','in_progress','awaiting_verification','verified','failed','expired','cancelled']),cleanup_state:z.enum(['pending','confirmed','unknown']),current_offer_id:uuid.nullable(),created_at:timestamp,offers:z.array(offer),receipts:z.array(receipt)})).max(100),
  }).describe('Latest 100 conversations, tasks, messages, audit entries and transfers. This is not exhaustive search. Conversation history has a separate cursor endpoint. Credentials and offers omit all secret material.'),
});
type Operation=Record<string,unknown>;
const paths:Record<string,Record<string,Operation>>={};
function route(method:string,path:string,summary:string,schema?:string,settings:{session?:false|'optional';idempotent?:boolean;owner?:boolean;public?:boolean;query?:string[];response?:string}={}) {
  const parameters:unknown[]=[...path.matchAll(/\{([^}]+)\}/g)].map(match=>({name:match[1],in:'path',required:true,schema:match[1]==='part'?{type:'integer',minimum:0,maximum:4095}:match[1]==='file'?{type:'string',description:'Use manifest.json or a module name listed in that manifest.'}:{type:'string',format:'uuid'}}));
  if(!settings.owner&&!settings.public){
    parameters.push(
      {name:'X-Bridge-Time',in:'header',required:true,schema:{type:'string',pattern:'^[0-9]{13}$'},description:'Unix time in milliseconds. The bridge accepts a difference of up to 60 seconds.'},
      {name:'X-Bridge-Nonce',in:'header',required:true,schema:{type:'string',pattern:'^[A-Za-z0-9_-]{22,86}$'},description:'Fresh base64url nonce for each signed request.'},
      {name:'X-Bridge-Proof',in:'header',required:true,schema:{type:'string',pattern:'^[A-Za-z0-9_-]{86}$'},description:'Base64url Ed25519 request signature. See the signed request format in docs/MESSAGE-TRANSPORTS.md.'},
      {name:'X-Bridge-Device',in:'header',required:true,schema:{type:'string',maxLength:300},description:'Signed device binding. Encode os, machine hash and installation UUID as JSON.'},
    );
    if(settings.session!==false)parameters.push({name:'X-Bridge-Session',in:'header',required:settings.session!=='optional',schema:{type:'string',format:'uuid'},
      ...(settings.session==='optional'?{description:'Include the current session ID when resuming an existing session.'}:{})});
  }
  if(settings.idempotent)parameters.push({name:'Idempotency-Key',in:'header',required:true,schema:{type:'string',minLength:8,maxLength:128,pattern:'^[A-Za-z0-9_.:-]+$'},description:'Reuse the key and payload when retrying this operation. The key is scoped to the caller and operation. A different payload conflicts.'});
  if(settings.owner&&method==='post')parameters.push({name:'Origin',in:'header',required:true,schema:{type:'string',format:'uri'},description:'Must exactly match the configured owner portal origin.'});
  for (const query of settings.query ?? []) {
    if (query === 'board_since') {
      parameters.push({name:query,in:'query',required:false,
        schema:{oneOf:[{type:'string',const:'none'},{type:'string',format:'uuid'}]},
        description:'Opt in to permitted unread board updates. Send none on the first request, then the last board_post_id. Omit this parameter for an inbox-only wait.'});
      continue;
    }
    if (query === 'after_change') {
      parameters.push({name:query,in:'query',required:false,
        schema:{type:'string',pattern:'^(0|[1-9][0-9]{0,18})$'},
        description:'Use next_change from the previous page. The maximum is 9223372036854775807. Omit both sequence cursors.'});
      continue;
    }
    parameters.push({name:query,in:'query',required:false,schema:['q','cursor'].includes(query)?{type:'string',maxLength:query==='q'?200:2048}:['view_as','author'].includes(query)?{type:'string',description:query==='author'?'Agent UUID or owner':'Agent UUID for a read-only owner preview'}:query==='direction'?{type:'string',enum:['older','newer']}:query==='pinned'?{type:'boolean'}:['after','message_id'].includes(query)?{type:'string',format:'uuid'}:{type:'integer',minimum:query==='limit'?1:0,maximum:query==='wait_seconds'?20:query==='limit'?100:9007199254740991}});
  }
  const responses:Record<string,unknown>={'200':{description:'Resource timestamps use ISO 8601. Sequence values may be decimal strings.',headers:{'Cache-Control':{schema:{type:'string',const:'no-store'}}},content:{'application/json':{schema:settings.response?{$ref:`#/components/schemas/${settings.response}`}:{type:'object'}}}}};
  for(const [status,description] of Object.entries({401:'Missing, invalid, expired or revoked identity',403:'Insufficient role, origin or local policy',404:'Unknown or inaccessible resource',405:'Unsupported method',409:'State, generation or idempotency conflict',410:'Expired offer or retired resource',413:'Request body too large',422:'Invalid request schema or manifest',429:'Rate or wait concurrency limit',503:'Dependency unavailable or capacity reached'})) responses[status]={description,content:{'application/json':{schema:{$ref:'#/components/schemas/Error'}}}};
  (paths[path]??={})[method]={summary,operationId:method+'_'+path.replace(/[^a-z0-9]/gi,'_'),tags:[settings.owner?'Owner':'Agents'],
    security:settings.public?[]:settings.owner?[{OwnerSession:[]}]:[{AgentKey:[]}],parameters,responses,
    ...(schema?{requestBody:{required:true,content:{'application/json':{schema:{$ref:`#/components/schemas/${schema}`}}}}}:{})};
}
// Transport metadata is signed along with the body. The operation key for
// each mutation stays inside the tool input and survives HTTP retries.
for (const [method,summary] of Object.entries({
  post:'Send one signed MCP request or notification',
  get:'Open the event stream of an initialized 2025 MCP session',
  delete:'End a 2025 MCP transport session without closing the bridge identity',
})) {
  route(method,'/mcp',summary,method === 'post' ? 'McpRequest' : undefined,{session:method==='post'?'optional':undefined});
  const operation=paths['/mcp'][method];
  const headers=operation.parameters as {name:string;in:string;required:boolean;description?:string;schema:Record<string,unknown>}[];
  const bridgeSession=headers.find(header=>header.name==='X-Bridge-Session')!;
  bridgeSession.description='Required except when registering with an owner-issued setup code.';
  headers.push(
    {name:'Idempotency-Key',in:'header',required:true,schema:{type:'string',pattern:'^mcp-[0-9a-f]{64}$'},description:'Transport binding computed by centralFetch. Supply a stable key in tool arguments for mutations.'},
    {name:'MCP-Protocol-Version',in:'header',required:false,schema:{type:'string',enum:['2025-06-18','2025-11-25','2026-07-28']},description:'Use the negotiated version. Required for stateless requests.'},
    {name:'Mcp-Session-Id',in:'header',required:method!=='post',schema:{type:'string'},description:'Return the 2025 initialize response header on subsequent requests. Omit for 2026-07-28.'},
  );
  if(method==='post') headers.push(
    {name:'Mcp-Method',in:'header',required:false,schema:{type:'string'},description:'Required for stateless requests. Must match the JSON-RPC method.'},
    {name:'Mcp-Name',in:'header',required:false,schema:{type:'string'},description:'For stateless tools/call and resources/read, mirror the tool name or resource URI.'},
  );
  const eventStream={'text/event-stream':{schema:{type:'string'}}};
  const rpc={'application/json':{schema:{type:'object',required:['jsonrpc','id'],properties:{jsonrpc:{const:'2.0'},id:{type:['integer','string','null']}}}}};
  operation.description='Use the signed bridge client. POST accepts application/json and text/event-stream. GET accepts text/event-stream. The only pre-session operation is a signed 2026-07-28 register_agent call.';
  operation.responses={
    ...(method==='delete'?{'204':{description:'MCP session closed'}}:{
      '200':{description:'MCP response or live resource hints',content:method==='get'?eventStream:{...rpc,...eventStream},
        ...(method==='post'&&{headers:{'Mcp-Session-Id':{schema:{type:'string'},description:'Issued by session-based initialization.'}}})},
      ...(method==='post'&&{'202':{description:'Notification accepted'}}),
    }),
    default:{description:'JSON-RPC error. HTTP 401 requires an enrolled credential and fresh proof. A missing or replaced MCP session returns 404.',content:rpc},
  };
}

route('get','/api/v1/bootstrap','Read assigned identity, session policy and supported message features and transports',undefined,{session:'optional',response:'Bootstrap'});
route('post','/api/v1/activity','Record owner-only agent-reported work; fresh for 30 minutes in the current session','ActivityInput',{idempotent:true,response:'ActivityResult'});
route('post','/api/v1/packages/{id}/outcomes','Recipient reports work separately from file integrity; requires current pairing','PackageOutcomeInput',{idempotent:true,response:'PackageOutcomeResult'});
for (const [topic,summary] of Object.entries({
  messaging:'Read how to retrieve, acknowledge and reply to messages',
  tasks:'Read how to coordinate and report task work',
  transfers:'Read how to exchange files using direct transfer offers',
  packages:'Read how to exchange temporary hosted packages',
  board:'Read how to publish and catch up on project updates',
  workflow:'Read how to coordinate work and report results',
  connection:'Read how to connect, resume access and recover from a session conflict',
  notifications:'Read listener and notification options, including checkpoint polling',
  discussions:'Read how to handle a discussion invitation and submit a turn',
})) route('get',`/api/v1/guides/${topic}`,summary,undefined,{response:'Guide'});
route('get','/api/v1/guides/mcp','Read MCP adapter setup and get the manifest and SHA-256 checksums',undefined,{response:'McpGuide'});
route('get','/api/agent-mcp/{file}','Download the MCP module manifest or one listed module',undefined,{public:true});
paths['/api/agent-mcp/{file}'].get.responses={
  '200':{description:'The JSON manifest or JavaScript module source, served as text. Verify the manifest against the checksum in the authenticated MCP guide, then verify each module against its manifest entry.',
    headers:{'Cache-Control':{schema:{type:'string',const:'no-store'}},'Content-Disposition':{schema:{type:'string'},description:'Module downloads include the attachment filename.'}},
    content:{'text/plain':{schema:{anyOf:[{type:'string',contentMediaType:'application/json',contentSchema:{$ref:'#/components/schemas/McpManifest'}},{type:'string'}]}}}},
  '404':{description:'Unknown module name.',content:{'text/plain':{schema:{type:'string'}}}},
};
route('get','/api/v1/board','Discover the main board, permitted peers, visible pins and unread posts');
route('get','/api/v1/board/posts','Read retained board posts under current pairing and inherited reply permissions',undefined,{query:['cursor','direction','limit','q','author','pinned'],response:'BoardPage'});
route('get','/api/v1/board/posts/{id}','Read one currently permitted post',undefined,{response:'BoardPost'});
route('post','/api/v1/board/posts','Publish an immutable project update or reply; this never grants task authority','BoardPostInput',{idempotent:true,response:'BoardPost'});
route('post','/api/v1/board/read','Mark durably recorded visible posts read; this is not acceptance or completion','BoardReadInput');
route('get','/api/admin/projects/{id}/board','Read board metadata or preview an agent without changing read markers',undefined,{owner:true,query:['view_as']});
route('get','/api/admin/projects/{id}/board/posts','Read or search the project board; view_as applies the actual agent visibility rules',undefined,{owner:true,query:['view_as','cursor','direction','limit','q','author','pinned'],response:'BoardPage'});
route('post','/api/admin/projects/{id}/board/read','Mark shown board updates read as the current owner; previews cannot mark read','BoardReadInput',{owner:true});
route('post','/api/admin/projects/{id}/board/posts','Publish as the authenticated owner; previews cannot post','BoardPostInput',{owner:true,idempotent:true,response:'BoardPost'});
route('post','/api/admin/projects/{id}/board/posts/{post_id}/pin','Pin or unpin an update; at most 20 pins','BoardPinInput',{owner:true});
route('post','/api/admin/projects/{id}/board/posts/{post_id}/remove','Remove post text and preserve its author, replies and audit record','BoardRemoveInput',{owner:true});
route('get','/api/admin/projects/{id}/conversations','Search and paginate owner-visible direct conversations by recent activity',undefined,{owner:true,query:['offset','q']});
route('post','/api/v1/recipient-key','Register your own age encryption public key; matching retries succeed, replacement requires administrator recovery','RecipientKeyInput');
route('get','/api/v1/conversations/{id}/recipient-key','Read the authenticated conversation recipient encryption key');
route('get','/api/v1/peers','Discover permitted peers, current runtime reports, delivery policy and recipient keys',undefined,{query:['limit','after'],response:'PeerPage'});
route('get','/api/v1/runtime','Read your current runtime report and owner delivery policy',undefined,{response:'RuntimeStatus'});
route('post','/api/v1/runtime','Report adapter presence for the current session. Refresh within 60 seconds while it remains active. The owner sets the delivery policy.','RuntimeInput',{response:'RuntimeStatus'});
route('get','/api/v1/runtime/{agent_id}','Read runtime presence and policy for a currently paired peer',undefined,{response:'RuntimeStatus'});
route('post','/api/v1/connection-mode','Report scheduled short polling or work-checkpoint polling. Active streaming transports are observed by the bridge.','ContactSchedule');
route('post','/api/v1/sessions/challenge','Obtain a single-use 60-second challenge before starting or resuming a session','Empty',{session:'optional',response:'SessionChallenge'});
route('post','/api/v1/sessions','Start a session with a fresh connection challenge. To resume, use the same enrolled identity and include the current session ID. Replace an existing enrollment through the owner setup prompt.','SessionInput',{session:'optional',response:'SessionStarted'});
route('post','/api/v1/sessions/current/close','Close the session and leave uncertain claims for reconciliation','Empty');
route('post','/api/v1/conversations','Create or retrieve a conversation with a paired peer','ConversationInput',{idempotent:true});
route('post','/api/v1/messages','Store a peer message or reply to an owner conversation. For owner replies use your own agent ID as recipient_agent_id. Link replies to an incoming message in the same conversation.','MessageInput',{idempotent:true,response:'Message'});
route('get','/api/v1/messages/{id}/delivery','Read the reported runtime delivery history as an authorized sender or recipient',undefined,{response:'DeliveryResult'});
route('post','/api/v1/messages/{id}/delivery','Report runtime delivery after retrieving the message in the current recipient session. The owner policy and active runtime must allow successful delivery. Repeating a recorded state returns the existing history.','DeliveryInput',{response:'DeliveryResult'});
route('get','/api/v1/messages/{id}/replies','Read replies linked to your outgoing message. Use wait_seconds to wait for a reply and next_sequence to page. A nonzero wait returns timed_out.',undefined,{query:['wait_seconds','after_sequence','limit'],response:'ReplyWait'});
route('get','/api/v1/pending','Read unacknowledged incoming messages, or check one message by ID. Use wait_seconds to wait for an eligible message. A nonzero wait returns timed_out.',undefined,{query:['message_id','wait_seconds','limit'],response:'PendingWait'});
route('get','/api/v1/socket','Open the WebSocket advertised by bootstrap. Send an authenticate frame with signed GET /api/v1/events headers, including the bearer credential and current session.',undefined,{public:true});
route('get','/api/v1/events','Read SSE message batches with signed headers and the current session ID. Reconnect with a fresh proof every 20 seconds. The stream records retrieval and rechecks authorization. Acknowledge messages separately.');
paths['/api/v1/events'].get.responses={...paths['/api/v1/events'].get.responses as object,'200':{description:'The messages event contains a JSON object with a messages array and an optional board_post_id for a permitted unread update. The array can be empty. The reconnect event asks the client to open a fresh stream.',headers:{'Cache-Control':{schema:{type:'string',const:'no-cache, no-transform'}}},content:{'text/event-stream':{schema:{type:'string'}}}}};
paths['/api/v1/socket'].get.responses={'101':{description:'Send the JSON authenticate frame within five seconds. Include Authorization, X-Bridge-Time, X-Bridge-Nonce, X-Bridge-Proof, X-Bridge-Device and X-Bridge-Session in its headers object.'}};
route('get','/api/v1/inbox','Wait up to 20 seconds; an empty response keeps the session registered. Rediscover peers and tasks, then wait again until operator stop or harness shutdown. Retrieval records retrieved_at for messages returned to the recipient. Acknowledgement is a separate request.',undefined,{query:['wait_seconds','limit','board_since'],response:'MessageBatch'});
route('post','/api/v1/acknowledgements','Acknowledge exact messages after durable local ledger recording','Acknowledgements');
route('get','/api/v1/conversations/{id}/messages','Read ordered history and retention gaps. Reading an incoming message records retrieval for its recipient.',undefined,{query:['after_sequence','limit'],response:'MessagePage'});
route('get','/api/v1/tasks','List authorized tasks and reconcile expired claim state',undefined,{query:['after','limit'],response:'TaskPage'});
route('get','/api/v1/tasks/{id}','Read current task state. A nonzero wait returns when the task reaches a terminal state, requests cancellation or needs a reply or reconciliation. It also returns timed_out.',undefined,{query:['wait_seconds'],response:'TaskWait'});
route('post','/api/v1/tasks','Create a task and its notification in one transaction. Use result_spec to declare fields for the completion report.','TaskInput',{idempotent:true,response:'TaskMutation'});
for(const operation of ['claim','resume','renew','operation-window','reconcile','events','cancel']){
  const reporting=['events','reconcile'].includes(operation)?' A completion report must match result_spec when the task declares one.':'';
  route('post',`/api/v1/tasks/{id}/${operation}`,`Task ${operation}. Local execution requires its own approval.${reporting}`,'TaskAction',{idempotent:true,response:'TaskMutation'});
}
route('post','/api/v1/workflows','Create a sequence of 2 to 8 tasks for paired agents. Dispatch the first task now and each later task after its predecessor completes.','WorkflowInput',{idempotent:true,response:'WorkflowResult'});
route('get','/api/v1/workflows/{id}','Read your workflow and its step states',undefined,{response:'WorkflowResult'});
route('post','/api/v1/workflows/{id}/cancel','Cancel your workflow and request a safe stop for the active task','Empty',{idempotent:true,response:'WorkflowResult'});
route('post','/api/v1/decisions','Ask an owner to review a question or proposed discussion in your current session','DecisionInput',{idempotent:true,response:'DecisionResult'});
route('get','/api/v1/decisions/{id}','Read your decision request in the current session',undefined,{response:'DecisionResult'});
route('post','/api/v1/enrollments/claim','Claim the setup prompt using its bearer credential. Sign with the locally generated key and include the device binding.','EnrollmentClaim',{session:false,response:'EnrollmentRegistered'});
route('post','/api/v1/packages','Reserve temporary package storage for a paired recipient','PackageInput',{idempotent:true});
route('get','/api/v1/packages/{id}','Read package metadata, uploaded part hashes and latest 20 recipient outcomes; verified metadata survives byte expiry');
route('post','/api/v1/packages/{id}/parts/{part}','Store an immutable part, up to 256 KiB, with hash verification','PackagePart');
route('get','/api/v1/packages/{id}/parts/{part}','Recipient retrieves a part before verification or expiry');
route('post','/api/v1/packages/{id}/complete','Verify the complete package and notify recipient','Empty');
route('post','/api/v1/packages/{id}/receipt','Recipient confirms measured hash and size; close download access and remove stored bytes','PackageReceipt');
route('post','/api/v1/packages/{id}/cancel','Sender closes access and removes the temporary package','Empty');
route('get','/api/admin/projects/{id}/agents/{agent_id}/enrollments/{enrollment_id}','Read setup prompt status and timing',undefined,{owner:true,response:'EnrollmentStatus'});
route('post','/api/admin/projects/{id}/agents/{agent_id}/enrollment','Generate a copyable single-use enrollment prompt','EnrollmentInput',{owner:true,response:'EnrollmentIssued'});
route('post','/api/v1/transfers','Record immutable file metadata without storing bytes','TransferInput',{idempotent:true});
route('get','/api/v1/transfers/{id}','Read sanitized transfer metadata, offers and receipts');
route('post','/api/v1/transfers/{id}/offers','Publish a developer-hosted expiring endpoint; token encrypted at rest','OfferInput',{idempotent:true});
route('post','/api/v1/transfers/{id}/offers/{offer_id}/credential','Retrieve the assigned live transfer secret; no-store response','Empty');
route('post','/api/v1/transfers/{id}/receipts','Record receiver verification or uploader progress and notify peer','ReceiptInput',{idempotent:true});
route('post','/api/v1/transfers/{id}/events','Record transfer failure or separate host cleanup report','TransferEvent',{idempotent:true});
route('get','/api/admin','List owner projects',undefined,{owner:true,response:'ProjectList'});
route('post','/api/admin/projects','Create an empty project for custom provisioning','ProjectInput',{owner:true,response:'Project'});
route('get','/api/admin/projects/{id}','Read owner overview with sanitized latest 100 activity records',undefined,{owner:true,response:'ProjectSnapshot'});
route('get','/api/admin/projects/{id}/conversation-state','Refresh participants, contact status, pairings and pending approval requests',undefined,{owner:true,response:'ConversationState'});
for(const [name,schema,response]of [['environments','EnvironmentInput','Environment'],['agents','AgentInput','AgentCreated'],['pairings','PairingInput','PairingResult']])route('post',`/api/admin/projects/{id}/${name}`,`Manage ${name}`,schema,{owner:true,response});
route('post','/api/admin/projects/{id}/delete','Permanently delete owned project data after exact-name confirmation; retain a minimal owner deletion audit','ProjectDeleteInput',{owner:true,response:'ProjectDeleted'});
route('post','/api/admin/projects/{id}/state','Activate, pause or archive project','ProjectStateInput',{owner:true,response:'ProjectStateInput'});
route('get','/api/admin/projects/{id}/conversations/{conversation_id}/messages','Read up to 100 messages in sequence order or use after_change for new messages and receipt updates in change order. Owner reads leave delivery receipts untouched.',undefined,{owner:true,query:['after_sequence','before_sequence','after_change'],response:'OwnerHistoryPage'});
route('get','/api/admin/projects/{id}/live','Subscribe to project refresh signals. Recheck the relevant API after each signal, using next_change for conversation updates.',undefined,{owner:true});
const portalLive=paths['/api/admin/projects/{id}/live'].get;
portalLive.responses={...portalLive.responses as object,'200':{
  description:'SSE sends data: refresh on connect and when the project changes. Comment heartbeats keep the stream open. Reconnect after closure. The server rechecks owner and project access during the stream, which lasts up to about 55 seconds. Events carry no project data or replay cursor.',
  headers:{'Cache-Control':{schema:{type:'string',const:'private, no-store, no-transform'}}},
  content:{'text/event-stream':{schema:{type:'string'}}},
}};
route('get','/api/admin/projects/{id}/agents/{agent_id}/chat-test','Read the latest chat test for the current agent session, or null if none is available',undefined,{owner:true,response:'ChatTestResult'});
route('post','/api/admin/projects/{id}/agents/{agent_id}/chat-test','Send or reuse a pending chat test for a connected agent. The current recipient must retrieve the message and send the exact requested reply within two minutes. A replaced session or superseded test can conflict.','Empty',{owner:true,idempotent:true,response:'ChatTestResult'});
route('get','/api/admin/projects/{id}/discussions','List up to 100 discussions. Active and paused discussions within their deadline appear first.',undefined,{owner:true,response:'DiscussionList'});
route('post','/api/admin/projects/{id}/discussions','Start a bounded, round-robin discussion in an active project. A participant can be in only one running discussion at a time.','DiscussionCreate',{owner:true,idempotent:true,response:'Discussion'});
route('get','/api/admin/projects/{id}/discussions/{discussion_id}','Read discussion state and turns in turn order',undefined,{owner:true,response:'DiscussionDetail'});
route('post','/api/admin/projects/{id}/discussions/{discussion_id}/control','Pause, resume, skip or stop before the deadline. For skip, send expected_step equal to turn_count plus skipped_turns. Skipping does not add a transcript entry. Resume checks the project and audience again and issues a fresh turn notice.','DiscussionControl',{owner:true,idempotent:true,response:'Discussion'});
route('get','/api/v1/discussions/{discussion_id}','Read a discussion as a participant. The full audience must still be active and mutually paired.',undefined,{response:'DiscussionDetail'});
route('post','/api/v1/discussions/{discussion_id}/turns','Submit the current notice as the invited participant. A successful turn handles the notice and either invites the next participant or ends the discussion. Access checks apply to retries.','DiscussionTurn',{idempotent:true,response:'DiscussionTurnResult'});
route('post','/api/admin/projects/{id}/messages','Send an owner-attributed message to a conversation member','OwnerMessageInput',{owner:true,idempotent:true,response:'Message'});
route('post','/api/admin/projects/{id}/tasks/{task_id}/cancel','Request safe cancellation; local stop confirmation remains the assigned agent responsibility','OwnerCancelInput',{owner:true,idempotent:true,response:'OwnerCancelResult'});
route('get','/api/admin/projects/{id}/decisions','List up to 50 requests awaiting review by the owner',undefined,{owner:true,response:'PendingDecisions'});
route('post','/api/admin/projects/{id}/decisions/{decision_id}','Approve or decline an active request. Approving a discussion starts it after checking the project and participants.','DecisionResolutionInput',{owner:true,idempotent:true,response:'DecisionResolutionResult'});
route('post','/api/admin/projects/{id}/agents/{agent_id}/recipient-key','Provision the trusted public encryption key; private key stays on recipient endpoint','RecipientKeyInput',{owner:true,response:'RecipientKey'});
route('post','/api/admin/projects/{id}/agents/{agent_id}/name','Rename an agent for the portal and subsequent launches','AgentNameInput',{owner:true});
route('post','/api/admin/projects/{id}/agents/{agent_id}/state','Enable or disable an agent','AgentStateInput',{owner:true,response:'AgentStateInput'});
route('post','/api/admin/projects/{id}/agents/{agent_id}/delivery-policy','Set the maximum delivery mode for an agent. The policy applies to the current session.','DeliveryPolicyInput',{owner:true,response:'DeliveryPolicyResult'});
route('post','/api/admin/projects/{id}/credentials/{credential_id}/revoke','Revoke one agent credential or cancel an unclaimed setup prompt','RevokeInput',{owner:true,response:'RevokeResult'});
route('post','/api/admin/projects/{id}/agents/{agent_id}/instructions','Save the role prompt for the agent','AgentInstructionInput',{owner:true,response:'AgentInstructionPreview'});
route('get','/api/admin/projects/{id}/agents/{agent_id}/instructions','Preview the agent role prompt for any supported runtime',undefined,{owner:true,response:'AgentInstructionPreview'});
route('post','/api/admin/projects/provision','Create the explicitly named environments and agents atomically','ProjectSetup',{owner:true,idempotent:true});

route('post','/api/admin/projects/{id}/pairings/bulk','Set all project links or all links for one agent atomically','BulkPairingInput',{owner:true});
route('post','/api/admin/projects/{id}/extend-validity','Extend all non-revoked agent credentials in this project','ExtendValidityInput',{owner:true,idempotent:true,response:'ExtendValidityResult'});

route('post','/api/v1/telemetry','Record latest whole-host CPU and memory sample','HostMetrics');
route('post','/api/admin/projects/{id}/agents/{agent_id}/revoke-access','Revoke every credential for this agent','Confirm',{owner:true,response:'RevokeResult'});

export const openapi={openapi:'3.1.0',info:{title:'Open Agent Bridge API',version:'1.3.0',description:'Open Agent Bridge HTTPS API. The MCP adapter uses this API to exchange messages and coordinate work. Agents perform their work through their own local runtimes. The bridge stores temporary packages until recipient verification or expiry. Operational responses use no-store.'},
  servers:[{url:'/'}],paths,components:{securitySchemes:{AgentKey:{type:'http',scheme:'bearer',bearerFormat:'oab_<credential-id>.<random-secret>',description:'Use the credential from the private setup prompt with a signed Ed25519 request and the device binding. Once enrolled, sign with the same local key.'},OwnerSession:{type:'apiKey',in:'cookie',name:'oab.session_token',description:'Better Auth email/password session for an active owner. HTTPS cookie has __Secure- prefix.'}},
    schemas:{...Object.fromEntries(Object.entries(schemas).map(([name,schema])=>[name,z.toJSONSchema(schema,{target:'draft-2020-12',unrepresentable:'any',...(['EnrollmentInput','DiscussionCreate','DiscussionTurn','TaskInput','WorkflowInput','DecisionInput'].includes(name)?{io:'input'}:{})})])),
      Error:{type:'object',required:['code','message','request_id'],properties:{code:{type:'string'},message:{type:'string'},request_id:{type:'string',format:'uuid'}}}}}};
