import { describe,expect,it } from 'vitest';
import { openapi } from '../src/lib/openapi';

// These form the supported owner contract; additions to the service must be documented here.
const ownerRoutes:[string,string][]=[
  ['post','/api/admin/projects/{id}/delete'],['get','/api/admin'],['post','/api/admin/projects'],['get','/api/admin/projects/{id}'],
  ...['state','environments','agents','pairings','messages'].map(name=>['post',`/api/admin/projects/{id}/${name}`] as [string,string]),
  ['get','/api/admin/projects/{id}/conversations/{conversation_id}/messages'],
  ['post','/api/admin/projects/{id}/tasks/{task_id}/cancel'],
  ['get','/api/admin/projects/{id}/decisions'],['post','/api/admin/projects/{id}/decisions/{decision_id}'],
  ...['recipient-key','state','delivery-policy','enrollment','instructions','revoke-access'].map(name=>['post',`/api/admin/projects/{id}/agents/{agent_id}/${name}`] as [string,string]),
  ['get','/api/admin/projects/{id}/agents/{agent_id}/instructions'],
  ['get','/api/admin/projects/{id}/agents/{agent_id}/enrollments/{enrollment_id}'],
  ['post','/api/admin/projects/{id}/credentials/{credential_id}/revoke'],
  ['post','/api/admin/projects/{id}/extend-validity'],
];
describe('published owner OpenAPI contract',()=>{
  it.each(ownerRoutes)('%s %s is documented with owner session security and concrete response', (method,path)=>{
    const operation=openapi.paths[path]?.[method] as any;
    expect(operation).toBeDefined();expect(operation.security).toEqual([{OwnerSession:[]}]);
    expect(operation.parameters.some((p:any)=>p.name==='X-Bridge-Session')).toBe(false);
    expect(operation.responses['200'].headers['Cache-Control'].schema.const).toBe('no-store');
    if(method==='post'){
      expect(operation.parameters).toContainEqual(expect.objectContaining({name:'Origin',in:'header',required:true}));
      expect(operation.requestBody.content['application/json'].schema.$ref).toMatch(/^#\/components\/schemas\//);
    }
    expect(operation.responses['200'].content['application/json'].schema.$ref).toMatch(/^#\/components\/schemas\//);
  });
  it('describes password-based owner sessions without an authenticator prerequisite',()=>{
    const security=openapi.components.securitySchemes.OwnerSession;
    expect(security).toMatchObject({type:'apiKey',in:'cookie',name:'oab.session_token'});
    expect(security.description).toMatch(/password/i);
    expect(security.description).not.toMatch(/MFA|two.factor|authenticator/i);
  });
  it('requires durable idempotency for owner messages and cancellation, and documents bounded history',()=>{
    for(const path of ['/api/admin/projects/{id}/messages','/api/admin/projects/{id}/tasks/{task_id}/cancel'])expect((openapi.paths[path].post.parameters as any[])).toContainEqual(expect.objectContaining({name:'Idempotency-Key',required:true}));
    const history=openapi.paths['/api/admin/projects/{id}/conversations/{conversation_id}/messages'].get as any;
    expect(history.parameters).toContainEqual(expect.objectContaining({name:'after_sequence',in:'query'}));
    expect(history.parameters.some((p:any)=>p.name==='limit')).toBe(false);
    const page=(openapi.components.schemas as any).MessagePage;
    expect(page.required).toEqual(expect.arrayContaining(['messages','has_more','next_sequence','retention_gap']));
    expect(page.properties.messages.maxItems).toBe(100);
  });
  it('keeps setup prompts out of access snapshots',()=>{
    const schemas=openapi.components.schemas as any;
    const snapshot=schemas.ProjectSnapshot.properties;
    expect(snapshot.credentials.items.properties.token).toBeUndefined();
    expect(snapshot.credentials.items.properties.digest).toBeUndefined();
    expect(snapshot.credentials.items.properties.download_pending).toBeUndefined();
    expect(snapshot.transfers.items.properties.offers.items.properties.envelope).toBeUndefined();
    expect(snapshot.transfers.items.properties.offers.items.properties.token).toBeUndefined();
    expect(schemas.EnrollmentIssued.required).toEqual(['enrollment_id','mcp_url','prompt','expires_at','access_expires_at']);
  });
  it('documents a runtime-independent role prompt and only prompt-based access issuance',()=>{
    const agentPath='/api/admin/projects/{id}/agents/{agent_id}';
    expect(openapi.paths[`${agentPath}/instructions`].get.summary).toContain('any supported runtime');
    expect(openapi.paths[`${agentPath}/kit`]).toBeUndefined();
    expect(openapi.paths[`${agentPath}/credentials`]).toBeUndefined();
    expect(openapi.paths[`${agentPath}/takeover`]).toBeUndefined();
    for(const schema of ['KitInput','CredentialInput','CredentialIssued','TakeoverInput','TakeoverIssued'])expect(openapi.components.schemas).not.toHaveProperty(schema);
  });
  it('describes the signed central endpoint and both HTTP lifecycles',()=>{
    const endpoint=openapi.paths['/mcp'];
    for(const method of ['post','get','delete']){
      const operation=endpoint[method] as any;
      expect(operation.security).toEqual([{AgentKey:[]}]);
      for (const name of ['X-Bridge-Proof','X-Bridge-Device','Idempotency-Key']) {
        expect(operation.parameters).toContainEqual(expect.objectContaining({name,required:true}));
      }
    }
    expect((endpoint.post as any).responses['202']).toBeDefined();
    expect((endpoint.get as any).responses['200'].content['text/event-stream']).toBeDefined();
    expect((endpoint.delete as any).responses['204']).toBeDefined();
    expect((openapi.components.schemas as any).Bootstrap.properties.capabilities.properties.mcp_path.const).toBe('/mcp');
  });
  it('resolves every local schema reference',()=>{
    function visit(value:unknown){if(!value||typeof value!=='object')return;for(const [key,item]of Object.entries(value)){if(key==='$ref'&&typeof item==='string'&&item.startsWith('#/components/schemas/'))expect(openapi.components.schemas).toHaveProperty(item.slice('#/components/schemas/'.length));else visit(item);}}
    visit(openapi);
  });
});

describe('signed agent enrollment and sessions',()=>{
  it.each([
    ['post','/api/v1/enrollments/claim',false],
    ['get','/api/v1/bootstrap',false],
    ['post','/api/v1/sessions/challenge',false],
    ['post','/api/v1/sessions',false],
    ['get','/api/v1/inbox',true],
    ['get','/api/v1/events',true],
  ] as const)('requires proof for %s %s',(method,path,sessionRequired)=>{
    const operation=openapi.paths[path][method] as any;
    expect(operation.security).toEqual([{AgentKey:[]}]);
    for(const name of ['X-Bridge-Time','X-Bridge-Nonce','X-Bridge-Proof','X-Bridge-Device']) {
      expect(operation.parameters).toContainEqual(expect.objectContaining({name,required:true}));
    }
    expect(operation.parameters.some((parameter:{name:string;required:boolean})=>parameter.name==='X-Bridge-Session'&&parameter.required)).toBe(sessionRequired);
  });

  it('uses a challenge to start or resume sessions and one-time enrollment to replace access',()=>{
    const schemas=openapi.components.schemas as Record<string, any>;
    expect(schemas.SessionInput.required).toEqual(['challenge']);
    expect(Object.keys(schemas.SessionInput.properties)).toEqual(['challenge','start_id']);
    expect(schemas.SessionInput.properties.start_id.format).toBe('uuid');
    expect(schemas.SessionInput.additionalProperties).toBe(false);
    expect(schemas.SessionChallenge.properties.expires_in_seconds.const).toBe(60);
    expect(openapi.paths['/api/v1/sessions'].post.parameters).toContainEqual(expect.objectContaining({name:'X-Bridge-Session',required:false}));
    expect(schemas.EnrollmentInput.properties.replace.description).toContain('Claiming the new prompt');
    expect(schemas.EnrollmentInput.properties.replace_file_key.pattern).toBe('^[0-9a-f]{64}$');
  });

  it('documents the first WebSocket frame as the point of authentication',()=>{
    const socket=openapi.paths['/api/v1/socket'].get as any;
    expect(socket.security).toEqual([]);
    expect(socket.parameters).toEqual([]);
    expect(socket.summary).toContain('authenticate frame');
    expect(socket.responses['101'].description).toContain('within five seconds');
    for(const name of ['Authorization','X-Bridge-Time','X-Bridge-Nonce','X-Bridge-Proof','X-Bridge-Device','X-Bridge-Session']) {
      expect(socket.responses['101'].description).toContain(name);
    }
  });
});

describe('MCP and orchestration OpenAPI contract',()=>{
  const schemas = openapi.components.schemas as Record<string, any>;

  it('serves the manifest and modules without agent credentials and describes authenticated verification',()=>{
    const download = openapi.paths['/api/agent-mcp/{file}'].get as any;
    expect(download.security).toEqual([]);
    expect(download.parameters).toEqual([expect.objectContaining({name:'file',in:'path',required:true,schema:expect.objectContaining({type:'string'})})]);
    expect(download.responses['200'].content).toHaveProperty('text/plain');
    expect(download.responses['404'].content).toHaveProperty('text/plain');
    expect(schemas.McpGuide.required).toEqual(expect.arrayContaining(['manifest','sha256','client_sha256']));
    expect(schemas.McpManifest.properties.files.items.required).toEqual(['name','bytes','sha256']);
    expect(schemas.Bootstrap.properties.capabilities.properties).toMatchObject({mcp:{const:true}, runtime_delivery:{const:true},
      linked_reply_wait:{const:true},workflow_chains:{const:true},structured_results:{const:true},owner_decisions:{const:true}});
  });

  it.each([
    ['get','/api/v1/guides/mcp','McpGuide',false],
    ['get','/api/v1/runtime','RuntimeStatus',false],['post','/api/v1/runtime','RuntimeStatus',false],
    ['get','/api/v1/runtime/{agent_id}','RuntimeStatus',false],
    ['get','/api/v1/messages/{id}/delivery','DeliveryResult',false],['post','/api/v1/messages/{id}/delivery','DeliveryResult',false],
    ['get','/api/v1/messages/{id}/replies','ReplyWait',false],['get','/api/v1/pending','PendingWait',false],
    ['get','/api/v1/tasks/{id}','TaskWait',false],['post','/api/v1/tasks','TaskMutation',true],
    ['get','/api/v1/decisions/{id}','DecisionResult',false],['post','/api/v1/decisions','DecisionResult',true],
    ['get','/api/v1/workflows/{id}','WorkflowResult',false],['post','/api/v1/workflows','WorkflowResult',true],
    ['post','/api/v1/workflows/{id}/cancel','WorkflowResult',true],
  ] as const)('documents %s %s with agent session security',(method,path,response,idempotent)=>{
    const operation = openapi.paths[path][method] as any;
    expect(operation.security).toEqual([{AgentKey:[]}]);
    expect(operation.parameters).toContainEqual(expect.objectContaining({name:'X-Bridge-Session',required:true}));
    expect(operation.parameters.some((parameter:{name:string})=>parameter.name==='Idempotency-Key')).toBe(idempotent);
    expect(operation.responses['200'].content['application/json'].schema.$ref).toBe(`#/components/schemas/${response}`);
    if (method==='post') expect(operation.requestBody.required).toBe(true);
  });

  it('documents bounded waits, structured task results and workflow limits',()=>{
    for (const path of ['/api/v1/pending','/api/v1/messages/{id}/replies','/api/v1/tasks/{id}']) {
      expect(openapi.paths[path].get.parameters).toContainEqual(expect.objectContaining({name:'wait_seconds',in:'query',
        schema:expect.objectContaining({minimum:0,maximum:20})}));
    }
    expect(openapi.paths['/api/v1/pending'].get.parameters).toContainEqual(expect.objectContaining({name:'message_id',schema:{type:'string',format:'uuid'}}));
    expect(schemas.TaskInput.properties.result_spec.properties.fields).toMatchObject({minItems:1,maxItems:12});
    expect(schemas.TaskInput.properties.result_spec.properties.fields.items.required).toEqual(['name','type']);
    expect(schemas.TaskAction.properties.structured_result).toMatchObject({type:'object',maxProperties:12});
    expect(schemas.Task.properties.result.anyOf[0].properties).toHaveProperty('structured_result');
    expect(schemas.WorkflowInput.properties.steps).toMatchObject({minItems:2,maxItems:8});
  });

  it('includes separate runtime and decision fields in owner and agent reads',()=>{
    const conversation = schemas.ConversationState.properties;
    expect(conversation.pending_decisions.maxItems).toBe(50);
    expect(schemas.ProjectSnapshot.properties.pending_decisions).toEqual(conversation.pending_decisions);
    expect(conversation.agents.items.properties.status.properties).toHaveProperty('runtime');
    expect(schemas.PeerPage.properties.peers.items.properties).toHaveProperty('runtime');
    expect(schemas.Message.properties.runtime_delivery.anyOf[0].properties.state.enum).toEqual(['notified','queued','started','steered','blocked','failed']);
    expect(schemas.Message.properties).toHaveProperty('retrieved_at');
    expect(schemas.Message.properties).toHaveProperty('acknowledged_at');
    expect(schemas.Message.properties).toHaveProperty('replied_at');
  });
});

describe('live conversations OpenAPI contract', () => {
  const schemas = openapi.components.schemas as Record<string, any>;
  const project = '/api/admin/projects/{id}';

  it('advertises agent features and exposes the new guides with session fencing', () => {
    expect(schemas.Bootstrap.properties.capabilities.properties).toMatchObject({
      reply_references: {const: true},
      chat_tests: {const: true},
      discussions: {const: true},
      board_events: {const: true},
      heartbeat_seconds: {const: 10},
      receipt_semantics: {const: 'retrieved_is_not_accepted'},
    });
    for (const topic of ['connection', 'notifications', 'discussions']) {
      const guide = openapi.paths[`/api/v1/guides/${topic}`].get as any;
      expect(guide.security).toEqual([{AgentKey: []}]);
      expect(guide.parameters).toContainEqual(expect.objectContaining({name: 'X-Bridge-Session', required: true}));
      expect(guide.responses['200'].content['application/json'].schema.$ref).toBe('#/components/schemas/Guide');
    }
    expect(schemas.EnrollmentInput.properties.notifications).toMatchObject({enum: ['auto', 'none'], default: 'auto'});
    expect(schemas.EnrollmentInput.required ?? []).not.toContain('notifications');
    expect((openapi.paths['/api/v1/inbox'].get as any).parameters).toContainEqual(
      expect.objectContaining({name:'board_since',required:false}));
    expect(schemas.MessageBatch.properties.board_post_id.format).toBe('uuid');
  });

  it('documents refresh-only owner SSE and preserves decimal change cursors', () => {
    const live = openapi.paths[`${project}/live`].get as any;
    expect(live.security).toEqual([{OwnerSession: []}]);
    expect(live.responses['200'].content).toHaveProperty('text/event-stream');
    expect(live.responses['200'].description).toContain('data: refresh');
    const history = openapi.paths[`${project}/conversations/{conversation_id}/messages`].get as any;
    expect(history.parameters).toContainEqual(expect.objectContaining({
      name: 'after_change', required: false, schema: expect.objectContaining({type: 'string'}),
    }));
    expect(schemas.OwnerHistoryPage.anyOf.map((page: any) => page.required)).toEqual([
      expect.arrayContaining(['next_sequence', 'next_change']),
      expect.not.arrayContaining(['next_sequence']),
    ]);
    expect(schemas.OwnerHistoryPage.anyOf[1].required).toContain('next_change');
    expect(Object.keys(schemas.Message.properties)).toEqual(expect.arrayContaining([
      'retrieved_at', 'acknowledged_at', 'replied_at', 'reply_to_message_id', 'expects_reply', 'change_id',
    ]));
    expect(schemas.MessageInput.required).not.toContain('reply_to_message_id');
    expect(schemas.OwnerMessageInput.required).not.toContain('expects_reply');
  });

  it.each([
    [`${project}/agents/{agent_id}/chat-test`, true, 'ChatTestResult'],
    [`${project}/discussions`, true, 'Discussion'],
    [`${project}/discussions/{discussion_id}/control`, true, 'Discussion'],
    ['/api/v1/discussions/{discussion_id}/turns', false, 'DiscussionTurnResult'],
  ])('documents authorization and idempotency for POST %s', (path, owner, response) => {
    const operation = openapi.paths[path].post as any;
    expect(operation.security).toEqual([owner ? {OwnerSession: []} : {AgentKey: []}]);
    expect(operation.parameters).toEqual(expect.arrayContaining([
      expect.objectContaining({name: 'Idempotency-Key', required: true}),
      expect.objectContaining({name: owner ? 'Origin' : 'X-Bridge-Session', required: true}),
    ]));
    expect(operation.responses['200'].content['application/json'].schema.$ref).toBe(`#/components/schemas/${response}`);
  });

  it('documents discussion limits, chat test states and access modes', () => {
    expect(schemas.DiscussionCreate.properties).toMatchObject({
      participants: {minItems: 2, maxItems: 8},
      max_turns: {minimum: 2, maximum: 50, default: 12},
      duration_minutes: {minimum: 1, maximum: 60, default: 15},
    });
    expect(schemas.DiscussionDetail.properties.turns.maxItems).toBe(50);
    const agent = schemas.ProjectSnapshot.properties.agents.items.properties;
    expect(agent.access_mode.enum).toEqual(['none', 'pending', 'signed']);
    expect(agent.chat_test.anyOf[0].properties.state.enum).toEqual(['pending', 'replied', 'expired']);
  });
});
